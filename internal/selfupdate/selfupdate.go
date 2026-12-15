// Package selfupdate detects the installation layout across Windows (64-bit HKCU/HKLM
// registry, Scoop, portable), macOS (.app & AppTranslocation), and Linux (dpkg, AppImage,
// prefix & read-only system dirs), extracts archives safely against zip slip / zip bombs,
// and drives detached same-volume replacement helpers.
package selfupdate

import (
	"arcssh/internal/model"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// Kind identifies how the running ArcSSH binary was installed.
type Kind uint8

const (
	KindNone Kind = iota
	KindWindowsSetup
	KindWindowsPortable
	KindMacApp
	KindLinuxDeb
	KindLinuxAppImage
	KindLinuxPrefix
)

func (k Kind) String() string {
	switch k {
	case KindWindowsSetup:
		return "windows-setup"
	case KindWindowsPortable:
		return "windows-portable"
	case KindMacApp:
		return "mac-app"
	case KindLinuxDeb:
		return "linux-deb"
	case KindLinuxAppImage:
		return "linux-appimage"
	case KindLinuxPrefix:
		return "linux-prefix"
	default:
		return "none"
	}
}

// Reason explains why self-update cannot proceed directly (ReasonNone means supported).
type Reason uint8

const (
	ReasonNone Reason = iota
	ReasonNotUserInstall
	ReasonNotWritable
	ReasonTranslocated
	ReasonSystemInstall
	ReasonAuthorizationUnavailable
	ReasonExternalManager
)

func (r Reason) String() string {
	switch r {
	case ReasonNone:
		return ""
	case ReasonNotUserInstall:
		return "not a packaged user installation"
	case ReasonNotWritable:
		return "installation directory is not writable"
	case ReasonTranslocated:
		return "macOS AppTranslocation read-only quarantine path; move app to Applications first"
	case ReasonSystemInstall:
		return "system-wide read-only installation must be upgraded by administrator or package manager"
	case ReasonAuthorizationUnavailable:
		return "polkit authorization helper (pkexec) is unavailable"
	case ReasonExternalManager:
		return "externally managed installation (e.g. Scoop / package manager)"
	default:
		return "self-update unsupported"
	}
}

// Install describes a detected installation root and self-update target.
type Install struct {
	Kind Kind
	Exe  string
	Root string
}

// Env captures host inputs needed by Detect so cross-platform tests can simulate any OS layout.
type Env struct {
	GOOS              string
	LocalAppData      string
	ProgramFiles      []string
	WindowsUserDir    string
	WindowsMachineDir string
	ScoopRoots        []string
	AppImage          string
	Writable          func(dir string) bool
	Exists            func(path string) bool
	IsDir             func(path string) bool
	DebInstalled      func(path string) bool
	PolkitAvailable   func() bool
}

// SystemEnv probes live OS environment and registry state for selfupdate.Detect.
func SystemEnv() Env {
	var pf []string
	for _, k := range []string{"ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"} {
		if d := os.Getenv(k); d != "" {
			pf = append(pf, d)
		}
	}
	userDir, machineDir := windowsInstallDirs()
	var scoops []string
	if r := os.Getenv("SCOOP"); r != "" {
		scoops = append(scoops, r)
	}
	if r := os.Getenv("SCOOP_GLOBAL"); r != "" {
		scoops = append(scoops, r)
	}
	if pd := os.Getenv("ProgramData"); pd != "" {
		scoops = append(scoops, filepath.Join(pd, "scoop"))
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		scoops = append(scoops, filepath.Join(home, "scoop"))
	}
	return Env{
		GOOS:              runtime.GOOS,
		LocalAppData:      os.Getenv("LOCALAPPDATA"),
		ProgramFiles:      pf,
		WindowsUserDir:    userDir,
		WindowsMachineDir: machineDir,
		ScoopRoots:        scoops,
		AppImage:          os.Getenv("APPIMAGE"),
		Writable:          writableDir,
		Exists:            pathExists,
		IsDir:             pathIsDir,
		DebInstalled:      debInstalled,
		PolkitAvailable:   polkitAvailable,
	}
}

func pathExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func pathIsDir(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

func writableDir(dir string) bool {
	f, err := os.CreateTemp(dir, ".arcssh-write-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	return os.Remove(name) == nil
}

func under(child, parent string) bool {
	rel, err := filepath.Rel(filepath.Clean(parent), filepath.Clean(child))
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func equalPathFold(a, b string) bool {
	return a != "" && b != "" && strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}

func scoopOwned(dir string, env Env) bool {
	for _, root := range env.ScoopRoots {
		if root != "" && under(dir, filepath.Join(root, "apps")) {
			return true
		}
	}
	return env.Exists != nil && (env.Exists(filepath.Join(dir, "install.json")) || env.Exists(filepath.Join(dir, "manifest.json")))
}

var linuxPrefixRe = regexp.MustCompile(`^[A-Za-z0-9_./+-]+$`)

// Detect determines the installation Kind and whether in-place self-update is permitted.
func Detect(exe string, env Env) (Install, Reason) {
	install := Install{Exe: exe}
	exists := env.Exists
	if exists == nil {
		exists = func(string) bool { return false }
	}
	isDir := env.IsDir
	if isDir == nil {
		isDir = func(string) bool { return false }
	}
	writable := env.Writable
	if writable == nil {
		writable = func(string) bool { return false }
	}

	switch env.GOOS {
	case "darwin":
		macOS := filepath.Dir(exe)
		contents := filepath.Dir(macOS)
		bundle := filepath.Dir(contents)
		if filepath.Base(macOS) != "MacOS" || filepath.Base(contents) != "Contents" || !strings.HasSuffix(bundle, ".app") {
			return install, ReasonNotUserInstall
		}
		if strings.Contains(exe, "/AppTranslocation/") {
			return install, ReasonTranslocated
		}
		if !writable(filepath.Dir(bundle)) {
			return install, ReasonNotWritable
		}
		install.Kind, install.Root = KindMacApp, bundle
		return install, ReasonNone

	case "windows":
		dir := filepath.Dir(exe)
		base := strings.ToLower(filepath.Base(exe))
		if base != "arcssh.exe" {
			return install, ReasonNotUserInstall
		}
		if scoopOwned(dir, env) {
			return install, ReasonExternalManager
		}
		registeredUser := equalPathFold(dir, env.WindowsUserDir)
		if equalPathFold(dir, env.WindowsMachineDir) {
			return install, ReasonSystemInstall
		}
		for _, root := range env.ProgramFiles {
			if !registeredUser && root != "" && under(exe, root) {
				return install, ReasonSystemInstall
			}
		}

		programs := ""
		if env.LocalAppData != "" {
			programs = filepath.Join(env.LocalAppData, "Programs")
		}
		legacyDefault := env.WindowsUserDir == "" && programs != "" && equalPathFold(filepath.Dir(dir), programs)
		hasUninstaller := exists(filepath.Join(dir, "Uninstall.exe")) || exists(filepath.Join(dir, "uninstall.exe"))

		if (registeredUser || legacyDefault) && hasUninstaller {
			if !writable(dir) {
				return install, ReasonNotWritable
			}
			install.Kind, install.Root = KindWindowsSetup, dir
			return install, ReasonNone
		}

		if registeredUser || legacyDefault || hasUninstaller {
			return install, ReasonNotUserInstall
		}

		hasPortableMarker := exists(filepath.Join(dir, "portable.arcssh")) ||
			exists(filepath.Join(dir, "portable.flag")) ||
			isDir(filepath.Join(dir, "data"))
		if hasPortableMarker {
			if !writable(dir) {
				return install, ReasonNotWritable
			}
			install.Kind, install.Root = KindWindowsPortable, dir
			return install, ReasonNone
		}
		return install, ReasonNotUserInstall

	case "linux":
		if strings.TrimSpace(env.AppImage) != "" {
			appImg := filepath.Clean(env.AppImage)
			install.Kind, install.Root = KindLinuxAppImage, filepath.Dir(appImg)
			if !writable(filepath.Dir(appImg)) {
				return install, ReasonNotWritable
			}
			return install, ReasonNone
		}
		if exe == "/usr/bin/arcssh" && env.DebInstalled != nil && env.DebInstalled(exe) {
			install.Kind, install.Root = KindLinuxDeb, filepath.Dir(exe)
			if env.PolkitAvailable == nil || !env.PolkitAvailable() {
				return install, ReasonAuthorizationUnavailable
			}
			return install, ReasonNone
		}
		for _, roRoot := range []string{"/usr", "/opt", "/snap", "/var/lib/flatpak"} {
			if under(exe, roRoot) {
				return install, ReasonSystemInstall
			}
		}
		bin := filepath.Dir(exe)
		prefix := filepath.Dir(bin)
		desktop := filepath.Join(prefix, "share", "applications", filepath.Base(exe)+".desktop")
		if filepath.Base(bin) != "bin" || !linuxPrefixRe.MatchString(prefix) || !exists(desktop) {
			return install, ReasonNotUserInstall
		}
		if !writable(bin) {
			return install, ReasonNotWritable
		}
		install.Kind, install.Root = KindLinuxPrefix, prefix
		return install, ReasonNone

	default:
		return install, ReasonNotUserInstall
	}
}

// Capability converts Detect's result into model.UpdateInstallCapability for UI reporting.
func Capability(install Install, reason Reason) model.UpdateInstallCapability {
	supported := reason == ReasonNone && install.Kind != KindNone
	capInfo := model.UpdateInstallCapability{
		Supported: supported,
		Method:    install.Kind.String(),
		Reason:    reason.String(),
	}
	switch install.Kind {
	case KindLinuxDeb:
		capInfo.RequiresElevation = true
		capInfo.PackageManager = "dpkg"
	case KindWindowsSetup, KindWindowsPortable, KindMacApp, KindLinuxAppImage, KindLinuxPrefix:
		capInfo.PackageManager = "selfupdate"
	}
	if reason == ReasonExternalManager {
		capInfo.PackageManager = "scoop"
		capInfo.UpgradeCommand = "scoop update arcssh"
	}
	return capInfo
}
