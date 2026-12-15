// Package memlimit dynamically computes and applies Go's runtime soft heap limit
// (debug.SetMemoryLimit) based on active sessions, SFTP large transfers, large-file
// handles, and optional ARCSSH_MEMORY_LIMIT_MIB override.
package memlimit

import (
	"math"
	"os"
	"runtime/debug"
	"strconv"
	"sync"
)

// EnvOverrideMiB overrides the computed soft heap limit when set to a positive integer MiB.
const EnvOverrideMiB = "ARCSSH_MEMORY_LIMIT_MIB"

// Size represents a remote desktop surface dimension in pixels.
type Size struct {
	Width  int
	Height int
}

// BudgetInput describes live memory-heavy workloads currently held open.
type BudgetInput struct {
	Desktops        []Size
	ActiveSessions  int
	ActiveTransfers int
	OpenLargeFiles  int
}

const (
	appBaseBytes       int64 = 96 << 20
	perSessionBytes    int64 = 24 << 20
	perTransferBytes   int64 = 32 << 20
	perLargeFileBytes  int64 = 48 << 20
	desktopCacheBytes  int64 = 100 << 20
	desktopBytesPerPx  int64 = 32
	headroomNum              = 5 // 1.25x headroom
	headroomDen              = 4
	floorBytes         int64 = 256 << 20
	ceilingBytes       int64 = 4 << 30
)

var (
	applyMu sync.Mutex
	applied int64 = -1
)

// Compute calculates the recommended soft memory limit in bytes for input.
// When ARCSSH_MEMORY_LIMIT_MIB is set to a positive MiB integer, it returns that value.
// Returns 0 when no active workloads are open and no override is set.
func Compute(in BudgetInput) int64 {
	if override := OverrideLimit(); override > 0 {
		return override
	}
	var pixels int64
	for _, s := range in.Desktops {
		if s.Width > 0 && s.Height > 0 {
			pixels += int64(s.Width) * int64(s.Height)
		}
	}
	sessions := max(0, in.ActiveSessions)
	transfers := max(0, in.ActiveTransfers)
	largeFiles := max(0, in.OpenLargeFiles)

	if pixels == 0 && sessions == 0 && transfers == 0 && largeFiles == 0 {
		return 0
	}

	estimate := appBaseBytes +
		int64(sessions)*perSessionBytes +
		int64(transfers)*perTransferBytes +
		int64(largeFiles)*perLargeFileBytes
	if pixels > 0 {
		estimate += desktopCacheBytes + pixels*desktopBytesPerPx
	}
	limit := (estimate * headroomNum) / headroomDen
	if limit < floorBytes {
		limit = floorBytes
	}
	if limit > ceilingBytes {
		limit = ceilingBytes
	}
	return limit
}

// OverrideLimit reads ARCSSH_MEMORY_LIMIT_MIB dynamically, returning bytes or 0 if unset/invalid.
func OverrideLimit() int64 {
	raw := os.Getenv(EnvOverrideMiB)
	if raw == "" {
		return 0
	}
	mib, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || mib <= 0 {
		return 0
	}
	if mib > math.MaxInt64>>20 {
		return ceilingBytes
	}
	return mib << 20
}

// Apply sets runtime debug.SetMemoryLimit according to input (or math.MaxInt64 when 0)
// and returns the applied limit in bytes (0 means unlimited).
func Apply(in BudgetInput) int64 {
	target := Compute(in)
	runtimeTarget := target
	if runtimeTarget <= 0 {
		runtimeTarget = math.MaxInt64
	}
	applyMu.Lock()
	defer applyMu.Unlock()
	if applied != runtimeTarget {
		debug.SetMemoryLimit(runtimeTarget)
		applied = runtimeTarget
	}
	return target
}

// ApplyCounts is a convenience helper for session/transfer/large-file tracking.
func ApplyCounts(activeSessions, activeTransfers, openLargeFiles int) int64 {
	return Apply(BudgetInput{
		ActiveSessions:  activeSessions,
		ActiveTransfers: activeTransfers,
		OpenLargeFiles:  openLargeFiles,
	})
}

// Current returns the currently applied soft heap limit in bytes, or 0 if unlimited.
func Current() int64 {
	applyMu.Lock()
	defer applyMu.Unlock()
	if applied <= 0 || applied == math.MaxInt64 {
		return 0
	}
	return applied
}
