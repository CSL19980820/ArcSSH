//go:build !windows

package app_test

import (
	"os"
	"syscall"
	"testing"
	"time"
)

func assertPrivateFileACL(t *testing.T, path string) {
	t.Helper()
	info, err := os.Stat(path)
	check(t, err)
	if perm := info.Mode().Perm(); perm&0o077 != 0 {
		t.Fatalf("expected private file permissions (0700/0600), got %04o on %s", perm, path)
	}
}

func assertProcessesExited(t *testing.T, pids ...int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for _, pid := range pids {
		if pid <= 0 {
			continue
		}
		proc, err := os.FindProcess(pid)
		if err != nil {
			continue
		}
		for {
			if err := proc.Signal(syscall.Signal(0)); err != nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("orphan process %d still alive after abort", pid)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}
