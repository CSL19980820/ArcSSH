//go:build !windows

package selfupdate

func windowsInstallDirs() (userDir, machineDir string) { return "", "" }
