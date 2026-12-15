package tunnel

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/ssh"
)

// Rule defines a port forwarding tunnel (-L local, -R remote, -D dynamic SOCKS5, HTTP CONNECT).
type Rule struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	HostID           string `json:"hostId"`
	Type             string `json:"type"` // "local" | "remote" | "dynamic" | "http"
	LocalHost        string `json:"localHost"`
	LocalPort        int    `json:"localPort"`
	RemoteHost       string `json:"remoteHost"`
	RemotePort       int    `json:"remotePort"`
	AllowNonLoopback bool   `json:"allowNonLoopback,omitempty"`
	MaxStreams       int    `json:"maxStreams,omitempty"`
	AutoStart        bool   `json:"autoStart"`
	Enabled          bool   `json:"enabled"`
	Temporary        bool   `json:"temporary,omitempty"`
}

// Status reports live tunnel runtime metrics and error states.
type Status struct {
	RuleID      string `json:"ruleId"`
	State       string `json:"state"` // "stopped" | "starting" | "running" | "reconnecting" | "error"
	Error       string `json:"error,omitempty"`
	ActiveConns int    `json:"activeConns"`
	BytesIn     int64  `json:"bytesIn"`
	BytesOut    int64  `json:"bytesOut"`
	StartedAt   int64  `json:"startedAt,omitempty"`
	LocalPort   int    `json:"localPort,omitempty"`
}

// SSHClientProvider acquires an *ssh.Client for a given hostID (preferring an
// already-open pooled session to skip secondary MFA/jump handshakes) and
// returns a release function to be called when the tunnel stops or drops.
type SSHClientProvider func(ctx context.Context, hostID string) (*ssh.Client, func(), error)

type runningTunnel struct {
	rule        Rule
	cancel      context.CancelFunc
	done        chan struct{}
	ready       chan error
	readyOnce   sync.Once
	mu          sync.Mutex
	state       string
	lastErr     string
	startedAt   int64
	boundPort   int
	activeConns atomic.Int64
	bytesIn     atomic.Int64
	bytesOut    atomic.Int64
}

func (rt *runningTunnel) signalReady(err error) {
	rt.readyOnce.Do(func() {
		rt.ready <- err
	})
}

func (rt *runningTunnel) snapshot() Status {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	port := rt.boundPort
	if port == 0 {
		port = rt.rule.LocalPort
	}
	return Status{
		RuleID:      rt.rule.ID,
		State:       rt.state,
		Error:       rt.lastErr,
		ActiveConns: int(rt.activeConns.Load()),
		BytesIn:     rt.bytesIn.Load(),
		BytesOut:    rt.bytesOut.Load(),
		StartedAt:   rt.startedAt,
		LocalPort:   port,
	}
}

// Manager runs and supervises local, remote, and dynamic SOCKS5 SSH tunnels.
type Manager struct {
	mu         sync.Mutex
	provider   SSHClientProvider
	emit       func(Status)
	backoffFn  func(int) time.Duration
	active     map[string]*runningTunnel
	tempRules  map[string]Rule
	closed     bool
	rootCtx    context.Context
	rootCancel context.CancelFunc
}

// NewManager creates a tunnel manager backed by an SSHClientProvider.
func NewManager(provider SSHClientProvider, emit func(Status)) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{
		provider:   provider,
		emit:       emit,
		backoffFn:  ReconnectBackoff,
		active:     make(map[string]*runningTunnel),
		tempRules:  make(map[string]Rule),
		rootCtx:    ctx,
		rootCancel: cancel,
	}
}

