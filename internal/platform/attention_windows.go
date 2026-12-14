//go:build windows

package platform

import (
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	attentionMu      sync.RWMutex
	attentionHandler func()

	user32                = windows.NewLazySystemDLL("user32.dll")
	procEnumWindows       = user32.NewProc("EnumWindows")
	procGetWindowThreadID = user32.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible   = user32.NewProc("IsWindowVisible")
	procGetForeground     = user32.NewProc("GetForegroundWindow")
	procFlashWindowEx     = user32.NewProc("FlashWindowEx")
)

type flashWInfo struct {
	cbSize    uint32
	hwnd      uintptr
	dwFlags   uint32
	uCount    uint32
	dwTimeout uint32
}

const (
	flashwAll       = 0x00000003
	flashwTimerNoFg = 0x0000000C
)

// RegisterAttentionHandler registers an optional host-level attention callback.
func RegisterAttentionHandler(fn func()) {
	attentionMu.Lock()
	attentionHandler = fn
	attentionMu.Unlock()
}

// RequestAttention flashes the desktop window taskbar button when ArcSSH is not
// in the foreground (e.g., pending MCP approval).
func RequestAttention() {
	attentionMu.RLock()
	fn := attentionHandler
	attentionMu.RUnlock()
	if fn != nil {
		fn()
		return
	}
	hwnd := findMainProcessWindow()
	if hwnd == 0 {
		return
	}
	fg, _, _ := procGetForeground.Call()
	if fg == hwnd {
		return
	}
	info := flashWInfo{
		cbSize:  uint32(unsafe.Sizeof(flashWInfo{})),
		hwnd:    hwnd,
		dwFlags: flashwAll | flashwTimerNoFg,
		uCount:  3,
	}
	_, _, _ = procFlashWindowEx.Call(uintptr(unsafe.Pointer(&info)))
}

var (
	enumWindowMu     sync.Mutex
	enumTargetPID    uint32
	enumFoundHWND    uintptr
	enumWindowOnceCB = sync.OnceValue(func() uintptr {
		return syscall.NewCallback(func(hwnd, _ uintptr) uintptr {
			var winPID uint32
			_, _, _ = procGetWindowThreadID.Call(hwnd, uintptr(unsafe.Pointer(&winPID)))
			if winPID != enumTargetPID {
				return 1
			}
			visible, _, _ := procIsWindowVisible.Call(hwnd)
			if visible == 0 {
				return 1
			}
			enumFoundHWND = hwnd
			return 0
		})
	})
)

func findMainProcessWindow() uintptr {
	cb := enumWindowOnceCB()
	enumWindowMu.Lock()
	defer enumWindowMu.Unlock()
	enumTargetPID = windows.GetCurrentProcessId()
	enumFoundHWND = 0
	_, _, _ = procEnumWindows.Call(cb, 0)
	return enumFoundHWND
}
