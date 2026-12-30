package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"encoding/binary"
	"golang.org/x/text/encoding/simplifiedchinese"
	"io"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

const testCwd = "/home/work"

func sftpFixture(t *testing.T, change func(*sftp.Handlers)) *sftp.Client {
	t.Helper()
	left, right := net.Pipe()
	if err := left.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	handlers := sftp.InMemHandler()
	change(&handlers)
	server := sftp.NewRequestServer(right, handlers, sftp.WithStartDirectory(testCwd))
	done := make(chan struct{})
	go func() { defer close(done); server.Serve() }()
	t.Cleanup(func() { left.Close(); right.Close(); <-done })
	client, err := sftp.NewClientPipe(left, left, ClientOptions()...)
	if err != nil {
		t.Fatal(err)
	}
	require(t, client.MkdirAll(testCwd))
	return client
}

func require(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type rejectCommit struct{ sftp.FileCmder }

func (rejectCommit) PosixRename(*sftp.Request) error { return os.ErrPermission }

func TestWriteTextFailedCommitPreservesOriginal(t *testing.T) {
	c := sftpFixture(t, func(h *sftp.Handlers) { h.FileCmd = rejectCommit{h.FileCmd} })
	target := testCwd + "/config.txt"
	f, err := c.Create(target)
	require(t, err)
	_, err = f.Write([]byte("original"))
	require(t, err)
	require(t, f.Close())
	if err := WriteText(c, target, "replacement", 5); err == nil {
		t.Fatal("failed rename reported success")
	}
	content, err := ReadText(c, target, 5)
	require(t, err)
	if content != "original" {
		t.Fatalf("original lost: %q", content)
	}
	files, err := c.ReadDir(testCwd)
	require(t, err)
	if len(files) != 1 || files[0].Name() != "config.txt" {
		t.Fatalf("temporary file remained: %v", files)
	}
}

type inaccessibleLink struct{ sftp.FileLister }

func (l inaccessibleLink) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	if r.Method == "Stat" && r.Filepath == testCwd+"/link" {
		return nil, os.ErrPermission
	}
	return l.FileLister.Filelist(r)
}
func (inaccessibleLink) Readlink(string) (string, error) { return "missing", nil }

func TestListKeepsSymlinkWithInaccessibleTarget(t *testing.T) {
	c := sftpFixture(t, func(h *sftp.Handlers) { h.FileList = inaccessibleLink{h.FileList} })
	require(t, c.Symlink("missing", testCwd+"/link"))
	rows, err := List(c, testCwd, true)
	require(t, err)
	if len(rows) != 1 || !rows[0].IsSymlink || rows[0].IsDir || rows[0].LinkTarget != "missing" {
		t.Fatalf("unexpected directory listing: %+v", rows)
	}
}

type unsafeEntry struct {
	os.FileInfo
	child string
}

func (e unsafeEntry) Name() string { return e.child }

func TestDeleteProtectsRootCwdAndInvalidChildren(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	for _, guarded := range []string{"/", "/home", "/home/work", "/home/./work", "/home/work/../work", "/home/work/..", "."} {
		if err := Delete(c, guarded); err == nil || !strings.Contains(err.Error(), "cannot delete") {
			t.Fatalf("delete %q: %v", guarded, err)
		}
	}
	_, err := c.Stat(testCwd)
	require(t, err)
	// pkg/sftp strips dot entries and returns basenames before handing over a listing.
	for _, child := range []string{".", "..", "../keep"} {
		if err := validateDeleteChildren([]os.FileInfo{unsafeEntry{child: child}}); err == nil {
			t.Fatalf("invalid child %q accepted", child)
		}
	}
}

func TestDeleteSymlinkLeavesDirectory(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	link := "/home/link"
	require(t, c.Symlink(testCwd, link))
	require(t, Delete(c, link))
	if _, err := c.Lstat(link); !os.IsNotExist(err) {
		t.Fatalf("symlink still present: %v", err)
	}
	_, err := c.Stat(testCwd)
	require(t, err)
}

type denyReadlink struct{ sftp.FileLister }

func (denyReadlink) Readlink(string) (string, error) { return "", os.ErrPermission }

func TestListingReadlinkFailure(t *testing.T) {
	c := sftpFixture(t, func(h *sftp.Handlers) { h.FileList = denyReadlink{h.FileList} })
	require(t, c.Symlink("missing", testCwd+"/broken"))
	rows, err := List(c, testCwd, true)
	require(t, err)
	if len(rows) != 1 || !rows[0].IsSymlink || rows[0].LinkTarget != "" {
		t.Fatal(rows)
	}
}

type denyStage struct{ sftp.FileWriter }

func (w denyStage) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	if strings.HasPrefix(path.Base(r.Filepath), ".arcssh-") {
		return nil, os.ErrPermission
	}
	return w.FileWriter.Filewrite(r)
}

type countedReads struct {
	sftp.FileReader
	bytes *atomic.Int64
}
type countedFile struct {
	io.ReaderAt
	bytes *atomic.Int64
}

