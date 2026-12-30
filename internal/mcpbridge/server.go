package mcpbridge

import (
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxDiagLogs       = 100
	authFailWindow    = 60 * time.Second
	authFailThreshold = 10
	authLockoutPeriod = 60 * time.Second
	maxTrackedAuthIPs = 256
	maxBridgeSessions = 1024
)

type authFailRecord struct {
	count       int
	windowStart time.Time
	lockedUntil time.Time
}

type Endpoint struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

type listener struct {
	srv      *http.Server
	addr     string
	port     string
	path     string
	cancel   context.CancelFunc
	done     chan error
	mu       sync.Mutex
	closing  bool
	requests sync.WaitGroup
}

func (l *listener) stop() error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	l.closing = true
	l.mu.Unlock()
	l.cancel()
	err := errors.Join(l.srv.Close(), <-l.done)
	l.requests.Wait()
	return err
}

type scoped struct {
	caller mcpcore.Caller
	ctx    context.Context
	cancel context.CancelFunc
	active bool
}

// PiTokenLease manages a reusable bearer token bound to a persistent ACP agent process.
// Between runs the lease stays inactive with zero host access and read-only mode so an idle
// background agent can never invoke ArcSSH MCP tools outside an explicit user run.
type PiTokenLease struct {
	commands *mcpcore.CommandSession
	srv      *Server
	key      string
	endpoint Endpoint
	mu       sync.Mutex
	closed   bool
	stopLink func() bool
}

func (l *PiTokenLease) Endpoint() Endpoint {
	if l == nil {
		return Endpoint{}
	}
	return l.endpoint
}

func (l *PiTokenLease) BeginRun(runCtx context.Context, ids []string, writes, sameConversation bool) func() {
	if l == nil || l.srv == nil {
		return func() {}
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return func() {}
	}
	if l.stopLink != nil {
		l.stopLink()
		l.stopLink = nil
	}
	ctx, cancel := context.WithCancel(l.srv.root)
	if runCtx != nil {
		stop := context.AfterFunc(runCtx, cancel)
		l.stopLink = stop
	}
	l.srv.mu.Lock()
	if prev, ok := l.srv.runs[l.key]; ok && prev.cancel != nil {
		prev.cancel()
	}
	if !sameConversation || !writes || l.commands == nil {
		l.commands = &mcpcore.CommandSession{}
	}
	l.srv.runs[l.key] = scoped{
		caller: mcpcore.Caller{
			CommandSession: l.commands,
			Source:         "pi-agent",
			Transport:      "pi",
			HostIDs:        slices.Clone(ids),
			ReadOnly:       !writes,
		},
		ctx:    ctx,
		cancel: cancel,
		active: true,
	}
	l.srv.mu.Unlock()
	l.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(l.EndRun)
	}
}

func (l *PiTokenLease) EndRun() {
	if l == nil || l.srv == nil {
		return
	}
	l.mu.Lock()
	if l.stopLink != nil {
		l.stopLink()
		l.stopLink = nil
	}
	closed := l.closed
	l.mu.Unlock()

	l.srv.mu.Lock()
	if prev, ok := l.srv.runs[l.key]; ok {
		if prev.cancel != nil {
			prev.cancel()
		}
		if !closed {
			l.srv.runs[l.key] = scoped{
				caller: mcpcore.Caller{Source: "pi-agent", Transport: "pi", ReadOnly: true},
				active: false,
			}
		} else {
			delete(l.srv.runs, l.key)
		}
	}
	l.srv.mu.Unlock()
}

