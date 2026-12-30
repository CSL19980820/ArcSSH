//go:build windows

package main

import (
	"arcssh/internal/paths"
	"encoding/json"
	"fmt"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v2/pkg/options"
	syswin "golang.org/x/sys/windows"
)

const testHWNDMessage = ^uintptr(2) // HWND_MESSAGE (-3)

var testProcUnregisterClassW = modUser32.NewProc("UnregisterClassW")

func TestHasExistingSingleInstanceWindowsMutex(t *testing.T) {
	id := fmt.Sprintf("com.arcssh.test.mutex.%d", time.Now().UnixNano())
	if hasExistingSingleInstance(id) {
		t.Fatalf("expected mutex for %q to be absent initially", id)
	}
	mutexName, _, _ := wailsSingleInstanceNames(id)
	namePtr, err := syswin.UTF16PtrFromString(mutexName)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syswin.CreateMutex(nil, false, namePtr)
	if err != nil {
		t.Fatalf("CreateMutex failed: %v", err)
	}
	if !hasExistingSingleInstance(id) {
		_ = syswin.CloseHandle(h)
		t.Fatalf("expected hasExistingSingleInstance(%q) to return true while mutex exists", id)
	}
	if err := syswin.CloseHandle(h); err != nil {
		t.Fatalf("CloseHandle failed: %v", err)
	}
	if hasExistingSingleInstance(id) {
		t.Fatalf("expected hasExistingSingleInstance(%q) to return false after mutex closed", id)
	}
}

func TestWindowsSingleInstanceForwardAndClose(t *testing.T) {
	id := fmt.Sprintf("com.arcssh.test.win.%d", time.Now().UnixNano())
	_, className, windowName := wailsSingleInstanceNames(id)
	classPtr, err := syswin.UTF16PtrFromString(className)
	if err != nil {
		t.Fatal(err)
	}
	winPtr, err := syswin.UTF16PtrFromString(windowName)
	if err != nil {
		t.Fatal(err)
	}

	received := make(chan options.SecondInstanceData, 4)
	ready := make(chan error, 1)
	exited := make(chan struct{})

	wndProc := syscall.NewCallback(func(hwnd uintptr, message uint32, wParam, lParam uintptr) uintptr {
		switch message {
		case wmCopyData:
			var cds winCopyDataStruct
			var read uintptr
			if err := syswin.ReadProcessMemory(
				syswin.CurrentProcess(),
				lParam,
				(*byte)(unsafe.Pointer(&cds)),
				unsafe.Sizeof(cds),
				&read,
			); err == nil && read == unsafe.Sizeof(cds) &&
				cds.dwData == wailsSingleInstanceCopyDataID &&
				cds.lpData != 0 && cds.cbData >= 2 && cds.cbData%2 == 0 && cds.cbData <= 64*1024 {
				u16 := make([]uint16, cds.cbData/2)
				var strRead uintptr
				if err := syswin.ReadProcessMemory(
					syswin.CurrentProcess(),
					cds.lpData,
					(*byte)(unsafe.Pointer(&u16[0])),
					uintptr(cds.cbData),
					&strRead,
				); err == nil && strRead == uintptr(cds.cbData) {
					raw := syswin.UTF16ToString(u16)
					var data options.SecondInstanceData
					if err := json.Unmarshal([]byte(raw), &data); err == nil {
						received <- data
					}
				}
			}
			return 0
		case wmClose:
			_, _, _ = procDestroyWindow.Call(hwnd)
			return 0
		case wmDestroy:
			_, _, _ = procPostQuitMessage.Call(0)
			return 0
		}
		ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(message), wParam, lParam)
		return ret
	})

	go func() {
		defer close(exited)
		goruntime.LockOSThread()
		defer goruntime.UnlockOSThread()

		hInstance, _, _ := procGetModuleHandleW.Call(0)
		wc := wndClassExW{
			cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
			lpfnWndProc:   wndProc,
			hInstance:     hInstance,
			lpszClassName: classPtr,
		}
		atom, _, regErr := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			ready <- fmt.Errorf("RegisterClassExW failed: %v", regErr)
			return
		}
		defer testProcUnregisterClassW.Call(uintptr(unsafe.Pointer(classPtr)), hInstance)

		hwnd, _, createErr := procCreateWindowExW.Call(
			0,
			uintptr(unsafe.Pointer(classPtr)),
			uintptr(unsafe.Pointer(winPtr)),
			0,
			0, 0, 0, 0,
			testHWNDMessage,
			0,
			hInstance,
			0,
		)
		if hwnd == 0 {
			ready <- fmt.Errorf("CreateWindowExW failed: %v", createErr)
			return
		}
		ready <- nil

		var m msg
		for {
			ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
			if int32(ret) <= 0 {
				break
			}
			_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
			_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
		}
	}()

	if err := <-ready; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		closeOwnSingleInstanceWindow(id)
		select {
		case <-exited:
		case <-time.After(2 * time.Second):
		}
	})

	curPID := syswin.GetCurrentProcessId()
	if forwardToSingleInstanceWindow(id, []string{"--self"}, `C:\test`, curPID) {
		t.Fatal("expected forwarding to own PID to be refused")
	}
	select {
	case got := <-received:
		t.Fatalf("unexpected self-forwarded payload: %+v", got)
	default:
	}

	wantArgs := []string{"--open-dir", `D:\工作目录\ArcSSH 测试`, "ssh://ops@example.com:2222"}
	wantWorkDir := `D:\工作目录\工作区`
	if !forwardToSingleInstanceWindow(id, wantArgs, wantWorkDir, curPID+1) {
		t.Fatal("expected forwarding with distinct PID to succeed")
	}
	select {
	case got := <-received:
		if !slices.Equal(got.Args, wantArgs) || got.WorkingDirectory != wantWorkDir {
			t.Fatalf("forwarded payload mismatch: got=%+v wantArgs=%v wantWorkDir=%q", got, wantArgs, wantWorkDir)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for WM_COPYDATA payload")
	}

	closeOwnSingleInstanceWindow(id)
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for message window to close after closeOwnSingleInstanceWindow")
	}
	hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(winPtr)))
	if hwnd != 0 {
		t.Fatalf("expected message window to be destroyed, found hwnd=%#x", hwnd)
	}
}

func TestPortableBrowserProfile(t *testing.T) {
	dir := t.TempDir()
	for _, mode := range []string{paths.ModeStandard, paths.ModePortable} {
		opts := &options.App{}
		applyPlatformOptions(opts, bootThemes["obsidian"], nil, paths.Resolution{Mode: mode, Dir: dir})
		want := ""
		if mode == paths.ModePortable {
			want = filepath.Join(dir, "webview2")
		}
		if got := opts.Windows.WebviewUserDataPath; got != want {
			t.Fatalf("%s: browser profile %q, want %q", mode, got, want)
		}
	}
}
