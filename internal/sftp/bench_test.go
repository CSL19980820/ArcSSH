package sftp

import (
	"fmt"
	"net"
	"os"
	"path"
	"strings"
	"sync"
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

type delayedLister struct {
	sftp.FileLister
	delay time.Duration
}

func (d delayedLister) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	if r.Method == "Readdir" || r.Method == "Stat" {
		time.Sleep(d.delay)
	}
	return d.FileLister.Filelist(r)
}

func (d delayedLister) Lstat(r *sftp.Request) (sftp.ListerAt, error) {
	if ll, ok := d.FileLister.(sftp.LstatFileLister); ok {
		return ll.Lstat(r)
	}
	return d.FileLister.Filelist(r)
}

func (d delayedLister) Readlink(p string) (string, error) {
	time.Sleep(d.delay)
	if rl, ok := d.FileLister.(interface{ Readlink(string) (string, error) }); ok {
		return rl.Readlink(p)
	}
	return "", os.ErrNotExist
}

func setupDelayedDirsFixture(b *testing.B, dirCount int, delay time.Duration) (*sftp.Client, []string) {
	b.Helper()
	left, right := net.Pipe()
	if err := left.SetDeadline(time.Now().Add(60 * time.Second)); err != nil {
		b.Fatal(err)
	}
	handlers := sftp.InMemHandler()
	handlers.FileList = delayedLister{FileLister: handlers.FileList, delay: delay}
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
	dirs := make([]string, 0, dirCount)
	for i := 0; i < dirCount; i++ {
		d := fmt.Sprintf("%s/batch-%02d", testCwd, i)
		if err := client.MkdirAll(d); err != nil {
			b.Fatal(err)
		}
		f, err := client.Create(path.Join(d, "item.txt"))
		if err != nil {
			b.Fatal(err)
		}
		f.Close()
		dirs = append(dirs, d)
	}
	return client, dirs
}

func BenchmarkList12DirsSerialVsConcurrent6Workers(b *testing.B) {
	c, dirs := setupDelayedDirsFixture(b, 12, 2*time.Millisecond)
	b.Run("Serial", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			for _, d := range dirs {
				if _, err := List(c, d, true); err != nil {
					b.Fatal(err)
				}
			}
		}
	})
	b.Run("Concurrent6", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			jobs := make(chan string, len(dirs))
			for _, d := range dirs {
				jobs <- d
			}
			close(jobs)
			var wg sync.WaitGroup
			for range 6 {
				wg.Go(func() {
					for d := range jobs {
						if _, err := List(c, d, true); err != nil {
							b.Error(err)
						}
					}
				})
			}
			wg.Wait()
		}
	})
}
