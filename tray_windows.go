//go:build windows

package main

import (
	"encoding/binary"
	"fmt"
	goruntime "runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	wmDestroy       = 0x0002
	wmNull          = 0x0000
	wmLButtonUp     = 0x0202
	wmLButtonDblClk = 0x0203
	wmRButtonUp     = 0x0205
	wmContextMenu   = 0x007B
	wmApp           = 0x8000

	wmTrayCallback = wmApp + 1
	wmTrayClose    = wmApp + 2
	wmTrayTooltip  = wmApp + 3
	wmTrayHotkey   = wmApp + 4

	wmHotkey = 0x0312

	hotkeyIDMain = 1

	modAlt      = 0x0001
	modControl  = 0x0002
	modShift    = 0x0004
	modWin      = 0x0008
	modNoRepeat = 0x4000

	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCxVirtualScreen = 78
	smCyVirtualScreen = 79

	monitorDefaultToNull = 0x00000000

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004

	mfString    = 0x00000000
	mfGrayed    = 0x00000001
	mfDisabled  = 0x00000002
	mfChecked   = 0x00000008
	mfPopup     = 0x00000010
	mfSeparator = 0x00000800

	tpmRightButton = 0x0002
	tpmNonotify    = 0x0080
	tpmReturnCmd   = 0x0100

	smCxSmIcon = 49
	smCySmIcon = 50
)

const (
	cmdToggleWindow = 1001
	cmdQuickConnect = 1002
	cmdCommandPal   = 1003
	cmdNewHost      = 1004
	cmdDisconnect   = 1005
	cmdSettings     = 1006
	cmdOpenDataDir  = 1007
	cmdToggleClose  = 1008
	cmdQuit         = 1009
	cmdHostBase     = 2000
)

type trayHostItem struct {
	ID    string
	Label string
}

type traySnapshot struct {
	WindowHidden  bool
	ActiveCount   int
	CloseToTray   bool
	QuickHosts    []trayHostItem
	Tooltip       string
}

type trayCallbacks struct {
	Snapshot         func() traySnapshot
	ShowWindow       func()
	HideWindow       func()
	QuickConnect     func()
	CommandPalette   func()
	NewHost          func()
	ConnectHost      func(hostID string)
	DisconnectAll    func()
	OpenSettings     func()
	OpenDataDir      func()
	ToggleCloseTray  func()
	OnGlobalHotkey   func()
	Quit             func()
}

type winRect struct {
	left   int32
	top    int32
	right  int32
	bottom int32
}

type hotkeyReq struct {
	spec string
	done chan error
}

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type point struct {
	x int32
	y int32
}

type msg struct {
	hwnd     uintptr
	message  uint32
	wParam   uintptr
	lParam   uintptr
	time     uint32
	pt       point
	lPrivate uint32
}

type notifyIconDataW struct {
	cbSize           uint32
	hWnd             uintptr
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            uintptr
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uVersion         uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
	guidItem         [16]byte
	hBalloonIcon     uintptr
}

var (
	modUser32   = windows.NewLazySystemDLL("user32.dll")
	modShell32  = windows.NewLazySystemDLL("shell32.dll")
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procGetModuleHandleW        = modKernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW        = modUser32.NewProc("RegisterClassExW")
	procCreateWindowExW         = modUser32.NewProc("CreateWindowExW")
	procDestroyWindow           = modUser32.NewProc("DestroyWindow")
	procDefWindowProcW          = modUser32.NewProc("DefWindowProcW")
	procGetMessageW             = modUser32.NewProc("GetMessageW")
	procTranslateMessage        = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW        = modUser32.NewProc("DispatchMessageW")
	procPostMessageW            = modUser32.NewProc("PostMessageW")
	procPostQuitMessage         = modUser32.NewProc("PostQuitMessage")
	procRegisterWindowMessageW  = modUser32.NewProc("RegisterWindowMessageW")
	procCreatePopupMenu         = modUser32.NewProc("CreatePopupMenu")
	procAppendMenuW             = modUser32.NewProc("AppendMenuW")
	procDestroyMenu             = modUser32.NewProc("DestroyMenu")
	procTrackPopupMenuEx        = modUser32.NewProc("TrackPopupMenuEx")
	procSetMenuDefaultItem      = modUser32.NewProc("SetMenuDefaultItem")
	procGetCursorPos            = modUser32.NewProc("GetCursorPos")
	procSetForegroundWindow     = modUser32.NewProc("SetForegroundWindow")
	procGetSystemMetrics        = modUser32.NewProc("GetSystemMetrics")
	procCreateIconFromResourceEx = modUser32.NewProc("CreateIconFromResourceEx")
	procLoadIconW               = modUser32.NewProc("LoadIconW")
	procDestroyIcon             = modUser32.NewProc("DestroyIcon")
	procRegisterHotKey          = modUser32.NewProc("RegisterHotKey")
	procUnregisterHotKey        = modUser32.NewProc("UnregisterHotKey")
	procMonitorFromRect         = modUser32.NewProc("MonitorFromRect")
	procShellNotifyIconW        = modShell32.NewProc("Shell_NotifyIconW")
)

