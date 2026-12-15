//go:build !windows && !linux && !darwin

package localpty

import "errors"

func DiscoverShells() []ShellProfile {
	return nil
}

func startPTYProcess(exe string, args []string, cwd string, cols, rows int, extraEnv []string) (ptyProcess, error) {
	return nil, errors.New("local PTY is not supported on this platform")
}
