package sftp

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func TestRawPathAddressingAndSegmentRoundTripWithLegacyEncoding(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	rawDirBytes, err := simplifiedchinese.GBK.NewEncoder().String("资料")
	require(t, err)
	rawFileBytes, err := simplifiedchinese.GBK.NewEncoder().String("报告.txt")
	require(t, err)

	remoteDir := testCwd + "/" + rawDirBytes
	remoteFile := remoteDir + "/" + rawFileBytes
	require(t, c.MkdirAll(remoteDir))
	f, err := c.Create(remoteFile)
	require(t, err)
	_, err = f.Write([]byte("legacy-gbk-payload"))
	require(t, err)
	require(t, f.Close())

	entries, err := ListWithEncoding(c, remoteDir, true, "GBK")
	require(t, err)
	if len(entries) != 1 {
		t.Fatalf("expected 1 entry, got %d", len(entries))
	}
	got := entries[0]
	if got.Name != "报告.txt" {
		t.Fatalf("decoded display Name = %q, want %q", got.Name, "报告.txt")
	}
	if got.Path != testCwd+"/资料/报告.txt" {
		t.Fatalf("decoded display Path = %q, want %q", got.Path, testCwd+"/资料/报告.txt")
	}
	if got.RawPath != remoteFile {
		t.Fatalf("RawPath mismatch: got %x, want %x", got.RawPath, remoteFile)
	}

	// Reading via RawPath must work directly even though UTF-8 display Path does not exist on the server.
	content, err := ReadText(c, got.RawPath, 10)
	require(t, err)
	if content != "legacy-gbk-payload" {
		t.Fatalf("read via RawPath got %q", content)
	}

	st, err := StatWithEncoding(c, got.RawPath, "GBK")
	require(t, err)
	if st.RawPath != remoteFile || st.Name != "报告.txt" {
		t.Fatalf("StatWithEncoding got %+v", st)
	}
}

type asideFallbackCmd struct {
	sftp.FileCmder
	lister           sftp.FileLister
	failTargetRename bool
	posixCalled      atomic.Int32
	mu               sync.Mutex
	modes            map[string]os.FileMode
}

type modeOverrideInfo struct {
	os.FileInfo
	mode os.FileMode
}

func (m modeOverrideInfo) Mode() os.FileMode { return m.mode }

type listerAtSlice []os.FileInfo

func (l listerAtSlice) ListAt(dst []os.FileInfo, off int64) (int, error) {
	if off >= int64(len(l)) {
		return 0, os.ErrInvalid
	}
	n := copy(dst, l[off:])
	return n, nil
}

func (a *asideFallbackCmd) PosixRename(*sftp.Request) error {
	a.posixCalled.Add(1)
	return sftp.ErrSSHFxOpUnsupported
}

func (a *asideFallbackCmd) Filecmd(r *sftp.Request) error {
	switch r.Method {
	case "Rename":
		if a.failTargetRename && !hasOldSuffix(r.Target) && hasPartMarker(r.Filepath) {
			return os.ErrPermission
		}
		err := a.FileCmder.Filecmd(r)
		if err == nil {
			a.mu.Lock()
			if mode, ok := a.modes[r.Filepath]; ok {
				a.modes[r.Target] = mode
				delete(a.modes, r.Filepath)
			}
			a.mu.Unlock()
		}
		return err
	case "Setstat":
		err := a.FileCmder.Filecmd(r)
		if err == nil && r.Attributes().FileMode().Perm() != 0 {
			a.mu.Lock()
			if a.modes == nil {
				a.modes = make(map[string]os.FileMode)
			}
			a.modes[r.Filepath] = r.Attributes().FileMode()
			a.mu.Unlock()
		}
		return err
	}
	return a.FileCmder.Filecmd(r)
}

