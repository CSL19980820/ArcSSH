package store

import (
	"arcssh/internal/model"
	"encoding/json"
	"errors"
	"golang.org/x/sys/windows"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestDataDirectoryProcessLock(t *testing.T) {
	const key = "ARCSSH_LOCK_TEST_DIR"
	if dir := os.Getenv(key); dir != "" {
		s, err := Open(dir)
		if err == nil {
			defer s.Close()
			t.Fatal("child acquired parent's directory")
		}
		if !errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
			t.Fatal(err)
		}
		return
	}
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	cmd := exec.Command(os.Args[0], "-test.run=^TestDataDirectoryProcessLock$")
	cmd.Env = append(os.Environ(), key+"="+dir)
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("child lock check: %v: %s", err, b)
	}
}

func TestAtomicReplaceFailurePreservesTarget(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "services.json")
	if err := WriteAtomic(target, []byte("first")); err != nil {
		t.Fatal(err)
	}
	reader, err := os.Open(target)
	if err != nil {
		t.Fatal(err)
	}
	replaceErr := WriteAtomic(target, []byte("second"))
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	if replaceErr == nil {
		t.Fatal("replaced a file opened without delete sharing")
	}
	b, err := os.ReadFile(target)
	if err != nil || string(b) != "first" {
		t.Fatal("original file lost", err)
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 {
		t.Fatal("temporary file left behind", err)
	}
	if err := WriteAtomic(target, []byte("second")); err != nil {
		t.Fatal(err)
	}
	b, err = os.ReadFile(target)
	if err != nil || string(b) != "second" {
		t.Fatal("replacement missing", err)
	}
}

func TestOwnerLockAndLists(t *testing.T) {
	dir := t.TempDir()
	open := func() *Store {
		s, e := Open(dir)
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() {
			if e := s.Close(); e != nil {
				t.Error(e)
			}
		})
		return s
	}
	s := open()
	if second, e := Open(dir); e == nil {
		second.Close()
		t.Fatal("second writer acquired lock")
	}
	h, e := s.SaveHost(model.HostConfig{Name: "test", Host: "localhost", Port: 22})
	if e != nil {
		t.Fatal(e)
	}
	before, e := s.HostConfigHash(h.ID)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.RecordUsage(h.ID); e != nil {
		t.Fatal(e)
	}
	after, e := s.HostConfigHash(h.ID)
	if e != nil || before != after {
		t.Fatal("usage changed approval binding", e)
	}
	cfg, e := s.GetHostForEdit(h.ID)
	if e != nil {
		t.Fatal(e)
	}
	cfg.Auth.Password = "test value"
	if _, e = s.SaveHost(cfg); e != nil {
		t.Fatal(e)
	}
	after, e = s.HostConfigHash(h.ID)
	if e != nil || after == before {
		t.Fatal("credential change did not invalidate binding", e)
	}
	v, e := s.SaveMountedService(model.MountedService{HostID: h.ID, Name: "one"})
	if e != nil {
		t.Fatal(e)
	}
	v.Name = "two"
	if _, e = s.SaveMountedService(v); e != nil {
		t.Fatal(e)
	}
	empty, e := s.ListMountedServices("other")
	if e != nil || empty == nil || len(empty) != 0 {
		t.Fatal(empty, e)
	}
	list, e := s.ListServicesByIDs([]string{v.ID})
	if e != nil || len(list) != 1 || list[0].Name != "two" {
		t.Fatal(list, e)
	}
	if e = s.DeleteMountedService(v.ID); e != nil {
		t.Fatal(e)
	}
	snippets, e := s.ListSnippets()
	if e != nil || len(snippets) < 8 {
		t.Fatal(snippets, e)
	}
	for _, v := range snippets {
		if e := s.DeleteSnippet(v.ID); e != nil {
			t.Fatal(e)
		}
	}
	if e := s.Close(); e != nil {
		t.Fatal(e)
	}
	s = open()
	snippets, e = s.ListSnippets()
	if e != nil || snippets == nil || len(snippets) != 0 {
		t.Fatal("empty list reseeded", e)
	}
	custom, e := s.SaveSnippet(model.Snippet{Name: "custom", Shell: "linux", Body: "pwd"})
	if e != nil {
		t.Fatal(e)
	}
	custom.Body = "date"
	if _, e = s.SaveSnippet(custom); e != nil {
		t.Fatal(e)
	}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	file := filepath.Join(dir, "snippets.json")
	if e = os.WriteFile(file, []byte("{"), 0600); e != nil {
		t.Fatal(e)
	}
	_, e = Open(dir)
	if _, ok := e.(*json.SyntaxError); !ok {
		t.Fatal("expected original parse error", e)
	}
	if e = WriteAtomic(file, []byte("[]")); e != nil {
		t.Fatal(e)
	}
	s = open()
}
