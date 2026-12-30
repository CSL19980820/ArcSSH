package app

import (
	"arcssh/internal/sshclient"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// ExternalWatchInfo describes an active remote file opened in an external local program
// whose modifications are watched and synced back automatically.
type ExternalWatchInfo struct {
	WatchID      string `json:"watchId"`
	SessionID    string `json:"sessionId"`
	RemotePath   string `json:"remotePath"`
	LocalPath    string `json:"localPath"`
	FileName     string `json:"fileName"`
	AppPath      string `json:"appPath,omitempty"`
	LastSyncedAt int64  `json:"lastSyncedAt,omitempty"`
	SyncCount    int    `json:"syncCount"`
}

type externalFileWatch struct {
	info   ExternalWatchInfo
	cancel context.CancelFunc
	done   chan struct{}
}

var (
	extWatchMu   sync.Mutex
	extWatchApps = make(map[*App]map[string]*externalFileWatch)
)

func (a *App) externalOpenTempPath(sessionID, remotePath string) string {
	baseDir := filepath.Join(a.dataDir, "tmp", "ext-open")
	if strings.TrimSpace(a.dataDir) == "" {
		baseDir = filepath.Join(os.TempDir(), "arcssh-ext-open")
	}
	sum := sha256.Sum256([]byte(sessionID + "\x00" + remotePath))
	tag := hex.EncodeToString(sum[:6])
	fileName := path.Base(strings.TrimRight(remotePath, "/"))
	if fileName == "" || fileName == "." || fileName == ".." {
		fileName = "remote-file"
	}
	return filepath.Join(baseDir, tag, fileName)
}

func launchLocalFileWithApp(localPath, appPath string) error {
	cleanFile := filepath.Clean(localPath)
	customApp := strings.TrimSpace(appPath)
	var cmd *exec.Cmd
	if customApp != "" {
		if runtime.GOOS == "darwin" && strings.HasSuffix(strings.ToLower(customApp), ".app") {
			cmd = exec.Command("open", "-a", customApp, cleanFile)
		} else {
			cmd = exec.Command(customApp, cleanFile)
		}
	} else {
		switch runtime.GOOS {
		case "windows":
			cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", cleanFile)
		case "darwin":
			cmd = exec.Command("open", cleanFile)
		default:
			cmd = exec.Command("xdg-open", cleanFile)
		}
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// SftpOpenExternal downloads a remote single file into <dataDir>/tmp/ext-open/, opens it with
// either the OS default handler or appPath, and polls os.Stat every 1s (with 500ms debounce)
// so atomic-rename saves on Windows/macOS/Linux automatically upload back to the server.
func (a *App) SftpOpenExternal(sessionId, remotePath, appPath string) (ExternalWatchInfo, error) {
	if err := a.AppLockGuard(); err != nil {
		return ExternalWatchInfo{}, err
	}
	if err := validRemote(remotePath); err != nil {
		return ExternalWatchInfo{}, err
	}
	localPath := a.externalOpenTempPath(sessionId, remotePath)
	if err := os.MkdirAll(filepath.Dir(localPath), 0700); err != nil {
		return ExternalWatchInfo{}, fmt.Errorf("create external temp dir: %w", err)
	}

	// Download using overwrite semantics into the managed temp path.
	if err := a.withTransferSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		return a.files.DownloadToPathWithPolicy(ctx, session.TransferFiles, sessionId, remotePath, localPath, "overwrite")
	}); err != nil {
		return ExternalWatchInfo{}, err
	}

	stat0, err := os.Stat(localPath)
	if err != nil {
		return ExternalWatchInfo{}, err
	}

	if err := launchLocalFileWithApp(localPath, appPath); err != nil {
		return ExternalWatchInfo{}, fmt.Errorf("打开本地程序失败: %w", err)
	}

	watchKey := sessionId + "\x00" + remotePath
	watchID := hex.EncodeToString(sha256.New().Sum([]byte(watchKey))[:8])
	info := ExternalWatchInfo{
		WatchID:    watchID,
		SessionID:  sessionId,
		RemotePath: remotePath,
		LocalPath:  localPath,
		FileName:   filepath.Base(localPath),
		AppPath:    strings.TrimSpace(appPath),
	}

	// Replace any previous watcher for the same (session, remotePath).
	extWatchMu.Lock()
	if extWatchApps[a] == nil {
		extWatchApps[a] = make(map[string]*externalFileWatch)
	}
	if prev, ok := extWatchApps[a][watchKey]; ok {
		prev.cancel()
	}
	watchCtx, cancel := context.WithCancel(a.ctx)
	w := &externalFileWatch{
		info:   info,
		cancel: cancel,
		done:   make(chan struct{}),
	}
	extWatchApps[a][watchKey] = w
	extWatchMu.Unlock()

	go a.runExternalFilePollLoop(watchCtx, watchKey, w, stat0.ModTime().UnixNano(), stat0.Size())
	return info, nil
}

func (a *App) runExternalFilePollLoop(ctx context.Context, watchKey string, w *externalFileWatch, initMtime int64, initSize int64) {
	defer close(w.done)

	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	lastMtime := initMtime
	lastSize := initSize
	var (
		pendingChange bool
		changeSeenAt  time.Time
	)

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			st, err := os.Stat(w.info.LocalPath)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue // transient gap during atomic editor save (write temp + rename)
				}
				continue
			}
			curMtime := st.ModTime().UnixNano()
			curSize := st.Size()
			if curMtime != lastMtime || curSize != lastSize {
				lastMtime = curMtime
				lastSize = curSize
				pendingChange = true
				changeSeenAt = time.Now()
				continue
			}
			// 500ms debounce after last observed stat change before streaming back.
			if pendingChange && time.Since(changeSeenAt) >= 500*time.Millisecond {
				pendingChange = false
				a.syncExternalFileBack(ctx, watchKey, w)
			}
		}
	}
}

