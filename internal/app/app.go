package app

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/piagent"
	"arcssh/internal/service"
	fileops "arcssh/internal/sftp"
	"arcssh/internal/sshclient"
	"arcssh/internal/store"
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
}

type App struct {
	engine        *mcpcore.Engine
	bridge        *mcpbridge.Server
	pi            *piagent.Runtime
	mcpSettings   sync.Mutex
	store         *store.Store
	keys          *sshclient.KnownHosts
	sessions      *sshclient.Manager
	ws            *ws.Server
	files         *fileops.Service
	dialogs       Dialogs
	ctx           context.Context
	cancel        context.CancelFunc
	collector     service.Collector
	serviceCancel context.CancelFunc
	serviceDone   chan struct{}
	probeMu       sync.Mutex
	probeCancel   context.CancelFunc
	probeDone     chan struct{}
	probeWork     sync.WaitGroup
	shutdownErr   error
	shutdownOnce  sync.Once
	shutdownDone  chan struct{}
	emit          func(string, any)
}

func New(dataDir string, emitter Emitter, dialogs Dialogs) (*App, error) {
	if dataDir == "" {
		dataDir = os.Getenv("ARCSSH_DATA_DIR")
	}
	if dataDir == "" {
		exe, err := os.Executable()
		if err != nil {
			return nil, err
		}
		dataDir = filepath.Join(filepath.Dir(exe), "data")
	}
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
	a := &App{store: vault, keys: keys, sessions: sessions, ws: terminal, files: fileops.New(emit), dialogs: dialogs, ctx: ctx, cancel: cancel, shutdownDone: make(chan struct{}), emit: emit}
	if err := a.startMCP(dataDir); err != nil {
		cancel()
		sessions.Shutdown()
		return nil, errors.Join(err, terminal.Shutdown(context.Background()), vault.Close())
	}
	return a, nil
}

func Shutdown(ctx context.Context, a *App) error {
	a.shutdownOnce.Do(func() {
		a.probeMu.Lock()
		a.cancel()
		a.probeMu.Unlock()
		go func() {
			defer close(a.shutdownDone)
			a.pi.Wait()
			bridgeErr := a.bridge.Close()
			a.sessions.Shutdown()
			a.StopHostProbing()
			a.probeWork.Wait()
			a.shutdownErr = errors.Join(bridgeErr, a.store.Close())
		}()
	})
	err := a.ws.Shutdown(ctx)
	select {
	case <-a.shutdownDone:
		return errors.Join(err, a.shutdownErr)
	case <-ctx.Done():
		return errors.Join(err, ctx.Err())
	}
}

func ServePTY(a *App, w http.ResponseWriter, r *http.Request) { a.ws.ServePTY(w, r) }

func (a *App) ListHosts() (model.HostListPayload, error) { return a.store.ListHosts(), nil }

func (a *App) SaveGroup(group model.Group) (model.Group, error) {
	group.Name = strings.TrimSpace(group.Name)
	if group.Name == "" {
		return model.Group{}, errors.New("group name is required")
	}
	return a.store.SaveGroup(group)
}

func (a *App) DeleteGroup(groupId string) error { return a.store.DeleteGroup(groupId) }

func (a *App) SaveHost(cfg model.HostConfig) (model.HostSummary, error) {
	if err := normalizeHost(&cfg, true); err != nil {
		return model.HostSummary{}, err
	}
	return a.store.SaveHost(cfg)
}

