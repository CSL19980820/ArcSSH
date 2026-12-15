//go:build windows

package app

import (
	"arcssh/internal/localpty"
	"context"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

func runWSLListQuiet(ctx context.Context) ([]byte, error) {
	exe := localpty.WSLExecutable()
	if exe == "" {
		return nil, localpty.ErrWSLUnsupported
	}
	cmd := exec.CommandContext(ctx, exe, "--list", "--quiet")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
	}
	return cmd.Output()
}
