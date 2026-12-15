//go:build windows

package main

import (
	"context"
	"errors"
	"os"
	"sync"

	winsys "golang.org/x/sys/windows"
)

// watchParent ends arcssh-mcp when its starting parent process exits.
// On Windows, child pipes are frequently inherited by grandchildren so stdin
// never hits EOF when the MCP client closes; waiting on the parent handle
// avoids polling and guarantees zero zombie process leakage.
func watchParent(cancel context.CancelFunc) (stop func()) {
	return watchOlderProcess(os.Getppid(), cancel)
}

func watchOlderProcess(pid int, cancel context.CancelFunc) (stop func()) {
	handle, ok := openWatched(pid, cancel)
	if !ok {
		return func() {}
	}
	if createdAfterUs(handle) {
		winsys.CloseHandle(handle)
		cancel()
		return func() {}
	}
	return waitForProcess(handle, cancel)
}

func watchProcess(pid int, cancel context.CancelFunc) (stop func()) {
	handle, ok := openWatched(pid, cancel)
	if !ok {
		return func() {}
	}
	return waitForProcess(handle, cancel)
}

func openWatched(pid int, cancel context.CancelFunc) (winsys.Handle, bool) {
	if pid <= 0 {
		cancel()
		return 0, false
	}
	handle, err := winsys.OpenProcess(winsys.SYNCHRONIZE|winsys.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		if errors.Is(err, winsys.ERROR_INVALID_PARAMETER) {
			cancel()
		}
		return 0, false
	}
	return handle, true
}

func waitForProcess(handle winsys.Handle, cancel context.CancelFunc) (stop func()) {
	quit, err := winsys.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		winsys.CloseHandle(handle)
		return func() {}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		event, waitErr := winsys.WaitForMultipleObjects([]winsys.Handle{quit, handle}, false, winsys.INFINITE)
		if waitErr == nil && event == winsys.WAIT_OBJECT_0+1 {
			cancel()
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = winsys.SetEvent(quit)
			<-done
			winsys.CloseHandle(quit)
			winsys.CloseHandle(handle)
		})
	}
}

// createdAfterUs guards against Windows PID reuse: the true parent process must
// have been created no later than this child process.
func createdAfterUs(handle winsys.Handle) bool {
	other, ok := processCreatedAt(handle)
	if !ok {
		return false
	}
	self, ok := processCreatedAt(winsys.CurrentProcess())
	if !ok {
		return false
	}
	return other > self
}

func processCreatedAt(handle winsys.Handle) (uint64, bool) {
	var created, exited, kernel, user winsys.Filetime
	if err := winsys.GetProcessTimes(handle, &created, &exited, &kernel, &user); err != nil {
		return 0, false
	}
	return uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime), true
}
