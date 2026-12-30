package sftp

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func BenchmarkDownloadDirectoryVersion128Files(b *testing.B) {
	root := b.TempDir()
	nested := filepath.Join(root, "nested")
	if err := os.Mkdir(nested, 0700); err != nil {
		b.Fatal(err)
	}
	for i := range 128 {
		if err := os.WriteFile(filepath.Join(nested, fmt.Sprintf("file-%d", i)), []byte("original"), 0600); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportAllocs()
	for b.Loop() {
		if _, err := directoryVersion(b.Context(), nil, root); err != nil {
			b.Fatal(err)
		}
	}
}

// Include the actual SFTP directory scan, transfer, local publication and
// persistence. Only fixture setup and final byte checks are outside the timer.
func BenchmarkDownloadDirectory128Files(b *testing.B) {
	c := benchFixture(b)
	const root = testCwd + "/bundle"
	const count = 128
	data := bytes.Repeat([]byte("12345678"), 512)
	if err := c.MkdirAll(root + "/nested"); err != nil {
		b.Fatal(err)
	}
	for i := range count {
		f, err := c.Create(fmt.Sprintf("%s/nested/file-%d", root, i))
		if err != nil {
			b.Fatal(err)
		}
		if _, err = f.Write(data); err != nil {
			b.Fatal(err)
		}
		if err = f.Close(); err != nil {
			b.Fatal(err)
		}
	}
	b.SetBytes(count * int64(len(data)))
	b.ReportAllocs()
	ctx := testTransferSession(b.Context(), "local", "peer")
	for b.Loop() {
		b.StopTimer()
		dir := b.TempDir()
		s := New(nil)
		s.SetDataDir(b.TempDir())
		b.StartTimer()
		err := s.DownloadPaths(ctx, openTestTransfer(c), "local", []string{root}, dir)
		b.StopTimer()
		if err != nil {
			b.Fatal(err)
		}
		for i := range count {
			got, err := os.ReadFile(filepath.Join(dir, "bundle", "nested", fmt.Sprintf("file-%d", i)))
			if err != nil || !bytes.Equal(got, data) {
				b.Fatalf("file %d, bytes=%d err=%v", i, len(got), err)
			}
		}
		b.StartTimer()
	}
}
