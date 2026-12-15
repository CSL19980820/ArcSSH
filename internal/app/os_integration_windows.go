//go:build windows

package app

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows/registry"
)

const (
	explorerDirKeyPath        = `Software\Classes\Directory\shell\ArcSSH`
	explorerDirCmdKeyPath     = `Software\Classes\Directory\shell\ArcSSH\command`
	explorerBgKeyPath         = `Software\Classes\Directory\Background\shell\ArcSSH`
	explorerBgCmdKeyPath      = `Software\Classes\Directory\Background\shell\ArcSSH\command`
	explorerContextMenuLabel  = "Open in ArcSSH"
)

// GetExplorerContextMenuEnabled reports whether the HKCU "Open in ArcSSH" Windows Explorer entry exists.
func (a *App) GetExplorerContextMenuEnabled() (bool, error) {
	k, err := registry.OpenKey(registry.CURRENT_USER, explorerDirCmdKeyPath, registry.QUERY_VALUE)
	if err != nil {
		return false, nil
	}
	_ = k.Close()
	return true, nil
}

// SetExplorerContextMenuEnabled registers or removes HKCU Windows Explorer folder & background context menus.
// Uses a trailing dot ("%1." / "%V.") to neutralize Windows root-drive backslash quote escaping ("C:\").
func (a *App) SetExplorerContextMenuEnabled(enabled bool) error {
	if !enabled {
		return removeExplorerContextMenuKeys()
	}

	exePath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve ArcSSH executable path: %w", err)
	}
	exePath = filepath.Clean(exePath)

	entries := []struct {
		keyPath string
		cmdPath string
		argFmt  string
	}{
		{explorerDirKeyPath, explorerDirCmdKeyPath, fmt.Sprintf(`"%s" --open-dir="%%1."`, exePath)},
		{explorerBgKeyPath, explorerBgCmdKeyPath, fmt.Sprintf(`"%s" --open-dir="%%V."`, exePath)},
	}

	iconValue := fmt.Sprintf(`"%s",0`, exePath)
	for _, entry := range entries {
		k, _, err := registry.CreateKey(registry.CURRENT_USER, entry.keyPath, registry.SET_VALUE)
		if err != nil {
			_ = removeExplorerContextMenuKeys()
			return fmt.Errorf("register Explorer context menu (%s): %w", entry.keyPath, err)
		}
		err = k.SetStringValue("", explorerContextMenuLabel)
		if err == nil {
			err = k.SetStringValue("Icon", iconValue)
		}
		_ = k.Close()
		if err != nil {
			_ = removeExplorerContextMenuKeys()
			return fmt.Errorf("write Explorer menu metadata: %w", err)
		}

		ck, _, err := registry.CreateKey(registry.CURRENT_USER, entry.cmdPath, registry.SET_VALUE)
		if err != nil {
			_ = removeExplorerContextMenuKeys()
			return fmt.Errorf("register Explorer command (%s): %w", entry.cmdPath, err)
		}
		err = ck.SetStringValue("", entry.argFmt)
		_ = ck.Close()
		if err != nil {
			_ = removeExplorerContextMenuKeys()
			return fmt.Errorf("write Explorer command value: %w", err)
		}
	}
	return nil
}

func removeExplorerContextMenuKeys() error {
	for _, p := range []string{
		explorerDirCmdKeyPath,
		explorerDirKeyPath,
		explorerBgCmdKeyPath,
		explorerBgKeyPath,
	} {
		_ = registry.DeleteKey(registry.CURRENT_USER, p)
	}
	return nil
}
