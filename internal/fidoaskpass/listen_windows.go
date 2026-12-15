//go:build windows

package fidoaskpass

import (
	"crypto/rand"
	"encoding/hex"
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
	pipeBufferSize          = 64 * 1024
	pipeModeByte            = windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT
	pipeRejectRemoteClients = 0x00000008
)

type pipeAddr string

func (a pipeAddr) Network() string { return "pipe" }
func (a pipeAddr) String() string  { return string(a) }

func currentUserPipeSA() (*windows.SecurityAttributes, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, fmt.Errorf("read current process token user: %w", err)
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		return nil, fmt.Errorf("build pipe security descriptor: %w", err)
	}
	return &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}, nil
}

func listen(string) (ListenCloser, string, error) {
	var random [8]byte
	if _, err := rand.Read(random[:]); err != nil {
		return nil, "", err
	}
	address := `\\.\pipe\arcssh-fido-` + hex.EncodeToString(random[:])
	sa, err := currentUserPipeSA()
	if err != nil {
		return nil, "", err
	}
	h, err := createServerPipe(address, sa, true)
	if err != nil {
		return nil, "", err
	}
	return &winPipeListener{
		path:    address,
		sa:      sa,
		standby: h,
		closeCh: make(chan struct{}),
	}, address, nil
}

func createServerPipe(path string, sa *windows.SecurityAttributes, first bool) (windows.Handle, error) {
	p16, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return windows.InvalidHandle, err
	}
	openMode := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		openMode |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	h, err := windows.CreateNamedPipe(
		p16,
		openMode,
		pipeModeByte|pipeRejectRemoteClients,
		windows.PIPE_UNLIMITED_INSTANCES,
		pipeBufferSize,
		pipeBufferSize,
		0,
		sa,
	)
	if err != nil {
		return windows.InvalidHandle, err
	}
	return h, nil
}

type winPipeListener struct {
	path      string
	sa        *windows.SecurityAttributes
	closed    atomic.Bool
	closeOnce sync.Once
	closeCh   chan struct{}
	standbyMu sync.Mutex
	standby   windows.Handle
}

func (l *winPipeListener) takeOrCreatePipe() (windows.Handle, error) {
	l.standbyMu.Lock()
	if l.closed.Load() {
		if l.standby != windows.InvalidHandle && l.standby != 0 {
			_ = windows.CloseHandle(l.standby)
			l.standby = windows.InvalidHandle
		}
		l.standbyMu.Unlock()
		return windows.InvalidHandle, net.ErrClosed
	}
	if l.standby != windows.InvalidHandle && l.standby != 0 {
		h := l.standby
		l.standby = windows.InvalidHandle
		l.standbyMu.Unlock()
		return h, nil
	}
	l.standbyMu.Unlock()

	h, err := createServerPipe(l.path, l.sa, false)
	if err != nil {
		return windows.InvalidHandle, err
	}
	l.standbyMu.Lock()
	closed := l.closed.Load()
	l.standbyMu.Unlock()
	if closed {
		_ = windows.CloseHandle(h)
		return windows.InvalidHandle, net.ErrClosed
	}
	return h, nil
}

func (l *winPipeListener) replenishStandby() bool {
	l.standbyMu.Lock()
	if l.closed.Load() {
		l.standbyMu.Unlock()
		return false
	}
	hasStandby := l.standby != windows.InvalidHandle && l.standby != 0
	l.standbyMu.Unlock()
	if hasStandby {
		return true
	}

	next, err := createServerPipe(l.path, l.sa, false)
	if err != nil {
		return !l.closed.Load()
	}
	l.standbyMu.Lock()
	if l.closed.Load() {
		l.standbyMu.Unlock()
		_ = windows.CloseHandle(next)
		return false
	}
	if l.standby != windows.InvalidHandle && l.standby != 0 {
		l.standbyMu.Unlock()
		_ = windows.CloseHandle(next)
		return true
	}
	l.standby = next
	l.standbyMu.Unlock()
	return true
}

