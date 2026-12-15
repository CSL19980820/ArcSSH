package memlimit

import (
	"math"
	"runtime/debug"
	"testing"
)

func TestComputeAndApplyDynamicMemoryLimits(t *testing.T) {
	prev := debug.SetMemoryLimit(-1)
	t.Cleanup(func() {
		debug.SetMemoryLimit(prev)
		applyMu.Lock()
		applied = -1
		applyMu.Unlock()
	})

	// Idle without override -> 0 (unlimited)
	if got := ApplyCounts(0, 0, 0); got != 0 || Current() != 0 {
		t.Fatalf("idle limit = %d (Current=%d), want 0", got, Current())
	}

	// Active workloads scale upward cleanly
	low := Compute(BudgetInput{ActiveSessions: 1})
	high := Compute(BudgetInput{ActiveSessions: 12, ActiveTransfers: 4, OpenLargeFiles: 6})
	if low < floorBytes {
		t.Fatalf("low limit %d below floor %d", low, floorBytes)
	}
	if high <= low {
		t.Fatalf("expected heavier workload (%d) > light workload (%d)", high, low)
	}

	appliedBytes := Apply(BudgetInput{ActiveSessions: 12, ActiveTransfers: 4, OpenLargeFiles: 6})
	if appliedBytes != high || Current() != high {
		t.Fatalf("Apply mismatch: applied=%d Current=%d want=%d", appliedBytes, Current(), high)
	}
	if rt := debug.SetMemoryLimit(-1); rt != high {
		t.Fatalf("runtime memory limit = %d, want %d", rt, high)
	}

	// Override via ARCSSH_MEMORY_LIMIT_MIB wins over dynamic calculation
	t.Setenv(EnvOverrideMiB, "384")
	gotOverride := Apply(BudgetInput{ActiveSessions: 20, OpenLargeFiles: 10})
	if gotOverride != 384<<20 || Current() != 384<<20 {
		t.Fatalf("env override got %d, want %d", gotOverride, 384<<20)
	}
	if rt := debug.SetMemoryLimit(-1); rt != 384<<20 {
		t.Fatalf("runtime limit under override = %d, want %d", rt, 384<<20)
	}

	// Returning to idle clears limit back to unlimited
	t.Setenv(EnvOverrideMiB, "")
	if got := Apply(BudgetInput{}); got != 0 || Current() != 0 {
		t.Fatalf("idle reset failed: got=%d Current=%d", got, Current())
	}
	if rt := debug.SetMemoryLimit(-1); rt != math.MaxInt64 {
		t.Fatalf("idle runtime limit = %d, want MaxInt64", rt)
	}
}
