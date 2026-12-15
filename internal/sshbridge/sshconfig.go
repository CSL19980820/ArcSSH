package sshbridge

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

const (
	beginMarker = "# BEGIN ARCSSH BRIDGE"
	endMarker   = "# END ARCSSH BRIDGE"
)

// FormatProxyCommand builds a cross-platform safe OpenSSH ProxyCommand line.
// On Windows, backslashes are normalized to forward slashes to avoid OpenSSH escape ambiguity.
// On POSIX, shell metacharacters inside double quotes (\, ", $, `) are escaped.
func FormatProxyCommand(binaryPath string) string {
	cleaned := filepath.Clean(strings.TrimSpace(binaryPath))
	if runtime.GOOS == "windows" {
		slash := filepath.ToSlash(cleaned)
		slash = strings.ReplaceAll(slash, `"`, `\"`)
		return fmt.Sprintf(`"%s" proxy %%h`, slash)
	}
	escaped := escapePosixDoubleQuoted(cleaned)
	return fmt.Sprintf(`"%s" proxy %%h`, escaped)
}

func escapePosixDoubleQuoted(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 8)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		switch ch {
		case '\\', '"', '$', '`':
			b.WriteByte('\\')
		}
		b.WriteByte(ch)
	}
	return b.String()
}

// EscapeSSHConfigPath formats a path for OpenSSH config options like UserKnownHostsFile.
func EscapeSSHConfigPath(p string) string {
	cleaned := filepath.Clean(strings.TrimSpace(p))
	if runtime.GOOS == "windows" {
		return `"` + strings.ReplaceAll(filepath.ToSlash(cleaned), `"`, `\"`) + `"`
	}
	return `"` + escapePosixDoubleQuoted(cleaned) + `"`
}

// BuildSSHConfigBlock generates the managed static ~/.ssh/config block (zero credentials on disk).
func BuildSSHConfigBlock(proxyBinary, knownHostsPath string) string {
	lines := []string{
		beginMarker,
		"Host *.arcssh",
		"  ProxyCommand " + FormatProxyCommand(proxyBinary),
		"  UserKnownHostsFile " + EscapeSSHConfigPath(knownHostsPath),
		"  StrictHostKeyChecking yes",
		"  BatchMode yes",
		"  ServerAliveInterval 15",
		"  ServerAliveCountMax 3",
		endMarker,
	}
	return strings.Join(lines, "\n")
}

// MergeSSHConfigBlock idempotently inserts or updates the ArcSSH managed block inside ~/.ssh/config,
// placing it before any catch-all `Host *` or `Match all` block so OpenSSH matches `*.arcssh` first.
func MergeSSHConfigBlock(existing, block string) string {
	normalized := strings.ReplaceAll(existing, "\r\n", "\n")
	stripped := RemoveSSHConfigBlock(normalized)
	trimmed := strings.TrimSpace(stripped)
	if trimmed == "" {
		return block + "\n"
	}

	lines := strings.Split(stripped, "\n")
	insertIdx := -1
	for i, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		lower := strings.ToLower(t)
		if strings.HasPrefix(lower, "host ") {
			fields := strings.Fields(lower)
			for _, f := range fields[1:] {
				if f == "*" {
					insertIdx = i
					break
				}
			}
			if insertIdx >= 0 {
				break
			}
		} else if strings.HasPrefix(lower, "match ") {
			fields := strings.Fields(lower)
			for _, f := range fields[1:] {
				if f == "all" {
					insertIdx = i
					break
				}
			}
			if insertIdx >= 0 {
				break
			}
		}
	}

	if insertIdx >= 0 {
		before := strings.TrimRight(strings.Join(lines[:insertIdx], "\n"), "\n")
		after := strings.TrimLeft(strings.Join(lines[insertIdx:], "\n"), "\n")
		var out []string
		if before != "" {
			out = append(out, before)
		}
		out = append(out, block)
		if after != "" {
			out = append(out, after)
		}
		return strings.Join(out, "\n\n") + "\n"
	}
	return strings.TrimRight(stripped, "\n") + "\n\n" + block + "\n"
}

// RemoveSSHConfigBlock strips the managed ArcSSH Bridge block from SSH config text.
func RemoveSSHConfigBlock(content string) string {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	var out []string
	skipping := false
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == beginMarker {
			skipping = true
			continue
		}
		if t == endMarker {
			skipping = false
			continue
		}
		if !skipping {
			out = append(out, line)
		}
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// DefaultUserSSHConfigPath returns ~/.ssh/config, resolving symlinks when present so dotfiles stay intact.
func DefaultUserSSHConfigPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("无法解析用户主目录")
	}
	cfgPath := filepath.Join(home, ".ssh", "config")
	if resolved, err := filepath.EvalSymlinks(cfgPath); err == nil && resolved != "" {
		return resolved, nil
	}
	return cfgPath, nil
}

// EnsureUserSSHConfig writes or updates the managed `Host *.arcssh` block in ~/.ssh/config.
func EnsureUserSSHConfig(proxyBinary, knownHostsPath string) (string, error) {
	cfgPath, err := DefaultUserSSHConfigPath()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0700); err != nil {
		return "", err
	}
	raw, readErr := os.ReadFile(cfgPath)
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		return "", readErr
	}
	block := BuildSSHConfigBlock(proxyBinary, knownHostsPath)
	merged := MergeSSHConfigBlock(string(raw), block)
	if err := writeFileRestricted(cfgPath, []byte(merged)); err != nil {
		return "", err
	}
	return cfgPath, nil
}

var aliasSanitizer = regexp.MustCompile(`[^a-z0-9-]+`)

// MakeHostAlias produces a deterministic DNS-safe pseudo-host `<slug>-<hash>.arcssh`.
func MakeHostAlias(hostName, sessionOrHostID string) string {
	slug := strings.ToLower(strings.TrimSpace(hostName))
	slug = aliasSanitizer.ReplaceAllString(slug, "-")
	slug = strings.Trim(slug, "-")
	if slug == "" {
		slug = "host"
	}
	if len(slug) > 24 {
		slug = strings.TrimRight(slug[:24], "-")
	}
	sum := sha256.Sum256([]byte(sessionOrHostID))
	return fmt.Sprintf("%s-%s.arcssh", slug, hex.EncodeToString(sum[:4]))
}
