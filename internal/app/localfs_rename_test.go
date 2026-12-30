package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalFsRenamePreservesExisting(t *testing.T) {
	root := t.TempDir()
	a := new(App)
	src := filepath.Join(root, "report")
	dst := filepath.Join(root, "archive")
	for _, p := range []string{src, dst} {
		if err := os.WriteFile(p, []byte(filepath.Base(p)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.LocalFsRename(src, dst); err == nil || !strings.Contains(err.Error(), "同名") {
		t.Errorf("missing rename conflict feedback: %v", err)
	}
	for _, p := range []string{src, dst} {
		if content, err := os.ReadFile(p); err != nil || string(content) != filepath.Base(p) {
			t.Errorf("changed %s, got %q err=%v", p, content, err)
		}
	}
	srcDir, dstDir := filepath.Join(root, "first"), filepath.Join(root, "second")
	if err := os.Mkdir(srcDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := a.LocalFsRename(srcDir, dstDir); err != nil {
		t.Fatal(err)
	}
	if err := a.LocalFsRename(dstDir, dstDir); err != nil {
		t.Fatalf("same name: %v", err)
	}
	if err := a.LocalFsRename(dstDir, filepath.Join(root, "SECOND")); err != nil {
		t.Fatalf("case change: %v", err)
	}
}