type systemTray struct {
	cb              trayCallbacks
	icoData         []byte
	mu              sync.Mutex
	hwnd            uintptr
	hIcon           uintptr
	ownIcon         bool
	tipText         string
	taskbarMsg      uint32
	hotkeyReg       bool
	hotkeySpec      string
	pendingHotkey   *hotkeyReq
	closed          bool
	closeOnce       sync.Once
	done            chan struct{}
	menuOpen        bool
}

var (
	activeTrayMu sync.RWMutex
	activeTray   *systemTray
)

func startSystemTray(icoData []byte, cb trayCallbacks) *systemTray {
	t := &systemTray{
		cb:      cb,
		icoData: icoData,
		tipText: "ArcSSH",
		done:    make(chan struct{}),
	}
	ready := make(chan struct{})
	go t.runLoop(ready)
	select {
	case <-ready:
	case <-time.After(1500 * time.Millisecond):
	}
	return t
}

func (t *systemTray) UpdateTooltip(tip string) {
	if t == nil {
		return
	}
	if tip == "" {
		tip = "ArcSSH"
	}
	t.mu.Lock()
	if t.closed || t.hwnd == 0 {
		t.mu.Unlock()
		return
	}
	t.tipText = tip
	hwnd := t.hwnd
	t.mu.Unlock()
	procPostMessageW.Call(hwnd, wmTrayTooltip, 0, 0)
}

func (t *systemTray) SetGlobalHotkey(spec string) error {
	if t == nil {
		return nil
	}
	spec = strings.TrimSpace(spec)
	t.mu.Lock()
	if t.closed || t.hwnd == 0 {
		t.mu.Unlock()
		return nil
	}
	req := &hotkeyReq{
		spec: spec,
		done: make(chan error, 1),
	}
	t.pendingHotkey = req
	hwnd := t.hwnd
	t.mu.Unlock()

	procPostMessageW.Call(hwnd, wmTrayHotkey, 0, 0)
	select {
	case err := <-req.done:
		return err
	case <-time.After(1500 * time.Millisecond):
		return fmt.Errorf("注册全局热键超时")
	}
}

func (t *systemTray) applyHotkeyOnThread(hwnd uintptr) {
	t.mu.Lock()
	req := t.pendingHotkey
	t.pendingHotkey = nil
	wasReg := t.hotkeyReg
	t.mu.Unlock()

	if req == nil {
		return
	}
	if wasReg {
		procUnregisterHotKey.Call(hwnd, hotkeyIDMain)
		t.mu.Lock()
		t.hotkeyReg = false
		t.hotkeySpec = ""
		t.mu.Unlock()
	}
	if req.spec == "" {
		req.done <- nil
		return
	}
	mods, vk, err := parseWinHotkey(req.spec)
	if err != nil {
		req.done <- err
		return
	}
	ret, _, callErr := procRegisterHotKey.Call(hwnd, hotkeyIDMain, uintptr(mods|modNoRepeat), uintptr(vk))
	if ret == 0 {
		if callErr != nil && callErr != syscall.Errno(0) {
			req.done <- fmt.Errorf("全局热键 %q 注册失败（可能已被其他程序占用）: %v", req.spec, callErr)
		} else {
			req.done <- fmt.Errorf("全局热键 %q 注册失败（可能已被其他程序占用）", req.spec)
		}
		return
	}
	t.mu.Lock()
	t.hotkeyReg = true
	t.hotkeySpec = req.spec
	t.mu.Unlock()
	req.done <- nil
}

