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

	"github.com/google/uuid"
	"github.com/pkg/sftp"
)

const TextLimit = 2 * 1024 * 1024

type OpenTransfer func(context.Context) (*sftp.Client, func(), error)

type Service struct {
	mu     sync.Mutex
	active map[string]context.CancelFunc
	emit   func(string, any)
}

func New(emit func(string, any)) *Service {
	return &Service{active: make(map[string]context.CancelFunc), emit: emit}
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
			row.LinkTarget, err = c.ReadLink(target)
			if err != nil {
				return nil, err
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

func ReadText(c *sftp.Client, target string) (string, error) {
	f, err := c.Open(target)
	if err != nil {
		return "", err
	}
	data, readErr := io.ReadAll(io.LimitReader(f, TextLimit+1))
	if err := errors.Join(readErr, f.Close()); err != nil {
		return "", err
	}
	if len(data) > TextLimit {
		return "", errors.New("text file exceeds 2 MB")
	}
	return string(data), nil
}

func WriteText(c *sftp.Client, target, content string) (err error) {
	info, err := c.Stat(target)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	temp := path.Join(path.Dir(target), ".arcssh-"+uuid.NewString())
	f, err := c.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			if cleanupErr := c.Remove(temp); cleanupErr != nil && !errors.Is(cleanupErr, os.ErrNotExist) {
				err = errors.Join(err, fmt.Errorf("remove temporary file: %w", cleanupErr))
			}
		}
	}()
	_, writeErr := io.WriteString(f, content)
	if err = errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	if info != nil {
		mode := info.Mode() & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky)
		if err = c.Chmod(temp, mode); err != nil {
			return err
		}
	}
	return replace(c, temp, target)
}

func replace(c *sftp.Client, source, target string) error {
	if _, ok := c.HasExtension("posix-rename@openssh.com"); ok {
		return c.PosixRename(source, target)
	}
	return c.Rename(source, target)
}

func (s *Service) Cancel(id string) error {
	s.mu.Lock()
	cancel, ok := s.active[id]
	s.mu.Unlock()
	if !ok {
		return fmt.Errorf("transfer %q not active", id)
	}
	cancel()
	return nil
}

func (s *Service) transfer(parent context.Context, p model.TransferProgress, action func(context.Context, *model.TransferProgress) error) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	p.TransferID = uuid.NewString()
	p.Status = "running"
	s.mu.Lock()
	s.active[p.TransferID] = cancel
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.active, p.TransferID)
		s.mu.Unlock()
	}()
	s.emit("sftp:progress", p)
	err := action(ctx, &p)
	if err != nil && ctx.Err() != nil {
		if !errors.Is(err, ctx.Err()) {
			err = errors.Join(ctx.Err(), err)
		}
		p.Status = "cancelled"
	} else if err != nil {
		p.Status = "error"
	} else {
		p.Status = "done"
	}
	if err != nil {
		p.Error = err.Error()
	}
	s.emit("sftp:progress", p)
	return err
}

func (s *Service) copy(ctx context.Context, to io.Writer, from io.Reader, p *model.TransferProgress) error {
	buf := make([]byte, 64*1024)
	var progressAt time.Time
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, readErr := from.Read(buf)
		if n > 0 {
			written, err := to.Write(buf[:n])
			p.BytesDone += int64(written)
			if err != nil {
				return err
			}
			if written != n {
				return io.ErrShortWrite
			}
			if now := time.Now(); now.Sub(progressAt) >= 100*time.Millisecond {
				s.emit("sftp:progress", *p)
				progressAt = now
			}
		}
		if readErr == io.EOF {
			return ctx.Err()
		}
		if readErr != nil {
			return readErr
		}
	}
}

func (s *Service) UploadPaths(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, dir string, paths []string) ([]string, error) {
	result := make([]string, 0, len(paths))
	for _, local := range paths {
		name := filepath.Base(local)
		remote := path.Join(dir, name)
		err := s.transfer(ctx, model.TransferProgress{SessionID: id, Direction: "upload", FileName: name, LocalPath: local, RemotePath: remote}, func(ctx context.Context, p *model.TransferProgress) error {
			f, err := os.Open(local)
			if err != nil {
				return err
			}
			defer f.Close()
			info, err := f.Stat()
			if err != nil {
				return err
			}
			if !info.Mode().IsRegular() {
				return fmt.Errorf("%s is not a regular file", local)
			}
			p.BytesTotal = info.Size()
			return s.upload(ctx, open, cleanup, f, p)
		})
		if err != nil {
			return result, err
		}
		result = append(result, remote)
	}
	return result, nil
}

func (s *Service) UploadBytes(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, remote string, from io.Reader, size int64) error {
	return s.transfer(ctx, model.TransferProgress{SessionID: id, Direction: "upload", FileName: path.Base(remote), RemotePath: remote, BytesTotal: size}, func(ctx context.Context, p *model.TransferProgress) error {
		return s.upload(ctx, open, cleanup, from, p)
	})
}

func (s *Service) upload(ctx context.Context, open OpenTransfer, cleanup func(string) error, from io.Reader, p *model.TransferProgress) (err error) {
	c, finish, err := open(ctx)
	if err != nil {
		return err
	}
	temp := path.Join(path.Dir(p.RemotePath), ".arcssh-"+p.TransferID)
	defer func() {
		finish()
		if err != nil {
			if cleanupErr := cleanup(temp); cleanupErr != nil {
				err = errors.Join(err, fmt.Errorf("remove temporary upload: %w", cleanupErr))
			}
		}
	}()
	f, err := c.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	copyErr := s.copy(ctx, f, from, p)
	if err := errors.Join(copyErr, f.Close()); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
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
		copyErr := s.copy(ctx, target, source, p)
		if err := errors.Join(copyErr, target.Close()); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		return os.Rename(target.Name(), local)
	})
}
