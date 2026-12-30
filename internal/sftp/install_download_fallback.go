//go:build !windows && !linux && !darwin

package sftp

import "errors"

func renameNewDownload(part, target string) error {
	return errors.ErrUnsupported
}
