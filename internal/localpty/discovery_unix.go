//go:build linux || darwin

package localpty

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// DiscoverShells scans $SHELL, /etc/shells, and well-known shells (zsh/bash/fish/nu/pwsh),
// deduplicating by realpath and marking $SHELL as default.
func DiscoverShells() []ShellProfile {
	envShell := strings.TrimSpace(os.Getenv("SHELL"))
	envReal := realPathOrClean(envShell)

	var candidates []string
	if envShell != "" {
		candidates = append(candidates, envShell)
	}
	if f, err := os.Open("/etc/shells"); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			candidates = append(candidates, line)
		}
		_ = f.Close()
	}
	for _, bin := range []string{"zsh", "bash", "fish", "nu", "pwsh", "sh"} {
		if p, err := exec.LookPath(bin); err == nil {
			candidates = append(candidates, p)
		}
	}

	seenReal := make(map[string]bool)
	nameCount := make(map[string]int)
	var profiles []ShellProfile

	for _, raw := range candidates {
		cleaned := filepath.Clean(strings.TrimSpace(raw))
		if cleaned == "" {
			continue
		}
		info, err := os.Stat(cleaned)
		if err != nil || info.IsDir() || info.Mode()&0111 == 0 {
			continue
		}
		real := realPathOrClean(cleaned)
		if seenReal[real] {
			continue
		}
		seenReal[real] = true

		base := strings.ToLower(filepath.Base(cleaned))
		displayName, icon, args := describeUnixShell(base)
		nameCount[displayName]++
		id := base
		if nameCount[displayName] > 1 {
			displayName = displayName + " (" + cleaned + ")"
			id = base + "-" + strings.ReplaceAll(strings.TrimPrefix(cleaned, "/"), "/", "-")
		}

		profiles = append(profiles, ShellProfile{
			ID:        id,
			Name:      displayName,
			Path:      cleaned,
			Args:      args,
			Icon:      icon,
			IsDefault: envReal != "" && real == envReal,
		})
	}

	hasDefault := false
	for _, p := range profiles {
		if p.IsDefault {
			hasDefault = true
			break
		}
	}
	if !hasDefault && len(profiles) > 0 {
		profiles[0].IsDefault = true
	}
	return profiles
}

func realPathOrClean(p string) string {
	if p == "" {
		return ""
	}
	if r, err := filepath.EvalSymlinks(p); err == nil && r != "" {
		return filepath.Clean(r)
	}
	return filepath.Clean(p)
}

func describeUnixShell(base string) (name, icon string, args []string) {
	switch base {
	case "zsh":
		return "Zsh", "zsh", []string{"-l"}
	case "bash":
		return "Bash", "bash", []string{"-l"}
	case "fish":
		return "Fish", "fish", []string{"-l"}
	case "nu":
		return "Nushell", "nushell", []string{"-l"}
	case "pwsh":
		return "PowerShell", "powershell", []string{"-NoLogo"}
	case "ksh":
		return "Ksh", "terminal", []string{"-l"}
	case "tcsh", "csh":
		return "Tcsh", "terminal", []string{"-l"}
	case "dash", "sh":
		return "POSIX Shell", "terminal", nil
	default:
		return base, "terminal", []string{"-l"}
	}
}
