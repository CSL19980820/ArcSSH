package sftp

import (
	"arcssh/internal/model"
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/pkg/sftp"
)

func TestChildRecordOrderAndRepeatedReports(t *testing.T) {
	s := New(nil)
	const parentID = "batch"
	s.register(model.TransferProgress{TransferID: parentID, ChildrenCount: 3}, func() {})
	var slots [3]int
	report := func(i int, status string, done int64) {
		s.upsertChildRecord(parentID, &slots[i], model.TransferRecord{
			TransferID: fmt.Sprintf("file-%d", i), Status: status, BytesDone: done,
		})
	}
	report(2, "running", 0)
	report(0, "done", 0) // skipped by conflict policy
	report(2, "running", 5)
	report(1, "running", 0)
	before := s.ListTransferChildren(parentID)
	report(1, "done", 11)
	report(2, "done", 12)
	after := s.ListTransferChildren(parentID)
	if len(before) != 3 || len(after) != 3 {
		t.Fatalf("child count before=%d after=%d", len(before), len(after))
	}
	if before[0].Status != "running" || before[0].BytesDone != 5 {
		t.Fatalf("previous snapshot lost progress: %+v", before[0])
	}
	for i, want := range []string{"file-2", "file-0", "file-1"} {
		got := after[i]
		if got.ParentID != parentID || got.TransferID != want || got.Status != "done" ||
			got.BytesDone != []int64{12, 0, 11}[i] || got.UpdatedAt == 0 {
			t.Fatalf("child at position %d: %+v", i, got)
		}
	}
}

func TestChildRecordConcurrentReportsAndSerialRetry(t *testing.T) {
	s := New(nil)
	c := sftpFixture(t, func(*sftp.Handlers) {})
	const parentID = "retry"
	const count = 128
	s.register(model.TransferProgress{TransferID: parentID, ChildrenCount: count}, func() {})
	slots := make([]int, count)
	var retried atomic.Bool
	err := s.runAdaptive(t.Context(), c, count, maxTransferWorkers, func(i int) error {
		child := model.TransferRecord{TransferID: fmt.Sprintf("file-%d", i), Status: "running"}
		s.upsertChildRecord(parentID, &slots[i], child)
		if i == 32 && retried.CompareAndSwap(false, true) {
			child.Status = "error"
			s.upsertChildRecord(parentID, &slots[i], child)
			return &sftp.StatusError{Code: uint32(sftp.ErrSSHFxFailure)}
		}
		child.Status, child.BytesDone = "done", int64(i)
		s.upsertChildRecord(parentID, &slots[i], child)
		return nil
	})
	require(t, err)
	children := s.ListTransferChildren(parentID)
	if !s.IsSerialMode(c) || len(children) != count {
		t.Fatalf("serial retry: mode=%t children=%d", s.IsSerialMode(c), len(children))
	}
	seen := make(map[string]bool)
	for _, child := range children {
		if seen[child.TransferID] || child.Status != "done" || child.TransferID != fmt.Sprintf("file-%d", child.BytesDone) {
			t.Fatalf("duplicate or stale child after retry: %+v", child)
		}
		seen[child.TransferID] = true
	}
}

func BenchmarkChildRecordUpdates(b *testing.B) {
	for _, count := range []int{1000, 10000} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			const parentID = "00000000-0000-0000-0000-000000000001"
			children := make([]model.TransferRecord, count)
			for i := range children {
				children[i] = model.TransferRecord{
					TransferID: fmt.Sprintf("%s#%d", parentID, i),
					FileName:   fmt.Sprintf("file-%d.txt", i),
					BytesTotal: 1024,
					Direction:  "download",
				}
			}
			b.ReportAllocs()
			for b.Loop() {
				s := New(nil)
				s.register(model.TransferProgress{TransferID: parentID, ChildrenCount: count}, func() {})
				slots := make([]int, count)
				for i, child := range children {
					child.Status = "running"
					s.upsertChildRecord(parentID, &slots[i], child)
					child.Status, child.BytesDone = "done", child.BytesTotal
					s.upsertChildRecord(parentID, &slots[i], child)
				}
				s.mu.Lock()
				got := len(s.children[parentID])
				s.mu.Unlock()
				if got != count {
					b.Fatalf("got %d children, want %d", got, count)
				}
			}
		})
	}
}
