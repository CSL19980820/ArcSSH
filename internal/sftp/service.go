package sftp

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
)

const (
	symlinkResolveThreshold = 64
	sftpMetadataWorkers     = 16
)

// ClientOptions sets the same per-file pipeline limits on SSH channels and stdio subsystems.
func ClientOptions() []sftp.ClientOption {
	return []sftp.ClientOption{sftp.UseConcurrentReads(true), sftp.UseConcurrentWrites(true), sftp.MaxConcurrentRequestsPerFile(64), sftp.MaxPacket(32768)}
}

type OpenTransfer func(context.Context) (*sftp.Client, func(), error)

type Service struct {
	mu       sync.Mutex
	recent   []string
	progress map[string]model.TransferProgress
	active   map[string]activeTransfer
	emit     func(string, any)
}

func New(emit func(string, any)) *Service {
	return &Service{progress: make(map[string]model.TransferProgress), active: make(map[string]activeTransfer), emit: emit}
}

func entryFromInfo(target string, item os.FileInfo) model.SftpEntry {
	isLink := item.Mode()&os.ModeSymlink != 0
	return model.SftpEntry{
		Name:      item.Name(),
		Path:      target,
		IsDir:     item.IsDir(),
		IsSymlink: isLink,
		Size:      item.Size(),
		Mode:      item.Mode().String(),
		PermOctal: fmt.Sprintf("%04o", octalPerm(item.Mode())),
		ModTime:   item.ModTime().UnixMilli(),
	}
}

func List(c *sftp.Client, dir string, showHidden bool) ([]model.SftpEntry, error) {
	entries, err := c.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	result := make([]model.SftpEntry, 0, len(entries))
	symlinkIndices := make([]int, 0, 16)
	for _, item := range entries {
		name := item.Name()
		if !showHidden && strings.HasPrefix(name, ".") {
			continue
		}
		target := path.Join(dir, name)
		row := entryFromInfo(target, item)
		if row.IsSymlink {
			symlinkIndices = append(symlinkIndices, len(result))
		}
		result = append(result, row)
	}

	// Only resolve symlink targets eagerly when count <= threshold.
	// Large symlink directories skip eager 2*N RTTs; clicking resolves on demand via Stat.
	if len(symlinkIndices) > 0 && len(symlinkIndices) <= symlinkResolveThreshold {
		workerCount := min(sftpMetadataWorkers, len(symlinkIndices))
		jobs := make(chan int, len(symlinkIndices))
		for _, idx := range symlinkIndices {
			jobs <- idx
		}
		close(jobs)
		var wg sync.WaitGroup
		for range workerCount {
			wg.Go(func() {
				for idx := range jobs {
					target := result[idx].Path
					if link, err := c.ReadLink(target); err == nil {
						result[idx].LinkTarget = link
					}
					resolved, statErr := c.Stat(target)
					result[idx].IsDir = statErr == nil && resolved.IsDir()
				}
			})
		}
		wg.Wait()
	}

	slices.SortFunc(result, func(a, b model.SftpEntry) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Name, b.Name)
	})
	return result, nil
}

// Stat resolves a single remote path, including symlink target and resolved directory status.
func Stat(c *sftp.Client, target string) (model.SftpEntry, error) {
	info, err := c.Lstat(target)
	if err != nil {
		return model.SftpEntry{}, err
	}
	row := entryFromInfo(target, info)
	if row.Name == "" || row.Name == "." {
		row.Name = path.Base(target)
	}
	if row.IsSymlink {
		if link, err := c.ReadLink(target); err == nil {
			row.LinkTarget = link
		}
		if resolved, statErr := c.Stat(target); statErr == nil {
			row.IsDir = resolved.IsDir()
			if !resolved.IsDir() {
				row.Size = resolved.Size()
			}
		}
	}
	return row, nil
}

func octalPerm(mode os.FileMode) uint32 {
	perm := uint32(mode.Perm())
	if mode&os.ModeSetuid != 0 {
		perm |= 04000
	}
	if mode&os.ModeSetgid != 0 {
		perm |= 02000
	}
	if mode&os.ModeSticky != 0 {
		perm |= 01000
	}
	return perm
}

func CreateFile(c *sftp.Client, target string) error {
	f, err := c.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	return f.Close()
}

func resolveDeletableTarget(c *sftp.Client, cwd, target string) (string, error) {
	parent, leaf := path.Split(strings.TrimRight(target, "/"))
	if leaf == "" || leaf == "." || leaf == ".." {
		return "", errors.New("cannot delete root or current directory")
	}
	if parent == "" {
		parent = "."
	}
	resolved, err := c.RealPath(parent)
	if err != nil {
		return "", err
	}
	full := path.Join(resolved, leaf)
	if full == "/" || full == cwd || strings.HasPrefix(cwd, full+"/") {
		return "", errors.New("cannot delete root or current directory")
	}
	return full, nil
}

