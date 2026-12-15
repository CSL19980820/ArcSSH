//go:build windows

package localpty

import (
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsTokenRegistryEnvAndRestoreCtrlC(t *testing.T) {
	if err := RestoreCtrlC(); err != nil {
		t.Fatalf("RestoreCtrlC (SetConsoleCtrlHandler(0, 0)) failed: %v", err)
	}

	env, err := UserRegistryEnviron()
	if err != nil {
		t.Fatalf("UserRegistryEnviron failed: %v", err)
	}
	var hasPath, hasSystemRoot bool
	for _, kv := range env {
		if strings.HasPrefix(strings.ToUpper(kv), "PATH=") && len(kv) > 5 {
			hasPath = true
		}
		if strings.HasPrefix(strings.ToUpper(kv), "SYSTEMROOT=") {
			hasSystemRoot = true
		}
	}
	if !hasPath || !hasSystemRoot {
		t.Fatalf("rebuilt user token environment missing expected system vars: hasPath=%v hasSystemRoot=%v", hasPath, hasSystemRoot)
	}

	// Verify WSLStreamMonitorCommand uses CREATE_NO_WINDOW + --exec when wsl.exe exists (or returns clear error).
	cmd, err := WSLStreamMonitorCommand(t.Context(), "Ubuntu", "echo ok")
	if WSLExecutable() != "" {
		if err != nil {
			t.Fatalf("WSLStreamMonitorCommand failed: %v", err)
		}
		if cmd.SysProcAttr == nil || !cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 {
			t.Fatalf("expected CREATE_NO_WINDOW and HideWindow on WSL monitor command: %+v", cmd.SysProcAttr)
		}
	}
}
