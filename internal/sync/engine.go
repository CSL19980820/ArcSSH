package sync

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

// SnapshotSource connects the sync engine with ArcSSH's store without tight coupling.
type SnapshotSource interface {
	ExportSyncSnapshot() (VaultSnapshot, error)
	ApplySyncSnapshot(snap VaultSnapshot) error
}

// SyncOptions controls a single sync run.
type SyncOptions struct {
	MasterPassword  string
	ForcePushShrink bool // Explicitly override shrink guard after user confirmation
	PullOnly        bool
}

// Engine orchestrates zero-race pull-before-push cloud synchronization,
// entity-level UpdatedAt merge, shrink guard, and pre-overwrite encrypted backups.
type Engine struct {
	mu           sync.Mutex
	opMu         sync.Mutex // Serializes all pull/push/restore operations
	backups      *BackupStore
	source       SnapshotSource
	httpClient   *http.Client
	emit         func(model.SyncStatus)
	status       model.SyncStatus
	hasPulled    bool
	autoCancel   context.CancelFunc
	autoDone     chan struct{}
}

// NewEngine initializes the cloud sync engine backed by <DataDir>/backups/.
func NewEngine(dataDir string, source SnapshotSource, emit func(model.SyncStatus)) (*Engine, error) {
	bs, err := NewBackupStore(dataDir)
	if err != nil {
		return nil, err
	}
	return &Engine{
		backups: bs,
		source:  source,
		emit:    emit,
		status:  model.SyncStatus{State: "idle"},
	}, nil
}

// Backups exposes the local encrypted snapshot store.
func (e *Engine) Backups() *BackupStore {
	return e.backups
}

// Status returns a snapshot of the current sync status.
func (e *Engine) Status() model.SyncStatus {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.status
}

func (e *Engine) updateStatus(fn func(*model.SyncStatus)) model.SyncStatus {
	e.mu.Lock()
	fn(&e.status)
	st := e.status
	e.mu.Unlock()
	if e.emit != nil {
		e.emit(st)
	}
	return st
}

