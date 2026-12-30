package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"

	"github.com/pkg/sftp"
)

func TestBatchHistoryConcurrentWaiters(t *testing.T) {
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		s := New(nil)
		seedTransferHistory(s, dir, 1)
		s.records["paused"] = model.TransferRecord{TransferID: "paused", SessionID: "old", Status: "paused", Direction: "download", Resumable: true}
		s.resumeState["paused"] = resumeState{Peer: "peer", Parts: map[string]partVersion{"name": {Size: 1, Mtime: 1}}}
		// Hold the first snapshot between capture and publication so the new
		// registrations and the cleanup all queue behind the same write.
		old := s.transferSnapshotLocked()
		s.history.writing = make(chan struct{})
		s.rememberPart("paused", "name", partVersion{Size: 2, Mtime: 2})
		const count = 16
		finished := make(chan struct{}, count+1)
		for i := range count {
			go func() {
				ctx := testTransferSession(t.Context(), "new", "peer")
				s.registerTransfer(ctx, model.TransferProgress{TransferID: fmt.Sprint(i), SessionID: "new", Status: "running", Direction: "upload", Resumable: true}, func() {}, nil)
				finished <- struct{}{}
			}()
		}
		go func() { s.ClearCompletedTransfers(); finished <- struct{}{} }()
		synctest.Wait()
		if len(finished) != 0 || s.history.requested != count+2 {
			t.Errorf("returned before publish or blocked other state updates: finished=%d requested=%d", len(finished), s.history.requested)
		}
		if !writeTransferHistory(s.transfersFilePath(), old) {
			t.Error("captured snapshot could not be published")
		}
		first := New(nil)
		first.SetDataDir(dir)
		if first.resumeState["paused"].Parts["name"].Size != 1 {
			t.Error("writing the captured snapshot observed a later partial version")
		}
		s.mu.Lock()
		close(s.history.writing)
		s.history.writing = nil
		s.mu.Unlock()
		synctest.Wait()
		if len(finished) != count+1 || s.history.saved != s.history.requested || s.history.writing != nil {
			t.Fatal("not all queued writers observed the commit")
		}
		restored := New(nil)
		restored.SetDataDir(dir)
		if len(restored.records) != count+1 || restored.resumeState["paused"].Parts["name"].Size != 2 {
			t.Fatalf("stale snapshot: records=%d state=%+v", len(restored.records), restored.resumeState["paused"])
		}
		for i := range count {
			owner, peer, err := restored.ResumeTarget(fmt.Sprint(i))
			if err != nil || owner != "new" || peer != "peer" {
				t.Fatalf("lost task %d: %s %s %v", i, owner, peer, err)
			}
		}
	})
}

func TestBatchHistoryFailedRenameRetriesLatestState(t *testing.T) {
	dir := t.TempDir()
	s := New(nil)
	s.SetDataDir(dir)
	file := s.transfersFilePath()
	require(t, os.Mkdir(file, 0700))
	ctx := testTransferSession(t.Context(), "s", "peer")
	register := func(id string) {
		s.registerTransfer(ctx, model.TransferProgress{TransferID: id, SessionID: "s", Direction: "upload", Resumable: true}, func() {}, nil)
	}
	register("first")
	if s.history.saved != 0 || s.history.writing != nil {
		t.Fatal("a failed rename was counted as a saved snapshot")
	}
	if names, err := filepath.Glob(filepath.Join(dir, ".transfers-*")); err != nil || len(names) != 0 {
		t.Fatalf("failed snapshot leaked a temporary file: %v %v", names, err)
	}
	require(t, os.Remove(file))
	register("next")
	restored := New(nil)
	restored.SetDataDir(dir)
	if s.history.saved != 2 || len(restored.records) != 2 || restored.resumeState["first"].Peer != "peer" {
		t.Fatal("next save did not include the earlier unsaved change")
	}
}

