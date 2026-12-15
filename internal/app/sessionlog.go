package app

import (
	"arcssh/internal/model"
	"arcssh/internal/paths"
	"arcssh/internal/sessionlog"
	"arcssh/internal/sshclient"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

var (
	sessionLogMu    sync.Mutex
	sessionLogByApp = make(map[*App]*sessionlog.Manager)
	tplFileMu       sync.Mutex
	restoreFileMu   sync.Mutex
)

func (a *App) sessionLogPolicyFromStore() sessionlog.Policy {
	policy := sessionlog.Policy{
		Enabled:       true,
		MaxTotalMB:    200,
		MaxFileMB:     32,
		RetentionDays: 30,
	}
	if a.store != nil {
		prefs := a.store.ListHosts().Prefs
		policy.Enabled = prefs.SessionLogEnabled
		if prefs.SessionLogMaxMB > 0 {
			policy.MaxTotalMB = prefs.SessionLogMaxMB
		}
		if prefs.SessionLogRetentionDays > 0 {
			policy.RetentionDays = prefs.SessionLogRetentionDays
		}
	}
	return policy
}

func (a *App) sessionLogManager() *sessionlog.Manager {
	sessionLogMu.Lock()
	defer sessionLogMu.Unlock()
	if mgr, ok := sessionLogByApp[a]; ok {
		return mgr
	}
	if strings.TrimSpace(a.dataDir) == "" {
		return nil
	}
	mgr, err := sessionlog.NewManager(a.dataDir, a.sessionLogPolicyFromStore())
	if err != nil {
		return nil
	}
	sessionLogByApp[a] = mgr
	if a.sessions != nil {
		a.sessions.LogSinkFactory = func(hostID, hostName, sessionID string, knownSecrets []string) sshclient.SessionLogSink {
			w, werr := mgr.OpenWriter(hostID, hostName, sessionID, knownSecrets)
			if werr != nil || w == nil {
				return nil
			}
			return w
		}
	}
	return mgr
}

func (a *App) shutdownSessionLog() {
	sessionLogMu.Lock()
	mgr := sessionLogByApp[a]
	delete(sessionLogByApp, a)
	sessionLogMu.Unlock()
	if mgr != nil {
		mgr.Shutdown()
	}
}

// SyncSessionLogPolicy applies updated AppPrefs session logging settings immediately.
func (a *App) SyncSessionLogPolicy(enabled bool, maxMB int, retentionDays int) error {
	mgr := a.sessionLogManager()
	if mgr == nil {
		return errors.New("session log manager is unavailable")
	}
	mgr.SetPolicy(sessionlog.Policy{
		Enabled:       enabled,
		MaxTotalMB:    maxMB,
		MaxFileMB:     32,
		RetentionDays: retentionDays,
	})
	return nil
}

// ListSessionLogs returns recorded terminal session log metadata ordered newest-first.
func (a *App) ListSessionLogs(hostID string, limit int) ([]model.SessionLogEntry, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	mgr := a.sessionLogManager()
	if mgr == nil {
		return []model.SessionLogEntry{}, nil
	}
	items := mgr.List(hostID, limit)
	out := make([]model.SessionLogEntry, 0, len(items))
	for _, item := range items {
		out = append(out, model.SessionLogEntry{
			ID:        item.ID,
			HostID:    item.HostID,
			HostName:  item.HostName,
			SessionID: item.SessionID,
			Path:      item.Path,
			Size:      item.Size,
			StartedAt: item.StartedAt,
			UpdatedAt: item.UpdatedAt,
		})
	}
	return out, nil
}

// ReadSessionLog reads a bounded chunk (or tail) of a recorded session log file.
func (a *App) ReadSessionLog(logID string, offset int64, maxBytes int, tailBytes int64) (sessionlog.ReadResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return sessionlog.ReadResult{}, err
	}
	mgr := a.sessionLogManager()
	if mgr == nil {
		return sessionlog.ReadResult{}, errors.New("session log manager is unavailable")
	}
	return mgr.Read(logID, offset, maxBytes, tailBytes)
}

