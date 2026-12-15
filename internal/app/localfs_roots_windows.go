//go:build windows

package app

import (
	"arcssh/internal/model"
	"fmt"

	"golang.org/x/sys/windows"
)

var (
	kernel32DLL           = windows.NewLazySystemDLL("kernel32.dll")
	procGetLogicalDrives = kernel32DLL.NewProc("GetLogicalDrives")
)

func listLocalFsRoots() ([]model.LocalFsEntry, error) {
	mask, _, _ := procGetLogicalDrives.Call()
	var roots []model.LocalFsEntry
	for i := 0; i < 26; i++ {
		if mask&(1<<i) == 0 {
			continue
		}
		letter := byte('A' + i)
		roots = append(roots, model.LocalFsEntry{
			Name:  fmt.Sprintf("%c:", letter),
			Path:  fmt.Sprintf("%c:\\", letter),
			IsDir: true,
		})
	}
	return roots, nil
}
