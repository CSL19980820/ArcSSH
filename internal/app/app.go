package app

import (
	"arcssh/internal/charset"
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/paths"
	"arcssh/internal/piagent"
	"arcssh/internal/service"
	fileops "arcssh/internal/sftp"
	"arcssh/internal/sshclient"
	"arcssh/internal/store"
	"arcssh/internal/version"
	"arcssh/internal/ws"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type Emitter interface {
	Emit(string, any)
}

type EmitterFunc func(string, any)

func (f EmitterFunc) Emit(name string, value any) { f(name, value) }

type Dialogs struct {
	SelectPrivateKey func() (string, error)
	SelectUploads    func() ([]string, error)
	SelectDownload   func(string) (string, error)
	SelectDirectory  func() (string, error)
	SelectSkill      func() (string, error)
	SaveTextFile     func(defaultName string) (string, error)
	ForceQuit        func()
	HideToTray       func()
}

type LaunchIntent struct {
	OpenDir string                     `json:"openDir,omitempty"`
	SSHReq  *model.QuickConnectRequest `json:"sshReq,omitempty"`
}

type App struct {
	dataDir             string
	dataDirMode         string
	engine              *mcpcore.Engine
	bridge              *mcpbridge.Server
	pi                  *piagent.Runtime
	mcpSettings         sync.Mutex
	store               *store.Store
	keys                *sshclient.KnownHosts
	sessions            *sshclient.Manager
	ws                  *ws.Server
	files               *fileops.Service
	dirCache            *sftpDirCache
	dialogs             Dialogs
	ctx                 context.Context
	cancel              context.CancelFunc
	collector           service.Collector
	serviceCancel       context.CancelFunc
	streamMonMu         sync.Mutex
	streamMonitors      map[string]*streamMonitorTask
	probeMu             sync.Mutex
	probeCancel         context.CancelFunc
	probeWork           sync.WaitGroup
	ephemeralMu         sync.Mutex
	ephemeralHosts      map[string]model.HostConfig
	sessionHostIDs      map[string]string
	launchMu            sync.Mutex
	pendingLaunch       *LaunchIntent
	hotkeyHookMu        sync.RWMutex
	onGlobalHotkeyApply func(string) error
	shutdownErr         error
	shutdownOnce        sync.Once
	shutdownDone        chan struct{}
	emit                func(string, any)
}

func New(dataDir string, emitter Emitter, dialogs Dialogs) (*App, error) {
	if strings.TrimSpace(dataDir) != "" {
		return NewResolved(paths.Resolution{Dir: filepath.Clean(dataDir), Mode: paths.ModeEnv}, emitter, dialogs)
	}
	resolved, err := paths.ResolveDataDir()
	if err != nil {
		return nil, err
	}
	return NewResolved(resolved, emitter, dialogs)
}

// NewResolved reuses the desktop's directory choice for settings and the bridge.
func NewResolved(resolved paths.Resolution, emitter Emitter, dialogs Dialogs) (*App, error) {
	dataDir := resolved.Dir
	vault, err := store.Open(dataDir)
	if err != nil {
		return nil, err
	}
	terminal, err := ws.New()
	if err != nil {
		return nil, errors.Join(err, vault.Close())
	}
	emit := emitter.Emit
	keys := sshclient.NewKnownHosts(dataDir, emit)
	dialer := &sshclient.Dialer{Store: vault, Keys: keys}
	sessions := sshclient.NewManager(dialer, emit, terminal.BaseURL, terminal.Token, terminal.ShellInfo)
	terminal.Sessions = sessions
	terminal.Start()
	ctx, cancel := context.WithCancel(context.Background())
	a := &App{
		dataDir:        dataDir,
		dataDirMode:    resolved.Mode,
		store:          vault,
		keys:           keys,
		sessions:       sessions,
		ws:             terminal,
		files:          fileops.New(emit),
		dirCache:       newSftpDirCache(),
		dialogs:        dialogs,
		ctx:            ctx,
		cancel:         cancel,
		ephemeralHosts: make(map[string]model.HostConfig),
		sessionHostIDs: make(map[string]string),
		shutdownDone:   make(chan struct{}),
		emit:           emit,
	}
	if basePrompt := dialer.PromptAuth; basePrompt != nil {
		dialer.PromptAuth = func(pCtx context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
			if ch.Title == "security-key" {
				return a.promptFidoChallenge(pCtx, ch)
			}
			return basePrompt(pCtx, ch)
		}
	}
	if err := a.startMCP(dataDir); err != nil {
		cancel()
		sessions.Shutdown()
		return nil, errors.Join(err, terminal.Shutdown(context.Background()), vault.Close())
	}
	a.InitTerminalExtensions()
	a.InitSftpEnhancements()
	a.InitVaultOps()
	return a, nil
}

// SetPendingLaunchIntent queues initial CLI args (--open-dir / ssh://) until the frontend subscribes.
func (a *App) SetPendingLaunchIntent(openDir string, sshReq *model.QuickConnectRequest) {
	if strings.TrimSpace(openDir) == "" && sshReq == nil {
		return
	}
	a.launchMu.Lock()
	var reqCopy *model.QuickConnectRequest
	if sshReq != nil {
		c := *sshReq
		reqCopy = &c
	}
	a.pendingLaunch = &LaunchIntent{
		OpenDir: strings.TrimSpace(openDir),
		SSHReq:  reqCopy,
	}
	a.launchMu.Unlock()
}

// ConsumePendingLaunchIntent pops any queued startup launch intent once the frontend is mounted.
func (a *App) ConsumePendingLaunchIntent() (*LaunchIntent, error) {
	a.launchMu.Lock()
	defer a.launchMu.Unlock()
	out := a.pendingLaunch
	a.pendingLaunch = nil
	return out, nil
}

// SetGlobalHotkeyHook registers the desktop-layer native hotkey updater invoked on prefs save.
func (a *App) SetGlobalHotkeyHook(fn func(string) error) {
	a.hotkeyHookMu.Lock()
	a.onGlobalHotkeyApply = fn
	a.hotkeyHookMu.Unlock()
}

func (a *App) invalidateMcpApprovals(reason string) {
	if a.engine != nil {
		a.engine.InvalidatePendingAndGrants(reason)
	}
}

func (a *App) GetAppBuildInfo() (model.BuildInfo, error) {
	v := version.Current(a.dataDir, a.dataDirMode)
	return model.BuildInfo{
		Version:     v.Version,
		Commit:      v.Commit,
		BuildDate:   v.BuildDate,
		OS:          v.OS,
		Arch:        v.Arch,
		DataDir:     v.DataDir,
		DataDirMode: v.DataDirMode,
	}, nil
}

func (a *App) OpenDataDir() error {
	return paths.OpenDir(a.dataDir)
}

func Shutdown(ctx context.Context, a *App) error {
	a.shutdownOnce.Do(func() {
		a.probeMu.Lock()
		a.cancel()
		a.probeMu.Unlock()
		a.StopHostProbing()
		a.StopServiceProbing()
		go func() {
			defer close(a.shutdownDone)
			var (
				wg        sync.WaitGroup
				bridgeErr error
				wsErr     error
			)
			wg.Add(8)
			go func() {
				defer wg.Done()
				wsErr = a.ws.Shutdown(ctx)
			}()
			go func() {
				defer wg.Done()
				a.pi.Wait()
			}()
			go func() {
				defer wg.Done()
				if a.engine != nil && a.engine.Jobs != nil {
					a.engine.Jobs.StopAll()
				}
				bridgeErr = a.bridge.Close()
			}()
			go func() {
				defer wg.Done()
				a.sessions.Shutdown()
			}()
			go func() {
				defer wg.Done()
				a.probeWork.Wait()
			}()
			go func() {
				defer wg.Done()
				a.ShutdownTerminalExtensions()
			}()
			go func() {
				defer wg.Done()
				a.CloseSftpEnhancements()
			}()
			go func() {
				defer wg.Done()
				a.ShutdownVaultOps()
			}()
			waitDone := make(chan struct{})
			go func() {
				wg.Wait()
				close(waitDone)
			}()
			select {
			case <-waitDone:
			case <-ctx.Done():
			}
			a.ephemeralMu.Lock()
			clear(a.ephemeralHosts)
			clear(a.sessionHostIDs)
			a.ephemeralMu.Unlock()
			a.shutdownErr = errors.Join(wsErr, bridgeErr, a.store.Close())
		}()
	})
	select {
	case <-a.shutdownDone:
		return a.shutdownErr
	case <-ctx.Done():
		return ctx.Err()
	}
}

func ServePTY(a *App, w http.ResponseWriter, r *http.Request) { a.ws.ServePTY(w, r) }

// DesktopTrayHosts keeps the quick-connect menu outside the web bindings.
// Never populate the native menu until the vault is available.
func DesktopTrayHosts(a *App) ([]model.HostSummary, bool) {
	st, err := a.GetAppLockStatus()
	if err != nil || st.Locked {
		return nil, false
	}
	return a.store.QuickConnectHosts(), true
}

func (a *App) ListHosts() (model.HostListPayload, error) { return a.store.ListHosts(), nil }

func (a *App) SaveGroup(group model.Group) (model.Group, error) {
	group.Name = strings.TrimSpace(group.Name)
	if group.Name == "" {
		return model.Group{}, errors.New("group name is required")
	}
	saved, err := a.store.SaveGroup(group)
	if err == nil {
		a.invalidateMcpApprovals("host_changed")
	}
	return saved, err
}

func (a *App) DeleteGroup(groupId string) error {
	err := a.store.DeleteGroup(groupId)
	if err == nil {
		a.invalidateMcpApprovals("host_changed")
	}
	return err
}

func (a *App) SaveHost(cfg model.HostConfig) (model.HostSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.HostSummary{}, err
	}
	allowInheritedUser := strings.TrimSpace(cfg.IdentityID) != ""
	if !allowInheritedUser && strings.TrimSpace(cfg.GroupID) != "" && a.store != nil {
		if resolved, rErr := a.store.ResolveHostConfig(cfg); rErr == nil && strings.TrimSpace(resolved.Auth.Username) != "" {
			allowInheritedUser = true
		}
	}
	if err := normalizeHostWithOptions(&cfg, true, allowInheritedUser); err != nil {
		return model.HostSummary{}, err
	}
	saved, err := a.store.SaveHost(cfg)
	if err == nil {
		a.invalidateMcpApprovals("host_changed")
	}
	return saved, err
}

