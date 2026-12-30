package sftp

import "golang.org/x/sys/windows"

// RenameLocalNoReplace omits MOVEFILE_REPLACE_EXISTING to protect concurrent
// writers even on drives without hard-link support.
func RenameLocalNoReplace(part, target string) error {
	src, err := windows.UTF16PtrFromString(part)
	if err != nil {
		return err
	}
	dst, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(src, dst, 0)
}
