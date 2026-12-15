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

const syncMaxAttempts = 4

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
// entity-level merge, tombstone pruning, scope filtering, shrink guard,
// conflict retry, and pre-overwrite encrypted backups.
type Engine struct {
	mu            sync.Mutex
	opMu          sync.Mutex // Serializes all pull/push/restore operations
	backups       *BackupStore
	source        SnapshotSource
	httpClient    *http.Client
	emit          func(model.SyncStatus)
	status        model.SyncStatus
	lastRemoteTag string
	hasPulled     bool
	autoCancel    context.CancelFunc
	autoDone      chan struct{}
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

// LastRemoteTag returns the most recent remote ETag/revision observed during sync.
func (e *Engine) LastRemoteTag() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.lastRemoteTag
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

func pullBackend(ctx context.Context, backend RemoteBackend) ([]byte, string, error) {
	if vb, ok := backend.(VersionedBackend); ok {
		return vb.PullWithTag(ctx)
	}
	data, err := backend.Pull(ctx)
	if err != nil {
		return nil, "", err
	}
	return data, NoVersion, nil
}

func pushBackend(ctx context.Context, backend RemoteBackend, payload []byte, previousTag string) (string, string, error) {
	if vb, ok := backend.(VersionedBackend); ok {
		return vb.PushWithTag(ctx, payload, previousTag)
	}
	gistID, err := backend.Push(ctx, payload)
	return "", gistID, err
}

// SyncNow executes a serialized pull-before-push sync cycle:
//  1. Pull remote encrypted envelope (if present) and decrypt with masterPassword.
//  2. Check shrink guard against raw local vs remote host count before merging/pushing.
//  3. Create mandatory encrypted local backup in <DataDir>/backups/ before any local overwrite.
//  4. Merge by entity UpdatedAt + tombstones (with 90d pruning & SyncScopes), apply locally.
//  5. Skip push when nothing changed; otherwise conditional-push with up to 4 conflict retries
//     (downgrading to unconditional write if the exact same ETag is rejected twice in a row).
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

	var (
		retryTag       string
		lastBackupPath string
	)

	for attempt := 1; attempt <= syncMaxAttempts; attempt++ {
		localSnap, err := e.source.ExportSyncSnapshot()
		if err != nil {
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "error"
				s.Error = err.Error()
				s.LastBackupPath = lastBackupPath
			})
			return st, "", err
		}

		// Step 1: Pull remote envelope and version tag.
		remoteBytes, remoteTag, pullErr := pullBackend(ctx, backend)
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
					s.LastBackupPath = lastBackupPath
				})
				return st, "", err
			}
			hasRemote = true
		} else if !errors.Is(pullErr, ErrRemoteNotFound) {
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "error"
				s.Error = pullErr.Error()
				s.LocalCount = len(localSnap.Hosts)
				s.LastBackupPath = lastBackupPath
			})
			return st, "", pullErr
		}

		nowMs := time.Now().UnixMilli()
		e.mu.Lock()
		e.hasPulled = true
		e.mu.Unlock()

		// Step 2: Shrink guard (only when hosts category is enabled).
		if hasRemote && !opts.PullOnly && !opts.ForcePushShrink && ScopeEnabled(cfg.SyncScopes, "hosts") {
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
					s.LastBackupPath = lastBackupPath
				})
				return st, "", guardErr
			}
		}

		// Step 3: Compute scoped local & remote snapshots with 90-day tombstone pruning.
		var applyLocalSnap, uploadSnap VaultSnapshot
		switch {
		case hasRemote && opts.PullOnly:
			applyLocalSnap = scopedReplaceSnapshot(remoteSnap, localSnap, cfg.SyncScopes, nowMs)
		case hasRemote && opts.ForcePushShrink:
			applyLocalSnap = localSnap
			applyLocalSnap.UpdatedAt = nowMs
			applyLocalSnap.PruneTombstones(nowMs, DefaultTombstoneRetention)
			uploadSnap = scopedReplaceSnapshot(localSnap, remoteSnap, cfg.SyncScopes, nowMs)
		case hasRemote:
			applyLocalSnap, uploadSnap = mergeSnapshotsScoped(localSnap, remoteSnap, nowMs, cfg.SyncScopes)
		default:
			applyLocalSnap = localSnap
			applyLocalSnap.UpdatedAt = nowMs
			applyLocalSnap.PruneTombstones(nowMs, DefaultTombstoneRetention)
			uploadSnap = applyLocalSnap
		}

		// Step 4: Mandatory pre-overwrite encrypted backup + apply merged state locally.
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

			if !snapshotsEquivalent(localSnap, applyLocalSnap) {
				if err := e.source.ApplySyncSnapshot(applyLocalSnap); err != nil {
					st := e.updateStatus(func(s *model.SyncStatus) {
						s.State = "error"
						s.Error = fmt.Sprintf("apply merged snapshot: %v", err)
						s.LastBackupPath = lastBackupPath
					})
					return st, "", err
				}
			}
		}

		if opts.PullOnly {
			e.mu.Lock()
			e.lastRemoteTag = remoteTag
			e.mu.Unlock()
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "idle"
				s.LastPullAt = nowMs
				s.LastSyncAt = nowMs
				s.LocalCount = len(applyLocalSnap.Hosts)
				s.RemoteCount = len(remoteSnap.Hosts)
				s.LastBackupPath = lastBackupPath
			})
			return st, cfg.GistID, nil
		}

		// Step 5: Skip upload when remote already holds identical data.
		if hasRemote && !opts.ForcePushShrink && snapshotsEquivalent(uploadSnap, remoteSnap) {
			e.mu.Lock()
			e.lastRemoteTag = remoteTag
			e.mu.Unlock()
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "idle"
				s.Error = ""
				s.ShrinkBlocked = false
				s.ShrinkReason = ""
				s.LastSyncAt = nowMs
				s.LastPullAt = nowMs
				s.LocalCount = len(applyLocalSnap.Hosts)
				s.RemoteCount = len(remoteSnap.Hosts)
				s.LastBackupPath = lastBackupPath
			})
			return st, cfg.GistID, nil
		}

		// Step 6: Conditional upload with retry & identical-ETag unconditional downgrade.
		previousTag := remoteTag
		if !hasRemote {
			previousTag = ""
		}
		if retryTag != "" && retryTag == remoteTag && remoteTag != NoVersion {
			previousTag = NoVersion
		}

		sealed, err := SealEnvelope(StripRuntimeStats(uploadSnap), opts.MasterPassword)
		if err != nil {
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "error"
				s.Error = err.Error()
				s.LastBackupPath = lastBackupPath
			})
			return st, "", err
		}

		newTag, gistID, pushErr := pushBackend(ctx, backend, sealed, previousTag)
		if pushErr == nil {
			if newTag == "" {
				newTag = remoteTag
			}
			e.mu.Lock()
			e.lastRemoteTag = newTag
			e.mu.Unlock()
			st := e.updateStatus(func(s *model.SyncStatus) {
				s.State = "idle"
				s.Error = ""
				s.ShrinkBlocked = false
				s.ShrinkReason = ""
				s.LastSyncAt = nowMs
				s.LastPullAt = nowMs
				s.LastPushAt = nowMs
				s.LocalCount = len(applyLocalSnap.Hosts)
				s.RemoteCount = len(uploadSnap.Hosts)
				s.LastBackupPath = lastBackupPath
			})
			return st, gistID, nil
		}

		if errors.Is(pushErr, ErrChanged) && attempt < syncMaxAttempts {
			if remoteTag != "" && remoteTag != NoVersion {
				retryTag = remoteTag
			}
			if gistID != "" && cfg.GistID == "" {
				cfg.GistID = gistID
				if rebuilt, bErr := NewBackend(cfg, secret, e.httpClient); bErr == nil {
					backend = rebuilt
				}
			}
			continue
		}

		st := e.updateStatus(func(s *model.SyncStatus) {
			s.State = "error"
			s.Error = pushErr.Error()
			s.LastBackupPath = lastBackupPath
		})
		return st, "", pushErr
	}

	st := e.updateStatus(func(s *model.SyncStatus) {
		s.State = "error"
		s.Error = ErrChanged.Error()
		s.LastBackupPath = lastBackupPath
	})
	return st, "", ErrChanged
}

