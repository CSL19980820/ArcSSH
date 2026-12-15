//go:build !windows

package sshbridge

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"time"
)

func listenLocalIPC(dataDir, nonce string) (net.Listener, string, error) {
	sockDir := filepath.Join(dataDir, "run")
	if err := os.MkdirAll(sockDir, 0700); err != nil {
		return nil, "", err
	}
	sockPath := filepath.Join(sockDir, fmt.Sprintf("bridge-%s.sock", nonce[:min(12, len(nonce))]))
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, "", err
	}
	_ = os.Chmod(sockPath, 0600)
	return &unixCleanupListener{Listener: ln, path: sockPath}, sockPath, nil
}

type unixCleanupListener struct {
	net.Listener
	path string
}

func (u *unixCleanupListener) Close() error {
	err := u.Listener.Close()
	_ = os.Remove(u.path)
	return err
}

func dialLocalIPC(endpoint string, timeout time.Duration) (net.Conn, error) {
	return net.DialTimeout("unix", endpoint, timeout)
}
