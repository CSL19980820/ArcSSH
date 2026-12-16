package piagent

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

func roots() []string {
	exe, _ := os.Executable()
	cwd, _ := os.Getwd()
	return []string{filepath.Dir(exe), cwd, filepath.Dir(cwd), filepath.Dir(filepath.Dir(cwd))}
}

func file(p string) bool {
	v, err := os.Stat(p)
	return err == nil && v.Mode().IsRegular()
}

func isExecutableFile(p string) bool {
	v, err := os.Stat(p)
	if err != nil || !v.Mode().IsRegular() {
		return false
	}
	if runtime.GOOS == "windows" {
		ext := strings.ToLower(filepath.Ext(p))
		return ext == ".exe" || ext == ".cmd" || ext == ".bat"
	}
	return v.Mode().Perm()&0111 != 0
}

func mcpBinaryName() string {
	if runtime.GOOS == "windows" {
		return "arcssh-mcp.exe"
	}
	return "arcssh-mcp"
}

func nodeBinaryName() string {
	if runtime.GOOS == "windows" {
		return "node.exe"
	}
	return "node"
}

func Binary() string {
	name := mcpBinaryName()
	for _, base := range roots() {
		p := filepath.Join(base, name)
		if file(p) {
			return p
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		stable := filepath.Join(home, ".arcssh", "bin", name)
		if file(stable) {
			return stable
		}
	}
	return filepath.Join(roots()[0], name)
}

// extraSearchDirs returns common user/global CLI install locations beyond $PATH
// so GUI desktop launches reliably discover installed AI agent CLIs.
func extraSearchDirs() []string {
	var dirs []string
	seen := map[string]bool{}
	add := func(d string) {
		d = strings.TrimSpace(d)
		if d == "" {
			return
		}
		clean := filepath.Clean(d)
		key := clean
		if runtime.GOOS == "windows" {
			key = strings.ToLower(clean)
		}
		if seen[key] {
			return
		}
		seen[key] = true
		dirs = append(dirs, clean)
	}

	home, _ := os.UserHomeDir()
	if runtime.GOOS == "windows" {
		if appData := os.Getenv("APPDATA"); appData != "" {
			add(filepath.Join(appData, "npm"))
			add(filepath.Join(appData, "pnpm"))
		}
		if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
			add(filepath.Join(localAppData, "pnpm"))
			add(filepath.Join(localAppData, "Volta", "bin"))
			add(filepath.Join(localAppData, "Programs", "nodejs"))
			add(filepath.Join(localAppData, "Programs", "antigravity"))
			add(filepath.Join(localAppData, "Microsoft", "WinGet", "Links"))
			add(filepath.Join(localAppData, "fnm_multishells"))
		}
		if nvm := os.Getenv("NVM_SYMLINK"); nvm != "" {
			add(nvm)
		}
		if nvmHome := os.Getenv("NVM_HOME"); nvmHome != "" {
			add(nvmHome)
		}
		if pf := os.Getenv("ProgramFiles"); pf != "" {
			add(filepath.Join(pf, "nodejs"))
		}
		if home != "" {
			add(filepath.Join(home, ".local", "bin"))
			add(filepath.Join(home, ".volta", "bin"))
			add(filepath.Join(home, ".bun", "bin"))
			add(filepath.Join(home, ".cargo", "bin"))
			add(filepath.Join(home, ".opencode", "bin"))
			add(filepath.Join(home, "scoop", "shims"))
			add(filepath.Join(home, ".npm-global", "bin"))
		}
		return dirs
	}

	add("/opt/homebrew/bin")
	add("/usr/local/bin")
	add("/usr/bin")
	if home != "" {
		add(filepath.Join(home, ".local", "bin"))
		add(filepath.Join(home, ".npm-global", "bin"))
		add(filepath.Join(home, ".pnpm-global", "bin"))
		add(filepath.Join(home, ".local", "share", "pnpm"))
		add(filepath.Join(home, ".volta", "bin"))
		add(filepath.Join(home, ".bun", "bin"))
		add(filepath.Join(home, ".cargo", "bin"))
		add(filepath.Join(home, ".opencode", "bin"))
		add(filepath.Join(home, ".antigravity", "bin"))
		if found, _ := filepath.Glob(filepath.Join(home, ".nvm", "versions", "node", "*", "bin")); len(found) > 0 {
			sort.Strings(found)
			for i := len(found) - 1; i >= 0; i-- {
				add(found[i])
			}
		}
		if found, _ := filepath.Glob(filepath.Join(home, ".fnm", "node-versions", "*", "installation", "bin")); len(found) > 0 {
			sort.Strings(found)
			for i := len(found) - 1; i >= 0; i-- {
				add(found[i])
			}
		}
	}
	return dirs
}

