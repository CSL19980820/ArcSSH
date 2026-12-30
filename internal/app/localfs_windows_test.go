package app

import (
	"golang.org/x/sys/windows"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalFsHiddenAttribute(t *testing.T) {
	dir := t.TempDir()
	name := filepath.Join(dir, "private.txt")
	if err := os.WriteFile(name, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	ptr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetFileAttributes(ptr, windows.FILE_ATTRIBUTE_HIDDEN); err != nil {
		t.Fatal(err)
	}
	a := new(App)
	rows, err := a.LocalFsList(dir, false)
	if err != nil || len(rows) != 0 {
		t.Fatalf("unexpected listing: %v %v", rows, err)
	}
	rows, err = a.LocalFsList(dir, true)
	if err != nil || len(rows) != 1 || !rows[0].IsHidden {
		t.Fatalf("unexpected hidden row: %v %v", rows, err)
	}
}