func (r countedFile) ReadAt(p []byte, off int64) (int, error) {
	n, err := r.ReaderAt.ReadAt(p, off)
	r.bytes.Add(int64(n))
	return n, err
}
func (r countedReads) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	f, err := r.FileReader.Fileread(req)
	return countedFile{f, r.bytes}, err
}
func TestEditableBinaryProbeAndPermissionFallback(t *testing.T) {
	var fetched atomic.Int64
	c := sftpFixture(t, func(h *sftp.Handlers) {
		h.FilePut = denyStage{h.FilePut}
		h.FileGet = countedReads{h.FileGet, &fetched}
	})
	name := testCwd + "/image.dat"
	f, err := c.Create(name)
	require(t, err)
	original := bytes.Repeat([]byte{0, 1, 2}, 40000)
	_, err = f.Write(original)
	require(t, err)
	require(t, f.Close())
	v, err := ReadEditable(c, name, false, 1)
	require(t, err)
	if !v.IsBinary || v.Content != "" || v.Size != int64(len(original)) || v.MaxSizeMB != 1 || fetched.Load() != 8192 {
		t.Fatalf("probe=%+v read=%d", v, fetched.Load())
	}
	v, err = ReadEditable(c, name, true, 1)
	require(t, err)
	if v.Content != string(original) || !v.IsBinary {
		t.Fatal("forced read differs")
	}
	require(t, WriteEditable(c, name, "中文𠀀", "gbk", 1))
	v, err = ReadEditable(c, name, false, 1)
	require(t, err)
	gb, err := simplifiedchinese.GB18030.NewEncoder().String("中文𠀀")
	require(t, err)
	if v.Encoding != "gbk" || v.Content != "中文𠀀" || v.Size != int64(len(gb)) {
		t.Fatal(v)
	}
	if err := WriteEditable(c, testCwd+"/new", "x", "utf-8", 1); err == nil {
		t.Fatal("fallback created a new file")
	}
	if err := WriteEditable(c, name, strings.Repeat("x", (1<<20)+1), "utf-8", 1); err == nil {
		t.Fatal("oversized write succeeded")
	}
	require(t, c.Truncate(name, (1<<20)+1))
	fetched.Store(0)
	if _, err := ReadEditable(c, name, true, 1); err == nil || !strings.Contains(err.Error(), "1048577") || fetched.Load() != 0 {
		t.Fatalf("oversized read: %v, bytes=%d", err, fetched.Load())
	}
}

