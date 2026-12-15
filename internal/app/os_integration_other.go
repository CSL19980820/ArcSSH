//go:build !windows

package app

import "errors"

// GetExplorerContextMenuEnabled always returns false on non-Windows platforms.
func (a *App) GetExplorerContextMenuEnabled() (bool, error) {
	return false, nil
}

// SetExplorerContextMenuEnabled is only supported on Windows.
func (a *App) SetExplorerContextMenuEnabled(enabled bool) error {
	if !enabled {
		return nil
	}
	return errors.New("Windows Explorer context menu integration is only available on Windows")
}