func lookUpCommand(names ...string) string {
	for _, name := range names {
		if p, err := exec.LookPath(name); err == nil && isExecutableFile(p) {
			return p
		}
	}
	for _, dir := range extraSearchDirs() {
		for _, name := range names {
			p := filepath.Join(dir, name)
			if isExecutableFile(p) {
				return p
			}
		}
	}
	return ""
}

func commandCandidates(base string) []string {
	if runtime.GOOS == "windows" {
		return []string{base + ".exe", base + ".cmd", base + ".bat"}
	}
	return []string{base}
}

func lookUpAnyCommand(bases ...string) string {
	for _, b := range bases {
		b = strings.TrimSpace(b)
		if b == "" {
			continue
		}
		if p := lookUpCommand(commandCandidates(b)...); p != "" {
			return p
		}
	}
	return ""
}

func node(dir string) string {
	bin := nodeBinaryName()
	if dir != "" {
		p := filepath.Join(dir, bin)
		if file(p) {
			return p
		}
	}
	if p, err := exec.LookPath(bin); err == nil && file(p) {
		return p
	}
	for _, extra := range extraSearchDirs() {
		p := filepath.Join(extra, bin)
		if file(p) {
			return p
		}
	}
	return ""
}

func probeVersionOutput(exe string, args ...string) string {
	if exe == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, args...)
	hideWindow(cmd)
	out, err := cmd.CombinedOutput()
	if len(out) == 0 && err != nil {
		return ""
	}
	raw := strings.ReplaceAll(string(out), "\r\n", "\n")
	raw = strings.ReplaceAll(raw, "\r", "\n")
	for _, line := range strings.Split(raw, "\n") {
		s := strings.TrimSpace(line)
		if s == "" {
			continue
		}
		lower := strings.ToLower(s)
		if strings.HasPrefix(lower, "(node:") || strings.HasPrefix(lower, "warning:") || strings.HasPrefix(lower, "npm warn") {
			continue
		}
		if len(s) > 64 {
			s = s[:64]
		}
		return s
	}
	return ""
}

func probeHelpContains(exe string, helpArgs []string, needle string) bool {
	if exe == "" || needle == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, helpArgs...)
	hideWindow(cmd)
	out, _ := cmd.CombinedOutput()
	return strings.Contains(strings.ToLower(string(out)), strings.ToLower(needle))
}

type knownAgentSpec struct {
	id                string
	name              string
	command           string
	altCommands       []string
	adapterCommands   []string
	npxPackage        string
	nativeArgs        []string
	altNativeArgs     []string
	helpFlagCheck     string
	npmPkg            string
	brewPkg           string
	loginCmd          string
	hintPrefix        string
	recommendedModels []model.PiModelInfo
}