func parseWinHotkey(spec string) (uint32, uint32, error) {
	parts := strings.Split(strings.TrimSpace(spec), "+")
	var mods uint32
	var keyPart string
	for _, raw := range parts {
		tok := strings.TrimSpace(raw)
		if tok == "" {
			continue
		}
		switch strings.ToLower(tok) {
		case "ctrl", "control", "cmdorctrl", "mod":
			mods |= modControl
		case "alt", "option":
			mods |= modAlt
		case "shift":
			mods |= modShift
		case "win", "meta", "super", "cmd":
			mods |= modWin
		default:
			if keyPart != "" {
				return 0, 0, fmt.Errorf("全局热键 %q 包含多个主键", spec)
			}
			keyPart = tok
		}
	}
	if mods == 0 || keyPart == "" {
		return 0, 0, fmt.Errorf("全局热键 %q 需要至少一个修饰键（Ctrl/Alt/Shift/Win）和一个主键", spec)
	}
	vk, ok := lookupWinVK(keyPart)
	if !ok {
		return 0, 0, fmt.Errorf("不支持的全局热键主键 %q", keyPart)
	}
	return mods, vk, nil
}

func lookupWinVK(key string) (uint32, bool) {
	upper := strings.ToUpper(strings.TrimSpace(key))
	if len(upper) == 1 {
		ch := upper[0]
		if (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') {
			return uint32(ch), true
		}
		switch ch {
		case '`', '~':
			return 0xC0, true
		case '-':
			return 0xBD, true
		case '=':
			return 0xBB, true
		case '[':
			return 0xDB, true
		case ']':
			return 0xDD, true
		case '\\':
			return 0xDC, true
		case ';':
			return 0xBA, true
		case '\'':
			return 0xDE, true
		case ',':
			return 0xBC, true
		case '.':
			return 0xBE, true
		case '/':
			return 0xBF, true
		}
	}
	switch upper {
	case "SPACE", "SPACEBAR":
		return 0x20, true
	case "BACKQUOTE", "GRAVE", "TILDE":
		return 0xC0, true
	case "TAB":
		return 0x09, true
	case "ENTER", "RETURN":
		return 0x0D, true
	case "ESC", "ESCAPE":
		return 0x1B, true
	case "UP", "ARROWUP":
		return 0x26, true
	case "DOWN", "ARROWDOWN":
		return 0x28, true
	case "LEFT", "ARROWLEFT":
		return 0x25, true
	case "RIGHT", "ARROWRIGHT":
		return 0x27, true
	case "HOME":
		return 0x24, true
	case "END":
		return 0x23, true
	case "PAGEUP":
		return 0x21, true
	case "PAGEDOWN":
		return 0x22, true
	case "INSERT":
		return 0x2D, true
	case "DELETE":
		return 0x2E, true
	}
	if strings.HasPrefix(upper, "F") && len(upper) >= 2 {
		var fn int
		if _, err := fmt.Sscanf(upper[1:], "%d", &fn); err == nil && fn >= 1 && fn <= 24 {
			return uint32(0x70 + fn - 1), true
		}
	}
	return 0, false
}

// isWindowRectVisible checks whether a saved window rectangle still intersects an active monitor
// (e.g. guards against restoring onto a disconnected secondary display).
func isWindowRectVisible(x, y, width, height int) bool {
	if width < 400 || height < 300 {
		return false
	}
	// Check a title-bar grab strip (top 48px, inset 40px) so the user can always drag the window.
	inset := min(40, width/4)
	r := winRect{
		left:   int32(x + inset),
		top:    int32(y + 8),
		right:  int32(x + width - inset),
		bottom: int32(y + 48),
	}
	if r.right <= r.left {
		r.right = r.left + 1
	}
	if hMon, _, _ := procMonitorFromRect.Call(uintptr(unsafe.Pointer(&r)), monitorDefaultToNull); hMon != 0 {
		return true
	}
	vx, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
	vy, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
	vw, _, _ := procGetSystemMetrics.Call(smCxVirtualScreen)
	vh, _, _ := procGetSystemMetrics.Call(smCyVirtualScreen)
	minX := int(int32(vx))
	minY := int(int32(vy))
	maxX := minX + int(int32(vw))
	maxY := minY + int(int32(vh))
	if maxX <= minX || maxY <= minY {
		return false
	}
	return x+width-120 >= minX && x+120 <= maxX && y+48 >= minY && y <= maxY-60
}

