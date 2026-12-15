package app

import (
	"arcssh/internal/model"
	"arcssh/internal/tunnel"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"runtime"
	"strings"

	"golang.org/x/crypto/ssh"
)

// QuickTunnelResult returns the allocated local endpoint for a temporary service/RDP/VNC tunnel.
type QuickTunnelResult struct {
	RuleID     string `json:"ruleId"`
	LocalHost  string `json:"localHost"`
	LocalPort  int    `json:"localPort"`
	LocalAddr  string `json:"localAddr"`
	URL        string `json:"url,omitempty"`
	LaunchedOS bool   `json:"launchedOs,omitempty"`
}

func modelToTunnelRule(r model.TunnelRule) tunnel.Rule {
	return tunnel.Rule{
		ID:         r.ID,
		Name:       r.Name,
		HostID:     r.HostID,
		Type:       r.Type,
		LocalHost:  r.LocalHost,
		LocalPort:  r.LocalPort,
		RemoteHost: r.RemoteHost,
		RemotePort: r.RemotePort,
		AutoStart:  r.AutoStart,
		Enabled:    r.Enabled,
	}
}

func tunnelStatusToModel(st tunnel.Status) model.TunnelStatus {
	return model.TunnelStatus{
		RuleID:      st.RuleID,
		State:       st.State,
		Error:       st.Error,
		ActiveConns: st.ActiveConns,
		BytesIn:     st.BytesIn,
		BytesOut:    st.BytesOut,
		StartedAt:   st.StartedAt,
	}
}

func (a *App) ensureTunnelManager() *tunnel.Manager {
	st := a.vaultOps()
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.tunnelMgr != nil {
		return st.tunnelMgr
	}
	provider := func(ctx context.Context, hostID string) (*ssh.Client, func(), error) {
		if err := a.guardAppLock(); err != nil {
			return nil, nil, err
		}
		// 1. Prefer borrowing an already-open pooled SSH session (skips secondary MFA / jump handshake).
		if client, release, ok := a.sessions.HostClient(hostID); ok {
			return client, release, nil
		}
		// 2. Otherwise dial cleanly using fully resolved Group.Defaults + Keychain + ProxyProfile.
		host, err := a.store.ResolveHostForConnect(hostID)
		if err != nil {
			return nil, nil, err
		}
		conn, err := a.sessions.Dialer.Connect(ctx, host, true, true)
		if err != nil {
			return nil, nil, err
		}
		return conn.Client, func() { conn.Close() }, nil
	}
	st.tunnelMgr = tunnel.NewManager(provider, func(status tunnel.Status) {
		if a.emit != nil {
			a.emit("tunnel:status", tunnelStatusToModel(status))
		}
	})
	return st.tunnelMgr
}

func (a *App) ListTunnelRules() ([]model.TunnelRule, error) {
	if err := a.guardAppLock(); err != nil {
		return nil, err
	}
	return a.store.ListTunnelRules(), nil
}

func (a *App) SaveTunnelRule(rule model.TunnelRule) (model.TunnelRule, error) {
	if err := a.guardAppLock(); err != nil {
		return model.TunnelRule{}, err
	}
	tr := modelToTunnelRule(rule)
	if err := tunnel.ValidateRule(&tr); err != nil {
		return model.TunnelRule{}, err
	}
	rule.Type = tr.Type
	rule.LocalHost = tr.LocalHost
	rule.RemoteHost = tr.RemoteHost
	return a.store.SaveTunnelRule(rule)
}

func (a *App) DeleteTunnelRule(id string) error {
	if err := a.guardAppLock(); err != nil {
		return err
	}
	tm := a.ensureTunnelManager()
	_ = tm.Stop(id)
	return a.store.DeleteTunnelRule(id)
}

func (a *App) StartTunnel(ruleID string) (model.TunnelStatus, error) {
	if err := a.guardAppLock(); err != nil {
		return model.TunnelStatus{}, err
	}
	rules := a.store.ListTunnelRules()
	var target *model.TunnelRule
	for i := range rules {
		if rules[i].ID == ruleID {
			target = &rules[i]
			break
		}
	}
	if target == nil {
		return model.TunnelStatus{}, fmt.Errorf("未找到端口转发规则 %q", ruleID)
	}
	tm := a.ensureTunnelManager()
	st, err := tm.Start(modelToTunnelRule(*target))
	return tunnelStatusToModel(st), err
}

func (a *App) StopTunnel(ruleID string) error {
	if err := a.guardAppLock(); err != nil {
		return err
	}
	tm := a.ensureTunnelManager()
	return tm.Stop(ruleID)
}