func TestBatchHistoryOverwriteSavedBeforeFirstProgress(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	history, src := t.TempDir(), t.TempDir()
	paths := []string{filepath.Join(src, "a"), filepath.Join(src, "b")}
	for _, file := range paths {
		require(t, os.WriteFile(file, []byte("new"), 0600))
		writeRemoteBytes(t, c, testCwd+"/"+filepath.Base(file), []byte("original"))
	}
	seen := 0
	s := New(func(event string, value any) {
		p, ok := value.(model.TransferProgress)
		if ok && event == "sftp:progress" && p.Status == "running" && p.BytesDone == 0 {
			seen++
			loaded := New(nil)
			loaded.SetDataDir(history)
			target := loaded.resumeState[p.TransferID].Overwrite
			if target == nil || target.Size != int64(len("original")) {
				t.Error("first progress event preceded the overwrite decision")
			}
		}
	})
	s.SetDataDir(history)
	s.latchSerialMode(c)
	_, err := s.UploadPathsWithPolicy(testTransferSession(t.Context(), "s", "peer"), openTestTransfer(c), c.Remove, "s", testCwd, paths, ConflictOverwrite)
	require(t, err)
	if seen != len(paths) || s.history.requested != 2*uint64(len(paths)) || s.history.saved != s.history.requested {
		t.Fatalf("seen=%d history=%+v", seen, s.history)
	}
}

func TestBatchHistoryRetryKeepsCurrentProgress(t *testing.T) {
	for _, terminal := range []bool{false, true} {
		t.Run(fmt.Sprintf("terminal=%t", terminal), func(t *testing.T) {
			s := New(nil)
			record := func(id string) model.TransferProgress {
				return s.register(model.TransferProgress{TransferID: id, SessionID: "test", Direction: "upload", Resumable: true}, func() {})
			}
			const id = "retry"
			_ = s.complete(t.Context(), record(id), errors.New("interrupted"))
			for i := range 127 {
				require(t, s.complete(t.Context(), record(fmt.Sprint(i)), nil))
			}
			retry := record(id)
			want := "running"
			if terminal {
				require(t, s.complete(t.Context(), retry, nil))
				want = "done"
			} else {
				require(t, s.complete(t.Context(), record("other"), nil))
			}
			got, err := s.GetTransfer(id)
			if err != nil || got.Status != want || got.StartedAt != retry.StartedAt {
				t.Fatalf("retry progress: status=%q want=%q err=%v", got.Status, want, err)
			}
		})
	}
}

func TestBatchHistoryBackfillsAfterRemovalAndRetry(t *testing.T) {
	d := t.TempDir()
	s := New(nil)
	seedTransferHistory(s, d, maxPersistedTransfers+4)
	check := func(pending int, first string, excluded string) {
		t.Helper()
		reloaded := New(nil)
		reloaded.SetDataDir(d)
		if _, ok := reloaded.records[first]; !ok || len(reloaded.records) != pending+maxPersistedTransfers {
			t.Fatalf("missing %s or bad history length: %d", first, len(reloaded.records))
		}
		if _, ok := reloaded.records[excluded]; ok {
			t.Fatalf("unexpected retained history row %s", excluded)
		}
	}
	check(0, "previous-000004", "previous-000003")
	ctx := testTransferSession(t.Context(), "current", "peer")
	register := func(id string) model.TransferProgress {
		return s.registerTransfer(ctx, model.TransferProgress{TransferID: id, SessionID: "current", Direction: "upload", Resumable: true}, func() {}, nil)
	}
	fresh := register("new")
	check(1, "new", "previous-000003")
	require(t, s.complete(ctx, fresh, nil))
	check(0, "previous-000005", "previous-000004")
	require(t, s.RemoveTransfer("new"))
	check(0, "previous-000004", "previous-000003")
	// Retrying a retained history item frees a slot. Retrying one outside
	// the previous window adds a pending item without consuming a slot.
	register("previous-000200")
	check(1, "previous-000003", "previous-000002")
	register("previous-000000")
	check(2, "previous-000000", "previous-000002")
	s.ClearCompletedTransfers()
	reloaded := New(nil)
	reloaded.SetDataDir(d)
	if len(reloaded.records) != 2 || len(s.records) != 2 {
		t.Fatalf("clear kept stale candidates: %d, %d", len(reloaded.records), len(s.records))
	}
	for _, id := range []string{"previous-000000", "previous-000200"} {
		if _, peer, err := reloaded.ResumeTarget(id); err != nil || peer != "peer" {
			t.Fatalf("lost %s on clear: peer=%s err=%v", id, peer, err)
		}
	}
}

