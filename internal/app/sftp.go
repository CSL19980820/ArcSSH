package app

import (
	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"
	"arcssh/internal/sshclient"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
)

// ConfigValidationResult holds the output of remote syntax pre-check after saving config files.
type ConfigValidationResult struct {
	Supported bool   `json:"supported"`
	Passed    bool   `json:"passed"`
	Tool      string `json:"tool"`
	Command   string `json:"command"`
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	ExitCode  int    `json:"exitCode"`
}

type sudoSftpEntry struct {
	client  *sftp.Client
	cleanup func()
}

var (
	sftpExtMu        sync.Mutex
	sftpExtInitApps  = make(map[*App]bool)
	sudoSftpCache    = make(map[*App]map[string]*sudoSftpEntry)
	sessionEncodings = make(map[*App]map[string]string)
)

// InitSftpEnhancements binds <dataDir>/transfers.json persistence, default conflict policy,
// and starts the in-process native SSH Bridge. Safe to call multiple times or lazily.
func (a *App) InitSftpEnhancements() {
	if a == nil {
		return
	}
	sftpExtMu.Lock()
	already := sftpExtInitApps[a]
	sftpExtInitApps[a] = true
	sftpExtMu.Unlock()
	if !already {
		if a.files != nil && a.dataDir != "" {
			a.files.SetDataDir(a.dataDir)
		}
		a.syncFileServicePrefs()
		_ = a.ensureSSHBridgeStarted()
	}
}

// CloseSftpEnhancements tears down cached sudo SFTP channels, external file watchers, and SSH Bridge.
func (a *App) CloseSftpEnhancements() {
	if a == nil {
		return
	}
	sftpExtMu.Lock()
	delete(sftpExtInitApps, a)
	sudos := sudoSftpCache[a]
	delete(sudoSftpCache, a)
	delete(sessionEncodings, a)
	sftpExtMu.Unlock()
	for _, entry := range sudos {
		if entry != nil && entry.cleanup != nil {
			entry.cleanup()
		}
	}
	a.CloseExternalOpenWatchers()
	a.CloseSshBridge()
	a.dirCache.clearAll()
}

func (a *App) syncFileServicePrefs() {
	if a == nil || a.files == nil || a.store == nil {
		return
	}
	sftpExtMu.Lock()
	if !sftpExtInitApps[a] {
		sftpExtInitApps[a] = true
		if a.dataDir != "" {
			a.files.SetDataDir(a.dataDir)
		}
	}
	sftpExtMu.Unlock()

	prefs := a.store.AppPrefs()
	if prefs.SftpDefaultConflict != "" {
		a.files.SetDefaultConflictPolicy(prefs.SftpDefaultConflict)
	}
}

func (a *App) sessionHostConfig(sessionID string) (model.HostConfig, bool) {
	sess, err := a.sessions.Session(sessionID)
	if err != nil {
		return model.HostConfig{}, false
	}
	hostID := sess.Info().HostID
	if hostID == "" {
		return model.HostConfig{}, false
	}
	if h, err := a.store.GetHostForEdit(hostID); err == nil {
		return h, true
	}
	a.ephemeralMu.Lock()
	h, ok := a.ephemeralHosts[hostID]
	a.ephemeralMu.Unlock()
	return h, ok
}

// SftpSetSessionFilenameEncoding overrides the filename encoding ("utf-8" | "gb18030") for a live session.
func (a *App) SftpSetSessionFilenameEncoding(sessionId, encoding string) error {
	norm := fileops.NormalizeFilenameEncoding(encoding)
	sftpExtMu.Lock()
	if sessionEncodings[a] == nil {
		sessionEncodings[a] = make(map[string]string)
	}
	sessionEncodings[a][sessionId] = norm
	sftpExtMu.Unlock()
	a.dirCache.clearSession(sessionId)
	return nil
}

func (a *App) effectiveFilenameEncoding(sessionID string) string {
	sftpExtMu.Lock()
	if m := sessionEncodings[a]; m != nil {
		if enc := m[sessionID]; enc != "" {
			sftpExtMu.Unlock()
			return enc
		}
	}
	sftpExtMu.Unlock()
	if h, ok := a.sessionHostConfig(sessionID); ok && strings.TrimSpace(h.RemoteFilenameEncoding) != "" {
		return fileops.NormalizeFilenameEncoding(h.RemoteFilenameEncoding)
	}
	return "utf-8"
}

func (a *App) openSudoClient(ctx context.Context, sessionID string, host model.HostConfig) (*sftp.Client, error) {
	sftpExtMu.Lock()
	if m := sudoSftpCache[a]; m != nil {
		if entry := m[sessionID]; entry != nil && entry.client != nil {
			sftpExtMu.Unlock()
			return entry.client, nil
		}
	}
	sftpExtMu.Unlock()

	sshClient, release, ok := a.sessions.HostClient(host.ID)
	if !ok {
		return nil, errors.New("SSH session is not connected for sudo SFTP")
	}
	client, cleanup, err := fileops.OpenRequiredSudoSFTP(ctx, sshClient, host.Auth.Password)
	if err != nil {
		release()
		return nil, err
	}
	wrappedCleanup := func() {
		cleanup()
		release()
	}
	sftpExtMu.Lock()
	if sudoSftpCache[a] == nil {
		sudoSftpCache[a] = make(map[string]*sudoSftpEntry)
	}
	sudoSftpCache[a][sessionID] = &sudoSftpEntry{client: client, cleanup: wrappedCleanup}
	sftpExtMu.Unlock()
	return client, nil
}

