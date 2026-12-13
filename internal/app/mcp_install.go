package app

import (
	"arcssh/internal/model"
	"arcssh/internal/paths"
	"arcssh/internal/piagent"
	"arcssh/internal/store"
	"arcssh/internal/version"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
)

func mcpBinaryName() string {
	if runtime.GOOS == "windows" {
		return "arcssh-mcp.exe"
	}
	return "arcssh-mcp"
}

func stableMcpBinaryPath() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return filepath.Join(home, ".arcssh", "bin", mcpBinaryName())
}

func isRegularFile(p string) bool {
	if strings.TrimSpace(p) == "" {
		return false
	}
	info, err := os.Stat(p)
	return err == nil && info.Mode().IsRegular()
}

func dirOrFileExists(p string) bool {
	if strings.TrimSpace(p) == "" {
		return false
	}
	_, err := os.Stat(p)
	return err == nil
}

func stableMcpBinaryStatus() (string, bool) {
	p := stableMcpBinaryPath()
	return p, isRegularFile(p)
}

func sameCanonicalPath(a, b string) bool {
	ca, errA := filepath.Abs(filepath.Clean(a))
	cb, errB := filepath.Abs(filepath.Clean(b))
	if errA != nil || errB != nil {
		return false
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// InstallMcpBinary copies the bundled arcssh-mcp executable to the stable user path
// (~/.arcssh/bin/arcssh-mcp[.exe]) so AI client configurations survive app upgrades.
func (a *App) InstallMcpBinary() (model.McpBinaryInstallResult, error) {
	target := stableMcpBinaryPath()
	if target == "" {
		return model.McpBinaryInstallResult{}, errors.New("无法解析当前用户主目录")
	}
	src := piagent.Binary()
	if !isRegularFile(src) {
		return model.McpBinaryInstallResult{}, fmt.Errorf("未找到 arcssh-mcp 可执行文件（已检查 %s），请先通过标准安装包安装或重新构建", src)
	}
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return model.McpBinaryInstallResult{}, fmt.Errorf("创建安装目录失败: %w", err)
	}
	if sameCanonicalPath(src, target) {
		return model.McpBinaryInstallResult{
			SourcePath: src,
			TargetPath: target,
			Version:    version.Version,
			Message:    "arcssh-mcp 已位于稳定路径",
		}, nil
	}
	srcBytes, err := os.ReadFile(src)
	if err != nil {
		return model.McpBinaryInstallResult{}, fmt.Errorf("读取源程序失败: %w", err)
	}
	if existing, err := os.ReadFile(target); err == nil && bytes.Equal(existing, srcBytes) {
		if runtime.GOOS != "windows" {
			_ = os.Chmod(target, 0755)
		}
		return model.McpBinaryInstallResult{
			SourcePath: src,
			TargetPath: target,
			Version:    version.Version,
			Message:    "稳定路径中的 arcssh-mcp 已是最新版本",
		}, nil
	}
	if err := store.WriteAtomic(target, srcBytes); err != nil {
		return model.McpBinaryInstallResult{}, fmt.Errorf("同步 arcssh-mcp 到稳定路径失败（若正被 AI 客户端占用请先关闭客户端后重试）: %w", err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(target, 0755); err != nil {
			return model.McpBinaryInstallResult{}, fmt.Errorf("设置可执行权限失败: %w", err)
		}
	}
	return model.McpBinaryInstallResult{
		SourcePath: src,
		TargetPath: target,
		Version:    version.Version,
		Message:    "已将 arcssh-mcp 同步至稳定路径",
	}, nil
}

type clientTargetSpec struct {
	id                 string
	name               string
	format             string // "json" | "toml"
	supportedTransport []string
	configPath         func(home string) string
	detectPaths        func(home, cfgPath string) []string
}

func osAppDataDir(home string) string {
	if runtime.GOOS == "windows" {
		if v := strings.TrimSpace(os.Getenv("APPDATA")); v != "" {
			return v
		}
		return filepath.Join(home, "AppData", "Roaming")
	}
	if runtime.GOOS == "darwin" {
		return filepath.Join(home, "Library", "Application Support")
	}
	if v := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); v != "" {
		return v
	}
	return filepath.Join(home, ".config")
}

func xdgConfigDir(home string) string {
	if v := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); v != "" {
		return v
	}
	return filepath.Join(home, ".config")
}