func normalizeHost(h *model.HostConfig, requireName bool) error {
	return normalizeHostWithOptions(h, requireName, false)
}

func normalizeHostWithOptions(h *model.HostConfig, requireName bool, allowInheritedUser bool) error {
	h.Name = strings.TrimSpace(h.Name)
	h.Host = strings.Trim(strings.TrimSpace(h.Host), "[]")
	h.Auth.Username = strings.TrimSpace(h.Auth.Username)
	h.CredentialKeyID = strings.TrimSpace(h.CredentialKeyID)
	h.IdentityID = strings.TrimSpace(h.IdentityID)
	h.ProxyProfileID = strings.TrimSpace(h.ProxyProfileID)
	h.TerminalThemeID = strings.TrimSpace(h.TerminalThemeID)
	h.ProxyCommand = strings.TrimSpace(h.ProxyCommand)
	if requireName && h.Name == "" {
		return errors.New("host name is required")
	}
	if h.Port == 0 {
		h.Port = 22
	}
	if err := validateEndpoint(h.Host, h.Port); err != nil {
		return err
	}
	h.Color = strings.ToLower(strings.TrimSpace(h.Color))
	switch h.Color {
	case "", "red", "orange", "blue", "green", "purple":
	default:
		return fmt.Errorf("unsupported host color %q", h.Color)
	}
	if strings.ContainsAny(h.Auth.Username, "\r\n\x00") || (!allowInheritedUser && h.Auth.Username == "") {
		return errors.New("SSH username is required")
	}
	if h.Auth.Method == "" {
		h.Auth.Method = "password"
	}
	supported := []string{"password", "key", "keyboard-interactive", "agent"}
	if !slices.Contains(supported, h.Auth.Method) {
		return fmt.Errorf("unsupported authentication method %q", h.Auth.Method)
	}
	if len(h.Auth.AuthOrder) == 0 {
		h.Auth.AuthOrder = []string{"key", "password", "keyboard-interactive"}
	}
	for _, method := range h.Auth.AuthOrder {
		if !slices.Contains(supported, method) {
			return fmt.Errorf("unsupported authentication method %q", method)
		}
	}
	if h.Jump.Enabled && h.Jump.HostID == "" {
		return errors.New("ProxyJump host is required")
	}
	if h.Proxy.Type == "" {
		h.Proxy.Type = "none"
	}
	switch h.Proxy.Type {
	case "none":
	case "socks5", "http":
		h.Proxy.Host = strings.Trim(strings.TrimSpace(h.Proxy.Host), "[]")
		if err := validateEndpoint(h.Proxy.Host, h.Proxy.Port); err != nil {
			return fmt.Errorf("proxy: %w", err)
		}
	default:
		return fmt.Errorf("unsupported proxy type %q", h.Proxy.Type)
	}
	h.RemoteFilenameEncoding = strings.TrimSpace(h.RemoteFilenameEncoding)
	if h.RemoteFilenameEncoding != "" {
		norm, ok := charset.Normalize(h.RemoteFilenameEncoding)
		if !ok {
			return fmt.Errorf("unsupported remote filename encoding %q", h.RemoteFilenameEncoding)
		}
		h.RemoteFilenameEncoding = strings.ToLower(norm)
	}
	p := &h.Prefs
	if p.TimeoutMs == 0 {
		p.TimeoutMs = 10000
	}
	if p.KeepaliveMaxCount == 0 {
		p.KeepaliveMaxCount = 5
	}
	if p.MonitorIntervalMs == 0 {
		p.MonitorIntervalMs = 2000
	}
	const maxDurationMs = int64((1<<63 - 1) / time.Millisecond)
	if p.TimeoutMs < 0 || int64(p.TimeoutMs) > maxDurationMs || p.KeepaliveMs < 0 || int64(p.KeepaliveMs) > maxDurationMs ||
		p.KeepaliveMaxCount < 1 || p.MonitorIntervalMs < 0 || int64(p.MonitorIntervalMs) > maxDurationMs {
		return errors.New("invalid host timeout, keepalive, or monitor interval")
	}
	if p.TermType == "" {
		p.TermType = "xterm-256color"
	}
	p.Encoding = strings.TrimSpace(p.Encoding)
	if p.Encoding == "" {
		p.Encoding = "utf-8"
	} else {
		norm, ok := charset.Normalize(p.Encoding)
		if !ok {
			return fmt.Errorf("unsupported terminal encoding %q", p.Encoding)
		}
		p.Encoding = strings.ToLower(norm)
	}
	return nil
}

