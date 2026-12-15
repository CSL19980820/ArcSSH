//go:build windows

package localpty

import (
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// DiscoverShells probes Windows shells using fast native registry & filesystem checks
// without spawning noisy console subprocesses.
func DiscoverShells() []ShellProfile {
	var profiles []ShellProfile
	seenPath := make(map[string]bool)

	add := func(p ShellProfile) {
		p.Path = filepath.Clean(strings.TrimSpace(p.Path))
		if p.Path == "" {
			return
		}
		key := strings.ToLower(p.ID)
		if seenPath[key] {
			return
		}
		seenPath[key] = true
		profiles = append(profiles, p)
	}

	// 1. PowerShell 7 (pwsh)
	if pwsh := findPwsh(); pwsh != "" {
		add(ShellProfile{
			ID:   "pwsh",
			Name: "PowerShell 7",
			Path: pwsh,
			Args: []string{"-NoLogo"},
			Icon: "powershell",
		})
	}

	// 2. Windows PowerShell 5.1
	if ps := findWindowsPowerShell(); ps != "" {
		add(ShellProfile{
			ID:   "powershell",
			Name: "Windows PowerShell",
			Path: ps,
			Args: []string{"-NoLogo"},
			Icon: "powershell",
		})
	}

	// 3. Command Prompt (CMD)
	if cmdPath := findCmd(); cmdPath != "" {
		add(ShellProfile{
			ID:   "cmd",
			Name: "Command Prompt",
			Path: cmdPath,
			Icon: "cmd",
		})
	}

	// 4. Git Bash
	if gitBash := findGitBash(); gitBash != "" {
		add(ShellProfile{
			ID:   "git-bash",
			Name: "Git Bash",
			Path: gitBash,
			Args: []string{"--login", "-i"},
			Icon: "git-bash",
		})
	}

	// 5. WSL Distros (pure registry probe from HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss)
	for _, wsl := range discoverWslProfiles() {
		add(wsl)
	}

	// Mark default priority: pwsh > powershell > cmd > first available
	defaultOrder := []string{"pwsh", "powershell", "cmd"}
	assigned := false
	for _, wanted := range defaultOrder {
		for i := range profiles {
			if profiles[i].ID == wanted {
				profiles[i].IsDefault = true
				assigned = true
				break
			}
		}
		if assigned {
			break
		}
	}
	if !assigned && len(profiles) > 0 {
		profiles[0].IsDefault = true
	}
	return profiles
}

// fileOrAliasExists handles standard executables and Windows App Execution Aliases (reparse points).
func fileOrAliasExists(path string) bool {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return false
	}
	if info, err := os.Stat(trimmed); err == nil && !info.IsDir() {
		return true
	}
	u16, err := windows.UTF16PtrFromString(trimmed)
	if err != nil {
		return false
	}
	attrs, err := windows.GetFileAttributes(u16)
	if err != nil {
		return false
	}
	return attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0
}

func findPwsh() string {
	if p, err := exec.LookPath("pwsh.exe"); err == nil && fileOrAliasExists(p) {
		return p
	}
	for _, root := range []registry.Key{registry.LOCAL_MACHINE, registry.CURRENT_USER} {
		k, err := registry.OpenKey(root, `SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\pwsh.exe`, registry.QUERY_VALUE)
		if err == nil {
			val, _, verr := k.GetStringValue("")
			_ = k.Close()
			if verr == nil && fileOrAliasExists(val) {
				return val
			}
		}
	}
	candidates := []string{
		filepath.Join(os.Getenv("ProgramFiles"), "PowerShell", "7", "pwsh.exe"),
		filepath.Join(os.Getenv("ProgramFiles"), "PowerShell", "7-preview", "pwsh.exe"),
		filepath.Join(os.Getenv("LOCALAPPDATA"), "Microsoft", "WindowsApps", "pwsh.exe"),
	}
	for _, c := range candidates {
		if fileOrAliasExists(c) {
			return c
		}
	}
	return ""
}

func findWindowsPowerShell() string {
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot != "" {
		p := filepath.Join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		if fileOrAliasExists(p) {
			return p
		}
	}
	if p, err := exec.LookPath("powershell.exe"); err == nil && fileOrAliasExists(p) {
		return p
	}
	return ""
}

