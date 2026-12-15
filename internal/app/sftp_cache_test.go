package app_test

import (
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestSftpListSingleflightAndBatchPrefetch(t *testing.T) {
	h := setup(t)
	hostID := trusted(t, h)
	sess := must(h.app.ConnectHost(hostID))(t)

	dirs := make([]string, 0, 8)
	for i := range 8 {
		d := fmt.Sprintf("%s/batch-dir-%d", demo.Home, i)
		check(t, h.app.SftpMkdir(sess.SessionID, d))
		check(t, h.app.SftpCreateFile(sess.SessionID, fmt.Sprintf("%s/f-%d.txt", d, i)))
		dirs = append(dirs, d)
	}

	// Concurrent SftpList on the same path should deduplicate via singleflight cleanly.
	var (
		wg  sync.WaitGroup
		mu  sync.Mutex
		res = make([][]model.SftpEntry, 10)
	)
	for i := range 10 {
		idx := i
		wg.Go(func() {
			list, err := h.app.SftpList(sess.SessionID, dirs[0], true)
			if err != nil {
				t.Errorf("concurrent SftpList %d: %v", idx, err)
				return
			}
			mu.Lock()
			res[idx] = list
			mu.Unlock()
		})
	}
	wg.Wait()
	for i, list := range res {
		if len(list) != 1 || list[0].Name != "f-0.txt" {
			t.Fatalf("unexpected concurrent list %d: %+v", i, list)
		}
	}

	// SftpListBatch returns all valid dirs and skips nonexistent dirs without failing.
	batchReq := append(append([]string(nil), dirs...), demo.Home+"/does-not-exist")
	coldStart := time.Now()
	batchMap := must(h.app.SftpListBatch(sess.SessionID, batchReq, true))(t)
	coldElapsed := time.Since(coldStart)
	if len(batchMap) != len(dirs) {
		t.Fatalf("expected %d batch dirs, got %d (%+v)", len(dirs), len(batchMap), batchMap)
	}
	for i, d := range dirs {
		items := batchMap[d]
		wantName := fmt.Sprintf("f-%d.txt", i)
		if len(items) != 1 || items[0].Name != wantName {
			t.Fatalf("dir %s entries mismatch: %+v", d, items)
		}
	}

	// Second SftpListBatch hits warm cache in microseconds.
	warmStart := time.Now()
	warmMap := must(h.app.SftpListBatch(sess.SessionID, dirs, true))(t)
	warmElapsed := time.Since(warmStart)
	if len(warmMap) != len(dirs) {
		t.Fatalf("expected %d warm batch dirs, got %d", len(dirs), len(warmMap))
	}
	t.Logf("SftpListBatch(8 dirs) cold=%v warm=%v", coldElapsed, warmElapsed)
}

func TestSftpDirCacheInvalidationOnMutations(t *testing.T) {
	h := setup(t)
	hostID := trusted(t, h)
	sess := must(h.app.ConnectHost(hostID))(t)
	sid := sess.SessionID

	mutDir := demo.Home + "/mut-cache-test"
	check(t, h.app.SftpMkdir(sid, mutDir))

	// Warm the session dir cache.
	warm1 := must(h.app.SftpListBatch(sid, []string{mutDir}, true))(t)
	if len(warm1[mutDir]) != 0 {
		t.Fatalf("expected empty mutDir, got %+v", warm1[mutDir])
	}

	// 1. SftpCreateFile -> immediately reflected in batch lookup.
	fileA := mutDir + "/alpha.txt"
	check(t, h.app.SftpCreateFile(sid, fileA))
	afterCreate := must(h.app.SftpListBatch(sid, []string{mutDir}, true))(t)
	if len(afterCreate[mutDir]) != 1 || afterCreate[mutDir][0].Name != "alpha.txt" {
		t.Fatalf("cache stale after SftpCreateFile: %+v", afterCreate[mutDir])
	}

	// 2. SftpWriteText -> size update reflected immediately.
	check(t, h.app.SftpWriteText(sid, fileA, "hello-123"))
	afterWrite := must(h.app.SftpListBatch(sid, []string{mutDir}, true))(t)
	if len(afterWrite[mutDir]) != 1 || afterWrite[mutDir][0].Size != 9 {
		t.Fatalf("cache stale after SftpWriteText: %+v", afterWrite[mutDir])
	}

	// 3. SftpChmod -> perm update reflected immediately.
	check(t, h.app.SftpChmod(sid, fileA, "0750"))
	afterChmod := must(h.app.SftpListBatch(sid, []string{mutDir}, true))(t)
	if len(afterChmod[mutDir]) != 1 || afterChmod[mutDir][0].PermOctal != "0750" {
		t.Fatalf("cache stale after SftpChmod: %+v", afterChmod[mutDir])
	}

	// 4. SftpRename -> old entry gone, new entry present.
	fileB := mutDir + "/beta.txt"
	check(t, h.app.SftpRename(sid, fileA, fileB))
	afterRename := must(h.app.SftpListBatch(sid, []string{mutDir}, true))(t)
	if len(afterRename[mutDir]) != 1 || afterRename[mutDir][0].Name != "beta.txt" {
		t.Fatalf("cache stale after SftpRename: %+v", afterRename[mutDir])
	}

	// 5. SftpMkdir -> sub directory appears.
	check(t, h.app.SftpMkdir(sid, mutDir+"/sub"))
	afterMkdir := must(h.app.SftpListBatch(sid, []string{mutDir}, true))(t)
	if !slices.ContainsFunc(afterMkdir[mutDir], func(e model.SftpEntry) bool { return e.Name == "sub" && e.IsDir }) {
		t.Fatalf("cache stale after SftpMkdir: %+v", afterMkdir[mutDir])
	}

	// 6. SftpDelete -> deleted entry disappears.
	check(t, h.app.SftpDelete(sid, fileB))
	afterDel := must(h.app.SftpListBatch(sid, []string{mutDir}, true))(t)
	if len(afterDel[mutDir]) != 1 || afterDel[mutDir][0].Name != "sub" {
		t.Fatalf("cache stale after SftpDelete: %+v", afterDel[mutDir])
	}

	// 7. SftpSetSessionFilenameEncoding -> clears cache cleanly and continues listing.
	check(t, h.app.SftpSetSessionFilenameEncoding(sid, "gb18030"))
	afterEnc := must(h.app.SftpListBatch(sid, []string{mutDir}, true))(t)
	if len(afterEnc[mutDir]) != 1 || afterEnc[mutDir][0].Name != "sub" {
		t.Fatalf("listing failed after encoding change: %+v", afterEnc[mutDir])
	}
}

func TestSftpSessionWarmupAndBatchNoGoroutineLeak(t *testing.T) {
	noLeaks(t, func(t *testing.T) {
		h := setup(t)
		hostID := trusted(t, h)
		sess := must(h.app.ConnectHost(hostID))(t)

		check(t, h.app.SftpMkdir(sess.SessionID, demo.Home+"/warm-sub"))
		_ = must(h.app.SftpListBatch(sess.SessionID, []string{demo.Home, demo.Home + "/warm-sub", demo.Home + "/apps"}, false))(t)
		_ = must(h.app.SftpList(sess.SessionID, demo.Home, true))(t)
		check(t, h.app.CloseSession(sess.SessionID))
	})
}