func (a *asideFallbackCmd) applyMode(pathStr string, la sftp.ListerAt) sftp.ListerAt {
	a.mu.Lock()
	mode, ok := a.modes[pathStr]
	a.mu.Unlock()
	if !ok || la == nil {
		return la
	}
	buf := make([]os.FileInfo, 1)
	if n, _ := la.ListAt(buf, 0); n == 1 {
		return listerAtSlice{modeOverrideInfo{FileInfo: buf[0], mode: (buf[0].Mode() &^ os.ModePerm) | mode.Perm()}}
	}
	return la
}

func (a *asideFallbackCmd) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	la, err := a.lister.Filelist(r)
	if err != nil {
		return nil, err
	}
	if r.Method == "Lstat" || r.Method == "Stat" {
		return a.applyMode(r.Filepath, la), nil
	}
	return la, nil
}

func (a *asideFallbackCmd) Lstat(r *sftp.Request) (sftp.ListerAt, error) {
	var la sftp.ListerAt
	var err error
	if ll, ok := a.lister.(sftp.LstatFileLister); ok {
		la, err = ll.Lstat(r)
	} else {
		la, err = a.lister.Filelist(r)
	}
	if err != nil {
		return nil, err
	}
	return a.applyMode(r.Filepath, la), nil
}

func (a *asideFallbackCmd) Readlink(p string) (string, error) {
	if rl, ok := a.lister.(sftp.ReadlinkFileLister); ok {
		return rl.Readlink(p)
	}
	return "", os.ErrNotExist
}

func hasOldSuffix(p string) bool {
	return len(p) > 4 && p[len(p)-4:] == ".old"
}

func hasPartMarker(p string) bool {
	return path.Base(p) == "staged.tmp"
}

func TestReplaceRemoteAsideRollbackAndPermissionPreservation(t *testing.T) {
	t.Run("success preserves original permissions", func(t *testing.T) {
		handler := &asideFallbackCmd{}
		c := sftpFixture(t, func(h *sftp.Handlers) {
			handler.FileCmder = h.FileCmd
			handler.lister = h.FileList
			h.FileCmd = handler
			h.FileList = handler
		})
		target := testCwd + "/service.conf"
		staged := testCwd + "/staged.tmp"

		f1, err := c.Create(target)
		require(t, err)
		_, err = f1.Write([]byte("old-config"))
		require(t, err)
		require(t, f1.Close())
		require(t, c.Chmod(target, 0o750))

		f2, err := c.Create(staged)
		require(t, err)
		_, err = f2.Write([]byte("new-config"))
		require(t, err)
		require(t, f2.Close())
		require(t, c.Chmod(staged, 0o600))

		targetInfo, err := c.Lstat(target)
		require(t, err)
		require(t, preserveRemoteFileMode(c, staged, target, targetInfo))
		require(t, replaceWithExistHint(c, staged, target, true))

		got, err := ReadText(c, target, 10)
		require(t, err)
		if got != "new-config" {
			t.Fatalf("replaced content = %q, want %q", got, "new-config")
		}
		afterInfo, err := c.Lstat(target)
		require(t, err)
		if afterInfo.Mode().Perm() != 0o750 {
			t.Fatalf("permissions lost after aside replace: got %o, want 0750", afterInfo.Mode().Perm())
		}
		rows, err := c.ReadDir(testCwd)
		require(t, err)
		if len(rows) != 1 || rows[0].Name() != "service.conf" {
			t.Fatalf("leftover .old or staged files remain: %v", rows)
		}
	})

	t.Run("step 2 failure rolls back .old target intact", func(t *testing.T) {
		handler := &asideFallbackCmd{failTargetRename: true}
		c := sftpFixture(t, func(h *sftp.Handlers) {
			handler.FileCmder = h.FileCmd
			handler.lister = h.FileList
			h.FileCmd = handler
			h.FileList = handler
		})
		target := testCwd + "/app.yaml"
		staged := testCwd + "/staged.tmp"

		f1, err := c.Create(target)
		require(t, err)
		_, err = f1.Write([]byte("keep-me"))
		require(t, err)
		require(t, f1.Close())

		f2, err := c.Create(staged)
		require(t, err)
		_, err = f2.Write([]byte("broken-update"))
		require(t, err)
		require(t, f2.Close())

		err = replaceWithExistHint(c, staged, target, true)
		if err == nil {
			t.Fatal("expected replaceWithExistHint to fail when step 2 rename is denied")
		}
		got, readErr := ReadText(c, target, 10)
		require(t, readErr)
		if got != "keep-me" {
			t.Fatalf("rollback failed, got %q want %q", got, "keep-me")
		}
	})
}

