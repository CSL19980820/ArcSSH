package paths

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	ModeEnv      = "env"
	ModePortable = "portable"
	ModeStandard = "standard"

	portableMarkerFile     = "portable.arcssh"
	legacyPortableFlag     = "portable.flag"
	ElevatedInstanceSuffix = ".elevated"
)

// Resolution describes the active user data directory and how it was selected.
type Resolution struct {
	Dir  string `json:"dir"`
	Mode string `json:"mode"`
}

// ResolveDataDir resolves ArcSSH's active data directory with 3-tier priority:
//  1. ARCSSH_DATA_DIR environment variable (mode = "env")
//  2. Portable <exeDir>/data when outside protected system install paths and
//     either portable.arcssh exists or writable legacy data exists without uninstall.exe
//  3. Standard OS per-user config directory (mode = "standard")
func ResolveDataDir() (Resolution, error) {
	if envDir := strings.TrimSpace(os.Getenv("ARCSSH_DATA_DIR")); envDir != "" {
		return Resolution{Dir: filepath.Clean(envDir), Mode: ModeEnv}, nil
	}
	stdDir, err := standardDataDir()
	if err != nil {
		return Resolution{}, err
	}
	if runtime.GOOS == "android" {
		return Resolution{Dir: stdDir, Mode: ModeStandard}, nil
	}
	exePath, err := os.Executable()
	if err != nil {
		return Resolution{Dir: stdDir, Mode: ModeStandard}, nil
	}
	exeDir := filepath.Dir(exePath)
	return resolveWithInputs(runtime.GOOS, "", exeDir, os.Getenv("APPIMAGE"), stdDir, protectedWindowsRoots()), nil
}

func resolveWithInputs(goos, envDir, exeDir, appImage, stdDir string, winProtectedRoots []string) Resolution {
	if trimmed := strings.TrimSpace(envDir); trimmed != "" {
		return Resolution{Dir: filepath.Clean(trimmed), Mode: ModeEnv}
	}
	if goos == "android" || exeDir == "" {
		return Resolution{Dir: filepath.Clean(stdDir), Mode: ModeStandard}
	}
	if !isProtectedInstallDir(goos, exeDir, appImage, winProtectedRoots) {
		portableData := filepath.Join(exeDir, "data")
		hasMarker := fileExists(filepath.Join(exeDir, portableMarkerFile)) || fileExists(filepath.Join(exeDir, legacyPortableFlag))
		hasLegacyData := !fileExists(filepath.Join(exeDir, "uninstall.exe")) &&
			(fileExists(filepath.Join(portableData, "vault.json")) || fileExists(filepath.Join(portableData, "prefs.json")))
		if (hasMarker || hasLegacyData) && isDirWritable(portableData) {
			return Resolution{Dir: filepath.Clean(portableData), Mode: ModePortable}
		}
	}
	return Resolution{Dir: filepath.Clean(stdDir), Mode: ModeStandard}
}

func standardDataDir() (string, error) {
	if runtime.GOOS == "android" {
		if cfg, err := os.UserConfigDir(); err == nil && cfg != "" {
			return filepath.Join(cfg, "arcssh"), nil
		}
		return filepath.Join(os.TempDir(), "arcssh"), nil
	}
	cfgDir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("resolve OS config directory: %w", err)
	}
	switch runtime.GOOS {
	case "windows", "darwin":
		return filepath.Join(cfgDir, "ArcSSH"), nil
	default:
		return filepath.Join(cfgDir, "arcssh"), nil
	}
}

func protectedWindowsRoots() []string {
	if runtime.GOOS != "windows" {
		return nil
	}
	var roots []string
	for _, key := range []string{"ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "SystemRoot"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			roots = append(roots, filepath.Clean(v))
		}
	}
	return roots
}

