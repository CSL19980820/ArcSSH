package app_test

import (
	"errors"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func assertPrivateFileACL(t *testing.T, path string) {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	check(t, err)
	acl, _, err := sd.DACL()
	check(t, err)
	if acl == nil || acl.AceCount != 1 || !strings.Contains(sd.String(), "D:P") {
		t.Fatal("unprotected descriptor", sd.String())
	}
}

func assertProcessesExited(t *testing.T, pids ...int) {
	t.Helper()
	var hs []windows.Handle
	for _, pid := range pids {
		handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
		if err != nil {
			if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
				continue
			}
			check(t, err)
		}
		hs = append(hs, handle)
		defer windows.CloseHandle(handle)
	}
	for _, handle := range hs {
		v, err := windows.WaitForSingleObject(handle, 3000)
		check(t, err)
		if v != windows.WAIT_OBJECT_0 {
			t.Fatal("orphan after abort")
		}
	}
}