type replayRenameCmd struct {
	sftp.FileCmder
	mode string // "replay-enoent" | "timeout-success"
}

func (r *replayRenameCmd) Filecmd(req *sftp.Request) error {
	if req.Method == "Rename" {
		return r.PosixRename(req)
	}
	return r.FileCmder.Filecmd(req)
}

func (r *replayRenameCmd) PosixRename(req *sftp.Request) error {
	if err := r.FileCmder.Filecmd(req); err != nil {
		return err
	}
	if r.mode == "replay-enoent" {
		return os.ErrNotExist
	}
	if r.mode == "timeout-success" {
		time.Sleep(120 * time.Millisecond)
	}
	return nil
}

func TestCommitRemoteWithConfirmIdempotency(t *testing.T) {
	for _, existing := range []bool{false, true} {
		t.Run(fmt.Sprintf("replay ErrNotExist confirmed via Stat and missing part existing=%t", existing), func(t *testing.T) {
			c := sftpFixture(t, func(h *sftp.Handlers) {
				h.FileCmd = &replayRenameCmd{FileCmder: h.FileCmd, mode: "replay-enoent"}
			})
			part := testCwd + "/upload.part"
			final := testCwd + "/upload.bin"
			f, err := c.Create(part)
			require(t, err)
			_, err = f.Write([]byte("1234567890"))
			require(t, err)
			require(t, f.Close())

			if existing {
				writeRemoteBytes(t, c, final, []byte("old"))
			}
			err = commitRemoteWithConfirm(t.Context(), c, part, final, 10, existing, time.Second, time.Second)
			require(t, err)
		})

		t.Run(fmt.Sprintf("commit timeout confirmed when server actually finished rename existing=%t", existing), func(t *testing.T) {
			c := sftpFixture(t, func(h *sftp.Handlers) {
				h.FileCmd = &replayRenameCmd{FileCmder: h.FileCmd, mode: "timeout-success"}
			})
			part := testCwd + "/slow.part"
			final := testCwd + "/slow.bin"
			f, err := c.Create(part)
			require(t, err)
			_, err = f.Write([]byte("abcdef"))
			require(t, err)
			require(t, f.Close())

			// Confirm window 20ms finishes before 120ms rename returns, triggering confirmRemoteCommit.
			if existing {
				writeRemoteBytes(t, c, final, []byte("old"))
			}
			err = commitRemoteWithConfirm(t.Context(), c, part, final, 6, existing, 20*time.Millisecond, 300*time.Millisecond)
			require(t, err)
		})
	}
	t.Run("confirmRemoteCommit rejects wrong size or lingering part", func(t *testing.T) {
		c := sftpFixture(t, func(*sftp.Handlers) {})
		part := testCwd + "/remain.part"
		final := testCwd + "/partial.bin"
		for _, p := range []string{part, final} {
			f, err := c.Create(p)
			require(t, err)
			_, err = f.Write([]byte("123"))
			require(t, err)
			require(t, f.Close())
		}
		if confirmRemoteCommit(c, part, final, 3, time.Second) {
			t.Fatal("confirmRemoteCommit must fail when part file still exists")
		}
		require(t, c.Remove(part))
		if confirmRemoteCommit(c, part, final, 999, time.Second) {
			t.Fatal("confirmRemoteCommit must fail when final size mismatches")
		}
	})
}