func (a *App) resetSudoClient(sessionID string) {
	sftpExtMu.Lock()
	var old *sudoSftpEntry
	if m := sudoSftpCache[a]; m != nil {
		old = m[sessionID]
		delete(m, sessionID)
	}
	sftpExtMu.Unlock()
	if old != nil {
		if old.client != nil {
			fileops.CloseClientLargeFileHandles(old.client)
		}
		if old.cleanup != nil {
			old.cleanup()
		}
	}
}

func isStaleSftpChannelErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.ErrClosedPipe) || errors.Is(err, sftp.ErrSSHFxConnectionLost) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "connection lost") || strings.Contains(msg, "closed network connection") || strings.Contains(msg, "channel closed")
}

func (a *App) withFiles(id string, action func(*sftp.Client) error) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	return a.withSession(id, func(ctx context.Context, session *sshclient.Session) error {
		if h, ok := a.sessionHostConfig(id); ok && h.SudoSftp {
			c, err := a.openSudoClient(ctx, id, h)
			if err != nil {
				return err // Contract: explicit sudo SFTP never downgrades silently.
			}
			err = action(c)
			if err != nil && ctx.Err() == nil && isStaleSftpChannelErr(err) {
				a.resetSudoClient(id)
			}
			return err
		}
		files, err := session.SFTP()
		if err != nil {
			return err
		}
		err = action(files)
		if err != nil && ctx.Err() == nil && isStaleSftpChannelErr(err) {
			fileops.CloseClientLargeFileHandles(files)
			session.ResetSFTP(files)
		}
		return err
	})
}

func (a *App) runFilesIdempotentOnSession(ctx context.Context, id string, session *sshclient.Session, action func(*sftp.Client) error) error {
	if h, ok := a.sessionHostConfig(id); ok && h.SudoSftp {
		c, err := a.openSudoClient(ctx, id, h)
		if err != nil {
			return err
		}
		err = action(c)
		if err != nil && ctx.Err() == nil && isStaleSftpChannelErr(err) {
			a.resetSudoClient(id)
			fresh, reopenErr := a.openSudoClient(ctx, id, h)
			if reopenErr != nil {
				return err
			}
			return action(fresh)
		}
		return err
	}
	files, err := session.SFTP()
	if err != nil {
		return err
	}
	err = action(files)
	if err != nil && ctx.Err() == nil && isStaleSftpChannelErr(err) {
		fileops.CloseClientLargeFileHandles(files)
		session.ResetSFTP(files)
		fresh, reopenErr := session.SFTP()
		if reopenErr != nil {
			return err
		}
		return action(fresh)
	}
	return err
}

func (a *App) withFilesIdempotent(id string, action func(*sftp.Client) error) error {
	return a.withSession(id, func(ctx context.Context, session *sshclient.Session) error {
		return a.runFilesIdempotentOnSession(ctx, id, session, action)
	})
}

func (a *App) withScpFallback(id string, fn func(context.Context, *fileops.ScpClient) error) error {
	return a.withSession(id, func(ctx context.Context, session *sshclient.Session) error {
		client, release, ok := a.sessions.HostClient(session.Info().HostID)
		if !ok {
			return errors.New("SSH transport unavailable for SCP fallback")
		}
		defer release()
		scpClient := &fileops.ScpClient{
			Client:           client,
			FilenameEncoding: a.effectiveFilenameEncoding(id),
		}
		return fn(ctx, scpClient)
	})
}

func (a *App) withSession(id string, action func(context.Context, *sshclient.Session) error) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	session, err := a.sessions.Session(id)
	if err != nil {
		return err
	}
	ctx, done, err := session.Work()
	if err != nil {
		return err
	}
	defer done()
	return action(ctx, session)
}

func (a *App) withTransferSession(id string, action func(context.Context, *sshclient.Session) error) error {
	return a.withSession(id, func(ctx context.Context, session *sshclient.Session) error {
		return action(fileops.WithTransferSession(ctx, session.Info(), session.TransferPeer()), session)
	})
}

func validRemote(target string) error {
	if target == "" || strings.ContainsRune(target, 0) {
		return errors.New("remote path is required")
	}
	return nil
}

func parseOctalMode(modeOctal string) (os.FileMode, error) {
	mode, err := strconv.ParseUint(strings.TrimSpace(modeOctal), 8, 12)
	if err != nil {
		return 0, errors.New("permission mode must be octal (0000–7777)")
	}
	perm := os.FileMode(mode & 0777)
	if mode&04000 != 0 {
		perm |= os.ModeSetuid
	}
	if mode&02000 != 0 {
		perm |= os.ModeSetgid
	}
	if mode&01000 != 0 {
		perm |= os.ModeSticky
	}
	return perm, nil
}

func (a *App) resolveRemoteRawPath(sessionID, remotePath string) string {
	enc := a.effectiveFilenameEncoding(sessionID)
	if a != nil && a.dirCache != nil {
		if raw, ok := a.dirCache.lookupRawPath(sessionID, enc, remotePath); ok && raw != "" {
			return raw
		}
	}
	return fileops.EncodeRemoteFilename(remotePath, enc)
}

func (a *App) resolveRemoteRawPaths(sessionID string, paths []string) ([]string, error) {
	for _, p := range paths {
		if err := validRemote(p); err != nil {
			return nil, err
		}
	}
	if len(paths) == 0 {
		return nil, nil
	}
	if len(paths) == 1 {
		return []string{a.resolveRemoteRawPath(sessionID, paths[0])}, nil
	}
	enc := a.effectiveFilenameEncoding(sessionID)
	raw := a.dirCache.lookupRawPaths(sessionID, enc, paths)
	for i, p := range paths {
		if raw[i] == "" {
			raw[i] = fileops.EncodeRemoteFilename(p, enc)
		}
	}
	return raw, nil
}