func TestBatchDirectoryTransferAndOpenSSH(t *testing.T) {
	program := os.Getenv("ARCSSH_TEST_SFTP_SERVER")
	if program == "" {
		for _, candidate := range []string{"sftp-server", "/usr/lib/openssh/sftp-server", "/usr/libexec/openssh/sftp-server"} {
			if resolved, err := exec.LookPath(candidate); err == nil {
				program = resolved
				break
			}
		}
	}
	if program == "" {
		t.Skip("set ARCSSH_TEST_SFTP_SERVER to an OpenSSH sftp-server binary")
	}
	serverDir := t.TempDir()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	opens := 0
	open := func(ctx context.Context) (*sftp.Client, func(), error) {
		cmd := exec.CommandContext(ctx, program)
		cmd.Dir = serverDir
		in, err := cmd.StdinPipe()
		require(t, err)
		out, err := cmd.StdoutPipe()
		require(t, err)
		require(t, cmd.Start())
		c, err := sftp.NewClientPipe(out, in, ClientOptions()...)
		if err != nil {
			in.Close()
			cmd.Wait()
			return nil, nil, err
		}
		opens++
		return c, func() { c.Close(); require(t, cmd.Wait()) }, nil
	}
	var receiptsMu sync.Mutex
	var receipts []model.TransferProgress
	s := New(func(_ string, v any) {
		p := v.(model.TransferProgress)
		if p.Status == "done" {
			receiptsMu.Lock()
			receipts = append(receipts, p)
			receiptsMu.Unlock()
		}
	})
	dir := filepath.Join(t.TempDir(), "tree")
	require(t, os.MkdirAll(filepath.Join(dir, "empty"), 0755))
	require(t, os.MkdirAll(filepath.Join(dir, "sub"), 0755))
	body := bytes.Repeat([]byte("0123456789abcdef"), (8<<20)/16)
	require(t, os.WriteFile(filepath.Join(dir, "sub", "large"), body, 0600))
	require(t, os.WriteFile(filepath.Join(dir, "small"), []byte("ok"), 0600))
	cleanup := func(name string) error { return os.Remove(filepath.Join(serverDir, filepath.FromSlash(name))) }
	results, err := s.UploadPaths(ctx, open, cleanup, "test", ".", []string{dir})
	require(t, err)
	if len(results) != 2 || opens != 1 {
		t.Fatalf("upload results=%v, opened %d channels", results, opens)
	}
	if _, err := os.Stat(filepath.Join(serverDir, "tree", "empty")); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "roundtrip")
	require(t, s.DownloadToPath(ctx, open, "test", "tree/sub/large", out))
	data, err := os.ReadFile(out)
	require(t, err)
	receiptsMu.Lock()
	gotReceipts := append([]model.TransferProgress(nil), receipts...)
	receiptsMu.Unlock()
	if !bytes.Equal(data, body) || len(gotReceipts) != 3 {
		t.Fatalf("unexpected transfer result: len(receipts)=%d, equal=%v", len(gotReceipts), bytes.Equal(data, body))
	}
	src, finishSrc, err := open(ctx)
	require(t, err)
	defer finishSrc()
	dst, finishDst, err := open(ctx)
	require(t, err)
	defer finishDst()
	count, err := s.Relay(ctx, src, dst, true, "tree/sub/large", "relayed", func(fn func(*sftp.Client) error) error { return fn(dst) })
	require(t, err)
	relayed, err := os.ReadFile(filepath.Join(serverDir, "relayed"))
	require(t, err)
	if count != int64(len(body)) || !bytes.Equal(relayed, body) {
		t.Fatal("relay content differs")
	}
	receiptsMu.Lock()
	allReceipts := append([]model.TransferProgress(nil), receipts...)
	receiptsMu.Unlock()
	for _, p := range allReceipts {
		if p.BytesDone != p.BytesTotal || p.BytesPerSec <= 0 {
			t.Fatal(p)
		}
		if p.BytesDone == int64(len(body)) {
			t.Logf("OpenSSH %s: %d bytes, %.1f MiB/s", p.Direction, p.BytesDone, float64(p.BytesPerSec)/(1<<20))
		}
	}

	t.Run("protect files created or changed during upload", func(t *testing.T) {
		for _, name := range []string{"arrived", "changed", "approved"} {
			local := filepath.Join(t.TempDir(), name)
			remote := filepath.Join(serverDir, name)
			require(t, os.WriteFile(local, body, 0600))
			if name != "arrived" {
				require(t, os.WriteFile(remote, []byte("original"), 0600))
			}
			var once sync.Once
			transfer := New(func(event string, v any) {
				p, ok := v.(model.TransferProgress)
				if ok && p.Status == "running" && p.BytesDone > 0 && name != "approved" {
					once.Do(func() {
						if err := os.WriteFile(remote, []byte("later"), 0600); err != nil {
							t.Error(err)
						}
					})
				}
			})
			_, err := transfer.UploadPathsWithPolicy(testTransferSession(ctx, "test", "peer"), open, cleanup, "test", ".", []string{local}, ConflictOverwrite)
			data, readErr := os.ReadFile(remote)
			require(t, readErr)
			if name == "approved" {
				require(t, err)
				if !bytes.Equal(data, body) {
					t.Fatal("approved replacement failed")
				}
			} else if err == nil || string(data) != "later" {
				t.Fatalf("%s: lost concurrent destination, got %d bytes, err=%v", name, len(data), err)
			}
		}
	})

	t.Run("replace existing directories", func(t *testing.T) {
		// Exercise real SFTP directory renames and a local directory replacement.
		src := filepath.Join(t.TempDir(), "release")
		remote := filepath.Join(serverDir, "release")
		dst := filepath.Join(t.TempDir(), "release")
		require(t, os.MkdirAll(filepath.Join(src, "sub"), 0700))
		require(t, os.MkdirAll(filepath.Join(src, "empty"), 0700))
		require(t, os.WriteFile(filepath.Join(src, "sub", "new"), []byte("ready"), 0600))
		for _, root := range []string{remote, dst} {
			require(t, os.Mkdir(root, 0700))
			require(t, os.WriteFile(filepath.Join(root, "old"), []byte("old"), 0600))
		}
		paths, err := s.UploadDirectoryWithPolicy(ctx, open, cleanup, "test", ".", src, ConflictOverwrite)
		require(t, err)
		if len(paths) != 1 || paths[0] != "release/sub/new" {
			t.Fatalf("published paths: %v", paths)
		}
		require(t, s.DownloadPathsWithPolicy(ctx, open, "test", []string{"release"}, filepath.Dir(dst), ConflictOverwrite))
		for _, root := range []string{remote, dst} {
			got, err := os.ReadFile(filepath.Join(root, "sub", "new"))
			require(t, err)
			if string(got) != "ready" {
				t.Fatalf("wrong content: %q", got)
			}
			if _, err := os.Stat(filepath.Join(root, "old")); !os.IsNotExist(err) {
				t.Fatalf("old file survived: %v", err)
			}
			st, err := os.Stat(filepath.Join(root, "empty"))
			require(t, err)
			if !st.IsDir() {
				t.Fatalf("missing empty directory: %s", root)
			}
			items, err := filepath.Glob(filepath.Join(filepath.Dir(root), ".arcssh-dir-*"))
			require(t, err)
			if len(items) > 0 {
				t.Fatalf("staging directories remain: %v", items)
			}
		}
	})
}

// Hold the first READ or WRITE on the server until a second request arrives.
// A serial copy cannot finish this exchange.
type overlapGate struct {
	started atomic.Int32
	ready   chan struct{}
}

func (g *overlapGate) wait() error {
	switch g.started.Add(1) {
	case 1:
		select {
		case <-g.ready:
		case <-time.After(2 * time.Second):
			return os.ErrDeadlineExceeded
		}
	case 2:
		close(g.ready)
	}
	return nil
}

type gatedRead struct {
	io.ReaderAt
	gate *overlapGate
}

func (r gatedRead) ReadAt(b []byte, off int64) (int, error) {
	if err := r.gate.wait(); err != nil {
		return 0, err
	}
	return r.ReaderAt.ReadAt(b, off)
}

type gatedWrite struct {
	io.WriterAt
	gate *overlapGate
}

func (w gatedWrite) WriteAt(b []byte, off int64) (int, error) {
	if err := w.gate.wait(); err != nil {
		return 0, err
	}
	return w.WriterAt.WriteAt(b, off)
}