var knownAgentSpecs = []knownAgentSpec{
	{
		id:              "codex",
		name:            "OpenAI Codex CLI",
		command:         "codex",
		adapterCommands: []string{"codex-acp"},
		npxPackage:      "@zed-industries/codex-acp",
		npmPkg:          "@openai/codex",
		loginCmd:        "codex login",
		hintPrefix:      "OpenAI 官方编程 CLI（通过 codex-acp 适配器接入 ACP）",
		recommendedModels: []model.PiModelInfo{
			{ID: "gpt-5.4", DisplayName: "GPT-5.4", Provider: "openai", ThinkingLevels: []string{"low", "medium", "high", "xhigh"}},
			{ID: "gpt-5.3-codex", DisplayName: "GPT-5.3 Codex", Provider: "openai", ThinkingLevels: []string{"low", "medium", "high", "xhigh"}},
			{ID: "gpt-5.2-codex", DisplayName: "GPT-5.2 Codex", Provider: "openai", ThinkingLevels: []string{"low", "medium", "high", "xhigh"}},
			{ID: "o3", DisplayName: "o3", Provider: "openai", ThinkingLevels: []string{"low", "medium", "high"}},
			{ID: "gpt-4.1", DisplayName: "GPT-4.1", Provider: "openai"},
		},
	},
	{
		id:          "agy",
		name:        "Antigravity CLI",
		command:     "agy",
		altCommands: []string{"antigravity", "antigravity-acp"},
		nativeArgs:  []string{"acp", "--stdio"},
		loginCmd:    "agy acp --login",
		hintPrefix:  "Antigravity 官方 CLI（原生支持 ACP stdio 协议）",
		// 仅保留作安装引导元信息；实时可用模型严禁回退至此清单。
		recommendedModels: []model.PiModelInfo{
			{ID: "gemini-2.5-pro", DisplayName: "Gemini 2.5 Pro", Provider: "google", ThinkingLevels: []string{"low", "medium", "high"}},
			{ID: "gemini-2.5-flash", DisplayName: "Gemini 2.5 Flash", Provider: "google", ThinkingLevels: []string{"off", "low", "medium", "high"}},
			{ID: "claude-sonnet-4-5", DisplayName: "Claude Sonnet 4.5", Provider: "anthropic", ThinkingLevels: []string{"off", "low", "medium", "high"}},
			{ID: "claude-opus-4-5", DisplayName: "Claude Opus 4.5", Provider: "anthropic", ThinkingLevels: []string{"low", "medium", "high"}},
		},
	},
	{
		id:              "claude",
		name:            "Claude Code CLI",
		command:         "claude",
		adapterCommands: []string{"claude-agent-acp", "claude-code-acp"},
		npxPackage:      "@zed-industries/claude-code-acp",
		npmPkg:          "@anthropic-ai/claude-code",
		loginCmd:        "claude login",
		hintPrefix:      "Anthropic 官方编程 CLI（通过 claude-code-acp 适配器接入 ACP）",
		recommendedModels: []model.PiModelInfo{
			{ID: "claude-sonnet-4-6", DisplayName: "Claude Sonnet 4.6", Provider: "anthropic", ThinkingLevels: []string{"off", "low", "medium", "high"}},
			{ID: "claude-opus-4-6", DisplayName: "Claude Opus 4.6", Provider: "anthropic", ThinkingLevels: []string{"low", "medium", "high", "max"}},
			{ID: "claude-haiku-4-5", DisplayName: "Claude Haiku 4.5", Provider: "anthropic"},
			{ID: "sonnet", DisplayName: "Sonnet (别名)", Provider: "anthropic"},
			{ID: "opus", DisplayName: "Opus (别名)", Provider: "anthropic"},
		},
	},
	{
		id:            "gemini",
		name:          "Gemini CLI",
		command:       "gemini",
		nativeArgs:    []string{"--acp"},
		altNativeArgs: []string{"--experimental-acp"},
		helpFlagCheck: "--acp",
		npmPkg:        "@google/gemini-cli",
		loginCmd:      "gemini",
		hintPrefix:    "Google 官方终端 CLI（原生支持 ACP 协议）",
		recommendedModels: []model.PiModelInfo{
			{ID: "gemini-2.5-pro", DisplayName: "Gemini 2.5 Pro", Provider: "google", ThinkingLevels: []string{"low", "medium", "high"}},
			{ID: "gemini-2.5-flash", DisplayName: "Gemini 2.5 Flash", Provider: "google", ThinkingLevels: []string{"off", "low", "medium", "high"}},
		},
	},
	{
		id:         "opencode",
		name:       "OpenCode CLI",
		command:    "opencode",
		nativeArgs: []string{"acp"},
		npmPkg:     "opencode-ai",
		brewPkg:    "opencode",
		hintPrefix: "开源多模型终端代理（原生支持 opencode acp）",
	},
	{
		id:              "kiro",
		name:            "Kiro CLI",
		command:         "kiro-cli",
		adapterCommands: []string{"kiro-cli-acp"},
		nativeArgs:      []string{"acp"},
		hintPrefix:      "AWS Kiro 终端代理（原生支持 kiro-cli acp）",
	},
	{
		id:            "qwen",
		name:          "Qwen Code CLI",
		command:       "qwen",
		nativeArgs:    []string{"--acp"},
		altNativeArgs: []string{"--experimental-acp"},
		helpFlagCheck: "--acp",
		npmPkg:        "@qwen-code/qwen-code",
		hintPrefix:    "通义千问终端代理（支持 ACP 协议接入）",
	},
}