func (a *App) startAsyncSymlinkFollowUp(sessionID string, session *sshclient.Session, normDir, displayPath, enc string, showHidden bool) {
	if a == nil || a.dirCache == nil || session == nil {
		return
	}
	rootCtx := a.ctx
	if rootCtx == nil {
		rootCtx = context.Background()
	}
	asyncCtx, asyncCancel := context.WithTimeout(rootCtx, 60*time.Second)
	a.dirCache.registerAsyncCancel(sessionID, normDir, asyncCancel)

	runAsync := func(c *sftp.Client) {
		_, err := fileops.ListWithEncodingAsync(asyncCtx, c, normDir, true, enc, func(updated []model.SftpEntry) {
			if asyncCtx.Err() != nil {
				return
			}
			a.dirCache.storeEntry(sessionID, makeCacheKey(enc, normDir), normDir, updated)
			a.emitEvent("sftp:entries-updated", map[string]any{
				"sessionId": sessionID,
				"path":      displayPath,
				"entries":   fileops.FilterHiddenEntries(updated, showHidden),
			})
		})
		if err != nil {
			asyncCancel()
		}
	}

	if h, ok := a.sessionHostConfig(sessionID); ok && h.SudoSftp {
		if c, err := a.openSudoClient(asyncCtx, sessionID, h); err == nil {
			runAsync(c)
			return
		}
	}
	if files, err := session.SFTP(); err == nil {
		runAsync(files)
		return
	}
	asyncCancel()
}

func countUnresolvedSymlinks(entries []model.SftpEntry) (symlinks int, unresolved int) {
	for i := range entries {
		if entries[i].IsSymlink {
			symlinks++
			if entries[i].LinkTarget == "" && !entries[i].IsDir {
				unresolved++
			}
		}
	}
	return symlinks, unresolved
}

func (a *App) SftpList(sessionId, remotePath string, showHidden bool) ([]model.SftpEntry, error) {
	if err := validRemote(remotePath); err != nil {
		return nil, err
	}
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	if a.dirCache != nil {
		defer a.dirCache.beginForeground(sessionId)()
	}
	enc := a.effectiveFilenameEncoding(sessionId)
	rawDir := a.resolveRemoteRawPath(sessionId, remotePath)
	normPath := normalizeRemoteCachePath(rawDir)
	var allEntries []model.SftpEntry
	var activeSess *sshclient.Session
	err := a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		activeSess = session
		loader := func() ([]model.SftpEntry, error) {
			var entries []model.SftpEntry
			lErr := a.runFilesIdempotentOnSession(ctx, sessionId, session, func(c *sftp.Client) error {
				var e error
				entries, e = fileops.ListAllWithEncoding(c, normPath, enc)
				return e
			})
			if lErr != nil && fileops.IsSftpSubsystemDenied(lErr) {
				if client, release, ok := a.sessions.HostClient(session.Info().HostID); ok {
					defer release()
					scp := &fileops.ScpClient{
						Client:           client,
						FilenameEncoding: enc,
					}
					if scpEntries, sErr := scp.List(ctx, normPath, true); sErr == nil {
						return scpEntries, nil
					}
				}
			}
			return entries, lErr
		}
		if a.dirCache == nil {
			var lErr error
			allEntries, lErr = loader()
			return lErr
		}
		var fErr error
		allEntries, fErr = a.dirCache.fetchSingleflight(ctx, sessionId, enc, normPath, false, 0, loader)
		return fErr
	})
	if err != nil {
		return nil, err
	}
	if totalLinks, unresolved := countUnresolvedSymlinks(allEntries); totalLinks > 64 && unresolved > 0 && activeSess != nil {
		a.startAsyncSymlinkFollowUp(sessionId, activeSess, normPath, remotePath, enc, showHidden)
	}
	return fileops.FilterHiddenEntries(allEntries, showHidden), nil
}