func TestRunAdaptiveSerialProbeAndLatchOnSSHFxFailure(t *testing.T) {
	svc := New(nil)
	c := sftpFixture(t, func(*sftp.Handlers) {})
	t.Cleanup(func() { svc.ResetSerialMode(c) })

	var inFlight atomic.Int32
	var maxInFlight atomic.Int32
	var failedItem atomic.Int32
	var executed [8]atomic.Int32
	startBarrier := make(chan struct{})
	var barrierOnce sync.Once

	err := svc.runAdaptive(t.Context(), c, 8, 4, func(idx int) error {
		cur := inFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer inFlight.Add(-1)

		if !svc.IsSerialMode(c) && idx < 4 {
			if cur >= 2 {
				barrierOnce.Do(func() { close(startBarrier) })
			} else {
				select {
				case <-startBarrier:
				case <-time.After(300 * time.Millisecond):
				}
			}
			if idx == 1 && failedItem.CompareAndSwap(0, 1) {
				return &sftp.StatusError{Code: uint32(sftp.ErrSSHFxFailure)}
			}
		}
		executed[idx].Add(1)
		return nil
	})
	require(t, err)
	if !svc.IsSerialMode(c) {
		t.Fatal("expected service to latch serial mode after exclusive probe succeeded")
	}
	for i := range executed {
		if executed[i].Load() != 1 {
			t.Fatalf("item %d executed %d times, want 1", i, executed[i].Load())
		}
	}

	// Subsequent batch must run strictly serially (maxInFlight == 1).
	maxInFlight.Store(0)
	err = svc.runAdaptive(t.Context(), c, 6, 4, func(int) error {
		cur := inFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		time.Sleep(5 * time.Millisecond)
		inFlight.Add(-1)
		return nil
	})
	require(t, err)
	if maxInFlight.Load() != 1 {
		t.Fatalf("latched serial mode had maxInFlight=%d, want 1", maxInFlight.Load())
	}
}

type slowSymlinkLister struct {
	sftp.FileLister
	gate chan struct{}
}

func (s slowSymlinkLister) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	if r.Method == "Readlink" {
		<-s.gate
	}
	return s.FileLister.Filelist(r)
}

func (s slowSymlinkLister) Lstat(r *sftp.Request) (sftp.ListerAt, error) {
	if ll, ok := s.FileLister.(sftp.LstatFileLister); ok {
		return ll.Lstat(r)
	}
	return s.FileLister.Filelist(r)
}

func (s slowSymlinkLister) Readlink(p string) (string, error) {
	<-s.gate
	if rl, ok := s.FileLister.(sftp.ReadlinkFileLister); ok {
		return rl.Readlink(p)
	}
	return "", os.ErrNotExist
}

