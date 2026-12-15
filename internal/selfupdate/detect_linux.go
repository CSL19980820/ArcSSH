//go:build linux

package selfupdate

import (
	"os"
	"os/exec"
	"runtime"
	"strings"
)

func debInstalled(path string) bool {
	if path != "/usr/bin/arcssh" {
		return false
	}
	out, err := exec.Command("/usr/bin/dpkg-query", "-S", "--", path).Output()
	if err != nil {
		return false
	}
	line := strings.TrimSpace(string(out))
	if line != "arcssh: "+path && line != "arcssh:"+runtime.GOARCH+": "+path {
		return false
	}
	statusOut, err := exec.Command("/usr/bin/dpkg-query", "-W", "-f=${db:Status-Abbrev}", "arcssh").Output()
	return err == nil && strings.HasPrefix(string(statusOut), "ii ")
}

func polkitAvailable() bool {
	_, err := os.Stat("/usr/bin/pkexec")
	return err == nil
}
