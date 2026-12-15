package main

import (
	"archive/zip"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPortableZipIsDeterministicAndContainsMarkerAndBilingualNotes(t *testing.T) {
	stamp := time.Date(2026, 12, 15, 6, 0, 0, 0, time.UTC)

	var first, second bytes.Buffer
	if err := writeZip(&first, "ArcSSH.exe", strings.NewReader("MZ-ARCSSH"), strings.NewReader("MZ-MCP"), stamp, nil); err != nil {
		t.Fatal(err)
	}
	if err := writeZip(&second, "ArcSSH.exe", strings.NewReader("MZ-ARCSSH"), strings.NewReader("MZ-MCP"), stamp, nil); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first.Bytes(), second.Bytes()) {
		t.Fatal("identical inputs produced non-deterministic ZIP bytes")
	}

	zr, err := zip.NewReader(bytes.NewReader(first.Bytes()), int64(first.Len()))
	if err != nil {
		t.Fatal(err)
	}

	var names []string
	contents := make(map[string]string)
	for _, f := range zr.File {
		names = append(names, f.Name)
		if !f.Modified.UTC().Equal(stamp) {
			t.Fatalf("entry %s mtime = %v, want %v", f.Name, f.Modified.UTC(), stamp)
		}
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		contents[f.Name] = string(b)
	}

	wantOrder := []string{"ArcSSH.exe", "arcssh-mcp.exe", "portable.arcssh", "README-portable.txt"}
	if strings.Join(names, ",") != strings.Join(wantOrder, ",") {
		t.Fatalf("entries = %v, want %v", names, wantOrder)
	}
	if contents["ArcSSH.exe"] != "MZ-ARCSSH" || contents["arcssh-mcp.exe"] != "MZ-MCP" {
		t.Fatalf("executable payload mismatch")
	}
	if !strings.Contains(contents["portable.arcssh"], "mode=portable") {
		t.Fatalf("marker content unexpected: %q", contents["portable.arcssh"])
	}
	readme := contents["README-portable.txt"]
	if !strings.Contains(readme, "ArcSSH Portable Edition") || !strings.Contains(readme, "ArcSSH 便携版说明") {
		t.Fatalf("README-portable.txt missing bilingual sections: %q", readme)
	}
}

func TestPortableZipCLIAndPathSafety(t *testing.T) {
	dir := t.TempDir()
	prog := filepath.Join(dir, "ArcSSH.exe")
	mcp := filepath.Join(dir, "arcssh-mcp.exe")
	extraA := filepath.Join(dir, "b.txt")
	extraB := filepath.Join(dir, "a.txt")
	for p, body := range map[string]string{
		prog:   "main-bin",
		mcp:    "mcp-bin",
		extraA: "second",
		extraB: "first",
	} {
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	outZip := filepath.Join(dir, "ArcSSH-0.12.0-windows-amd64.zip")
	var out bytes.Buffer
	if err := runArgs([]string{
		"-program", prog,
		"-mcp", mcp,
		"-time", "2026-12-15T06:00:00Z",
		"-o", outZip,
		"-file", extraA + "=docs/z.txt",
		"-file", extraB + "=docs/a.txt",
	}, &out); err != nil {
		t.Fatalf("runArgs failed: %v", err)
	}

	zr, err := zip.OpenReader(outZip)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	var names []string
	for _, f := range zr.File {
		names = append(names, f.Name)
	}
	want := []string{"ArcSSH.exe", "arcssh-mcp.exe", "portable.arcssh", "README-portable.txt", "docs/a.txt", "docs/z.txt"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Fatalf("sorted entries = %v, want %v", names, want)
	}

	// Reject path traversal, absolute paths, and reserved collisions.
	for _, badDest := range []string{"../evil.txt", "/etc/passwd", "C:/evil", "portable.arcssh", "ArcSSH.exe"} {
		err := runArgs([]string{
			"-program", prog,
			"-time", "2026-12-15T06:00:00Z",
			"-o", filepath.Join(dir, "bad.zip"),
			"-file", extraA + "=" + badDest,
		}, &out)
		if err == nil {
			t.Fatalf("expected unsafe destination %q to be rejected", badDest)
		}
	}
}