func validateEndpoint(host string, port int) error {
	if host == "" || strings.ContainsAny(host, " \t\r\n\x00/\\@[]") || strings.HasPrefix(host, "-") {
		return errors.New("invalid host address")
	}
	if strings.Contains(host, ":") {
		addr, _, _ := strings.Cut(host, "%")
		if net.ParseIP(addr) == nil {
			return errors.New("invalid IPv6 address")
		}
	}
	if port < 1 || port > 65535 {
		return errors.New("port must be between 1 and 65535")
	}
	return nil
}

func normalizeTermSize(cols, rows int) (int, int) {
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	return cols, rows
}

func (a *App) GetHostForEdit(hostId string) (model.HostConfig, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.HostConfig{}, err
	}
	return a.store.GetHostForEdit(hostId)
}
func (a *App) DeleteHost(hostId string) error {
	return a.DeleteHosts([]string{hostId})
}
func (a *App) DeleteHosts(hostIDs []string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	err := a.store.DeleteHosts(hostIDs)
	if err == nil && len(hostIDs) > 0 {
		a.invalidateMcpApprovals("host_changed")
	}
	return err
}
func (a *App) DuplicateHost(hostId string) (model.HostSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.HostSummary{}, err
	}
	saved, err := a.store.DuplicateHost(hostId)
	if err == nil {
		a.invalidateMcpApprovals("host_changed")
	}
	return saved, err
}
func (a *App) ToggleFavorite(hostId string, favorite bool) error {
	return a.store.ToggleFavorite(hostId, favorite)
}
func (a *App) CopyConnectionInfo(hostId string, includeSecret bool) (string, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", err
	}
	return a.store.CopyConnectionInfo(hostId, includeSecret)
}