func (l *PiTokenLease) Close() {
	if l == nil || l.srv == nil {
		return
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	l.closed = true
	if l.stopLink != nil {
		l.stopLink()
		l.stopLink = nil
	}
	l.mu.Unlock()

	l.srv.mu.Lock()
	if prev, ok := l.srv.runs[l.key]; ok && prev.cancel != nil {
		prev.cancel()
	}
	delete(l.srv.runs, l.key)
	l.srv.mu.Unlock()
}

type bridgeSession struct {
	ctx           context.Context
	cancel        context.CancelFunc
	commands      *mcpcore.CommandSession
	seen          time.Time
	source        string
	forms         bool
	name, version string
}

type Server struct {
	mu                       sync.RWMutex
	dir                      string
	dataDirMode              string
	maxEditMB                func() int
	engine                   *mcpcore.Engine
	root                     context.Context
	bridge, http             *listener
	httpCfg                  model.McpHTTPConfig
	external, token, httpErr string
	runs                     map[string]scoped
	sessions                 map[string]bridgeSession
	diag                     []string
	authFails                map[string]authFailRecord
	configMu                 sync.Mutex
	closed                   bool
}

func token() string          { var b [32]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }
func match(a, b string) bool { return a != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }

func New(ctx context.Context, dir string, e *mcpcore.Engine, maxEditMB func() int) (*Server, error) {
	b := &Server{
		dir:       dir,
		engine:    e,
		root:      ctx,
		maxEditMB: maxEditMB,
		external:  token(),
		runs:      map[string]scoped{},
		sessions:  map[string]bridgeSession{},
		diag:      make([]string, 0, maxDiagLogs),
		authFails: map[string]authFailRecord{},
	}
	l, err := b.listen("127.0.0.1:0", "/mcp", false)
	if err != nil {
		return nil, err
	}
	b.bridge = l
	b.addDiag("local MCP bridge listening on http://%s/mcp", l.addr)
	data, err := json.Marshal(Endpoint{"http://" + l.addr + "/mcp", b.external})
	if err == nil {
		err = privateFile(filepath.Join(dir, "mcp-bridge.json"), data)
	}
	if err != nil {
		return nil, errors.Join(err, l.stop())
	}
	b.Configure(e.Policy.Get())
	return b, nil
}

func (b *Server) SetDataDirMode(mode string) {
	b.mu.Lock()
	b.dataDirMode = mode
	b.mu.Unlock()
}

func (b *Server) addDiagLocked(format string, args ...any) {
	line := time.Now().Format("15:04:05") + " " + fmt.Sprintf(format, args...)
	if len(b.diag) >= maxDiagLogs {
		copy(b.diag, b.diag[1:])
		b.diag[len(b.diag)-1] = line
	} else {
		b.diag = append(b.diag, line)
	}
}

func (b *Server) addDiag(format string, args ...any) {
	b.mu.Lock()
	b.addDiagLocked(format, args...)
	b.mu.Unlock()
}

func clientIPKey(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return strings.TrimSpace(remoteAddr)
	}
	return host
}

func (b *Server) isAuthLocked(ip string, now time.Time) bool {
	b.mu.RLock()
	rec, ok := b.authFails[ip]
	b.mu.RUnlock()
	return ok && now.Before(rec.lockedUntil)
}

func (b *Server) recordAuthFailure(ip string, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.authFails) >= maxTrackedAuthIPs {
		for k, v := range b.authFails {
			if now.Sub(v.windowStart) > authFailWindow && now.After(v.lockedUntil) {
				delete(b.authFails, k)
			}
		}
		if len(b.authFails) >= maxTrackedAuthIPs {
			clear(b.authFails)
		}
	}
	rec := b.authFails[ip]
	if rec.windowStart.IsZero() || now.Sub(rec.windowStart) > authFailWindow {
		rec = authFailRecord{count: 1, windowStart: now}
	} else {
		rec.count++
	}
	locked := false
	if rec.count >= authFailThreshold {
		rec.lockedUntil = now.Add(authLockoutPeriod)
		locked = true
		b.addDiagLocked("rate-limited client %s for %ds after %d auth failures", ip, int(authLockoutPeriod.Seconds()), rec.count)
	}
	b.authFails[ip] = rec
	return locked
}

func (b *Server) clearAuthFailures(ip string) {
	b.mu.Lock()
	delete(b.authFails, ip)
	b.mu.Unlock()
}

func (b *Server) Diagnostics() []string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return slices.Clone(b.diag)
}