func (l *winPipeListener) Accept() (net.Conn, error) {
	h, err := l.takeOrCreatePipe()
	if err != nil {
		return nil, err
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
	// Pre-create the next standby instance before returning h so closing h
	// never drops the named pipe instance count to zero.
	if !l.replenishStandby() {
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
		l.standbyMu.Lock()
		h := l.standby
		l.standby = windows.InvalidHandle
		l.standbyMu.Unlock()
		if h != windows.InvalidHandle && h != 0 {
			_ = windows.CloseHandle(h)
		}
	})
	return nil
}

func (l *winPipeListener) Addr() net.Addr {
	return pipeAddr(l.path)
}

func dial(address string) (Conn, error) {
	deadline := time.Now().Add(5 * time.Second)
	p16, err := windows.UTF16PtrFromString(address)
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
				addr:   pipeAddr(address),
			}, nil
		}
		if errors.Is(err, windows.ERROR_PIPE_BUSY) && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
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
	dlMu      sync.Mutex
	readDL    time.Time
	writeDL   time.Time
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
			waitMs := c.waitMillis(true)
			res, wErr := windows.WaitForSingleObject(ev, waitMs)
			if res == uint32(windows.WAIT_TIMEOUT) {
				_ = windows.CancelIoEx(c.handle, &ov)
				return 0, contextDeadlineErr{}
			}
			if wErr != nil {
				return 0, wErr
			}
			if err := windows.GetOverlappedResult(c.handle, &ov, &done, false); err != nil {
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
			waitMs := c.waitMillis(false)
			res, wErr := windows.WaitForSingleObject(ev, waitMs)
			if res == uint32(windows.WAIT_TIMEOUT) {
				_ = windows.CancelIoEx(c.handle, &ov)
				return int(done), contextDeadlineErr{}
			}
			if wErr != nil {
				return int(done), wErr
			}
			if err := windows.GetOverlappedResult(c.handle, &ov, &done, false); err != nil {
				return int(done), err
			}
			return int(done), nil
		}
		return int(done), err
	}
	return int(done), nil
}

func (c *winPipeConn) waitMillis(read bool) uint32 {
	c.dlMu.Lock()
	dl := c.writeDL
	if read {
		dl = c.readDL
	}
	c.dlMu.Unlock()
	if dl.IsZero() {
		return windows.INFINITE
	}
	rem := time.Until(dl)
	if rem <= 0 {
		return 0
	}
	ms := rem.Milliseconds()
	if ms > 0x7fffffff {
		return 0x7fffffff
	}
	return uint32(ms)
}

type contextDeadlineErr struct{}

func (contextDeadlineErr) Error() string   { return "i/o timeout" }
func (contextDeadlineErr) Timeout() bool   { return true }
func (contextDeadlineErr) Temporary() bool { return true }

func (c *winPipeConn) Close() error {
	c.closeOnce.Do(func() {
		c.closed.Store(true)
		_ = windows.CancelIoEx(c.handle, nil)
		_ = windows.CloseHandle(c.handle)
	})
	return nil
}

func (c *winPipeConn) LocalAddr() net.Addr  { return c.addr }
func (c *winPipeConn) RemoteAddr() net.Addr { return c.addr }
func (c *winPipeConn) SetDeadline(t time.Time) error {
	c.dlMu.Lock()
	c.readDL = t
	c.writeDL = t
	c.dlMu.Unlock()
	return nil
}
func (c *winPipeConn) SetReadDeadline(t time.Time) error {
	c.dlMu.Lock()
	c.readDL = t
	c.dlMu.Unlock()
	return nil
}
func (c *winPipeConn) SetWriteDeadline(t time.Time) error {
	c.dlMu.Lock()
	c.writeDL = t
	c.dlMu.Unlock()
	return nil
}
