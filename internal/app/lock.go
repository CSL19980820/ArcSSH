package app

import (
	"arcssh/internal/lock"
	"arcssh/internal/model"
	syncpkg "arcssh/internal/sync"
	"arcssh/internal/tunnel"
	"context"
	"errors"
	"sync"
	"time"
)

// vaultOpsState holds lazily initialized vault/tunnel/sync/lock engines per *App
// instance without modifying App's struct definition in app.go.
type vaultOpsState struct {
	mu         sync.Mutex
	lockMgr    *lock.Manager
	tunnelMgr  *tunnel.Manager
	syncEngine *syncpkg.Engine
}

var (
	vaultOpsRegistryMu sync.Mutex
	vaultOpsRegistry   = make(map[*App]*vaultOpsState)
)

func (a *App) vaultOps() *vaultOpsState {
	vaultOpsRegistryMu.Lock()
	defer vaultOpsRegistryMu.Unlock()
	st, ok := vaultOpsRegistry[a]
	if !ok {
		st = &vaultOpsState{}
		vaultOpsRegistry[a] = st
	}
	return st
}

// InitVaultOps initializes AppLock (cold-start locked if enabled) and starts any
// auto-start tunnel rules. Designed to be called once by integrator in App startup.
func (a *App) InitVaultOps() {
	_, _ = a.ensureLockManager()
	tm := a.ensureTunnelManager()
	if a.store != nil {
		rules := a.store.ListTunnelRules()
		conv := make([]tunnel.Rule, 0, len(rules))
		for _, r := range rules {
			conv = append(conv, modelToTunnelRule(r))
		}
		tm.StartAutoRules(conv)
	}
}

// ShutdownVaultOps gracefully releases all running tunnels, background auto-sync
// loops, and AppLock idle monitors. Designed to be called in App.Shutdown().
func (a *App) ShutdownVaultOps() {
	vaultOpsRegistryMu.Lock()
	st, ok := vaultOpsRegistry[a]
	delete(vaultOpsRegistry, a)
	vaultOpsRegistryMu.Unlock()
	if !ok || st == nil {
		return
	}
	st.mu.Lock()
	tm := st.tunnelMgr
	se := st.syncEngine
	lm := st.lockMgr
	st.mu.Unlock()

	if se != nil {
		se.StopAutoSync()
	}
	if tm != nil {
		tm.Shutdown()
	}
	if lm != nil {
		lm.Close()
	}
}

func (a *App) ensureLockManager() (*lock.Manager, error) {
	st := a.vaultOps()
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.lockMgr != nil {
		return st.lockMgr, nil
	}
	lm, err := lock.Open(a.dataDir, func(status lock.Status) {
		if a.emit != nil {
			a.emit("applock:status", lockStatusToModel(status))
		}
	})
	if err != nil {
		return nil, err
	}
	st.lockMgr = lm
	return lm, nil
}

func (a *App) guardAppLock() error {
	lm, err := a.ensureLockManager()
	if err != nil {
		return nil
	}
	return lm.Guard()
}

// AppLockGuard exposes the lock check for MCP / SSHBridge / App route protection.
func (a *App) AppLockGuard() error {
	return a.guardAppLock()
}

func lockStatusToModel(st lock.Status) model.AppLockStatus {
	return model.AppLockStatus{
		Enabled:            st.Enabled,
		Locked:             st.Locked,
		IdleTimeoutMin:     st.IdleTimeoutMin,
		FailedAttempts:     st.FailedAttempts,
		LockedUntil:        st.LockedUntil,
		BiometricSupported: st.BiometricSupported,
	}
}

func (a *App) GetAppLockStatus() (model.AppLockStatus, error) {
	lm, err := a.ensureLockManager()
	if err != nil {
		return model.AppLockStatus{}, err
	}
	return lockStatusToModel(lm.Status()), nil
}

func (a *App) SetupAppLock(currentPassword, newPassword string, idleTimeoutMin int) (model.AppLockStatus, error) {
	lm, err := a.ensureLockManager()
	if err != nil {
		return model.AppLockStatus{}, err
	}
	st, err := lm.Setup(currentPassword, newPassword, idleTimeoutMin)
	return lockStatusToModel(st), err
}

func (a *App) SetAppLockIdleTimeout(idleTimeoutMin int) (model.AppLockStatus, error) {
	lm, err := a.ensureLockManager()
	if err != nil {
		return model.AppLockStatus{}, err
	}
	st, err := lm.SetIdleTimeout(idleTimeoutMin)
	return lockStatusToModel(st), err
}

func (a *App) DisableAppLock(currentPassword string) (model.AppLockStatus, error) {
	lm, err := a.ensureLockManager()
	if err != nil {
		return model.AppLockStatus{}, err
	}
	st, err := lm.Disable(currentPassword)
	return lockStatusToModel(st), err
}

func (a *App) LockApp() (model.AppLockStatus, error) {
	lm, err := a.ensureLockManager()
	if err != nil {
		return model.AppLockStatus{}, err
	}
	st, err := lm.Lock()
	return lockStatusToModel(st), err
}

func (a *App) UnlockApp(password string) (model.AppLockStatus, error) {
	lm, err := a.ensureLockManager()
	if err != nil {
		return model.AppLockStatus{}, err
	}
	st, err := lm.Unlock(password)
	return lockStatusToModel(st), err
}

func (a *App) UnlockAppBiometricVerified() (model.AppLockStatus, error) {
	lm, err := a.ensureLockManager()
	if err != nil {
		return model.AppLockStatus{}, err
	}
	if !lm.Status().BiometricSupported {
		return lockStatusToModel(lm.Status()), errors.New("biometric authentication is not supported on this platform")
	}
	return lockStatusToModel(lm.UnlockVerified()), nil
}

func (a *App) TouchAppLockActivity() {
	st := a.vaultOps()
	st.mu.Lock()
	lm := st.lockMgr
	st.mu.Unlock()
	if lm != nil {
		lm.TouchActivity()
	}
}

// Helper kept here so sync.go can reuse standard auto-sync wiring cleanly.
func (a *App) restartAutoSyncLoop(se *syncpkg.Engine, masterPassword string) {
	if se == nil || a.store == nil {
		return
	}
	cfg := a.store.SyncConfig()
	if !cfg.AutoSync || cfg.Provider == "" || cfg.Provider == "none" || masterPassword == "" {
		se.StopAutoSync()
		return
	}
	interval := time.Duration(cfg.IntervalSec) * time.Second
	if interval < 30*time.Second {
		interval = 5 * time.Minute
	}
	se.StartAutoSync(interval, func(ctx context.Context) {
		if a.guardAppLock() != nil {
			return
		}
		latestCfg, secret, err := a.store.SyncConfigDecrypted()
		if err != nil || !latestCfg.AutoSync || latestCfg.Provider == "none" {
			return
		}
		st, gistID, syncErr := se.SyncNow(ctx, latestCfg, secret, syncpkg.SyncOptions{
			MasterPassword: masterPassword,
		})
		if syncErr == nil {
			_ = a.store.UpdateSyncMetadata(gistID, st.LastSyncAt)
		}
	})
}