func (a *App) SaveAppPrefs(prefs model.AppPrefs) error {
	if prefs.FontSize < 1 || prefs.Scrollback < 0 {
		return errors.New("invalid terminal font size or scrollback")
	}
	prev := a.store.AppPrefs()
	if err := a.store.SaveAppPrefs(prefs); err != nil {
		return err
	}
	_ = a.SyncSessionLogPolicy(prefs.SessionLogEnabled, prefs.SessionLogMaxMB, prefs.SessionLogRetentionDays)
	a.syncFileServicePrefs()
	if srv := a.sshBridgeServer(); srv != nil {
		srv.SetReadOnly(prefs.BridgeReadOnly)
	}
	if prev.GlobalHotkey != prefs.GlobalHotkey {
		a.hotkeyHookMu.RLock()
		hook := a.onGlobalHotkeyApply
		a.hotkeyHookMu.RUnlock()
		if hook != nil {
			if err := hook(prefs.GlobalHotkey); err != nil {
				return err
			}
		}
	}
	return nil
}

func (a *App) SelectPrivateKeyFile() (string, error) {
	if a.dialogs.SelectPrivateKey == nil {
		return "", errors.New("native file dialog is unavailable")
	}
	return a.dialogs.SelectPrivateKey()
}

func (a *App) ListLocalSSHKeys() ([]string, error) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return []string{}, nil
	}
	return scanSSHKeyDir(filepath.Join(home, ".ssh")), nil
}

