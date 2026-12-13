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

	portableMarkerFile = "portable.arcssh"
	legacyPortableFlag = "portable.flag"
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
	clean := filepath.Clean(strings.TrimSpace(dataDir))
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	if runtime.GOOS == "windows" {
		clean = strings.ToLower(clean)
	}
	sum := sha256.Sum256([]byte(clean))
	return "com.arcssh.desktop." + hex.EncodeToString(sum[:16])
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