type gatedFiles struct {
	sftp.FileReader
	sftp.FileWriter
	reads, writes *overlapGate
}

func (f gatedFiles) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	in, err := f.FileReader.Fileread(r)
	return gatedRead{in, f.reads}, err
}
func (f gatedFiles) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	out, err := f.FileWriter.Filewrite(r)
	return gatedWrite{out, f.writes}, err
}

func TestUploadAndDownloadOverlapRequests(t *testing.T) {
	reads, writes := &overlapGate{ready: make(chan struct{})}, &overlapGate{ready: make(chan struct{})}
	c := sftpFixture(t, func(h *sftp.Handlers) {
		gate := gatedFiles{h.FileGet, h.FilePut, reads, writes}
		h.FileGet = gate
		h.FilePut = gate
	})
	open := func(context.Context) (*sftp.Client, func(), error) { return c, func() {}, nil }
	name := testCwd + "/data"
	data := bytes.Repeat([]byte("abcdefgh"), (2<<20)/8)
	s := New(func(string, any) {})
	require(t, s.UploadBytes(t.Context(), open, c.Remove, "id", name, bytes.NewReader(data), int64(len(data))))
	out := filepath.Join(t.TempDir(), "out")
	require(t, s.DownloadToPath(t.Context(), open, "id", name, out))
	b, err := os.ReadFile(out)
	require(t, err)
	if !bytes.Equal(b, data) {
		t.Fatal("out-of-order file data")
	}
}

func TestRelaySourceWithLexicalRealPath(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	name := testCwd + "/source"
	require(t, WriteText(c, name, "data", 5))
	require(t, c.Symlink("source", testCwd+"/link"))
	root, info, err := relaySource(c, testCwd+"/link", true)
	require(t, err)
	if root != name || !info.Mode().IsRegular() {
		t.Fatalf("resolved %q %v", root, info)
	}
	if _, _, err := relaySource(c, testCwd+"/link", false); err == nil {
		t.Fatal("MCP symlink policy changed")
	}
}

type countingSymlinkLister struct {
	sftp.FileLister
	readlinks atomic.Int64
	stats     atomic.Int64
}

func (l *countingSymlinkLister) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	if r.Method == "Stat" {
		l.stats.Add(1)
	}
	return l.FileLister.Filelist(r)
}

func (l *countingSymlinkLister) Lstat(r *sftp.Request) (sftp.ListerAt, error) {
	if ll, ok := l.FileLister.(sftp.LstatFileLister); ok {
		return ll.Lstat(r)
	}
	return l.FileLister.Filelist(r)
}

func (l *countingSymlinkLister) Readlink(p string) (string, error) {
	l.readlinks.Add(1)
	if rl, ok := l.FileLister.(interface{ Readlink(string) (string, error) }); ok {
		return rl.Readlink(p)
	}
	return "target", nil
}

func TestListSkipsEagerResolveWhenManySymlinksAndStatResolvesOnDemand(t *testing.T) {
	var counter *countingSymlinkLister
	c := sftpFixture(t, func(h *sftp.Handlers) {
		counter = &countingSymlinkLister{FileLister: h.FileList}
		h.FileList = counter
	})
	dir := testCwd + "/manylinks"
	sub := dir + "/realdir"
	require(t, c.MkdirAll(sub))
	for i := 0; i < 80; i++ {
		require(t, c.Symlink(sub, path.Join(dir, "link-"+strings.Repeat("0", 3-len(strconvItoa(i)))+strconvItoa(i))))
	}
	counter.readlinks.Store(0)
	counter.stats.Store(0)
	rows, err := List(c, dir, true)
	require(t, err)
	if len(rows) != 81 {
		t.Fatalf("expected 81 entries, got %d", len(rows))
	}
	if counter.readlinks.Load() != 0 || counter.stats.Load() != 0 {
		t.Fatalf("expected zero eager ReadLink/Stat when symlinks > 64, got readlinks=%d stats=%d", counter.readlinks.Load(), counter.stats.Load())
	}
	entry, err := Stat(c, path.Join(dir, "link-000"))
	require(t, err)
	if !entry.IsSymlink || !entry.IsDir || entry.LinkTarget == "" {
		t.Fatalf("Stat failed to resolve symlink dir on demand: %+v", entry)
	}
}

func strconvItoa(i int) string {
	if i == 0 {
		return "0"
	}
	var digits [12]byte
	pos := len(digits)
	for i > 0 {
		pos--
		digits[pos] = byte('0' + i%10)
		i /= 10
	}
	return string(digits[pos:])
}

type offsetGatedRead struct {
	io.ReaderAt
	gate      *overlapGate
	minOffset int64
}

func (r offsetGatedRead) ReadAt(b []byte, off int64) (int, error) {
	if off >= r.minOffset {
		if err := r.gate.wait(); err != nil {
			return 0, err
		}
	}
	return r.ReaderAt.ReadAt(b, off)
}

type editableGatedFiles struct {
	sftp.FileReader
	sftp.FileWriter
	reads, writes *overlapGate
}

func (f editableGatedFiles) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	in, err := f.FileReader.Fileread(r)
	return offsetGatedRead{in, f.reads, 8192}, err
}
func (f editableGatedFiles) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	out, err := f.FileWriter.Filewrite(r)
	return gatedWrite{out, f.writes}, err
}

