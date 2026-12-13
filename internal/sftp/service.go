package sftp

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
)

const (
	symlinkResolveThreshold = 64
	sftpMetadataWorkers     = 16
	maxTransferWorkers      = 4
)

// ClientOptions sets the same per-file pipeline limits on SSH channels and stdio subsystems.
// MaxPacket stays at 32768 because pkg/sftp v1.13.13 enforces <=32 KiB in MaxPacket and
// its concurrent Read/WriteTo pipeline drops trailing bytes when servers cap replies at 32 KiB.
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

func runConcurrent[T any](ctx context.Context, items []T, workers int, fn func(T) error) error {
	if len(items) == 0 {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(items) == 1 || workers <= 1 {
		for _, item := range items {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := fn(item); err != nil {
				return err
			}
		}
		return nil
	}
	workCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	n := min(workers, len(items))
	var (
		nextIdx  atomic.Int64
		wg       sync.WaitGroup
		errMu    sync.Mutex
		firstErr error
		failed   atomic.Bool
	)
	for range n {
		wg.Go(func() {
			for {
				if failed.Load() || workCtx.Err() != nil {
					return
				}
				idx := int(nextIdx.Add(1) - 1)
				if idx >= len(items) {
					return
				}
				if err := fn(items[idx]); err != nil {
					if failed.CompareAndSwap(false, true) {
						errMu.Lock()
						firstErr = err
						errMu.Unlock()
						cancel()
					}
					return
				}
			}
		})
	}
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	return ctx.Err()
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
	if err := runConcurrent(context.Background(), files, sftpMetadataWorkers, c.Remove); err != nil {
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
	if err := runConcurrent(context.Background(), files, sftpMetadataWorkers, func(p string) error {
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
	service    *Service
	bytesDone  atomic.Int64
	lastEmitNs atomic.Int64
	mu         sync.Mutex
	p          model.TransferProgress
	started    time.Time
	lastEmit   time.Time
	lastBytes  int64
}

func newProgressMeter(s *Service, p model.TransferProgress) *progressMeter {
	s.mu.Lock()
	started := s.active[p.TransferID].started
	s.mu.Unlock()
	if started.IsZero() {
		started = time.Now()
	}
	return &progressMeter{
		service: s,
		p:       p,
		started: started,
	}
}

func (m *progressMeter) snapshotBytesDone() int64 {
	return m.bytesDone.Load()
}

func (m *progressMeter) emitLocked(now time.Time, done int64) model.TransferProgress {
	base := m.lastEmit
	if base.IsZero() {
		base = m.started
	}
	if now.After(base) {
		rate := int64(float64(done-m.lastBytes) / now.Sub(base).Seconds())
		if m.p.BytesPerSec == 0 {
			m.p.BytesPerSec = rate
		} else {
			m.p.BytesPerSec = (m.p.BytesPerSec*3 + rate) / 4
		}
	}
	m.lastEmit = now
	m.lastEmitNs.Store(now.UnixNano())
	m.lastBytes = done
	m.p.BytesDone = done
	m.p.UpdatedAt = now.UnixMilli()
	snap := m.p
	m.service.mu.Lock()
	m.service.progress[snap.TransferID] = snap
	m.service.mu.Unlock()
	return snap
}

func (m *progressMeter) advance(n int) {
	if n <= 0 {
		return
	}
	done := m.bytesDone.Add(int64(n))
	nowNs := time.Now().UnixNano()
	if prev := m.lastEmitNs.Load(); prev != 0 && nowNs-prev < int64(100*time.Millisecond) {
		return
	}
	m.mu.Lock()
	now := time.Now()
	if !m.lastEmit.IsZero() && now.Sub(m.lastEmit) < 100*time.Millisecond {
		m.mu.Unlock()
		return
	}
	snap := m.emitLocked(now, done)
	m.mu.Unlock()
	m.service.emit("sftp:progress", snap)
}

func (m *progressMeter) updateLabel(name string, force bool) {
	m.mu.Lock()
	m.p.FileName = name
	now := time.Now()
	if !force && !m.lastEmit.IsZero() && now.Sub(m.lastEmit) < 100*time.Millisecond {
		m.service.mu.Lock()
		snap := m.p
		snap.BytesDone = m.bytesDone.Load()
		m.service.progress[snap.TransferID] = snap
		m.service.mu.Unlock()
		m.mu.Unlock()
		return
	}
	snap := m.emitLocked(now, m.bytesDone.Load())
	m.mu.Unlock()
	m.service.emit("sftp:progress", snap)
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

type plannedUpload struct {
	index      int
	localPath  string
	remotePath string
	fileName   string
	size       int64
}

type uploadPlan struct {
	baseName   string
	remoteRoot string
	localRoot  string
	dirs       []string
	files      []plannedUpload
	totalBytes int64
}

func pathDepth(p string) int {
	trimmed := strings.Trim(path.Clean(p), "/")
	if trimmed == "" || trimmed == "." {
		return 0
	}
	return strings.Count(trimmed, "/") + 1
}

func collectUploadPlan(paths []string, remoteDir string, singleFolder bool) (uploadPlan, error) {
	var plan uploadPlan
	dirSet := make(map[string]struct{})
	addDir := func(d string) {
		clean := path.Clean(d)
		if clean == "" || clean == "." || clean == "/" {
			return
		}
		dirSet[clean] = struct{}{}
	}
	for _, rawLocal := range paths {
		local := filepath.Clean(strings.TrimSpace(rawLocal))
		if singleFolder {
			if local == "" || local == "." {
				return uploadPlan{}, errors.New("local directory path is required")
			}
			info, err := os.Stat(local)
			if err != nil {
				return uploadPlan{}, err
			}
			if !info.IsDir() {
				return uploadPlan{}, fmt.Errorf("%q is not a directory", local)
			}
			baseName := filepath.Base(local)
			if baseName == "" || baseName == "." || baseName == ".." || baseName == string(filepath.Separator) || strings.ContainsAny(baseName, `/\`) {
				return uploadPlan{}, fmt.Errorf("invalid directory name %q", baseName)
			}
			plan.baseName = baseName
			plan.localRoot = local
			plan.remoteRoot = path.Join(remoteDir, baseName)
		}
		root := path.Join(remoteDir, filepath.Base(local))
		err := filepath.WalkDir(local, func(name string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if singleFolder && name != local && entry.Type()&os.ModeSymlink != 0 {
				return nil
			}
			rel, err := filepath.Rel(local, name)
			if err != nil {
				return err
			}
			remote := path.Join(root, filepath.ToSlash(rel))
			if entry.IsDir() {
				addDir(remote)
				return nil
			}
			if !entry.Type().IsRegular() {
				return nil
			}
			info, err := entry.Info()
			if err != nil {
				return err
			}
			plan.files = append(plan.files, plannedUpload{
				index:      len(plan.files),
				localPath:  name,
				remotePath: remote,
				fileName:   entry.Name(),
				size:       info.Size(),
			})
			plan.totalBytes += info.Size()
			return nil
		})
		if err != nil {
			return uploadPlan{}, err
		}
	}
	plan.dirs = make([]string, 0, len(dirSet))
	for d := range dirSet {
		plan.dirs = append(plan.dirs, d)
	}
	sort.Slice(plan.dirs, func(i, j int) bool {
		di, dj := pathDepth(plan.dirs[i]), pathDepth(plan.dirs[j])
		if di != dj {
			return di < dj
		}
		return plan.dirs[i] < plan.dirs[j]
	})
	return plan, nil
}

func ensureRemoteDirs(ctx context.Context, c *sftp.Client, dirs []string) error {
	if len(dirs) == 0 {
		return nil
	}
	dirSet := make(map[string]struct{}, len(dirs))
	for _, d := range dirs {
		dirSet[d] = struct{}{}
	}
	var roots []string
	levels := make(map[int][]string)
	var depths []int
	for _, d := range dirs {
		parent := path.Dir(d)
		if _, hasParent := dirSet[parent]; !hasParent {
			roots = append(roots, d)
			continue
		}
		depth := pathDepth(d)
		if _, ok := levels[depth]; !ok {
			depths = append(depths, depth)
		}
		levels[depth] = append(levels[depth], d)
	}
	for _, r := range roots {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := c.MkdirAll(r); err != nil {
			return err
		}
	}
	sort.Ints(depths)
	for _, depth := range depths {
		if err := runConcurrent(ctx, levels[depth], sftpMetadataWorkers, func(d string) error {
			if err := c.Mkdir(d); err != nil {
				if info, statErr := c.Stat(d); statErr == nil && info.IsDir() {
					return nil
				}
				return c.MkdirAll(d)
			}
			return nil
		}); err != nil {
			return err
		}
	}
	return nil
}

func formatFolderTaskName(baseName string, doneFiles, totalFiles int) string {
	if totalFiles == 0 {
		return fmt.Sprintf("%s (空目录)", baseName)
	}
	return fmt.Sprintf("%s (%d/%d 个文件)", baseName, doneFiles, totalFiles)
}

func (s *Service) UploadPaths(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, dir string, paths []string) ([]string, error) {
	if len(paths) == 0 {
		return []string{}, nil
	}
	plan, err := collectUploadPlan(paths, dir, false)
	if err != nil {
		return nil, err
	}
	batch, cancel := context.WithCancel(ctx)
	defer cancel()
	client, finish, err := open(batch)
	if err != nil {
		return nil, err
	}
	defer finish()
	if err := ensureRemoteDirs(batch, client, plan.dirs); err != nil {
		return nil, err
	}
	uploaded := make([]string, len(plan.files))
	uploadErr := runConcurrent(batch, plan.files, maxTransferWorkers, func(item plannedUpload) error {
		p := model.TransferProgress{
			SessionID:  id,
			Direction:  "upload",
			FileName:   item.fileName,
			LocalPath:  item.localPath,
			RemotePath: item.remotePath,
			BytesTotal: item.size,
		}
		err := s.transfer(batch, p, func(fileCtx context.Context, tp *model.TransferProgress) error {
			stop := context.AfterFunc(fileCtx, cancel)
			defer stop()
			f, err := os.Open(item.localPath)
			if err != nil {
				return err
			}
			meter := newProgressMeter(s, *tp)
			temp := path.Join(path.Dir(tp.RemotePath), ".arcssh-"+tp.TransferID)
			err = s.uploadWithMeter(fileCtx, client, cleanup, f, temp, tp.RemotePath, item.size, meter)
			tp.BytesDone = meter.snapshotBytesDone()
			return errors.Join(err, f.Close())
		})
		if err == nil {
			uploaded[item.index] = item.remotePath
		}
		return err
	})
	result := make([]string, 0, len(plan.files))
	for _, r := range uploaded {
		if r != "" {
			result = append(result, r)
		}
	}
	return result, uploadErr
}

// UploadDirectory recursively uploads localDir into remoteDir as a single aggregated task using up to 4 workers.
func (s *Service) UploadDirectory(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, remoteDir, localDir string) ([]string, error) {
	plan, err := collectUploadPlan([]string{localDir}, remoteDir, true)
	if err != nil {
		return nil, err
	}
	uploadCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	client, finish, err := open(uploadCtx)
	if err != nil {
		return nil, err
	}
	defer finish()

	totalFiles := len(plan.files)
	progress := s.register(model.TransferProgress{
		SessionID:  id,
		Direction:  "upload",
		FileName:   formatFolderTaskName(plan.baseName, 0, totalFiles),
		RemotePath: plan.remoteRoot,
		LocalPath:  plan.localRoot,
		BytesTotal: plan.totalBytes,
	}, cancel)
	s.emit("sftp:progress", progress)
	meter := newProgressMeter(s, progress)

	uploaded := make([]string, totalFiles)
	var completed atomic.Int64
	runErr := ensureRemoteDirs(uploadCtx, client, plan.dirs)
	if runErr == nil {
		runErr = runConcurrent(uploadCtx, plan.files, maxTransferWorkers, func(item plannedUpload) error {
			f, err := os.Open(item.localPath)
			if err != nil {
				return err
			}
			temp := path.Join(path.Dir(item.remotePath), fmt.Sprintf(".arcssh-%s-%d", progress.TransferID, item.index))
			err = errors.Join(s.uploadWithMeter(uploadCtx, client, cleanup, f, temp, item.remotePath, item.size, meter), f.Close())
			if err == nil {
				uploaded[item.index] = item.remotePath
				done := int(completed.Add(1))
				meter.updateLabel(formatFolderTaskName(plan.baseName, done, totalFiles), done == totalFiles || totalFiles <= 16)
			}
			return err
		})
	}
	progress.BytesDone = meter.snapshotBytesDone()
	if runErr == nil {
		progress.FileName = formatFolderTaskName(plan.baseName, totalFiles, totalFiles)
	} else {
		progress.FileName = formatFolderTaskName(plan.baseName, int(completed.Load()), totalFiles)
	}
	finalErr := s.complete(uploadCtx, progress, runErr)
	result := make([]string, 0, totalFiles)
	for _, r := range uploaded {
		if r != "" {
			result = append(result, r)
		}
	}
	return result, finalErr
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

func (s *Service) upload(ctx context.Context, c *sftp.Client, cleanup func(string) error, from io.Reader, p *model.TransferProgress) error {
	meter := newProgressMeter(s, *p)
	temp := path.Join(path.Dir(p.RemotePath), ".arcssh-"+p.TransferID)
	err := s.uploadWithMeter(ctx, c, cleanup, from, temp, p.RemotePath, p.BytesTotal, meter)
	p.BytesDone = meter.snapshotBytesDone()
	return err
}

func (s *Service) uploadWithMeter(ctx context.Context, c *sftp.Client, cleanup func(string) error, from io.Reader, temp, remotePath string, size int64, meter *progressMeter) (err error) {
	f, err := c.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil && cleanup != nil {
			if cleanupErr := cleanup(temp); cleanupErr != nil {
				err = errors.Join(err, fmt.Errorf("remove temporary upload: %w", cleanupErr))
			}
		}
	}()
	_, copyErr := f.ReadFrom(progressReader{from, meter, size})
	if err := errors.Join(copyErr, f.Close(), ctx.Err()); err != nil {
		return err
	}
	return replace(c, temp, remotePath)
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
	meter := newProgressMeter(s, *p)
	_, copyErr := source.WriteTo(progressWriter{target, meter})
	p.BytesDone = meter.snapshotBytesDone()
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

type plannedDownload struct {
	remote string
	local  string
	name   string
	size   int64
}

type downloadDirScan struct {
	remote string
	local  string
}

// DownloadPaths recursively downloads remote files and directories into localDir using concurrent workers.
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

	var (
		mu        sync.Mutex
		localDirs = make(map[string]struct{})
		jobs      []plannedDownload
		pending   []downloadDirScan
	)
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
		dest, err := safeLocalChild(localDir, path.Base(cleaned))
		if err != nil {
			return err
		}
		if info.IsDir() {
			localDirs[dest] = struct{}{}
			pending = append(pending, downloadDirScan{remote: cleaned, local: dest})
		} else if info.Mode().IsRegular() {
			jobs = append(jobs, plannedDownload{remote: cleaned, local: dest, name: info.Name(), size: info.Size()})
		}
	}

	for len(pending) > 0 {
		var next []downloadDirScan
		err := runConcurrent(batch, pending, sftpMetadataWorkers, func(d downloadDirScan) error {
			rows, err := c.ReadDir(d.remote)
			if err != nil {
				return err
			}
			if err := validateDeleteChildren(rows); err != nil {
				return err
			}
			var subDirs []downloadDirScan
			var fileJobs []plannedDownload
			for _, row := range rows {
				if row.Mode()&os.ModeSymlink != 0 {
					continue
				}
				childLocal, err := safeLocalChild(d.local, row.Name())
				if err != nil {
					return err
				}
				childRemote := path.Join(d.remote, row.Name())
				if row.IsDir() {
					subDirs = append(subDirs, downloadDirScan{remote: childRemote, local: childLocal})
				} else if row.Mode().IsRegular() {
					fileJobs = append(fileJobs, plannedDownload{
						remote: childRemote,
						local:  childLocal,
						name:   row.Name(),
						size:   row.Size(),
					})
				}
			}
			mu.Lock()
			for _, sd := range subDirs {
				localDirs[sd.local] = struct{}{}
				next = append(next, sd)
			}
			jobs = append(jobs, fileJobs...)
			mu.Unlock()
			return nil
		})
		if err != nil {
			return err
		}
		pending = next
	}

	for d := range localDirs {
		if err := os.MkdirAll(d, 0755); err != nil {
			return err
		}
	}

	return runConcurrent(batch, jobs, maxTransferWorkers, func(job plannedDownload) error {
		p := model.TransferProgress{
			SessionID:  id,
			Direction:  "download",
			FileName:   job.name,
			RemotePath: job.remote,
			LocalPath:  job.local,
			BytesTotal: job.size,
		}
		return s.transfer(batch, p, func(fileCtx context.Context, tp *model.TransferProgress) error {
			stop := context.AfterFunc(fileCtx, cancel)
			defer stop()
			return s.downloadFile(fileCtx, c, job.remote, job.local, tp)
		})
	})
}