func (t *systemTray) Close() {
	if t == nil {
		return
	}
	t.closeOnce.Do(func() {
		t.mu.Lock()
		t.closed = true
		hwnd := t.hwnd
		t.mu.Unlock()
		if hwnd != 0 {
			procPostMessageW.Call(hwnd, wmTrayClose, 0, 0)
			select {
			case <-t.done:
			case <-time.After(500 * time.Millisecond):
			}
		}
	})
}

func (t *systemTray) runLoop(ready chan<- struct{}) {
	defer close(t.done)

	// Dedicated OS thread for the Win32 message-only tray window.
	goruntime.LockOSThread()
	defer goruntime.UnlockOSThread()

	activeTrayMu.Lock()
	activeTray = t
	activeTrayMu.Unlock()
	defer func() {
		activeTrayMu.Lock()
		if activeTray == t {
			activeTray = nil
		}
		activeTrayMu.Unlock()
	}()

	hInstance, _, _ := procGetModuleHandleW.Call(0)
	className, err := windows.UTF16PtrFromString("ArcSSHTrayWindowClass")
	if err != nil {
		close(ready)
		return
	}
	if regMsgName, err := windows.UTF16PtrFromString("TaskbarCreated"); err == nil {
		r, _, _ := procRegisterWindowMessageW.Call(uintptr(unsafe.Pointer(regMsgName)))
		t.taskbarMsg = uint32(r)
	}

	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   syscall.NewCallback(trayWndProc),
		hInstance:     hInstance,
		lpszClassName: className,
	}
	procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	hwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(className)),
		0,
		0, 0, 0, 0,
		0, 0, hInstance, 0,
	)
	if hwnd == 0 {
		close(ready)
		return
	}

	hIcon, own := loadTrayIcon(t.icoData, hInstance)
	t.mu.Lock()
	t.hwnd = hwnd
	t.hIcon = hIcon
	t.ownIcon = own
	t.mu.Unlock()

	t.addIcon()
	close(ready)

	var m msg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}

	t.deleteIcon()
	if t.ownIcon && t.hIcon != 0 {
		procDestroyIcon.Call(t.hIcon)
		t.hIcon = 0
	}
}

func trayWndProc(hwnd uintptr, message uint32, wParam, lParam uintptr) uintptr {
	activeTrayMu.RLock()
	t := activeTray
	activeTrayMu.RUnlock()

	if t != nil {
		if t.taskbarMsg != 0 && message == t.taskbarMsg {
			t.addIcon()
			return 0
		}
		switch message {
		case wmTrayCallback:
			event := uint32(lParam & 0xFFFF)
			switch event {
			case wmLButtonUp, wmLButtonDblClk:
				if t.cb.ShowWindow != nil {
					go t.cb.ShowWindow()
				}
			case wmRButtonUp, wmContextMenu:
				t.showContextMenu()
			}
			return 0
		case wmTrayTooltip:
			t.modifyTooltip()
			return 0
		case wmTrayHotkey:
			t.applyHotkeyOnThread(hwnd)
			return 0
		case wmHotkey:
			if int(wParam) == hotkeyIDMain && t.cb.OnGlobalHotkey != nil {
				go t.cb.OnGlobalHotkey()
			}
			return 0
		case wmTrayClose:
			if t.hotkeyReg {
				procUnregisterHotKey.Call(hwnd, hotkeyIDMain)
				t.hotkeyReg = false
			}
			t.deleteIcon()
			procDestroyWindow.Call(hwnd)
			return 0
		case wmDestroy:
			procPostQuitMessage.Call(0)
			return 0
		}
	}

	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(message), wParam, lParam)
	return ret
}

func (t *systemTray) makeNID() notifyIconDataW {
	t.mu.Lock()
	hwnd := t.hwnd
	hIcon := t.hIcon
	tip := t.tipText
	t.mu.Unlock()

	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = hwnd
	nid.uID = 1
	nid.uFlags = nifMessage | nifIcon | nifTip
	nid.uCallbackMessage = wmTrayCallback
	nid.hIcon = hIcon
	copyUTF16(nid.szTip[:], tip)
	return nid
}

func (t *systemTray) addIcon() {
	nid := t.makeNID()
	if nid.hWnd == 0 {
		return
	}
	procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))
}

