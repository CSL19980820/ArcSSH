//go:build !windows

package app_test

import (
	"fmt"
	"os"
	"strings"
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

func isLinuxZombieOrDead(pid int) bool {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	text := string(raw)
	idx := strings.LastIndexByte(text, ')')
	if idx < 0 {
		return false
	}
	rest := strings.TrimSpace(text[idx+1:])
	return len(rest) > 0 && (rest[0] == 'Z' || rest[0] == 'X')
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
			if isLinuxZombieOrDead(pid) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("orphan process %d still alive after abort", pid)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}
