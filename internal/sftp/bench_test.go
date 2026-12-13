package sftp

import (
	"fmt"
	"net"
	"path"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

func benchFixture(b *testing.B) *sftp.Client {
	b.Helper()
	left, right := net.Pipe()
	if err := left.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
		b.Fatal(err)
	}
	handlers := sftp.InMemHandler()
	server := sftp.NewRequestServer(right, handlers, sftp.WithStartDirectory(testCwd))
	done := make(chan struct{})
	go func() { defer close(done); server.Serve() }()
	b.Cleanup(func() { left.Close(); right.Close(); <-done })
	client, err := sftp.NewClientPipe(left, left, ClientOptions()...)
	if err != nil {
		b.Fatal(err)
	}
	if err := client.MkdirAll(testCwd); err != nil {
		b.Fatal(err)
	}
	return client
}

func BenchmarkList2000FilesWith300Symlinks(b *testing.B) {
	c := benchFixture(b)
	dir := testCwd + "/bigdir"
	if err := c.MkdirAll(dir); err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 1700; i++ {
		f, err := c.Create(path.Join(dir, fmt.Sprintf("file-%04d.log", i)))
		if err != nil {
			b.Fatal(err)
		}
		f.Close()
	}
	for i := 0; i < 300; i++ {
		if err := c.Symlink(path.Join(dir, "file-0000.log"), path.Join(dir, fmt.Sprintf("link-%04d", i))); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rows, err := List(c, dir, true)
		if err != nil {
			b.Fatal(err)
		}
		if len(rows) != 2000 {
			b.Fatalf("expected 2000 entries, got %d", len(rows))
		}
	}
}

func BenchmarkEditableConcurrentWriteAndRead2MB(b *testing.B) {
	c := benchFixture(b)
	target := testCwd + "/bench-2mb.yaml"
	payload := strings.Repeat("key_name: value_for_benchmark_test_0123456789\n", 45000) // ~2.0 MiB
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := WriteEditable(c, target, payload, "utf-8", 10); err != nil {
			b.Fatal(err)
		}
		got, err := ReadEditable(c, target, false, 10)
		if err != nil {
			b.Fatal(err)
		}
		if len(got.Content) != len(payload) {
			b.Fatalf("size mismatch: got %d want %d", len(got.Content), len(payload))
		}
	}
}
