//go:build !linux

package selfupdate

func debInstalled(string) bool { return false }
func polkitAvailable() bool    { return false }