// SftpListAsync 立即返回基础目录列表（不阻塞等待软链接探测），并通过 "sftp:entries-updated" 事件增量补齐所有软链接目标。
func (a *App) SftpListAsync(sessionId, remotePath string, showHidden bool) ([]model.SftpEntry, error) {
	if err := validRemote(remotePath); err != nil {
		return nil, err
	}
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	if a.dirCache != nil {
		defer a.dirCache.beginForeground(sessionId)()
	}
	enc := a.effectiveFilenameEncoding(sessionId)
	rawDir := a.resolveRemoteRawPath(sessionId, remotePath)
	normPath := normalizeRemoteCachePath(rawDir)

	var allEntries []model.SftpEntry
	err := a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		rootCtx := a.ctx
		if rootCtx == nil {
			rootCtx = context.Background()
		}
		asyncCtx, asyncCancel := context.WithTimeout(rootCtx, 60*time.Second)
		if a.dirCache != nil {
			a.dirCache.registerAsyncCancel(sessionId, normPath, asyncCancel)
		} else {
			defer asyncCancel()
		}
		lErr := a.runFilesIdempotentOnSession(ctx, sessionId, session, func(c *sftp.Client) error {
			var e error
			allEntries, e = fileops.ListWithEncodingAsync(asyncCtx, c, normPath, true, enc, func(updated []model.SftpEntry) {
				if asyncCtx.Err() != nil {
					return
				}
				if a.dirCache != nil {
					a.dirCache.storeEntry(sessionId, makeCacheKey(enc, normPath), normPath, updated)
				}
				a.emitEvent("sftp:entries-updated", map[string]any{
					"sessionId": sessionId,
					"path":      remotePath,
					"entries":   fileops.FilterHiddenEntries(updated, showHidden),
				})
			})
			return e
		})
		if lErr != nil {
			asyncCancel()
			return lErr
		}
		if a.dirCache != nil {
			a.dirCache.storeEntry(sessionId, makeCacheKey(enc, normPath), normPath, allEntries)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return fileops.FilterHiddenEntries(allEntries, showHidden), nil
}

// SftpListBatch prefetches multiple remote directories concurrently on a single session SFTP channel.
func (a *App) SftpListBatch(sessionId string, remotePaths []string, showHidden bool) (map[string][]model.SftpEntry, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	result := make(map[string][]model.SftpEntry)
	if strings.TrimSpace(sessionId) == "" || len(remotePaths) == 0 {
		return result, nil
	}

	seen := make(map[string]struct{}, min(len(remotePaths), sftpBatchMaxDirs))
	ordered := make([]string, 0, min(len(remotePaths), sftpBatchMaxDirs))
	for _, raw := range remotePaths {
		if validRemote(raw) != nil {
			continue
		}
		norm := normalizeRemoteCachePath(raw)
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		ordered = append(ordered, norm)
		if len(ordered) >= sftpBatchMaxDirs {
			break
		}
	}
	if len(ordered) == 0 {
		return result, nil
	}

	enc := a.effectiveFilenameEncoding(sessionId)
	missing := make([]string, 0, len(ordered))
	for _, dir := range ordered {
		if a.dirCache != nil {
			if cached, ok := a.dirCache.lookupFresh(sessionId, enc, dir, sftpDirCacheTTL); ok {
				result[dir] = fileops.FilterHiddenEntries(cached, showHidden)
				continue
			}
		}
		missing = append(missing, dir)
	}
	if len(missing) == 0 {
		return result, nil
	}

	err := a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		workerCount := min(sftpBatchWorkers, len(missing))
		var (
			nextIdx    atomic.Int64
			sftpDenied atomic.Bool
			outMu      sync.Mutex
			wg         sync.WaitGroup
		)
		for range workerCount {
			wg.Go(func() {
				for {
					if ctx.Err() != nil || sftpDenied.Load() {
						return
					}
					if a.dirCache != nil {
						a.dirCache.waitForegroundYield(ctx, sessionId)
					}
					if ctx.Err() != nil || sftpDenied.Load() {
						return
					}
					idx := int(nextIdx.Add(1) - 1)
					if idx >= len(missing) {
						return
					}
					dir := missing[idx]
					loader := func() ([]model.SftpEntry, error) {
						var entries []model.SftpEntry
						lErr := a.runFilesIdempotentOnSession(ctx, sessionId, session, func(c *sftp.Client) error {
							var e error
							entries, e = fileops.ListAllWithEncoding(c, dir, enc)
							return e
						})
						if lErr != nil && fileops.IsSftpSubsystemDenied(lErr) {
							sftpDenied.Store(true)
						}
						return entries, lErr
					}
					var (
						entries []model.SftpEntry
						fErr    error
					)
					if a.dirCache != nil {
						entries, fErr = a.dirCache.fetchSingleflight(ctx, sessionId, enc, dir, true, sftpDirCacheTTL, loader)
					} else {
						entries, fErr = loader()
					}
					if fErr == nil {
						filtered := fileops.FilterHiddenEntries(entries, showHidden)
						outMu.Lock()
						result[dir] = filtered
						outMu.Unlock()
					}
				}
			})
		}
		wg.Wait()
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (a *App) SftpStat(sessionId, remotePath string) (model.SftpEntry, error) {
	if err := validRemote(remotePath); err != nil {
		return model.SftpEntry{}, err
	}
	enc := a.effectiveFilenameEncoding(sessionId)
	rawPath := a.resolveRemoteRawPath(sessionId, remotePath)
	var result model.SftpEntry
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		var err error
		result, err = fileops.StatWithEncoding(c, rawPath, enc)
		return err
	})
	return result, err
}

func (a *App) SftpMkdir(sessionId, remotePath string) error {
	if err := validRemote(remotePath); err != nil {
		return err
	}
	rawPath := a.resolveRemoteRawPath(sessionId, remotePath)
	err := a.withFiles(sessionId, func(c *sftp.Client) error { return c.Mkdir(rawPath) })
	if err != nil && fileops.IsSftpSubsystemDenied(err) {
		err = a.withScpFallback(sessionId, func(ctx context.Context, scp *fileops.ScpClient) error {
			return scp.Mkdir(ctx, rawPath)
		})
	}
	if err == nil {
		a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(remotePath))
	}
	return err
}

func (a *App) SftpCreateFile(sessionId, remotePath string) error {
	if err := validRemote(remotePath); err != nil {
		return err
	}
	rawPath := a.resolveRemoteRawPath(sessionId, remotePath)
	err := a.withFiles(sessionId, func(c *sftp.Client) error {
		return fileops.CreateFile(c, rawPath)
	})
	if err == nil {
		a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(remotePath))
	}
	return err
}

func (a *App) SftpRename(sessionId, oldPath, newPath string) error {
	if err := validRemote(oldPath); err != nil {
		return err
	}
	if err := validRemote(newPath); err != nil {
		return err
	}
	enc := a.effectiveFilenameEncoding(sessionId)
	rawOld := a.resolveRemoteRawPath(sessionId, oldPath)
	rawNew := fileops.EncodeRemoteFilename(newPath, enc)
	err := a.withFiles(sessionId, func(c *sftp.Client) error {
		fileops.InvalidateLargeFileHandle(c, rawOld)
		fileops.InvalidateLargeFileHandle(c, rawNew)
		return c.Rename(rawOld, rawNew)
	})
	if err != nil && fileops.IsSftpSubsystemDenied(err) {
		err = a.withScpFallback(sessionId, func(ctx context.Context, scp *fileops.ScpClient) error {
			return scp.Rename(ctx, rawOld, rawNew)
		})
	}
	if err == nil {
		a.dirCache.invalidateTree(sessionId, oldPath)
		a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(newPath))
	}
	return err
}

