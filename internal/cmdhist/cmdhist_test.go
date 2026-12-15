package cmdhist

import (
	"bytes"
	"fmt"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"
)

type fakeScreen struct {
	rows     []string
	cx, cy   int
	alt      bool
	scrolled bool
	wrapped  map[int]bool
}

func (s *fakeScreen) Cursor() (int, int) { return s.cx, s.cy }
func (s *fakeScreen) Alt() bool          { return s.alt }
func (s *fakeScreen) Scrolled() bool     { return s.scrolled }
func (s *fakeScreen) Wrapped(y int) bool { return s.wrapped != nil && s.wrapped[y] }
func (s *fakeScreen) Span(y, from, to int, trim bool) string {
	if y < 0 || y >= len(s.rows) {
		return ""
	}
	row := s.rows[y]
	if from < 0 {
		from = 0
	}
	if from > len(row) {
		return ""
	}
	if to < 0 || to > len(row) {
		to = len(row)
	}
	seg := row[from:to]
	if trim {
		seg = strings.TrimRight(seg, " ")
	}
	return seg
}

func simulateTypedLine(r *Recorder, prompt, echoText, typedText string, now time.Duration) (string, bool) {
	sc := &fakeScreen{
		rows: []string{prompt},
		cx:   len(prompt),
		cy:   0,
	}
	if len(typedText) == 0 {
		return "", false
	}
	// First byte arms prompt column.
	r.Typed([]byte{typedText[0]}, sc, now)
	sc.rows[0] = prompt + echoText
	sc.cx = len(prompt) + len(echoText)
	if len(typedText) > 1 {
		r.Typed([]byte(typedText[1:]), sc, now+time.Millisecond)
	}
	return r.Typed([]byte{'\r'}, sc, now+2*time.Millisecond)
}

func TestScreenEchoDropsNonEchoedPasswordAndFiltersPrompts(t *testing.T) {
	r := &Recorder{}
	t0 := time.Second

	// 1. Echoed shell command records cleanly.
	cmd, ok := simulateTypedLine(r, "ops@prod:~$ ", "systemctl status nginx", "systemctl status nginx", t0)
	if !ok || cmd != "systemctl status nginx" {
		t.Fatalf("expected normal echoed command recorded, got ok=%v cmd=%q", ok, cmd)
	}

	// 2. Non-echoed password entry (screen only stays at prompt, echoText="") MUST be dropped!
	cmd, ok = simulateTypedLine(r, "[sudo] password for ops: ", "", "hunter2_secret", t0+time.Second)
	if ok || cmd != "" {
		t.Fatalf("non-echoed password leaked into cmdhist: %q", cmd)
	}
	// Even if terminal somehow echoed on a password prompt, PasswordPrompt blocks it.
	if cmd, ok := simulateTypedLine(r, "Enter passphrase: ", "mysecret", "mysecret", t0+2*time.Second); ok {
		t.Fatalf("echoed input under password prompt must still drop: %q", cmd)
	}

	// 3. Program prompts (mysql>, >>>, (gdb), pagers) MUST be filtered out.
	for _, p := range []string{"mysql> ", ">>> ", "(gdb) ", "-- More --", "In [3]: "} {
		if !ProgramPrompt(p) {
			t.Fatalf("ProgramPrompt(%q) = false, want true", p)
		}
		if cmd, ok := simulateTypedLine(r, p, "SELECT 1;", "SELECT 1;", t0+3*time.Second); ok {
			t.Fatalf("program prompt %q recorded command %q", p, cmd)
		}
	}

	// 4. Secret text in command line & leading space (HISTCONTROL=ignorespace) MUST be dropped.
	for _, secretLine := range []string{
		"curl -H \"Authorization: Bearer abc123\"",
		"export DB_PASSWORD=xyz",
		" leading-space-private-cmd",
		"mysql https://root:pass123@10.0.0.1",
	} {
		if cmd, ok := simulateTypedLine(r, "$ ", secretLine, secretLine, t0+4*time.Second); ok {
			t.Fatalf("secret or ignorespace command leaked: %q", cmd)
		}
	}
}

func TestAsync100msBatchQueueCompactAndSecureWipe(t *testing.T) {
	dir := t.TempDir()
	store, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	q := NewQueue(store)

	host := "prod-db-01"
	now := time.Now()
	// Enqueue rapid burst; PendingCount stays >0 immediately before 100ms timer ticks.
	for i := range 20 {
		if err := q.Record(host, fmt.Sprintf("docker ps --filter name=svc-%d", i%5), now.Add(time.Duration(i)*time.Millisecond)); err != nil {
			t.Fatal(err)
		}
	}

	// Wait slightly over 100ms for background async batch flush to complete without calling Flush().
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && q.PendingCount() > 0 {
		time.Sleep(15 * time.Millisecond)
	}
	if q.PendingCount() != 0 {
		t.Fatalf("expected async 100ms batch flush to drain pending queue, still %d left", q.PendingCount())
	}

	shard := store.RawShardPath(host)
	info, err := os.Stat(shard)
	if err != nil {
		t.Fatalf("shard file missing after async flush: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("shard file permissions = %o, want 0600", info.Mode().Perm())
	}

	// Trigger enough overwrites to verify compaction reduces raw lines to unique entry count.
	for i := range 80 {
		if err := q.Record(host, fmt.Sprintf("docker ps --filter name=svc-%d", i%5), now.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
	}
	if err := q.Flush(); err != nil {
		t.Fatal(err)
	}
	if raw := store.RawLineCount(host); raw > 5 {
		t.Fatalf("expected compaction to keep ~5 deduplicated lines on disk, got %d", raw)
	}

	// Suggest returns prefix matches ordered by count/recency.
	suggestions, err := q.Suggest(host, "docker ps", 10)
	if err != nil || len(suggestions) != 5 {
		t.Fatalf("Suggest got %d entries (err=%v), want 5", len(suggestions), err)
	}

	// Forget one command rewrites shard compactly; ClearAll wipes cleanly with zero-overwrite.
	if err := q.Forget(host, "docker ps --filter name=svc-0"); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(shard)
	if err != nil || bytes.Contains(body, []byte("svc-0")) {
		t.Fatalf("forgotten command still present on disk: err=%v", err)
	}

	if err := q.Close(); err != nil {
		t.Fatal(err)
	}
	if err := store.ClearAll(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(shard); !os.IsNotExist(err) {
		t.Fatalf("expected ClearAll to securely remove %s, err=%v", shard, err)
	}
}