func isLoopbackHostname(host string) bool {
	h := strings.Trim(strings.TrimSpace(host), "[]")
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func splitHostPortLoose(raw string) (host, port string) {
	h, p, err := net.SplitHostPort(raw)
	if err == nil {
		return strings.Trim(h, "[]"), p
	}
	return strings.Trim(raw, "[]"), ""
}

func (b *Server) hostAllowed(reqHost, listenPort string, httpMode bool, cfg model.McpHTTPConfig) bool {
	h, p := splitHostPortLoose(reqHost)
	if !httpMode {
		// Internal bridge strictly accepts loopback on its exact port.
		return isLoopbackHostname(h) && p == listenPort
	}
	if isLoopbackHostname(h) && (p == "" || p == listenPort) {
		return true
	}
	if !cfg.AllowRemote {
		return false
	}
	for _, allowed := range cfg.AllowedHosts {
		ah, ap := splitHostPortLoose(strings.TrimSpace(allowed))
		if strings.EqualFold(ah, h) && (ap == "" || ap == p) {
			return true
		}
	}
	return false
}

func (b *Server) originAllowed(origins []string, httpMode bool, cfg model.McpHTTPConfig) bool {
	if len(origins) == 0 {
		return true
	}
	if len(origins) > 1 {
		return false
	}
	if !httpMode {
		// Reject browser cross-site Origin requests against the local stdio/Pi bridge.
		return false
	}
	u, err := url.Parse(origins[0])
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	if isLoopbackHostname(u.Hostname()) {
		return true
	}
	if !cfg.AllowRemote {
		return false
	}
	for _, allowed := range cfg.AllowedOrigins {
		if strings.EqualFold(strings.TrimRight(strings.TrimSpace(allowed), "/"), strings.TrimRight(origins[0], "/")) {
			return true
		}
	}
	return false
}

func (b *Server) listen(addr, endpointPath string, httpMode bool) (*listener, error) {
	if endpointPath == "" {
		endpointPath = "/mcp"
	}
	network := "tcp4"
	if host, _, err := net.SplitHostPort(addr); err == nil && strings.Contains(host, ":") {
		network = "tcp"
	}
	ln, err := net.Listen(network, addr)
	if err != nil {
		return nil, err
	}
	_, listenPort, _ := net.SplitHostPort(ln.Addr().String())
	ctx, cancel := context.WithCancel(b.root)
	l := &listener{addr: ln.Addr().String(), port: listenPort, path: endpointPath, cancel: cancel, done: make(chan error, 1)}
	l.srv = &http.Server{
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       60 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			l.mu.Lock()
			if l.closing {
				l.mu.Unlock()
				http.Error(w, "Server closing", 503)
				return
			}
			l.requests.Add(1)
			l.mu.Unlock()
			defer l.requests.Done()

			b.mu.RLock()
			cfg := b.httpCfg
			b.mu.RUnlock()

			expectedPath := l.path
			if httpMode && cfg.Path != "" {
				expectedPath = cfg.Path
			}
			if r.URL.Path != expectedPath {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("X-Frame-Options", "DENY")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Referrer-Policy", "no-referrer")

			if !b.hostAllowed(r.Host, l.port, httpMode, cfg) || !b.originAllowed(r.Header.Values("Origin"), httpMode, cfg) {
				b.addDiag("rejected request (403): host=%q origin=%v", r.Host, r.Header.Values("Origin"))
				http.Error(w, "Forbidden", 403)
				return
			}
			clientIP := clientIPKey(r.RemoteAddr)
			now := time.Now()
			if b.isAuthLocked(clientIP, now) {
				w.Header().Set("Retry-After", strconv.Itoa(int(authLockoutPeriod.Seconds())))
				http.Error(w, "Too Many Requests", http.StatusTooManyRequests)
				return
			}
			auth, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			if !ok {
				if b.recordAuthFailure(clientIP, now) {
					w.Header().Set("Retry-After", strconv.Itoa(int(authLockoutPeriod.Seconds())))
					http.Error(w, "Too Many Requests", http.StatusTooManyRequests)
					return
				}
				http.Error(w, "Unauthorized", 401)
				return
			}
			b.mu.RLock()
			var caller mcpcore.Caller
			var runCtx context.Context
			var idlePiLease bool
			switch {
			case httpMode && match(b.token, auth):
				caller.Source = "http-mcp"
				caller.Transport = "http"
			case !httpMode && match(b.external, auth):
				caller.Source = "external-mcp"
				caller.Transport = "stdio"
			case !httpMode:
				if scope, found := b.runs[auth]; found {
					caller = scope.caller
					caller.Transport = "pi"
					if scope.active {
						runCtx = scope.ctx
					} else {
						idlePiLease = true
					}
				}
			}
			b.mu.RUnlock()
			if caller.Source == "" {
				b.addDiag("rejected request (401): invalid bearer token")
				if b.recordAuthFailure(clientIP, now) {
					w.Header().Set("Retry-After", strconv.Itoa(int(authLockoutPeriod.Seconds())))
					http.Error(w, "Too Many Requests", http.StatusTooManyRequests)
					return
				}
				http.Error(w, "Unauthorized", 401)
				return
			}
			b.clearAuthFailures(clientIP)
			reqSessionID := strings.TrimSpace(r.Header.Get("Mcp-Session-Id"))
			if r.Method == http.MethodDelete && httpMode {
				b.mu.Lock()
				s, found := b.sessions[reqSessionID]
				if !found || s.source != caller.Source {
					b.mu.Unlock()
					http.Error(w, "Session not found", http.StatusNotFound)
					return
				}
				delete(b.sessions, reqSessionID)
				b.mu.Unlock()
				s.cancel()
				w.WriteHeader(http.StatusNoContent)
				return
			}
			if r.Method != "POST" {
				if httpMode {
					w.Header().Set("Allow", "POST, DELETE")
				} else {
					w.Header().Set("Allow", "POST")
				}
				http.Error(w, "Method not allowed", 405)
				return
			}
			if cap, ok := r.Header["X-Arcssh-Allow-Writes"]; ok {
				caller.ReadOnly = caller.ReadOnly || len(cap) != 1 || !mcpcore.AllowsWrites(cap[0])
			}
			if cn := strings.TrimSpace(r.Header.Get("X-Arcssh-Client-Name")); cn != "" {
				caller.ClientName = cn
				caller.ClientVersion = strings.TrimSpace(r.Header.Get("X-Arcssh-Client-Version"))
			}
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, int64(model.EditRequestBytes(b.maxEditMB()))))
			if err != nil {
				http.Error(w, "Invalid request body", 400)
				return
			}
			// An idle warm ACP lease may complete static MCP handshake / tool discovery
			// (initialize, notifications/initialized, tools/list, ping) so arcssh_* tools
			// stay registered on warm processes, while every tool/resource execution stays
			// strictly fail-closed (401) outside an active run.
			if idlePiLease && !isSafeIdleMetadataRPC(raw) {
				b.addDiag("rejected idle warm-lease tool execution (401)")
				http.Error(w, "Unauthorized", 401)
				return
			}
			isInit := isInitializeRPC(raw)
			streaming := false
			if reqSessionID != "" && !isInit {
				session, exists := b.touchSession(reqSessionID, caller.Source)
				if !exists {
					b.addDiag("rejected stale Mcp-Session-Id (404)")
					http.Error(w, "Session not found", http.StatusNotFound)
					return
				}
				w.Header().Set("Mcp-Session-Id", reqSessionID)
				if caller.Source != "pi-agent" {
					caller.CommandSession = session.commands
					runCtx = session.ctx
				}
				if session.name != "" {
					caller.ClientName, caller.ClientVersion = session.name, session.version
				}
				if session.forms && !caller.ReadOnly {
					if b.engine.Approvals.HandleFormReply(reqSessionID, raw) {
						w.WriteHeader(http.StatusAccepted)
						return
					}
					if strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
						caller.Form = &mcpcore.FormChannel{Session: reqSessionID, Send: func(msg []byte) error {
							streaming = true
							w.Header().Set("Content-Type", "text/event-stream")
							if _, err := fmt.Fprintf(w, "data: %s\n\n", msg); err != nil {
								return err
							}
							return http.NewResponseController(w).Flush()
						}}
					}
				}
			}
			requestCtx := r.Context()
			if runCtx != nil {
				var stop context.CancelFunc
				requestCtx, stop = context.WithCancel(requestCtx)
				defer stop()
				after := context.AfterFunc(runCtx, stop)
				defer after()
				if runCtx.Err() != nil {
					http.Error(w, "Revoked", 401)
					return
				}
			}
			result := b.engine.Handle(requestCtx, caller, raw)
			if isInit && result != nil {
				// 旧版 stdio 转发程序只读取整段 JSON，不能接收中途的表单请求。
				canStream := httpMode || r.Header.Get("X-Arcssh-Form") == "1"
				var init struct {
					Params struct {
						ClientInfo struct{ Name, Version string }
					}
				}
				_ = json.Unmarshal(raw, &init)
				info := init.Params.ClientInfo
				sid := b.createSession(ctx, bridgeSession{
					commands: &mcpcore.CommandSession{},
					source:   caller.Source, name: info.Name, version: info.Version,
					forms: caller.Source != "pi-agent" && canStream && mcpcore.SupportsForms(raw),
				})
				w.Header().Set("Mcp-Session-Id", sid)
			}
			if result == nil {
				w.WriteHeader(202)
				return
			}
			if streaming {
				data, err := json.Marshal(result)
				if err == nil {
					_, _ = fmt.Fprintf(w, "data: %s\n\n", data)
				}
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(result)
		}),
	}
	go func() {
		err := l.srv.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		l.done <- err
	}()
	return l, nil
}

