package sftp

import "golang.org/x/sys/unix"

func renameNewDownload(part, target string) error {
	return unix.RenamexNp(part, target, unix.RENAME_EXCL)
}