func isProtectedInstallDir(goos, exeDir, appImage string, winRoots []string) bool {
	clean := filepath.Clean(exeDir)
	switch goos {
	case "windows":
		lower := strings.ToLower(clean)
		for _, root := range winRoots {
			if root == "" {
				continue
			}
			r := strings.ToLower(filepath.Clean(root))
			if lower == r || strings.HasPrefix(lower, r+string(os.PathSeparator)) || strings.HasPrefix(lower, r+"/") || strings.HasPrefix(lower, r+"\\") {
				return true
			}
		}
		return false
	case "darwin":
		slash := filepath.ToSlash(clean)
		if strings.Contains(slash, ".app/Contents/MacOS") {
			return true
		}
		return hasUnixPrefix(slash, "/Applications", "/System", "/usr")
	case "linux":
		if strings.TrimSpace(appImage) != "" {
			return true
		}
		slash := filepath.ToSlash(clean)
		return hasUnixPrefix(slash, "/usr", "/opt", "/bin", "/sbin")
	default:
		return true
	}
}

func hasUnixPrefix(path string, prefixes ...string) bool {
	for _, p := range prefixes {
		if path == p || strings.HasPrefix(path, p+"/") {
			return true
		}
	}
	return false
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func isDirWritable(dir string) bool {
	if info, err := os.Stat(dir); err == nil {
		if !info.IsDir() {
			return false
		}
		return probeDirWritable(dir)
	} else if !errors.Is(err, os.ErrNotExist) {
		return false
	}
	// Avoid mutating read-only parent directories when probing a non-existent data subdir.
	parent := filepath.Dir(dir)
	return probeDirWritable(parent)
}

func probeDirWritable(dir string) bool {
	f, err := os.CreateTemp(dir, ".arcssh-write-probe-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

// SingleInstanceID returns a deterministic Wails single-instance identifier
// scoped to the canonical data directory so portable and standard installs
// can coexist cleanly.
func SingleInstanceID(dataDir string) string {
	return SingleInstanceIDWithOptions(dataDir, false)
}

// SingleInstanceIDWithOptions returns SingleInstanceID with an optional ".elevated"
// suffix when elevated is true so an elevated process maintains its own single-instance
// identity separate from standard-privilege windows.
func SingleInstanceIDWithOptions(dataDir string, elevated bool) string {
	clean := canonicalDataDir(dataDir)
	sum := sha256.Sum256([]byte(clean))
	id := "com.arcssh.desktop." + hex.EncodeToString(sum[:16])
	if elevated {
		return id + ElevatedInstanceSuffix
	}
	return id
}

func canonicalDataDir(dataDir string) string {
	trimmed := strings.TrimSpace(dataDir)
	if trimmed == "" {
		trimmed = "."
	}
	resolved, err := canonicalPathWith(trimmed, filepath.EvalSymlinks)
	if err != nil {
		clean := filepath.Clean(trimmed)
		if abs, absErr := filepath.Abs(clean); absErr == nil {
			clean = abs
		}
		if runtime.GOOS == "windows" {
			clean = strings.ToLower(clean)
		}
		return clean
	}
	if runtime.GOOS == "windows" {
		resolved = strings.ToLower(resolved)
	}
	return filepath.Clean(resolved)
}

func canonicalPathWith(path string, evalSymlinks func(string) (string, error)) (string, error) {
	absolute, err := absolutePath(path)
	if err != nil {
		return "", err
	}

	var missing []string
	current := absolute
	for {
		resolved, err := evalSymlinks(current)
		if err == nil {
			if len(missing) > 0 {
				info, statErr := os.Stat(resolved)
				if statErr != nil {
					return "", statErr
				}
				if !info.IsDir() {
					return "", fmt.Errorf("%s is not a directory", resolved)
				}
			}
			if cased, caseErr := canonicalExistingCase(resolved); caseErr == nil {
				resolved = cased
			}
			for i := len(missing) - 1; i >= 0; i-- {
				part := missing[i]
				if part == "." {
					continue
				}
				if part == ".." {
					parent := filepath.Dir(resolved)
					if parent != resolved {
						resolved = parent
					}
					continue
				}
				resolved = appendPathPart(resolved, part)
			}
			return filepath.Clean(resolved), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent, part, ok := splitLastPathPart(current)
		if !ok {
			return "", err
		}
		missing = append(missing, part)
		current = parent
	}
}

func absolutePath(path string) (string, error) {
	if filepath.IsAbs(path) {
		return path, nil
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	if volume := filepath.VolumeName(path); volume != "" {
		return "", fmt.Errorf("relative path with volume %q is ambiguous", volume)
	}
	if len(cwd) > 0 && os.IsPathSeparator(cwd[len(cwd)-1]) {
		return cwd + path, nil
	}
	return cwd + string(os.PathSeparator) + path, nil
}

func canonicalExistingCase(path string) (string, error) {
	volume := canonicalVolume(filepath.VolumeName(path))
	current := volume
	if current == "" {
		current = string(os.PathSeparator)
	} else if !os.IsPathSeparator(current[len(current)-1]) {
		current += string(os.PathSeparator)
	}
	for _, part := range pathParts(path[len(volume):]) {
		entries, err := os.ReadDir(current)
		if err != nil {
			return "", err
		}
		wanted, err := os.Stat(filepath.Join(current, part))
		if err != nil {
			return "", err
		}
		actual := ""
		for _, entry := range entries {
			if !strings.EqualFold(entry.Name(), part) {
				continue
			}
			info, err := entry.Info()
			if err != nil {
				return "", err
			}
			if os.SameFile(info, wanted) {
				actual = entry.Name()
				break
			}
			if target, statErr := os.Stat(filepath.Join(current, entry.Name())); statErr == nil && os.SameFile(target, wanted) {
				actual = entry.Name()
				break
			}
		}
		if actual == "" {
			return "", fmt.Errorf("cannot determine on-disk case for %s", filepath.Join(current, part))
		}
		current = filepath.Join(current, actual)
	}
	return current, nil
}

func canonicalVolume(volume string) string {
	if volume == "" {
		return ""
	}
	return strings.ToLower(volume)
}

func pathParts(path string) []string {
	var parts []string
	for start := 0; start < len(path); {
		for start < len(path) && os.IsPathSeparator(path[start]) {
			start++
		}
		end := start
		for end < len(path) && !os.IsPathSeparator(path[end]) {
			end++
		}
		if end > start {
			parts = append(parts, path[start:end])
		}
		start = end
	}
	return parts
}

func splitLastPathPart(path string) (parent, part string, ok bool) {
	end := len(path)
	for end > 0 && os.IsPathSeparator(path[end-1]) {
		end--
	}
	volume := filepath.VolumeName(path)
	if end <= len(volume) {
		return "", "", false
	}
	start := end - 1
	for start >= len(volume) && !os.IsPathSeparator(path[start]) {
		start--
	}
	if start < len(volume) {
		return "", "", false
	}
	part = path[start+1 : end]
	parent = path[:start]
	if parent == "" {
		parent = string(os.PathSeparator)
	} else if parent == volume {
		parent += string(os.PathSeparator)
	}
	return parent, part, true
}

func appendPathPart(path, part string) string {
	if len(path) > 0 && os.IsPathSeparator(path[len(path)-1]) {
		return path + part
	}
	return path + string(os.PathSeparator) + part
}

// OpenDir opens dir in the host OS file manager without blocking the caller.
func OpenDir(dir string) error {
	clean := filepath.Clean(strings.TrimSpace(dir))
	if clean == "" || clean == "." {
		return errors.New("directory path is required")
	}
	if err := os.MkdirAll(clean, 0700); err != nil {
		return err
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer.exe", clean)
	case "darwin":
		cmd = exec.Command("open", clean)
	case "linux":
		cmd = exec.Command("xdg-open", clean)
	default:
		return fmt.Errorf("opening directories is not supported on %s", runtime.GOOS)
	}
	return cmd.Start()
}