func (b *Server) RegisterPiRunToken(ids []string, writes bool) (Endpoint, func(), error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return Endpoint{}, nil, errors.New("bridge closed")
	}
	key := token()
	ctx, cancel := context.WithCancel(b.root)
	b.runs[key] = scoped{
		caller: mcpcore.Caller{Source: "pi-agent", Transport: "pi", HostIDs: slices.Clone(ids), ReadOnly: !writes},
		ctx:    ctx,
		cancel: cancel,
		active: true,
	}
	return Endpoint{"http://" + b.bridge.addr + "/mcp", key}, func() { b.mu.Lock(); delete(b.runs, key); cancel(); b.mu.Unlock() }, nil
}

// RegisterManagedPiToken allocates a long-lived, initially inactive token lease for a warm ACP agent process.
func (b *Server) RegisterManagedPiToken() (*PiTokenLease, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return nil, errors.New("bridge closed")
	}
	key := token()
	b.runs[key] = scoped{
		caller: mcpcore.Caller{Source: "pi-agent", Transport: "pi", ReadOnly: true},
		active: false,
	}
	return &PiTokenLease{
		srv:      b,
		key:      key,
		endpoint: Endpoint{URL: "http://" + b.bridge.addr + "/mcp", Token: key},
	}, nil
}