func scanSSHKeyDir(sshDir string) []string {
	entries, err := os.ReadDir(sshDir)
	if err != nil {
		return []string{}
	}
	const maxKeyBytes = 64 << 10
	keys := make([]string, 0, 8)
	for _, entry := range entries {
		name := entry.Name()
		lower := strings.ToLower(name)
		if strings.HasSuffix(lower, ".pub") ||
			strings.HasSuffix(lower, ".bak") ||
			strings.HasSuffix(lower, ".old") ||
			strings.HasSuffix(lower, ".log") ||
			strings.HasSuffix(lower, ".txt") ||
			strings.HasSuffix(lower, ".md") ||
			strings.HasSuffix(lower, ".json") ||
			strings.HasPrefix(lower, "known_hosts") ||
			strings.HasPrefix(lower, "authorized_keys") ||
			lower == "config" ||
			strings.HasPrefix(lower, "config.") ||
			lower == "environment" ||
			lower == "rc" ||
			lower == ".ds_store" {
			continue
		}
		fullPath := filepath.Join(sshDir, name)
		info, err := os.Stat(fullPath)
		if err != nil || info.IsDir() || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxKeyBytes {
			continue
		}
		if !looksLikePrivateKeyFile(fullPath) {
			continue
		}
		keys = append(keys, fullPath)
	}
	priority := func(p string) int {
		switch strings.ToLower(filepath.Base(p)) {
		case "id_ed25519":
			return 0
		case "id_rsa":
			return 1
		case "id_ecdsa":
			return 2
		default:
			return 3
		}
	}
	slices.SortFunc(keys, func(a, b string) int {
		pa, pb := priority(a), priority(b)
		if pa != pb {
			return pa - pb
		}
		return strings.Compare(strings.ToLower(a), strings.ToLower(b))
	})
	return keys
}