// ValidateRule checks rule invariants and normalizes defaults.
func ValidateRule(r *Rule) error {
	if r == nil {
		return &ErrFatal{Cause: errors.New("invalid tunnel rule")}
	}
	r.Type = strings.ToLower(strings.TrimSpace(r.Type))
	r.HostID = strings.TrimSpace(r.HostID)
	r.LocalHost = strings.TrimSpace(r.LocalHost)
	r.RemoteHost = strings.TrimSpace(r.RemoteHost)

	if r.HostID == "" {
		return &ErrFatal{Cause: errors.New("invalid tunnel: hostId is required")}
	}
	if r.MaxStreams < 0 {
		return &ErrFatal{Cause: errors.New("invalid tunnel: maxStreams cannot be negative")}
	}
	if r.LocalHost == "" {
		r.LocalHost = "127.0.0.1"
	}
	switch r.Type {
	case "local":
		if err := validateLocalListenHost(r.LocalHost, r.AllowNonLoopback); err != nil {
			return &ErrFatal{Cause: err}
		}
		if r.LocalPort < 0 || r.LocalPort > 65535 {
			return &ErrFatal{Cause: errors.New("invalid port: localPort out of range")}
		}
		if r.RemoteHost == "" {
			r.RemoteHost = "127.0.0.1"
		}
		if r.RemotePort < 1 || r.RemotePort > 65535 {
			return &ErrFatal{Cause: errors.New("invalid port: remotePort must be 1-65535")}
		}
	case "remote":
		if r.RemoteHost == "" {
			r.RemoteHost = "127.0.0.1"
		}
		if r.RemotePort < 0 || r.RemotePort > 65535 {
			return &ErrFatal{Cause: errors.New("invalid port: remotePort out of range")}
		}
		if r.LocalPort < 1 || r.LocalPort > 65535 {
			return &ErrFatal{Cause: errors.New("invalid port: localPort must be 1-65535")}
		}
	case "dynamic", "http":
		if err := validateLocalListenHost(r.LocalHost, r.AllowNonLoopback); err != nil {
			return &ErrFatal{Cause: err}
		}
		if r.LocalPort < 0 || r.LocalPort > 65535 {
			return &ErrFatal{Cause: errors.New("invalid port: localPort out of range")}
		}
	default:
		return &ErrFatal{Cause: fmt.Errorf("unsupported tunnel type %q", r.Type)}
	}
	return nil
}

func validateLocalListenHost(host string, allowNonLoopback bool) error {
	trimmed := strings.Trim(strings.TrimSpace(host), "[]")
	ip := net.ParseIP(trimmed)
	if ip == nil {
		return errors.New("invalid tunnel: local listen host must be a literal IP address")
	}
	if !allowNonLoopback && (ip.IsUnspecified() || !ip.IsLoopback()) {
		return errors.New("invalid tunnel: local listen address must be a literal loopback IP (127.0.0.1 or ::1) unless allowNonLoopback is enabled")
	}
	return nil
}

// Start launches a tunnel rule and waits until the initial bind/listen attempt
// succeeds or fails with a fatal error.
func (m *Manager) Start(rule Rule) (Status, error) {
	if err := ValidateRule(&rule); err != nil {
		return Status{RuleID: rule.ID, State: "error", Error: err.Error()}, err
	}
	if rule.ID == "" {
		rule.ID = uuid.NewString()
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return Status{RuleID: rule.ID, State: "stopped"}, errors.New("tunnel manager is closed")
	}
	if prev, ok := m.active[rule.ID]; ok {
		m.mu.Unlock()
		_ = m.Stop(rule.ID)
		<-prev.done
		m.mu.Lock()
		if m.closed {
			m.mu.Unlock()
			return Status{RuleID: rule.ID, State: "stopped"}, errors.New("tunnel manager is closed")
		}
	}

	ctx, cancel := context.WithCancel(m.rootCtx)
	rt := &runningTunnel{
		rule:      rule,
		cancel:    cancel,
		done:      make(chan struct{}),
		ready:     make(chan error, 1),
		state:     "starting",
		boundPort: rule.LocalPort,
	}
	m.active[rule.ID] = rt
	m.mu.Unlock()

	m.notify(rt.snapshot())
	go m.supervise(ctx, rt)

	select {
	case err := <-rt.ready:
		st := rt.snapshot()
		if err != nil {
			return st, err
		}
		return st, nil
	case <-time.After(20 * time.Second):
		return rt.snapshot(), errors.New("tunnel startup timed out")
	case <-m.rootCtx.Done():
		return rt.snapshot(), errors.New("tunnel manager closed")
	}
}

