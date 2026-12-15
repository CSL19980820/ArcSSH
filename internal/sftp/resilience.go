package sftp

import (
	"arcssh/internal/model"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
)

const (
	defaultCommitConfirmWindow = 3 * time.Second
	symlinkAsyncBatchSize      = 64
	maxAsyncSymlinks           = 4096
)

// supportsPosixRename reports whether the remote server announced the OpenSSH
// posix-rename@openssh.com extension.
func supportsPosixRename(c *sftp.Client) bool {
	if c == nil {
		return false
	}
	version, ok := c.HasExtension("posix-rename@openssh.com")
	return ok && (version == "1" || version == "")
}

func remoteOldAsideName(final string) string {
	var nonce [4]byte
	_, _ = rand.Read(nonce[:])
	dir := path.Dir(final)
	base := path.Base(final)
	return path.Join(dir, "."+base+"."+hex.EncodeToString(nonce[:])+".old")
}

// replaceRemoteAside replaces target with source using plain SFTP v3 renames:
//  1. Rename existing target -> sibling .old
//  2. Rename staged source -> target (rolling back .old -> target on failure)
//  3. Best-effort remove .old
func replaceRemoteAside(c *sftp.Client, source, target string, atomicErr error) error {
	aside := remoteOldAsideName(target)
	if err := c.Rename(target, aside); err != nil {
		if errors.Is(err, os.ErrNotExist) || os.IsNotExist(err) {
			return c.Rename(source, target)
		}
		return errors.Join(atomicErr, fmt.Errorf("sftp: rename existing target to .old: %w", err))
	}
	if err := c.Rename(source, target); err != nil {
		if restoreErr := c.Rename(aside, target); restoreErr != nil {
			return fmt.Errorf("sftp: replace %s: %w; previous file kept as %s: %v", target, err, aside, restoreErr)
		}
		return errors.Join(atomicErr, err)
	}
	_ = c.Remove(aside)
	return nil
}

// preserveRemoteFileMode copies permission/special mode bits from targetInfo (or Lstat(target))
// onto stagedFile so replacing an existing file retains its original permissions.
func preserveRemoteFileMode(c *sftp.Client, stagedFile, target string, targetInfo os.FileInfo) error {
	info := targetInfo
	if info == nil {
		var err error
		info, err = c.Lstat(target)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || os.IsNotExist(err) {
				return nil
			}
			return nil
		}
	}
	if info == nil || !info.Mode().IsRegular() {
		return nil
	}
	mode := info.Mode() & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky)
	if err := c.Chmod(stagedFile, mode); err != nil {
		if errors.Is(err, sftp.ErrSSHFxOpUnsupported) || strings.Contains(strings.ToLower(err.Error()), "unsupported") {
			return nil
		}
		return err
	}
	return nil
}

func isOpUnsupportedErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, sftp.ErrSSHFxOpUnsupported) {
		return true
	}
	var st *sftp.StatusError
	if errors.As(err, &st) && st.FxCode() == sftp.ErrSSHFxOpUnsupported {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "unsupported")
}

// replaceWithExistHint commits source onto target, preferring posix-rename@openssh.com
// when supported and falling back to replaceRemoteAside (.old staging + rollback)
// when the server lacks or refuses posix-rename.
func replaceWithExistHint(c *sftp.Client, source, target string, targetExists bool) error {
	if supportsPosixRename(c) {
		err := c.PosixRename(source, target)
		if err == nil {
			return nil
		}
		if !isOpUnsupportedErr(err) {
			return err
		}
		if targetExists {
			return replaceRemoteAside(c, source, target, err)
		}
		if _, statErr := c.Lstat(target); statErr == nil {
			return replaceRemoteAside(c, source, target, err)
		}
		return c.Rename(source, target)
	}
	if targetExists {
		return replaceRemoteAside(c, source, target, nil)
	}
	if _, statErr := c.Lstat(target); statErr == nil {
		return replaceRemoteAside(c, source, target, nil)
	}
	err := c.Rename(source, target)
	if err != nil && !errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err) {
		if _, statErr := c.Lstat(target); statErr == nil {
			return replaceRemoteAside(c, source, target, err)
		}
	}
	return err
}