// SftpMove moves a remote file or directory into dstDir.
func (a *App) SftpMove(sessionId, srcPath, dstDir string) (string, error) {
	if err := validRemote(srcPath); err != nil {
		return "", err
	}
	if err := validRemote(dstDir); err != nil {
		return "", err
	}
	cleanSrc := path.Clean(strings.TrimRight(srcPath, "/"))
	cleanDstDir := path.Clean(strings.TrimRight(dstDir, "/"))
	if cleanDstDir == "" {
		cleanDstDir = "/"
	}
	target := path.Join(cleanDstDir, path.Base(cleanSrc))
	if cleanSrc == target {
		return target, nil
	}
	if err := a.SftpRename(sessionId, cleanSrc, target); err != nil {
		return "", err
	}
	return target, nil
}

// SftpDuplicate creates an in-place copy (`name (1).ext`) in the same directory using zero-network `cp -a` first.
func (a *App) SftpDuplicate(sessionId, remotePath string) (string, error) {
	if err := validRemote(remotePath); err != nil {
		return "", err
	}
	cleanSrc := path.Clean(strings.TrimRight(remotePath, "/"))
	var targetPath string
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		targetPath = fileops.NextCopyPathRemote(cleanSrc, func(cand string) bool {
			_, e := c.Lstat(cand)
			return e == nil
		})
		return nil
	})
	if err != nil {
		return "", err
	}
	var copiedFast bool
	_ = a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		if client, release, ok := a.sessions.HostClient(session.Info().HostID); ok {
			defer release()
			if cpErr := fileops.TryRemoteSameHostCopy(ctx, client, cleanSrc, targetPath, false); cpErr == nil {
				copiedFast = true
			}
		}
		return nil
	})
	if copiedFast {
		a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(targetPath))
		return targetPath, nil
	}
	if _, err := a.SftpRelayTransferOverwrite(sessionId, cleanSrc, sessionId, targetPath, false); err != nil {
		return "", err
	}
	a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(targetPath))
	return targetPath, nil
}

func (a *App) SftpDelete(sessionId, target string) error {
	if err := validRemote(target); err != nil {
		return err
	}
	raw := a.resolveRemoteRawPath(sessionId, target)
	err := a.withFiles(sessionId, func(c *sftp.Client) error {
		fileops.InvalidateLargeFileHandle(c, raw)
		return fileops.Delete(c, raw)
	})
	if err != nil && fileops.IsSftpSubsystemDenied(err) {
		err = a.withScpFallback(sessionId, func(ctx context.Context, scp *fileops.ScpClient) error {
			return scp.Remove(ctx, raw)
		})
	}
	if err == nil {
		a.dirCache.invalidateTree(sessionId, target)
	}
	return err
}

func (a *App) SftpDeletePaths(sessionId string, remotePaths []string) error {
	encoded, err := a.resolveRemoteRawPaths(sessionId, remotePaths)
	if err != nil || len(encoded) == 0 {
		return err
	}
	attempted := false
	err = a.withFiles(sessionId, func(c *sftp.Client) error {
		attempted = true
		for _, p := range encoded {
			fileops.InvalidateLargeFileHandle(c, p)
		}
		return fileops.DeletePaths(c, encoded)
	})
	if err != nil && fileops.IsSftpSubsystemDenied(err) {
		err = a.withScpFallback(sessionId, func(ctx context.Context, scp *fileops.ScpClient) error {
			attempted = true
			for _, p := range encoded {
				if rErr := scp.Remove(ctx, p); rErr != nil {
					return rErr
				}
			}
			return nil
		})
	}
	// 远端逐项删除，中途报错时此前的文件也可能已经删除。
	if attempted {
		a.dirCache.invalidateTrees(sessionId, remotePaths, encoded)
	}
	return err
}

func (a *App) SftpChmod(sessionId, remotePath, modeOctal string) error {
	return a.SftpChmodRecursive(sessionId, remotePath, modeOctal, false)
}

func (a *App) SftpChmodRecursive(sessionId, remotePath, permOctal string, recursive bool) error {
	if err := validRemote(remotePath); err != nil {
		return err
	}
	perm, err := parseOctalMode(permOctal)
	if err != nil {
		return err
	}
	raw := a.resolveRemoteRawPath(sessionId, remotePath)
	err = a.withFiles(sessionId, func(c *sftp.Client) error {
		return fileops.ChmodRecursive(c, raw, perm, recursive)
	})
	if err != nil && fileops.IsSftpSubsystemDenied(err) {
		err = a.withScpFallback(sessionId, func(ctx context.Context, scp *fileops.ScpClient) error {
			return scp.Chmod(ctx, raw, permOctal, recursive)
		})
	}
	if err == nil {
		if recursive {
			a.dirCache.invalidateTree(sessionId, remotePath)
		} else {
			a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(remotePath))
		}
	}
	return err
}

func (a *App) SftpReadText(sessionId, remotePath string) (string, error) {
	if err := validRemote(remotePath); err != nil {
		return "", err
	}
	raw := a.resolveRemoteRawPath(sessionId, remotePath)
	var content string
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		var err error
		content, err = fileops.ReadText(c, raw, a.store.AppPrefs().MaxEditFileSizeMB)
		return err
	})
	return content, err
}

func (a *App) SftpWriteText(sessionId, remotePath, content string) error {
	if err := validRemote(remotePath); err != nil {
		return err
	}
	raw := a.resolveRemoteRawPath(sessionId, remotePath)
	err := a.withFiles(sessionId, func(c *sftp.Client) error {
		fileops.InvalidateLargeFileHandle(c, raw)
		return fileops.WriteText(c, raw, content, a.store.AppPrefs().MaxEditFileSizeMB)
	})
	if err == nil {
		a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(remotePath))
	}
	return err
}

