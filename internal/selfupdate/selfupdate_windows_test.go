//go:build windows

package selfupdate

import (
	"os/exec"
	"testing"
)

func TestDetachProcessWindowsFlags(t *testing.T) {
	cmd := exec.Command("noop")
	DetachProcess(cmd)
	if cmd.SysProcAttr == nil {
		t.Fatal("expected DetachProcess to configure SysProcAttr")
	}
	if cmd.SysProcAttr.CreationFlags != detachedProcessFlag || cmd.SysProcAttr.HideWindow {
		t.Fatalf("Windows DetachProcess flags mismatch: %+v", cmd.SysProcAttr)
	}
}
