package sftp

import (
	"arcssh/internal/model"
	"fmt"
	"testing"
)

func TestTransferSessionHistoryRetainsPending(t *testing.T) {
	dir := t.TempDir()
	s := New(nil)
	s.SetDataDir(dir)
	for i := range maxPersistedTransfers + 3 {
		id := fmt.Sprint(i)
		status := []string{"done", "error", "cancelled"}[i%3]
		s.records[id] = model.TransferRecord{TransferID: id, UpdatedAt: int64(i + 1), Status: status, Resumable: true}
	}
	for _, id := range []string{"paused", "running"} {
		s.records[id] = model.TransferRecord{TransferID: id, SessionID: "old", Status: id, Direction: "upload", Resumable: true}
		s.resumeState[id] = resumeState{Peer: "peer"}
	}
	restart := func() {
		t.Helper()
		s.mu.Lock()
		s.persistTransfersLocked()
		s.mu.Unlock()
		s = New(nil)
		s.SetDataDir(dir)
	}
	for range 2 {
		restart()
		for _, id := range []string{"paused", "running"} {
			if _, peer, err := s.ResumeTarget(id); err != nil || peer != "peer" || s.records[id].Status != "paused" {
				t.Fatalf("%s transfer displaced by completed history: %v", id, err)
			}
		}
		if len(s.records) != maxPersistedTransfers+2 {
			t.Fatalf("expected two unfinished transfers and a full history, got %d records", len(s.records))
		}
		for i := range maxPersistedTransfers + 3 {
			if _, ok := s.records[fmt.Sprint(i)]; ok != (i >= 3) {
				t.Fatalf("incorrect history retention for record %d", i)
			}
		}
	}
	// 恢复后的同一编号完成或再次失败，重新计入普通历史，不累积额外名额。
	for i, id := range []string{"paused", "running"} {
		rec := s.records[id]
		rec.Status = []string{"done", "error"}[i]
		rec.Paused = false
		rec.UpdatedAt = int64(maxPersistedTransfers + 4 + i)
		s.records[id] = rec
	}
	restart()
	if len(s.records) != maxPersistedTransfers || s.records["paused"].Status != "done" || s.records["running"].Status != "error" {
		t.Fatalf("finished retries no longer fit the history limit: %d records", len(s.records))
	}
}
