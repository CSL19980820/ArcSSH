package sftp

import (
	"arcssh/internal/model"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/pkg/sftp"
)

// The original is left at its public path until all children are written.
// Keep the backup outside the staging tree so cleanup can never discard it
// when restoring fails or a remote rename has an uncertain outcome.
type directoryReplacement struct {
	root, stage string
	rename      func(string, string) error
	remove      func(string) error
	validate    func() error
}

// Only an explicit replacement needs a snapshot of the old tree. A top-level
// directory's timestamp does not change when a nested file is added.
func directoryVersion(ctx context.Context, c *sftp.Client, root string) (string, error) {
	h := sha256.New()
	pending := []string{root}
	for len(pending) != 0 {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		dir := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		var entries []os.FileInfo
		var err error
		join := path.Join
		if c != nil {
			entries, err = c.ReadDir(dir)
		} else {
			join = filepath.Join
			f, openErr := os.Open(dir)
			if openErr != nil {
				return "", openErr
			}
			entries, err = f.Readdir(-1)
			err = errors.Join(err, f.Close())
		}
		if err != nil {
			return "", err
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, entry := range entries {
			name := join(dir, entry.Name())
			// On Windows a parent's directory listing may briefly report an old
			// subdirectory timestamp after a child was created.
			if c == nil && os.PathSeparator == '\\' && entry.IsDir() {
				entry, err = os.Lstat(name)
				if err != nil {
					return "", err
				}
			}
			fmt.Fprintf(h, "%q %d %d %d\n", name, entry.Mode(), entry.Size(), entry.ModTime().UnixNano())
			if entry.IsDir() {
				pending = append(pending, name)
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (d *directoryReplacement) guardResume(ctx context.Context, c *sftp.Client, original string) (string, error) {
	session := transferSessionFrom(ctx)
	if session.peer == "" {
		return "", nil
	}
	if session.resume == nil {
		var err error
		original, err = directoryVersion(ctx, c, d.root)
		if err != nil {
			return original, err
		}
	}
	// Cover changes between the initial confirmation and publication too.
	d.validate = func() error {
		current, err := directoryVersion(ctx, c, d.root)
		if err != nil {
			return err
		}
		if current != original {
			return errors.New("目标目录内容已变化，请重新选择目录并确认是否覆盖")
		}
		return nil
	}
	if session.resume != nil {
		return original, d.validate()
	}
	return original, nil
}

func stageRemoteDirectory(c *sftp.Client, root string) (*directoryReplacement, error) {
	cwd, err := c.Getwd()
	if err != nil {
		return nil, err
	}
	if _, err := resolveDeletableTarget(c, cwd, root); err != nil {
		return nil, err
	}
	stage := path.Join(path.Dir(root), ".arcssh-dir-"+uuid.NewString())
	if err := c.Mkdir(stage); err != nil {
		return nil, err
	}
	return &directoryReplacement{
		root: root, stage: stage, rename: c.Rename,
		remove: func(p string) error { return Delete(c, p) },
	}, nil
}

func stageLocalDirectory(root string) (*directoryReplacement, error) {
	stage, err := os.MkdirTemp(filepath.Dir(root), ".arcssh-dir-")
	if err != nil {
		return nil, err
	}
	return &directoryReplacement{root: root, stage: stage, rename: os.Rename, remove: os.RemoveAll}, nil
}

// Only paths built from the selected root are mapped. Progress and persisted
// transfer records always refer to final paths.
func (d *directoryReplacement) writePath(final string) string {
	if d == nil {
		return final
	}
	return d.stage + final[len(d.root):]
}

func (d *directoryReplacement) discard() {
	if d.stage != "" {
		_ = d.remove(d.stage)
	}
}

func (d *directoryReplacement) publish(p *model.TransferProgress) error {
	backup := d.stage + ".old"
	if err := d.rename(d.root, backup); err != nil {
		return fmt.Errorf("replace directory %q (backup %q): %w", d.root, backup, err)
	}
	if err := d.rename(d.stage, d.root); err != nil {
		if restoreErr := d.rename(backup, d.root); restoreErr != nil {
			return errors.Join(err, fmt.Errorf("restore %q from %q: %w", d.root, backup, restoreErr))
		}
		return err
	}
	d.stage = ""
	if err := d.remove(backup); err != nil {
		// The new directory is already live. Retrying the transfer is not a cleanup action.
		p.Error = fmt.Sprintf("目录已更新，旧目录清理失败 %s (%v)", backup, err)
	}
	return nil
}

func (s *Service) publishDirectories(ctx context.Context, p *model.TransferProgress, dirs []*directoryReplacement) error {
	// Keep the potentially slow comparison cancellable until the first rename.
	for _, d := range dirs {
		if d.validate != nil {
			if err := d.validate(); err != nil {
				return err
			}
		}
	}
	s.mu.Lock()
	active := s.active[p.TransferID]
	if active.paused.Load() {
		s.mu.Unlock()
		return ErrTransferPaused
	}
	active.committing = true
	s.active[p.TransferID] = active
	s.mu.Unlock()
	for _, d := range dirs {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := d.publish(p); err != nil {
			return err
		}
	}
	return nil
}

// A completed write to a temporary directory is not a delivered file if the
// final rename fails. Earlier directories in the same batch may already be live.
func (s *Service) revertStagedChildren(ctx context.Context, p *model.TransferProgress, slots []int, staged func(int) bool) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	status := "error"
	if s.active[p.TransferID].paused.Load() {
		status = "paused"
	} else if ctx.Err() != nil {
		status = "cancelled"
	}
	now := time.Now().UnixMilli()
	children := s.children[p.TransferID]
	var reverted int64
	for i, slot := range slots {
		if slot == 0 || !staged(i) {
			continue
		}
		child := &children[slot-1]
		if child.Status != "done" {
			continue
		}
		child.Status = status
		child.Paused = status == "paused"
		child.Error = "目录未完成替换"
		child.UpdatedAt = now
		p.BytesDone -= child.BytesDone
		child.BytesDone = 0
		reverted++
	}
	return reverted
}
