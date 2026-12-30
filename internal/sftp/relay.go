package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// TryRemoteSameHostCopy attempts zero-network remote `cp -a` on the same host before falling back
// to SFTP memory-pipeline relay. Returns nil if the remote copy succeeded.
func TryRemoteSameHostCopy(ctx context.Context, sshClient *ssh.Client, srcPath, dstPath string, overwrite bool) error {
	if sshClient == nil {
		return errors.New("SSH client is nil")
	}
	cleanSrc := path.Clean(strings.TrimRight(srcPath, "/"))
	cleanDst := path.Clean(strings.TrimRight(dstPath, "/"))
	if cleanSrc == "" || cleanDst == "" || cleanSrc == cleanDst {
		return errors.New("source and destination must differ")
	}
	if strings.HasPrefix(cleanDst, strings.TrimRight(cleanSrc, "/")+"/") {
		return errors.New("cannot copy directory inside itself")
	}
	sess, err := sshClient.NewSession()
	if err != nil {
		return err
	}
	defer sess.Close()
	stop := context.AfterFunc(ctx, func() { _ = sess.Close() })
	defer stop()

	var cmd string
	if overwrite {
		cmd = fmt.Sprintf("cp -af -- %s %s", ShellQuote(cleanSrc), ShellQuote(cleanDst))
	} else {
		cmd = fmt.Sprintf("[ ! -e %s ] && cp -a -- %s %s", ShellQuote(cleanDst), ShellQuote(cleanSrc), ShellQuote(cleanDst))
	}
	var stderr bytes.Buffer
	sess.Stderr = &stderr
	if err := sess.Run(cmd); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg != "" {
			return fmt.Errorf("remote cp -a failed: %s (%w)", msg, err)
		}
		return err
	}
	return nil
}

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
	var (
		createdMu    sync.Mutex
		createdDirs  []relayEntry
		createdFiles []string
		sealedDirs   = make(map[string]struct{})
	)
	defer func() {
		createdMu.Lock()
		hasCreated := len(createdDirs) > 0 || len(createdFiles) > 0
		dirsSnap := append([]relayEntry(nil), createdDirs...)
		filesSnap := append([]string(nil), createdFiles...)
		sealedSnap := sealedDirs
		createdMu.Unlock()
		if err == nil || !hasCreated {
			return
		}
		cleanupErr := cleanup(func(c *sftp.Client) error {
			// Restore owner access to finalized directories before removing our own entries.
			for _, e := range dirsSnap {
				if _, isSealed := sealedSnap[e.rel]; isSealed && e.mode.Perm()&0700 != 0700 {
					if err := c.Chmod(path.Join(stage, e.rel), 0700); err != nil {
						return err
					}
				}
			}
			for _, fName := range filesSnap {
				if err := c.Remove(fName); err != nil && !errors.Is(err, os.ErrNotExist) {
					return fmt.Errorf("remove %q: %w", fName, err)
				}
			}
			for i := len(dirsSnap) - 1; i >= 0; i-- {
				name := path.Join(stage, dirsSnap[i].rel)
				if err := c.RemoveDirectory(name); err != nil && !errors.Is(err, os.ErrNotExist) {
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

	var dirEntries []relayEntry
	var fileEntries []relayEntry
	for _, e := range entries {
		if e.mode.IsDir() {
			dirEntries = append(dirEntries, e)
		} else {
			fileEntries = append(fileEntries, e)
		}
	}

	// Step 1: create directory skeleton in depth order with exclusive 0700 permissions.
	for _, e := range dirEntries {
		if err := ctx.Err(); err != nil {
			return err
		}
		out := path.Join(stage, e.rel)
		if err := dst.Mkdir(out); err != nil {
			return err
		}
		createdMu.Lock()
		createdDirs = append(createdDirs, e)
		createdMu.Unlock()
		if err := dst.Chmod(out, 0700); err != nil {
			return err
		}
	}

	// Step 2: transfer regular files with up to 4 concurrent zero-disk relay pipelines.
	workers := 1
	if len(fileEntries) > 1 {
		workers = maxTransferWorkers
	}
	if err := runConcurrent(ctx, fileEntries, workers, func(e relayEntry) error {
		source := path.Join(root, e.rel)
		out := path.Join(stage, e.rel)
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
		createdMu.Lock()
		createdFiles = append(createdFiles, out)
		createdMu.Unlock()
		if err := dst.Chmod(out, e.mode.Perm()); err != nil {
			return errors.Join(err, f.Close(), in.Close())
		}
		return errors.Join(copyRelay(ctx, src, in, f, meter, info.Size()), f.Close(), in.Close())
	}); err != nil {
		p.BytesDone = meter.snapshotBytesDone()
		return err
	}

	p.BytesDone = meter.snapshotBytesDone()
	for i := len(dirEntries) - 1; i >= 0; i-- {
		e := dirEntries[i]
		if e.mode.Perm() != 0700 {
			createdMu.Lock()
			sealedDirs[e.rel] = struct{}{}
			createdMu.Unlock()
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
func (s *Service) register(p model.TransferProgress, cancel context.CancelFunc, roots ...batchRoot) model.TransferProgress {
	return s.registerTransfer(context.Background(), p, cancel, nil, roots...)
}

func (s *Service) registerTransfer(ctx context.Context, p model.TransferProgress, cancel context.CancelFunc, approved os.FileInfo, roots ...batchRoot) model.TransferProgress {
	now := time.Now()
	if p.TransferID == "" {
		p.TransferID = uuid.NewString()
	}
	p.Status = "running"
	p.Paused = false
	p.Error = ""
	if p.StartedAt == 0 {
		p.StartedAt = now.UnixMilli()
	}
	p.UpdatedAt = now.UnixMilli()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.records == nil {
		s.records = make(map[string]model.TransferRecord)
	}
	last, known := s.records[p.TransferID]
	if known {
		// A retry may vacate a history slot or restore an older, omitted item.
		s.history.candidates = nil
		// Eviction of a previous attempt must not erase a running retry.
		if i := slices.Index(s.recent, p.TransferID); i >= 0 {
			s.recent = slices.Delete(s.recent, i, i+1)
		}
		// A retry can start in the same millisecond as the previous end event.
		p.StartedAt = max(p.StartedAt, last.UpdatedAt+1)
		p.UpdatedAt = max(p.UpdatedAt, p.StartedAt)
	} else if s.history.candidates != nil && p.ParentID == "" {
		s.history.candidates = append(s.history.candidates, p.TransferID)
	}
	s.active[p.TransferID] = activeTransfer{cancel: cancel, started: now, paused: new(atomic.Bool)}
	session := transferSessionFrom(ctx)
	if peer := session.peer; p.Resumable && peer != "" {
		state := s.resumeState[p.TransferID]
		state.Peer = peer
		// Planned transfers already resolved the conflict. Save that decision
		// with registration, before the first progress event or file write.
		if approved != nil {
			original := resumeFileInfo(approved)
			state.Overwrite = &original
		}
		s.resumeState[p.TransferID] = state
	}
	delete(s.children, p.TransferID)
	if len(roots) > 0 {
		s.batchRoots[p.TransferID] = roots
	}
	rec := progressToRecord(p)
	rec.HostID, rec.HostName = session.hostID, session.hostName
	if known {
		rec.HostID, rec.HostName = last.HostID, last.HostName
	}
	s.progress[p.TransferID] = p
	s.records[p.TransferID] = rec
	s.persistTransfersLocked()
	return p
}
func (s *Service) complete(ctx context.Context, p model.TransferProgress, err error) error {
	now := time.Now()
	p.UpdatedAt = max(now.UnixMilli(), p.StartedAt)
	s.mu.Lock()
	act := s.active[p.TransferID]
	wasPaused := act.paused != nil && act.paused.Load()
	interrupted := err != nil && p.Resumable && sessionInterrupted(ctx)
	elapsed := now.Sub(act.started)

	if wasPaused || interrupted {
		p.Status = "paused"
		p.Paused = true
		p.Resumable = true
		p.Error = ""
		p.BytesPerSec = 0
		p.EtaSec = 0
		if interrupted && !wasPaused {
			err = errors.Join(ErrTransferPaused, err)
		} else {
			err = ErrTransferPaused
		}
	} else if err != nil {
		p.Status = "error"
		if ctx.Err() != nil {
			p.Status = "cancelled"
			err = errors.Join(ctx.Err(), err)
		}
		p.Error = err.Error()
		p.Paused = false
		p.EtaSec = 0
	} else {
		p.Status = "done"
		p.Paused = false
		p.EtaSec = 0
	}

	if !p.Paused && p.BytesDone > 0 {
		if elapsed <= 0 {
			elapsed = time.Microsecond
		}
		p.BytesPerSec = int64(float64(p.BytesDone) / elapsed.Seconds())
	}
	if p.Status == "done" {
		p.BytesTotal = p.BytesDone
	}
	delete(s.active, p.TransferID)
	if p.Status == "cancelled" {
		p.Resumable = p.Resumable && s.resumeState[p.TransferID].Peer != "" && len(s.batchRoots[p.TransferID]) == 0
	}
	if p.Status == "done" || (p.Status == "cancelled" && !p.Resumable) {
		delete(s.batchRoots, p.TransferID)
		delete(s.resumeState, p.TransferID)
	}
	s.updateTransferLocked(p)
	s.recent = append(s.recent, p.TransferID)
	if len(s.recent) > 128 {
		evict := s.recent[0]
		s.recent = s.recent[1:]
		if rec, ok := s.records[evict]; !ok || rec.Status != "paused" {
			delete(s.progress, evict)
		}
	}
	s.persistTransfersLocked()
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