func seedTransferHistory(s *Service, dir string, count int) {
	s.SetDataDir(dir)
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range count {
		id := fmt.Sprintf("previous-%06d", i)
		s.records[id] = model.TransferRecord{TransferID: id, SessionID: "previous-session", HostName: "Test host", Direction: "upload",
			LocalPath: "local/files/archive/" + id, RemotePath: "/remote/archive/" + id, FileName: id,
			Status: "done", StartedAt: int64(i + 1), UpdatedAt: int64(i + 2), BytesDone: 512, BytesTotal: 512}
	}
	s.persistTransfersLocked()
}

func BenchmarkSFTPHistorySelection10000(b *testing.B) {
	s := New(nil)
	seedTransferHistory(s, b.TempDir(), 10000)
	s.mu.Lock()
	defer s.mu.Unlock()
	b.ReportAllocs()
	for b.Loop() {
		if rows := s.transferSnapshotLocked(); len(rows) != maxPersistedTransfers {
			b.Fatalf("wrong snapshot length: %d", len(rows))
		}
	}
}

// Each file keeps its own public transfer ID and history entry. Only fixture
// setup, previous history and final byte/restore checks are outside the timer.
func BenchmarkSFTPBatchHistory(b *testing.B) {
	const count = 128
	for _, overwrite := range []bool{false, true} {
		b.Run(fmt.Sprintf("overwrite=%t", overwrite), func(b *testing.B) {
			c := benchFixture(b)
			files := make([]string, count)
			src := b.TempDir()
			data := bytes.Repeat([]byte("12345678"), 64)
			for i := range files {
				files[i] = filepath.Join(src, fmt.Sprintf("file-%03d.txt", i))
				if err := os.WriteFile(files[i], data, 0600); err != nil {
					b.Fatal(err)
				}
			}
			ctx := testTransferSession(b.Context(), "old", "peer")
			b.ReportAllocs()
			index := 0
			for b.Loop() {
				b.StopTimer()
				dst := fmt.Sprintf("%s/target-%d", testCwd, index)
				index++
				if err := c.Mkdir(dst); err != nil {
					b.Fatal(err)
				}
				if overwrite {
					for _, file := range files {
						f, err := c.Create(dst + "/" + filepath.Base(file))
						if err != nil {
							b.Fatal(err)
						}
						if err := f.Close(); err != nil {
							b.Fatal(err)
						}
					}
				}
				history := b.TempDir()
				svc := New(nil)
				seedTransferHistory(svc, history, maxPersistedTransfers)
				b.StartTimer()
				uploaded, err := svc.UploadPathsWithPolicy(ctx, openTestTransfer(c), c.Remove, "old", dst, files, ConflictOverwrite)
				b.StopTimer()
				if err != nil || len(uploaded) != count {
					b.Fatalf("uploaded=%d, err=%v", len(uploaded), err)
				}
				for _, target := range uploaded {
					f, err := c.Open(target)
					if err != nil {
						b.Fatal(err)
					}
					got, err := io.ReadAll(f)
					if err != nil || !bytes.Equal(got, data) {
						b.Fatalf("%s: %d bytes, %v", target, len(got), err)
					}
					if err := f.Close(); err != nil {
						b.Fatal(err)
					}
				}
				restored := New(nil)
				restored.SetDataDir(history)
				fresh := 0
				for _, record := range restored.ListTransfers() {
					if record.SessionID == "old" && record.Status == "done" {
						fresh++
					}
				}
				if fresh != count || len(restored.records) != maxPersistedTransfers {
					b.Fatalf("restored new records: %d, total: %d", fresh, len(restored.records))
				}
				b.StartTimer()
			}
		})
	}
}
