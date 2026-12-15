package app

import (
	"arcssh/internal/model"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// LocalFsHomeDir returns the current user's home directory for initializing the dual-pane local browser.
func (a *App) LocalFsHomeDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		if wd, wdErr := os.Getwd(); wdErr == nil {
			return filepath.Clean(wd), nil
		}
		return "", errors.New("unable to resolve local home directory")
	}
	return filepath.Clean(home), nil
}

// LocalFsRoots lists available filesystem roots (logical drive letters on Windows, / and home on Unix).
func (a *App) LocalFsRoots() ([]model.LocalFsEntry, error) {
	return listLocalFsRoots()
}

// LocalFsList lists entries in a local directory for the dual-pane SFTP workspace.
func (a *App) LocalFsList(dir string, showHidden bool) ([]model.LocalFsEntry, error) {
	target := strings.TrimSpace(dir)
	if target == "" {
		var err error
		target, err = a.LocalFsHomeDir()
		if err != nil {
			return nil, err
		}
	}
	target = filepath.Clean(target)
	dirEntries, err := os.ReadDir(target)
	if err != nil {
		return nil, err
	}
	result := make([]model.LocalFsEntry, 0, len(dirEntries))
	for _, item := range dirEntries {
		name := item.Name()
		full := filepath.Join(target, name)
		hidden := isLocalHidden(name, full)
		if !showHidden && hidden {
			continue
		}
		info, infoErr := item.Info()
		if infoErr != nil {
			continue
		}
		isLink := item.Type()&os.ModeSymlink != 0
		isDir := item.IsDir()
		linkTarget := ""
		size := info.Size()
		if isLink {
			if lt, lErr := os.Readlink(full); lErr == nil {
				linkTarget = lt
			}
			if resolved, sErr := os.Stat(full); sErr == nil {
				isDir = resolved.IsDir()
				if !isDir {
					size = resolved.Size()
				}
			}
		}
		result = append(result, model.LocalFsEntry{
			Name:       name,
			Path:       full,
			IsDir:      isDir,
			IsSymlink:  isLink,
			LinkTarget: linkTarget,
			Size:       size,
			Mode:       info.Mode().String(),
			ModTime:    info.ModTime().UnixMilli(),
			IsHidden:   hidden,
		})
	}
	slices.SortFunc(result, func(a, b model.LocalFsEntry) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return result, nil
}

func (a *App) LocalFsMkdir(target string) error {
	clean := filepath.Clean(strings.TrimSpace(target))
	if clean == "" || clean == "." {
		return errors.New("local directory path is required")
	}
	return os.MkdirAll(clean, 0755)
}

func (a *App) LocalFsRename(oldPath, newPath string) error {
	oldClean := filepath.Clean(strings.TrimSpace(oldPath))
	newClean := filepath.Clean(strings.TrimSpace(newPath))
	if oldClean == "" || newClean == "" {
		return errors.New("old and new local paths are required")
	}
	return os.Rename(oldClean, newClean)
}

func (a *App) LocalFsDelete(target string) error {
	clean := filepath.Clean(strings.TrimSpace(target))
	if clean == "" || clean == "." || clean == "/" || (len(clean) <= 3 && strings.HasSuffix(clean, `:\`)) {
		return errors.New("cannot delete root or empty local path")
	}
	return os.RemoveAll(clean)
}

func (a *App) LocalFsDeletePaths(targets []string) error {
	for _, t := range targets {
		if err := a.LocalFsDelete(t); err != nil {
			return err
		}
	}
	return nil
}

// LocalFsReadClipboardFiles reads file paths currently copied in the OS clipboard (Ctrl+C in Explorer/Finder)
// so pressing Ctrl+V in ArcSSH SFTP uploads them directly.
func (a *App) LocalFsReadClipboardFiles() ([]string, error) {
	return readOSClipboardFiles()
}
