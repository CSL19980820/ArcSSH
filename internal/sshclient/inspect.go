package sshclient

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"golang.org/x/crypto/ssh"
)

// InterruptStalled closes a dedicated transport only if a cancelled channel operation cannot return.
// Transports shared with an active interactive Session are never closed here; their health is
// governed exclusively by the Session keepalive loop and explicit session teardown.
func (c *Connection) InterruptStalled(ctx context.Context) func() {
	if c == nil || c.IsShared() {
		return func() {}
	}
	finished, joined := make(chan struct{}), make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(joined)
		timer := time.NewTimer(time.Second)
		defer timer.Stop()
		select {
		case <-finished:
		case <-timer.C:
			c.Close()
		}
	})
	return func() {
		close(finished)
		if !stop() {
			<-joined
		}
	}
}
func (m *Manager) borrowHost(hostID, binding string) (*Session, context.Context, func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.sessions {
		if s.info.HostID == hostID && (binding == "" || s.conn.binding == binding) {
			ctx, release, err := s.Work()
			if err == nil {
				return s, ctx, release
			}
		}
	}
	return nil, nil, nil
}

// HostClient borrows a live SSH transport until the caller releases it.
func (m *Manager) HostClient(hostID string) (*ssh.Client, func(), bool) {
	s, _, release := m.borrowHost(hostID, "")
	if s == nil {
		return nil, nil, false
	}
	return s.conn.Client, release, true
}

func (m *Manager) WithHost(ctx context.Context, h model.HostConfig, prompt bool, fn func(context.Context, *Connection) error) error {
	return m.WithBoundHost(ctx, h, prompt, "", fn)
}
func (m *Manager) WithBoundHost(ctx context.Context, h model.HostConfig, prompt bool, binding string, fn func(context.Context, *Connection) error) error {
	existing, sessionCtx, release := m.borrowHost(h.ID, binding)
	var conn *Connection
	if existing != nil {
		defer release()
		merged, cancel := context.WithCancel(ctx)
		stop := context.AfterFunc(sessionCtx, cancel)
		defer stop()
		defer cancel()
		ctx = merged
		conn = existing.conn
	} else {
		var err error
		conn, err = m.Dialer.connectBound(ctx, h, prompt, prompt, binding)
		if err != nil {
			return err
		}
		defer conn.Close()
	}
	return fn(ctx, conn)
}
func (c *Connection) Output(ctx context.Context, command string) ([]byte, error) {
	if c.InteractiveOnlySession() {
		return nil, ErrCommandRefused
	}
	stop := c.InterruptStalled(ctx)
	defer stop()
	c.beginProbeCommand()
	s, err := c.Client.NewSession()
	if err != nil {
		failure, answered := probeOutcome(ctx, c.ctx, err)
		c.endProbeCommand(failure, answered)
		return nil, err
	}
	defer s.Close()
	closeOnCancel := context.AfterFunc(ctx, func() { s.Close() })
	defer closeOnCancel()
	out, err := s.Output(command)
	failure, answered := probeOutcome(ctx, c.ctx, err)
	c.endProbeCommand(failure, answered)
	return out, err
}

type cappedOutput struct {
	buf      bytes.Buffer
	overflow bool
}

func (w *cappedOutput) Write(p []byte) (int, error) {
	n := min(len(p), 256*1024-w.buf.Len())
	w.buf.Write(p[:n])
	if n < len(p) {
		w.overflow = true
	}
	return len(p), nil
}

// ExecResult captures bounded stdout/stderr, exit code, and duration from an SSH exec channel.
type ExecResult struct {
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	ExitCode   int    `json:"exitCode"`
	Truncated  bool   `json:"truncated"`
	DurationMs int64  `json:"durationMs"`
}

// Exec runs a command on an isolated SSH session channel with 256 KiB output caps per stream.
func (c *Connection) Exec(ctx context.Context, command string) (ExecResult, error) {
	if c.InteractiveOnlySession() {
		return ExecResult{}, ErrCommandRefused
	}
	start := time.Now()
	stop := c.InterruptStalled(ctx)
	defer stop()
	c.beginProbeCommand()
	s, err := c.Client.NewSession()
	if err != nil {
		failure, answered := probeOutcome(ctx, c.ctx, err)
		c.endProbeCommand(failure, answered)
		return ExecResult{}, err
	}
	defer s.Close()
	closeOnCancel := context.AfterFunc(ctx, func() { s.Close() })
	defer closeOnCancel()
	var stdout, stderr cappedOutput
	s.Stdout = &stdout
	s.Stderr = &stderr
	runErr := s.Run(command)
	failure, answered := probeOutcome(ctx, c.ctx, runErr)
	c.endProbeCommand(failure, answered)
	res := ExecResult{
		Stdout:     stdout.buf.String(),
		Stderr:     stderr.buf.String(),
		Truncated:  stdout.overflow || stderr.overflow,
		DurationMs: time.Since(start).Milliseconds(),
	}
	if runErr != nil {
		var exitErr *ssh.ExitError
		if errors.As(runErr, &exitErr) {
			res.ExitCode = exitErr.ExitStatus()
			return res, nil
		}
		return res, runErr
	}
	return res, nil
}

func (c *Connection) Diagnostic(ctx context.Context, command string) (string, error) {
	if c.InteractiveOnlySession() {
		return "", ErrCommandRefused
	}
	stop := c.InterruptStalled(ctx)
	defer stop()
	c.beginProbeCommand()
	s, err := c.Client.NewSession()
	if err != nil {
		failure, answered := probeOutcome(ctx, c.ctx, err)
		c.endProbeCommand(failure, answered)
		return "", err
	}
	defer s.Close()
	closeOnCancel := context.AfterFunc(ctx, func() { s.Close() })
	defer closeOnCancel()
	var output cappedOutput
	s.Stdout = &output
	s.Stderr = io.Discard
	if err := s.Run(command); err != nil {
		failure, answered := probeOutcome(ctx, c.ctx, err)
		c.endProbeCommand(failure, answered)
		return "", err
	}
	c.endProbeCommand(nil, true)
	if output.overflow {
		return "", fmt.Errorf("diagnostic exceeds 256 KiB")
	}
	return output.buf.String(), nil
}