func scopedReplaceSnapshot(primary, fallback VaultSnapshot, scopes map[string]bool, nowMs int64) VaultSnapshot {
	deleted := make(map[string]int64, len(primary.Deleted)+len(fallback.Deleted))
	for k, v := range primary.Deleted {
		if tombstoneKindEnabled(scopes, k) {
			deleted[k] = v
		}
	}
	for k, v := range fallback.Deleted {
		if !tombstoneKindEnabled(scopes, k) {
			deleted[k] = v
		}
	}
	PruneTombstoneMap(deleted, nowMs, DefaultTombstoneRetention)
	return VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     max(nowMs, max(primary.UpdatedAt, fallback.UpdatedAt)),
		Groups:        chooseSlice(ScopeEnabled(scopes, "groups"), primary.Groups, fallback.Groups),
		Hosts:         chooseSlice(ScopeEnabled(scopes, "hosts"), primary.Hosts, fallback.Hosts),
		Keys:          chooseSlice(ScopeEnabled(scopes, "keys"), primary.Keys, fallback.Keys),
		Identities:    chooseSlice(ScopeEnabled(scopes, "identities"), primary.Identities, fallback.Identities),
		ProxyProfiles: chooseSlice(ScopeEnabled(scopes, "proxyProfiles"), primary.ProxyProfiles, fallback.ProxyProfiles),
		Snippets:      chooseSlice(ScopeEnabled(scopes, "snippets"), primary.Snippets, fallback.Snippets),
		Services:      chooseSlice(ScopeEnabled(scopes, "services"), primary.Services, fallback.Services),
		Tunnels:       chooseSlice(ScopeEnabled(scopes, "tunnels"), primary.Tunnels, fallback.Tunnels),
		Deleted:       deleted,
	}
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
