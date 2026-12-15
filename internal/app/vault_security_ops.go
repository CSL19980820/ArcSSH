package app

import (
	"arcssh/internal/backup"
	"arcssh/internal/buildinfo"
	"arcssh/internal/crashlog"
	"arcssh/internal/diag"
	"arcssh/internal/model"
	"arcssh/internal/otp"
	"arcssh/internal/version"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var (
	diagLogMu  sync.Mutex
	diagLogMap = make(map[*App]*diag.Log)
)

func (a *App) ensureDiagLog() *diag.Log {
	if a == nil {
		return nil
	}
	diagLogMu.Lock()
	defer diagLogMu.Unlock()
	if l, ok := diagLogMap[a]; ok {
		return l
	}
	l := diag.NewDefaultLog()
	diagLogMap[a] = l
	return l
}

func (a *App) emitEvent(name string, payload any) {
	if a != nil && a.emit != nil {
		a.emit(name, payload)
	}
}

func (a *App) appendDiagLog(msg string) {
	if l := a.ensureDiagLog(); l != nil {
		_, _ = l.Write([]byte(fmt.Sprintf("%s %s\n", time.Now().Format(time.RFC3339), msg)))
	}
}

func (a *App) releaseDiagLog() {
	if a == nil {
		return
	}
	diagLogMu.Lock()
	delete(diagLogMap, a)
	diagLogMu.Unlock()
}

// ----------------------------------------------------------------------------
// 离线加密备份 (.arcsshbak)
// ----------------------------------------------------------------------------

// ExportOfflineBackup 导出加密离线备份，优先呼出保存对话框，无原生对话框时落盘至 <dataDir>/backups。
func (a *App) ExportOfflineBackup(password string, includeLocalKeys bool) (model.OfflineBackupResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.OfflineBackupResult{}, err
	}
	defaultName := fmt.Sprintf("arcssh-backup-%s%s", time.Now().Format("20060102-150405"), backup.FileExtension)
	var targetPath string
	switch {
	case a.dialogs.SaveTextFile != nil:
		chosen, err := a.dialogs.SaveTextFile(defaultName)
		if err != nil {
			return model.OfflineBackupResult{}, err
		}
		targetPath = strings.TrimSpace(chosen)
		if targetPath == "" {
			return model.OfflineBackupResult{}, nil
		}
	case a.dialogs.SelectDownload != nil:
		chosen, err := a.dialogs.SelectDownload(defaultName)
		if err != nil {
			return model.OfflineBackupResult{}, err
		}
		targetPath = strings.TrimSpace(chosen)
		if targetPath == "" {
			return model.OfflineBackupResult{}, nil
		}
	default:
		targetPath = filepath.Join(a.dataDir, "backups", defaultName)
	}
	return a.ExportOfflineBackupToPath(targetPath, password, includeLocalKeys)
}

// ExportOfflineBackupToPath 将当前工作区原子导出至指定路径的离线加密备份文件。
func (a *App) ExportOfflineBackupToPath(outputPath, password string, includeLocalKeys bool) (model.OfflineBackupResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.OfflineBackupResult{}, err
	}
	if a.store == nil {
		return model.OfflineBackupResult{}, backup.ErrStoreUnavailable
	}
	target := strings.TrimSpace(outputPath)
	if target == "" {
		return model.OfflineBackupResult{}, errors.New("备份输出路径不能为空")
	}
	if !strings.EqualFold(filepath.Ext(target), backup.FileExtension) {
		target += backup.FileExtension
	}
	opts := backup.ExportOptions{
		Writer: "ArcSSH/" + version.Version,
	}
	if includeLocalKeys {
		return backup.ExportToFile(a.store, a.dataDir, target, password, opts)
	}
	doc, err := backup.BuildDocument(a.store, a.dataDir, opts)
	if err != nil {
		return model.OfflineBackupResult{}, err
	}
	doc.Keys = nil
	for i := range doc.Hosts {
		doc.Hosts[i].Auth.PrivateKeyPem = ""
		doc.Hosts[i].Auth.Passphrase = ""
	}
	encoded, err := backup.SealDocument(doc, password)
	if err != nil {
		return model.OfflineBackupResult{}, err
	}
	target = filepath.Clean(target)
	if err := writeOfflineBackupAtomic(target, encoded); err != nil {
		return model.OfflineBackupResult{}, err
	}
	sum := sha256.Sum256(encoded)
	res := model.OfflineBackupResult{
		Success:    true,
		FilePath:   target,
		FileName:   filepath.Base(target),
		Size:       int64(len(encoded)),
		Checksum:   hex.EncodeToString(sum[:]),
		Encrypted:  true,
		HostCount:  len(doc.Hosts),
		GroupCount: len(doc.Groups),
		KeyCount:   0,
		CreatedAt:  doc.CreatedAt,
		Warnings:   []string{"已按选项排除本地私钥库与内联私钥明文"},
	}
	a.appendDiagLog(fmt.Sprintf("exported offline backup hosts=%d includeLocalKeys=false", res.HostCount))
	return res, nil
}