func looksLikePrivateKeyFile(fullPath string) bool {
	f, err := os.Open(fullPath)
	if err != nil {
		return false
	}
	defer f.Close()
	var buf [256]byte
	n, _ := f.Read(buf[:])
	head := string(buf[:n])
	return strings.Contains(head, "PRIVATE KEY-----") || strings.Contains(head, "PuTTY-User-Key-File")
}

func (a *App) SaveTextFileDialog(defaultName, content string) (string, error) {
	safeDefault := strings.TrimSpace(filepath.Base(defaultName))
	if safeDefault == "" || safeDefault == "." || safeDefault == ".." {
		safeDefault = "terminal.log"
	}
	var (
		target string
		err    error
	)
	switch {
	case a.dialogs.SaveTextFile != nil:
		target, err = a.dialogs.SaveTextFile(safeDefault)
	case a.dialogs.SelectDownload != nil:
		target, err = a.dialogs.SelectDownload(safeDefault)
	default:
		return "", errors.New("native save dialog is unavailable")
	}
	if err != nil || strings.TrimSpace(target) == "" {
		return "", err
	}
	if err := store.WriteAtomic(target, []byte(content)); err != nil {
		return "", err
	}
	return target, nil
}

func (a *App) ForceQuit() error {
	if a.dialogs.ForceQuit != nil {
		a.dialogs.ForceQuit()
	}
	return nil
}

func (a *App) HideToTray() error {
	if a.dialogs.HideToTray != nil {
		a.dialogs.HideToTray()
	}
	return nil
}

func (a *App) GetAppPrefs() model.AppPrefs {
	return a.store.AppPrefs()
}

func (a *App) CloseAllSessions() error {
	sessions, err := a.ListSessions()
	if err != nil {
		return err
	}
	var wg sync.WaitGroup
	for _, s := range sessions {
		sid := s.SessionID
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = a.CloseSession(sid)
		}()
	}
	wg.Wait()
	return nil
}

func (a *App) TestConnection(cfg model.HostConfig) (model.TestConnectResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.TestConnectResult{}, err
	}
	if a.store != nil {
		if resolved, err := a.store.ResolveHostConfig(cfg); err == nil {
			cfg = resolved
		}
	}
	if err := normalizeHost(&cfg, false); err != nil {
		return model.TestConnectResult{}, err
	}
	ctx, finish, err := a.backgroundWork()
	if err != nil {
		return model.TestConnectResult{}, err
	}
	defer finish()
	conn, err := a.sessions.Dialer.Connect(ctx, cfg, true, false)
	var unknown *sshclient.UntrustedKeyError
	switch {
	case errors.As(err, &unknown):
		return model.TestConnectResult{HostKeyPending: &unknown.Challenge}, nil
	case err != nil:
		return model.TestConnectResult{Error: err.Error()}, nil
	}
	defer conn.Close()
	setup, cancel := context.WithTimeout(ctx, time.Duration(cfg.Prefs.TimeoutMs)*time.Millisecond)
	defer cancel()
	stop := context.AfterFunc(setup, conn.Close)
	defer stop()
	name, version, _, err := monitor.Identity(setup, conn.Client)
	result := model.TestConnectResult{OK: true, LatencyMs: conn.Latency.Milliseconds(), OSName: name, OSVersion: version}
	if err != nil {
		result.Error = err.Error()
	}
	return result, nil
}

func (a *App) RespondHostKey(challengeId string, accept bool) error {
	return a.keys.Respond(challengeId, accept)
}

func (a *App) RespondAuthPrompt(challengeId string, answers []string, accept bool) error {
	secret := ""
	if len(answers) > 0 {
		secret = answers[0]
	}
	if a.resolveFidoChallenge(challengeId, secret, !accept) {
		return nil
	}
	return a.sessions.RespondAuthPrompt(challengeId, answers, accept)
}

