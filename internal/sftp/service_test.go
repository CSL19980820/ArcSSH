package sftp

import (
	"net"
	"os"
	"strings"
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
	client, err := sftp.NewClientPipe(left, left)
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
	if err := WriteText(c, target, "replacement"); err == nil {
		t.Fatal("failed rename reported success")
	}
	content, err := ReadText(c, target)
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