func normalizeHost(h *model.HostConfig, requireName bool) error {
	h.Name = strings.TrimSpace(h.Name)
	h.Host = strings.Trim(strings.TrimSpace(h.Host), "[]")
	h.Auth.Username = strings.TrimSpace(h.Auth.Username)
	if requireName && h.Name == "" {
		return errors.New("host name is required")
	}
	if h.Port == 0 {
		h.Port = 22
	}
	if err := validateEndpoint(h.Host, h.Port); err != nil {
		return err
	}
	if h.Auth.Username == "" || strings.ContainsAny(h.Auth.Username, "\r\n\x00") {
		return errors.New("SSH username is required")
	}
	if h.Auth.Method == "" {
		h.Auth.Method = "password"
	}
	supported := []string{"password", "key", "keyboard-interactive"}
	if !slices.Contains(supported, h.Auth.Method) {
		return fmt.Errorf("unsupported authentication method %q", h.Auth.Method)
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
	p := &h.Prefs
	if p.TimeoutMs == 0 {
		p.TimeoutMs = 10000
	}
	if p.KeepaliveMaxCount == 0 {
		p.KeepaliveMaxCount = 3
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
	p.Encoding = strings.ToLower(strings.TrimSpace(p.Encoding))
	switch p.Encoding {
	case "":
		p.Encoding = "utf-8"
	case "utf-8", "gbk":
	default:
		return fmt.Errorf("unsupported terminal encoding %q", p.Encoding)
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

func (a *App) GetHostForEdit(hostId string) (model.HostConfig, error) {
	return a.store.GetHostForEdit(hostId)
}
func (a *App) DeleteHost(hostId string) error { return a.store.DeleteHost(hostId) }
func (a *App) DuplicateHost(hostId string) (model.HostSummary, error) {
	return a.store.DuplicateHost(hostId)
}
func (a *App) ToggleFavorite(hostId string, favorite bool) error {
	return a.store.ToggleFavorite(hostId, favorite)
}
func (a *App) CopyConnectionInfo(hostId string, includeSecret bool) (string, error) {
	return a.store.CopyConnectionInfo(hostId, includeSecret)
}

func (a *App) SaveAppPrefs(prefs model.AppPrefs) error {
	if prefs.FontSize < 1 || prefs.Scrollback < 0 {
		return errors.New("invalid terminal font size or scrollback")
	}
	return a.store.SaveAppPrefs(prefs)
}

func (a *App) SelectPrivateKeyFile() (string, error) {
	if a.dialogs.SelectPrivateKey == nil {
		return "", errors.New("native file dialog is unavailable")
	}
	return a.dialogs.SelectPrivateKey()
}

func (a *App) TestConnection(cfg model.HostConfig) (model.TestConnectResult, error) {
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

func (a *App) ConnectHost(hostId string) (model.SessionInfo, error) {
	h, err := a.store.GetHostForEdit(hostId)
	if err != nil {
		return model.SessionInfo{}, err
	}
	info, err := a.sessions.Connect(h)
	if err != nil {
		return model.SessionInfo{}, err
	}
	if err := a.store.RecordUsage(hostId); err != nil {
		warning := fmt.Sprintf("record connection usage: %v", err)
		if info.Error != "" {
			warning = info.Error + "; " + warning
		}
		info.Error = warning
	}
	return info, nil
}

func (a *App) OpenShell(sessionId string) (model.ShellInfo, error) {
	s, err := a.sessions.Session(sessionId)
	if err != nil {
		return model.ShellInfo{}, err
	}
	return s.OpenShell()
}

func (a *App) CloseShell(sessionId, shellId string) error {
	s, err := a.sessions.Session(sessionId)
	if err != nil {
		return err
	}
	return s.CloseShell(shellId)
}

func (a *App) CloseSession(sessionId string) error        { return a.sessions.CloseSession(sessionId) }
func (a *App) ListSessions() ([]model.SessionInfo, error) { return a.sessions.List(), nil }

func (a *App) GetShellCwd(sessionId, shellId string) (string, error) {
	s, err := a.sessions.Session(sessionId)
	if err != nil {
		return "", err
	}
	return s.ShellCwd(shellId)
}

func (a *App) StartMonitor(sessionId string, intervalMs int) error {
	if intervalMs < 0 || int64(intervalMs) > int64((1<<63-1)/time.Millisecond) {
		return errors.New("invalid monitor interval")
	}
	s, err := a.sessions.Session(sessionId)
	if err != nil {
		return err
	}
	return s.StartMonitor(time.Duration(intervalMs) * time.Millisecond)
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