func findCmd() string {
	if comspec := os.Getenv("ComSpec"); fileOrAliasExists(comspec) {
		return comspec
	}
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot != "" {
		p := filepath.Join(sysRoot, "System32", "cmd.exe")
		if fileOrAliasExists(p) {
			return p
		}
	}
	return ""
}

func findGitBash() string {
	regPaths := []struct {
		root registry.Key
		path string
	}{
		{registry.LOCAL_MACHINE, `SOFTWARE\GitForWindows`},
		{registry.CURRENT_USER, `SOFTWARE\GitForWindows`},
		{registry.LOCAL_MACHINE, `SOFTWARE\WOW6432Node\GitForWindows`},
	}
	for _, item := range regPaths {
		k, err := registry.OpenKey(item.root, item.path, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		installPath, _, verr := k.GetStringValue("InstallPath")
		_ = k.Close()
		if verr == nil && installPath != "" {
			bash := filepath.Join(installPath, "bin", "bash.exe")
			if fileOrAliasExists(bash) {
				return bash
			}
		}
	}
	candidates := []string{
		filepath.Join(os.Getenv("ProgramFiles"), "Git", "bin", "bash.exe"),
		filepath.Join(os.Getenv("ProgramFiles(x86)"), "Git", "bin", "bash.exe"),
		filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "Git", "bin", "bash.exe"),
	}
	for _, c := range candidates {
		if fileOrAliasExists(c) {
			return c
		}
	}
	return ""
}

func discoverWslProfiles() []ShellProfile {
	wslExe := filepath.Join(os.Getenv("SystemRoot"), "System32", "wsl.exe")
	if !fileOrAliasExists(wslExe) {
		if looked, err := exec.LookPath("wsl.exe"); err == nil && fileOrAliasExists(looked) {
			wslExe = looked
		} else {
			return nil
		}
	}

	k, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Lxss`, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE)
	if err != nil {
		return nil
	}
	defer k.Close()

	defaultGUID, _, _ := k.GetStringValue("DefaultDistribution")
	subkeys, err := k.ReadSubKeyNames(-1)
	if err != nil || len(subkeys) == 0 {
		return nil
	}

	type distroItem struct {
		name      string
		isDefault bool
	}
	var distros []distroItem
	for _, sub := range subkeys {
		sk, serr := registry.OpenKey(k, sub, registry.QUERY_VALUE)
		if serr != nil {
			continue
		}
		name, _, nerr := sk.GetStringValue("DistributionName")
		_ = sk.Close()
		name = strings.TrimSpace(name)
		if nerr != nil || name == "" {
			continue
		}
		// Skip internal Docker Desktop helper distributions.
		lower := strings.ToLower(name)
		if strings.HasPrefix(lower, "docker-desktop") {
			continue
		}
		distros = append(distros, distroItem{
			name:      name,
			isDefault: strings.EqualFold(sub, defaultGUID),
		})
	}

	sort.Slice(distros, func(i, j int) bool {
		if distros[i].isDefault != distros[j].isDefault {
			return distros[i].isDefault
		}
		return strings.ToLower(distros[i].name) < strings.ToLower(distros[j].name)
	})

	profiles := make([]ShellProfile, 0, len(distros))
	for _, d := range distros {
		slug := strings.ToLower(strings.ReplaceAll(d.name, " ", "-"))
		profiles = append(profiles, ShellProfile{
			ID:   "wsl:" + slug,
			Name: "WSL: " + d.name,
			Path: wslExe,
			Args: []string{"-d", d.name},
			Icon: matchWslIcon(d.name),
		})
	}
	return profiles
}

func matchWslIcon(distro string) string {
	lower := strings.ToLower(distro)
	switch {
	case strings.Contains(lower, "ubuntu"):
		return "ubuntu"
	case strings.Contains(lower, "debian"):
		return "debian"
	case strings.Contains(lower, "kali"):
		return "kali"
	case strings.Contains(lower, "alpine"):
		return "alpine"
	case strings.Contains(lower, "arch"):
		return "arch"
	case strings.Contains(lower, "fedora"):
		return "fedora"
	case strings.Contains(lower, "suse"):
		return "opensuse"
	case strings.Contains(lower, "oracle"):
		return "oracle"
	case strings.Contains(lower, "alma"):
		return "almalinux"
	case strings.Contains(lower, "rocky"):
		return "rocky"
	default:
		return "linux"
	}
}