// confirmRemoteCommit verifies idempotently whether a timed-out or replayed rename
// actually committed on the remote server:
//  1. finalPath exists as a regular file with exact expectedSize (when >= 0)
//  2. partPath has been consumed (no longer exists)
func confirmRemoteCommit(c *sftp.Client, partPath, finalPath string, expectedSize int64, window time.Duration) bool {
	if c == nil {
		return false
	}
	if window <= 0 {
		window = defaultCommitConfirmWindow
	}
	deadline := time.Now().Add(window)
	query := func(fn func() error) bool {
		rem := time.Until(deadline)
		if rem <= 0 {
			return false
		}
		done := make(chan error, 1)
		go func() { done <- fn() }()
		timer := time.NewTimer(rem)
		defer timer.Stop()
		select {
		case err := <-done:
			return err == nil
		case <-timer.C:
			return false
		}
	}

	var finalInfo os.FileInfo
	if !query(func() error {
		var err error
		finalInfo, err = c.Lstat(finalPath)
		return err
	}) {
		return false
	}
	if finalInfo == nil || !finalInfo.Mode().IsRegular() {
		return false
	}
	if expectedSize >= 0 && finalInfo.Size() != expectedSize {
		return false
	}

	var partExists bool
	if !query(func() error {
		_, err := c.Lstat(partPath)
		if err == nil {
			partExists = true
			return nil
		}
		if errors.Is(err, os.ErrNotExist) || os.IsNotExist(err) {
			partExists = false
			return nil
		}
		return err
	}) {
		return false
	}
	return !partExists
}

func isTimeoutLikeError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "timeout") || strings.Contains(msg, "timed out")
}

// commitRemoteWithConfirm performs replaceWithExistHint and runs confirmRemoteCommit
// on replay errors (os.ErrNotExist) or commit timeouts for idempotent commit verification.
func commitRemoteWithConfirm(ctx context.Context, c *sftp.Client, partPath, finalPath string, expectedSize int64, targetExists bool, commitTimeout, confirmWindow time.Duration) error {
	if confirmWindow <= 0 {
		confirmWindow = defaultCommitConfirmWindow
	}
	done := make(chan error, 1)
	go func() {
		done <- replaceWithExistHint(c, partPath, finalPath, targetExists)
	}()

	var timeoutCh <-chan time.Time
	if commitTimeout > 0 {
		t := time.NewTimer(commitTimeout)
		defer t.Stop()
		timeoutCh = t.C
	}

	select {
	case err := <-done:
		if err == nil {
			return nil
		}
		if (errors.Is(err, os.ErrNotExist) || os.IsNotExist(err) || isTimeoutLikeError(err)) &&
			confirmRemoteCommit(c, partPath, finalPath, expectedSize, confirmWindow) {
			return nil
		}
		return err
	case <-timeoutCh:
		// Wait briefly for a late reply before confirming via secondary Stat.
		grace := min(confirmWindow, 500*time.Millisecond)
		graceTimer := time.NewTimer(grace)
		select {
		case lateErr := <-done:
			graceTimer.Stop()
			if lateErr == nil {
				return nil
			}
			if (errors.Is(lateErr, os.ErrNotExist) || os.IsNotExist(lateErr) || isTimeoutLikeError(lateErr)) &&
				confirmRemoteCommit(c, partPath, finalPath, expectedSize, confirmWindow) {
				return nil
			}
			return lateErr
		case <-graceTimer.C:
		}
		if confirmRemoteCommit(c, partPath, finalPath, expectedSize, confirmWindow) {
			return nil
		}
		return fmt.Errorf("sftp commit timed out: %w", context.DeadlineExceeded)
	case <-ctx.Done():
		return ctx.Err()
	}
}

