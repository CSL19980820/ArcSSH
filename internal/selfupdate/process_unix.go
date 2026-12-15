//go:build !windows

package selfupdate

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// DetachProcess detaches cmd into a new session on POSIX platforms.
func DetachProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

// WaitExit waits until pid exits or ctx expires.
func WaitExit(ctx context.Context, pid int) error {
	if pid <= 0 {
		return nil
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return nil
	}
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		if sigErr := proc.Signal(syscall.Signal(0)); sigErr != nil {
			if errors.Is(sigErr, os.ErrProcessDone) || errors.Is(sigErr, syscall.ESRCH) {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}
