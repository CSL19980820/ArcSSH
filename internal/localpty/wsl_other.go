//go:build !windows

package localpty

import (
	"context"
	"os/exec"
)

// WSLExecutable returns empty string on non-Windows platforms.
func WSLExecutable() string { return "" }

// WSLStreamMonitorCommand returns ErrWSLUnsupported on non-Windows platforms.
func WSLStreamMonitorCommand(context.Context, string, string) (*exec.Cmd, error) {
	return nil, ErrWSLUnsupported
}