func TestEditableReadAndWriteOverlapConcurrentPipeline(t *testing.T) {
	reads, writes := &overlapGate{ready: make(chan struct{})}, &overlapGate{ready: make(chan struct{})}
	c := sftpFixture(t, func(h *sftp.Handlers) {
		gate := editableGatedFiles{h.FileGet, h.FilePut, reads, writes}
		h.FileGet = gate
		h.FilePut = gate
	})
	target := testCwd + "/large.conf"
	body := strings.Repeat("server_name example.local;\n", 40000) // ~1 MiB
	require(t, WriteEditable(c, target, body, "utf-8", 5))
	res, err := ReadEditable(c, target, false, 5)
	require(t, err)
	if res.Content != body || res.Encoding != "utf-8" {
		t.Fatalf("editable roundtrip mismatch: len=%d want=%d enc=%s", len(res.Content), len(body), res.Encoding)
	}
}

type chmodRecorder struct {
	sftp.FileCmder
	seen map[string]os.FileMode
}

func (r *chmodRecorder) Filecmd(req *sftp.Request) error {
	if req.Method == "Setstat" && req.AttrFlags().Permissions {
		r.seen[req.Filepath] = req.Attributes().FileMode().Perm()
		return nil
	}
	return r.FileCmder.Filecmd(req)
}

func TestDeletePathsChmodRecursiveAndDownloadPaths(t *testing.T) {
	var rec *chmodRecorder
	c := sftpFixture(t, func(h *sftp.Handlers) {
		rec = &chmodRecorder{FileCmder: h.FileCmd, seen: make(map[string]os.FileMode)}
		h.FileCmd = rec
	})
	root := testCwd + "/bundle"
	require(t, c.MkdirAll(root+"/sub"))
	for i := 0; i < 30; i++ {
		require(t, WriteText(c, path.Join(root, "f-"+strconvItoa(i)+".txt"), "hello-"+strconvItoa(i), 5))
	}
	require(t, WriteText(c, root+"/sub/nested.txt", "nested-content", 5))
	require(t, c.Symlink(root+"/sub/nested.txt", root+"/sub/link.txt"))

	require(t, ChmodRecursive(c, root, 0640, true))
	if rec.seen[root+"/sub/nested.txt"] != 0640 || rec.seen[root] != 0640 || rec.seen[root+"/sub"] != 0640 {
		t.Fatalf("expected recursive chmod on files and dirs, got %v", rec.seen)
	}
	if _, touchedLink := rec.seen[root+"/sub/link.txt"]; touchedLink {
		t.Fatalf("ChmodRecursive must not follow or chmod symlinks")
	}

	s := New(func(string, any) {})
	open := func(context.Context) (*sftp.Client, func(), error) { return c, func() {}, nil }
	dlDir := t.TempDir()
	require(t, s.DownloadPaths(t.Context(), open, "sess1", []string{root}, dlDir))
	got, err := os.ReadFile(filepath.Join(dlDir, "bundle", "sub", "nested.txt"))
	require(t, err)
	if string(got) != "nested-content" {
		t.Fatalf("downloaded nested file mismatch: %q", string(got))
	}
	if _, err := os.Lstat(filepath.Join(dlDir, "bundle", "sub", "link.txt")); !os.IsNotExist(err) {
		t.Fatalf("nested symlink should have been skipped during directory download")
	}

	require(t, DeletePaths(c, []string{root + "/f-0.txt", root}))
	if _, err := c.Lstat(root); !os.IsNotExist(err) {
		t.Fatalf("bundle directory still exists after DeletePaths: %v", err)
	}
}

func TestReadEditableWithExplicitEncoding(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	utf8Path := testCwd + "/utf8.txt"
	gbkPath := testCwd + "/gbk.txt"
	sampleText := "配置项=生产网关"

	require(t, WriteEditable(c, utf8Path, sampleText, "utf-8", 5))
	require(t, WriteEditable(c, gbkPath, sampleText, "gbk", 5))

	// Auto-detect
	autoUTF8, err := ReadEditableWithEncoding(c, utf8Path, false, "", 5)
	require(t, err)
	if autoUTF8.Encoding != "utf-8" || autoUTF8.Content != sampleText {
		t.Fatalf("auto utf8 mismatch: %+v", autoUTF8)
	}
	autoGBK, err := ReadEditableWithEncoding(c, gbkPath, false, "", 5)
	require(t, err)
	if autoGBK.Encoding != "gbk" || autoGBK.Content != sampleText {
		t.Fatalf("auto gbk mismatch: %+v", autoGBK)
	}

	// Explicit GBK re-decode on UTF-8 bytes must actually decode via GB18030 rather than staying UTF-8.
	forcedGBK, err := ReadEditableWithEncoding(c, utf8Path, false, "gbk", 5)
	require(t, err)
	if forcedGBK.Encoding != "gbk" || forcedGBK.Content == sampleText {
		t.Fatalf("explicit gbk did not re-decode utf8 bytes: %+v", forcedGBK)
	}

	// Explicit UTF-8 re-decode on GBK bytes must return utf-8 with replacement runes instead of auto-falling back to gbk.
	forcedUTF8, err := ReadEditableWithEncoding(c, gbkPath, false, "utf-8", 5)
	require(t, err)
	if forcedUTF8.Encoding != "utf-8" || !strings.ContainsRune(forcedUTF8.Content, '\uFFFD') {
		t.Fatalf("explicit utf-8 did not re-decode gbk bytes: %+v", forcedUTF8)
	}

	// Unknown encoding must error cleanly.
	if _, err := ReadEditableWithEncoding(c, utf8Path, false, "latin1", 5); err == nil {
		t.Fatal("unknown encoding was accepted")
	}
}

