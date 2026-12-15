package hlc

import (
	"errors"
	"sync"
	"testing"
	"time"
)

func TestFormatParseAndComponents(t *testing.T) {
	ts := time.UnixMilli(1_700_000_000_123)
	s, err := Format(ts.UnixMilli(), 42, "0a1b2c3d")
	if err != nil {
		t.Fatalf("Format: %v", err)
	}
	if len(s) != StampLength {
		t.Fatalf("expected stamp len %d, got %d (%q)", StampLength, len(s), s)
	}
	parsed, err := Parse(string(s))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if parsed.WallMillis() != ts.UnixMilli() || parsed.Counter() != 42 || parsed.Device() != "0a1b2c3d" {
		t.Fatalf("unexpected parsed components: wall=%d counter=%d dev=%q",
			parsed.WallMillis(), parsed.Counter(), parsed.Device())
	}

	invalidCases := []string{
		"",
		"short",
		"00018BCFE56800.0000.0a1b2c3d", // uppercase hex rejected
		"00018bcfe56800-0000-0a1b2c3d", // wrong delimiter
		"00018bcfe56800.0000.0a1b2c3z", // non-hex device
		"00018bcfe56800.0000.0a1b2c3",  // wrong device length
	}
	for _, raw := range invalidCases {
		if _, err := Parse(raw); !errors.Is(err, ErrInvalidStamp) {
			t.Errorf("Parse(%q) = %v, want ErrInvalidStamp", raw, err)
		}
	}
}

func TestMonotonicAcrossClockRollbackAndCounterOverflow(t *testing.T) {
	clk := New("abcdef01")
	t0 := time.UnixMilli(2_000_000_000_000)
	s1 := clk.NextAt(t0)

	// Wall clock jumps backwards by 1000 seconds -> HLC must remain strictly monotonic.
	s2 := clk.NextAt(t0.Add(-1000 * time.Second))
	s3 := clk.NextAt(t0.Add(-2000 * time.Second))
	if Compare(s1, s2) >= 0 || Compare(s2, s3) >= 0 {
		t.Fatalf("stamps regressed on wall rollback: %s, %s, %s", s1, s2, s3)
	}
	if s2.WallMillis() != t0.UnixMilli() || s2.Counter() != 1 || s3.Counter() != 2 {
		t.Fatalf("expected counter bump on rollback: s2=%s s3=%s", s2, s3)
	}

	// Counter overflow carries into wall_ms and resets counter to 0.
	clk.mu.Lock()
	clk.wall = t0.UnixMilli()
	clk.counter = MaxCounter
	clk.mu.Unlock()

	overflow := clk.NextAt(t0)
	if overflow.WallMillis() != t0.UnixMilli()+1 || overflow.Counter() != 0 {
		t.Fatalf("expected carry on counter overflow, got %s", overflow)
	}
	if Compare(s3, overflow) >= 0 {
		t.Fatalf("overflow stamp did not sort after previous: %s vs %s", s3, overflow)
	}
}

func TestObserveAdvancesWithinSkewAndRejectsFarFuture(t *testing.T) {
	now := time.UnixMilli(1_700_000_000_000)
	local := New("11111111")
	_ = local.NextAt(now)

	// Remote stamp 1 hour ahead is accepted and advances local clock past it.
	nearFuture, err := Format(now.Add(time.Hour).UnixMilli(), 7, "22222222")
	if err != nil {
		t.Fatal(err)
	}
	if !local.Acceptable(nearFuture, now) {
		t.Fatal("expected stamp 1h ahead to be acceptable")
	}
	if err := local.ObserveAt(nearFuture, now); err != nil {
		t.Fatalf("ObserveAt near future: %v", err)
	}
	after := local.NextAt(now)
	if Compare(after, nearFuture) <= 0 {
		t.Fatalf("next local stamp %s did not outrank observed %s", after, nearFuture)
	}

	// Remote stamp > MaxFuture (7 days) must be refused and must NOT poison local clock.
	farFuture, err := Format(now.Add(MaxFuture+time.Minute).UnixMilli(), 0, "33333333")
	if err != nil {
		t.Fatal(err)
	}
	if local.Acceptable(farFuture, now) {
		t.Fatal("stamp beyond MaxFuture should not be acceptable")
	}
	if err := local.ObserveAt(farFuture, now); !errors.Is(err, ErrFutureStamp) {
		t.Fatalf("ObserveAt far future = %v, want ErrFutureStamp", err)
	}
	afterRejected := local.NextAt(now)
	if Compare(afterRejected, farFuture) >= 0 {
		t.Fatalf("rejected far-future stamp poisoned local clock: %s >= %s", afterRejected, farFuture)
	}
}

func TestConcurrentNextAndLoadRoundTrip(t *testing.T) {
	clk := New("deadbeef")
	const workers = 8
	const perWorker = 100
	ch := make(chan Stamp, workers*perWorker)
	var wg sync.WaitGroup
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			for range perWorker {
				ch <- clk.Next()
			}
		}()
	}
	wg.Wait()
	close(ch)

	seen := make(map[Stamp]bool, workers*perWorker)
	for s := range ch {
		if !s.Valid() {
			t.Fatalf("invalid stamp produced: %q", s)
		}
		if seen[s] {
			t.Fatalf("duplicate stamp produced: %s", s)
		}
		seen[s] = true
	}

	last := clk.Last()
	clk2 := New("deadbeef")
	if err := clk2.Load(last); err != nil {
		t.Fatalf("Load(%q): %v", last, err)
	}
	w1, c1 := clk.State()
	w2, c2 := clk2.State()
	if w1 != w2 || c1 != c2 {
		t.Fatalf("restored clock state mismatch: (%d,%d) vs (%d,%d)", w1, c1, w2, c2)
	}
}
