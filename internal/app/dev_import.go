package app

import (
	"arcssh/internal/buildinfo"
	"arcssh/internal/store"
	syncpkg "arcssh/internal/sync"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const devImportedMarkerFile = ".dev_imported"

var devModeOverrideForTest *bool

// DevReleaseImportStatus 描述开发版首次启动探测正式版数据目录的状态。
type DevReleaseImportStatus struct {
	IsDevBuild      bool   `json:"isDevBuild"`
	Eligible        bool   `json:"eligible"`
	CurrentEmpty    bool   `json:"currentEmpty"`
	AlreadyImported bool   `json:"alreadyImported"`
	ReleaseDataDir  string `json:"releaseDataDir,omitempty"`
	HasReleaseData  bool   `json:"hasReleaseData"`
	HostCount       int    `json:"hostCount,omitempty"`
	GroupCount      int    `json:"groupCount,omitempty"`
	KeyCount        int    `json:"keyCount,omitempty"`
	Reason          string `json:"reason,omitempty"`
}

// DevReleaseImportResult 报告从正式版副本只读导入重加密的结果。
type DevReleaseImportResult struct {
	Imported       bool   `json:"imported"`
	ReleaseDataDir string `json:"releaseDataDir"`
	HostCount      int    `json:"hostCount"`
	GroupCount     int    `json:"groupCount"`
	KeyCount       int    `json:"keyCount"`
	IdentityCount  int    `json:"identityCount"`
	ProxyCount     int    `json:"proxyCount"`
	SnippetCount   int    `json:"snippetCount"`
	ServiceCount   int    `json:"serviceCount"`
	TunnelCount    int    `json:"tunnelCount"`
}

func isDevBuildMode() bool {
	if devModeOverrideForTest != nil {
		return *devModeOverrideForTest
	}
	return buildinfo.Development
}

func defaultReleaseDataDirCandidates(currentDataDir string) []string {
	var out []string
	seen := make(map[string]struct{})
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		if clean == filepath.Clean(currentDataDir) {
			return
		}
		if _, ok := seen[clean]; ok {
			return
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	if parent := filepath.Dir(filepath.Clean(currentDataDir)); parent != "" && parent != "." {
		switch runtime.GOOS {
		case "windows", "darwin":
			add(filepath.Join(parent, "ArcSSH"))
		default:
			add(filepath.Join(parent, "arcssh"))
			add(filepath.Join(parent, "ArcSSH"))
		}
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && cfgDir != "" {
		switch runtime.GOOS {
		case "windows", "darwin":
			add(filepath.Join(cfgDir, "ArcSSH"))
		default:
			add(filepath.Join(cfgDir, "arcssh"))
		}
	}
	return out
}

func (a *App) isCurrentVaultEmpty() bool {
	if a == nil || a.store == nil {
		return false
	}
	payload := a.store.ListHosts()
	if len(payload.Hosts) > 0 || len(payload.Groups) > 0 {
		return false
	}
	if len(a.store.ListCredentialKeys()) > 0 || len(a.store.ListIdentities()) > 0 ||
		len(a.store.ListProxyProfiles()) > 0 || len(a.store.ListTunnelRules()) > 0 {
		return false
	}
	return true
}

func hasDevImportedMarker(dataDir string) bool {
	if strings.TrimSpace(dataDir) == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(dataDir, devImportedMarkerFile))
	return err == nil
}

func writeDevImportedMarker(dataDir string) error {
	if strings.TrimSpace(dataDir) == "" {
		return nil
	}
	content := fmt.Sprintf("imported_at=%s\n", time.Now().Format(time.RFC3339))
	return os.WriteFile(filepath.Join(dataDir, devImportedMarkerFile), []byte(content), 0o600)
}

func hasReleaseVaultFile(dir string) bool {
	info, err := os.Stat(filepath.Join(dir, "vault.json"))
	return err == nil && !info.IsDir()
}

// CheckDevReleaseImport 检查当前是否为开发版空目录且存在可只读导入的正式版配置副本。
func (a *App) CheckDevReleaseImport() (DevReleaseImportStatus, error) {
	return a.CheckDevReleaseImportFromDir("")
}

// CheckDevReleaseImportFromDir 检查指定（或自动探测）正式版目录是否可用于开发版首次只读导入。
func (a *App) CheckDevReleaseImportFromDir(releaseDir string) (DevReleaseImportStatus, error) {
	if err := a.AppLockGuard(); err != nil {
		return DevReleaseImportStatus{}, err
	}
	status := DevReleaseImportStatus{
		IsDevBuild:      isDevBuildMode(),
		CurrentEmpty:    a.isCurrentVaultEmpty(),
		AlreadyImported: hasDevImportedMarker(a.dataDir),
	}
	if !status.IsDevBuild {
		status.Reason = "仅开发版构建支持导入正式版数据"
		return status, nil
	}
	if status.AlreadyImported {
		status.Reason = "已完成或已跳过开发版首次导入"
		return status, nil
	}
	if !status.CurrentEmpty {
		status.Reason = "当前开发版配置目录非空，跳过自动导入以避免覆盖现有数据"
		return status, nil
	}

	var candidates []string
	if clean := strings.TrimSpace(releaseDir); clean != "" {
		if filepath.Clean(clean) != filepath.Clean(a.dataDir) {
			candidates = []string{filepath.Clean(clean)}
		}
	} else {
		candidates = defaultReleaseDataDirCandidates(a.dataDir)
	}

	for _, dir := range candidates {
		if !hasReleaseVaultFile(dir) {
			continue
		}
		ro, err := store.OpenReadOnly(dir)
		if err != nil {
			continue
		}
		payload := ro.ListHosts()
		keys := ro.ListCredentialKeys()
		_ = ro.Close()
		if len(payload.Hosts) == 0 && len(payload.Groups) == 0 && len(keys) == 0 {
			continue
		}
		status.ReleaseDataDir = dir
		status.HasReleaseData = true
		status.HostCount = len(payload.Hosts)
		status.GroupCount = len(payload.Groups)
		status.KeyCount = len(keys)
		status.Eligible = true
		return status, nil
	}

	status.Reason = "未探测到可用的正式版数据副本"
	return status, nil
}

// ImportFromReleaseData 以只读方式从正式版目录解密配置快照并用开发版主密钥重新加密落盘（严格排除云凭据和运行时会话）。
func (a *App) ImportFromReleaseData(releaseDir string) (DevReleaseImportResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return DevReleaseImportResult{}, err
	}
	status, err := a.CheckDevReleaseImportFromDir(releaseDir)
	if err != nil {
		return DevReleaseImportResult{}, err
	}
	if !status.IsDevBuild {
		return DevReleaseImportResult{}, errors.New("非开发版构建禁止执行正式版目录导入")
	}
	if status.AlreadyImported {
		return DevReleaseImportResult{}, errors.New("当前开发版目录已执行或已跳过正式版导入")
	}
	if !status.CurrentEmpty {
		return DevReleaseImportResult{}, errors.New("当前开发版配置目录非空，拒绝覆盖导入")
	}
	if !status.Eligible || status.ReleaseDataDir == "" {
		return DevReleaseImportResult{}, errors.New("未找到可导入的正式版配置数据")
	}

	relStore, err := store.OpenReadOnly(status.ReleaseDataDir)
	if err != nil {
		return DevReleaseImportResult{}, fmt.Errorf("只读打开正式版配置库失败: %w", err)
	}
	defer relStore.Close()

	// ExportSyncSnapshot 天然排除云同步 Token/Secret；StripRuntimeStats 进一步剥离连接态/统计残留。
	snap, err := relStore.ExportSyncSnapshot()
	if err != nil {
		return DevReleaseImportResult{}, fmt.Errorf("读取正式版快照失败: %w", err)
	}
	cleaned := syncpkg.StripRuntimeStats(snap)
	if err := a.store.ApplySyncSnapshot(cleaned); err != nil {
		return DevReleaseImportResult{}, fmt.Errorf("重加密写入开发版配置库失败: %w", err)
	}
	_ = writeDevImportedMarker(a.dataDir)
	a.invalidateMcpApprovals("dev_release_import")
	a.appendDiagLog(fmt.Sprintf("dev import from release hosts=%d groups=%d keys=%d",
		len(cleaned.Hosts), len(cleaned.Groups), len(cleaned.Keys)))

	return DevReleaseImportResult{
		Imported:       true,
		ReleaseDataDir: status.ReleaseDataDir,
		HostCount:      len(cleaned.Hosts),
		GroupCount:     len(cleaned.Groups),
		KeyCount:       len(cleaned.Keys),
		IdentityCount:  len(cleaned.Identities),
		ProxyCount:     len(cleaned.ProxyProfiles),
		SnippetCount:   len(cleaned.Snippets),
		ServiceCount:   len(cleaned.Services),
		TunnelCount:    len(cleaned.Tunnels),
	}, nil
}

// DismissDevReleaseImport 记录标记以跳过开发版首次导入正式版数据提示。
func (a *App) DismissDevReleaseImport() error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	if !isDevBuildMode() {
		return errors.New("仅开发版支持此操作")
	}
	return writeDevImportedMarker(a.dataDir)
}
