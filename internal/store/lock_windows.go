package store

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

func lockDir(dir string) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = windows.LockFileEx(windows.Handle(f.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &windows.Overlapped{}); err != nil {
		if errors.Is(err, windows.ERROR_LOCK_VIOLATION) || errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			err = fmt.Errorf("%w: %w", ErrLocked, err)
		}
		return nil, errors.Join(err, f.Close())
	}
	return f, nil
}

func (s *Store) Close() error {
	s.mu.Lock()
	if s.lock == nil {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.cancelFlushTimerLocked()
	var flushErr error
	if s.dirtyVault && !s.formatReadOnly {
		flushErr = s.writeObjectFileLocked(filepath.Join(s.dir, "vault.json"), s.vault, []string{"groups", "hosts"})
		if flushErr == nil {
			s.dirtyVault = false
		}
	}
	f := s.lock
	s.lock = nil
	s.mu.Unlock()

	s.flushWg.Wait()
	return errors.Join(flushErr, windows.UnlockFileEx(windows.Handle(f.Fd()), 0, 1, 0, &windows.Overlapped{}), f.Close())
}

var replaceFile = windows.NewLazySystemDLL("kernel32.dll").NewProc("ReplaceFileW")

func publish(temp, name string) error {
	dst, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return err
	}
	src, err := windows.UTF16PtrFromString(temp)
	if err != nil {
		return err
	}
	ok, _, callErr := replaceFile.Call(uintptr(unsafe.Pointer(dst)), uintptr(unsafe.Pointer(src)), 0, 0, 0, 0)
	if ok != 0 {
		return nil
	}
	if errors.Is(callErr, windows.ERROR_FILE_NOT_FOUND) {
		return os.Rename(temp, name)
	}
	return &os.PathError{Op: "replace", Path: name, Err: callErr}
}