func writeOfflineBackupAtomic(target string, data []byte) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".arcsshbak-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// ImportOfflineBackup 解密并恢复 .arcsshbak 离线备份；filePath 为空时尝试通过文件选择框挑选备份文件。
func (a *App) ImportOfflineBackup(filePath, password string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	if a.store == nil {
		return backup.ErrStoreUnavailable
	}
	target := strings.TrimSpace(filePath)
	if target == "" {
		switch {
		case a.dialogs.SelectUploads != nil:
			picked, err := a.dialogs.SelectUploads()
			if err != nil {
				return err
			}
			if len(picked) == 0 || strings.TrimSpace(picked[0]) == "" {
				return errors.New("未选择离线备份文件")
			}
			target = picked[0]
		case a.dialogs.SelectPrivateKey != nil:
			picked, err := a.dialogs.SelectPrivateKey()
			if err != nil {
				return err
			}
			target = strings.TrimSpace(picked)
		}
	}
	if target == "" {
		return errors.New("备份文件路径不能为空")
	}
	summary, err := backup.RestoreFromFile(a.store, a.dataDir, target, password)
	if err != nil {
		return err
	}
	a.invalidateMcpApprovals("backup_restored")
	a.appendDiagLog(fmt.Sprintf("restored offline backup hosts=%d groups=%d", summary.HostCount, summary.GroupCount))
	return nil
}

// ----------------------------------------------------------------------------
// 已知主机管理 (known_hosts)
// ----------------------------------------------------------------------------

// ListKnownHosts 列出 known_hosts 文件中的全部受信任主机条目。
func (a *App) ListKnownHosts() ([]model.KnownHostEntry, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	if a.keys == nil {
		return []model.KnownHostEntry{}, nil
	}
	entries, err := a.keys.ListEntries()
	if err != nil {
		return nil, err
	}
	if entries == nil {
		return []model.KnownHostEntry{}, nil
	}
	return entries, nil
}

// DeleteKnownHost 按条目标识删除 known_hosts 中的信任主机记录。
func (a *App) DeleteKnownHost(id string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	cleanID := strings.TrimSpace(id)
	if cleanID == "" {
		return errors.New("已知主机记录 ID 不能为空")
	}
	if a.keys == nil {
		return errors.New("已知主机管理器未初始化")
	}
	return a.keys.DeleteEntries(cleanID)
}

// ----------------------------------------------------------------------------
// 诊断导出与崩溃摘要
// ----------------------------------------------------------------------------

