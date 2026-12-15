//go:build windows

package selfupdate

import (
	"context"
	"errors"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

const detachedProcessFlag = 0x00000008 // DETACHED_PROCESS

// DetachProcess configures cmd to run as an independent detached Windows helper:
// uses DETACHED_PROCESS alone (never HideWindow, so relaunched GUI shows properly;
// never CREATE_NEW_PROCESS_GROUP, so Ctrl+C remains enabled for future local shells).
func DetachProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: detachedProcessFlag}
}

// WaitExit blocks until the given Windows process PID terminates or ctx expires.
func WaitExit(ctx context.Context, pid int) error {
	if pid <= 0 {
		return nil
	}
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
			return nil
		}
		return err
	}
	defer windows.CloseHandle(h)
	for {
		ev, werr := windows.WaitForSingleObject(h, 100)
		if werr != nil {
			return werr
		}
		if ev == windows.WAIT_OBJECT_0 {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
	}
}
