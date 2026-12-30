package store

import (
	"arcssh/internal/model"
	syncpkg "arcssh/internal/sync"
	"bytes"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func reopenDeleteStore(t *testing.T, s *Store) *Store {
	t.Helper()
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(s.dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reopened.Close() })
	return reopened
}

func TestVaultDeletionsRecoverAfterRestart(t *testing.T) {
	s := newDeleteHostStore(t)
	old, err := s.ExportSyncSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.dir, tombstonesFileName)
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHosts([]string{"1", "3"}); err != nil {
		t.Fatal(err)
	}
	original, err := s.ExportSyncSnapshot()
	if err != nil || len(original.Hosts) != 3 || len(original.Deleted) != 2 {
		t.Fatalf("after deletion: hosts=%d, deleted=%v, err=%v", len(original.Hosts), original.Deleted, err)
	}
	s = reopenDeleteStore(t, s)
	current, err := s.ExportSyncSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	old.Hosts[3].UpdatedAt = original.Deleted["host:3"]
	merged := syncpkg.MergeSnapshots(current, old, time.Now().UnixMilli())
	if len(merged.Hosts) != 3 || !maps.Equal(original.Deleted, current.Deleted) {
		t.Fatalf("before close: hosts=%d markers=%d, reopened: hosts=%d markers=%d, after merging old snapshot: hosts=%d",
			len(original.Hosts), len(original.Deleted), len(current.Hosts), len(current.Deleted), len(merged.Hosts))
	}

	// 同编号的更新晚于删除，合并后应保留新版。恢复标记不能改用重启时间。
	old.Hosts[1].UpdatedAt = original.Deleted["host:1"] + 1
	old.Hosts[1].Name = "重建的主机"
	merged = syncpkg.MergeSnapshots(current, old, time.Now().UnixMilli())
	if err := s.ApplySyncSnapshot(merged); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path, path+".blocked"); err != nil {
		t.Fatal(err)
	}
	s = reopenDeleteStore(t, s)
	updated, err := s.ExportSyncSnapshot()
	if err != nil || !maps.Equal(updated.Deleted, original.Deleted) {
		t.Fatalf("restored timestamps: %v, %v", updated.Deleted, err)
	}
	again := syncpkg.MergeSnapshots(updated, current, time.Now().UnixMilli())
	if len(again.Hosts) != 4 || again.Hosts[1].ID != "1" || again.Hosts[1].Name != "重建的主机" {
		t.Fatal("newer host did not survive the second merge")
	}
	var disk map[string]int64
	if err := readJSON(path, &disk); err != nil || !maps.Equal(disk, original.Deleted) {
		t.Fatalf("markers not repaired on open: %v, %v", disk, err)
	}
}

func TestVaultDeletionsAccumulateAndRetryWithoutLosingOtherMarkers(t *testing.T) {
	s := newDeleteHostStore(t)
	path := filepath.Join(s.dir, tombstonesFileName)
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHosts([]string{"0", "2"}); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHost("1"); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteGroup("dev"); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordUsage("4"); err != nil {
		t.Fatal(err)
	}
	s = reopenDeleteStore(t, s)
	initial, err := s.ExportSyncSnapshot()
	if err != nil || len(initial.Hosts) != 2 || len(initial.Deleted) != 4 || initial.Deleted["group:dev"] == 0 {
		t.Fatalf("lost a pending batch: %v, %v", initial.Deleted, err)
	}
	if err := s.DeleteHost("3"); err != nil {
		t.Fatal(err)
	}
	s = reopenDeleteStore(t, s)
	if err := os.Rename(path, path+".blocked"); err != nil {
		t.Fatal(err)
	}
	// 启动时副文件不可读。恢复后须同时保留其中更晚的删除与非主机记录。
	newer := initial.Deleted["host:0"] + 123
	if err := writeJSON(path, map[string]int64{"host:0": newer, "snippet:previous": newer}); err != nil {
		t.Fatal(err)
	}
	saved, err := s.SaveGroup(model.Group{Name: "新分组"})
	if err != nil {
		t.Fatal(err)
	}
	var disk map[string]int64
	if err := readJSON(path, &disk); err != nil || len(disk) != 6 || disk["snippet:previous"] != newer ||
		disk["host:0"] != newer || disk["host:3"] == 0 || disk["group:dev"] != initial.Deleted["group:dev"] {
		t.Fatalf("merged markers: %v, %v", disk, err)
	}
	if _, err := s.SaveGroup(saved); err != nil {
		t.Fatal(err)
	}
	var v vault
	if err := readJSON(filepath.Join(s.dir, "vault.json"), &v); err != nil || len(v.PendingDeletes) != 0 {
		t.Fatalf("confirmed markers still in main file: %v, %v", v.PendingDeletes, err)
	}
}

