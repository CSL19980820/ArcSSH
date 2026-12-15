//go:build !windows

package app

import (
	"os"
	"os/exec"
	"runtime"
	"strings"
)

func isLocalHidden(name, _ string) bool {
	return strings.HasPrefix(name, ".")
}

func readOSClipboardFiles() ([]string, error) {
	var raw string
	switch runtime.GOOS {
	case "darwin":
		out, err := exec.Command("osascript", "-e", `try
			set theFiles to the clipboard as «class furl»
			return POSIX path of theFiles
		end try`).Output()
		if err != nil {
			return []string{}, nil
		}
		raw = string(out)
	default:
		out, err := exec.Command("xclip", "-selection", "clipboard", "-t", "text/uri-list", "-o").Output()
		if err != nil {
			out, err = exec.Command("wl-paste", "-t", "text/uri-list").Output()
			if err != nil {
				return []string{}, nil
			}
		}
		raw = string(out)
	}
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		t = strings.TrimPrefix(t, "file://")
		if _, err := os.Stat(t); err == nil {
			out = append(out, t)
		}
	}
	return out, nil
}
