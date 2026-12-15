//go:build !windows

package sshclient

import "os/exec"

func hideSubprocessWindow(_ *exec.Cmd) {}
