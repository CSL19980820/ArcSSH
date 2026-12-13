package app

import (
	"arcssh/internal/model"
	"arcssh/internal/sshclient"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/pkg/sftp"
)

type folderTransferEntry struct {
	cancel  context.CancelFunc
	started time.Time
}

type folderTransferRegistry struct {
	mu       sync.Mutex
	active   map[string]folderTransferEntry
	progress map[string]model.TransferProgress
	recent   []string
}

func newFolderTransferRegistry() *folderTransferRegistry {
	return &folderTransferRegistry{
		active:   make(map[string]folderTransferEntry),
		progress: make(map[string]model.TransferProgress),
	}
}

func (r *folderTransferRegistry) register(p model.TransferProgress, cancel context.CancelFunc) model.TransferProgress {
	now := time.Now()
	p.TransferID = uuid.NewString()
	p.Status = "running"
	p.StartedAt = now.UnixMilli()
	p.UpdatedAt = p.StartedAt
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active[p.TransferID] = folderTransferEntry{cancel: cancel, started: now}
	r.progress[p.TransferID] = p
	return p
}

func (r *folderTransferRegistry) update(p model.TransferProgress) {
	r.mu.Lock()
	r.progress[p.TransferID] = p
	r.mu.Unlock()
}

func (r *folderTransferRegistry) complete(p model.TransferProgress) {
	r.mu.Lock()
	delete(r.active, p.TransferID)
	r.progress[p.TransferID] = p
	r.recent = append(r.recent, p.TransferID)
	if len(r.recent) > 128 {
		delete(r.progress, r.recent[0])
		r.recent = r.recent[1:]
	}
	r.mu.Unlock()
}

func (r *folderTransferRegistry) cancel(id string) bool {
	r.mu.Lock()
	entry, ok := r.active[id]
	r.mu.Unlock()
	if !ok {
		return false
	}
	entry.cancel()
	return true
}

func (r *folderTransferRegistry) get(id string) (model.TransferProgress, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.progress[id]
	return p, ok
}

type plannedFolderFile struct {
	localPath  string
	remotePath string
	size       int64
}

type folderUploadPlan struct {
	localRoot  string
	remoteRoot string
	baseName   string
	dirs       []string
	files      []plannedFolderFile
	totalBytes int64
}