// ExportDiagnosticReport 收集运行环境与脱敏后的配置状态，导出诊断报告文本并返回结果元数据。
func (a *App) ExportDiagnosticReport() (model.DiagReportResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.DiagReportResult{}, err
	}
	redactor := diag.NewRedactor()
	hostCount := 0
	if a.store != nil {
		payload := a.store.ListHosts()
		hostCount = len(payload.Hosts)
		for _, h := range payload.Hosts {
			redactor.HideHost(h.Host)
			redactor.HideHost(h.Name)
			redactor.HideUser(h.Username)
			for _, sec := range a.store.HostSecrets(h.ID) {
				redactor.Hide(sec, "[REDACTED]")
			}
		}
		for _, p := range a.store.ListProxyProfiles() {
			redactor.HideHost(p.Host)
			redactor.HideUser(p.Username)
			redactor.HideProxy(fmt.Sprintf("%s://%s:%d", p.Type, p.Host, p.Port))
			redactor.Hide(p.PasswordRef, "[REDACTED]")
			redactor.HideProxy(p.Command)
		}
		for _, k := range a.store.ListCredentialKeys() {
			if dk, err := a.store.GetCredentialKeyDecrypted(k.ID); err == nil {
				redactor.HideKey(dk.PrivateKeyRef)
				redactor.Hide(dk.PassphraseRef, "[REDACTED]")
				redactor.HideKey(dk.CertificateData)
			}
		}
		for _, ident := range a.store.ListIdentities() {
			redactor.HideUser(ident.Username)
		}
		if _, tok, err := a.store.SyncConfigDecrypted(); err == nil && tok != "" {
			redactor.Hide(tok, "[REDACTED]")
		}
	}

	var latestCrashPath string
	if dir := crashlog.Dir(a.dataDir); dir != "" {
		if list, err := crashlog.ListSummaries(dir); err == nil && len(list) > 0 {
			latestCrashPath = list[0].Path
		}
	}

	activeSessions := 0
	if a.sessions != nil {
		activeSessions = len(a.sessions.List())
	}

	outDir := filepath.Join(a.dataDir, "diag")
	res, err := diag.ExportReport(diag.ExportOptions{
		OutputDir:    outDir,
		Build:        buildinfo.CurrentBuildInfo(a.dataDir, a.dataDirMode),
		Log:          a.ensureDiagLog(),
		Redactor:     redactor,
		CrashLogPath: latestCrashPath,
		ExtraFacts: map[string]string{
			"host_count":      fmt.Sprintf("%d", hostCount),
			"active_sessions": fmt.Sprintf("%d", activeSessions),
			"dev_build":       fmt.Sprintf("%t", buildinfo.Development),
		},
	})
	if err != nil {
		return model.DiagReportResult{}, err
	}
	return res.Meta, nil
}

func crashDismissedMarkerPath(dataDir string) string {
	return filepath.Join(crashlog.Dir(dataDir), ".dismissed")
}

func readDismissedCrashIDs(dataDir string) map[string]struct{} {
	out := make(map[string]struct{})
	raw, err := os.ReadFile(crashDismissedMarkerPath(dataDir))
	if err != nil {
		return out
	}
	for _, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
		if id := strings.TrimSpace(line); id != "" {
			out[id] = struct{}{}
		}
	}
	return out
}

// GetLastCrashSummary 返回尚未被用户忽略的最新一条崩溃报告摘要；无未读崩溃时返回 nil。
func (a *App) GetLastCrashSummary() (*model.CrashLogSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	dir := crashlog.Dir(a.dataDir)
	list, err := crashlog.ListSummaries(dir)
	if err != nil {
		return nil, err
	}
	dismissed := readDismissedCrashIDs(a.dataDir)
	for i := range list {
		if _, ok := dismissed[list[i].ID]; ok {
			continue
		}
		item := list[i]
		return &item, nil
	}
	return nil, nil
}

// DismissCrashSummary 将当前已存在的所有崩溃日志标记为已读/已忽略。
func (a *App) DismissCrashSummary() error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	dir := crashlog.Dir(a.dataDir)
	list, err := crashlog.ListSummaries(dir)
	if err != nil {
		return err
	}
	if len(list) == 0 {
		return nil
	}
	dismissed := readDismissedCrashIDs(a.dataDir)
	for _, item := range list {
		dismissed[item.ID] = struct{}{}
	}
	var lines []string
	for id := range dismissed {
		lines = append(lines, id)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.WriteFile(crashDismissedMarkerPath(a.dataDir), []byte(strings.Join(lines, "\n")+"\n"), 0o600)
}

// ----------------------------------------------------------------------------
// TOTP 验证码生成
// ----------------------------------------------------------------------------

// GenerateTOTPCode 按主机保存的 TOTP 秘钥生成当前动态口令，并附带剩余有效秒数。
func (a *App) GenerateTOTPCode(hostID string) (string, int64, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", 0, err
	}
	cleanID := strings.TrimSpace(hostID)
	if cleanID == "" {
		return "", 0, errors.New("主机 ID 不能为空")
	}
	if a.store == nil {
		return "", 0, errors.New("配置库未初始化")
	}
	h, err := a.store.GetHostForEdit(cleanID)
	if err != nil {
		return "", 0, err
	}
	if strings.TrimSpace(h.TOTPSecret) == "" {
		return "", 0, errors.New("该主机未配置 TOTP 密钥")
	}
	sec, err := otp.Parse(h.TOTPSecret)
	if err != nil {
		return "", 0, fmt.Errorf("解析 TOTP 密钥失败: %w", err)
	}
	now := time.Now()
	code := sec.Code(now)
	rem := int64(sec.Remaining(now) / time.Second)
	if rem < 0 {
		rem = 0
	}
	return code, rem, nil
}