func (a *App) SftpReadEditableFile(sessionId, remotePath string, force bool) (model.EditableFile, error) {
	return a.SftpReadEditableFileWithEncoding(sessionId, remotePath, force, "")
}

func (a *App) SftpReadEditableFileWithEncoding(sessionId, remotePath string, force bool, encoding string) (model.EditableFile, error) {
	var result model.EditableFile
	if err := validRemote(remotePath); err != nil {
		return result, err
	}
	raw := a.resolveRemoteRawPath(sessionId, remotePath)
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		var err error
		result, err = fileops.ReadEditableWithEncoding(c, raw, force, encoding, a.store.AppPrefs().MaxEditFileSizeMB)
		result.Path = remotePath
		return err
	})
	return result, err
}

func (a *App) SftpWriteEditableFile(sessionId, remotePath, content, encoding string) error {
	if err := validRemote(remotePath); err != nil {
		return err
	}
	raw := a.resolveRemoteRawPath(sessionId, remotePath)
	err := a.withFiles(sessionId, func(c *sftp.Client) error {
		fileops.InvalidateLargeFileHandle(c, raw)
		return fileops.WriteEditable(c, raw, content, encoding, a.store.AppPrefs().MaxEditFileSizeMB)
	})
	if err == nil {
		a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(remotePath))
	}
	return err
}

func (a *App) SftpSaveEditableFile(sessionId, remotePath, content, encoding string, expectedModTime, expectedSize int64) (model.SftpSaveResult, error) {
	var result model.SftpSaveResult
	if err := validRemote(remotePath); err != nil {
		return result, err
	}
	raw := a.resolveRemoteRawPath(sessionId, remotePath)
	err := a.withFiles(sessionId, func(c *sftp.Client) error {
		fileops.InvalidateLargeFileHandle(c, raw)
		var err error
		result, err = fileops.WriteEditableChecked(c, raw, content, encoding, a.store.AppPrefs().MaxEditFileSizeMB, expectedModTime, expectedSize)
		return err
	})
	if err == nil && result.Saved {
		a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(remotePath))
	}
	return result, err
}

// buildConfigValidationCommand infers a safe read-only syntax check command for well-known ops config files.
func buildConfigValidationCommand(remotePath string) (tool, command string, ok bool) {
	clean := path.Clean(strings.TrimSpace(remotePath))
	base := strings.ToLower(path.Base(clean))
	lowerPath := strings.ToLower(clean)
	quoted := shellQuote(clean)
	switch {
	case base == "nginx.conf" || strings.Contains(lowerPath, "/nginx/") && strings.HasSuffix(base, ".conf"):
		return "nginx", "nginx -t", true
	case strings.HasSuffix(base, ".service") || strings.HasSuffix(base, ".timer") || strings.HasSuffix(base, ".socket"):
		return "systemd-analyze", "systemd-analyze verify " + quoted, true
	case base == "docker-compose.yml" || base == "docker-compose.yaml" || base == "compose.yml" || base == "compose.yaml" ||
		(strings.HasPrefix(base, "docker-compose.") && (strings.HasSuffix(base, ".yml") || strings.HasSuffix(base, ".yaml"))):
		return "docker compose", "(docker compose -f " + quoted + " config -q 2>&1 || docker-compose -f " + quoted + " config -q 2>&1)", true
	case base == "caddyfile":
		return "caddy", "caddy validate --config " + quoted, true
	case base == "haproxy.cfg":
		return "haproxy", "haproxy -c -f " + quoted, true
	case base == "sshd_config" || strings.Contains(lowerPath, "/sshd_config.d/"):
		return "sshd", "sshd -t -f " + quoted, true
	default:
		return "", "", false
	}
}

// SftpValidateRemoteConfig runs a read-only syntax check for recognized ops configs (nginx/systemd/compose/caddy/haproxy/sshd).
func (a *App) SftpValidateRemoteConfig(sessionId, remotePath string) (ConfigValidationResult, error) {
	if err := validRemote(remotePath); err != nil {
		return ConfigValidationResult{}, err
	}
	tool, cmd, ok := buildConfigValidationCommand(remotePath)
	if !ok {
		return ConfigValidationResult{Supported: false}, nil
	}
	var out ConfigValidationResult
	out.Supported = true
	out.Tool = tool
	out.Command = cmd
	err := a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		execCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		res, execErr := session.ExecCommand(execCtx, cmd)
		if execErr != nil {
			return execErr
		}
		out.Stdout = strings.TrimSpace(res.Stdout)
		out.Stderr = strings.TrimSpace(res.Stderr)
		out.ExitCode = res.ExitCode
		out.Passed = res.ExitCode == 0
		return nil
	})
	return out, err
}

// SftpRestoreFromBackup atomically restores `<remotePath>` from `<remotePath>.bak` after a failed config check.
func (a *App) SftpRestoreFromBackup(sessionId, remotePath string) error {
	if err := validRemote(remotePath); err != nil {
		return err
	}
	bakPath := remotePath + ".bak"
	content, err := a.SftpReadEditableFileWithEncoding(sessionId, bakPath, true, "")
	if err != nil {
		return fmt.Errorf("未找到备份文件 %s 或读取失败: %w", path.Base(bakPath), err)
	}
	return a.SftpWriteEditableFile(sessionId, remotePath, content.Content, content.Encoding)
}

