//go:build unix

package sshclient

import (
	"os/exec"
	"sync/atomic"
	"syscall"
)

func newProxyShellCommand(expanded string) *exec.Cmd {
	cmd := exec.Command("/bin/sh", "-c", expanded)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return cmd
}

func startProxyCommandTree(cmd *exec.Cmd) (proxyCommandTree, error) {
	if err := cmd.Start(); err != nil {
		return proxyCommandTree{}, err
	}
	pgid := cmd.Process.Pid
	var released atomic.Bool
	return proxyCommandTree{
		kill: func() {
			if !released.Load() {
				_ = syscall.Kill(-pgid, syscall.SIGKILL)
			}
		},
		release: func() {
			released.Store(true)
		},
	}, nil
}
