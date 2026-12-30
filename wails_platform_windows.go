//go:build windows

package main

import (
	"arcssh/internal/paths"
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	goruntime "runtime"
	"sync/atomic"
	"unsafe"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	"github.com/wailsapp/wails/v2/pkg/runtime"
	syswin "golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	swHide = 0

	wmClose    = 0x0010
	wmCopyData = 0x004A

	smtoAbortIfHung                  = 0x0002
	wailsSingleInstanceCopyDataID    = 1542
	wailsSingleInstanceSendTimeoutMS = 3000

	swpNoSize   = 0x0001
	swpNoMove   = 0x0002
	swpShowWin  = 0x0040
	hwndTopmost = ^uintptr(0)     // HWND_TOPMOST (-1)
	hwndNoTop   = ^uintptr(0) - 1 // HWND_NOTOPMOST (-2)
)

type winCopyDataStruct struct {
	dwData uintptr
	cbData uint32
	lpData uintptr
}

var (
	procFindWindowW              = modUser32.NewProc("FindWindowW")
	procFindWindowExW            = modUser32.NewProc("FindWindowExW")
	procGetWindowThreadProcessId = modUser32.NewProc("GetWindowThreadProcessId")
	procSendMessageTimeoutW      = modUser32.NewProc("SendMessageTimeoutW")
	procAllowSetForegroundWindow = modUser32.NewProc("AllowSetForegroundWindow")
	procShowWindowAsync          = modUser32.NewProc("ShowWindowAsync")
	procGetForegroundWindow      = modUser32.NewProc("GetForegroundWindow")
	procIsWindowVisible          = modUser32.NewProc("IsWindowVisible")
	procIsIconic                 = modUser32.NewProc("IsIconic")
	procBringWindowToTop         = modUser32.NewProc("BringWindowToTop")
	procSetWindowPos             = modUser32.NewProc("SetWindowPos")
	procAttachThreadInput        = modUser32.NewProc("AttachThreadInput")
	procGetCurrentThreadId       = modKernel32.NewProc("GetCurrentThreadId")
	wailsWindowClassUTF16, _     = syswin.UTF16PtrFromString("wailsWindow")
)

func isProcessElevated() bool {
	return syswin.GetCurrentProcessToken().IsElevated()
}

func wailsSingleInstanceNames(instanceID string) (mutexName, className, windowName string) {
	id := "wails-app-" + instanceID
	return id + "sim", id + "-sic", id + "-siw"
}

// hasExistingSingleInstance probes read-only whether Wails already holds the named
// single-instance mutex so secondary launches do not touch the primary crash.log.
func hasExistingSingleInstance(instanceID string) bool {
	if instanceID == "" {
		return false
	}
	mutexName, _, _ := wailsSingleInstanceNames(instanceID)
	name, err := syswin.UTF16PtrFromString(mutexName)
	if err != nil {
		return false
	}
	h, err := syswin.OpenMutex(syswin.SYNCHRONIZE, false, name)
	if err == nil && h != 0 {
		_ = syswin.CloseHandle(h)
		return true
	}
	return errors.Is(err, syswin.ERROR_ACCESS_DENIED)
}

func tryForwardToExistingInstance(instanceID string, args []string, workDir string) bool {
	return forwardToSingleInstanceWindow(instanceID, args, workDir, syswin.GetCurrentProcessId())
}

func forwardToSingleInstanceWindow(instanceID string, args []string, workDir string, selfPID uint32) bool {
	if instanceID == "" {
		return false
	}
	_, className, windowName := wailsSingleInstanceNames(instanceID)
	classPtr, err := syswin.UTF16PtrFromString(className)
	if err != nil {
		return false
	}
	winPtr, err := syswin.UTF16PtrFromString(windowName)
	if err != nil {
		return false
	}
	hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(winPtr)))
	if hwnd == 0 {
		return false
	}
	var targetPID uint32
	_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&targetPID)))
	if targetPID != 0 && targetPID == selfPID {
		return false
	}
	if targetPID != 0 {
		_, _, _ = procAllowSetForegroundWindow.Call(uintptr(targetPID))
	}
	raw, err := json.Marshal(options.SecondInstanceData{
		Args:             args,
		WorkingDirectory: workDir,
	})
	if err != nil {
		return false
	}
	utf16Buf, err := syswin.UTF16FromString(string(raw))
	if err != nil || len(utf16Buf) == 0 {
		return false
	}
	cds := winCopyDataStruct{
		dwData: wailsSingleInstanceCopyDataID,
		cbData: uint32(len(utf16Buf) * 2),
		lpData: uintptr(unsafe.Pointer(&utf16Buf[0])),
	}
	var res uintptr
	r1, _, _ := procSendMessageTimeoutW.Call(
		hwnd,
		wmCopyData,
		0,
		uintptr(unsafe.Pointer(&cds)),
		smtoAbortIfHung,
		wailsSingleInstanceSendTimeoutMS,
		uintptr(unsafe.Pointer(&res)),
	)
	goruntime.KeepAlive(utf16Buf)
	goruntime.KeepAlive(&cds)
	return r1 != 0
}

func closeOwnSingleInstanceWindow(instanceID string) {
	if instanceID == "" {
		return
	}
	_, className, windowName := wailsSingleInstanceNames(instanceID)
	classPtr, err := syswin.UTF16PtrFromString(className)
	if err != nil {
		return
	}
	winPtr, err := syswin.UTF16PtrFromString(windowName)
	if err != nil {
		return
	}
	hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(winPtr)))
	if hwnd == 0 {
		return
	}
	var winPID uint32
	_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&winPID)))
	if winPID != syswin.GetCurrentProcessId() {
		return
	}
	_, _, _ = procPostMessageW.Call(hwnd, wmClose, 0, 0)
}

