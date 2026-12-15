//go:build windows

package sshclient

import (
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func newProxyShellCommand(expanded string) *exec.Cmd {
	cmd := exec.Command("cmd.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
		CmdLine:       `cmd.exe /S /C "` + expanded + `"`,
	}
	return cmd
}

func startProxyCommandTree(cmd *exec.Cmd) (proxyCommandTree, error) {
	if err := cmd.Start(); err != nil {
		return proxyCommandTree{}, err
	}
	alone := proxyCommandTree{
		kill:    func() { _ = cmd.Process.Kill() },
		release: func() {},
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return alone, nil
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
		},
	}
	_, err = windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)),
		uint32(unsafe.Sizeof(limits)),
	)
	if err != nil {
		_ = windows.CloseHandle(job)
		return alone, nil
	}
	handle, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err != nil {
		_ = windows.CloseHandle(job)
		return alone, nil
	}
	err = windows.AssignProcessToJobObject(job, handle)
	_ = windows.CloseHandle(handle)
	if err != nil {
		_ = windows.CloseHandle(job)
		return alone, nil
	}
	var (
		mu     sync.Mutex
		closed bool
	)
	return proxyCommandTree{
		kill: func() {
			mu.Lock()
			defer mu.Unlock()
			if !closed {
				_ = windows.TerminateJobObject(job, 1)
			}
		},
		release: func() {
			mu.Lock()
			defer mu.Unlock()
			if !closed {
				closed = true
				_ = windows.CloseHandle(job)
			}
		},
	}, nil
}