func clientSpecs() []clientTargetSpec {
	return []clientTargetSpec{
		{
			id:                 "claude-code",
			name:               "Claude Code",
			format:             "json",
			supportedTransport: []string{"stdio", "http"},
			configPath:         func(home string) string { return filepath.Join(home, ".claude.json") },
			detectPaths: func(home, cfg string) []string {
				return []string{cfg, filepath.Join(home, ".claude")}
			},
		},
		{
			id:                 "claude-desktop",
			name:               "Claude Desktop",
			format:             "json",
			supportedTransport: []string{"stdio"},
			configPath: func(home string) string {
				return filepath.Join(osAppDataDir(home), "Claude", "claude_desktop_config.json")
			},
			detectPaths: func(home, cfg string) []string {
				return []string{cfg, filepath.Dir(cfg)}
			},
		},
		{
			id:                 "cursor",
			name:               "Cursor",
			format:             "json",
			supportedTransport: []string{"stdio", "http"},
			configPath:         func(home string) string { return filepath.Join(home, ".cursor", "mcp.json") },
			detectPaths: func(home, cfg string) []string {
				return []string{cfg, filepath.Dir(cfg)}
			},
		},
		{
			id:                 "windsurf",
			name:               "Windsurf",
			format:             "json",
			supportedTransport: []string{"stdio", "http"},
			configPath: func(home string) string {
				return filepath.Join(home, ".codeium", "windsurf", "mcp_config.json")
			},
			detectPaths: func(home, cfg string) []string {
				return []string{cfg, filepath.Dir(cfg)}
			},
		},
		{
			id:                 "vscode",
			name:               "VS Code",
			format:             "json",
			supportedTransport: []string{"stdio", "http"},
			configPath: func(home string) string {
				return filepath.Join(osAppDataDir(home), "Code", "User", "mcp.json")
			},
			detectPaths: func(home, cfg string) []string {
				return []string{cfg, filepath.Dir(cfg)}
			},
		},
		{
			id:                 "codex",
			name:               "Codex",
			format:             "toml",
			supportedTransport: []string{"stdio"},
			configPath:         func(home string) string { return filepath.Join(home, ".codex", "config.toml") },
			detectPaths: func(home, cfg string) []string {
				return []string{cfg, filepath.Dir(cfg)}
			},
		},
		{
			id:                 "antigravity",
			name:               "Antigravity",
			format:             "json",
			supportedTransport: []string{"stdio", "http"},
			configPath: func(home string) string {
				return filepath.Join(home, ".gemini", "antigravity", "mcp_config.json")
			},
			detectPaths: func(home, cfg string) []string {
				return []string{cfg, filepath.Dir(cfg)}
			},
		},
		{
			id:                 "opencode",
			name:               "OpenCode",
			format:             "json",
			supportedTransport: []string{"stdio", "http"},
			configPath: func(home string) string {
				return filepath.Join(xdgConfigDir(home), "opencode", "opencode.json")
			},
			detectPaths: func(home, cfg string) []string {
				return []string{cfg, filepath.Dir(cfg)}
			},
		},
	}
}

func findClientSpec(clientID string) (clientTargetSpec, error) {
	id := strings.ToLower(strings.TrimSpace(clientID))
	for _, spec := range clientSpecs() {
		if spec.id == id {
			return spec, nil
		}
	}
	return clientTargetSpec{}, fmt.Errorf("不支持的客户端类型 %q", clientID)
}

func clientRootContainerKey(clientID string) string {
	switch clientID {
	case "vscode":
		return "servers"
	case "opencode":
		return "mcp"
	default:
		return "mcpServers"
	}
}

