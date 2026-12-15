//go:build !windows

package sync

import "os/exec"

func hideGHWindow(*exec.Cmd) {}