func (a *App) ConnectHost(hostId string) (model.SessionInfo, error) {
	return a.ConnectHostWithSize(hostId, 80, 24)
}

func (a *App) ConnectHostWithSize(hostId string, cols, rows int) (model.SessionInfo, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.SessionInfo{}, err
	}
	cols, rows = normalizeTermSize(cols, rows)
	h, err := a.store.ResolveHostForConnect(hostId)
	if err != nil {
		return model.SessionInfo{}, err
	}
	info, err := a.sessions.ConnectWithSize(h, cols, rows)
	if err != nil {
		return model.SessionInfo{}, err
	}
	info.Encoding = sessionEncoding(h.Prefs.Encoding)
	a.ephemeralMu.Lock()
	a.sessionHostIDs[info.SessionID] = hostId
	a.ephemeralMu.Unlock()
	if err := a.store.RecordUsage(hostId); err != nil {
		warning := fmt.Sprintf("record connection usage: %v", err)
		if info.Error != "" {
			warning = info.Error + "; " + warning
		}
		info.Error = warning
	}
	return info, nil
}

func (a *App) QuickConnect(req model.QuickConnectRequest) (model.SessionInfo, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.SessionInfo{}, err
	}
	host := strings.TrimSpace(req.Host)
	username := strings.TrimSpace(req.Username)
	name := strings.TrimSpace(req.Name)
	if name == "" && host != "" {
		if username != "" {
			name = username + "@" + host
		} else {
			name = host
		}
	}
	method := strings.TrimSpace(req.AuthMethod)
	if method == "" {
		if strings.TrimSpace(req.PrivateKeyPath) != "" {
			method = "key"
		} else {
			method = "password"
		}
	}
	cfg := model.HostConfig{
		Name:    name,
		GroupID: strings.TrimSpace(req.GroupID),
		Host:    host,
		Port:    req.Port,
		Color:   req.Color,
		Auth: model.AuthConfig{
			Method:         method,
			Username:       username,
			Password:       req.Password,
			PrivateKeyPath: strings.TrimSpace(req.PrivateKeyPath),
			Passphrase:     req.Passphrase,
		},
		Proxy: model.ProxyConfig{Type: "none"},
		Prefs: a.defaultHostPrefs(),
	}
	if err := normalizeHost(&cfg, true); err != nil {
		return model.SessionInfo{}, err
	}
	cols, rows := normalizeTermSize(req.Cols, req.Rows)
	if req.SaveHost {
		saved, err := a.store.SaveHost(cfg)
		if err != nil {
			return model.SessionInfo{}, err
		}
		a.invalidateMcpApprovals("host_changed")
		return a.ConnectHostWithSize(saved.ID, cols, rows)
	}
	cfg.ID = "quick-" + uuid.NewString()
	info, err := a.sessions.ConnectWithSize(cfg, cols, rows)
	if err != nil {
		return model.SessionInfo{}, err
	}
	info.Encoding = sessionEncoding(cfg.Prefs.Encoding)
	a.ephemeralMu.Lock()
	a.ephemeralHosts[info.SessionID] = cfg
	a.ephemeralMu.Unlock()
	return info, nil
}