func isClientConfigured(spec clientTargetSpec, cfgPath string) bool {
	data, err := os.ReadFile(cfgPath)
	if err != nil {
		return false
	}
	if spec.format == "toml" {
		for _, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "[mcp_servers.arcssh]" {
				return true
			}
		}
		return false
	}
	var root map[string]any
	if json.Unmarshal(data, &root) != nil {
		return false
	}
	containerKey := clientRootContainerKey(spec.id)
	container, ok := root[containerKey].(map[string]any)
	if !ok {
		return false
	}
	_, exists := container["arcssh"]
	return exists
}

// ListMcpClientTargets detects popular AI clients installed on this machine and
// reports whether ArcSSH MCP is already configured in each client's config file.
func (a *App) ListMcpClientTargets() ([]model.McpClientTarget, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return []model.McpClientTarget{}, nil
	}
	specs := clientSpecs()
	out := make([]model.McpClientTarget, 0, len(specs))
	for _, spec := range specs {
		cfgPath := spec.configPath(home)
		detected := false
		for _, probe := range spec.detectPaths(home, cfgPath) {
			if dirOrFileExists(probe) {
				detected = true
				break
			}
		}
		out = append(out, model.McpClientTarget{
			ID:                 spec.id,
			Name:               spec.name,
			Format:             spec.format,
			ConfigPath:         cfgPath,
			Detected:           detected,
			Configured:         isClientConfigured(spec, cfgPath),
			SupportedTransport: slices.Clone(spec.supportedTransport),
		})
	}
	return out, nil
}

func (a *App) preferredMcpBinary() string {
	if stablePath, ok := stableMcpBinaryStatus(); ok {
		return stablePath
	}
	return piagent.Binary()
}

func (a *App) needsExplicitDataDirEnv() bool {
	return a.dataDirMode != "" && a.dataDirMode != paths.ModeStandard
}

func (a *App) effectiveHTTPEndpointAndToken() (endpoint, token string) {
	status, _ := a.GetMcpStatus()
	token = status.HTTPToken
	if status.HTTPEndpoint != "" {
		return status.HTTPEndpoint, token
	}
	p := a.engine.Policy.Get()
	host := p.HTTP.Host
	if host == "" {
		host = "127.0.0.1"
	}
	port := p.HTTP.Port
	if port == 0 {
		port = 18930
	}
	httpPath := p.HTTP.Path
	if httpPath == "" {
		httpPath = "/mcp"
	}
	return "http://" + net.JoinHostPort(host, strconv.Itoa(port)) + httpPath, token
}

func (a *App) buildJSONClientEntry(clientID, transport string) (entry map[string]any, needsVSCodeInput bool) {
	binPath := a.preferredMcpBinary()
	includeDataDir := a.needsExplicitDataDirEnv()
	if transport == "stdio" {
		switch clientID {
		case "vscode":
			entry = map[string]any{
				"type":    "stdio",
				"command": binPath,
			}
			if includeDataDir {
				entry["env"] = map[string]any{"ARCSSH_DATA_DIR": a.dataDir}
			}
		case "opencode":
			entry = map[string]any{
				"type":    "local",
				"command": []string{binPath},
				"enabled": true,
			}
			if includeDataDir {
				entry["environment"] = map[string]any{"ARCSSH_DATA_DIR": a.dataDir}
			}
		default:
			entry = map[string]any{
				"command": binPath,
			}
			if includeDataDir {
				entry["env"] = map[string]any{"ARCSSH_DATA_DIR": a.dataDir}
			}
		}
		return entry, false
	}

	endpoint, token := a.effectiveHTTPEndpointAndToken()
	switch clientID {
	case "claude-code":
		return map[string]any{
			"type": "http",
			"url":  endpoint,
			"headers": map[string]any{
				"Authorization": "Bearer ${ARCSSH_MCP_TOKEN}",
			},
		}, false
	case "cursor":
		return map[string]any{
			"url": endpoint,
			"headers": map[string]any{
				"Authorization": "Bearer ${env:ARCSSH_MCP_TOKEN}",
			},
		}, false
	case "windsurf":
		return map[string]any{
			"serverUrl": endpoint,
			"headers": map[string]any{
				"Authorization": "Bearer ${env:ARCSSH_MCP_TOKEN}",
			},
		}, false
	case "vscode":
		return map[string]any{
			"type": "http",
			"url":  endpoint,
			"headers": map[string]any{
				"Authorization": "Bearer ${input:arcssh-mcp-token}",
			},
		}, true
	case "opencode":
		return map[string]any{
			"type":    "remote",
			"url":     endpoint,
			"enabled": true,
			"headers": map[string]any{
				"Authorization": "Bearer {env:ARCSSH_MCP_TOKEN}",
			},
		}, false
	case "antigravity":
		if token == "" {
			token = "<ARCSSH_MCP_TOKEN>"
		}
		return map[string]any{
			"serverUrl": endpoint,
			"headers": map[string]any{
				"Authorization": "Bearer " + token,
			},
		}, false
	default:
		return map[string]any{
			"url": endpoint,
			"headers": map[string]any{
				"Authorization": "Bearer ${ARCSSH_MCP_TOKEN}",
			},
		}, false
	}
}

