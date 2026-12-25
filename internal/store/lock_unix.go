//go:build !windows

package store

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

func lockDir(dir string) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		if errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EAGAIN) {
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
	return errors.Join(flushErr, unix.Flock(int(f.Fd()), unix.LOCK_UN), f.Close())
}

func publish(temp, name string) error {
	if err := os.Chmod(temp, 0600); err != nil {
		return err
	}
	if err := os.Rename(temp, name); err != nil {
		return err
	}
	if dir, err := os.Open(filepath.Dir(name)); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}