// StartTemporary creates an ephemeral local (-L) tunnel on a random free local
// port (127.0.0.1:0) for instant service/RDP/VNC access and returns its live status.
func (m *Manager) StartTemporary(hostID, remoteHost string, remotePort int, name string) (Rule, Status, error) {
	if strings.TrimSpace(remoteHost) == "" {
		remoteHost = "127.0.0.1"
	}
	if strings.TrimSpace(name) == "" {
		name = fmt.Sprintf("Temp %s:%d", remoteHost, remotePort)
	}
	rule := Rule{
		ID:         "temp-" + uuid.NewString(),
		Name:       name,
		HostID:     hostID,
		Type:       "local",
		LocalHost:  "127.0.0.1",
		LocalPort:  0, // OS picks ephemeral free port
		RemoteHost: remoteHost,
		RemotePort: remotePort,
		Enabled:    true,
		Temporary:  true,
	}
	st, err := m.Start(rule)
	if err != nil {
		return rule, st, err
	}
	rule.LocalPort = st.LocalPort
	m.mu.Lock()
	m.tempRules[rule.ID] = rule
	m.mu.Unlock()
	return rule, st, nil
}

// ListTemporaryRules returns currently active ephemeral tunnels.
func (m *Manager) ListTemporaryRules() []Rule {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Rule, 0, len(m.tempRules))
	for _, r := range m.tempRules {
		out = append(out, r)
	}
	return out
}

// Stop gracefully shuts down an active tunnel and releases its listeners.
func (m *Manager) Stop(ruleID string) error {
	m.mu.Lock()
	rt, ok := m.active[ruleID]
	delete(m.tempRules, ruleID)
	m.mu.Unlock()
	if !ok {
		return nil
	}
	rt.cancel()
	<-rt.done
	return nil
}

// Status returns the current runtime status for a given rule ID.
func (m *Manager) Status(ruleID string) Status {
	m.mu.Lock()
	rt := m.active[ruleID]
	m.mu.Unlock()
	if rt == nil {
		return Status{RuleID: ruleID, State: "stopped"}
	}
	return rt.snapshot()
}

// ListStatuses returns runtime statuses for all managed active tunnels.
func (m *Manager) ListStatuses() []Status {
	m.mu.Lock()
	rts := make([]*runningTunnel, 0, len(m.active))
	for _, rt := range m.active {
		rts = append(rts, rt)
	}
	m.mu.Unlock()
	out := make([]Status, 0, len(rts))
	for _, rt := range rts {
		out = append(out, rt.snapshot())
	}
	return out
}

// StartAutoRules starts all enabled rules marked AutoStart in background goroutines.
func (m *Manager) StartAutoRules(rules []Rule) {
	for _, r := range rules {
		if r.AutoStart && r.Enabled {
			ruleCopy := r
			go func() {
				_, _ = m.Start(ruleCopy)
			}()
		}
	}
}

// Shutdown stops all running tunnels and blocks until listeners and SSH leases are released.
func (m *Manager) Shutdown() {
	m.mu.Lock()
	m.closed = true
	m.rootCancel()
	rts := make([]*runningTunnel, 0, len(m.active))
	for _, rt := range m.active {
		rts = append(rts, rt)
	}
	m.mu.Unlock()

	for _, rt := range rts {
		rt.cancel()
		<-rt.done
	}
}

func (m *Manager) notify(st Status) {
	if m.emit != nil {
		m.emit(st)
	}
}

func (m *Manager) setState(rt *runningTunnel, state, errMsg string) {
	rt.mu.Lock()
	rt.state = state
	rt.lastErr = errMsg
	if state == "running" && rt.startedAt == 0 {
		rt.startedAt = time.Now().UnixMilli()
	}
	if state == "stopped" {
		rt.startedAt = 0
	}
	rt.mu.Unlock()
	m.notify(rt.snapshot())
}

