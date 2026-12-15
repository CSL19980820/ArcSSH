package app

import (
	"arcssh/internal/model"
	syncpkg "arcssh/internal/sync"
	"context"
	"errors"
	"time"
)

func (a *App) ensureSyncEngine() (*syncpkg.Engine, error) {
	st := a.vaultOps()
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.syncEngine != nil {
		return st.syncEngine, nil
	}
	eng, err := syncpkg.NewEngine(a.dataDir, a.store, func(status model.SyncStatus) {
		if a.emit != nil {
			a.emit("sync:status", status)
		}
	})
	if err != nil {
		return nil, err
	}
	st.syncEngine = eng
	return eng, nil
}

func (a *App) GetSyncConfig() (model.SyncConfig, error) {
	if err := a.guardAppLock(); err != nil {
		return model.SyncConfig{}, err
	}
	return a.store.SyncConfig(), nil
}

func (a *App) SaveSyncConfig(cfg model.SyncConfig, masterPassword string) (model.SyncConfig, error) {
	if err := a.guardAppLock(); err != nil {
		return model.SyncConfig{}, err
	}
	saved, err := a.store.SaveSyncConfig(cfg)
	if err != nil {
		return model.SyncConfig{}, err
	}
	if eng, eErr := a.ensureSyncEngine(); eErr == nil {
		a.restartAutoSyncLoop(eng, masterPassword)
	}
	return saved, nil
}

func (a *App) GetSyncStatus() (model.SyncStatus, error) {
	if err := a.guardAppLock(); err != nil {
		return model.SyncStatus{}, err
	}
	eng, err := a.ensureSyncEngine()
	if err != nil {
		return model.SyncStatus{}, err
	}
	st := eng.Status()
	cfg := a.store.SyncConfig()
	if st.Provider == "" {
		st.Provider = cfg.Provider
	}
	if st.LastSyncAt == 0 {
		st.LastSyncAt = cfg.LastSyncAt
	}
	return st, nil
}

func (a *App) TestSyncConnection() error {
	if err := a.guardAppLock(); err != nil {
		return err
	}
	cfg, secret, err := a.store.SyncConfigDecrypted()
	if err != nil {
		return err
	}
	if cfg.Provider == "" || cfg.Provider == "none" {
		return errors.New("请先选择云同步后端")
	}
	backend, err := syncpkg.NewBackend(cfg, secret, nil)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
	defer cancel()
	return backend.Test(ctx)
}

func (a *App) RunCloudSync(masterPassword string, forcePushShrink, pullOnly bool) (model.SyncStatus, error) {
	if err := a.guardAppLock(); err != nil {
		return model.SyncStatus{}, err
	}
	eng, err := a.ensureSyncEngine()
	if err != nil {
		return model.SyncStatus{}, err
	}
	cfg, secret, err := a.store.SyncConfigDecrypted()
	if err != nil {
		return model.SyncStatus{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 45*time.Second)
	defer cancel()

	st, gistID, syncErr := eng.SyncNow(ctx, cfg, secret, syncpkg.SyncOptions{
		MasterPassword:  masterPassword,
		ForcePushShrink: forcePushShrink,
		PullOnly:        pullOnly,
	})
	if syncErr == nil {
		_ = a.store.UpdateSyncMetadata(gistID, st.LastSyncAt)
		a.invalidateMcpApprovals("host_changed")
		if cfg.AutoSync {
			a.restartAutoSyncLoop(eng, masterPassword)
		}
	}
	return st, syncErr
}

func (a *App) ListLocalBackups() ([]model.BackupEntry, error) {
	if err := a.guardAppLock(); err != nil {
		return nil, err
	}
	eng, err := a.ensureSyncEngine()
	if err != nil {
		return nil, err
	}
	return eng.Backups().List()
}

func (a *App) CreateLocalBackup(reason string) (model.BackupEntry, error) {
	if err := a.guardAppLock(); err != nil {
		return model.BackupEntry{}, err
	}
	eng, err := a.ensureSyncEngine()
	if err != nil {
		return model.BackupEntry{}, err
	}
	snap, err := a.store.ExportSyncSnapshot()
	if err != nil {
		return model.BackupEntry{}, err
	}
	if reason == "" {
		reason = "manual"
	}
	return eng.Backups().Create(snap, reason)
}

func (a *App) RestoreLocalBackup(backupID string) (model.BackupEntry, error) {
	if err := a.guardAppLock(); err != nil {
		return model.BackupEntry{}, err
	}
	eng, err := a.ensureSyncEngine()
	if err != nil {
		return model.BackupEntry{}, err
	}
	safety, err := eng.RestoreBackup(backupID)
	if err == nil {
		a.invalidateMcpApprovals("host_changed")
	}
	return safety, err
}

// ExportSyncMobileQRPayload generates a PIN-encrypted JSON payload for desktop
// QR rendering so ArcSSH Android can initialize cloud sync in one scan.
func (a *App) ExportSyncMobileQRPayload(pin string) (string, error) {
	if err := a.guardAppLock(); err != nil {
		return "", err
	}
	cfg, secret, err := a.store.SyncConfigDecrypted()
	if err != nil {
		return "", err
	}
	if cfg.Provider == "" || cfg.Provider == "none" {
		return "", errors.New("请先保存云同步配置后再生成配对二维码")
	}
	return syncpkg.EncodeMobilePairingQR(syncpkg.MobilePairingConfig{
		Provider: cfg.Provider,
		Endpoint: cfg.Endpoint,
		Bucket:   cfg.Bucket,
		Region:   cfg.Region,
		Path:     cfg.Path,
		Username: cfg.Username,
		Token:    secret,
		GistID:   cfg.GistID,
	}, pin, time.Now().UnixMilli())
}