// clientSerialState tracks concurrency degradation (latching to serial mode) per *sftp.Client
// when a server or bastion proxy rejects parallel requests with SSH_FX_FAILURE.
type clientSerialState struct {
	mu        sync.Mutex
	serial    bool
	probing   bool
	executing int
	waitCh    chan struct{}
}

func (st *clientSerialState) waitLocked() <-chan struct{} {
	if st.waitCh == nil {
		st.waitCh = make(chan struct{})
	}
	return st.waitCh
}

func (st *clientSerialState) wakeLocked() {
	if st.waitCh != nil {
		close(st.waitCh)
		st.waitCh = nil
	}
}

func (s *Service) clientState(c *sftp.Client) *clientSerialState {
	if s == nil || c == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.serialStates == nil {
		s.serialStates = make(map[*sftp.Client]*clientSerialState)
	}
	st, ok := s.serialStates[c]
	if !ok {
		st = &clientSerialState{}
		s.serialStates[c] = st
	}
	return st
}

// IsSerialMode reports whether c has been latched into serial-only mode due to concurrent SSH_FX_FAILURE.
func (s *Service) IsSerialMode(c *sftp.Client) bool {
	st := s.clientState(c)
	if st == nil {
		return false
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.serial
}

// ResetSerialMode clears any latched serial degradation state for c.
func (s *Service) ResetSerialMode(c *sftp.Client) {
	if s == nil || c == nil {
		return
	}
	s.mu.Lock()
	if s.serialStates != nil {
		delete(s.serialStates, c)
	}
	s.mu.Unlock()
}

func (s *Service) latchSerialMode(c *sftp.Client) {
	st := s.clientState(c)
	if st == nil {
		return
	}
	st.mu.Lock()
	st.serial = true
	st.wakeLocked()
	st.mu.Unlock()
}

func (st *clientSerialState) acquireExecSlot(ctx context.Context) (overlapped bool, ok bool) {
	if st == nil {
		return false, true
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	for {
		if ctx.Err() != nil {
			return false, false
		}
		if !st.probing && ((!st.serial) || st.executing == 0) {
			st.executing++
			return st.executing > 1, true
		}
		ch := st.waitLocked()
		st.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			st.mu.Lock()
			return false, false
		}
		st.mu.Lock()
	}
}

func (st *clientSerialState) releaseExecSlot() {
	if st == nil {
		return
	}
	st.mu.Lock()
	if st.executing > 0 {
		st.executing--
	}
	st.wakeLocked()
	st.mu.Unlock()
}

func (st *clientSerialState) acquireProbeSlot(ctx context.Context) bool {
	if st == nil {
		return true
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	for st.probing {
		if ctx.Err() != nil {
			return false
		}
		ch := st.waitLocked()
		st.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			st.mu.Lock()
			return false
		}
		st.mu.Lock()
	}
	st.probing = true
	st.wakeLocked()
	for st.executing > 0 {
		if ctx.Err() != nil {
			st.probing = false
			st.wakeLocked()
			return false
		}
		ch := st.waitLocked()
		st.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			st.mu.Lock()
			st.probing = false
			st.wakeLocked()
			return false
		}
		st.mu.Lock()
	}
	st.executing++
	return true
}

func (st *clientSerialState) releaseProbeSlot() {
	if st == nil {
		return
	}
	st.mu.Lock()
	if st.executing > 0 {
		st.executing--
	}
	st.probing = false
	st.wakeLocked()
	st.mu.Unlock()
}

func isConcurrentSFTPFailure(err error) bool {
	if err == nil {
		return false
	}
	var st *sftp.StatusError
	if !errors.As(err, &st) || st.FxCode() != sftp.ErrSSHFxFailure {
		return false
	}
	msg := strings.ToLower(st.Error())
	for _, nonConcurrent := range []string{
		"permission denied",
		"no such file",
		"read-only",
		"disk full",
		"no space",
		"quota",
		"not a directory",
		"is a directory",
		"already exists",
	} {
		if strings.Contains(msg, nonConcurrent) {
			return false
		}
	}
	return true
}

