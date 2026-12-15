//go:build windows

package localpty

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/windows"
)

// WSLExecutable locates wsl.exe without blocking on any distro startup.
func WSLExecutable() string {
	if p, err := exec.LookPath("wsl.exe"); err == nil {
		return p
	}
	if root := os.Getenv("SystemRoot"); root != "" {
		p := filepath.Join(root, "System32", "wsl.exe")
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	return ""
}

// WSLStreamMonitorCommand constructs a hidden-window (`CREATE_NO_WINDOW`) exec.Cmd that runs
// a streaming POSIX monitor script inside distro via `wsl.exe -d <distro> --exec /bin/sh -c <script>`.
func WSLStreamMonitorCommand(ctx context.Context, distro, script string) (*exec.Cmd, error) {
	exe := WSLExecutable()
	if exe == "" {
		return nil, errors.New("localpty: wsl.exe not found")
	}
	args, err := WSLMonitorExecArgs(distro, script)
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
	}
	return cmd, nil
}
