package sftp

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateArchiveEntryPath(t *testing.T) {
	validCases := []struct {
		in   string
		want string
	}{
		{"./project/src/main.go", "project/src/main.go"},
		{"app/", "app"},
		{"dir/sub/file.txt", "dir/sub/file.txt"},
		{".", ""},
	}
	for _, tc := range validCases {
		got, err := ValidateArchiveEntryPath(tc.in)
		if err != nil {
			t.Fatalf("ValidateArchiveEntryPath(%q) unexpected err: %v", tc.in, err)
		}
		if got != tc.want {
			t.Fatalf("ValidateArchiveEntryPath(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	invalidCases := []string{
		"",
		"/etc/passwd",
		"\\Windows\\System32\\cmd.exe",
		"C:/evil.txt",
		"a/../../escape.txt",
		"../secret",
		"dir/CON.txt",
		"dir/nul",
		"dir/COM1",
		"dir/trailing ",
		"dir/trailing.",
		"bad\x00name",
	}
	for _, bad := range invalidCases {
		if _, err := ValidateArchiveEntryPath(bad); err == nil {
			t.Fatalf("ValidateArchiveEntryPath(%q) should fail", bad)
		}
	}
}

func TestStreamLocalDirAndExtractAtomicRoundTrip(t *testing.T) {
	srcParent := t.TempDir()
	srcDir := filepath.Join(srcParent, "release-bundle")
	require(t, os.MkdirAll(filepath.Join(srcDir, "nested", "deep"), 0755))
	require(t, os.WriteFile(filepath.Join(srcDir, "root.txt"), []byte("hello root"), 0644))
	require(t, os.WriteFile(filepath.Join(srcDir, "nested", "deep", "app.conf"), []byte("port=8080\n"), 0644))

	var archive bytes.Buffer
	var streamed int64
	err := StreamLocalDirToTar(context.Background(), srcDir, true, &archive, func(_ string, delta int64) {
		streamed += delta
	})
	require(t, err)
	if streamed != int64(len("hello root")+len("port=8080\n")) {
		t.Fatalf("unexpected streamed byte count: %d", streamed)
	}

	stageParent := filepath.Join(t.TempDir(), "stage")
	destDir := filepath.Join(t.TempDir(), "dest")
	published, err := ExtractTarStreamAtomic(context.Background(), bytes.NewReader(archive.Bytes()), true, stageParent, destDir, nil)
	require(t, err)
	if len(published) != 1 || filepath.Base(published[0]) != "release-bundle" {
		t.Fatalf("unexpected published paths: %v", published)
	}

	got1, err := os.ReadFile(filepath.Join(destDir, "release-bundle", "root.txt"))
	require(t, err)
	if string(got1) != "hello root" {
		t.Fatalf("root.txt mismatch: %q", string(got1))
	}
	got2, err := os.ReadFile(filepath.Join(destDir, "release-bundle", "nested", "deep", "app.conf"))
	require(t, err)
	if string(got2) != "port=8080\n" {
		t.Fatalf("app.conf mismatch: %q", string(got2))
	}

	// Verify staging directory was cleaned up completely.
	leftover, err := os.ReadDir(stageParent)
	require(t, err)
	if len(leftover) != 0 {
		t.Fatalf("staging temp directory leaked: %v", leftover)
	}
}

func TestExtractTarStreamBlocksTraversalAndLeavesDestClean(t *testing.T) {
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	require(t, tw.WriteHeader(&tar.Header{
		Name:     "ok/file.txt",
		Mode:     0644,
		Size:     2,
		Typeflag: tar.TypeReg,
	}))
	_, err := tw.Write([]byte("ok"))
	require(t, err)
	require(t, tw.WriteHeader(&tar.Header{
		Name:     "ok/../../evil.txt",
		Mode:     0644,
		Size:     4,
		Typeflag: tar.TypeReg,
	}))
	_, err = tw.Write([]byte("evil"))
	require(t, err)
	require(t, tw.Close())
	require(t, gw.Close())

	stageParent := filepath.Join(t.TempDir(), "stage")
	destDir := filepath.Join(t.TempDir(), "dest")
	_, err = ExtractTarStreamAtomic(context.Background(), bytes.NewReader(buf.Bytes()), true, stageParent, destDir, nil)
	if err == nil || !strings.Contains(err.Error(), "escapes destination directory") {
		t.Fatalf("expected traversal error, got: %v", err)
	}
	// Destination must remain untouched because extraction failed before atomic publish.
	entries, err := os.ReadDir(destDir)
	require(t, err)
	if len(entries) != 0 {
		t.Fatalf("destination polluted on failed archive: %v", entries)
	}
}

func TestExtractTarStreamBlocksEscapingSymlink(t *testing.T) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	require(t, tw.WriteHeader(&tar.Header{
		Name:     "pkg/escape-link",
		Typeflag: tar.TypeSymlink,
		Linkname: "../../etc/passwd",
	}))
	require(t, tw.Close())

	stageParent := filepath.Join(t.TempDir(), "stage")
	destDir := filepath.Join(t.TempDir(), "dest")
	_, err := ExtractTarStreamAtomic(context.Background(), bytes.NewReader(buf.Bytes()), false, stageParent, destDir, nil)
	if err == nil || !strings.Contains(err.Error(), "escapes staging root") {
		t.Fatalf("expected symlink escape error, got: %v", err)
	}
}

func TestExtractTarStreamDetectsTruncatedGzip(t *testing.T) {
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	payload := bytes.Repeat([]byte("A"), 4096)
	require(t, tw.WriteHeader(&tar.Header{
		Name:     "dir/big.bin",
		Mode:     0644,
		Size:     int64(len(payload)),
		Typeflag: tar.TypeReg,
	}))
	_, err := tw.Write(payload)
	require(t, err)
	require(t, tw.Close())
	require(t, gw.Close())

	truncated := buf.Bytes()[:len(buf.Bytes())/2]
	stageParent := filepath.Join(t.TempDir(), "stage")
	destDir := filepath.Join(t.TempDir(), "dest")
	_, err = ExtractTarStreamAtomic(context.Background(), bytes.NewReader(truncated), true, stageParent, destDir, nil)
	if err == nil {
		t.Fatal("expected error for truncated gzip archive")
	}
	entries, err := os.ReadDir(destDir)
	require(t, err)
	if len(entries) != 0 {
		t.Fatalf("truncated archive polluted destDir: %v", entries)
	}
}