func (t *systemTray) modifyTooltip() {
	nid := t.makeNID()
	if nid.hWnd == 0 {
		return
	}
	nid.uFlags = nifTip
	procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
}

func (t *systemTray) deleteIcon() {
	t.mu.Lock()
	hwnd := t.hwnd
	t.mu.Unlock()
	if hwnd == 0 {
		return
	}
	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = hwnd
	nid.uID = 1
	procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
}

func (t *systemTray) showContextMenu() {
	if t.menuOpen {
		return
	}
	t.menuOpen = true
	defer func() { t.menuOpen = false }()

	var snap traySnapshot
	if t.cb.Snapshot != nil {
		snap = t.cb.Snapshot()
	}

	hMenu, _, _ := procCreatePopupMenu.Call()
	if hMenu == 0 {
		return
	}
	defer procDestroyMenu.Call(hMenu)

	toggleLabel := "隐藏到托盘"
	if snap.WindowHidden {
		toggleLabel = "显示主窗口"
	}
	appendMenuString(hMenu, mfString, cmdToggleWindow, toggleLabel)
	procSetMenuDefaultItem.Call(hMenu, cmdToggleWindow, 0)
	appendMenuSeparator(hMenu)

	appendMenuString(hMenu, mfString, cmdQuickConnect, "快速连接...")
	appendMenuString(hMenu, mfString, cmdCommandPal, "命令面板...")
	appendMenuString(hMenu, mfString, cmdNewHost, "新建主机...")

	// Quick-connect host submenu
	hSub, _, _ := procCreatePopupMenu.Call()
	if hSub != 0 {
		if len(snap.QuickHosts) == 0 {
			appendMenuString(hSub, mfString|mfGrayed|mfDisabled, 0, "暂无已配置主机")
		} else {
			for i, h := range snap.QuickHosts {
				appendMenuString(hSub, mfString, uintptr(cmdHostBase+i), h.Label)
			}
		}
		appendMenuPopup(hMenu, hSub, "快捷连接主机")
	}

	appendMenuSeparator(hMenu)

	statusLabel := "当前无活跃会话"
	if snap.ActiveCount > 0 {
		statusLabel = fmt.Sprintf("活跃会话：%d 个", snap.ActiveCount)
	}
	appendMenuString(hMenu, mfString|mfGrayed|mfDisabled, 0, statusLabel)
	if snap.ActiveCount > 0 {
		appendMenuString(hMenu, mfString, cmdDisconnect, "断开全部会话")
	}

	appendMenuSeparator(hMenu)

	appendMenuString(hMenu, mfString, cmdSettings, "应用设置...")
	appendMenuString(hMenu, mfString, cmdOpenDataDir, "打开数据目录")
	closeFlags := uintptr(mfString)
	if snap.CloseToTray {
		closeFlags |= mfChecked
	}
	appendMenuString(hMenu, closeFlags, cmdToggleClose, "关闭窗口时最小化到托盘")

	appendMenuSeparator(hMenu)
	appendMenuString(hMenu, mfString, cmdQuit, "退出 ArcSSH")

	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWindow.Call(t.hwnd)
	cmd, _, _ := procTrackPopupMenuEx.Call(
		hMenu,
		tpmRightButton|tpmReturnCmd|tpmNonotify,
		uintptr(pt.x),
		uintptr(pt.y),
		t.hwnd,
		0,
	)
	procPostMessageW.Call(t.hwnd, wmNull, 0, 0)

	if cmd == 0 {
		return
	}
	go t.dispatchMenuCmd(int(cmd), snap)
}

func (t *systemTray) dispatchMenuCmd(cmd int, snap traySnapshot) {
	switch {
	case cmd == cmdToggleWindow:
		if snap.WindowHidden {
			if t.cb.ShowWindow != nil {
				t.cb.ShowWindow()
			}
		} else {
			if t.cb.HideWindow != nil {
				t.cb.HideWindow()
			}
		}
	case cmd == cmdQuickConnect && t.cb.QuickConnect != nil:
		t.cb.QuickConnect()
	case cmd == cmdCommandPal && t.cb.CommandPalette != nil:
		t.cb.CommandPalette()
	case cmd == cmdNewHost && t.cb.NewHost != nil:
		t.cb.NewHost()
	case cmd == cmdDisconnect && t.cb.DisconnectAll != nil:
		t.cb.DisconnectAll()
	case cmd == cmdSettings && t.cb.OpenSettings != nil:
		t.cb.OpenSettings()
	case cmd == cmdOpenDataDir && t.cb.OpenDataDir != nil:
		t.cb.OpenDataDir()
	case cmd == cmdToggleClose && t.cb.ToggleCloseTray != nil:
		t.cb.ToggleCloseTray()
	case cmd == cmdQuit && t.cb.Quit != nil:
		t.cb.Quit()
	case cmd >= cmdHostBase && cmd < cmdHostBase+len(snap.QuickHosts):
		if t.cb.ConnectHost != nil {
			t.cb.ConnectHost(snap.QuickHosts[cmd-cmdHostBase].ID)
		}
	}
}

