package sshclient

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

const maxProxyCommandStderr = 4 << 10

type dummyAddr string

func (a dummyAddr) Network() string { return "proxycommand" }
func (a dummyAddr) String() string  { return string(a) }

type proxyCommandTree struct {
	kill    func()
	release func()
}

type tailStderrWriter struct {
	mu   sync.Mutex
	data []byte
}

func (w *tailStderrWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.data = append(w.data, p...)
	if extra := len(w.data) - maxProxyCommandStderr; extra > 0 {
		w.data = append(w.data[:0], w.data[extra:]...)
	}
	return len(p), nil
}

func (w *tailStderrWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return string(w.data)
}

type proxyCommandConn struct {
	net.Conn
	cmd     *exec.Cmd
	tree    proxyCommandTree
	stderr  *tailStderrWriter
	remote  net.Addr
	exited  chan struct{}
	failure atomic.Pointer[error]
	closing atomic.Bool
	once    sync.Once
}

func (c *proxyCommandConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if errors.Is(err, io.EOF) && !c.closing.Load() {
		<-c.exited
		if fp := c.failure.Load(); fp != nil && *fp != nil {
			return n, *fp
		}
	}
	return n, err
}

func (c *proxyCommandConn) Close() error {
	var err error
	c.once.Do(func() {
		c.closing.Store(true)
		err = c.Conn.Close()
		if c.tree.kill != nil {
			c.tree.kill()
		}
		if c.tree.release != nil {
			c.tree.release()
		}
	})
	return err
}

func (c *proxyCommandConn) StderrTail() string {
	if c == nil || c.stderr == nil {
		return ""
	}
	return cleanStderrSnippet(c.stderr.String())
}

func (c *proxyCommandConn) LocalAddr() net.Addr  { return dummyAddr("local") }
func (c *proxyCommandConn) RemoteAddr() net.Addr { return c.remote }

func cleanStderrSnippet(output string) string {
	trimmed := strings.TrimSpace(output)
	if trimmed == "" {
		return ""
	}
	cleaned := strings.Map(func(r rune) rune {
		if r == '\n' {
			return ' '
		}
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, trimmed)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if len(cleaned) > maxProxyCommandStderr {
		// Preserve the trailing bytes since tailStderrWriter captures the tail error cause.
		start := len(cleaned) - maxProxyCommandStderr
		for start < len(cleaned) && !utf8.RuneStart(cleaned[start]) {
			start++
		}
		cleaned = "…" + cleaned[start:]
	}
	return cleaned
}

func proxyCommandFailure(err error, stderr string) error {
	snippet := cleanStderrSnippet(stderr)
	switch {
	case err == nil && snippet == "":
		return nil
	case err == nil:
		return nil
	case snippet == "":
		return fmt.Errorf("ProxyCommand failed: %w", err)
	default:
		return fmt.Errorf("ProxyCommand failed (%w): %s", err, snippet)
	}
}

func sanitizeProxyToken(val string) (string, error) {
	trimmed := strings.TrimSpace(val)
	if strings.HasPrefix(trimmed, "-") {
		return "", errors.New("proxy placeholder cannot start with '-'")
	}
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
	if strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", errors.New("ProxyCommand must be a single line")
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

	cmd := newProxyShellCommand(expanded)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("ProxyCommand stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("ProxyCommand stdout pipe: %w", err)
	}
	stderr := &tailStderrWriter{}
	cmd.Stderr = stderr
	cmd.WaitDelay = time.Second

	tree, err := startProxyCommandTree(cmd)
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("start ProxyCommand: %w", err)
	}

	near, far := net.Pipe()
	conn := &proxyCommandConn{
		Conn:   near,
		cmd:    cmd,
		tree:   tree,
		stderr: stderr,
		remote: dummyAddr(net.JoinHostPort(host, strconv.Itoa(port))),
		exited: make(chan struct{}),
	}

	go func() {
		_, _ = io.Copy(stdin, far)
		_ = stdin.Close()
	}()
	go func() {
		_, _ = io.Copy(far, stdout)
		waitErr := cmd.Wait()
		if fErr := proxyCommandFailure(waitErr, stderr.String()); fErr != nil {
			conn.failure.Store(&fErr)
		}
		if tree.release != nil {
			tree.release()
		}
		close(conn.exited)
		_ = far.Close()
	}()

	stop := context.AfterFunc(ctx, func() {
		_ = conn.Close()
	})
	if ctx.Err() != nil {
		_ = conn.Close()
		return nil, ctx.Err()
	}
	_ = stop()
	return conn, nil
}