// SyncNow executes a serialized pull-before-push sync cycle:
//  1. Pull remote encrypted envelope (if present) and decrypt with masterPassword.
//  2. Check shrink guard against raw local vs remote host count before merging/pushing.
//  3. Create mandatory encrypted local backup in <DataDir>/backups/ before any local overwrite.
//  4. Merge by entity UpdatedAt + tombstones, apply merged snapshot locally, and push back.
// Returns the updated SyncStatus and any newly created GistID (for GitHub/Gitee Gist).
func (e *Engine) SyncNow(ctx context.Context, cfg model.SyncConfig, secret string, opts SyncOptions) (model.SyncStatus, string, error) {
	e.opMu.Lock()
	defer e.opMu.Unlock()

	if strings.TrimSpace(cfg.Provider) == "" || cfg.Provider == "none" {
		err := errors.New("cloud sync provider is not configured")
		st := e.updateStatus(func(s *model.SyncStatus) {
			s.Provider = "none"
			s.State = "idle"
			s.Error = err.Error()
		})
		return st, "", err
	}
	if strings.TrimSpace(opts.MasterPassword) == "" {
		st := e.updateStatus(func(s *model.SyncStatus) {
			s.Provider = cfg.Provider
			s.State = "error"
			s.Error = ErrEmptyMasterPassword.Error()
		})
		return st, "", ErrEmptyMasterPassword
	}

	backend, err := NewBackend(cfg, secret, e.httpClient)
	if err != nil {
		st := e.updateStatus(func(s *model.SyncStatus) {
			s.Provider = cfg.Provider
			s.State = "error"
			s.Error = err.Error()
		})
		return st, "", err
	}

	e.updateStatus(func(s *model.SyncStatus) {
		s.Provider = cfg.Provider
		s.State = "syncing"
		s.Error = ""
		s.ShrinkBlocked = false
		s.ShrinkReason = ""
	})

	localSnap, err := e.source.ExportSyncSnapshot()
	if err != nil {
		st := e.updateStatus(func(s *model.SyncStatus) {
			s.State = "error"
			s.Error = err.Error()
		})
		return st, "", err
	}

	// Step 1: Always pull before push (prevents blind overwrite from fresh/empty device).
	remoteBytes, pullErr := backend.Pull(ctx)
	hasRemote := false
	var remoteSnap VaultSnapshot
	if pullErr == nil {
		var env EncryptedEnvelope
		remoteSnap, env, err = OpenEnvelope(remoteBytes, opts.MasterPassword)
		if err != nil {
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "error"
				s.Error = err.Error()
				s.LocalCount = len(localSnap.Hosts)
				s.RemoteCount = env.HostCount
			})
			return st, "", err
		}
		hasRemote = true
	} else if !errors.Is(pullErr, ErrRemoteNotFound) {
		st := e.updateStatus(func(s *model.SyncStatus) {
			s.State = "error"
			s.Error = pullErr.Error()
			s.LocalCount = len(localSnap.Hosts)
		})
		return st, "", pullErr
	}

	nowMs := time.Now().UnixMilli()
	e.mu.Lock()
	e.hasPulled = true
	e.mu.Unlock()

	// Step 2: Abnormal shrink guard when pushing after an initial pull.
	if hasRemote && !opts.PullOnly && !opts.ForcePushShrink {
		if guardErr := CheckShrinkGuard(len(localSnap.Hosts), len(remoteSnap.Hosts)); guardErr != nil {
			var sg *ShrinkGuardError
			reason := guardErr.Error()
			if errors.As(guardErr, &sg) {
				reason = sg.Reason
			}
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "blocked"
				s.Error = reason
				s.ShrinkBlocked = true
				s.ShrinkReason = reason
				s.LocalCount = len(localSnap.Hosts)
				s.RemoteCount = len(remoteSnap.Hosts)
			})
			return st, "", guardErr
		}
	}

	// Step 3: Compute merged snapshot (or remote-only when PullOnly).
	var finalSnap VaultSnapshot
	switch {
	case hasRemote && opts.PullOnly:
		finalSnap = remoteSnap
	case hasRemote && opts.ForcePushShrink:
		// Explicit user-confirmed overwrite push from local
		finalSnap = localSnap
		finalSnap.UpdatedAt = nowMs
	case hasRemote:
		finalSnap = MergeSnapshots(localSnap, remoteSnap, nowMs)
	default:
		finalSnap = localSnap
		finalSnap.UpdatedAt = nowMs
	}

	// Step 4: Mandatory pre-overwrite encrypted backup in <DataDir>/backups/
	var lastBackupPath string
	if hasRemote {
		bak, bakErr := e.backups.Create(localSnap, "pre-sync")
		if bakErr != nil {
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "error"
				s.Error = fmt.Sprintf("pre-sync backup failed: %v", bakErr)
			})
			return st, "", bakErr
		}
		lastBackupPath = bak.Path

		if err := e.source.ApplySyncSnapshot(finalSnap); err != nil {
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "error"
				s.Error = fmt.Sprintf("apply merged snapshot: %v", err)
				s.LastBackupPath = lastBackupPath
			})
			return st, "", err
		}
	}

	if opts.PullOnly {
		st := e.updateStatus(func(s *model.SyncStatus) {
			s.State = "idle"
			s.LastPullAt = nowMs
			s.LastSyncAt = nowMs
			s.LocalCount = len(finalSnap.Hosts)
			s.RemoteCount = len(remoteSnap.Hosts)
			s.LastBackupPath = lastBackupPath
		})
		return st, cfg.GistID, nil
	}

	// Step 5: Encrypt and push merged snapshot.
	sealed, err := SealEnvelope(StripRuntimeStats(finalSnap), opts.MasterPassword)
	if err != nil {
		st := e.updateStatus(func(s *model.SyncStatus) {
			s.State = "error"
			s.Error = err.Error()
			s.LastBackupPath = lastBackupPath
		})
		return st, "", err
	}
	gistID, err := backend.Push(ctx, sealed)
	if err != nil {
		st := e.updateStatus(func(s *model.SyncStatus) {
			s.State = "error"
			s.Error = err.Error()
			s.LastBackupPath = lastBackupPath
		})
		return st, "", err
	}

	st := e.updateStatus(func(s *model.SyncStatus) {
		s.State = "idle"
		s.Error = ""
		s.ShrinkBlocked = false
		s.ShrinkReason = ""
		s.LastSyncAt = nowMs
		s.LastPullAt = nowMs
		s.LastPushAt = nowMs
		s.LocalCount = len(finalSnap.Hosts)
		s.RemoteCount = len(finalSnap.Hosts)
		s.LastBackupPath = lastBackupPath
	})
	return st, gistID, nil
}

// RestoreBackup creates a safety snapshot of current state, then restores a backup.
func (e *Engine) RestoreBackup(backupID string) (model.BackupEntry, error) {
	e.opMu.Lock()
	defer e.opMu.Unlock()

	current, err := e.source.ExportSyncSnapshot()
	if err != nil {
		return model.BackupEntry{}, err
	}
	safety, err := e.backups.Create(current, "pre-restore")
	if err != nil {
		return model.BackupEntry{}, fmt.Errorf("create safety snapshot: %w", err)
	}
	targetSnap, err := e.backups.Load(backupID)
	if err != nil {
		return safety, err
	}
	if err := e.source.ApplySyncSnapshot(targetSnap); err != nil {
		return safety, err
	}
	return safety, nil
}

// StartAutoSync runs periodic background sync ticks until StopAutoSync is called.
func (e *Engine) StartAutoSync(interval time.Duration, fn func(context.Context)) {
	e.StopAutoSync()
	if interval < 15*time.Second || fn == nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	e.mu.Lock()
	e.autoCancel = cancel
	e.autoDone = done
	e.mu.Unlock()

	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				fn(ctx)
			}
		}
	}()
}

// StopAutoSync halts any active background auto-sync loop.
func (e *Engine) StopAutoSync() {
	e.mu.Lock()
	cancel := e.autoCancel
	done := e.autoDone
	e.autoCancel = nil
	e.autoDone = nil
	e.mu.Unlock()
	if cancel != nil {
		cancel()
		if done != nil {
			<-done
		}
	}
}