func TestEditableMetadataAndWriteEditableCheckedConflict(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	target := testCwd + "/app.yaml"
	initialBody := "port: 8080\n"
	require(t, WriteEditable(c, target, initialBody, "utf-8", 5))

	// ReadEditableWithEncoding populates ModTime, Mode, PermOctal directly without extra Stat.
	opened, err := ReadEditableWithEncoding(c, target, false, "", 5)
	require(t, err)
	if opened.ModTime == 0 || opened.Mode == "" || opened.PermOctal == "" || opened.Size != int64(len(initialBody)) {
		t.Fatalf("expected stat metadata on EditableFile, got %+v", opened)
	}

	// Saving with matching baseline succeeds and refreshes ModTime/Size.
	v2 := "port: 9090\nmode: prod\n"
	res, err := WriteEditableChecked(c, target, v2, "utf-8", 5, opened.ModTime, opened.Size)
	require(t, err)
	if !res.Saved || res.Conflict || res.Size != int64(len(v2)) || res.ModTime == 0 || res.PermOctal == "" {
		t.Fatalf("unexpected checked save result: %+v", res)
	}

	// Simulate external modification changing size (and/or modtime).
	external := "port: 7070\n# modified externally\n"
	require(t, WriteEditable(c, target, external, "utf-8", 5))

	// Saving with stale baseline detects conflict and preserves external content.
	conflictRes, err := WriteEditableChecked(c, target, "stale overwrite", "utf-8", 5, res.ModTime, res.Size)
	require(t, err)
	if conflictRes.Saved || !conflictRes.Conflict || conflictRes.Size != int64(len(external)) {
		t.Fatalf("expected conflict without overwrite, got %+v", conflictRes)
	}
	currentText, err := ReadText(c, target, 5)
	require(t, err)
	if currentText != external {
		t.Fatalf("conflict save overwrote remote file: got %q want %q", currentText, external)
	}

	// Skipping baseline check (expectedModTime <= 0 && expectedSize < 0) force-writes cleanly.
	forcedRes, err := WriteEditableChecked(c, target, "forced content\n", "utf-8", 5, 0, -1)
	require(t, err)
	if !forcedRes.Saved || forcedRes.Conflict || forcedRes.Size != int64(len("forced content\n")) {
		t.Fatalf("force checked save failed: %+v", forcedRes)
	}
}

type parallelFileGate struct {
	sftp.FileReader
	sftp.FileWriter
	activeReads  atomic.Int32
	activeWrites atomic.Int32
	readBarrier  chan struct{}
	writeBarrier chan struct{}
}

func (g *parallelFileGate) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	if strings.Contains(path.Base(r.Filepath), "file-") && g.activeReads.Add(1) == 2 {
		close(g.readBarrier)
	}
	select {
	case <-g.readBarrier:
	case <-time.After(2 * time.Second):
	}
	return g.FileReader.Fileread(r)
}

func (g *parallelFileGate) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	if strings.HasPrefix(path.Base(r.Filepath), ".arcssh-") && g.activeWrites.Add(1) == 2 {
		close(g.writeBarrier)
	}
	select {
	case <-g.writeBarrier:
	case <-time.After(2 * time.Second):
	}
	return g.FileWriter.Filewrite(r)
}