// SearchSessionLogs runs concurrent full-text keyword search across recorded session logs.
func (a *App) SearchSessionLogs(query string, hostID string, limit int) ([]model.SessionLogSearchHit, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	mgr := a.sessionLogManager()
	if mgr == nil {
		return []model.SessionLogSearchHit{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	hits, err := mgr.Search(ctx, query, hostID, limit)
	if err != nil {
		return nil, err
	}
	out := make([]model.SessionLogSearchHit, 0, len(hits))
	for _, h := range hits {
		out = append(out, model.SessionLogSearchHit{
			LogID:       h.LogID,
			HostID:      h.HostID,
			HostName:    h.HostName,
			Path:        h.Path,
			LineNumber:  h.Line,
			Content:     h.Text,
			MatchStart:  h.MatchStart,
			MatchLength: h.MatchLength,
		})
	}
	return out, nil
}

// DeleteSessionLog deletes a single non-active recorded log file.
func (a *App) DeleteSessionLog(logID string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	mgr := a.sessionLogManager()
	if mgr == nil {
		return nil
	}
	return mgr.Delete(logID)
}

// ClearSessionLogs deletes all non-active recorded logs (optionally scoped to one hostId).
func (a *App) ClearSessionLogs(hostID string) (int, error) {
	if err := a.AppLockGuard(); err != nil {
		return 0, err
	}
	mgr := a.sessionLogManager()
	if mgr == nil {
		return 0, nil
	}
	return mgr.Clear(hostID), nil
}

// OpenSessionLogsDir opens <DataDir>/logs in the OS file manager.
func (a *App) OpenSessionLogsDir() error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	mgr := a.sessionLogManager()
	if mgr == nil {
		return errors.New("session log manager is unavailable")
	}
	return paths.OpenDir(mgr.RootDir())
}

// ============================================================================
// 命名工作区模板 (<DataDir>/workspaces.json) 与重启会话快照 (<DataDir>/session-restore.json)
// ============================================================================

func (a *App) workspacesFilePath() string {
	return filepath.Join(a.dataDir, "workspaces.json")
}

func (a *App) sessionRestoreFilePath() string {
	return filepath.Join(a.dataDir, "session-restore.json")
}

func (a *App) ListWorkspaceTemplates() ([]model.WorkspaceTemplate, error) {
	tplFileMu.Lock()
	defer tplFileMu.Unlock()
	raw, err := os.ReadFile(a.workspacesFilePath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []model.WorkspaceTemplate{}, nil
		}
		return nil, err
	}
	var list []model.WorkspaceTemplate
	if err := json.Unmarshal(raw, &list); err != nil {
		return []model.WorkspaceTemplate{}, nil
	}
	return list, nil
}

func (a *App) SaveWorkspaceTemplate(tpl model.WorkspaceTemplate) (model.WorkspaceTemplate, error) {
	tpl.Name = strings.TrimSpace(tpl.Name)
	if tpl.Name == "" {
		return model.WorkspaceTemplate{}, errors.New("workspace template name is required")
	}
	now := time.Now().UnixMilli()
	if strings.TrimSpace(tpl.ID) == "" {
		tpl.ID = uuid.NewString()
		tpl.CreatedAt = now
	}
	tpl.UpdatedAt = now
	if tpl.ViewMode != "focus" {
		tpl.ViewMode = "split"
	}

	tplFileMu.Lock()
	defer tplFileMu.Unlock()
	var list []model.WorkspaceTemplate
	if raw, err := os.ReadFile(a.workspacesFilePath()); err == nil {
		_ = json.Unmarshal(raw, &list)
	}
	updated := false
	for i := range list {
		if list[i].ID == tpl.ID {
			if tpl.CreatedAt == 0 {
				tpl.CreatedAt = list[i].CreatedAt
			}
			list[i] = tpl
			updated = true
			break
		}
	}
	if !updated {
		list = append(list, tpl)
	}
	if err := writeJSONAtomic(a.workspacesFilePath(), list); err != nil {
		return model.WorkspaceTemplate{}, err
	}
	return tpl, nil
}

func (a *App) DeleteWorkspaceTemplate(id string) error {
	tplFileMu.Lock()
	defer tplFileMu.Unlock()
	var list []model.WorkspaceTemplate
	if raw, err := os.ReadFile(a.workspacesFilePath()); err == nil {
		_ = json.Unmarshal(raw, &list)
	}
	next := make([]model.WorkspaceTemplate, 0, len(list))
	for _, item := range list {
		if item.ID != id {
			next = append(next, item)
		}
	}
	return writeJSONAtomic(a.workspacesFilePath(), next)
}

// SaveSessionRestoreSnapshot persists a sanitized workspace layout & lastCwd JSON snapshot under <DataDir>.
func (a *App) SaveSessionRestoreSnapshot(snapshotJSON string) error {
	if len(snapshotJSON) > 2*1024*1024 {
		return errors.New("session restore snapshot exceeds 2 MiB limit")
	}
	restoreFileMu.Lock()
	defer restoreFileMu.Unlock()
	if strings.TrimSpace(snapshotJSON) == "" {
		_ = os.Remove(a.sessionRestoreFilePath())
		return nil
	}
	if err := os.MkdirAll(a.dataDir, 0700); err != nil {
		return err
	}
	tmp := a.sessionRestoreFilePath() + ".tmp"
	if err := os.WriteFile(tmp, []byte(snapshotJSON), 0600); err != nil {
		return err
	}
	return os.Rename(tmp, a.sessionRestoreFilePath())
}

// LoadSessionRestoreSnapshot reads the persisted workspace topology snapshot from <DataDir>.
func (a *App) LoadSessionRestoreSnapshot() (string, error) {
	restoreFileMu.Lock()
	defer restoreFileMu.Unlock()
	raw, err := os.ReadFile(a.sessionRestoreFilePath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	return string(raw), nil
}

func writeJSONAtomic(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