func appendMenuString(hMenu uintptr, flags uintptr, id uintptr, text string) {
	p, err := windows.UTF16PtrFromString(text)
	if err != nil {
		return
	}
	procAppendMenuW.Call(hMenu, flags, id, uintptr(unsafe.Pointer(p)))
}

func appendMenuPopup(hMenu uintptr, hSub uintptr, text string) {
	p, err := windows.UTF16PtrFromString(text)
	if err != nil {
		return
	}
	procAppendMenuW.Call(hMenu, mfPopup|mfString, hSub, uintptr(unsafe.Pointer(p)))
}

func appendMenuSeparator(hMenu uintptr) {
	procAppendMenuW.Call(hMenu, mfSeparator, 0, 0)
}

func copyUTF16(dst []uint16, s string) {
	if len(dst) == 0 {
		return
	}
	src, err := windows.UTF16FromString(s)
	if err != nil {
		return
	}
	n := copy(dst[:len(dst)-1], src)
	dst[n] = 0
}

// loadTrayIcon selects the sharpest frame from the embedded .ico for the current DPI.
func loadTrayIcon(ico []byte, hInstance uintptr) (uintptr, bool) {
	cx, _, _ := procGetSystemMetrics.Call(smCxSmIcon)
	cy, _, _ := procGetSystemMetrics.Call(smCySmIcon)
	if cx == 0 {
		cx = 16
	}
	if cy == 0 {
		cy = 16
	}
	if frame := pickBestIcoFrame(ico, int(cx)); len(frame) > 0 {
		h, _, _ := procCreateIconFromResourceEx.Call(
			uintptr(unsafe.Pointer(&frame[0])),
			uintptr(len(frame)),
			1,
			0x00030000,
			cx,
			cy,
			0,
		)
		if h != 0 {
			return h, true
		}
	}
	// Fallback to embedded executable resource icon (#3 is Wails default).
	if h, _, _ := procLoadIconW.Call(hInstance, 3); h != 0 {
		return h, false
	}
	return 0, false
}

func pickBestIcoFrame(ico []byte, target int) []byte {
	if len(ico) < 6 {
		return nil
	}
	reserved := binary.LittleEndian.Uint16(ico[0:2])
	typ := binary.LittleEndian.Uint16(ico[2:4])
	count := int(binary.LittleEndian.Uint16(ico[4:6]))
	if reserved != 0 || typ != 1 || count <= 0 || len(ico) < 6+count*16 {
		return nil
	}
	bestIdx := -1
	bestScore := int(1<<30 - 1)
	for i := 0; i < count; i++ {
		off := 6 + i*16
		w := int(ico[off])
		if w == 0 {
			w = 256
		}
		bytesInRes := int(binary.LittleEndian.Uint32(ico[off+8 : off+12]))
		imgOffset := int(binary.LittleEndian.Uint32(ico[off+12 : off+16]))
		if bytesInRes <= 0 || imgOffset < 0 || imgOffset+bytesInRes > len(ico) {
			continue
		}
		// Prefer exact or smallest frame >= target; otherwise closest smaller frame.
		var score int
		if w >= target {
			score = w - target
		} else {
			score = 1000 + (target - w)
		}
		if score < bestScore {
			bestScore = score
			bestIdx = i
		}
	}
	if bestIdx < 0 {
		return nil
	}
	off := 6 + bestIdx*16
	bytesInRes := int(binary.LittleEndian.Uint32(ico[off+8 : off+12]))
	imgOffset := int(binary.LittleEndian.Uint32(ico[off+12 : off+16]))
	return ico[imgOffset : imgOffset+bytesInRes]
}
