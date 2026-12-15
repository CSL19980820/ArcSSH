//go:build !windows && !unix

package sshclient

import (
	"errors"
	"io"

	"golang.org/x/crypto/ssh/agent"
)

func dialSystemSSHAgent() (agent.ExtendedAgent, io.Closer, error) {
	return nil, nil, errors.New("system SSH Agent is not supported on this platform")
}
