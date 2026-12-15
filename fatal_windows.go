//go:build windows

package main

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	mbOK            = 0x00000000
	mbIconError     = 0x00000010
	mbTaskModal     = 0x00002000
	mbSetForeground = 0x00010000
)

var procMessageBoxW = modUser32.NewProc("MessageBoxW")

func showNativeErrorDialog(title, body string) {
	if os.Getenv("ARCSSH_HEADLESS") != "" {
		return
	}
	titlePtr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return
	}
	bodyPtr, err := windows.UTF16PtrFromString(body)
	if err != nil {
		return
	}
	_, _, _ = procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(bodyPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		mbOK|mbIconError|mbTaskModal|mbSetForeground,
	)
}
