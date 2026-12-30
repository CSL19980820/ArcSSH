//go:build !windows

package sftp

import (
	"errors"
	"os"
	"syscall"
)

// RenameLocalNoReplace publishes a download or renames a local entry without replacing its destination.
func RenameLocalNoReplace(part, target string) error {
	err := renameNewDownload(part, target)
	if err == nil {
		return nil
	}
	// Older kernels and some mounts reject exclusive rename flags. Never
	// fall back to os.Rename, which may replace a concurrent writer.
	if err != syscall.EINVAL && !errors.Is(err, errors.ErrUnsupported) {
		return &os.LinkError{Op: "rename", Old: part, New: target, Err: err}
	}
	if err := os.Link(part, target); err != nil {
		return err
	}
	return os.Remove(part)
}
