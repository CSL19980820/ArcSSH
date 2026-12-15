package app

import (
	"arcssh/internal/sshbridge"
	"errors"
	"fmt"
	"strings"
	"sync"
)

var (
	sshBridgeMu   sync.Mutex
	sshBridgeApps = make(map[*App]*sshbridge.Server)
)

func (a *App) ensureSSHBridgeStarted() error {
	if a == nil {
		return errors.New("app is nil")
	}
	sshBridgeMu.Lock()
	srv := sshBridgeApps[a]
	if srv == nil {
		srv = sshbridge.New(a.dataDir, a.resolveBridgeAlias)
		if a.store != nil {
			srv.SetReadOnly(a.store.AppPrefs().BridgeReadOnly)
		}
		sshBridgeApps[a] = srv
	}
	sshBridgeMu.Unlock()
	return srv.Start()
}

func (a *App) sshBridgeServer() *sshbridge.Server {
	sshBridgeMu.Lock()
	defer sshBridgeMu.Unlock()
	return sshBridgeApps[a]
}

// CloseSshBridge shuts down the in-process native SSH Bridge cleanly.
func (a *App) CloseSshBridge() {
	sshBridgeMu.Lock()
	srv := sshBridgeApps[a]
	delete(sshBridgeApps, a)
	sshBridgeMu.Unlock()
	if srv != nil {
		_ = srv.Close()
	}
}

func (a *App) resolveBridgeAlias(alias string) (*sshbridge.TargetLease, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	srv := a.sshBridgeServer()
	if srv == nil {
		return nil, errors.New("SSH Bridge server is not running")
	}
	target, ok := srv.LookupTarget(alias)
	if !ok {
		return nil, fmt.Errorf("未找到桥接主机映射 %q（请重新在 ArcSSH 中打开）", alias)
	}
	client, release, ok := a.sessions.HostClient(target.HostID)
	if !ok {
		return nil, fmt.Errorf("主机 %q 的 SSH 会话已断开，请先在 ArcSSH 中重连", target.HostName)
	}
	readOnly := target.ReadOnly || srv.ReadOnly()
	if h, ok := a.sessionHostConfig(target.SessionID); ok {
		if h.ReadOnly {
			readOnly = true
		}
	}
	return &sshbridge.TargetLease{
		Client:       client,
		HostID:       target.HostID,
		HostName:     target.HostName,
		ReadOnly:     readOnly,
		IsProduction: target.IsProduction,
		Release:      release,
	}, nil
}

// SftpListLocalEditors probes locally installed remote-capable IDEs (VS Code, Cursor, Windsurf, Zed).
func (a *App) SftpListLocalEditors() ([]sshbridge.DetectedEditor, error) {
	return sshbridge.DetectInstalledEditors(), nil
}

// SftpGetBridgeStatus returns the running status, active connections, and read-only guard state.
func (a *App) SftpGetBridgeStatus() (sshbridge.Status, error) {
	_ = a.ensureSSHBridgeStarted()
	srv := a.sshBridgeServer()
	if srv == nil {
		return sshbridge.Status{}, nil
	}
	return srv.Status(), nil
}

// SftpSetBridgeReadOnly toggles global Bridge Read-Only SFTP protection mode.
func (a *App) SftpSetBridgeReadOnly(readOnly bool) error {
	if err := a.ensureSSHBridgeStarted(); err != nil {
		return err
	}
	if srv := a.sshBridgeServer(); srv != nil {
		srv.SetReadOnly(readOnly)
	}
	if a.store != nil {
		prefs := a.store.AppPrefs()
		prefs.BridgeReadOnly = readOnly
		_ = a.store.SaveAppPrefs(prefs)
	}
	return nil
}

// SftpSetupBridgeSSHConfig ensures the static `# BEGIN ARCSSH BRIDGE` / `Host *.arcssh` block
// is installed in ~/.ssh/config pointing at the stable arcssh-mcp proxy binary (zero credentials).
func (a *App) SftpSetupBridgeSSHConfig() (string, error) {
	if err := a.ensureSSHBridgeStarted(); err != nil {
		return "", err
	}
	srv := a.sshBridgeServer()
	if srv == nil {
		return "", errors.New("SSH Bridge 启动失败")
	}
	// Try installing stable binary so ~/.ssh/config survives app upgrades.
	_, _ = a.InstallMcpBinary()
	binPath := a.preferredMcpBinary()
	if strings.TrimSpace(binPath) == "" {
		return "", errors.New("未找到 arcssh-mcp 代理二进制，请先构建或安装 ArcSSH")
	}
	return sshbridge.EnsureUserSSHConfig(binPath, srv.KnownHostsPath())
}

// SftpOpenInLocalIDE opens a remote directory or file directly in VS Code / Cursor / Windsurf / Zed
// over ArcSSH's zero-credential in-process SSH Bridge.
func (a *App) SftpOpenInLocalIDE(sessionId, remotePath, editorId string, isDir bool) (string, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", err
	}
	if err := validRemote(remotePath); err != nil {
		return "", err
	}
	sess, err := a.sessions.Session(sessionId)
	if err != nil {
		return "", err
	}
	if _, err := a.SftpSetupBridgeSSHConfig(); err != nil {
		return "", fmt.Errorf("配置本地 SSH Bridge 失败: %w", err)
	}
	srv := a.sshBridgeServer()
	info := sess.Info()

	var isProd, isRO bool
	if h, ok := a.sessionHostConfig(sessionId); ok {
		isProd = h.IsProduction
		isRO = h.ReadOnly
	}
	alias := sshbridge.MakeHostAlias(info.HostName, sessionId)
	srv.RegisterTarget(sshbridge.BridgeTarget{
		Alias:        alias,
		SessionID:    sessionId,
		HostID:       info.HostID,
		HostName:     info.HostName,
		ReadOnly:     isRO,
		IsProduction: isProd,
	})

	if err := sshbridge.LaunchEditor(editorId, "", alias, remotePath, isDir); err != nil {
		return "", err
	}

	if isProd && a.emit != nil {
		a.emit("sshbridge:production-warning", map[string]any{
			"sessionId":  sessionId,
			"hostName":   info.HostName,
			"remotePath": remotePath,
			"editorId":   editorId,
			"readOnly":   isRO || srv.ReadOnly(),
		})
	}
	return alias, nil
}

// SftpHandleOsc7337 processes a remote terminal OSC 7337 request (e.g. `open;vscode;/opt/app`)
// and launches the local IDE directly into that remote path via SSH Bridge.
func (a *App) SftpHandleOsc7337(sessionId, payload string) (string, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", err
	}
	editorID, remotePath, isDir, err := sshbridge.ParseOsc7337Payload(payload)
	if err != nil {
		return "", err
	}
	return a.SftpOpenInLocalIDE(sessionId, remotePath, editorID, isDir)
}
