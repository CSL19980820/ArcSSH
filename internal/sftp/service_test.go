package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"golang.org/x/text/encoding/simplifiedchinese"
	"io"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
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
	var receipts []model.TransferProgress
	s := New(func(_ string, v any) {
		p := v.(model.TransferProgress)
		if p.Status == "done" {
			receipts = append(receipts, p)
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
	if !bytes.Equal(data, body) || len(receipts) != 3 {
		t.Fatal("unexpected transfer result")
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
	for _, p := range receipts {
		if p.BytesDone != p.BytesTotal || p.BytesPerSec <= 0 {
			t.Fatal(p)
		}
		if p.BytesDone == int64(len(body)) {
			t.Logf("OpenSSH %s: %d bytes, %.1f MiB/s", p.Direction, p.BytesDone, float64(p.BytesPerSec)/(1<<20))
		}
	}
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
