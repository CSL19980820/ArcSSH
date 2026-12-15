//go:build windows

package app

import (
	"os"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32DLL             = windows.NewLazySystemDLL("user32.dll")
	shell32DLL            = windows.NewLazySystemDLL("shell32.dll")
	procOpenClipboard     = user32DLL.NewProc("OpenClipboard")
	procCloseClipboard    = user32DLL.NewProc("CloseClipboard")
	procGetClipboardData  = user32DLL.NewProc("GetClipboardData")
	procIsClipboardFormat = user32DLL.NewProc("IsClipboardFormatAvailable")
	procDragQueryFileW    = shell32DLL.NewProc("DragQueryFileW")
)

const cfHDrop = 15

func isLocalHidden(name, fullPath string) bool {
	if strings.HasPrefix(name, ".") {
		return true
	}
	p16, err := syscall.UTF16PtrFromString(fullPath)
	if err != nil {
		return false
	}
	attrs, err := windows.GetFileAttributes(p16)
	if err != nil {
		return false
	}
	return attrs&windows.FILE_ATTRIBUTE_HIDDEN != 0
}

func readOSClipboardFiles() ([]string, error) {
	avail, _, _ := procIsClipboardFormat.Call(cfHDrop)
	if avail == 0 {
		return []string{}, nil
	}
	opened, _, _ := procOpenClipboard.Call(0)
	if opened == 0 {
		return []string{}, nil
	}
	defer procCloseClipboard.Call()

	hDrop, _, _ := procGetClipboardData.Call(cfHDrop)
	if hDrop == 0 {
		return []string{}, nil
	}
	count, _, _ := procDragQueryFileW.Call(hDrop, 0xFFFFFFFF, 0, 0)
	if count == 0 {
		return []string{}, nil
	}
	out := make([]string, 0, count)
	for i := uintptr(0); i < count; i++ {
		length, _, _ := procDragQueryFileW.Call(hDrop, i, 0, 0)
		if length == 0 {
			continue
		}
		buf := make([]uint16, length+1)
		procDragQueryFileW.Call(hDrop, i, uintptr(unsafe.Pointer(&buf[0])), length+1)
		p := syscall.UTF16ToString(buf)
		if p != "" {
			if _, err := os.Stat(p); err == nil {
				out = append(out, p)
			}
		}
	}
	return out, nil
}
