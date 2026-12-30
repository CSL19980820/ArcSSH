package app

import (
	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"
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
	target := dir
	if strings.TrimSpace(dir) == "" {
		var err error
		target, err = a.LocalFsHomeDir()
		if err != nil {
			return nil, err
		}
	}
	target = filepath.Clean(target)
	folder, err := os.Open(target)
	if err != nil {
		return nil, err
	}
	// ReadDir on a handle avoids sorting everything before the directories-first sort.
	items, err := folder.ReadDir(-1)
	folder.Close()
	if err != nil {
		return nil, err
	}
	type row struct {
		info                      os.FileInfo
		nameKey, path, linkTarget string
		size                      int64
		isDir, hidden             bool
	}
	rows := make([]row, 0, len(items))
	for _, item := range items {
		name := item.Name()
		hidden := strings.HasPrefix(name, ".")
		if hidden && !showHidden {
			continue
		}
		info, err := item.Info()
		if err != nil {
			continue
		}
		hidden = hidden || hasLocalHiddenAttribute(info)
		if hidden && !showHidden {
			continue
		}
		r := row{
			info:    info,
			nameKey: strings.ToLower(name),
			path:    filepath.Join(target, name),
			size:    info.Size(),
			isDir:   item.IsDir(),
			hidden:  hidden,
		}
		if item.Type()&os.ModeSymlink != 0 {
			r.linkTarget, _ = os.Readlink(r.path)
			if resolved, err := os.Stat(r.path); err == nil {
				r.isDir = resolved.IsDir()
				if !r.isDir {
					r.size = resolved.Size()
				}
			}
		}
		rows = append(rows, r)
	}
	slices.SortFunc(rows, func(a, b row) int {
		if a.isDir != b.isDir {
			if a.isDir {
				return -1
			}
			return 1
		}
		if order := strings.Compare(a.nameKey, b.nameKey); order != 0 {
			return order
		}
		return strings.Compare(a.info.Name(), b.info.Name())
	})
	result := make([]model.LocalFsEntry, len(rows))
	for i, r := range rows {
		info := r.info
		result[i] = model.LocalFsEntry{
			Name:       info.Name(),
			Path:       r.path,
			IsDir:      r.isDir,
			IsSymlink:  info.Mode()&os.ModeSymlink != 0,
			LinkTarget: r.linkTarget,
			Size:       r.size,
			Mode:       info.Mode().String(),
			ModTime:    info.ModTime().UnixMilli(),
			IsHidden:   r.hidden,
		}
	}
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
	oldClean := filepath.Clean(oldPath)
	newClean := filepath.Clean(newPath)
	if strings.TrimSpace(oldPath) == "" || strings.TrimSpace(newPath) == "" || oldClean == "." || newClean == "." {
		return errors.New("old and new local paths are required")
	}
	if oldClean == newClean {
		_, err := os.Lstat(oldClean)
		return err
	}
	err := fileops.RenameLocalNoReplace(oldClean, newClean)
	if errors.Is(err, os.ErrExist) {
		return errors.New("同名文件或文件夹已存在，请换个名称")
	}
	return err
}

func (a *App) LocalFsDelete(target string) error {
	// Keep the exact directory entry name, including any trailing spaces on Unix.
	clean := filepath.Clean(target)
	if strings.TrimSpace(target) == "" || filepath.Dir(clean) == clean || clean == ".." {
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