func Delete(c *sftp.Client, target string) error {
	cwd, err := c.Getwd()
	if err != nil {
		return err
	}
	full, err := resolveDeletableTarget(c, cwd, target)
	if err != nil {
		return err
	}
	info, err := c.Lstat(full)
	if err != nil {
		return err
	}
	return deleteTreeKnown(c, full, info)
}

func DeletePaths(c *sftp.Client, targets []string) error {
	if len(targets) == 0 {
		return nil
	}
	cwd, err := c.Getwd()
	if err != nil {
		return err
	}
	resolved := make([]string, 0, len(targets))
	seen := make(map[string]struct{}, len(targets))
	for _, target := range targets {
		full, err := resolveDeletableTarget(c, cwd, target)
		if err != nil {
			return err
		}
		if _, dup := seen[full]; dup {
			continue
		}
		seen[full] = struct{}{}
		resolved = append(resolved, full)
	}
	for _, full := range resolved {
		info, err := c.Lstat(full)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return err
		}
		if err := deleteTreeKnown(c, full, info); err != nil {
			return err
		}
	}
	return nil
}

func runConcurrentStrings(items []string, workers int, fn func(string) error) error {
	if len(items) == 0 {
		return nil
	}
	if len(items) == 1 {
		return fn(items[0])
	}
	n := min(workers, len(items))
	jobs := make(chan string, len(items))
	for _, item := range items {
		jobs <- item
	}
	close(jobs)

	var (
		wg       sync.WaitGroup
		errMu    sync.Mutex
		firstErr error
		failed   atomic.Bool
	)
	for range n {
		wg.Go(func() {
			for item := range jobs {
				if failed.Load() {
					return
				}
				if err := fn(item); err != nil {
					if failed.CompareAndSwap(false, true) {
						errMu.Lock()
						firstErr = err
						errMu.Unlock()
					}
					return
				}
			}
		})
	}
	wg.Wait()
	return firstErr
}

func deleteTreeKnown(c *sftp.Client, target string, info os.FileInfo) error {
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return c.Remove(target)
	}
	rows, err := c.ReadDir(target)
	if err != nil {
		return err
	}
	if err := validateDeleteChildren(rows); err != nil {
		return err
	}
	files := make([]string, 0, len(rows))
	dirs := make([]os.FileInfo, 0, 4)
	for _, row := range rows {
		if row.Mode()&os.ModeSymlink != 0 || !row.IsDir() {
			files = append(files, path.Join(target, row.Name()))
		} else {
			dirs = append(dirs, row)
		}
	}
	if err := runConcurrentStrings(files, sftpMetadataWorkers, c.Remove); err != nil {
		return err
	}
	for _, dirInfo := range dirs {
		if err := deleteTreeKnown(c, path.Join(target, dirInfo.Name()), dirInfo); err != nil {
			return err
		}
	}
	return c.RemoveDirectory(target)
}

func ChmodRecursive(c *sftp.Client, target string, perm os.FileMode, recursive bool) error {
	if !recursive {
		return c.Chmod(target, perm)
	}
	info, err := c.Lstat(target)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil
	}
	return chmodTreeKnown(c, target, info, perm)
}

func chmodTreeKnown(c *sftp.Client, target string, info os.FileInfo, perm os.FileMode) error {
	if info.Mode()&os.ModeSymlink != 0 {
		return nil
	}
	if !info.IsDir() {
		return c.Chmod(target, perm)
	}
	rows, err := c.ReadDir(target)
	if err != nil {
		return err
	}
	if err := validateDeleteChildren(rows); err != nil {
		return err
	}
	files := make([]string, 0, len(rows))
	dirs := make([]os.FileInfo, 0, 4)
	for _, row := range rows {
		if row.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if row.IsDir() {
			dirs = append(dirs, row)
		} else {
			files = append(files, path.Join(target, row.Name()))
		}
	}
	if err := runConcurrentStrings(files, sftpMetadataWorkers, func(p string) error {
		return c.Chmod(p, perm)
	}); err != nil {
		return err
	}
	for _, dirInfo := range dirs {
		if err := chmodTreeKnown(c, path.Join(target, dirInfo.Name()), dirInfo, perm); err != nil {
			return err
		}
	}
	return c.Chmod(target, perm)
}

func validateDeleteChildren(rows []os.FileInfo) error {
	for _, row := range rows {
		name := row.Name()
		if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') {
			return fmt.Errorf("invalid directory entry %q", name)
		}
	}
	return nil
}