func planFolderUpload(localDir, remoteDir string) (folderUploadPlan, error) {
	cleanLocal := filepath.Clean(strings.TrimSpace(localDir))
	if cleanLocal == "" || cleanLocal == "." {
		return folderUploadPlan{}, errors.New("local directory path is required")
	}
	info, err := os.Stat(cleanLocal)
	if err != nil {
		return folderUploadPlan{}, err
	}
	if !info.IsDir() {
		return folderUploadPlan{}, fmt.Errorf("%q is not a directory", cleanLocal)
	}
	baseName := filepath.Base(cleanLocal)
	if baseName == "" || baseName == "." || baseName == ".." || baseName == string(filepath.Separator) || strings.ContainsAny(baseName, `/\`) {
		return folderUploadPlan{}, fmt.Errorf("invalid directory name %q", baseName)
	}

	remoteRoot := path.Join(remoteDir, baseName)
	plan := folderUploadPlan{
		localRoot:  cleanLocal,
		remoteRoot: remoteRoot,
		baseName:   baseName,
		dirs:       []string{remoteRoot},
	}

	err = filepath.WalkDir(cleanLocal, func(current string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if current == cleanLocal {
			return nil
		}
		// Skip symlinks and special non-regular files to avoid loops or escaping the selected directory.
		if entry.Type()&os.ModeSymlink != 0 {
			return nil
		}
		rel, err := filepath.Rel(cleanLocal, current)
		if err != nil {
			return err
		}
		remoteTarget := path.Join(remoteRoot, filepath.ToSlash(rel))
		if entry.IsDir() {
			plan.dirs = append(plan.dirs, remoteTarget)
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		fi, err := entry.Info()
		if err != nil {
			return err
		}
		plan.files = append(plan.files, plannedFolderFile{
			localPath:  current,
			remotePath: remoteTarget,
			size:       fi.Size(),
		})
		plan.totalBytes += fi.Size()
		return nil
	})
	if err != nil {
		return folderUploadPlan{}, err
	}
	return plan, nil
}

func formatFolderTaskName(baseName string, doneFiles, totalFiles int) string {
	if totalFiles == 0 {
		return fmt.Sprintf("%s (空目录)", baseName)
	}
	return fmt.Sprintf("%s (%d/%d 个文件)", baseName, doneFiles, totalFiles)
}

type folderProgressMeter struct {
	app       *App
	progress  *model.TransferProgress
	started   time.Time
	lastEmit  time.Time
	lastBytes int64
}

func (m *folderProgressMeter) advance(n int) {
	if n <= 0 {
		return
	}
	m.progress.BytesDone += int64(n)
	now := time.Now()
	if !m.lastEmit.IsZero() && now.Sub(m.lastEmit) < 100*time.Millisecond {
		return
	}
	m.emit(now)
}

func (m *folderProgressMeter) emit(now time.Time) {
	baseTime := m.lastEmit
	if baseTime.IsZero() {
		baseTime = m.started
	}
	if now.After(baseTime) {
		rate := int64(float64(m.progress.BytesDone-m.lastBytes) / now.Sub(baseTime).Seconds())
		if m.progress.BytesPerSec == 0 {
			m.progress.BytesPerSec = rate
		} else {
			m.progress.BytesPerSec = (m.progress.BytesPerSec*3 + rate) / 4
		}
	}
	m.lastEmit = now
	m.lastBytes = m.progress.BytesDone
	m.progress.UpdatedAt = now.UnixMilli()
	if m.app.folderTransfers != nil {
		m.app.folderTransfers.update(*m.progress)
	}
	m.app.emit("sftp:progress", *m.progress)
}

type folderProgressReader struct {
	io.Reader
	meter *folderProgressMeter
	size  int64
}

func (r folderProgressReader) Size() int64 { return r.size }
func (r folderProgressReader) Read(b []byte) (int, error) {
	n, err := r.Reader.Read(b)
	r.meter.advance(n)
	return n, err
}

func sftpReplaceFile(c *sftp.Client, source, target string) error {
	if _, ok := c.HasExtension("posix-rename@openssh.com"); ok {
		return c.PosixRename(source, target)
	}
	return c.Rename(source, target)
}

// SftpUploadDirectoryDialog opens the native directory chooser and recursively uploads
// the selected local directory into remoteDir as a single aggregated transfer task.
func (a *App) SftpUploadDirectoryDialog(sessionID, remoteDir string) ([]string, error) {
	if err := validRemote(remoteDir); err != nil {
		return nil, err
	}
	if a.dialogs.SelectDirectory == nil {
		return nil, errors.New("native directory dialog is unavailable")
	}
	selectedDir, err := a.dialogs.SelectDirectory()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(selectedDir) == "" {
		return []string{}, nil
	}
	return a.uploadDirectory(sessionID, remoteDir, selectedDir)
}

func (a *App) uploadDirectory(sessionID, remoteDir, localDir string) ([]string, error) {
	if err := validRemote(remoteDir); err != nil {
		return nil, err
	}
	plan, err := planFolderUpload(localDir, remoteDir)
	if err != nil {
		return nil, err
	}

	uploaded := make([]string, 0, len(plan.files))
	err = a.withSession(sessionID, func(ctx context.Context, session *sshclient.Session) error {
		uploadCtx, cancel := context.WithCancel(ctx)
		defer cancel()

		client, finish, err := session.TransferFiles(uploadCtx)
		if err != nil {
			return err
		}
		defer finish()

		totalFiles := len(plan.files)
		progress := model.TransferProgress{
			SessionID:  sessionID,
			Direction:  "upload",
			FileName:   formatFolderTaskName(plan.baseName, 0, totalFiles),
			RemotePath: plan.remoteRoot,
			LocalPath:  plan.localRoot,
			BytesTotal: plan.totalBytes,
		}
		if a.folderTransfers == nil {
			a.folderTransfers = newFolderTransferRegistry()
		}
		progress = a.folderTransfers.register(progress, cancel)
		startedAt := time.UnixMilli(progress.StartedAt)
		a.emit("sftp:progress", progress)

		meter := &folderProgressMeter{
			app:      a,
			progress: &progress,
			started:  startedAt,
		}

		runErr := func() error {
			for _, dirPath := range plan.dirs {
				if err := uploadCtx.Err(); err != nil {
					return err
				}
				if err := client.MkdirAll(dirPath); err != nil {
					return err
				}
			}
			for idx, item := range plan.files {
				if err := uploadCtx.Err(); err != nil {
					return err
				}
				if err := uploadOneFolderFile(uploadCtx, client, session.RemoveUploadTemp, item, progress.TransferID, idx, meter); err != nil {
					return err
				}
				uploaded = append(uploaded, item.remotePath)
				progress.FileName = formatFolderTaskName(plan.baseName, idx+1, totalFiles)
				meter.emit(time.Now())
			}
			return nil
		}()

		now := time.Now()
		progress.UpdatedAt = now.UnixMilli()
		if elapsed := now.Sub(startedAt); elapsed > 0 {
			progress.BytesPerSec = int64(float64(progress.BytesDone) / elapsed.Seconds())
		}
		if runErr != nil {
			progress.Status = "error"
			if uploadCtx.Err() != nil {
				progress.Status = "cancelled"
				runErr = errors.Join(uploadCtx.Err(), runErr)
			}
			progress.Error = runErr.Error()
		} else {
			progress.Status = "done"
			progress.BytesTotal = progress.BytesDone
			progress.FileName = formatFolderTaskName(plan.baseName, totalFiles, totalFiles)
		}
		a.folderTransfers.complete(progress)
		a.emit("sftp:progress", progress)
		return runErr
	})
	return uploaded, err
}

func uploadOneFolderFile(
	ctx context.Context,
	client *sftp.Client,
	cleanup func(string) error,
	item plannedFolderFile,
	transferID string,
	index int,
	meter *folderProgressMeter,
) (err error) {
	src, err := os.Open(item.localPath)
	if err != nil {
		return err
	}
	defer src.Close()

	tempPath := path.Join(path.Dir(item.remotePath), fmt.Sprintf(".arcssh-%s-%d", transferID, index))
	dst, err := client.OpenFile(tempPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			if cleanupErr := cleanup(tempPath); cleanupErr != nil {
				err = errors.Join(err, fmt.Errorf("remove temporary upload: %w", cleanupErr))
			}
		}
	}()

	_, copyErr := dst.ReadFrom(folderProgressReader{Reader: src, meter: meter, size: item.size})
	if err := errors.Join(copyErr, dst.Close(), ctx.Err()); err != nil {
		return err
	}
	return sftpReplaceFile(client, tempPath, item.remotePath)
}