func (b *Server) Rotate() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return errors.New("bridge closed")
	}
	t := token()
	if err := privateFile(filepath.Join(b.dir, "mcp-http-token"), []byte(t)); err != nil {
		return err
	}
	b.token = t
	b.addDiagLocked("rotated HTTP bearer token")
	return nil
}

// Configure updates HTTP listener atomically: when switching bind address/port,
// it binds the new listener first and rolls back cleanly keeping the previous listener alive on failure.
func (b *Server) Configure(p model.McpPolicy) {
	b.configMu.Lock()
	defer b.configMu.Unlock()

	cfg := p.HTTP
	if cfg.Host == "" {
		cfg.Host = "127.0.0.1"
	}
	if cfg.Port == 0 {
		cfg.Port = 18930
	}
	if cfg.Path == "" {
		cfg.Path = "/mcp"
	}
	targetAddr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))

	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	old := b.http
	oldCfg := b.httpCfg
	b.httpCfg = cfg
	b.httpErr = ""
	b.mu.Unlock()

	if !cfg.Enabled {
		if old != nil {
			_ = old.stop()
			b.mu.Lock()
			b.http = nil
			b.mu.Unlock()
			b.addDiag("stopped HTTP MCP listener on %s", old.addr)
		}
		return
	}

	if err := b.ensureToken(); err != nil {
		b.mu.Lock()
		b.httpErr = err.Error()
		b.mu.Unlock()
		b.addDiag("HTTP MCP token error: %v", err)
		return
	}

	// Same bind address: update path/whitelist in-place with zero downtime.
	if old != nil && old.addr == targetAddr {
		b.addDiag("updated HTTP MCP config in-place on http://%s%s", old.addr, cfg.Path)
		return
	}

	// Try binding the new address first so a port conflict preserves the old working listener.
	newL, err := b.listen(targetAddr, cfg.Path, true)
	if err != nil {
		b.mu.Lock()
		b.httpCfg = oldCfg
		b.httpErr = err.Error()
		b.mu.Unlock()
		b.addDiag("failed to bind HTTP MCP on %s (rolled back): %v", targetAddr, err)
		return
	}

	b.mu.Lock()
	b.http = newL
	b.httpErr = ""
	b.mu.Unlock()
	b.addDiag("started HTTP MCP listener on http://%s%s", newL.addr, cfg.Path)

	if old != nil {
		_ = old.stop()
	}
}

