//go:build !windows && !unix

package sshclient

import (
	"errors"
	"io"
	"os/exec"
	"time"
)

func hideSKAgentWindow(_ *exec.Cmd)            {}
func restrictPathToCurrentUser(_ string) error { return nil }

func dialSKAgentSocket(_ string, _ time.Duration) (io.ReadWriteCloser, error) {
	return nil, errors.New("security-key agent socket is not supported on this platform")
}