func quoteTOMLString(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '"':
			b.WriteString(`\"`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func (a *App) buildCodexTOMLSnippet() string {
	var b strings.Builder
	b.WriteString("[mcp_servers.arcssh]\n")
	b.WriteString("command = " + quoteTOMLString(a.preferredMcpBinary()) + "\n")
	if a.needsExplicitDataDirEnv() {
		b.WriteString("\n[mcp_servers.arcssh.env]\n")
		b.WriteString("ARCSSH_DATA_DIR = " + quoteTOMLString(a.dataDir) + "\n")
	}
	return b.String()
}

func mergeCodexTOML(before, snippet string) string {
	normalized := strings.ReplaceAll(before, "\r\n", "\n")
	if strings.TrimSpace(normalized) == "" {
		return snippet
	}
	lines := strings.Split(normalized, "\n")
	var out []string
	skipping := false
	replaced := false
	snippetLines := strings.Split(strings.TrimRight(snippet, "\n"), "\n")

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
			if trimmed == "[mcp_servers.arcssh]" || trimmed == "[mcp_servers.arcssh.env]" {
				if !replaced {
					out = append(out, snippetLines...)
					replaced = true
				}
				skipping = true
				continue
			}
			skipping = false
		}
		if !skipping {
			out = append(out, line)
		}
	}
	if !replaced {
		for len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
			out = out[:len(out)-1]
		}
		if len(out) > 0 {
			out = append(out, "")
		}
		out = append(out, snippetLines...)
	}
	return strings.TrimRight(strings.Join(out, "\n"), "\n") + "\n"
}

func ensureVSCodeInput(root map[string]any) {
	const inputID = "arcssh-mcp-token"
	var inputs []any
	if raw, ok := root["inputs"]; ok && raw != nil {
		if arr, ok := raw.([]any); ok {
			inputs = arr
		}
	}
	for _, item := range inputs {
		if m, ok := item.(map[string]any); ok && m["id"] == inputID {
			return
		}
	}
	inputs = append(inputs, map[string]any{
		"id":          inputID,
		"type":        "promptString",
		"description": "ArcSSH MCP HTTP Bearer Token",
		"password":    true,
	})
	root["inputs"] = inputs
}