func TestListWithEncodingAsyncRemoves64CapAndNonBlocking(t *testing.T) {
	gate := make(chan struct{})
	c := sftpFixture(t, func(h *sftp.Handlers) {
		h.FileList = slowSymlinkLister{FileLister: h.FileList, gate: gate}
	})
	targetDir := testCwd + "/real_dir"
	targetFile := testCwd + "/real_file.txt"
	require(t, c.MkdirAll(targetDir))
	f, err := c.Create(targetFile)
	require(t, err)
	require(t, f.Close())

	const totalLinks = 80
	for i := range totalLinks {
		linkPath := fmt.Sprintf("%s/link_%03d", testCwd, i)
		dest := targetFile
		if i < 70 {
			dest = targetDir
		}
		require(t, c.Symlink(dest, linkPath))
	}

	var mu sync.Mutex
	var snapshots [][]model.SftpEntry
	allResolved := make(chan struct{})
	var closeOnce sync.Once

	start := time.Now()
	initial, err := ListWithEncodingAsync(t.Context(), c, testCwd, true, "utf-8", func(updated []model.SftpEntry) {
		mu.Lock()
		snapshots = append(snapshots, updated)
		mu.Unlock()
		resolvedCount := 0
		for _, e := range updated {
			if e.IsSymlink && e.LinkTarget != "" {
				resolvedCount++
			}
		}
		if resolvedCount == totalLinks {
			closeOnce.Do(func() { close(allResolved) })
		}
	})
	require(t, err)
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("ListWithEncodingAsync blocked initial paint for %v", elapsed)
	}
	if len(initial) < totalLinks+2 {
		t.Fatalf("expected all initial entries, got %d", len(initial))
	}

	close(gate)
	select {
	case <-allResolved:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for async symlink resolution batches beyond 64")
	}

	mu.Lock()
	final := snapshots[len(snapshots)-1]
	batchCount := len(snapshots)
	mu.Unlock()
	if batchCount < 2 {
		t.Fatalf("expected >= 2 incremental batches for %d symlinks, got %d", totalLinks, batchCount)
	}
	dirLinks := 0
	fileLinks := 0
	for _, e := range final {
		if !e.IsSymlink {
			continue
		}
		if e.LinkTarget == "" {
			t.Fatalf("symlink %s unresolved in final snapshot", e.Name)
		}
		if e.IsDir {
			dirLinks++
		} else {
			fileLinks++
		}
	}
	if dirLinks != 70 || fileLinks != 10 {
		t.Fatalf("resolved symlink breakdown got dir=%d file=%d, want dir=70 file=10", dirLinks, fileLinks)
	}
}

type countingLister struct {
	sftp.FileLister
	readDirCalls atomic.Int32
	lstatCalls   atomic.Int32
	checked      sync.Map
}

func (c *countingLister) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	switch r.Method {
	case "List":
		c.readDirCalls.Add(1)
	case "Lstat":
		c.lstatCalls.Add(1)
	}
	return c.FileLister.Filelist(r)
}

func (c *countingLister) Lstat(r *sftp.Request) (sftp.ListerAt, error) {
	c.checked.Store(r.Filepath, true)
	c.lstatCalls.Add(1)
	if ll, ok := c.FileLister.(sftp.LstatFileLister); ok {
		return ll.Lstat(r)
	}
	return c.FileLister.Filelist(r)
}

func (c *countingLister) Readlink(p string) (string, error) {
	if rl, ok := c.FileLister.(sftp.ReadlinkFileLister); ok {
		return rl.Readlink(p)
	}
	return "", os.ErrNotExist
}

func TestBatchUploadConflictDetectionUsesSingleReadDir(t *testing.T) {
	counter := &countingLister{}
	client := sftpFixture(t, func(h *sftp.Handlers) {
		counter.FileLister = h.FileList
		h.FileList = counter
	})

	remoteDir := testCwd + "/batch"
	require(t, client.MkdirAll(remoteDir))
	existing, err := client.Create(remoteDir + "/file_00.txt")
	require(t, err)
	_, err = existing.Write([]byte("remote-existing"))
	require(t, err)
	require(t, existing.Close())

	localDir := t.TempDir()
	localFiles := make([]string, 0, 12)
	for i := range 12 {
		p := filepath.Join(localDir, fmt.Sprintf("file_%02d.txt", i))
		require(t, os.WriteFile(p, fmt.Appendf(nil, "payload-%02d", i), 0o644))
		localFiles = append(localFiles, p)
	}

	counter.readDirCalls.Store(0)
	counter.lstatCalls.Store(0)

	svc := New(nil)
	openFn := func(context.Context) (*sftp.Client, func(), error) { return client, func() {}, nil }
	uploaded, err := svc.UploadPathsWithPolicy(t.Context(), openFn, nil, "sess-batch", remoteDir, localFiles, ConflictSkip)
	require(t, err)
	if len(uploaded) != 11 {
		t.Fatalf("expected 11 uploaded files (1 skipped), got %d: %v", len(uploaded), uploaded)
	}
	kept, err := ReadText(client, remoteDir+"/file_00.txt", 10)
	require(t, err)
	if kept != "remote-existing" {
		t.Fatalf("skipped conflict file overwritten: %q", kept)
	}
	if got := counter.readDirCalls.Load(); got != 1 {
		t.Fatalf("expected single ReadDir for destination batch check, got %d", got)
	}
	if got := counter.lstatCalls.Load(); got > 0 {
		t.Fatalf("expected 0 per-file Lstats during batch upload, got %d", got)
	}
}