func replace(c *sftp.Client, source, target string) error {
	if _, ok := c.HasExtension("posix-rename@openssh.com"); ok {
		return c.PosixRename(source, target)
	}
	return c.Rename(source, target)
}

func (s *Service) Cancel(id string) error {
	s.mu.Lock()
	t, ok := s.active[id]
	s.mu.Unlock()
	if !ok {
		return fmt.Errorf("transfer %q not active", id)
	}
	t.cancel()
	return nil
}

func (s *Service) transfer(parent context.Context, p model.TransferProgress, action func(context.Context, *model.TransferProgress) error) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	p = s.register(p, cancel)
	s.emit("sftp:progress", p)
	err := action(ctx, &p)
	return s.complete(ctx, p, err)
}

type activeTransfer struct {
	cancel  context.CancelFunc
	started time.Time
}

type progressMeter struct {
	service   *Service
	p         *model.TransferProgress
	last      time.Time
	lastBytes int64
}

func (m *progressMeter) advance(n int) {
	if n == 0 {
		return
	}
	m.p.BytesDone += int64(n)
	now := time.Now()
	if !m.last.IsZero() && now.Sub(m.last) < 100*time.Millisecond {
		return
	}
	if m.last.IsZero() {
		m.service.mu.Lock()
		m.last = m.service.active[m.p.TransferID].started
		m.service.mu.Unlock()
	}
	if now.After(m.last) {
		rate := int64(float64(m.p.BytesDone-m.lastBytes) / now.Sub(m.last).Seconds())
		if m.p.BytesPerSec == 0 {
			m.p.BytesPerSec = rate
		} else {
			m.p.BytesPerSec = (m.p.BytesPerSec*3 + rate) / 4
		}
	}
	m.last, m.lastBytes = now, m.p.BytesDone
	m.service.mu.Lock()
	m.service.progress[m.p.TransferID] = *m.p
	m.service.mu.Unlock()
	m.service.emit("sftp:progress", *m.p)
}

type progressReader struct {
	io.Reader
	meter *progressMeter
	size  int64
}

// ReadFrom uses Size to choose the number of in-flight SFTP write requests.
func (r progressReader) Size() int64 { return r.size }
func (r progressReader) Read(b []byte) (int, error) {
	n, err := r.Reader.Read(b)
	r.meter.advance(n)
	return n, err
}

type progressWriter struct {
	io.Writer
	meter *progressMeter
}

func (w progressWriter) Write(b []byte) (int, error) {
	n, err := w.Writer.Write(b)
	w.meter.advance(n)
	return n, err
}

func (s *Service) UploadPaths(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, dir string, paths []string) ([]string, error) {
	result := make([]string, 0, len(paths))
	if len(paths) == 0 {
		return result, nil
	}
	batch, cancel := context.WithCancel(ctx)
	defer cancel()
	client, finish, err := open(batch)
	if err != nil {
		return result, err
	}
	defer finish()
	for _, local := range paths {
		local = filepath.Clean(local)
		root := path.Join(dir, filepath.Base(local))
		err := filepath.WalkDir(local, func(name string, entry os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if err := batch.Err(); err != nil {
				return err
			}
			rel, err := filepath.Rel(local, name)
			if err != nil {
				return err
			}
			remote := path.Join(root, filepath.ToSlash(rel))
			if entry.IsDir() {
				return client.MkdirAll(remote)
			}
			if !entry.Type().IsRegular() {
				return nil
			}
			info, err := entry.Info()
			if err != nil {
				return err
			}
			p := model.TransferProgress{SessionID: id, Direction: "upload", FileName: entry.Name(), LocalPath: name, RemotePath: remote, BytesTotal: info.Size()}
			err = s.transfer(batch, p, func(fileCtx context.Context, p *model.TransferProgress) error {
				stop := context.AfterFunc(fileCtx, cancel)
				defer stop()
				f, err := os.Open(name)
				if err != nil {
					return err
				}
				return errors.Join(s.upload(fileCtx, client, cleanup, f, p), f.Close())
			})
			if err == nil {
				result = append(result, remote)
			}
			return err
		})
		if err != nil {
			return result, err
		}
	}
	return result, nil
}

func (s *Service) UploadBytes(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, remote string, from io.Reader, size int64) error {
	return s.transfer(ctx, model.TransferProgress{SessionID: id, Direction: "upload", FileName: path.Base(remote), RemotePath: remote, BytesTotal: size}, func(ctx context.Context, p *model.TransferProgress) error {
		c, finish, err := open(ctx)
		if err != nil {
			return err
		}
		defer finish()
		return s.upload(ctx, c, cleanup, from, p)
	})
}

