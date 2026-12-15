//go:build windows

package selfupdate

import "golang.org/x/sys/windows/registry"

var windowsUninstallKeys = []string{
	`Software\Microsoft\Windows\CurrentVersion\Uninstall\com.arcssh.desktop`,
	`Software\Microsoft\Windows\CurrentVersion\Uninstall\ArcSSH`,
}

// windowsInstallDirs queries the 64-bit HKCU and HKLM uninstall views (`WOW64_64KEY`)
// so 32-bit registry redirection never hides a 64-bit ArcSSH installation.
func windowsInstallDirs() (userDir, machineDir string) {
	read := func(root registry.Key) string {
		for _, sub := range windowsUninstallKeys {
			key, err := registry.OpenKey(root, sub, registry.QUERY_VALUE|registry.WOW64_64KEY)
			if err != nil {
				continue
			}
			dir, _, gerr := key.GetStringValue("InstallLocation")
			_ = key.Close()
			if gerr == nil && dir != "" {
				return dir
			}
		}
		return ""
	}
	return read(registry.CURRENT_USER), read(registry.LOCAL_MACHINE)
}