func TestUploadDirectoryConflictUsesBatchReadDir(t *testing.T) {
	counter := &countingLister{}
	client := sftpFixture(t, func(h *sftp.Handlers) {
		counter.FileLister = h.FileList
		h.FileList = counter
	})

	localRoot := filepath.Join(t.TempDir(), "proj")
	require(t, os.MkdirAll(filepath.Join(localRoot, "sub"), 0o755))
	for i := range 10 {
		require(t, os.WriteFile(filepath.Join(localRoot, fmt.Sprintf("root_%d.txt", i)), []byte("r"), 0o644))
		require(t, os.WriteFile(filepath.Join(localRoot, "sub", fmt.Sprintf("sub_%d.txt", i)), []byte("s"), 0o644))
	}

	require(t, client.MkdirAll(testCwd+"/proj"))
	f, err := client.Create(testCwd + "/proj/root_0.txt")
	require(t, err)
	_, err = f.Write([]byte("keep-root-0"))
	require(t, err)
	require(t, f.Close())

	counter.readDirCalls.Store(0)
	counter.lstatCalls.Store(0)

	svc := New(nil)
	openFn := func(context.Context) (*sftp.Client, func(), error) { return client, func() {}, nil }
	uploaded, err := svc.UploadDirectoryWithPolicy(t.Context(), openFn, nil, "sess-dir", testCwd, localRoot, ConflictMerge)
	require(t, err)
	if len(uploaded) != 20 {
		t.Fatalf("expected 20 uploaded files when merging existing directory, got %d", len(uploaded))
	}
	if got := counter.readDirCalls.Load(); got > 2 {
		t.Fatalf("expected at most 1-2 ReadDir calls for existing directories, got %d", got)
	}
	// Exactly one root check and one final check of the authorized overwrite.
	// The other 19 children still require no individual lookups.
	_, root := counter.checked.Load(testCwd + "/proj")
	_, overwritten := counter.checked.Load(testCwd + "/proj/root_0.txt")
	if got := counter.lstatCalls.Load(); got != 2 || !root || !overwritten {
		t.Fatalf("expected only root and approved target checks: got %d root=%t overwritten=%t", got, root, overwritten)
	}
}

type customMsgCmd struct {
	sftp.FileCmder
	err error
}

func (c customMsgCmd) Filecmd(r *sftp.Request) error {
	if r.Method == "Mkdir" && path.Base(r.Filepath) == "blocked" {
		return c.err
	}
	return c.FileCmder.Filecmd(r)
}

func TestIsConcurrentSFTPFailureClassification(t *testing.T) {
	if !isConcurrentSFTPFailure(&sftp.StatusError{Code: uint32(sftp.ErrSSHFxFailure)}) {
		t.Fatal("generic SSH_FX_FAILURE must trigger serial probe")
	}
	if isConcurrentSFTPFailure(errors.New("plain io error")) {
		t.Fatal("non-SFTP failure must not trigger serial probe")
	}

	// Verify wire-encoded SSH_FX_FAILURE carrying "Permission denied" text is excluded.
	c := sftpFixture(t, func(h *sftp.Handlers) {
		h.FileCmd = customMsgCmd{FileCmder: h.FileCmd, err: errors.New("Permission denied")}
	})
	err := c.Mkdir(testCwd + "/blocked")
	if err == nil {
		t.Fatal("expected Mkdir error")
	}
	if isConcurrentSFTPFailure(err) {
		t.Fatalf("expected permission-denied SSH_FX_FAILURE not to latch serial mode: %v", err)
	}
}
