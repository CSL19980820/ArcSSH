package sessionlog

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

func TestStreamingLogRedactionReadAndSearch(t *testing.T) {
	dataDir := t.TempDir()
	mgr, err := NewManager(dataDir, Policy{
		Enabled:       true,
		MaxTotalMB:    10,
		MaxFileMB:     2,
		RetentionDays: 7,
		FlushInterval: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}
	defer mgr.Shutdown()

	w, err := mgr.OpenWriter("host-1", "prod-api-01", "sess-1", []string{"SuperSecretValue123"})
	if err != nil || w == nil {
		t.Fatalf("OpenWriter failed: w=%v err=%v", w, err)
	}

	w.WriteChunk([]byte("\x1b[32mINFO\x1b[0m starting deploy password=my-secret-pw\r\n"))
	w.WriteChunk([]byte("Authorization: Bearer abcdef1234567890token\r\n"))
	w.WriteChunk([]byte("custom secret SuperSecretValue123 leaked\r\n"))
	w.WriteChunk([]byte("ERROR nginx upstream timeout on 10.0.0.12\r\n"))
	w.Close()
	w.Close() // idempotent

	list := mgr.List("", 10)
	if len(list) != 1 {
		t.Fatalf("expected 1 log entry, got %d", len(list))
	}

	readRes, err := mgr.Read(list[0].ID, 0, 64*1024, 0)
	if err != nil {
		t.Fatalf("Read failed: %v", err)
	}
	if strings.Contains(readRes.Content, "my-secret-pw") ||
		strings.Contains(readRes.Content, "abcdef1234567890token") ||
		strings.Contains(readRes.Content, "SuperSecretValue123") {
		t.Fatalf("expected secrets to be redacted, got %q", readRes.Content)
	}
	if strings.Contains(readRes.Content, "\x1b[") {
		t.Fatalf("expected ANSI CSI codes stripped, got %q", readRes.Content)
	}
	if !strings.Contains(readRes.Content, "nginx upstream timeout") {
		t.Fatalf("expected normal log line preserved, got %q", readRes.Content)
	}

	tailRes, err := mgr.Read(list[0].ID, 0, 0, 48)
	if err != nil {
		t.Fatalf("tail Read failed: %v", err)
	}
	if !strings.Contains(tailRes.Content, "10.0.0.12") {
		t.Fatalf("expected tail to contain last line, got %q", tailRes.Content)
	}

	hits, err := mgr.Search(context.Background(), "UPSTREAM TIMEOUT", "", 20)
	if err != nil {
		t.Fatalf("Search failed: %v", err)
	}
	if len(hits) != 1 || hits[0].LogID != list[0].ID || hits[0].Line < 1 {
		t.Fatalf("unexpected search hits: %+v", hits)
	}
}

func TestNonBlockingUnderFloodAndPruneRetention(t *testing.T) {
	dataDir := t.TempDir()
	mgr, err := NewManager(dataDir, Policy{
		Enabled:       true,
		MaxTotalMB:    1,
		MaxFileMB:     1,
		RetentionDays: 1,
		FlushInterval: 30 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}
	defer mgr.Shutdown()

	w, err := mgr.OpenWriter("host-2", "flood-node", "sess-2", nil)
	if err != nil || w == nil {
		t.Fatalf("OpenWriter failed: %v", err)
	}

	start := time.Now()
	payload := []byte(strings.Repeat("line-data-0123456789\n", 10))
	for i := 0; i < 400; i++ {
		w.WriteChunk(payload)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("WriteChunk should remain non-blocking, took %v", elapsed)
	}
	w.Close()

	// Backdate entry to trigger retention pruning.
	list := mgr.List("", 10)
	if len(list) != 1 {
		t.Fatalf("expected 1 log entry, got %d", len(list))
	}
	mgr.mu.Lock()
	e := mgr.entries[list[0].ID]
	e.UpdatedAt = time.Now().Add(-72 * time.Hour).UnixMilli()
	mgr.entries[e.ID] = e
	mgr.mu.Unlock()

	pruned := mgr.Prune()
	if pruned != 1 {
		t.Fatalf("expected 1 expired log pruned, got %d", pruned)
	}
	if _, err := os.Stat(e.Path); !os.IsNotExist(err) {
		t.Fatalf("expected pruned log file removed from disk, err=%v", err)
	}
}
