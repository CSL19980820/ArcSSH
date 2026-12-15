package lock

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAppLockLifecycleAndBackoff(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	var events []Status

	m, err := Open(dir, func(st Status) {
		events = append(events, st)
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer m.Close()
	m.now = func() time.Time { return now }

	if st := m.Status(); st.Enabled || st.Locked {
		t.Fatalf("expected disabled/unlocked initially, got %+v", st)
	}
	if err := m.Guard(); err != nil {
		t.Fatalf("expected Guard nil when disabled, got %v", err)
	}

	// Short password rejected
	if _, err := m.Setup("", "123", 5); !errors.Is(err, ErrPasswordTooShort) {
		t.Fatalf("expected ErrPasswordTooShort, got %v", err)
	}

	// Enable lock
	st, err := m.Setup("", "s3cr3t-pass", 5)
	if err != nil {
		t.Fatalf("Setup: %v", err)
	}
	if !st.Enabled || st.Locked || st.IdleTimeoutMin != 5 {
		t.Fatalf("unexpected setup status: %+v", st)
	}

	// Verify file exists and never stores plaintext password
	raw, err := os.ReadFile(filepath.Join(dir, lockFileName))
	if err != nil {
		t.Fatalf("read applock.json: %v", err)
	}
	if strings.Contains(string(raw), "s3cr3t-pass") {
		t.Fatalf("plaintext password leaked to disk")
	}

	// Reopening starts locked on cold launch
	m2, err := Open(dir, nil)
	if err != nil {
		t.Fatalf("Open second: %v", err)
	}
	defer m2.Close()
	m2.now = func() time.Time { return now }
	if !m2.IsLocked() {
		t.Fatalf("expected locked on cold launch")
	}
	if err := m2.Guard(); !errors.Is(err, ErrLocked) {
		t.Fatalf("expected ErrLocked from Guard, got %v", err)
	}

	// Three wrong attempts trigger exponential backoff
	for i := 1; i <= 3; i++ {
		st, err = m2.Unlock("wrong")
		if !errors.Is(err, ErrInvalidPassword) {
			t.Fatalf("attempt %d: expected ErrInvalidPassword, got %v", i, err)
		}
		if st.FailedAttempts != i {
			t.Fatalf("attempt %d: expected failedAttempts=%d, got %d", i, i, st.FailedAttempts)
		}
	}
	if st.LockedUntil <= now.UnixMilli() {
		t.Fatalf("expected backoff lockedUntil > now, got %+v", st)
	}

	// Immediate retry even with right password must be rate-limited
	if _, err := m2.Unlock("s3cr3t-pass"); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("expected ErrRateLimited during cooldown, got %v", err)
	}

	// Advance past backoff window and unlock cleanly
	now = now.Add(6 * time.Second)
	st, err = m2.Unlock("s3cr3t-pass")
	if err != nil {
		t.Fatalf("Unlock after cooldown: %v", err)
	}
	if st.Locked || st.FailedAttempts != 0 || st.LockedUntil != 0 {
		t.Fatalf("unexpected status after unlock: %+v", st)
	}

	// Idle auto-lock triggers after 5 minutes
	now = now.Add(5*time.Minute + time.Second)
	if !m2.IsLocked() {
		t.Fatalf("expected idle auto-lock after timeout")
	}

	// Unlock again, change password, then disable
	if _, err := m2.Unlock("s3cr3t-pass"); err != nil {
		t.Fatalf("re-unlock: %v", err)
	}
	if _, err := m2.Setup("wrong-old", "new-pass-99", 10); !errors.Is(err, ErrInvalidPassword) {
		t.Fatalf("expected ErrInvalidPassword on bad current password, got %v", err)
	}
	if _, err := m2.Setup("s3cr3t-pass", "new-pass-99", 10); err != nil {
		t.Fatalf("change password: %v", err)
	}
	if _, err := m2.Disable("wrong"); !errors.Is(err, ErrInvalidPassword) {
		t.Fatalf("expected ErrInvalidPassword on disable, got %v", err)
	}
	st, err = m2.Disable("new-pass-99")
	if err != nil {
		t.Fatalf("Disable: %v", err)
	}
	if st.Enabled || st.Locked {
		t.Fatalf("expected disabled after Disable, got %+v", st)
	}
	if len(events) == 0 {
		t.Fatalf("expected state change callback to be invoked")
	}
}