func (a *App) SftpUploadDialog(sessionId, remoteDir string) ([]string, error) {
	if a.dialogs.SelectUploads == nil {
		return nil, errors.New("native file dialog is unavailable")
	}
	paths, err := a.dialogs.SelectUploads()
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return []string{}, nil
	}
	return a.SftpUploadPaths(sessionId, remoteDir, paths)
}

func (a *App) SftpUploadPaths(sessionId, remoteDir string, localPaths []string) ([]string, error) {
	if err := validRemote(remoteDir); err != nil {
		return nil, err
	}
	a.syncFileServicePrefs()
	var result []string
	err := a.withTransferSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		var err error
		result, err = a.files.UploadPathsWithPolicy(ctx, session.TransferFiles, session.RemoveUploadTemp, sessionId, remoteDir, localPaths, a.store.AppPrefs().SftpDefaultConflict)
		if err != nil && fileops.IsSftpSubsystemDenied(err) {
			client, release, ok := a.sessions.HostClient(session.Info().HostID)
			if !ok {
				return err
			}
			defer release()
			scp := &fileops.ScpClient{Client: client, FilenameEncoding: a.effectiveFilenameEncoding(sessionId)}
			uploaded := make([]string, 0, len(localPaths))
			for _, lp := range localPaths {
				dst := path.Join(remoteDir, filepath.Base(lp))
				if sErr := scp.UploadFile(ctx, lp, dst, nil); sErr != nil {
					return sErr
				}
				uploaded = append(uploaded, dst)
			}
			result = uploaded
			return nil
		}
		return err
	})
	if err == nil {
		a.dirCache.invalidateDir(sessionId, remoteDir)
	}
	return result, err
}

func (a *App) SftpUploadBytes(sessionId, remotePath, base64Data string) (string, error) {
	if err := validRemote(remotePath); err != nil {
		return "", err
	}
	data, err := base64.StdEncoding.DecodeString(base64Data)
	if err != nil {
		return "", errors.New("invalid base64 upload data")
	}
	err = a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		return a.files.UploadBytes(ctx, session.TransferFiles, session.RemoveUploadTemp, sessionId, remotePath, bytes.NewReader(data), int64(len(data)))
	})
	if err != nil {
		return "", err
	}
	a.dirCache.invalidateDir(sessionId, parentRemoteCachePath(remotePath))
	return remotePath, nil
}

func (a *App) SftpDownloadDialog(sessionId, remotePath string) (string, error) {
	if err := validRemote(remotePath); err != nil {
		return "", err
	}
	if a.dialogs.SelectDownload == nil {
		return "", errors.New("native file dialog is unavailable")
	}
	target, err := a.dialogs.SelectDownload(path.Base(remotePath))
	if err != nil || target == "" {
		return "", err
	}
	rawRemote := a.resolveRemoteRawPath(sessionId, remotePath)
	a.syncFileServicePrefs()
	err = a.withTransferSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		dErr := a.files.DownloadToPathWithPolicy(ctx, session.TransferFiles, sessionId, rawRemote, target, a.store.AppPrefs().SftpDefaultConflict)
		if dErr != nil && fileops.IsSftpSubsystemDenied(dErr) {
			client, release, ok := a.sessions.HostClient(session.Info().HostID)
			if !ok {
				return dErr
			}
			defer release()
			scp := &fileops.ScpClient{Client: client}
			return scp.DownloadFile(ctx, rawRemote, target, nil)
		}
		return dErr
	})
	if err != nil {
		return "", err
	}
	return target, nil
}

func (a *App) resolveDownloadDestDir(localDir string, firstRemote string) (string, error) {
	destDir := strings.TrimSpace(localDir)
	if destDir == "" {
		destDir = strings.TrimSpace(a.store.AppPrefs().DefaultDownloadDir)
	}
	if destDir == "" {
		switch {
		case a.dialogs.SelectDirectory != nil:
			chosen, err := a.dialogs.SelectDirectory()
			if err != nil || strings.TrimSpace(chosen) == "" {
				return "", err
			}
			destDir = chosen
		case a.dialogs.SelectDownload != nil:
			chosen, err := a.dialogs.SelectDownload(path.Base(strings.TrimRight(firstRemote, "/")))
			if err != nil || strings.TrimSpace(chosen) == "" {
				return "", err
			}
			destDir = filepath.Dir(chosen)
		default:
			return "", errors.New("native directory dialog is unavailable")
		}
	}
	return destDir, nil
}

// SftpDownloadPaths downloads one or more remote files/directories into localDir.
// Target directory precedence: explicit localDir -> AppPrefs.DefaultDownloadDir -> native directory dialog.
func (a *App) SftpDownloadPaths(sessionId string, remotePaths []string, localDir string) error {
	rawPaths, err := a.resolveRemoteRawPaths(sessionId, remotePaths)
	if err != nil || len(rawPaths) == 0 {
		return err
	}
	destDir, err := a.resolveDownloadDestDir(localDir, remotePaths[0])
	if err != nil || destDir == "" {
		return err
	}
	a.syncFileServicePrefs()
	return a.withTransferSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		return a.files.DownloadPathsWithPolicy(ctx, session.TransferFiles, sessionId, rawPaths, destDir, a.store.AppPrefs().SftpDefaultConflict)
	})
}

// SftpPackedDownloadPaths streams remote directories/files as tar(.gz) directly into local staging
// and atomically extracts into destDir on all platforms (including Windows), leaving zero archive on the server.
func (a *App) SftpPackedDownloadPaths(sessionId string, remotePaths []string, localDir string) error {
	if len(remotePaths) == 0 {
		return nil
	}
	for _, p := range remotePaths {
		if err := validRemote(p); err != nil {
			return err
		}
	}
	destDir, err := a.resolveDownloadDestDir(localDir, remotePaths[0])
	if err != nil || destDir == "" {
		return err
	}
	a.syncFileServicePrefs()
	return a.withTransferSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		if client, release, ok := a.sessions.HostClient(session.Info().HostID); ok {
			defer release()
			return a.files.PackedDownloadPaths(ctx, client, session.TransferFiles, a.dataDir, sessionId, remotePaths, destDir)
		}
		return a.files.DownloadPathsWithPolicy(ctx, session.TransferFiles, sessionId, remotePaths, destDir, a.store.AppPrefs().SftpDefaultConflict)
	})
}

