package sftp

import (
	"arcssh/internal/model"
	"context"
	"fmt"
	"os"
	"path"
	"sync"

	"github.com/pkg/sftp"
)

// A walk occupies contiguous ranges, including directories with no files.
type duplicateUploadRoot struct {
	path               string
	firstDir, endDir   int
	firstFile, endFile int
}

// runAdaptive waits for the workers to stop before retrying a failed index.
// Retain the decision only on failure, including the original transfer ID.
type uploadAttempt struct {
	target     string
	existing   os.FileInfo
	transferID string
}

type uploadTargets struct {
	plan      *uploadPlan
	cache     *remoteDirCache
	conflicts *batchConflictState
	swap      *directoryReplacement
	track     bool

	mu       sync.Mutex
	reserved map[string]int // selected or allocated name -> last copy number
}

func (u *uploadTargets) reserveNames() {
	if u.reserved == nil {
		// Reserve all explicit names before allocating any copies, regardless
		// of worker order. The common no-conflict path needs no extra index.
		u.reserved = make(map[string]int, len(u.plan.dirs)+len(u.plan.files))
		for _, dir := range u.plan.dirs {
			u.reserved[dir] = 0
		}
		for i := range u.plan.files {
			u.reserved[u.plan.files[i].remotePath] = 0
		}
	}
}

func (u *uploadTargets) copyPath(ctx context.Context, c *sftp.Client, original string) (string, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.reserveNames()
	dir := path.Dir(original)
	stem, ext := splitNameExt(path.Base(original))
	for i := u.reserved[original] + 1; ; i++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		candidate := path.Join(dir, fmt.Sprintf("%s (%d)%s", stem, i, ext))
		if _, used := u.reserved[candidate]; used {
			continue
		}
		existing, err := u.cache.lookup(c, u.swap.writePath(candidate))
		if err != nil {
			return "", err
		}
		if existing == nil {
			u.reserved[original] = i
			u.reserved[candidate] = 0
			return candidate, nil
		}
	}
}

func (u *uploadTargets) separateRoots(ctx context.Context, c *sftp.Client) error {
	// Only top-level names can compete here. Index descendants later using
	// their final paths, and only if a file needs a keep-both copy.
	u.reserved = u.plan.rootNames
	u.plan.rootNames = nil
	for _, root := range u.plan.duplicates {
		target, err := u.copyPath(ctx, c, root.path)
		if err != nil {
			return err
		}
		for i := root.firstDir; i < root.endDir; i++ {
			u.plan.dirs[i] = target + u.plan.dirs[i][len(root.path):]
		}
		for i := root.firstFile; i < root.endFile; i++ {
			file := &u.plan.files[i]
			file.remotePath = target + file.remotePath[len(root.path):]
			file.fileName = path.Base(file.remotePath)
		}
	}
	u.reserved = nil
	return nil
}

func (u *uploadTargets) resolve(ctx context.Context, c *sftp.Client, file *plannedUpload) (uploadAttempt, error) {
	if file.retry != nil {
		return *file.retry, nil
	}
	target := file.remotePath
	if choice := file.choice; choice != nil {
		if choice.Copy != "" {
			target = path.Join(path.Dir(target), choice.Copy)
		}
		if choice.Skip {
			return uploadAttempt{target: target}, ErrTransferSkipped
		}
	}
	info, err := u.cache.lookup(c, u.swap.writePath(target))
	attempt := uploadAttempt{target: target, existing: info}
	if err == nil && file.choice != nil && file.choice.Overwrite != 0 {
		if file.choice.Overwrite == transferVersion(file.localPath, target, file.size, file.mtime, info) {
			return attempt, nil
		}
		file.choice.Overwrite = 0
	}
	if err != nil || info == nil {
		return attempt, err
	}
	action, err := u.conflicts.resolve(ctx, model.SftpConflictItem{
		Direction: "upload",
		SrcPath:   file.localPath,
		DstPath:   target,
		IsDir:     info.IsDir(),
		SrcSize:   file.size,
		DstSize:   info.Size(),
		DstMtime:  info.ModTime().UnixMilli(),
	})
	if err != nil {
		return attempt, err
	}
	switch action {
	case ConflictSkip:
		if u.track {
			file.recordChoice(target, true, nil)
		}
		return attempt, ErrTransferSkipped
	case ConflictCancel:
		return attempt, ErrConflictCancelled
	case ConflictKeepBoth:
		attempt.target, err = u.copyPath(ctx, c, file.remotePath)
		attempt.existing = nil
		if err == nil && u.track {
			file.recordChoice(attempt.target, false, nil)
		}
	}
	return attempt, err
}