func (b *Server) ensureToken() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.token != "" {
		return nil
	}
	file := filepath.Join(b.dir, "mcp-http-token")
	data, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		data = []byte(token())
	} else if err != nil {
		return err
	}
	decoded, err := hex.DecodeString(strings.TrimSpace(string(data)))
	if err != nil || len(decoded) != 32 {
		return errors.New("invalid MCP HTTP token file")
	}
	clean := []byte(strings.TrimSpace(string(data)))
	if err := privateFile(file, clean); err != nil {
		return err
	}
	b.token = string(clean)
	return nil
}

func (b *Server) Status(binary, stableBinary string, stableInstalled bool) model.McpStatus {
	p := b.engine.Policy.Get()
	b.mu.RLock()
	defer b.mu.RUnlock()
	httpPath := p.HTTP.Path
	if httpPath == "" {
		httpPath = "/mcp"
	}
	s := model.McpStatus{
		BridgeRunning:         !b.closed,
		DataDir:               b.dir,
		DataDirMode:           b.dataDirMode,
		McpBinaryPath:         binary,
		StableBinaryPath:      stableBinary,
		StableBinaryInstalled: stableInstalled,
		EmergencyReadOnly:     p.EmergencyReadOnly,
		HTTPEnabled:           p.HTTP.Enabled,
		HTTPRunning:           b.http != nil,
		HTTPPath:              httpPath,
		HTTPError:             b.httpErr,
		HTTPToken:             b.token,
	}
	if b.http != nil {
		s.HTTPEndpoint = "http://" + b.http.addr + httpPath
	}
	return s
}

func isInitializeRPC(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var head struct {
		Method string `json:"method"`
	}
	return json.Unmarshal(trimmed, &head) == nil && head.Method == "initialize"
}

// isSafeIdleMetadataRPC permits only single non-batch static MCP handshake/discovery requests
// and benign notifications on an inactive warm Pi lease; any tool or resource execution
// (tools/call, resources/read) is strictly rejected.
func isSafeIdleMetadataRPC(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var head struct {
		Method string `json:"method"`
	}
	if json.Unmarshal(trimmed, &head) != nil {
		return false
	}
	switch head.Method {
	case "initialize",
		"notifications/initialized",
		"notifications/cancelled",
		"notifications/roots/list_changed",
		"tools/list",
		"resources/list",
		"resources/templates/list",
		"prompts/list",
		"ping":
		return true
	default:
		return false
	}
}

func (b *Server) createSession(ctx context.Context, session bridgeSession) string {
	sid := token()
	now := time.Now()
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.sessions) >= maxBridgeSessions {
		// Evict oldest session when reaching capacity.
		var oldestID string
		var oldestTime time.Time
		for k, session := range b.sessions {
			if oldestID == "" || session.seen.Before(oldestTime) {
				oldestID = k
				oldestTime = session.seen
			}
		}
		if oldestID != "" {
			b.sessions[oldestID].cancel()
			delete(b.sessions, oldestID)
		}
	}
	session.ctx, session.cancel = context.WithCancel(ctx)
	session.seen = now
	b.sessions[sid] = session
	return sid
}

func (b *Server) touchSession(sid, source string) (bridgeSession, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	s, ok := b.sessions[sid]
	if !ok || s.source != source || s.ctx.Err() != nil {
		return bridgeSession{}, false
	}
	s.seen = time.Now()
	b.sessions[sid] = s
	return s, true
}

func (b *Server) Close() error {
	b.configMu.Lock()
	defer b.configMu.Unlock()
	b.mu.Lock()
	b.closed = true
	for k, r := range b.runs {
		if r.cancel != nil {
			r.cancel()
		}
		delete(b.runs, k)
	}
	h := b.http
	b.http = nil
	b.mu.Unlock()
	return errors.Join(os.Remove(filepath.Join(b.dir, "mcp-bridge.json")), b.bridge.stop(), h.stop())
}