// runAdaptive runs items concurrently up to workers, automatically falling back to an
// exclusive serial probe upon concurrent SSH_FX_FAILURE and latching serial mode on probe success.
func (s *Service) runAdaptive(ctx context.Context, c *sftp.Client, count int, workers int, fn func(idx int) error) error {
	if count == 0 {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	st := s.clientState(c)
	serial := s.IsSerialMode(c)
	if serial || workers <= 1 {
		for i := range count {
			if err := ctx.Err(); err != nil {
				return err
			}
			if _, ok := st.acquireExecSlot(ctx); !ok {
				return ctx.Err()
			}
			err := fn(i)
			st.releaseExecSlot()
			if err != nil {
				return err
			}
		}
		return nil
	}

	completed := make([]bool, count)
	workCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	n := min(workers, count)
	var (
		nextIdx    atomic.Int64
		wg         sync.WaitGroup
		errMu      sync.Mutex
		firstErr   error
		failIdx    = -1
		failOver   bool
		failed     atomic.Bool
	)
	for range n {
		wg.Go(func() {
			for {
				if failed.Load() || workCtx.Err() != nil {
					return
				}
				idx := int(nextIdx.Add(1) - 1)
				if idx >= count {
					return
				}
				overlapped, ok := st.acquireExecSlot(workCtx)
				if !ok {
					return
				}
				err := fn(idx)
				st.releaseExecSlot()
				if err != nil {
					if failed.CompareAndSwap(false, true) {
						errMu.Lock()
						firstErr = err
						failIdx = idx
						failOver = overlapped || n > 1
						errMu.Unlock()
						cancel()
					}
					return
				}
				completed[idx] = true
			}
		})
	}
	wg.Wait()

	if firstErr == nil {
		return ctx.Err()
	}

	// Only run an exclusive serial probe if parent ctx is healthy, failure happened during concurrency,
	// and the error matches SSH_FX_FAILURE.
	if ctx.Err() != nil || !failOver || failIdx < 0 || !isConcurrentSFTPFailure(firstErr) {
		return firstErr
	}

	if !st.acquireProbeSlot(ctx) {
		return ctx.Err()
	}
	probeErr := fn(failIdx)
	if probeErr != nil {
		st.releaseProbeSlot()
		return probeErr
	}
	completed[failIdx] = true
	s.latchSerialMode(c)
	st.releaseProbeSlot()

	// Finish any uncompleted items serially under the latched serial state.
	for i := range count {
		if completed[i] {
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, ok := st.acquireExecSlot(ctx); !ok {
			return ctx.Err()
		}
		err := fn(i)
		st.releaseExecSlot()
		if err != nil {
			return err
		}
		completed[i] = true
	}
	return nil
}

// remoteDirCache batches conflict detection by issuing at most one ReadDir per existing
// destination directory instead of issuing an Lstat round trip for every uploaded file.
type remoteDirCache struct {
	mu      sync.Mutex
	entries map[string]map[string]os.FileInfo
	newDirs map[string]struct{}
	failed  map[string]struct{}
}

func newRemoteDirCache(newDirs map[string]struct{}) *remoteDirCache {
	cp := make(map[string]struct{}, len(newDirs))
	for k := range newDirs {
		cp[normalizeRemoteSftpPath(k)] = struct{}{}
	}
	return &remoteDirCache{
		entries: make(map[string]map[string]os.FileInfo),
		newDirs: cp,
		failed:  make(map[string]struct{}),
	}
}

func (rc *remoteDirCache) preload(ctx context.Context, c *sftp.Client, dirs []string) {
	if rc == nil || c == nil || len(dirs) == 0 {
		return
	}
	seen := make(map[string]struct{}, len(dirs))
	unique := make([]string, 0, len(dirs))
	for _, d := range dirs {
		norm := normalizeRemoteSftpPath(d)
		if norm == "" {
			continue
		}
		if _, ok := rc.newDirs[norm]; ok {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		unique = append(unique, norm)
	}
	if len(unique) == 0 {
		return
	}
	_ = runConcurrent(ctx, unique, sftpMetadataWorkers, func(dir string) error {
		rows, err := c.ReadDir(dir)
		rc.mu.Lock()
		defer rc.mu.Unlock()
		if err != nil {
			rc.failed[dir] = struct{}{}
			return nil
		}
		m := make(map[string]os.FileInfo, len(rows))
		for _, r := range rows {
			m[r.Name()] = r
		}
		rc.entries[dir] = m
		return nil
	})
}

func (rc *remoteDirCache) lookup(c *sftp.Client, remotePath string) (os.FileInfo, bool) {
	norm := normalizeRemoteSftpPath(remotePath)
	dir := normalizeRemoteSftpPath(path.Dir(norm))
	base := path.Base(norm)
	if rc != nil {
		rc.mu.Lock()
		if _, isNew := rc.newDirs[dir]; isNew {
			rc.mu.Unlock()
			return nil, false
		}
		if m, ok := rc.entries[dir]; ok {
			info, exists := m[base]
			rc.mu.Unlock()
			return info, exists
		}
		_, readDirFailed := rc.failed[dir]
		rc.mu.Unlock()
		if !readDirFailed {
			// Lazy single ReadDir if caller didn't preload this directory.
			if rows, err := c.ReadDir(dir); err == nil {
				m := make(map[string]os.FileInfo, len(rows))
				for _, r := range rows {
					m[r.Name()] = r
				}
				rc.mu.Lock()
				rc.entries[dir] = m
				info, exists := m[base]
				rc.mu.Unlock()
				return info, exists
			}
			rc.mu.Lock()
			rc.failed[dir] = struct{}{}
			rc.mu.Unlock()
		}
	}
	info, err := c.Lstat(norm)
	if err != nil {
		return nil, false
	}
	return info, true
}

func (rc *remoteDirCache) markReserved(remotePath string) {
	if rc == nil {
		return
	}
	norm := normalizeRemoteSftpPath(remotePath)
	dir := normalizeRemoteSftpPath(path.Dir(norm))
	base := path.Base(norm)
	rc.mu.Lock()
	if rc.entries[dir] == nil {
		rc.entries[dir] = make(map[string]os.FileInfo)
	}
	if _, exists := rc.entries[dir][base]; !exists {
		rc.entries[dir][base] = nil
	}
	rc.mu.Unlock()
}

func ensureRemoteDirsTracked(ctx context.Context, c *sftp.Client, dirs []string) (map[string]struct{}, error) {
	created := make(map[string]struct{})
	if len(dirs) == 0 {
		return created, nil
	}
	var mu sync.Mutex
	markCreated := func(d string) {
		mu.Lock()
		created[normalizeRemoteSftpPath(d)] = struct{}{}
		mu.Unlock()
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
			return nil, err
		}
		if _, statErr := c.Stat(r); statErr == nil {
			continue
		}
		if err := c.MkdirAll(r); err != nil {
			return nil, err
		}
		markCreated(r)
	}
	slices.Sort(depths)
	for _, depth := range depths {
		if err := runConcurrent(ctx, levels[depth], sftpMetadataWorkers, func(d string) error {
			if err := c.Mkdir(d); err != nil {
				if info, statErr := c.Stat(d); statErr == nil && info.IsDir() {
					return nil
				}
				if err := c.MkdirAll(d); err != nil {
					return err
				}
				markCreated(d)
				return nil
			}
			markCreated(d)
			return nil
		}); err != nil {
			return nil, err
		}
	}
	return created, nil
}

// ListAsync lists dir over UTF-8 SFTP without blocking initial display on symlinks,
// invoking onFollowUp incrementally as symlinks (beyond any 64-entry cap) resolve.
func ListAsync(ctx context.Context, c *sftp.Client, dir string, showHidden bool, onFollowUp func([]model.SftpEntry)) ([]model.SftpEntry, error) {
	return ListWithEncodingAsync(ctx, c, dir, showHidden, "utf-8", onFollowUp)
}

// ListWithEncodingAsync lists a directory immediately for fast first-paint and resolves
// symlinks incrementally in background batches via onFollowUp (removing the 64-symlink cap).
func ListWithEncodingAsync(ctx context.Context, c *sftp.Client, dir string, showHidden bool, filenameEncoding string, onFollowUp func([]model.SftpEntry)) ([]model.SftpEntry, error) {
	enc := NormalizeFilenameEncoding(filenameEncoding)
	if onFollowUp == nil {
		return listWithEncodingCore(c, dir, showHidden, enc)
	}
	entries, symlinkIndices, err := listBaseEntries(c, dir, showHidden, enc)
	if err != nil {
		return nil, err
	}
	sortSftpEntries(entries)
	if len(symlinkIndices) == 0 {
		return entries, nil
	}

	// Build a fresh slice copy and recompute symlink indices after sorting.
	snapshot := slices.Clone(entries)
	sortedLinkIndices := make([]int, 0, min(len(snapshot), maxAsyncSymlinks))
	for i := range snapshot {
		if snapshot[i].IsSymlink {
			sortedLinkIndices = append(sortedLinkIndices, i)
			if len(sortedLinkIndices) >= maxAsyncSymlinks {
				break
			}
		}
	}
	var decodeLink func(string) string
	if enc != "utf-8" {
		decodeLink = func(link string) string { return DecodeRemoteFilename(link, enc) }
	}
	go func() {
		for offset := 0; offset < len(sortedLinkIndices); offset += symlinkAsyncBatchSize {
			if ctx.Err() != nil {
				return
			}
			end := min(offset+symlinkAsyncBatchSize, len(sortedLinkIndices))
			batch := sortedLinkIndices[offset:end]
			resolveSymlinksBatch(ctx, c, snapshot, batch, decodeLink)
			if ctx.Err() != nil {
				return
			}
			updated := slices.Clone(snapshot)
			sortSftpEntries(updated)
			onFollowUp(updated)
		}
	}()
	return entries, nil
}

func resolveSymlinksBatch(ctx context.Context, c *sftp.Client, entries []model.SftpEntry, symlinkIndices []int, decodeLink func(string) string) {
	n := len(symlinkIndices)
	if n == 0 {
		return
	}
	linkTargets := make([]string, n)
	isDirs := make([]bool, n)
	totalTasks := n * 2
	workerCount := min(sftpMetadataWorkers*2, totalTasks)
	var nextTask atomic.Int64
	var wg sync.WaitGroup
	for range workerCount {
		wg.Go(func() {
			for {
				if ctx.Err() != nil {
					return
				}
				task := int(nextTask.Add(1) - 1)
				if task >= totalTasks {
					return
				}
				slot := task / 2
				idx := symlinkIndices[slot]
				target := entries[idx].RawPath
				if target == "" {
					target = entries[idx].Path
				}
				if task&1 == 0 {
					if link, err := c.ReadLink(target); err == nil {
						if decodeLink != nil {
							link = decodeLink(link)
						}
						linkTargets[slot] = link
					}
				} else {
					resolved, statErr := c.Stat(target)
					isDirs[slot] = statErr == nil && resolved.IsDir()
				}
			}
		})
	}
	wg.Wait()
	for slot, idx := range symlinkIndices {
		if linkTargets[slot] != "" {
			entries[idx].LinkTarget = linkTargets[slot]
		}
		entries[idx].IsDir = isDirs[slot]
	}
}