func lookupSpecByDriver(driver storedDriver) (knownAgentSpec, bool) {
	id := strings.ToLower(strings.TrimSpace(driver.ID))
	for _, spec := range knownAgentSpecs {
		if spec.id == id {
			return spec, true
		}
	}
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(strings.TrimSpace(driver.Command)), filepath.Ext(strings.TrimSpace(driver.Command))))
	argsJoined := strings.ToLower(strings.Join(driver.Args, " "))
	for _, spec := range knownAgentSpecs {
		if base == spec.command || slices.Contains(spec.altCommands, base) || slices.Contains(spec.adapterCommands, base) {
			return spec, true
		}
		if spec.npxPackage != "" && strings.Contains(argsJoined, strings.ToLower(spec.npxPackage)) {
			return spec, true
		}
		if strings.HasPrefix(id, spec.id+"-") {
			return spec, true
		}
	}
	return knownAgentSpec{}, false
}

func buildInstallCmd(spec knownAgentSpec, hasPnpm, hasNpm, hasBrew, hasWinget bool) (cmd, hint string) {
	if spec.brewPkg != "" && hasBrew && runtime.GOOS != "windows" {
		return "brew install " + spec.brewPkg, spec.hintPrefix
	}
	if spec.npmPkg != "" {
		if hasPnpm {
			return "pnpm add -g " + spec.npmPkg, spec.hintPrefix
		}
		if hasNpm {
			return "npm install -g " + spec.npmPkg, spec.hintPrefix
		}
		if runtime.GOOS == "windows" && hasWinget {
			return "winget install OpenJS.NodeJS.LTS && npm install -g " + spec.npmPkg, "本机尚未安装 Node.js，请先安装 Node.js LTS 后再全局安装 " + spec.name
		}
		if hasBrew {
			return "brew install node && npm install -g " + spec.npmPkg, "本机尚未安装 Node.js，请先通过 Homebrew 安装 Node.js 后再安装 " + spec.name
		}
		return "npm install -g " + spec.npmPkg, "请先安装 Node.js 20+（https://nodejs.org）后执行全局安装命令"
	}
	return "", spec.hintPrefix
}

func resolveNpxCommand() string {
	if p := lookUpCommand(commandCandidates("npx")...); p != "" {
		return p
	}
	if n := node(""); n != "" {
		dir := filepath.Dir(n)
		for _, cand := range commandCandidates("npx") {
			p := filepath.Join(dir, cand)
			if isExecutableFile(p) {
				return p
			}
		}
	}
	return ""
}

