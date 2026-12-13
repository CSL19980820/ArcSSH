//go:build !windows

package mcpbridge

import (
	"errors"
	"os"
	"path/filepath"

	"github.com/google/uuid"
)

// privateFile atomically publishes sensitive bridge credentials with owner-only
// 0600 permissions applied at file creation time.
func privateFile(name string, b []byte) (err error) {
	dir := filepath.Dir(name)
	tmp := filepath.Join(dir, ".mcp-"+uuid.NewString())
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, os.Remove(tmp))
		}
	}()
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err = os.Rename(tmp, name); err != nil {
		return err
	}
	if d, openErr := os.Open(dir); openErr == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