func (s *Service) upload(ctx context.Context, c *sftp.Client, cleanup func(string) error, from io.Reader, p *model.TransferProgress) (err error) {
	temp := path.Join(path.Dir(p.RemotePath), ".arcssh-"+p.TransferID)
	f, err := c.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			if cleanupErr := cleanup(temp); cleanupErr != nil {
				err = errors.Join(err, fmt.Errorf("remove temporary upload: %w", cleanupErr))
			}
		}
	}()
	_, copyErr := f.ReadFrom(progressReader{from, &progressMeter{service: s, p: p}, p.BytesTotal})
	if err := errors.Join(copyErr, f.Close(), ctx.Err()); err != nil {
		return err
	}
	return replace(c, temp, p.RemotePath)
}

func (s *Service) downloadFile(ctx context.Context, c *sftp.Client, remote, local string, p *model.TransferProgress) error {
	source, err := c.Open(remote)
	if err != nil {
		return err
	}
	defer source.Close()
	if p.BytesTotal == 0 {
		if info, statErr := source.Stat(); statErr == nil {
			p.BytesTotal = info.Size()
		}
	}
	if err := os.MkdirAll(filepath.Dir(local), 0755); err != nil {
		return err
	}
	target, err := os.CreateTemp(filepath.Dir(local), ".arcssh-*")
	if err != nil {
		return err
	}
	defer os.Remove(target.Name())
	_, copyErr := source.WriteTo(progressWriter{target, &progressMeter{service: s, p: p}})
	if err := errors.Join(copyErr, target.Close()); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.Rename(target.Name(), local)
}

func (s *Service) DownloadToPath(ctx context.Context, open OpenTransfer, id, remote, local string) error {
	return s.transfer(ctx, model.TransferProgress{SessionID: id, Direction: "download", FileName: path.Base(remote), RemotePath: remote, LocalPath: local}, func(ctx context.Context, p *model.TransferProgress) error {
		c, finish, err := open(ctx)
		if err != nil {
			return err
		}
		defer finish()
		return s.downloadFile(ctx, c, remote, local, p)
	})
}

func safeLocalChild(parent, name string) (string, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) {
		return "", fmt.Errorf("invalid remote file name %q", name)
	}
	return filepath.Join(parent, name), nil
}

// DownloadPaths recursively downloads remote files and directories into localDir on a single transfer channel.
func (s *Service) DownloadPaths(ctx context.Context, open OpenTransfer, id string, remotePaths []string, localDir string) error {
	if len(remotePaths) == 0 {
		return nil
	}
	localDir = filepath.Clean(localDir)
	if err := os.MkdirAll(localDir, 0755); err != nil {
		return err
	}
	batch, cancel := context.WithCancel(ctx)
	defer cancel()
	c, finish, err := open(batch)
	if err != nil {
		return err
	}
	defer finish()

	var walk func(remote, local string, info os.FileInfo) error
	walk = func(remote, local string, info os.FileInfo) error {
		if err := batch.Err(); err != nil {
			return err
		}
		if info.IsDir() {
			if err := os.MkdirAll(local, 0755); err != nil {
				return err
			}
			rows, err := c.ReadDir(remote)
			if err != nil {
				return err
			}
			if err := validateDeleteChildren(rows); err != nil {
				return err
			}
			for _, row := range rows {
				if row.Mode()&os.ModeSymlink != 0 {
					continue
				}
				childLocal, err := safeLocalChild(local, row.Name())
				if err != nil {
					return err
				}
				if err := walk(path.Join(remote, row.Name()), childLocal, row); err != nil {
					return err
				}
			}
			return nil
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		p := model.TransferProgress{
			SessionID:  id,
			Direction:  "download",
			FileName:   info.Name(),
			RemotePath: remote,
			LocalPath:  local,
			BytesTotal: info.Size(),
		}
		return s.transfer(batch, p, func(fileCtx context.Context, p *model.TransferProgress) error {
			stop := context.AfterFunc(fileCtx, cancel)
			defer stop()
			return s.downloadFile(fileCtx, c, remote, local, p)
		})
	}

	for _, remote := range remotePaths {
		if err := batch.Err(); err != nil {
			return err
		}
		cleaned := strings.TrimRight(remote, "/")
		if cleaned == "" {
			return errors.New("cannot download filesystem root")
		}
		info, err := c.Stat(cleaned)
		if err != nil {
			return err
		}
		base := path.Base(cleaned)
		dest, err := safeLocalChild(localDir, base)
		if err != nil {
			return err
		}
		if err := walk(cleaned, dest, info); err != nil {
			return err
		}
	}
	return nil
}