func (a *App) syncExternalFileBack(ctx context.Context, watchKey string, w *externalFileWatch) {
	remoteDir := path.Dir(w.info.RemotePath)
	err := a.withTransferSession(w.info.SessionID, func(sessCtx context.Context, session *sshclient.Session) error {
		upCtx, cancel := context.WithCancel(sessCtx)
		defer cancel()
		stop := context.AfterFunc(ctx, cancel)
		defer stop()
		_, upErr := a.files.UploadPathsWithPolicy(upCtx, session.TransferFiles, session.RemoveUploadTemp, w.info.SessionID, remoteDir, []string{w.info.LocalPath}, "overwrite")
		return upErr
	})

	now := time.Now().UnixMilli()
	if err == nil {
		a.dirCache.invalidateDir(w.info.SessionID, remoteDir)
	}
	extWatchMu.Lock()
	if m := extWatchApps[a]; m != nil && m[watchKey] == w {
		if err == nil {
			w.info.LastSyncedAt = now
			w.info.SyncCount++
		}
	}
	snap := w.info
	extWatchMu.Unlock()

	payload := map[string]any{
		"watchId":      snap.WatchID,
		"sessionId":    snap.SessionID,
		"remotePath":   snap.RemotePath,
		"localPath":    snap.LocalPath,
		"fileName":     snap.FileName,
		"lastSyncedAt": snap.LastSyncedAt,
		"syncCount":    snap.SyncCount,
		"ok":           err == nil,
	}
	if err != nil {
		payload["error"] = err.Error()
	}
	if a.emit != nil {
		a.emit("sftp:external-synced", payload)
	}
}

// SftpListExternalWatches returns all active external-editor auto-sync watchers.
func (a *App) SftpListExternalWatches() ([]ExternalWatchInfo, error) {
	extWatchMu.Lock()
	defer extWatchMu.Unlock()
	m := extWatchApps[a]
	out := make([]ExternalWatchInfo, 0, len(m))
	for _, w := range m {
		out = append(out, w.info)
	}
	return out, nil
}

// SftpStopExternalWatch stops watching an external opened file and cleans its temporary copy.
func (a *App) SftpStopExternalWatch(watchId string) error {
	var target *externalFileWatch
	extWatchMu.Lock()
	if m := extWatchApps[a]; m != nil {
		for k, w := range m {
			if w.info.WatchID == watchId {
				target = w
				delete(m, k)
				break
			}
		}
	}
	extWatchMu.Unlock()
	if target == nil {
		return nil
	}
	target.cancel()
	<-target.done
	removeWithBackoff(filepath.Dir(target.info.LocalPath))
	return nil
}

// CloseExternalOpenWatchers stops all watchers and cleans up temporary copies with staggered retries.
func (a *App) CloseExternalOpenWatchers() {
	extWatchMu.Lock()
	m := extWatchApps[a]
	delete(extWatchApps, a)
	extWatchMu.Unlock()
	for _, w := range m {
		w.cancel()
		<-w.done
		removeWithBackoff(filepath.Dir(w.info.LocalPath))
	}
}

func removeWithBackoff(dir string) {
	delays := []time.Duration{0, 100 * time.Millisecond, 250 * time.Millisecond, 500 * time.Millisecond}
	for _, d := range delays {
		if d > 0 {
			time.Sleep(d)
		}
		if err := os.RemoveAll(dir); err == nil {
			return
		}
	}
}
