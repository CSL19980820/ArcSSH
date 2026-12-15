package localpty

import (
	"errors"
	"os"
	"path"
	"strings"
	"unicode/utf16"
)

const wslShellPrefix = "wsl:"

var (
	// ErrUNCStatBlocked is returned by SafeStatNonBlocking whenever a caller asks
	// to os.Stat a UNC or WSL network share path, preventing main/UI-thread freezes.
	ErrUNCStatBlocked  = errors.New("localpty: refusing blocking os.Stat on UNC/WSL path")
	ErrWSLUnsupported  = errors.New("localpty: WSL is only available on Windows hosts")
)

var wslUNCPrefixes = []string{`\\wsl.localhost\`, `\\wsl$\`}

// validWSLDistro validates a WSL distribution name (letters/digits/dots/underscores/hyphens).
func validWSLDistro(name string) bool {
	if name == "" || len(name) > 128 {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		alnum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !alnum && (i == 0 || (c != '.' && c != '_' && c != '-')) {
			return false
		}
	}
	return true
}

// SplitWSLUNC parses \\wsl.localhost\<distro>\... or \\wsl$\<distro>\... into its
// distribution name and canonical POSIX path inside that distribution.
func SplitWSLUNC(windowsPath string) (distro, linuxPath string, ok bool) {
	norm := strings.ReplaceAll(strings.TrimSpace(windowsPath), "/", `\`)
	for _, prefix := range wslUNCPrefixes {
		if len(norm) < len(prefix) || !strings.EqualFold(norm[:len(prefix)], prefix) {
			continue
		}
		name, rest, _ := strings.Cut(norm[len(prefix):], `\`)
		if !validWSLDistro(name) {
			return "", "", false
		}
		cleaned := "/" + strings.Trim(strings.ReplaceAll(rest, `\`, "/"), "/")
		return name, cleaned, true
	}
	return "", "", false
}

// IsWSLUNC reports whether p targets a WSL UNC share (\\wsl.localhost\... or \\wsl$\...).
func IsWSLUNC(p string) bool {
	_, _, ok := SplitWSLUNC(p)
	return ok
}

// IsUNCPath reports whether p is any Windows UNC network path (\\server\share\...).
// Calling os.Stat on UNC paths on UI/main threads risks multi-second cold starts or hangs.
func IsUNCPath(p string) bool {
	norm := strings.ReplaceAll(strings.TrimSpace(p), "/", `\`)
	return strings.HasPrefix(norm, `\\`)
}

// SafeStatNonBlocking stats local filesystem paths while strictly refusing UNC/WSL paths
// so UI or main threads never trigger blocking network shares or cold-starting WSL distros.
func SafeStatNonBlocking(p string) (os.FileInfo, error) {
	if IsUNCPath(p) || IsWSLUNC(p) {
		return nil, ErrUNCStatBlocked
	}
	return os.Stat(p)
}

// WSLToWindowsPath converts a Linux path inside distro to its Windows representation:
//   - /mnt/<drive>/... -> <DRIVE>:\...
//   - /...             -> \\wsl.localhost\<distro>\...
func WSLToWindowsPath(linuxPath, distro string) (string, bool) {
	if !validWSLDistro(distro) || linuxPath == "" || len(linuxPath) > 2048 || linuxPath[0] != '/' {
		return "", false
	}
	if strings.ContainsAny(linuxPath, "\\\x00") ||
		strings.IndexFunc(linuxPath, func(r rune) bool { return r < 0x20 || r == 0x7f }) >= 0 {
		return "", false
	}
	clean := path.Clean(linuxPath)
	if rest, ok := strings.CutPrefix(clean, "/mnt/"); ok {
		drive, after, _ := strings.Cut(rest, "/")
		if len(drive) == 1 && ((drive[0] >= 'a' && drive[0] <= 'z') || (drive[0] >= 'A' && drive[0] <= 'Z')) {
			upper := strings.ToUpper(drive)
			if after == "" {
				return upper + `:\`, true
			}
			return upper + `:\` + strings.ReplaceAll(after, "/", `\`), true
		}
	}
	rel := strings.Trim(strings.ReplaceAll(clean, "/", `\`), `\`)
	if rel == "" {
		return `\\wsl.localhost\` + distro + `\`, true
	}
	return `\\wsl.localhost\` + distro + `\` + rel, true
}

// WindowsToWSLPath converts a Windows path (drive path C:\... or WSL UNC \\wsl.localhost\<distro>\...)
// into the Linux path inside distro. If distro is non-empty and windowsPath is a WSL UNC path,
// its distro segment must match distro (case-insensitively).
func WindowsToWSLPath(windowsPath, distro string) (string, bool) {
	if uncDistro, linux, ok := SplitWSLUNC(windowsPath); ok {
		if distro != "" && !strings.EqualFold(uncDistro, distro) {
			return "", false
		}
		return linux, true
	}
	trimmed := strings.TrimSpace(windowsPath)
	if len(trimmed) >= 2 && trimmed[1] == ':' && (len(trimmed) == 2 || trimmed[2] == '\\' || trimmed[2] == '/') {
		d := trimmed[0]
		if d >= 'A' && d <= 'Z' {
			d += 'a' - 'A'
		}
		if d >= 'a' && d <= 'z' {
			rest := ""
			if len(trimmed) > 3 {
				rest = strings.Trim(strings.ReplaceAll(trimmed[3:], `\`, "/"), "/")
			}
			if rest == "" {
				return "/mnt/" + string(rune(d)), true
			}
			return "/mnt/" + string(rune(d)) + "/" + rest, true
		}
	}
	return "", false
}

// WSLMonitorExecArgs builds the argv slice for executing a persistent Linux monitor
// shell script inside distro via `wsl.exe -d <distro> --exec /bin/sh -c <script>`.
func WSLMonitorExecArgs(distro, script string) ([]string, error) {
	if !validWSLDistro(distro) {
		return nil, errors.New("localpty: invalid WSL distribution name")
	}
	if strings.TrimSpace(script) == "" {
		return nil, errors.New("localpty: empty WSL monitor script")
	}
	return []string{"-d", distro, "--exec", "/bin/sh", "-c", script}, nil
}

// ParseWSLDistros parses UTF-8 or UTF-16LE `wsl.exe --list --quiet` output, filtering out
// internal helper distributions (e.g. docker-desktop) and empty/error sentences.
func ParseWSLDistros(output []byte) []string {
	text := decodeWSLCommandOutput(output)
	var names []string
	seen := make(map[string]bool)
	for _, line := range strings.Split(text, "\n") {
		name := strings.TrimSpace(strings.TrimPrefix(line, "\ufeff"))
		if !validWSLDistro(name) {
			continue
		}
		lower := strings.ToLower(name)
		if strings.HasPrefix(lower, "docker-desktop") || seen[lower] {
			continue
		}
		seen[lower] = true
		names = append(names, name)
	}
	return names
}

func decodeWSLCommandOutput(output []byte) string {
	if len(output) >= 2 && ((output[0] == 0xff && output[1] == 0xfe) || output[1] == 0) {
		units := make([]uint16, 0, len(output)/2)
		for i := 0; i+1 < len(output); i += 2 {
			units = append(units, uint16(output[i])|uint16(output[i+1])<<8)
		}
		return string(utf16.Decode(units))
	}
	return strings.ReplaceAll(string(output), "\x00", "")
}