// DetectEnvironment scans the local machine (without bundling any runtime) for
// Node/package managers and installed ACP-capable AI agent CLIs.
func DetectEnvironment(_ string) model.AgentEnvironmentCheck {
	nodePath := node("")
	npmPath := lookUpCommand(commandCandidates("npm")...)
	pnpmPath := lookUpCommand(commandCandidates("pnpm")...)
	npxPath := resolveNpxCommand()
	brewPath := lookUpCommand(commandCandidates("brew")...)
	wingetPath := ""
	if runtime.GOOS == "windows" {
		wingetPath = lookUpCommand("winget.exe", "winget")
	}

	env := model.AgentEnvironmentCheck{
		HasNode:       nodePath != "",
		HasNpm:        npmPath != "",
		HasPnpm:       pnpmPath != "",
		HasBrew:       brewPath != "",
		HasWinget:     wingetPath != "",
		DetectedTools: make([]model.AgentDetectedTool, len(knownAgentSpecs)),
	}
	if nodePath != "" {
		env.NodeVersion = probeVersionOutput(nodePath, "-v")
	}

	var wg sync.WaitGroup
	for i, spec := range knownAgentSpecs {
		wg.Add(1)
		go func(idx int, s knownAgentSpec) {
			defer wg.Done()
			installCmd, installHint := buildInstallCmd(s, env.HasPnpm, env.HasNpm, env.HasBrew, env.HasWinget)
			item := model.AgentDetectedTool{
				ID:                s.id,
				Name:              s.name,
				Protocol:          "acp-stdio",
				Command:           s.command,
				LoginCmd:          s.loginCmd,
				RecommendedModels: slices.Clone(s.recommendedModels),
				Installed:         false,
				InstallHint:       installHint,
				InstallCmd:        installCmd,
			}

			mainPath := lookUpAnyCommand(append([]string{s.command}, s.altCommands...)...)
			adapterPath := lookUpAnyCommand(s.adapterCommands...)

			if mainPath != "" {
				item.Installed = true
				item.ResolvedPath = mainPath
				item.Version = probeVersionOutput(mainPath, "--version")
			}

			switch {
			case adapterPath != "":
				// Dedicated ACP adapter executable (e.g. codex-acp / claude-agent-acp / kiro-cli-acp).
				item.Installed = true
				if item.ResolvedPath == "" {
					item.ResolvedPath = adapterPath
				}
				if item.Version == "" {
					item.Version = probeVersionOutput(adapterPath, "--version")
				}
				item.AcpCommand = adapterPath
				item.AcpArgs = []string{}
				item.AdapterKind = "adapter"
				item.AcpReady = true
			case len(s.nativeArgs) > 0 && mainPath != "":
				// Native ACP subcommand or flag (e.g. agy acp --stdio, opencode acp, gemini --acp).
				args := slices.Clone(s.nativeArgs)
				if s.helpFlagCheck != "" && len(s.altNativeArgs) > 0 {
					if !probeHelpContains(mainPath, []string{"--help"}, s.helpFlagCheck) {
						args = slices.Clone(s.altNativeArgs)
					}
				}
				item.AcpCommand = mainPath
				item.AcpArgs = args
				item.AdapterKind = "native"
				item.AcpReady = true
			case s.npxPackage != "" && item.Installed:
				// CLI requires official Zed ACP bridge via npx (e.g. codex -> npx -y @zed-industries/codex-acp).
				item.AdapterKind = "npx"
				if npxPath != "" {
					item.AcpCommand = npxPath
					item.AcpArgs = []string{"-y", s.npxPackage}
					item.AcpReady = true
				} else {
					item.NeedsNode = true
					item.AcpReady = false
				}
			}

			env.DetectedTools[idx] = item
		}(i, spec)
	}
	wg.Wait()
	return env
}

// RecommendInstallCommand returns the OS-tailored install command for a known agent ID.
func RecommendInstallCommand(toolID string, env model.AgentEnvironmentCheck) (string, string, error) {
	id := strings.ToLower(strings.TrimSpace(toolID))
	if id == "" && len(env.DetectedTools) > 0 {
		id = env.DetectedTools[0].ID
	}
	for _, t := range env.DetectedTools {
		if strings.EqualFold(t.ID, id) {
			return t.InstallCmd, t.InstallHint, nil
		}
	}
	return "", "", fmt.Errorf("unknown agent tool %q", toolID)
}

// ResolveExecutable resolves any configured CLI command (bare name or absolute path)
// across $PATH and extraSearchDirs without bundling binaries.
func ResolveExecutable(command string) (string, error) {
	cmd := strings.TrimSpace(command)
	if cmd == "" {
		return "", errors.New("agent driver command is required")
	}
	if filepath.IsAbs(cmd) || strings.ContainsAny(cmd, `/\`) {
		abs, err := filepath.Abs(cmd)
		if err != nil {
			return "", err
		}
		if !file(abs) {
			return "", fmt.Errorf("agent executable not found: %s", abs)
		}
		return abs, nil
	}
	if p := lookUpCommand(commandCandidates(cmd)...); p != "" {
		return p, nil
	}
	return "", fmt.Errorf("agent command %q not found on PATH", cmd)
}

// Resolve checks availability for a custom command path or the first ready ACP CLI on this host.
func Resolve(custom string) (model.PiStatus, error) {
	if trimmed := strings.TrimSpace(custom); trimmed != "" {
		exe, err := ResolveExecutable(trimmed)
		if err != nil {
			return model.PiStatus{Source: "missing", Error: err.Error()}, nil
		}
		return model.PiStatus{
			Available:    true,
			Source:       "custom",
			ResolvedPath: exe,
			Version:      probeVersionOutput(exe, "--version"),
		}, nil
	}
	env := DetectEnvironment("")
	for _, tool := range env.DetectedTools {
		if tool.Installed && tool.AcpReady {
			return model.PiStatus{
				Available:    true,
				Source:       "path",
				ResolvedPath: tool.AcpCommand,
				Version:      tool.Version,
			}, nil
		}
	}
	return model.PiStatus{Source: "missing", Error: "未检测到可用的 ACP CLI，请先一键识别或添加驱动"}, nil
}
