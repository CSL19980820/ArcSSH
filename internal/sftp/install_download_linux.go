package sftp

import "golang.org/x/sys/unix"

func renameNewDownload(part, target string) error {
	return unix.Renameat2(unix.AT_FDCWD, part, unix.AT_FDCWD, target, unix.RENAME_NOREPLACE)
}
