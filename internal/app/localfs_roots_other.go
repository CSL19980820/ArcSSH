//go:build !windows

package app

import (
	"arcssh/internal/model"
	"os"
	"path/filepath"
)

func listLocalFsRoots() ([]model.LocalFsEntry, error) {
	var roots []model.LocalFsEntry
	if info, err := os.Stat("/"); err == nil {
		roots = append(roots, model.LocalFsEntry{
			Name:    "/",
			Path:    "/",
			IsDir:   true,
			Mode:    info.Mode().String(),
			ModTime: info.ModTime().UnixMilli(),
		})
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if info, err := os.Stat(home); err == nil {
			roots = append(roots, model.LocalFsEntry{
				Name:    "~",
				Path:    filepath.Clean(home),
				IsDir:   true,
				Mode:    info.Mode().String(),
				ModTime: info.ModTime().UnixMilli(),
			})
		}
	}
	return roots, nil
}