func TestConcurrentBatchUploadDirectoryAndDownloadPaths(t *testing.T) {
	gate := &parallelFileGate{
		readBarrier:  make(chan struct{}),
		writeBarrier: make(chan struct{}),
	}
	c := sftpFixture(t, func(h *sftp.Handlers) {
		gate.FileReader = h.FileGet
		gate.FileWriter = h.FilePut
		h.FileGet = gate
		h.FilePut = gate
	})
	var (
		mu       sync.Mutex
		progress []model.TransferProgress
	)
	s := New(func(_ string, v any) {
		mu.Lock()
		progress = append(progress, v.(model.TransferProgress))
		mu.Unlock()
	})
	open := func(context.Context) (*sftp.Client, func(), error) { return c, func() {}, nil }
	cleanup := func(p string) error { return c.Remove(p) }

	srcDir := filepath.Join(t.TempDir(), "batch-tree")
	require(t, os.MkdirAll(filepath.Join(srcDir, "nested", "deep"), 0755))
	require(t, os.MkdirAll(filepath.Join(srcDir, "empty"), 0755))
	for i := range 12 {
		sub := srcDir
		if i%2 == 0 {
			sub = filepath.Join(srcDir, "nested", "deep")
		}
		require(t, os.WriteFile(filepath.Join(sub, "file-"+strconvItoa(i)+".txt"), []byte("payload-"+strconvItoa(i)), 0600))
	}

	// UploadDirectory shares a single TransferID across 4 concurrent workers.
	uploaded, err := s.UploadDirectory(t.Context(), open, cleanup, "sess", testCwd, srcDir)
	require(t, err)
	if len(uploaded) != 12 {
		t.Fatalf("expected 12 uploaded files, got %d", len(uploaded))
	}
	if gate.activeWrites.Load() < 2 {
		t.Fatalf("expected concurrent upload workers, saw activeWrites=%d", gate.activeWrites.Load())
	}

	// DownloadPaths fetches files concurrently using worker pool.
	dlDir := t.TempDir()
	require(t, s.DownloadPaths(t.Context(), open, "sess", []string{testCwd + "/batch-tree"}, dlDir))
	if gate.activeReads.Load() < 2 {
		t.Fatalf("expected concurrent download workers, saw activeReads=%d", gate.activeReads.Load())
	}
	for i := range 12 {
		rel := filepath.Join(dlDir, "batch-tree", "file-"+strconvItoa(i)+".txt")
		if i%2 == 0 {
			rel = filepath.Join(dlDir, "batch-tree", "nested", "deep", "file-"+strconvItoa(i)+".txt")
		}
		got, err := os.ReadFile(rel)
		require(t, err)
		if string(got) != "payload-"+strconvItoa(i) {
			t.Fatalf("downloaded file %s mismatch: %q", rel, string(got))
		}
	}
	if _, err := os.Stat(filepath.Join(dlDir, "batch-tree", "empty")); err != nil {
		t.Fatalf("empty directory missing after DownloadPaths: %v", err)
	}
	mu.Lock()
	doneCount := 0
	for _, ev := range progress {
		if ev.Status == "done" {
			doneCount++
		}
	}
	mu.Unlock()
	if doneCount != 2 { // 1 aggregated UploadDirectory + 1 aggregated DownloadPaths parent task
		t.Fatalf("expected 2 aggregated done events, got %d", doneCount)
	}
	var dlParentID string
	mu.Lock()
	for _, ev := range progress {
		if ev.Status == "done" && ev.Direction == "download" && ev.ChildrenCount == 12 {
			dlParentID = ev.TransferID
		}
	}
	mu.Unlock()
	if dlParentID == "" || len(s.ListTransferChildren(dlParentID)) != 12 {
		t.Fatalf("expected aggregated download parent with 12 child records, parent=%q children=%d", dlParentID, len(s.ListTransferChildren(dlParentID)))
	}

	// Verify UploadPaths also runs file uploads concurrently on a single channel.
	gate2 := &parallelFileGate{
		readBarrier:  make(chan struct{}),
		writeBarrier: make(chan struct{}),
	}
	c2 := sftpFixture(t, func(h *sftp.Handlers) {
		gate2.FileReader = h.FileGet
		gate2.FileWriter = h.FilePut
		h.FileGet = gate2
		h.FilePut = gate2
	})
	var opens atomic.Int32
	open2 := func(context.Context) (*sftp.Client, func(), error) {
		opens.Add(1)
		return c2, func() {}, nil
	}
	upResults, err := s.UploadPaths(t.Context(), open2, func(p string) error { return c2.Remove(p) }, "sess2", testCwd, []string{srcDir})
	require(t, err)
	if len(upResults) != 12 || opens.Load() != 1 || gate2.activeWrites.Load() < 2 {
		t.Fatalf("unexpected concurrent UploadPaths result: len=%d opens=%d activeWrites=%d", len(upResults), opens.Load(), gate2.activeWrites.Load())
	}
}

