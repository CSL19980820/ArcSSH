//go:build !windows && !unix

package sshclient

import "os/exec"

func newProxyShellCommand(expanded string) *exec.Cmd {
	return exec.Command("/bin/sh", "-c", expanded)
}

func startProxyCommandTree(cmd *exec.Cmd) (proxyCommandTree, error) {
	if err := cmd.Start(); err != nil {
		return proxyCommandTree{}, err
	}
	return proxyCommandTree{
		kill:    func() { _ = cmd.Process.Kill() },
		release: func() {},
	}, nil
}
