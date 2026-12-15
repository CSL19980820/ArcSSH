package sshbridge

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// DetectedEditor describes an installed local IDE capable of remote SSH editing via ArcSSH Bridge.
type DetectedEditor struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Installed bool   `json:"installed"`
	Path      string `json:"path,omitempty"`
}

type editorProbeSpec struct {
	id          string
	name        string
	pathNames   []string
	winPaths    func(localAppData, programFiles, userHome string) []string
	darwinPaths []string
	linuxPaths  []string
}

func knownEditorSpecs() []editorProbeSpec {
	return []editorProbeSpec{
		{
			id:        "vscode",
			name:      "VS Code",
			pathNames: []string{"code", "code.cmd"},
			winPaths: func(localAppData, programFiles, _ string) []string {
				return []string{
					filepath.Join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
					filepath.Join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"),
					filepath.Join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
					filepath.Join(programFiles, "Microsoft VS Code", "Code.exe"),
				}
			},
			darwinPaths: []string{
				"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
			},
			linuxPaths: []string{"/usr/bin/code", "/usr/local/bin/code", "/snap/bin/code"},
		},
		{
			id:        "cursor",
			name:      "Cursor",
			pathNames: []string{"cursor", "cursor.cmd"},
			winPaths: func(localAppData, programFiles, _ string) []string {
				return []string{
					filepath.Join(localAppData, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
					filepath.Join(localAppData, "Programs", "cursor", "Cursor.exe"),
					filepath.Join(programFiles, "Cursor", "Cursor.exe"),
				}
			},
			darwinPaths: []string{
				"/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
			},
			linuxPaths: []string{"/usr/bin/cursor", "/usr/local/bin/cursor"},
		},
		{
			id:        "windsurf",
			name:      "Windsurf",
			pathNames: []string{"windsurf", "windsurf.cmd"},
			winPaths: func(localAppData, programFiles, _ string) []string {
				return []string{
					filepath.Join(localAppData, "Programs", "Windsurf", "bin", "windsurf.cmd"),
					filepath.Join(localAppData, "Programs", "Windsurf", "Windsurf.exe"),
					filepath.Join(programFiles, "Windsurf", "Windsurf.exe"),
				}
			},
			darwinPaths: []string{
				"/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf",
			},
			linuxPaths: []string{"/usr/bin/windsurf", "/usr/local/bin/windsurf"},
		},
		{
			id:        "zed",
			name:      "Zed",
			pathNames: []string{"zed", "zed.exe"},
			winPaths: func(localAppData, programFiles, _ string) []string {
				return []string{
					filepath.Join(localAppData, "Programs", "Zed", "zed.exe"),
					filepath.Join(localAppData, "Zed", "zed.exe"),
					filepath.Join(programFiles, "Zed", "zed.exe"),
				}
			},
			darwinPaths: []string{
				"/Applications/Zed.app/Contents/MacOS/cli",
				"/usr/local/bin/zed",
			},
			linuxPaths: []string{"/usr/bin/zed", "/usr/local/bin/zed"},
		},
	}
}

func firstExistingFile(paths []string) string {
	for _, p := range paths {
		if strings.TrimSpace(p) == "" {
			continue
		}
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	return ""
}

// DetectInstalledEditors scans PATH and standard OS installation directories for supported remote IDEs.
func DetectInstalledEditors() []DetectedEditor {
	localAppData := os.Getenv("LOCALAPPDATA")
	programFiles := os.Getenv("ProgramFiles")
	userHome, _ := os.UserHomeDir()

	specs := knownEditorSpecs()
	out := make([]DetectedEditor, 0, len(specs))
	for _, spec := range specs {
		found := ""
		for _, bin := range spec.pathNames {
			if p, err := exec.LookPath(bin); err == nil && p != "" {
				found = p
				break
			}
		}
		if found == "" {
			switch runtime.GOOS {
			case "windows":
				if spec.winPaths != nil {
					found = firstExistingFile(spec.winPaths(localAppData, programFiles, userHome))
				}
			case "darwin":
				found = firstExistingFile(spec.darwinPaths)
			default:
				found = firstExistingFile(spec.linuxPaths)
			}
		}
		out = append(out, DetectedEditor{
			ID:        spec.id,
			Name:      spec.name,
			Installed: found != "",
			Path:      found,
		})
	}
	return out
}

// BuildEditorLaunchCommand constructs structured exec arguments (never invoked via a shell)
// to open a remote directory or file in the specified local IDE over the ArcSSH Bridge alias.
func BuildEditorLaunchCommand(editorID, editorPath, alias, remotePath string, isDir bool) (string, []string, error) {
	id := strings.ToLower(strings.TrimSpace(editorID))
	cleanRemote := path.Clean("/" + strings.TrimLeft(strings.TrimSpace(remotePath), "/"))
	if strings.ContainsAny(alias, " \t\r\n/\\") || alias == "" {
		return "", nil, fmt.Errorf("invalid bridge alias %q", alias)
	}

	resolved := strings.TrimSpace(editorPath)
	if resolved == "" {
		for _, ed := range DetectInstalledEditors() {
			if ed.ID == id && ed.Installed {
				resolved = ed.Path
				break
			}
		}
	}
	if resolved == "" {
		return "", nil, fmt.Errorf("未检测到本机已安装 %s，请先安装或确认其位于 PATH 中", editorID)
	}

	switch id {
	case "vscode", "cursor", "windsurf":
		flag := "--file-uri"
		if isDir {
			flag = "--folder-uri"
		}
		uri := fmt.Sprintf("vscode-remote://ssh-remote+%s%s", alias, cleanRemote)
		return resolved, []string{flag, uri}, nil
	case "zed":
		uri := fmt.Sprintf("ssh://%s%s", alias, cleanRemote)
		return resolved, []string{uri}, nil
	default:
		return "", nil, fmt.Errorf("不支持的本地 IDE 类型 %q", editorID)
	}
}

// LaunchEditor spawns the target local IDE detached without shell interpretation.
func LaunchEditor(editorID, editorPath, alias, remotePath string, isDir bool) error {
	bin, args, err := BuildEditorLaunchCommand(editorID, editorPath, alias, remotePath, isDir)
	if err != nil {
		return err
	}
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" && strings.HasSuffix(strings.ToLower(bin), ".cmd") {
		// .cmd shims on Windows require cmd.exe /c while keeping argv structured without shell quoting concatenation.
		cmdArgs := append([]string{"/c", bin}, args...)
		cmd = exec.Command("cmd.exe", cmdArgs...)
	} else {
		cmd = exec.Command(bin, args...)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("启动 %s 失败: %w", editorID, err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// ParseOsc7337Payload parses a remote terminal OSC 7337 payload (e.g. `open;vscode;/opt/app` or JSON)
// so remote shell helpers like `code .` or `zed .` can trigger local IDE launch.
func ParseOsc7337Payload(raw string) (editorID, remotePath string, isDir bool, err error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", false, errors.New("empty OSC 7337 payload")
	}
	parts := strings.SplitN(trimmed, ";", 4)
	if len(parts) < 3 {
		return "", "", false, fmt.Errorf("malformed OSC 7337 payload %q", trimmed)
	}
	editorID = strings.ToLower(strings.TrimSpace(parts[1]))
	remotePath = strings.TrimSpace(parts[2])
	isDir = true
	if len(parts) >= 4 && strings.EqualFold(strings.TrimSpace(parts[3]), "file") {
		isDir = false
	}
	if !strings.HasPrefix(remotePath, "/") {
		return "", "", false, fmt.Errorf("OSC 7337 path must be absolute: %q", remotePath)
	}
	return editorID, path.Clean(remotePath), isDir, nil
}