func (a *App) ReconnectSession(sessionId string, cols, rows int) (model.SessionInfo, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.SessionInfo{}, err
	}
	if strings.TrimSpace(sessionId) == "" {
		return model.SessionInfo{}, errors.New("session id is required")
	}
	cols, rows = normalizeTermSize(cols, rows)
	var (
		cfg       model.HostConfig
		persisted bool
		err       error
	)
	a.ephemeralMu.Lock()
	eph, isEphemeral := a.ephemeralHosts[sessionId]
	hostID := a.sessionHostIDs[sessionId]
	a.ephemeralMu.Unlock()

	if isEphemeral {
		cfg = eph
	} else {
		if hostID == "" {
			s, sErr := a.sessions.Session(sessionId)
			if sErr != nil {
				return model.SessionInfo{}, sErr
			}
			hostID = s.Info().HostID
		}
		cfg, err = a.store.ResolveHostForConnect(hostID)
		if err != nil {
			return model.SessionInfo{}, err
		}
		persisted = true
	}
	info, err := a.sessions.ReconnectSession(sessionId, cfg, cols, rows)
	if err != nil {
		return model.SessionInfo{}, err
	}
	a.dirCache.clearSession(sessionId)
	info.Encoding = sessionEncoding(cfg.Prefs.Encoding)
	if persisted {
		a.ephemeralMu.Lock()
		a.sessionHostIDs[sessionId] = cfg.ID
		a.ephemeralMu.Unlock()
		if err := a.store.RecordUsage(cfg.ID); err != nil {
			warning := fmt.Sprintf("record connection usage: %v", err)
			if info.Error != "" {
				warning = info.Error + "; " + warning
			}
			info.Error = warning
		}
	}
	return info, nil
}

func (a *App) OpenShell(sessionId string) (model.ShellInfo, error) {
	return a.OpenShellWithSize(sessionId, 80, 24)
}

func (a *App) OpenShellWithSize(sessionId string, cols, rows int) (model.ShellInfo, error) {
	cols, rows = normalizeTermSize(cols, rows)
	return a.sessions.OpenShellWithSize(sessionId, cols, rows)
}

func (a *App) CloseShell(sessionId, shellId string) error {
	s, err := a.sessions.Session(sessionId)
	if err != nil {
		return err
	}
	return s.CloseShell(shellId)
}

func (a *App) CloseSession(sessionId string) error {
	a.stopStreamMonitorByKey(sessionId)
	a.dirCache.clearSession(sessionId)
	cmdCompMu.Lock()
	st := cmdCompByApp[a]
	cmdCompMu.Unlock()
	if st != nil && st.pathCache != nil {
		st.pathCache.clearSession(sessionId)
	}
	a.ephemeralMu.Lock()
	delete(a.ephemeralHosts, sessionId)
	delete(a.sessionHostIDs, sessionId)
	a.ephemeralMu.Unlock()
	return a.sessions.CloseSession(sessionId)
}

func sessionEncoding(enc string) string {
	if enc == "" {
		return "utf-8"
	}
	return enc
}

func (a *App) ListSessions() ([]model.SessionInfo, error) {
	list := a.sessions.List()
	a.ephemeralMu.Lock()
	for i := range list {
		if list[i].Encoding != "" {
			continue
		}
		if eph, ok := a.ephemeralHosts[list[i].SessionID]; ok {
			list[i].Encoding = sessionEncoding(eph.Prefs.Encoding)
		}
	}
	a.ephemeralMu.Unlock()
	for i := range list {
		if list[i].Encoding == "" {
			list[i].Encoding = sessionEncoding(a.store.HostEncoding(list[i].HostID))
		}
	}
	return list, nil
}

func (a *App) GetShellCwd(sessionId, shellId string) (string, error) {
	s, err := a.sessions.Session(sessionId)
	if err != nil {
		return "", err
	}
	return s.ShellCwd(shellId)
}

func (a *App) StartMonitor(sessionId string, intervalMs int) error {
	return a.SetMonitorMode(sessionId, intervalMs, false)
}

func (a *App) SetMonitorMode(sessionId string, intervalMs int, includeProcs bool) error {
	if intervalMs < 0 || int64(intervalMs) > int64((1<<63-1)/time.Millisecond) {
		return errors.New("invalid monitor interval")
	}
	return a.sessions.SetMonitorMode(sessionId, intervalMs, includeProcs)
}

func (a *App) StopMonitor(sessionId string) error {
	s, err := a.sessions.Session(sessionId)
	if err != nil {
		return err
	}
	s.StopMonitor()
	return nil
}

func (a *App) GetMonitorSnapshot(sessionId string) (model.MonitorSnapshot, error) {
	s, err := a.sessions.Session(sessionId)
	if err != nil {
		return model.MonitorSnapshot{}, err
	}
	return s.Snapshot()
}