func (a *App) ListTunnelStatuses() ([]model.TunnelStatus, error) {
	if err := a.guardAppLock(); err != nil {
		return nil, err
	}
	tm := a.ensureTunnelManager()
	raw := tm.ListStatuses()
	out := make([]model.TunnelStatus, 0, len(raw))
	for _, s := range raw {
		out = append(out, tunnelStatusToModel(s))
	}
	return out, nil
}

// StartQuickServiceTunnel creates an ephemeral local (-L) tunnel on a free
// loopback port and optionally opens the forwarded HTTP(S) URL in the OS browser.
func (a *App) StartQuickServiceTunnel(hostID, remoteHost string, remotePort int, scheme, name string, openInBrowser bool) (QuickTunnelResult, error) {
	if err := a.guardAppLock(); err != nil {
		return QuickTunnelResult{}, err
	}
	if remotePort < 1 || remotePort > 65535 {
		return QuickTunnelResult{}, errors.New("目标端口必须在 1-65535 之间")
	}
	tm := a.ensureTunnelManager()
	rule, st, err := tm.StartTemporary(hostID, remoteHost, remotePort, name)
	if err != nil {
		return QuickTunnelResult{}, err
	}
	localAddr := fmt.Sprintf("127.0.0.1:%d", st.LocalPort)
	res := QuickTunnelResult{
		RuleID:    rule.ID,
		LocalHost: "127.0.0.1",
		LocalPort: st.LocalPort,
		LocalAddr: localAddr,
	}
	if scheme != "" {
		cleanScheme := strings.ToLower(strings.TrimSpace(scheme))
		if cleanScheme != "http" && cleanScheme != "https" {
			cleanScheme = "http"
		}
		res.URL = fmt.Sprintf("%s://%s", cleanScheme, localAddr)
		if openInBrowser {
			if openOSURL(res.URL) == nil {
				res.LaunchedOS = true
			}
		}
	}
	return res, nil
}

// LaunchRemoteDesktopViaTunnel establishes an ephemeral SSH tunnel to a remote
// RDP (default 3389) or VNC (default 5900) port and launches the native OS client
// (mstsc.exe / Screen Sharing / xfreerdp / vncviewer) without embedding WASM bloat.
func (a *App) LaunchRemoteDesktopViaTunnel(hostID, protocol, remoteHost string, remotePort int) (QuickTunnelResult, error) {
	if err := a.guardAppLock(); err != nil {
		return QuickTunnelResult{}, err
	}
	proto := strings.ToLower(strings.TrimSpace(protocol))
	if proto != "rdp" && proto != "vnc" {
		return QuickTunnelResult{}, fmt.Errorf("仅支持 rdp 或 vnc 协议，收到 %q", protocol)
	}
	if remotePort <= 0 {
		if proto == "rdp" {
			remotePort = 3389
		} else {
			remotePort = 5900
		}
	}
	if strings.TrimSpace(remoteHost) == "" {
		remoteHost = "127.0.0.1"
	}
	tm := a.ensureTunnelManager()
	rule, st, err := tm.StartTemporary(hostID, remoteHost, remotePort, strings.ToUpper(proto)+" Tunnel")
	if err != nil {
		return QuickTunnelResult{}, err
	}
	localAddr := fmt.Sprintf("127.0.0.1:%d", st.LocalPort)
	res := QuickTunnelResult{
		RuleID:    rule.ID,
		LocalHost: "127.0.0.1",
		LocalPort: st.LocalPort,
		LocalAddr: localAddr,
	}
	if err := launchNativeRemoteDesktop(proto, localAddr); err == nil {
		res.LaunchedOS = true
	}
	return res, nil
}

func openOSURL(target string) error {
	switch runtime.GOOS {
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", target).Start()
	case "darwin":
		return exec.Command("open", target).Start()
	default:
		return exec.Command("xdg-open", target).Start()
	}
}

func launchNativeRemoteDesktop(proto, localAddr string) error {
	if proto == "rdp" {
		switch runtime.GOOS {
		case "windows":
			return exec.Command("mstsc.exe", "/v:"+localAddr).Start()
		case "darwin":
			return exec.Command("open", "rdp://full%20address=s:"+localAddr).Start()
		default:
			if p, err := exec.LookPath("xfreerdp"); err == nil {
				return exec.Command(p, "/v:"+localAddr).Start()
			}
			return exec.Command("xdg-open", "rdp://"+localAddr).Start()
		}
	}
	// VNC
	vncURL := "vnc://" + localAddr
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", vncURL).Start()
	case "windows":
		if p, err := exec.LookPath("vncviewer"); err == nil {
			return exec.Command(p, localAddr).Start()
		}
		return openOSURL(vncURL)
	default:
		if p, err := exec.LookPath("vncviewer"); err == nil {
			return exec.Command(p, localAddr).Start()
		}
		return exec.Command("xdg-open", vncURL).Start()
	}
}
