package store

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"arcssh/internal/model"
)

func TestStoreMoveHostsOnlyChangesGroup(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	group, err := s.SaveGroup(model.Group{Name: "target"})
	if err != nil {
		t.Fatal(err)
	}
	hosts, err := s.SaveHostsBatch([]model.HostConfig{
		{Name: "a", Host: "a.invalid", ReadOnly: true, IsProduction: true, Tags: []string{"tag"}},
		{Name: "b", Host: "b.invalid", GroupID: group.ID},
		{Name: "c", Host: "c.invalid"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateHostBookmarks(hosts[0].ID, []string{"/updated"}); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordUsage(hosts[0].ID); err != nil {
		t.Fatal(err)
	}
	want := slices.Clone(s.vault.Hosts)
	ids := []string{hosts[2].ID, hosts[1].ID, hosts[0].ID, hosts[2].ID}
	var checked []string
	validate := func(h model.HostConfig) error {
		checked = append(checked, h.ID)
		if h.GroupID != group.ID {
			t.Fatal("validated the old group")
		}
		return nil
	}
	moved, err := s.MoveHostsToGroup(ids, group.ID, validate)
	if err != nil || len(moved) != 2 || moved[0].ID != ids[0] || moved[1].ID != ids[2] {
		t.Fatalf("wrong move order or count: moved=%d err=%v", len(moved), err)
	}
	moved[1].Tags[0], moved[1].Bookmarks[0] = "changed", "/changed"
	for _, i := range []int{0, 2} {
		want[i].GroupID, want[i].UpdatedAt = group.ID, s.vault.Hosts[0].UpdatedAt
	}
	if !reflect.DeepEqual(s.vault.Hosts, want) || want[0].Tags[0] != "tag" || want[0].Bookmarks[0] != "/updated" {
		t.Fatal("move modified unrelated fields or returned aliases")
	}
	path := filepath.Join(dir, "vault.json")
	var disk vault
	if err := readJSON(path, &disk); err != nil || !reflect.DeepEqual(disk.Hosts, want) {
		t.Fatalf("persisted hosts do not match latest records: %v", err)
	}

	// 用固定修改时间验证空操作没有重写文件，不依赖机器时钟精度。
	stamp := time.Unix(1000000000, 0)
	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	for _, selection := range [][]string{nil, ids} {
		if got, err := s.MoveHostsToGroup(selection, group.ID, validate); err != nil || got == nil || len(got) != 0 {
			t.Fatalf("no-op must return []: %v", err)
		}
	}
	if _, err := s.MoveHostsToGroup([]string{ids[0], "missing"}, "", validate); err == nil {
		t.Fatal("accepted a missing host")
	}
	info, err := os.Stat(path)
	if err != nil || !info.ModTime().Equal(stamp) || !reflect.DeepEqual(s.vault.Hosts, want) {
		t.Fatalf("empty, same-group or incomplete selection changed the vault: %v", err)
	}
	if !slices.Equal(checked, []string{ids[0], ids[2]}) {
		t.Fatalf("expected one validation per moved host, got %v", checked)
	}
}

func TestStoreMoveHostsWriteFailure(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	g, err := s.SaveGroup(model.Group{Name: "target"})
	if err != nil {
		t.Fatal(err)
	}
	h, err := s.SaveHost(model.HostConfig{Name: "demo", Host: "demo.invalid"})
	if err != nil {
		t.Fatal(err)
	}
	move := func() error {
		got, err := s.MoveHostsToGroup([]string{h.ID}, g.ID, func(model.HostConfig) error { return nil })
		if len(got) != 0 || s.ListHosts().Hosts[0].GroupID != "" {
			t.Fatal("failed write reported a move or changed the in-memory record")
		}
		return err
	}
	s.formatReadOnly = true
	if err := move(); !errors.Is(err, ErrFormatTooNew) {
		t.Fatalf("read-only error: %v", err)
	}
	s.formatReadOnly = false
	// 文件不能当目录使用，稳定触发实际写入失败。
	s.dir = filepath.Join(dir, "vault.json")
	if err := move(); err == nil {
		t.Fatal("expected persistence failure")
	}
}

func TestStoreMoveHostsKeepsConcurrentFavorite(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	g, err := s.SaveGroup(model.Group{Name: "target"})
	if err != nil {
		t.Fatal(err)
	}
	h, err := s.SaveHost(model.HostConfig{Name: "demo", Host: "demo.invalid"})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.ToggleFavorite(h.ID, true) }()
	_, moveErr := s.MoveHostsToGroup([]string{h.ID}, g.ID, func(model.HostConfig) error { return nil })
	if favoriteErr := <-done; favoriteErr != nil || moveErr != nil {
		t.Fatalf("favorite=%v move=%v", favoriteErr, moveErr)
	}
	if got := s.ListHosts().Hosts[0]; !got.Favorite || got.GroupID != g.ID {
		t.Fatal("one update overwrote the other")
	}
}
