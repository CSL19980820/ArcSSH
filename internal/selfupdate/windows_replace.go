package selfupdate

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// ReplaceWindowsExecutable retires the running executable image to a sibling temp
// directory on the same volume (Windows allows renaming a running image, though not
// deleting it), invokes install to write the new binary at root/name, and automatically
// rolls back the retired image if install fails or produces a missing/empty binary.
func ReplaceWindowsExecutable(root, name string, install func() error) error {
	if name == "" || name == "." || filepath.Base(name) != name {
		return errors.New("selfupdate: invalid executable name")
	}
	prefix := "." + name + "-update-"
	dir, err := os.MkdirTemp(root, prefix)
	if err != nil {
		return fmt.Errorf("selfupdate: preparing staging backup dir: %w", err)
	}
	exe := filepath.Join(root, name)
	prev := filepath.Join(dir, "previous.exe")
	if err := os.Rename(exe, prev); err != nil {
		_ = os.Remove(dir)
		return fmt.Errorf("selfupdate: moving running image aside (close conflicting instances): %w", err)
	}

	err = install()
	if err == nil {
		info, statErr := os.Stat(exe)
		if statErr != nil {
			err = fmt.Errorf("selfupdate: new executable missing after install: %w", statErr)
		} else if !info.Mode().IsRegular() || info.Size() == 0 {
			err = errors.New("selfupdate: new executable is empty or not a regular file")
		}
	}
	if err != nil {
		if restoreErr := restoreExecutable(exe, prev, dir, os.Remove); restoreErr != nil {
			return errors.Join(err, restoreErr)
		}
		return err
	}
	cleanRetiredExecutables(root, prefix)
	return nil
}

// ApplyPortableExecutable swaps a portable arcssh executable via same-volume staging
// and ReplaceWindowsExecutable rollback protection.
func ApplyPortableExecutable(root, exeName, stagedExe string) error {
	stage, err := os.MkdirTemp(root, ".arcssh-portable-stage-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	ready := filepath.Join(stage, exeName)
	if err := copyExecutable(stagedExe, ready); err != nil {
		return err
	}
	target := filepath.Join(root, exeName)
	return ReplaceWindowsExecutable(root, exeName, func() error {
		return os.Rename(ready, target)
	})
}

func restoreExecutable(exe, prev, dir string, removeFn func(string) error) error {
	var remErr error
	if err := removeFn(exe); err != nil && !errors.Is(err, os.ErrNotExist) {
		remErr = err
	}
	if err := os.Rename(prev, exe); err != nil {
		if remErr != nil {
			return fmt.Errorf("selfupdate: failed removing partial %s and restoring %s: %w", exe, prev, errors.Join(remErr, err))
		}
		return fmt.Errorf("selfupdate: failed restoring %s: %w", prev, err)
	}
	_ = os.Remove(dir)
	return nil
}

func cleanRetiredExecutables(root, prefix string) {
	entries, _ := os.ReadDir(root)
	for _, entry := range entries {
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		_ = os.Remove(filepath.Join(dir, "previous.exe"))
		_ = os.Remove(dir)
	}
}

func copyExecutable(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o700)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}
