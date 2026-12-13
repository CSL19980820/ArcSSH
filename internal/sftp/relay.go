package sftp

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/pkg/sftp"
)

type CleanupRelay func(func(*sftp.Client) error) error

type relayEntry struct {
	rel  string
	mode os.FileMode
}

func planTree(c *sftp.Client, root string, rootInfo os.FileInfo, skipLinks bool) ([]relayEntry, int64, error) {
	var list []relayEntry
	var total int64
	var walk func(string, os.FileInfo) error
	walk = func(rel string, info os.FileInfo) error {
		p := path.Join(root, rel)
		if !info.IsDir() && !info.Mode().IsRegular() {
			return fmt.Errorf("unsupported relay source %q", p)
		}
		list = append(list, relayEntry{rel, info.Mode()})
		if !info.IsDir() {
			total += info.Size()
			return nil
		}
		rows, err := c.ReadDir(p)
		if err != nil {
			return err
		}
		if err := validateDeleteChildren(rows); err != nil {
			return err
		}
		for _, row := range rows {
			if skipLinks && row.Mode()&os.ModeSymlink != 0 {
				continue
			}
			if err := walk(path.Join(rel, row.Name()), row); err != nil {
				return err
			}
		}
		return nil
	}
	err := walk("", rootInfo)
	return list, total, err
}
func absent(c *sftp.Client, p string) error {
	_, err := c.Lstat(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err == nil {
		return fmt.Errorf("relay destination %q already exists", p)
	}
	return err
}

func relaySource(c *sftp.Client, name string, follow bool) (string, os.FileInfo, error) {
	info, err := c.Lstat(name)
	if err != nil {
		return "", nil, err
	}
	root, err := c.RealPath(name)
	if err != nil {
		return "", nil, err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return root, info, nil
	}
	if !follow {
		return "", nil, fmt.Errorf("relay source %q is a symlink", name)
	}
	info, err = c.Stat(name)
	if err != nil {
		return "", nil, err
	}
	// OpenSSH resolves links in REALPATH. Some v3 servers only clean the input.
	for range 40 {
		target, err := c.Lstat(root)
		if err != nil {
			return "", nil, err
		}
		if target.Mode()&os.ModeSymlink == 0 {
			return root, info, nil
		}
		link, err := c.ReadLink(root)
		if err != nil {
			return "", nil, err
		}
		if !path.IsAbs(link) {
			link = path.Join(path.Dir(root), link)
		}
		root, err = c.RealPath(link)
		if err != nil {
			return "", nil, err
		}
	}
	return "", nil, fmt.Errorf("too many symlinks resolving %q", name)
}

func prepareRelay(src, dst *sftp.Client, sameEndpoint, overwrite, desktopLinks bool, srcPath, dstPath string) (string, string, []relayEntry, int64, error) {
	root, sourceInfo, err := relaySource(src, srcPath, desktopLinks)
	if err != nil {
		return "", "", nil, 0, err
	}
	parent, err := dst.RealPath(path.Dir(dstPath))
	if err != nil {
		return "", "", nil, 0, err
	}
	target := path.Join(parent, path.Base(dstPath))
	if sameEndpoint && (root == target || strings.HasPrefix(target, strings.TrimRight(root, "/")+"/")) {
		return "", "", nil, 0, fmt.Errorf("overlapping relay paths %q and %q", root, target)
	}
	if overwrite {
		info, err := dst.Lstat(target)
		if err == nil && (!info.Mode().IsRegular() || !sourceInfo.Mode().IsRegular()) {
			return "", "", nil, 0, fmt.Errorf("overwrite requires regular source and destination files: %q", target)
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", "", nil, 0, err
		}
	} else if err := absent(dst, target); err != nil {
		return "", "", nil, 0, err
	}
	entries, total, err := planTree(src, root, sourceInfo, desktopLinks)
	if err != nil {
		return "", "", nil, 0, err
	}
	return root, target, entries, total, nil
}

// Relay copies srcPath on src to non-existent dstPath on dst synchronously using temporary staging.
func (s *Service) Relay(ctx context.Context, src, dst *sftp.Client, sameEndpoint bool, srcPath, dstPath string, cleanup CleanupRelay) (int64, error) {
	root, target, entries, total, err := prepareRelay(src, dst, sameEndpoint, false, false, srcPath, dstPath)
	if err != nil {
		return 0, err
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	p := s.register(model.TransferProgress{
		Direction:  "relay",
		SrcPath:    srcPath,
		RemotePath: dstPath,
		FileName:   path.Base(target),
		BytesTotal: total,
	}, cancel)
	err = s.runRelay(runCtx, src, dst, root, target, entries, &p, false, cleanup)
	err = s.complete(runCtx, p, err)
	return p.BytesDone, err
}

// StartRelay takes ownership of both channels and finish on entry, including planning failures.
func (s *Service) StartRelay(ctx context.Context, cancel context.CancelFunc, src, dst *sftp.Client, sameEndpoint, overwrite bool, p model.TransferProgress, finish func(), cleanup CleanupRelay) (string, error) {
	accepted := false
	defer func() {
		if !accepted {
			finish()
		}
	}()
	root, target, entries, total, err := prepareRelay(src, dst, sameEndpoint, overwrite, true, p.SrcPath, p.RemotePath)
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.BytesTotal = total
	p = s.register(p, cancel)
	accepted = true
	id := p.TransferID
	go func() {
		defer finish()
		defer cancel()
		s.emit("sftp:progress", p)
		err := s.runRelay(ctx, src, dst, root, target, entries, &p, overwrite, cleanup)
		s.complete(ctx, p, err)
	}()
	return id, nil
}
func (s *Service) runRelay(ctx context.Context, src, dst *sftp.Client, root, target string, entries []relayEntry, p *model.TransferProgress, overwrite bool, cleanup CleanupRelay) (err error) {
	stage := path.Join(path.Dir(target), ".arcssh-"+p.TransferID)
	created, sealed := 0, len(entries)
	defer func() {
		if err == nil || created == 0 {
			return
		}
		cleanupErr := cleanup(func(c *sftp.Client) error {
			// Restore owner access to finalized directories before removing our own entries.
			for i := sealed; i < created; i++ {
				e := entries[i]
				if e.mode.IsDir() && e.mode.Perm()&0700 != 0700 {
					if err := c.Chmod(path.Join(stage, e.rel), 0700); err != nil {
						return err
					}
				}
			}
			for i := created - 1; i >= 0; i-- {
				e := entries[i]
				name := path.Join(stage, e.rel)
				var err error
				if e.mode.IsDir() {
					err = c.RemoveDirectory(name)
				} else {
					err = c.Remove(name)
				}
				if err != nil && !errors.Is(err, os.ErrNotExist) {
					return fmt.Errorf("remove %q: %w", name, err)
				}
			}
			return nil
		})
		if cleanupErr != nil {
			err = errors.Join(err, fmt.Errorf("cleanup %q: %w", stage, cleanupErr))
		}
	}()
	meter := newProgressMeter(s, *p)
	for i, e := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		source := path.Join(root, e.rel)
		out := path.Join(stage, e.rel)
		if e.mode.IsDir() {
			if err := dst.Mkdir(out); err != nil {
				return err
			}
			created = i + 1
			// A partially staged tree belongs exclusively to this transfer.
			if err := dst.Chmod(out, 0700); err != nil {
				return err
			}
			continue
		}
		real, err := src.RealPath(source)
		if err != nil {
			return err
		}
		if real != source {
			return fmt.Errorf("relay source %q became a symlink", source)
		}
		info, err := src.Lstat(source)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("relay source changed: %q", source)
		}
		in, err := src.Open(source)
		if err != nil {
			return err
		}
		f, err := dst.OpenFile(out, os.O_CREATE|os.O_EXCL|os.O_WRONLY)
		if err != nil {
			return errors.Join(err, in.Close())
		}
		created = i + 1
		if err := dst.Chmod(out, e.mode.Perm()); err != nil {
			return errors.Join(err, f.Close(), in.Close())
		}
		if err := errors.Join(copyRelay(ctx, src, in, f, meter, info.Size()), f.Close(), in.Close()); err != nil {
			p.BytesDone = meter.snapshotBytesDone()
			return err
		}
	}
	p.BytesDone = meter.snapshotBytesDone()
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		if e.mode.IsDir() && e.mode.Perm() != 0700 {
			sealed = i
			if err := dst.Chmod(path.Join(stage, e.rel), e.mode.Perm()); err != nil {
				return err
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if overwrite && entries[0].mode.IsRegular() {
		return replace(dst, stage, target)
	}
	if err := absent(dst, target); err != nil {
		return err
	}
	// SFTP v3 RENAME rejects an existing target; POSIX rename would replace it.
	return dst.Rename(stage, target)
}
func (s *Service) register(p model.TransferProgress, cancel context.CancelFunc) model.TransferProgress {
	now := time.Now()
	p.TransferID = uuid.NewString()
	p.Status = "running"
	p.StartedAt = now.UnixMilli()
	p.UpdatedAt = p.StartedAt
	s.mu.Lock()
	defer s.mu.Unlock()
	s.active[p.TransferID] = activeTransfer{cancel, now}
	s.progress[p.TransferID] = p
	return p
}
func (s *Service) complete(ctx context.Context, p model.TransferProgress, err error) error {
	now := time.Now()
	p.UpdatedAt = now.UnixMilli()
	p.Status = "done"
	if err != nil {
		p.Status = "error"
		if ctx.Err() != nil {
			p.Status = "cancelled"
			err = errors.Join(ctx.Err(), err)
		}
		p.Error = err.Error()
	}
	s.mu.Lock()
	elapsed := now.Sub(s.active[p.TransferID].started)
	if p.BytesDone > 0 {
		if elapsed <= 0 {
			elapsed = time.Microsecond
		}
		p.BytesPerSec = int64(float64(p.BytesDone) / elapsed.Seconds())
	}
	if p.Status == "done" {
		p.BytesTotal = p.BytesDone
	}
	delete(s.active, p.TransferID)
	s.progress[p.TransferID] = p
	s.recent = append(s.recent, p.TransferID)
	if len(s.recent) > 128 {
		delete(s.progress, s.recent[0])
		s.recent = s.recent[1:]
	}
	s.mu.Unlock()
	s.emit("sftp:progress", p)
	return err
}
func (s *Service) GetTransfer(id string) (model.TransferProgress, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.progress[id]
	if !ok {
		return p, fmt.Errorf("transfer %q not found", id)
	}
	return p, nil
}