func (a *App) GetTransfer(id string) (model.TransferProgress, error) {
	return a.files.GetTransfer(id)
}

func (a *App) SftpListTransfers() ([]model.TransferRecord, error) {
	a.syncFileServicePrefs()
	return a.files.ListTransfers(), nil
}

func (a *App) SftpListTransferChildren(parentId string) ([]model.TransferRecord, error) {
	return a.files.ListTransferChildren(parentId), nil
}

func (a *App) SftpPauseTransfer(transferId string) error {
	return a.files.Pause(transferId)
}

func (a *App) SftpResumeTransfer(transferId string) error {
	a.syncFileServicePrefs()
	previousID, peer, err := a.files.ResumeTarget(transferId)
	if err != nil {
		return err
	}
	sessionID, err := a.sessions.TransferSessionID(previousID, peer)
	if err != nil {
		return err
	}
	return a.withTransferSession(sessionID, func(ctx context.Context, session *sshclient.Session) error {
		if err := a.files.ResumeTransfer(ctx, session.TransferFiles, session.RemoveUploadTemp, transferId); err != nil {
			return err
		}
		if rec, err := a.files.GetTransferRecord(transferId); err == nil && rec.Direction == "upload" {
			a.dirCache.invalidateTree(sessionID, rec.RemotePath)
		}
		return nil
	})
}

func (a *App) SftpClearCompletedTransfers() error {
	a.files.ClearCompletedTransfers()
	return nil
}

func (a *App) SftpRemoveTransfer(transferId string) error {
	return a.files.RemoveTransfer(transferId)
}

func (a *App) SftpResolveConflict(transferId, action string, applyToAll bool) error {
	return a.files.ResolveConflict(transferId, action, applyToAll)
}

func (a *App) SftpPendingConflicts() ([]model.SftpConflictItem, error) {
	return a.files.PendingConflicts(), nil
}

func (a *App) SftpRelayTransfer(srcID, srcPath, dstID, dstPath string) (string, error) {
	return a.SftpRelayTransferOverwrite(srcID, srcPath, dstID, dstPath, false)
}

func (a *App) SftpRelayTransferOverwrite(srcID, srcPath, dstID, dstPath string, overwrite bool) (string, error) {
	if err := validRemote(srcPath); err != nil {
		return "", err
	}
	if err := validRemote(dstPath); err != nil {
		return "", err
	}
	base := path.Base(dstPath)
	if base == "." || base == ".." || base == "/" {
		return "", errors.New("destination must name a file or directory")
	}
	src, err := a.sessions.Session(srcID)
	if err != nil {
		return "", err
	}
	dst, err := a.sessions.Session(dstID)
	if err != nil {
		return "", err
	}
	from, to := src.Info(), dst.Info()
	sameEndpoint := from.HostID == to.HostID || (strings.EqualFold(from.Host, to.Host) && from.Port == to.Port)

	// Same-host fast path: try zero-network remote `cp -a` before falling back to SFTP memory relay.
	if sameEndpoint {
		if client, release, ok := a.sessions.HostClient(from.HostID); ok {
			cpCtx, cancel := context.WithTimeout(a.ctx, 2*time.Minute)
			cpErr := fileops.TryRemoteSameHostCopy(cpCtx, client, srcPath, dstPath, overwrite)
			cancel()
			release()
			if cpErr == nil {
				a.dirCache.invalidateDir(dstID, parentRemoteCachePath(dstPath))
				return "fast-cp-" + strconv.FormatInt(time.Now().UnixMilli(), 10), nil
			}
		}
	}

	parent, done, err := a.backgroundWork()
	if err != nil {
		return "", err
	}
	srcCtx, releaseSrc, err := src.Work()
	if err != nil {
		done()
		return "", err
	}
	dstCtx, releaseDst, err := dst.Work()
	if err != nil {
		releaseSrc()
		done()
		return "", err
	}
	ctx, cancel := context.WithCancel(parent)
	unSrc := context.AfterFunc(srcCtx, cancel)
	unDst := context.AfterFunc(dstCtx, cancel)
	release := func() {
		unSrc()
		unDst()
		cancel()
		releaseDst()
		releaseSrc()
		done()
	}
	sc, closeSrc, err := src.TransferFiles(ctx)
	if err != nil {
		release()
		return "", err
	}
	dc, closeDst, err := dst.TransferFiles(ctx)
	if err != nil {
		closeSrc()
		release()
		return "", err
	}
	closeChannels := sync.OnceFunc(func() { closeDst(); closeSrc() })
	progress := model.TransferProgress{SessionID: dstID, SrcSessionID: srcID, DstSessionID: dstID, SrcPath: srcPath, RemotePath: dstPath, FileName: base, Direction: "relay"}
	return a.files.StartRelay(ctx, cancel, sc, dc, sameEndpoint, overwrite, progress, func() {
		a.dirCache.invalidateDir(dstID, parentRemoteCachePath(dstPath))
		closeChannels()
		release()
	}, func(remove func(*sftp.Client) error) error {
		closeChannels()
		return dst.CleanupTransfer(30*time.Second, remove)
	})
}

func (a *App) SftpCancelTransfer(transferId string) error {
	return a.files.Cancel(transferId)
}
