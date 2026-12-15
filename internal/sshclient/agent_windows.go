//go:build windows

package sshclient

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"

	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/sys/windows"
)

const defaultWindowsAgentPipe = `\\.\pipe\openssh-ssh-agent`

type winNamedPipeRW struct {
	mu     sync.Mutex
	handle windows.Handle
	closed bool
}

func (p *winNamedPipeRW) Read(dst []byte) (int, error) {
	if len(dst) == 0 {
		return 0, nil
	}
	p.mu.Lock()
	h := p.handle
	closed := p.closed
	p.mu.Unlock()
	if closed || h == 0 || h == windows.InvalidHandle {
		return 0, io.EOF
	}
	var n uint32
	if err := windows.ReadFile(h, dst, &n, nil); err != nil {
		if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_HANDLE_EOF) {
			return int(n), io.EOF
		}
		return int(n), err
	}
	if n == 0 {
		return 0, io.EOF
	}
	return int(n), nil
}

func (p *winNamedPipeRW) Write(src []byte) (int, error) {
	if len(src) == 0 {
		return 0, nil
	}
	p.mu.Lock()
	h := p.handle
	closed := p.closed
	p.mu.Unlock()
	if closed || h == 0 || h == windows.InvalidHandle {
		return 0, io.ErrClosedPipe
	}
	total := 0
	for total < len(src) {
		var n uint32
		if err := windows.WriteFile(h, src[total:], &n, nil); err != nil {
			return total, err
		}
		if n == 0 {
			return total, io.ErrShortWrite
		}
		total += int(n)
	}
	return total, nil
}

func (p *winNamedPipeRW) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	h := p.handle
	p.handle = 0
	p.mu.Unlock()
	if h != 0 && h != windows.InvalidHandle {
		return windows.CloseHandle(h)
	}
	return nil
}

func dialSystemSSHAgent() (agent.ExtendedAgent, io.Closer, error) {
	pipePath := strings.TrimSpace(os.Getenv("SSH_AUTH_SOCK"))
	if pipePath == "" || !strings.HasPrefix(pipePath, `\\.\pipe\`) {
		pipePath = defaultWindowsAgentPipe
	}
	u16, err := windows.UTF16PtrFromString(pipePath)
	if err != nil {
		return nil, nil, err
	}
	h, err := windows.CreateFile(
		u16,
		windows.GENERIC_READ|windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		0,
		0,
	)
	if err != nil {
		return nil, nil, fmt.Errorf("connect Windows SSH Agent (%s): %w", pipePath, err)
	}
	rw := &winNamedPipeRW{handle: h}
	return agent.NewClient(rw), rw, nil
}
