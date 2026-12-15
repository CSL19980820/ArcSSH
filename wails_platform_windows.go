//go:build windows

package main

import (
	"context"
	"sync/atomic"
	"unsafe"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	"github.com/wailsapp/wails/v2/pkg/runtime"
	syswin "golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const swHide = 0

var (
	procFindWindowExW             = modUser32.NewProc("FindWindowExW")
	procGetWindowThreadProcessId  = modUser32.NewProc("GetWindowThreadProcessId")
	procShowWindowAsync           = modUser32.NewProc("ShowWindowAsync")
	wailsWindowClassUTF16, _      = syswin.UTF16PtrFromString("wailsWindow")
)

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

func applyPlatformOptions(appOpts *options.App, appearance bootAppearance, _ []byte) {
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