func TestWindowsDrivePathsListAndDeleteGuard(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	require(t, c.MkdirAll("/C:/Users/Admin"))
	require(t, WriteText(c, "/C:/Users/Admin/note.txt", "ok", 5))
	require(t, WriteText(c, "/C:/top.txt", "top", 5))

	// List("/C:") auto-completes to /C:/ and produces clean child paths without "//".
	rows, err := List(c, "/C:", true)
	require(t, err)
	if len(rows) < 2 {
		t.Fatalf("expected entries under /C:, got %+v", rows)
	}
	for _, r := range rows {
		if strings.Contains(r.Path, "//") {
			t.Fatalf("double slash in child path %q", r.Path)
		}
		if !strings.HasPrefix(r.Path, "/C:/") {
			t.Fatalf("unexpected child path prefix %q", r.Path)
		}
	}

	rowsSub, err := List(c, "/C:/Users/", true)
	require(t, err)
	if len(rowsSub) != 1 || rowsSub[0].Path != "/C:/Users/Admin" {
		t.Fatalf("unexpected /C:/Users/ listing: %+v", rowsSub)
	}

	// Drive roots must strictly be blocked from deletion regardless of cwd.
	for _, rootTarget := range []string{"/C:", "/C:/", "C:", "C:/", `C:\`, "/D:", "/D:/"} {
		if err := Delete(c, rootTarget); err == nil || !strings.Contains(err.Error(), "cannot delete") {
			t.Fatalf("Delete(%q) = %v, expected cannot delete error", rootTarget, err)
		}
		if _, err := resolveDeletableTarget(c, "/D:/work", rootTarget); err == nil || !strings.Contains(err.Error(), "cannot delete") {
			t.Fatalf("resolveDeletableTarget(cwd=/D:/work, %q) = %v, expected cannot delete error", rootTarget, err)
		}
	}

	// Normal file deletion under /C:/ remains permitted.
	require(t, Delete(c, "/C:/top.txt"))
	if _, err := c.Lstat("/C:/top.txt"); !os.IsNotExist(err) {
		t.Fatalf("expected /C:/top.txt deleted, got %v", err)
	}
}

type sftpPacketSpyConn struct {
	io.ReadWriteCloser
	mu          sync.Mutex
	armed       bool
	sawStat     bool
	sawReadlink bool
	bothSeen    chan struct{}
	once        sync.Once
	hdr         [4]byte
	hdrRead     int
	remain      int
	needType    bool
	curType     byte
}

func newSftpPacketSpyConn(rwc io.ReadWriteCloser) *sftpPacketSpyConn {
	return &sftpPacketSpyConn{
		ReadWriteCloser: rwc,
		bothSeen:        make(chan struct{}),
	}
}

func (s *sftpPacketSpyConn) arm() {
	s.mu.Lock()
	s.armed = true
	s.sawStat = false
	s.sawReadlink = false
	s.mu.Unlock()
}

func (s *sftpPacketSpyConn) onPacketLocked(pktType byte) {
	if !s.armed {
		return
	}
	switch pktType {
	case 17: // SSH_FXP_STAT
		s.sawStat = true
	case 19: // SSH_FXP_READLINK
		s.sawReadlink = true
	}
	if s.sawStat && s.sawReadlink {
		s.once.Do(func() { close(s.bothSeen) })
	}
}

func (s *sftpPacketSpyConn) Read(p []byte) (int, error) {
	n, err := s.ReadWriteCloser.Read(p)
	if n > 0 {
		s.mu.Lock()
		data := p[:n]
		for len(data) > 0 {
			if s.hdrRead < 4 {
				take := min(4-s.hdrRead, len(data))
				copy(s.hdr[s.hdrRead:], data[:take])
				s.hdrRead += take
				data = data[take:]
				if s.hdrRead == 4 {
					s.remain = int(binary.BigEndian.Uint32(s.hdr[:]))
					s.needType = true
				}
				continue
			}
			if s.remain == 0 {
				s.hdrRead = 0
				continue
			}
			if s.needType {
				s.curType = data[0]
				s.needType = false
				s.remain--
				data = data[1:]
				if s.remain == 0 {
					s.onPacketLocked(s.curType)
					s.hdrRead = 0
				}
				continue
			}
			consume := min(s.remain, len(data))
			s.remain -= consume
			data = data[consume:]
			if s.remain == 0 {
				s.onPacketLocked(s.curType)
				s.hdrRead = 0
			}
		}
		s.mu.Unlock()
	}
	return n, err
}

type concurrentSymlinkGate struct {
	sftp.FileLister
	targetPath string
	bothSeen   <-chan struct{}
}

func (g *concurrentSymlinkGate) waitWireConcurrency() error {
	select {
	case <-g.bothSeen:
		return nil
	case <-time.After(2 * time.Second):
		return os.ErrDeadlineExceeded
	}
}

func (g *concurrentSymlinkGate) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	if r.Method == "Stat" && r.Filepath == g.targetPath {
		if err := g.waitWireConcurrency(); err != nil {
			return nil, err
		}
	}
	return g.FileLister.Filelist(r)
}

func (g *concurrentSymlinkGate) Lstat(r *sftp.Request) (sftp.ListerAt, error) {
	if ll, ok := g.FileLister.(sftp.LstatFileLister); ok {
		return ll.Lstat(r)
	}
	return g.FileLister.Filelist(r)
}

func (g *concurrentSymlinkGate) Readlink(p string) (string, error) {
	if p == g.targetPath {
		if err := g.waitWireConcurrency(); err != nil {
			return "", err
		}
	}
	if rl, ok := g.FileLister.(interface{ Readlink(string) (string, error) }); ok {
		return rl.Readlink(p)
	}
	return "", os.ErrNotExist
}

func TestListResolvesSymlinkReadLinkAndStatConcurrently(t *testing.T) {
	linkPath := testCwd + "/concurrent-link"
	left, right := net.Pipe()
	require(t, left.SetDeadline(time.Now().Add(5*time.Second)))

	spy := newSftpPacketSpyConn(right)
	handlers := sftp.InMemHandler()
	handlers.FileList = &concurrentSymlinkGate{
		FileLister: handlers.FileList,
		targetPath: linkPath,
		bothSeen:   spy.bothSeen,
	}
	server := sftp.NewRequestServer(spy, handlers, sftp.WithStartDirectory(testCwd))
	done := make(chan struct{})
	go func() { defer close(done); _ = server.Serve() }()
	t.Cleanup(func() { _ = left.Close(); _ = right.Close(); <-done })

	c, err := sftp.NewClientPipe(left, left, ClientOptions()...)
	require(t, err)
	t.Cleanup(func() { _ = c.Close() })

	require(t, c.MkdirAll(testCwd+"/realdir"))
	require(t, c.Symlink("realdir", linkPath))

	spy.arm()
	rows, err := List(c, testCwd, true)
	require(t, err)

	var found bool
	for _, row := range rows {
		if row.Path == linkPath {
			found = true
			if !row.IsSymlink || !row.IsDir || row.LinkTarget != "realdir" {
				t.Fatalf("unexpected concurrent symlink entry: %+v", row)
			}
		}
	}
	if !found {
		t.Fatalf("symlink entry %q missing from listing: %+v", linkPath, rows)
	}
}
