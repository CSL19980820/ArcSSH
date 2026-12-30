//go:build windows

package sshbridge

import (
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	pipeBufferSize = 64 * 1024
	pipeModeByte   = windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT
)

type pipeAddr string

func (a pipeAddr) Network() string { return "pipe" }
func (a pipeAddr) String() string  { return string(a) }

type winPipeListener struct {
	path      string
	first     atomic.Uintptr
	closed    atomic.Bool
	closeOnce sync.Once
	closeCh   chan struct{}
}

func listenLocalIPC(dataDir, nonce string) (net.Listener, string, error) {
	endpoint := fmt.Sprintf(`\\.\pipe\arcssh-bridge-%s`, nonce)
	// The endpoint can be discovered before the accept goroutine runs.
	// Keep the first instance open so an immediate connection can queue.
	h, err := createServerPipe(endpoint, true)
	if err != nil {
		return nil, "", fmt.Errorf("create Windows named pipe %s: %w", endpoint, err)
	}
	l := &winPipeListener{path: endpoint, closeCh: make(chan struct{})}
	l.first.Store(uintptr(h))
	return l, endpoint, nil
}

func createServerPipe(path string, first bool) (windows.Handle, error) {
	p16, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return windows.InvalidHandle, err
	}
	openMode := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		openMode |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	// Restrict pipe access to the current user via default security descriptor (nil inherits user DACL)
	// and block remote network clients via PIPE_REJECT_REMOTE_CLIENTS (0x08).
	const pipeRejectRemoteClients = 0x00000008
	h, err := windows.CreateNamedPipe(
		p16,
		openMode,
		pipeModeByte|pipeRejectRemoteClients,
		windows.PIPE_UNLIMITED_INSTANCES,
		pipeBufferSize,
		pipeBufferSize,
		0,
		nil,
	)
	if err != nil {
		return windows.InvalidHandle, err
	}
	return h, nil
}

func (l *winPipeListener) Accept() (net.Conn, error) {
	if l.closed.Load() {
		return nil, net.ErrClosed
	}
	// Either the first Accept or Close takes ownership, never both.
	h := windows.Handle(l.first.Swap(0))
	if h == 0 {
		var err error
		h, err = createServerPipe(l.path, false)
		if err != nil {
			return nil, err
		}
	}
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.CloseHandle(h)
		return nil, err
	}
	defer windows.CloseHandle(ev)

	var ov windows.Overlapped
	ov.HEvent = ev
	err = windows.ConnectNamedPipe(h, &ov)
	if err != nil && !errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		if !errors.Is(err, windows.ERROR_IO_PENDING) {
			_ = windows.CloseHandle(h)
			return nil, err
		}
		waitDone := make(chan error, 1)
		go func() {
			_, wErr := windows.WaitForSingleObject(ev, windows.INFINITE)
			waitDone <- wErr
		}()
		select {
		case <-l.closeCh:
			_ = windows.CancelIoEx(h, &ov)
			<-waitDone
			_ = windows.CloseHandle(h)
			return nil, net.ErrClosed
		case wErr := <-waitDone:
			if wErr != nil {
				_ = windows.CloseHandle(h)
				return nil, wErr
			}
			var transferred uint32
			if err := windows.GetOverlappedResult(h, &ov, &transferred, false); err != nil {
				_ = windows.CloseHandle(h)
				if l.closed.Load() {
					return nil, net.ErrClosed
				}
				return nil, err
			}
		}
	}
	if l.closed.Load() {
		_ = windows.CloseHandle(h)
		return nil, net.ErrClosed
	}
	return &winPipeConn{
		handle: h,
		addr:   pipeAddr(l.path),
	}, nil
}

func (l *winPipeListener) Close() error {
	l.closeOnce.Do(func() {
		l.closed.Store(true)
		close(l.closeCh)
		if h := windows.Handle(l.first.Swap(0)); h != 0 {
			_ = windows.CloseHandle(h)
		}
	})
	return nil
}

func (l *winPipeListener) Addr() net.Addr {
	return pipeAddr(l.path)
}

func dialLocalIPC(endpoint string, timeout time.Duration) (net.Conn, error) {
	deadline := time.Now().Add(timeout)
	p16, err := windows.UTF16PtrFromString(endpoint)
	if err != nil {
		return nil, err
	}
	for {
		h, err := windows.CreateFile(
			p16,
			windows.GENERIC_READ|windows.GENERIC_WRITE,
			0,
			nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED,
			0,
		)
		if err == nil {
			return &winPipeConn{
				handle: h,
				addr:   pipeAddr(endpoint),
			}, nil
		}
		if errors.Is(err, windows.ERROR_PIPE_BUSY) && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
			continue
		}
		return nil, err
	}
}

type winPipeConn struct {
	handle    windows.Handle
	addr      pipeAddr
	readMu    sync.Mutex
	writeMu   sync.Mutex
	closed    atomic.Bool
	closeOnce sync.Once
}

func (c *winPipeConn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	c.readMu.Lock()
	defer c.readMu.Unlock()
	if c.closed.Load() {
		return 0, io.EOF
	}
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(ev)

	var ov windows.Overlapped
	ov.HEvent = ev
	var done uint32
	err = windows.ReadFile(c.handle, p, &done, &ov)
	if err != nil {
		if errors.Is(err, windows.ERROR_IO_PENDING) {
			if err := windows.GetOverlappedResult(c.handle, &ov, &done, true); err != nil {
				if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_OPERATION_ABORTED) || c.closed.Load() {
					return int(done), io.EOF
				}
				return int(done), err
			}
			return int(done), nil
		}
		if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_OPERATION_ABORTED) || c.closed.Load() {
			return int(done), io.EOF
		}
		return int(done), err
	}
	return int(done), nil
}

func (c *winPipeConn) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed.Load() {
		return 0, net.ErrClosed
	}
	ev, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(ev)

	var ov windows.Overlapped
	ov.HEvent = ev
	var done uint32
	err = windows.WriteFile(c.handle, p, &done, &ov)
	if err != nil {
		if errors.Is(err, windows.ERROR_IO_PENDING) {
			if err := windows.GetOverlappedResult(c.handle, &ov, &done, true); err != nil {
				return int(done), err
			}
			return int(done), nil
		}
		return int(done), err
	}
	return int(done), nil
}

func (c *winPipeConn) Close() error {
	c.closeOnce.Do(func() {
		c.closed.Store(true)
		_ = windows.CancelIoEx(c.handle, nil)
		_ = windows.CloseHandle(c.handle)
	})
	return nil
}

func (c *winPipeConn) LocalAddr() net.Addr                { return c.addr }
func (c *winPipeConn) RemoteAddr() net.Addr               { return c.addr }
func (c *winPipeConn) SetDeadline(t time.Time) error      { return nil }
func (c *winPipeConn) SetReadDeadline(t time.Time) error  { return nil }
func (c *winPipeConn) SetWriteDeadline(t time.Time) error { return nil }

var _ = unsafe.Pointer(nil)