// isSystemLightTheme reads Windows Personalize AppsUseLightTheme so boot themeMode="system" matches OS appearance on frame 0.
func isSystemLightTheme() (bool, bool) {
	key, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`, registry.QUERY_VALUE)
	if err != nil {
		return false, false
	}
	defer key.Close()
	val, _, err := key.GetIntegerValue("AppsUseLightTheme")
	if err != nil {
		return false, false
	}
	return val != 0, true
}

func applyPlatformOptions(appOpts *options.App, appearance bootAppearance, _ []byte, data paths.Resolution) {
	theme := windows.Dark
	if appearance.isLight {
		theme = windows.Light
	}
	appOpts.Frameless = true
	appOpts.Windows = &windows.Options{
		Theme:                             theme,
		DisableFramelessWindowDecorations: false,
		ResizeDebounceMS:                  6,
	}
	// WebView2 默认按可执行文件名共用本地存储，便携副本应各自恢复界面状态。
	if data.Mode == paths.ModePortable {
		appOpts.Windows.WebviewUserDataPath = filepath.Join(data.Dir, "webview2")
	}
}

func findProcessWailsWindow() uintptr {
	pid := syswin.GetCurrentProcessId()
	var prev, fallback uintptr
	for range 16 {
		hwnd, _, _ := procFindWindowExW.Call(0, prev, uintptr(unsafe.Pointer(wailsWindowClassUTF16)), 0)
		if hwnd == 0 {
			break
		}
		prev = hwnd
		var winPID uint32
		_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&winPID)))
		if winPID != pid {
			continue
		}
		if fallback == 0 {
			fallback = hwnd
		}
		if vis, _, _ := procIsWindowVisible.Call(hwnd); vis != 0 {
			return hwnd
		}
	}
	return fallback
}

// isMainWindowForeground checks whether the real Win32 foreground window belongs to
// this process's visible, non-minimized Wails main window.
func isMainWindowForeground(_ context.Context) bool {
	fg, _, _ := procGetForegroundWindow.Call()
	if fg == 0 {
		return false
	}
	pid := syswin.GetCurrentProcessId()
	var prev uintptr
	for range 16 {
		hwnd, _, _ := procFindWindowExW.Call(0, prev, uintptr(unsafe.Pointer(wailsWindowClassUTF16)), 0)
		if hwnd == 0 {
			break
		}
		prev = hwnd
		var winPID uint32
		_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&winPID)))
		if winPID != pid || hwnd != fg {
			continue
		}
		vis, _, _ := procIsWindowVisible.Call(hwnd)
		iconic, _, _ := procIsIconic.Call(hwnd)
		return vis != 0 && iconic == 0
	}
	return false
}

// focusMainWindowNative reliably raises an occluded or background main window to the foreground.
func focusMainWindowNative(_ context.Context) {
	hwnd := findProcessWailsWindow()
	if hwnd == 0 {
		return
	}
	if fg, _, _ := procGetForegroundWindow.Call(); fg == hwnd {
		return
	}

	fg, _, _ := procGetForegroundWindow.Call()
	curTID, _, _ := procGetCurrentThreadId.Call()
	var fgTID uintptr
	if fg != 0 {
		fgTID, _, _ = procGetWindowThreadProcessId.Call(fg, 0)
	}
	attached := false
	if fgTID != 0 && fgTID != curTID {
		if r, _, _ := procAttachThreadInput.Call(curTID, fgTID, 1); r != 0 {
			attached = true
		}
	}
	_, _, _ = procBringWindowToTop.Call(hwnd)
	_, _, _ = procSetForegroundWindow.Call(hwnd)
	if attached {
		_, _, _ = procAttachThreadInput.Call(curTID, fgTID, 0)
	}

	if fgNow, _, _ := procGetForegroundWindow.Call(); fgNow != hwnd {
		_, _, _ = procSetWindowPos.Call(hwnd, hwndTopmost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpShowWin)
		_, _, _ = procSetWindowPos.Call(hwnd, hwndNoTop, 0, 0, 0, 0, swpNoMove|swpNoSize|swpShowWin)
		_, _, _ = procSetForegroundWindow.Call(hwnd)
	}
}

// hideWindowNonBlocking hides the Win32 main window via ShowWindowAsync so callers on
// background Go/tray threads never block on synchronous cross-thread SendMessage to the UI thread.
func hideWindowNonBlocking(ctx context.Context) {
	pid := syswin.GetCurrentProcessId()
	var prev uintptr
	hidden := false
	for range 16 {
		hwnd, _, _ := procFindWindowExW.Call(0, prev, uintptr(unsafe.Pointer(wailsWindowClassUTF16)), 0)
		if hwnd == 0 {
			break
		}
		prev = hwnd
		var winPID uint32
		_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&winPID)))
		if winPID == pid {
			r, _, _ := procShowWindowAsync.Call(hwnd, swHide)
			if r != 0 {
				hidden = true
			}
		}
	}
	if !hidden && ctx != nil {
		runtime.WindowHide(ctx)
	}
}

// Windows uses native FlashWindowEx in internal/platform directly without stealing focus.
func registerPlatformAttention(*atomic.Pointer[context.Context]) {}