func (a *App) renderClientConfigMerge(clientID, transport string) (model.McpClientWritePreview, error) {
	spec, err := findClientSpec(clientID)
	if err != nil {
		return model.McpClientWritePreview{}, err
	}
	transport = strings.ToLower(strings.TrimSpace(transport))
	if transport == "" {
		transport = "stdio"
	}
	if !slices.Contains(spec.supportedTransport, transport) {
		return model.McpClientWritePreview{}, fmt.Errorf("%s 不支持 %s 传输模式", spec.name, transport)
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return model.McpClientWritePreview{}, errors.New("无法解析当前用户主目录")
	}
	cfgPath := spec.configPath(home)
	rawBefore, readErr := os.ReadFile(cfgPath)
	exists := readErr == nil
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		return model.McpClientWritePreview{}, fmt.Errorf("读取配置文件 %s 失败: %w", cfgPath, readErr)
	}
	before := string(rawBefore)

	if spec.format == "toml" {
		snippet := a.buildCodexTOMLSnippet()
		after := mergeCodexTOML(before, snippet)
		return model.McpClientWritePreview{
			ClientID:   spec.id,
			ClientName: spec.name,
			Transport:  transport,
			ConfigPath: cfgPath,
			Exists:     exists,
			Format:     spec.format,
			Before:     before,
			After:      after,
			Snippet:    snippet,
		}, nil
	}

	root := map[string]any{}
	if exists && len(bytes.TrimSpace(rawBefore)) > 0 {
		if err := json.Unmarshal(rawBefore, &root); err != nil {
			return model.McpClientWritePreview{}, fmt.Errorf("现有配置文件 %s 不是合法 JSON，已中止以防覆盖损坏: %w", cfgPath, err)
		}
		if root == nil {
			root = map[string]any{}
		}
	}
	containerKey := clientRootContainerKey(spec.id)
	container, ok := root[containerKey].(map[string]any)
	if !ok {
		if existingRaw, has := root[containerKey]; has && existingRaw != nil {
			return model.McpClientWritePreview{}, fmt.Errorf("现有配置项 %q 结构异常，请手动检查 %s", containerKey, cfgPath)
		}
		container = map[string]any{}
	}
	entry, needsVSCodeInput := a.buildJSONClientEntry(spec.id, transport)
	container["arcssh"] = entry
	root[containerKey] = container
	if needsVSCodeInput {
		ensureVSCodeInput(root)
	}

	afterBytes, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return model.McpClientWritePreview{}, err
	}
	snippetObj := map[string]any{
		containerKey: map[string]any{"arcssh": entry},
	}
	if needsVSCodeInput {
		ensureVSCodeInput(snippetObj)
	}
	snippetBytes, err := json.MarshalIndent(snippetObj, "", "  ")
	if err != nil {
		return model.McpClientWritePreview{}, err
	}
	return model.McpClientWritePreview{
		ClientID:   spec.id,
		ClientName: spec.name,
		Transport:  transport,
		ConfigPath: cfgPath,
		Exists:     exists,
		Format:     spec.format,
		Before:     before,
		After:      string(afterBytes) + "\n",
		Snippet:    string(snippetBytes) + "\n",
	}, nil
}

// PreviewClientMcpConfig computes an incremental non-destructive preview of adding
// or updating ArcSSH MCP inside the target AI client's config file.
func (a *App) PreviewClientMcpConfig(clientId, transport string) (model.McpClientWritePreview, error) {
	return a.renderClientConfigMerge(clientId, transport)
}

// ApplyClientMcpConfig backs up any existing client config to <path>.arcssh.bak
// and atomically writes the incrementally merged configuration.
func (a *App) ApplyClientMcpConfig(clientId, transport string) (model.McpClientWriteResult, error) {
	preview, err := a.renderClientConfigMerge(clientId, transport)
	if err != nil {
		return model.McpClientWriteResult{}, err
	}
	if err := os.MkdirAll(filepath.Dir(preview.ConfigPath), 0755); err != nil {
		return model.McpClientWriteResult{}, fmt.Errorf("创建配置目录失败: %w", err)
	}
	backupPath := ""
	if preview.Exists {
		backupPath = preview.ConfigPath + ".arcssh.bak"
		if err := store.WriteAtomic(backupPath, []byte(preview.Before)); err != nil {
			return model.McpClientWriteResult{}, fmt.Errorf("备份原配置文件失败: %w", err)
		}
		if runtime.GOOS != "windows" {
			_ = os.Chmod(backupPath, 0600)
		}
	}
	if err := store.WriteAtomic(preview.ConfigPath, []byte(preview.After)); err != nil {
		return model.McpClientWriteResult{}, fmt.Errorf("写入配置文件失败: %w", err)
	}
	msg := fmt.Sprintf("已将 ArcSSH MCP (%s) 写入 %s 配置", preview.Transport, preview.ClientName)
	if backupPath != "" {
		msg += "，原配置已备份至 .arcssh.bak"
	}
	return model.McpClientWriteResult{
		ClientID:   preview.ClientID,
		ConfigPath: preview.ConfigPath,
		BackupPath: backupPath,
		Updated:    true,
		Message:    msg,
	}, nil
}
