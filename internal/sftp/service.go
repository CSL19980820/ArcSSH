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
	"time"

	"github.com/pkg/sftp"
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

func List(c *sftp.Client, dir string, showHidden bool) ([]model.SftpEntry, error) {
	entries, err := c.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	result := make([]model.SftpEntry, 0, len(entries))
	for _, item := range entries {
		name := item.Name()
		if !showHidden && strings.HasPrefix(name, ".") {
			continue
		}
		target := path.Join(dir, name)
		isLink := item.Mode()&os.ModeSymlink != 0
		row := model.SftpEntry{Name: name, Path: target, IsDir: item.IsDir(), IsSymlink: isLink, Size: item.Size(), Mode: item.Mode().String(), PermOctal: fmt.Sprintf("%04o", octalPerm(item.Mode())), ModTime: item.ModTime().UnixMilli()}
		if isLink {
			if link, err := c.ReadLink(target); err == nil {
				row.LinkTarget = link
			}
			resolved, statErr := c.Stat(target)
			row.IsDir = statErr == nil && resolved.IsDir()
		}
		result = append(result, row)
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

func Delete(c *sftp.Client, target string) error {
	parent, leaf := path.Split(strings.TrimRight(target, "/"))
	if leaf == "" || leaf == "." || leaf == ".." {
		return errors.New("cannot delete root or current directory")
	}
	if parent == "" {
		parent = "."
	}
	resolved, err := c.RealPath(parent)
	if err != nil {
		return err
	}
	cwd, err := c.Getwd()
	if err != nil {
		return err
	}
	target = path.Join(resolved, leaf)
	if target == "/" || target == cwd || strings.HasPrefix(cwd, target+"/") {
		return errors.New("cannot delete root or current directory")
	}
	return deleteTree(c, target)
}

func deleteTree(c *sftp.Client, target string) error {
	info, err := c.Lstat(target)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return c.Remove(target)
	}
	rows, err := c.ReadDir(target)
	if err != nil {
		return err
	}
	if err := validateDeleteChildren(rows); err != nil {
		return err
	}
	for _, row := range rows {
		if err := deleteTree(c, path.Join(target, row.Name())); err != nil {
			return err
		}
	}
	return c.RemoveDirectory(target)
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

func (s *Service) DownloadToPath(ctx context.Context, open OpenTransfer, id, remote, local string) error {
	return s.transfer(ctx, model.TransferProgress{SessionID: id, Direction: "download", FileName: path.Base(remote), RemotePath: remote, LocalPath: local}, func(ctx context.Context, p *model.TransferProgress) error {
		c, finish, err := open(ctx)
		if err != nil {
			return err
		}
		defer finish()
		source, err := c.Open(remote)
		if err != nil {
			return err
		}
		defer source.Close()
		info, err := source.Stat()
		if err != nil {
			return err
		}
		p.BytesTotal = info.Size()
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
	})
}
