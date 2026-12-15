package sshclient

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

type dummyAddr string

func (a dummyAddr) Network() string { return "proxycommand" }
func (a dummyAddr) String() string  { return string(a) }

type proxyCommandConn struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
	remote net.Addr

	once sync.Once
}

func (c *proxyCommandConn) Read(p []byte) (int, error)  { return c.stdout.Read(p) }
func (c *proxyCommandConn) Write(p []byte) (int, error) { return c.stdin.Write(p) }

func (c *proxyCommandConn) Close() error {
	var err error
	c.once.Do(func() {
		err = errors.Join(c.stdin.Close(), c.stdout.Close())
		if c.cmd != nil && c.cmd.Process != nil {
			_ = c.cmd.Process.Kill()
			_ = c.cmd.Wait()
		}
	})
	return err
}

func (c *proxyCommandConn) LocalAddr() net.Addr                { return dummyAddr("local") }
func (c *proxyCommandConn) RemoteAddr() net.Addr               { return c.remote }
func (c *proxyCommandConn) SetDeadline(time.Time) error        { return nil }
func (c *proxyCommandConn) SetReadDeadline(time.Time) error    { return nil }
func (c *proxyCommandConn) SetWriteDeadline(time.Time) error   { return nil }

func sanitizeProxyToken(val string) (string, error) {
	trimmed := strings.TrimSpace(val)
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("proxy placeholder contains control character")
		}
		if strings.ContainsRune(";&|`$<>\"'\r\n", r) {
			return "", fmt.Errorf("proxy placeholder contains unsafe shell character %q", r)
		}
	}
	return trimmed, nil
}

// expandProxyCommand substitutes OpenSSH %h (host), %p (port), %r (user) and %% tokens safely.
func expandProxyCommand(template, host string, port int, username string) (string, error) {
	trimmed := strings.TrimSpace(template)
	if trimmed == "" {
		return "", errors.New("ProxyCommand is empty")
	}
	safeHost, err := sanitizeProxyToken(host)
	if err != nil {
		return "", fmt.Errorf("invalid host for ProxyCommand: %w", err)
	}
	safeUser, err := sanitizeProxyToken(username)
	if err != nil {
		return "", fmt.Errorf("invalid username for ProxyCommand: %w", err)
	}
	portStr := strconv.Itoa(port)

	var b strings.Builder
	b.Grow(len(trimmed) + 32)
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] == '%' && i+1 < len(trimmed) {
			switch trimmed[i+1] {
			case 'h':
				b.WriteString(safeHost)
				i++
				continue
			case 'p':
				b.WriteString(portStr)
				i++
				continue
			case 'r':
				b.WriteString(safeUser)
				i++
				continue
			case '%':
				b.WriteByte('%')
				i++
				continue
			}
		}
		b.WriteByte(trimmed[i])
	}
	return b.String(), nil
}

// dialProxyCommand launches an external ProxyCommand subprocess and wraps its stdin/stdout as a net.Conn.
func dialProxyCommand(ctx context.Context, template, host string, port int, username string) (net.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	expanded, err := expandProxyCommand(template, host, port, username)
	if err != nil {
		return nil, err
	}

	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.Command("cmd.exe", "/C", expanded)
		hideSubprocessWindow(cmd)
	} else {
		cmd = exec.Command("/bin/sh", "-c", expanded)
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("ProxyCommand stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("ProxyCommand stdout pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("start ProxyCommand: %w", err)
	}

	conn := &proxyCommandConn{
		cmd:    cmd,
		stdin:  stdin,
		stdout: stdout,
		remote: dummyAddr(net.JoinHostPort(host, strconv.Itoa(port))),
	}

	// If ctx expires before handshake returns, caller's deadlineGuard closes conn.
	stop := context.AfterFunc(ctx, func() {
		_ = conn.Close()
	})
	// Stop the setup cancellation watcher only if the context is still alive when returning;
	// the SSH transport will manage the conn lifetime thereafter.
	if ctx.Err() != nil {
		_ = conn.Close()
		return nil, ctx.Err()
	}
	_ = stop()
	return conn, nil
}
