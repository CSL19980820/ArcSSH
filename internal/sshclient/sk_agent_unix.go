//go:build unix

package sshclient

import (
	"io"
	"net"
	"os/exec"
	"time"
)

func hideSKAgentWindow(_ *exec.Cmd)            {}
func restrictPathToCurrentUser(_ string) error { return nil }

func dialSKAgentSocket(address string, timeout time.Duration) (io.ReadWriteCloser, error) {
	return net.DialTimeout("unix", address, timeout)
}