func (m *Manager) supervise(ctx context.Context, rt *runningTunnel) {
	defer func() {
		m.mu.Lock()
		if m.active[rt.rule.ID] == rt {
			delete(m.active, rt.rule.ID)
		}
		delete(m.tempRules, rt.rule.ID)
		m.mu.Unlock()
		close(rt.done)
	}()

	attempt := 0
	for {
		if ctx.Err() != nil {
			rt.signalReady(ctx.Err())
			m.setState(rt, "stopped", "")
			return
		}

		if attempt == 0 {
			m.setState(rt, "starting", "")
		} else {
			m.setState(rt, "reconnecting", rt.snapshot().Error)
		}

		err := m.runOnce(ctx, rt)
		if ctx.Err() != nil {
			m.setState(rt, "stopped", "")
			rt.signalReady(ctx.Err())
			return
		}

		if ClassifyError(err) == ErrorFatal {
			m.setState(rt, "error", err.Error())
			rt.signalReady(err)
			return
		}

		// Transient error: update state first, then signal initial start failure
		// if it never reached running, and loop with capped exponential backoff (3s..60s).
		attempt++
		errText := "connection dropped"
		if err != nil {
			errText = err.Error()
		}
		m.setState(rt, "reconnecting", errText)
		rt.signalReady(err)

		backoff := m.backoffFn(attempt)
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			m.setState(rt, "stopped", "")
			return
		case <-timer.C:
		}
	}
}

func (m *Manager) runOnce(ctx context.Context, rt *runningTunnel) error {
	if m.provider == nil {
		return &ErrFatal{Cause: errors.New("SSH provider is not configured")}
	}
	client, release, err := m.provider(ctx, rt.rule.HostID)
	if err != nil {
		return err
	}
	if release != nil {
		defer release()
	}

	// Cancel this attempt if the underlying SSH transport dies.
	runCtx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()
	transportDead := make(chan error, 1)
	go func() {
		waitErr := client.Wait()
		if waitErr == nil {
			waitErr = errors.New("SSH transport closed")
		}
		transportDead <- waitErr
		cancelRun()
	}()

	var runErr error
	switch rt.rule.Type {
	case "local":
		runErr = m.runLocal(runCtx, rt, client)
	case "remote":
		runErr = m.runRemote(runCtx, rt, client)
	case "dynamic":
		runErr = m.runDynamic(runCtx, rt, client)
	case "http":
		runErr = m.runHTTP(runCtx, rt, client)
	default:
		return &ErrFatal{Cause: fmt.Errorf("unsupported tunnel type %q", rt.rule.Type)}
	}

	select {
	case tErr := <-transportDead:
		if ctx.Err() == nil && runErr == nil {
			return tErr
		}
	default:
	}
	return runErr
}

func (m *Manager) openLocalListener(ctx context.Context, rt *runningTunnel) (net.Listener, error) {
	listenAddr := net.JoinHostPort(rt.rule.LocalHost, strconv.Itoa(rt.rule.LocalPort))
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return nil, &ErrFatal{Cause: err}
	}
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		rt.mu.Lock()
		rt.boundPort = tcpAddr.Port
		rt.mu.Unlock()
	}
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	m.setState(rt, "running", "")
	rt.signalReady(nil)
	return ln, nil
}

func (m *Manager) runLocal(ctx context.Context, rt *runningTunnel, client *ssh.Client) error {
	ln, err := m.openLocalListener(ctx, rt)
	if err != nil {
		return err
	}
	defer ln.Close()

	remoteAddr := net.JoinHostPort(rt.rule.RemoteHost, strconv.Itoa(rt.rule.RemotePort))
	streams := newStreamLimiter(rt.rule.MaxStreams)
	var connWg sync.WaitGroup
	defer connWg.Wait()

	for {
		localConn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if !streams.tryAcquire() {
			_ = localConn.Close()
			continue
		}
		connWg.Add(1)
		go func(c net.Conn) {
			defer connWg.Done()
			defer streams.release()
			defer c.Close()
			remoteConn, err := client.Dial("tcp", remoteAddr)
			if err != nil {
				return
			}
			defer remoteConn.Close()
			m.pipe(ctx, rt, c, remoteConn)
		}(localConn)
	}
}