func TestVaultDeletionsFailureBeforeMainCommitDoesNotMarkLiveHosts(t *testing.T) {
	s := newDeleteHostStore(t)
	tombPath := filepath.Join(s.dir, tombstonesFileName)
	if err := os.Mkdir(tombPath, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHost("0"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.dir, "vault.json")
	if err := os.Rename(path, path+".original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHosts([]string{"1", "2"}); err == nil {
		t.Fatal("expected main file write failure")
	}
	if err := os.Rename(path, path+".blocked"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".original", path); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveGroup(model.Group{Name: "检查回滚"}); err != nil {
		t.Fatal(err)
	}
	s = reopenDeleteStore(t, s)
	snap, err := s.ExportSyncSnapshot()
	if err != nil || len(snap.Hosts) != 4 || len(snap.Deleted) != 1 || snap.Deleted["host:0"] == 0 {
		t.Fatalf("failed deletion leaked into next write: %v, %v", snap.Deleted, err)
	}
}

func TestVaultDeletionsSuccessDoesNotReplayOrRewrite(t *testing.T) {
	s := newDeleteHostStore(t)
	if err := s.DeleteHosts([]string{"0", "1", "3"}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.dir, tombstonesFileName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// 主库留有上次已确认的恢复字段，重开时不应无条件改写已完整的副文件。
	data = append(data, '\n')
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	s = reopenDeleteStore(t, s)
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("already confirmed deletion file was rewritten: %v", err)
	}
	if len(s.vault.PendingDeletes) != 0 || len(s.tombstones) != 3 {
		t.Fatal("stored markers not acknowledged")
	}
}

func TestVaultDeletionsReadOnlyAndExpiry(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	v := populatedVault(2)
	v.PendingDeletes = map[string]int64{
		"host:expired": now.Add(-91 * 24 * time.Hour).UnixMilli(),
		"host:recent":  now.Add(-24 * time.Hour).UnixMilli(),
	}
	if err := writeJSON(filepath.Join(dir, "vault.json"), v); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, tombstonesFileName)
	assertNoWrite := func() {
		t.Helper()
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unexpected write to read-only store: %v", err)
		}
	}
	if _, err := OpenReadOnly(dir); err != nil {
		t.Fatal(err)
	}
	assertNoWrite()
	// 较新的格式仅出现在最后读取的文件里。
	syncPath := filepath.Join(dir, syncConfigFileName)
	if err := writeJSON(syncPath, formatMeta{MinFormat: CurrentFormat + 1}); err != nil {
		t.Fatal(err)
	}
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !s.IsFormatReadOnly() {
		t.Fatal("future format opened writable")
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	assertNoWrite()
	if err := os.Rename(syncPath, syncPath+".future"); err != nil {
		t.Fatal(err)
	}
	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var disk map[string]int64
	if err := readJSON(path, &disk); err != nil || len(disk) != 1 || disk["host:recent"] != v.PendingDeletes["host:recent"] {
		t.Fatalf("expiry or original timestamp not preserved: %v, %v", disk, err)
	}
}
