package store

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func newDeleteHostStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	if err := s.change(func(v *vault) error {
		*v = populatedVault(5)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestDeleteHostsValidateThenCommit(t *testing.T) {
	s := newDeleteHostStore(t)
	path := filepath.Join(s.dir, "vault.json")
	tombPath := filepath.Join(s.dir, tombstonesFileName)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHosts(nil); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHosts([]string{"3", "missing", "1"}); err == nil || err.Error() != `host "missing" not found` {
		t.Fatalf("missing target: %v", err)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) || len(s.ListHosts().Hosts) != 5 || len(s.tombstones) != 0 {
		t.Fatalf("invalid selection changed the vault: %v", err)
	}
	if _, err := os.Stat(tombPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected deletion file: %v", err)
	}

	if err := s.DeleteHosts([]string{"3", "1", "3"}); err != nil {
		t.Fatal(err)
	}
	var disk vault
	if err := readJSON(path, &disk); err != nil {
		t.Fatal(err)
	}
	if len(disk.Hosts) != 3 || len(s.ListHosts().Hosts) != 3 {
		t.Fatal("duplicate selection deleted extra hosts")
	}
	for i, id := range []string{"0", "2", "4"} {
		h, err := s.host(id)
		if err != nil || h.ID != id || disk.Hosts[i].ID != id {
			t.Fatalf("order or index for %s: %v", id, err)
		}
	}
	var deleted map[string]int64
	if err := readJSON(tombPath, &deleted); err != nil {
		t.Fatal(err)
	}
	if len(deleted) != 2 || deleted["host:1"] == 0 || deleted["host:1"] != deleted["host:3"] {
		t.Fatalf("deletion markers: %v", deleted)
	}
	if err := s.DeleteHosts([]string{"0", "2", "4"}); err != nil {
		t.Fatal(err)
	}
	if len(s.ListHosts().Hosts) != 0 || len(s.tombstones) != 5 {
		t.Fatal("deleting the rest lost earlier markers or left hosts behind")
	}
}

func TestDeleteHostsReadOnlyAndVaultWriteFailure(t *testing.T) {
	s := newDeleteHostStore(t)
	ids := []string{"0", "4"}
	ro, err := OpenReadOnly(s.dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := ro.DeleteHosts(ids); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("read-only deletion: %v", err)
	}

	path := filepath.Join(s.dir, "vault.json")
	if err := os.Rename(path, path+".original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHosts(ids); err == nil {
		t.Fatal("expected a vault write error")
	}
	if len(s.ListHosts().Hosts) != 5 || len(s.tombstones) != 0 {
		t.Fatal("failed write changed hosts or marked them deleted")
	}
	if _, err := os.Stat(filepath.Join(s.dir, tombstonesFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected deletion file: %v", err)
	}
}

func TestDeleteHostsSyncWriteFailureKeepsCommittedChanges(t *testing.T) {
	s := newDeleteHostStore(t)
	path := filepath.Join(s.dir, tombstonesFileName)
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHosts([]string{"1", "3"}); err != nil {
		t.Fatal(err)
	}
	snapshot, err := s.ExportSyncSnapshot()
	if err != nil || len(snapshot.Hosts) != 3 || snapshot.Deleted["host:1"] == 0 || snapshot.Deleted["host:3"] == 0 {
		t.Fatalf("in-memory deletion markers: %v, %v", snapshot.Deleted, err)
	}
	// 主库已经保存，沿用单项删除的语义。下次写入时带上未落盘的标记。
	if err := os.Rename(path, path+".blocked"); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHost("2"); err != nil {
		t.Fatal(err)
	}
	var deleted map[string]int64
	if err := readJSON(path, &deleted); err != nil || len(deleted) != 3 || deleted["host:2"] == 0 {
		t.Fatalf("persisted markers: %v, %v", deleted, err)
	}
}

func BenchmarkDeleteHosts(b *testing.B) {
	for _, size := range []struct{ total, selected int }{{100, 20}, {1000, 100}} {
		original := populatedVault(size.total)
		ids := make([]string, size.selected)
		for i := range ids {
			ids[i] = original.Hosts[i*size.total/size.selected].ID
		}
		for _, mode := range []string{"individual", "batch"} {
			b.Run(fmt.Sprintf("%d/%d/%s", size.total, size.selected, mode), func(b *testing.B) {
				s, err := Open(b.TempDir())
				if err != nil {
					b.Fatal(err)
				}
				defer s.Close()
				b.ReportAllocs()
				for b.Loop() {
					b.StopTimer()
					if err := s.change(func(v *vault) error {
						*v = original
						v.Hosts = slices.Clone(original.Hosts)
						return nil
					}); err != nil {
						b.Fatal(err)
					}
					clear(s.tombstones)
					if err := writeJSON(filepath.Join(s.dir, tombstonesFileName), s.tombstones); err != nil {
						b.Fatal(err)
					}
					b.StartTimer()
					if mode == "individual" {
						for _, id := range ids {
							if err := s.DeleteHost(id); err != nil {
								b.Fatal(err)
							}
						}
					} else if err := s.DeleteHosts(ids); err != nil {
						b.Fatal(err)
					}
					b.StopTimer()
					if len(s.vault.Hosts) != size.total-size.selected || len(s.tombstones) != size.selected {
						b.Fatal("wrong remaining host or deletion count")
					}
					b.StartTimer()
				}
			})
		}
	}
}