func (m *Manager) runRemote(ctx context.Context, rt *runningTunnel, client *ssh.Client) error {
	remoteListenAddr := net.JoinHostPort(rt.rule.RemoteHost, strconv.Itoa(rt.rule.RemotePort))
	ln, err := client.Listen("tcp", remoteListenAddr)
	if err != nil {
		// Remote port already in use or gateway ports rejected by sshd -> fatal
		return err
	}
	defer ln.Close()

	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()

	m.setState(rt, "running", "")
	rt.signalReady(nil)

	localTarget := net.JoinHostPort(rt.rule.LocalHost, strconv.Itoa(rt.rule.LocalPort))
	streams := newStreamLimiter(rt.rule.MaxStreams)
	var connWg sync.WaitGroup
	defer connWg.Wait()

	for {
		remoteConn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if !streams.tryAcquire() {
			_ = remoteConn.Close()
			continue
		}
		connWg.Add(1)
		go func(rc net.Conn) {
			defer connWg.Done()
			defer streams.release()
			defer rc.Close()
			dialer := &net.Dialer{Timeout: 10 * time.Second}
			localConn, err := dialer.DialContext(ctx, "tcp", localTarget)
			if err != nil {
				return
			}
			defer localConn.Close()
			m.pipe(ctx, rt, localConn, rc)
		}(remoteConn)
	}
}

func (m *Manager) runDynamic(ctx context.Context, rt *runningTunnel, client *ssh.Client) error {
	ln, err := m.openLocalListener(ctx, rt)
	if err != nil {
		return err
	}
	defer ln.Close()

	streams := newStreamLimiter(rt.rule.MaxStreams)
	var connWg sync.WaitGroup
	defer connWg.Wait()

	for {
		localConn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if !streams.tryAcquire() {
			_ = localConn.Close()
			continue
		}
		connWg.Add(1)
		go func(c net.Conn) {
			defer connWg.Done()
			defer streams.release()
			defer c.Close()
			_ = c.SetDeadline(time.Now().Add(15 * time.Second))
			remoteConn, _, err := handleSocks5Conn(c, client.Dial)
			if err != nil {
				return
			}
			_ = c.SetDeadline(time.Time{})
			defer remoteConn.Close()
			m.pipe(ctx, rt, c, remoteConn)
		}(localConn)
	}
}

func (m *Manager) runHTTP(ctx context.Context, rt *runningTunnel, client *ssh.Client) error {
	ln, err := m.openLocalListener(ctx, rt)
	if err != nil {
		return err
	}
	defer ln.Close()

	streams := newStreamLimiter(rt.rule.MaxStreams)
	var connWg sync.WaitGroup
	defer connWg.Wait()

	for {
		localConn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if !streams.tryAcquire() {
			_ = localConn.Close()
			continue
		}
		connWg.Add(1)
		go func(c net.Conn) {
			defer connWg.Done()
			defer streams.release()
			defer c.Close()
			stream, remoteConn, _, err := handleHTTPConnectConn(ctx, c, client.DialContext)
			if err != nil {
				return
			}
			defer remoteConn.Close()
			m.pipe(ctx, rt, stream, remoteConn)
		}(localConn)
	}
}

type streamLimiter struct {
	sem chan struct{}
}

func newStreamLimiter(max int) streamLimiter {
	if max <= 0 {
		return streamLimiter{}
	}
	return streamLimiter{sem: make(chan struct{}, max)}
}

func (l streamLimiter) tryAcquire() bool {
	if l.sem == nil {
		return true
	}
	select {
	case l.sem <- struct{}{}:
		return true
	default:
		return false
	}
}

func (l streamLimiter) release() {
	if l.sem != nil {
		<-l.sem
	}
}

func (m *Manager) pipe(ctx context.Context, rt *runningTunnel, localConn, remoteConn net.Conn) {
	rt.activeConns.Add(1)
	defer rt.activeConns.Add(-1)

	stop := context.AfterFunc(ctx, func() {
		_ = localConn.Close()
		_ = remoteConn.Close()
	})
	defer stop()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		n, _ := io.Copy(remoteConn, localConn)
		if n > 0 {
			rt.bytesOut.Add(n)
		}
		if cw, ok := remoteConn.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		n, _ := io.Copy(localConn, remoteConn)
		if n > 0 {
			rt.bytesIn.Add(n)
		}
		if cw, ok := localConn.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}()
	wg.Wait()
}
