package sshclient

import (
	"arcssh/internal/keyidentity"
	"arcssh/internal/model"
	"arcssh/internal/otp"
	"arcssh/internal/ppk"
	"arcssh/internal/store"
	"arcssh/internal/systemproxy"
	"arcssh/internal/x11fwd"
	"bufio"
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/net/proxy"
)

const (
	authPromptTimeout         = 120 * time.Second
	maxProxyHeader            = 8 << 10
	maxQuestions              = 8
	maxInteractiveRounds      = 16
	maxInteractiveNotices     = 8
	maxInteractiveNoticeBytes = 4 << 10
)

var (
	errAuthCancelled = errors.New("SSH authentication cancelled")
	errKeyLocked     = errors.New("SSH private key passphrase was not provided")

	// ErrTooManyAuthAttempts is returned when authentication exhausts attempts
	// or the server disconnects due to excessive authentication failures.
	ErrTooManyAuthAttempts = errors.New("too many authentication attempts")

	// ansiEscapeSeq strips ANSI CSI, OSC, and simple 2-byte ESC sequences before
	// displaying server-supplied keyboard-interactive notices and prompts.
	ansiEscapeSeq = regexp.MustCompile(`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])`)
)

// tooManyAuthAttemptsError preserves the original disconnect cause while
// matching errors.Is(err, ErrTooManyAuthAttempts).
type tooManyAuthAttemptsError struct{ cause error }

func (e *tooManyAuthAttemptsError) Error() string {
	if e.cause == nil {
		return ErrTooManyAuthAttempts.Error()
	}
	return fmt.Sprintf("%s: %v", ErrTooManyAuthAttempts.Error(), e.cause)
}

func (e *tooManyAuthAttemptsError) Unwrap() error { return e.cause }

func (e *tooManyAuthAttemptsError) Is(target error) bool {
	return target == ErrTooManyAuthAttempts
}

func containsTooManyAuthAttempts(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "too many authentication failures") ||
		strings.Contains(msg, "too many authentication attempts")
}

// AuthPromptFunc asks the user for interactive SSH credentials (login password,
// private key passphrase, or keyboard-interactive / OTP challenges).
type AuthPromptFunc func(ctx context.Context, ch model.AuthPromptChallenge) ([]string, bool, error)

// HopProgress reports per-hop progress while traversing ProxyJump chains.
type HopProgress struct {
	HostID   string `json:"hostId"`
	HopIndex int    `json:"hopIndex"`
	HopTotal int    `json:"hopTotal"`
	HopName  string `json:"hopName"`
	HopAddr  string `json:"hopAddr"`
	Status   string `json:"status"` // connecting | connected | error
	Error    string `json:"error,omitempty"`
}

type Dialer struct {
	Store         *store.Store
	Keys          *KnownHosts
	PromptAuth    AuthPromptFunc
	OnHopProgress func(HopProgress)
	DialAgent     func() (agent.ExtendedAgent, io.Closer, error)
}

type Connection struct {
	binding          string
	transferPeer     string
	Client           *ssh.Client
	jumps            []*ssh.Client
	rootConn         net.Conn
	Latency          time.Duration
	shared           atomic.Bool
	agentClient      agent.ExtendedAgent
	agentConn        io.Closer
	forwardAgent     bool
	forwardAgentOnce sync.Once

	ctx            context.Context
	cancel         context.CancelFunc
	hostCfg        model.HostConfig
	resolvedProxy  model.ProxyConfig
	targetDial     func(context.Context, string, string) (net.Conn, error)
	serverVersion  string
	negotiated     Negotiated
	weakAlgorithms []string

	fileAuthMu   sync.Mutex
	fileAuth     fileAuthSnapshot
	fileMu       sync.Mutex
	fileEntry    *fileTransport
	fileFallback bool
	fileClosed   bool
	fileStop     chan struct{}
	fileStopOnce sync.Once

	x11mu     sync.Mutex
	x11       *x11fwd.Hub
	x11client *ssh.Client

	probeMu         sync.Mutex
	probes          *auxiliaryProbes
	probesAnswered  atomic.Bool
	interactiveOnly atomic.Bool
	hasShell        atomic.Bool
}

// MarkShared marks the transport as owned by an interactive Session so borrowed
// background probes or cancelled subchannels never tear down the live connection.
func (c *Connection) MarkShared() {
	if c != nil {
		c.shared.Store(true)
	}
}

func (c *Connection) IsShared() bool {
	return c != nil && c.shared.Load()
}

// NegotiatedAlgorithms returns the KEX/HostKey/Cipher/MAC suite agreed on for
// the target connection during the SSH handshake.
func (c *Connection) NegotiatedAlgorithms() Negotiated {
	if c == nil {
		return Negotiated{}
	}
	return c.negotiated
}

// WeakAlgorithms returns any weak algorithms negotiated on this connection.
func (c *Connection) WeakAlgorithms() []string {
	if c == nil {
		return nil
	}
	return slices.Clone(c.weakAlgorithms)
}

func (c *Connection) Close() {
	if c == nil {
		return
	}
	c.closeFileClient()
	c.closeX11()
	if c.cancel != nil {
		c.cancel()
	}
	if c.agentConn != nil {
		_ = c.agentConn.Close()
		c.agentConn = nil
	}
	if c.rootConn != nil {
		c.rootConn.Close()
	}
	if c.Client != nil {
		c.Client.Close()
	}
	closeJumps(c.jumps)
}

func closeJumps(jumps []*ssh.Client) {
	for i := len(jumps) - 1; i >= 0; i-- {
		jumps[i].Close()
	}
}

func Address(h model.HostConfig) string {
	return net.JoinHostPort(h.Host, strconv.Itoa(h.Port))
}

func (d *Dialer) chain(h model.HostConfig) ([]model.HostConfig, error) {
	chain := []model.HostConfig{h}
	visited := map[string]bool{h.ID: true}
	for h.Jump.Enabled {
		id := h.Jump.HostID
		if visited[id] {
			return nil, fmt.Errorf("ProxyJump cycle at host %q", id)
		}
		visited[id] = true
		next, err := d.Store.GetHostForEdit(id)
		if err != nil {
			return nil, fmt.Errorf("resolve ProxyJump: %w", err)
		}
		h = next
		chain = append(chain, h)
	}
	return chain, nil
}

func (d *Dialer) Connect(ctx context.Context, h model.HostConfig, prompt, wait bool) (*Connection, error) {
	return d.connectBound(ctx, h, prompt, wait, "")
}

func (d *Dialer) connectBound(ctx context.Context, h model.HostConfig, prompt, wait bool, expected string) (*Connection, error) {
	mode := trustExisting
	if prompt {
		mode = trustReturn
		if wait {
			mode = trustWait
		}
	}
	chain, err := d.chain(h)
	if err != nil {
		return nil, err
	}
	binding, err := store.ChainHash(chain)
	if err != nil {
		return nil, err
	}
	if expected != "" && binding != expected {
		return nil, errors.New("approval drift: SSH route changed")
	}
	connCtx, cancel := context.WithCancel(context.Background())
	result := &Connection{
		binding:      binding,
		forwardAgent: h.ForwardAgent,
		ctx:          connCtx,
		cancel:       cancel,
		hostCfg:      h,
		fileStop:     make(chan struct{}),
	}
	totalHops := len(chain)
	for i := len(chain) - 1; i >= 0; i-- {
		cfg := chain[i]
		hopIndex := totalHops - i
		hopName := strings.TrimSpace(cfg.Name)
		if hopName == "" {
			hopName = Address(cfg)
		}
		if d.OnHopProgress != nil && totalHops > 1 {
			d.OnHopProgress(HopProgress{
				HostID:   h.ID,
				HopIndex: hopIndex,
				HopTotal: totalHops,
				HopName:  hopName,
				HopAddr:  Address(cfg),
				Status:   "connecting",
			})
		}
		var hop *ssh.Client
		if len(result.jumps) > 0 {
			hop = result.jumps[len(result.jumps)-1]
		}
		client, latency, err := d.dial(ctx, cfg, hop, mode, result, i == 0)
		if err != nil {
			if d.OnHopProgress != nil && totalHops > 1 {
				d.OnHopProgress(HopProgress{
					HostID:   h.ID,
					HopIndex: hopIndex,
					HopTotal: totalHops,
					HopName:  hopName,
					HopAddr:  Address(cfg),
					Status:   "error",
					Error:    err.Error(),
				})
			}
			result.Close()
			return nil, fmt.Errorf("connect %s: %w", Address(cfg), err)
		}
		if d.OnHopProgress != nil && totalHops > 1 {
			d.OnHopProgress(HopProgress{
				HostID:   h.ID,
				HopIndex: hopIndex,
				HopTotal: totalHops,
				HopName:  hopName,
				HopAddr:  Address(cfg),
				Status:   "connected",
			})
		}
		result.Latency += latency
		if i == 0 {
			result.Client = client
		} else {
			result.jumps = append(result.jumps, client)
		}
	}
	result.transferPeer = transferPeerID(chain, result.fileAuth.hostKey)
	return result, nil
}

type handshakeHostKey struct {
	mu            sync.Mutex
	handshakeDone bool
	approvedKey   []byte
	verify        ssh.HostKeyCallback
	onApproved    func(ssh.PublicKey)
}

func (h *handshakeHostKey) callback(host string, remote net.Addr, key ssh.PublicKey) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	// The transport may request another exchange as NewClientConn returns.
	if h.handshakeDone || h.approvedKey != nil {
		if !bytes.Equal(h.approvedKey, key.Marshal()) {
			return errors.New("SSH host key changed during rekey")
		}
		return nil
	}
	if err := h.verify(host, remote, key); err != nil {
		return err
	}
	h.approvedKey = key.Marshal()
	if h.onApproved != nil {
		h.onApproved(key)
	}
	return nil
}

// deadlineGuard pauses the short transport timeout while waiting for interactive
// user approval (host key TOFU or auth prompts) and restores it immediately after.
type deadlineGuard struct {
	mu        sync.Mutex
	closeConn func()
	cancel    context.CancelFunc
	stop      func() bool
	fired     bool
}

func newDeadlineGuard(parent context.Context, timeout time.Duration, closeConn func()) *deadlineGuard {
	g := &deadlineGuard{closeConn: closeConn}
	ctx, cancel := context.WithTimeout(parent, timeout)
	g.cancel = cancel
	g.stop = context.AfterFunc(ctx, closeConn)
	return g
}

func (g *deadlineGuard) runInteractive(parent context.Context, interactTimeout, resumeTimeout time.Duration, fn func(context.Context) error) error {
	g.mu.Lock()
	if g.fired || (g.stop != nil && !g.stop()) {
		g.fired = true
		g.mu.Unlock()
		return errors.New("SSH handshake deadline expired")
	}
	if g.cancel != nil {
		g.cancel()
	}
	interactCtx, cancelInteract := context.WithTimeout(parent, interactTimeout)
	g.cancel = cancelInteract
	g.stop = context.AfterFunc(interactCtx, g.closeConn)
	g.mu.Unlock()

	err := fn(interactCtx)
	if err != nil {
		return err
	}

	g.mu.Lock()
	if g.stop != nil && !g.stop() {
		g.fired = true
		g.mu.Unlock()
		if interactCtx.Err() != nil {
			return interactCtx.Err()
		}
		return errors.New("SSH interactive deadline expired")
	}
	cancelInteract()
	resumeCtx, cancelResume := context.WithTimeout(parent, resumeTimeout)
	g.cancel = cancelResume
	g.stop = context.AfterFunc(resumeCtx, g.closeConn)
	g.mu.Unlock()
	return nil
}

func (g *deadlineGuard) finish() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	stopped := !g.fired
	if g.stop != nil {
		if !g.stop() {
			stopped = false
			g.fired = true
		}
		g.stop = nil
	}
	if g.cancel != nil {
		g.cancel()
		g.cancel = nil
	}
	return stopped
}

func (g *deadlineGuard) cleanup() {
	g.finish()
}

func (d *Dialer) openAgent() (agent.ExtendedAgent, io.Closer, error) {
	if d != nil && d.DialAgent != nil {
		return d.DialAgent()
	}
	return dialSystemSSHAgent()
}

func wantsSSHAgent(h model.HostConfig) bool {
	if h.UseSSHAgent || h.ForwardAgent || h.Auth.Method == "agent" {
		return true
	}
	for _, m := range h.Auth.AuthOrder {
		if m == "agent" {
			return true
		}
	}
	return false
}

func (d *Dialer) resolveCredentialExtras(h model.HostConfig) (certData string, isSK bool) {
	if d == nil || d.Store == nil || strings.TrimSpace(h.CredentialKeyID) == "" {
		return "", false
	}
	cred, err := d.Store.GetCredentialKeyDecrypted(h.CredentialKeyID)
	if err != nil {
		return "", false
	}
	return cred.CertificateData, cred.IsSecurityKey
}

func (d *Dialer) dial(ctx context.Context, h model.HostConfig, hop *ssh.Client, mode trustMode, result *Connection, isTarget bool) (*ssh.Client, time.Duration, error) {
	var cancelled atomic.Bool
	var promptErrMu sync.Mutex
	var promptErr error
	recordPromptErr := func(err error) {
		if err == nil {
			return
		}
		promptErrMu.Lock()
		if promptErr == nil {
			promptErr = err
		}
		promptErrMu.Unlock()
	}

	algos, err := AlgorithmsForHost(h)
	if err != nil {
		return nil, 0, err
	}

	var guardPtr atomic.Pointer[deadlineGuard]
	timeout := time.Duration(h.Prefs.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 10 * time.Second
	}

	var handshakePrompt AuthPromptFunc
	if mode == trustWait && d.PromptAuth != nil {
		handshakePrompt = func(_ context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
			g := guardPtr.Load()
			if g == nil {
				pctx, cancel := context.WithTimeout(ctx, authPromptTimeout)
				defer cancel()
				return d.PromptAuth(pctx, ch)
			}
			var (
				answers  []string
				accepted bool
			)
			err := g.runInteractive(ctx, authPromptTimeout, timeout, func(interactCtx context.Context) error {
				var perr error
				answers, accepted, perr = d.PromptAuth(interactCtx, ch)
				return perr
			})
			if err != nil {
				recordPromptErr(err)
			}
			return answers, accepted, err
		}
	}

	credCertData, credIsSK := d.resolveCredentialExtras(h)

	skAgent := newEphemeralSKAgent()
	defer skAgent.Close()

	var secretsMu sync.Mutex
	var secretsToClear [][]byte
	trackSecret := func(b []byte) {
		if len(b) == 0 {
			return
		}
		secretsMu.Lock()
		secretsToClear = append(secretsToClear, b)
		secretsMu.Unlock()
	}
	defer func() {
		secretsMu.Lock()
		for _, b := range secretsToClear {
			clear(b)
		}
		secretsToClear = nil
		secretsMu.Unlock()
	}()

	var capture *fileAuthCapture
	if isTarget {
		capture = &fileAuthCapture{}
	}

	var keyLoadErrMu sync.Mutex
	var keyLoadErr error
	setKeyErr := func(err error) {
		if err == nil {
			return
		}
		keyLoadErrMu.Lock()
		if keyLoadErr == nil {
			keyLoadErr = err
		}
		keyLoadErrMu.Unlock()
	}

	var agentErrMu sync.Mutex
	var agentOpenErr error
	var agentClosers []io.Closer
	defer func() {
		for _, c := range agentClosers {
			if c != nil {
				_ = c.Close()
			}
		}
	}()

	var publicKeyOffers atomic.Int32
	methods := d.buildAuthMethods(ctx, authBuildOpts{
		host:            h,
		credCertData:    credCertData,
		credIsSK:        credIsSK,
		isTarget:        isTarget,
		handshakePrompt: handshakePrompt,
		cancelled:       &cancelled,
		skAgent:         skAgent,
		capture:         capture,
		trackSecret:     trackSecret,
		setKeyErr:       setKeyErr,
		recordAgentErr: func(err error) {
			agentErrMu.Lock()
			if agentOpenErr == nil {
				agentOpenErr = err
			}
			agentErrMu.Unlock()
		},
		adoptAgent: func(client agent.ExtendedAgent, closer io.Closer) {
			if closer != nil {
				if isTarget && h.ForwardAgent {
					result.agentClient = client
					result.agentConn = closer
					result.forwardAgent = true
				} else {
					agentClosers = append(agentClosers, closer)
				}
			}
		},
		publicKeyOffers: &publicKeyOffers,
	})

	addr := Address(h)
	start := time.Now()
	netCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	root := result.rootConn
	const tcpSocketBufferBytes = 256 * 1024
	dial := contextDial(func(ctx context.Context, network, address string) (net.Conn, error) {
		nd := &net.Dialer{
			Timeout: timeout,
			KeepAliveConfig: net.KeepAliveConfig{
				Enable:   true,
				Idle:     30 * time.Second,
				Interval: 10 * time.Second,
				Count:    6,
			},
		}
		conn, err := nd.DialContext(ctx, network, address)
		if err == nil {
			if tcp, ok := conn.(*net.TCPConn); ok {
				if err := tcp.SetNoDelay(true); err != nil {
					conn.Close()
					return nil, err
				}
				_ = tcp.SetReadBuffer(tcpSocketBufferBytes)
				_ = tcp.SetWriteBuffer(tcpSocketBufferBytes)
			}
			result.rootConn = conn
		}
		return conn, err
	})
	if hop != nil {
		dial = hop.DialContext
	}

	effectiveProxy := h.Proxy
	proxyCmd := strings.TrimSpace(h.ProxyCommand)
	if proxyCmd == "" && h.Proxy.Type == "command" {
		proxyCmd = strings.TrimSpace(h.Proxy.Host)
	}
	if proxyCmd == "" && hop == nil && (effectiveProxy.Type == "" || effectiveProxy.Type == "none") && h.UseSystemProxy {
		sys := systemproxy.Lookup()
		if kind, proxyHost, proxyPort, ok := sys.ResolveForTarget(h.Host, h.ProxyBypass); ok {
			effectiveProxy = model.ProxyConfig{
				Type: kind,
				Host: proxyHost,
				Port: proxyPort,
			}
		}
	}

	var raw net.Conn
	if proxyCmd != "" && hop == nil {
		raw, err = dialProxyCommand(netCtx, proxyCmd, h.Host, h.Port, h.Auth.Username)
		if err == nil {
			result.rootConn = raw
		}
	} else {
		raw, err = dialThrough(netCtx, dial, addr, effectiveProxy, root)
	}
	if err != nil {
		return nil, 0, err
	}
	latency := time.Since(start)
	closeOnTimeout := rawClose(root, raw)
	guard := newDeadlineGuard(ctx, timeout, closeOnTimeout)
	guardPtr.Store(guard)
	defer guard.cleanup()

	// User approval has its own deadline; pause transport deadline during approval.
	pin := &handshakeHostKey{
		verify: d.Keys.callback(netCtx, h, mode),
		onApproved: func(key ssh.PublicKey) {
			if isTarget && capture != nil {
				capture.recordHostKey(key)
			}
		},
	}
	if mode == trustWait {
		pin.verify = func(host string, remote net.Addr, key ssh.PublicKey) error {
			return guard.runInteractive(ctx, authPromptTimeout, timeout, func(approvalCtx context.Context) error {
				return d.Keys.callback(approvalCtx, h, mode)(host, remote, key)
			})
		}
	}

	var preferredHostKeys []string
	if d.Keys != nil {
		preferredHostKeys = d.Keys.PreferredHostKeyAlgorithms(addr)
	}
	clientCfg := &ssh.ClientConfig{
		Config: ssh.Config{
			KeyExchanges: algos.KeyExchanges,
			Ciphers:      algos.Ciphers,
			MACs:         algos.MACs,
		},
		User:              h.Auth.Username,
		Auth:              methods,
		HostKeyCallback:   pin.callback,
		HostKeyAlgorithms: hostKeyAlgorithms(preferredHostKeys, algos.HostKeys),
	}

	conn, chans, reqs, err := ssh.NewClientConn(raw, addr, clientCfg)
	pin.mu.Lock()
	stopped := guard.finish()
	pin.handshakeDone = err == nil
	pin.verify = nil
	pin.mu.Unlock()
	if err != nil {
		closeOnTimeout()
		if cancelled.Load() {
			return nil, 0, errAuthCancelled
		}
		promptErrMu.Lock()
		pErr := promptErr
		promptErrMu.Unlock()
		if pErr != nil {
			return nil, 0, pErr
		}
		if pc, ok := raw.(*proxyCommandConn); ok {
			if tail := pc.StderrTail(); tail != "" && !strings.Contains(err.Error(), tail) {
				err = fmt.Errorf("%w (proxy stderr: %s)", err, tail)
			}
		}
		if containsTooManyAuthAttempts(err) {
			return nil, 0, &tooManyAuthAttemptsError{cause: err}
		}
		keyLoadErrMu.Lock()
		kErr := keyLoadErr
		keyLoadErrMu.Unlock()
		if kErr != nil && strings.Contains(err.Error(), "ssh: unable to authenticate") {
			err = errors.Join(err, kErr)
		}
		agentErrMu.Lock()
		aErr := agentOpenErr
		agentErrMu.Unlock()
		if aErr != nil && strings.Contains(err.Error(), "ssh: unable to authenticate") {
			err = errors.Join(err, aErr)
		}
		return nil, 0, err
	}
	if !stopped {
		closeOnTimeout()
		return nil, 0, errors.New("SSH handshake deadline expired")
	}
	if isTarget {
		result.hostCfg = h
		result.resolvedProxy = effectiveProxy
		result.serverVersion = string(conn.ServerVersion())
		if InteractiveOnlyBanner(result.serverVersion) {
			result.interactiveOnly.Store(true)
		}
		if negotiated, ok := negotiatedFrom(conn); ok {
			result.negotiated = negotiated
			result.weakAlgorithms = negotiated.Weak()
		}
		if capture != nil {
			result.fileAuthMu.Lock()
			result.fileAuth = capture.finish("")
			result.fileAuthMu.Unlock()
		}
	}
	return ssh.NewClient(conn, chans, reqs), latency, nil
}

func rawClose(root, conn net.Conn) func() {
	return func() {
		if root != nil {
			root.Close()
		}
		conn.Close()
	}
}

func isStaticPasswordPrompt(question string) bool {
	if otp.LooksLikeQuestion(question) {
		return false
	}
	q := strings.ToLower(strings.TrimSpace(question))
	for _, marker := range []string{
		"challenge", "pin", "sms", "passcode", "one-time", "dynamic",
	} {
		if strings.Contains(q, marker) {
			return false
		}
	}
	return strings.Contains(q, "password") || strings.Contains(q, "密码")
}

func stripANSIAndControl(text string) string {
	text = ansiEscapeSeq.ReplaceAllString(text, "")
	text = strings.ReplaceAll(text, "\r\n", "\n")
	return strings.Map(func(r rune) rune {
		switch {
		case r == '\n', r == '\t':
			return r
		case r == '\r':
			return '\n'
		case r < 0x20, r == 0x7f, r >= 0x80 && r < 0xa0, r == utf8.RuneError:
			return -1
		}
		return r
	}, text)
}

func joinNoticeLines(parts ...string) string {
	var out strings.Builder
	for _, p := range parts {
		p = strings.Trim(p, "\n")
		if strings.TrimSpace(p) == "" {
			continue
		}
		if out.Len() > 0 {
			out.WriteByte('\n')
		}
		out.WriteString(p)
	}
	return out.String()
}

type authBuildOpts struct {
	host            model.HostConfig
	credCertData    string
	credIsSK        bool
	isTarget        bool
	handshakePrompt AuthPromptFunc
	cancelled       *atomic.Bool
	skAgent         *ephemeralSKAgent
	capture         *fileAuthCapture
	trackSecret     func([]byte)
	setKeyErr       func(error)
	recordAgentErr  func(error)
	adoptAgent      func(agent.ExtendedAgent, io.Closer)
	publicKeyOffers *atomic.Int32
}

func resolveAuthOrder(h model.HostConfig) []string {
	cfg := h.Auth
	order := append([]string(nil), cfg.AuthOrder...)
	if len(order) == 0 && cfg.Method != "" {
		order = []string{cfg.Method}
	}
	if h.UseSSHAgent || h.ForwardAgent {
		if !slices.Contains(order, "agent") {
			order = append([]string{"agent"}, order...)
		}
	}
	return order
}

func (d *Dialer) buildAuthMethods(ctx context.Context, opts authBuildOpts) []ssh.AuthMethod {
	h := opts.host
	cfg := h.Auth
	order := resolveAuthOrder(h)

	hasKey := cfg.PrivateKeyPem != "" || cfg.PrivateKeyPath != ""
	hasAgent := wantsSSHAgent(h)

	agentBeforeKey := false
	seenAgentOrKey := false
	for _, m := range order {
		if m == "agent" {
			if !seenAgentOrKey {
				agentBeforeKey = true
			}
			seenAgentOrKey = true
		} else if m == "key" {
			seenAgentOrKey = true
		}
	}

	var (
		methods            []ssh.AuthMethod
		pubKeyAdded        bool
		preloadedKey       *preparedLocalKey
		preloadErr         error
		preloaded          bool
		staticPasswordUsed atomic.Bool
		totpUsed           atomic.Bool
	)
	hasFallbackAuth := cfg.Password != "" || strings.TrimSpace(h.TOTPSecret) != "" || opts.handshakePrompt != nil || slices.Contains(order, "password") || slices.Contains(order, "keyboard-interactive")

	for _, method := range order {
		switch method {
		case "agent", "key":
			if pubKeyAdded {
				continue
			}
			if !hasKey && !hasAgent {
				continue
			}
			pubKeyAdded = true
			if !preloaded {
				preloaded = true
				if hasKey {
					preloadedKey, preloadErr = d.preloadConfiguredKey(ctx, opts)
					if preloadErr != nil {
						opts.setKeyErr(preloadErr)
					}
				}
			}
			methods = append(methods, ssh.PublicKeysCallback(func() ([]ssh.Signer, error) {
				if opts.cancelled.Load() {
					return nil, errAuthCancelled
				}
				signers, err := d.collectPublicKeySigners(ctx, opts, preloadedKey, preloadErr, hasAgent, agentBeforeKey)
				if err != nil {
					if opts.cancelled.Load() || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
						return nil, err
					}
					opts.setKeyErr(err)
					if hasFallbackAuth {
						return nil, nil
					}
					return nil, err
				}
				wrapped := wrapCountingSigners(signers, opts.publicKeyOffers)
				if opts.capture != nil {
					wrapped = wrapTrackedSigners(wrapped, opts.capture)
				}
				return wrapped, nil
			}))

		case "password":
			if cfg.Password != "" {
				pw := cfg.Password
				methods = append(methods, ssh.PasswordCallback(func() (string, error) {
					if opts.capture != nil {
						opts.capture.recordPassword(pw, true)
					}
					return pw, nil
				}))
			} else if opts.handshakePrompt != nil {
				methods = append(methods, ssh.PasswordCallback(func() (string, error) {
					if opts.cancelled.Load() {
						return "", errAuthCancelled
					}
					answers, accepted, err := opts.handshakePrompt(ctx, model.AuthPromptChallenge{
						ChallengeID: uuid.NewString(),
						Host:        h.Host,
						Port:        h.Port,
						Username:    cfg.Username,
						Title:       "password",
						Questions: []model.AuthPromptQuestion{
							{Prompt: "登录密码", Echo: false},
						},
					})
					if err != nil {
						return "", err
					}
					if !accepted {
						opts.cancelled.Store(true)
						return "", errAuthCancelled
					}
					var pw string
					if len(answers) > 0 {
						pw = answers[0]
					}
					if opts.capture != nil {
						opts.capture.recordPassword(pw, true)
					}
					return pw, nil
				}))
			}

		case "keyboard-interactive":
			if cfg.Password != "" || strings.TrimSpace(h.TOTPSecret) != "" || opts.handshakePrompt != nil {
				var (
					exchangeRounds int
					questionRounds int
					noticeCount    int
					noticeBytes    int
					pendingNotices []string
				)
				methods = append(methods, ssh.KeyboardInteractive(func(name, instruction string, questions []string, echo []bool) ([]string, error) {
					if exchangeRounds >= maxInteractiveRounds {
						return nil, errors.New("keyboard-interactive exceeded maximum rounds")
					}
					exchangeRounds++
					if opts.cancelled.Load() {
						return nil, errAuthCancelled
					}

					if len(questions) == 0 {
						if noticeCount >= maxInteractiveNotices {
							return nil, errors.New("keyboard-interactive exceeded maximum notification rounds")
						}
						noticeCount++
						if len(name) > maxInteractiveNoticeBytes || len(instruction) > maxInteractiveNoticeBytes {
							return nil, errors.New("keyboard-interactive notification exceeds 4 KiB")
						}
						if note := joinNoticeLines(stripANSIAndControl(name), stripANSIAndControl(instruction)); note != "" {
							extra := len(note)
							if len(pendingNotices) > 0 {
								extra++
							}
							if noticeBytes+extra > maxInteractiveNoticeBytes {
								return nil, errors.New("keyboard-interactive notification exceeds 4 KiB")
							}
							pendingNotices = append(pendingNotices, note)
							noticeBytes += extra
						}
						return []string{}, nil
					}

					if len(questions) > maxQuestions {
						return nil, fmt.Errorf("keyboard-interactive asked %d questions, exceeding max %d", len(questions), maxQuestions)
					}
					questionRounds++

					// Clean and prepend any buffered zero-question notices into instruction.
					cleanInstruction := joinNoticeLines(
						joinNoticeLines(pendingNotices...),
						stripANSIAndControl(instruction),
					)
					pendingNotices = nil
					noticeCount = 0
					noticeBytes = 0

					cleanQuestions := make([]string, len(questions))
					for i, q := range questions {
						cleanQuestions[i] = stripANSIAndControl(q)
					}

					// Try automatic silent resolution using stored password and/or configured TOTP secret.
					if answers, usedTOTP, handled := tryAutoInteractiveAnswers(
						h, cfg.Password, cleanQuestions, echo, &staticPasswordUsed, &totpUsed,
					); handled {
						if opts.capture != nil {
							if usedTOTP {
								opts.capture.recordInteractive(questionRounds, cleanQuestions, echo, answers, false)
								opts.capture.markInteractiveChallenge()
							} else {
								opts.capture.recordInteractive(questionRounds, cleanQuestions, echo, answers, true)
							}
						}
						return answers, nil
					}

					if opts.handshakePrompt == nil {
						return nil, errors.New("keyboard-interactive prompt needs an additional credential")
					}
					qs := make([]model.AuthPromptQuestion, len(cleanQuestions))
					for i, q := range cleanQuestions {
						isEcho := i < len(echo) && echo[i]
						qs[i] = model.AuthPromptQuestion{Prompt: q, Echo: isEcho}
					}
					answers, accepted, err := opts.handshakePrompt(ctx, model.AuthPromptChallenge{
						ChallengeID: uuid.NewString(),
						Host:        h.Host,
						Port:        h.Port,
						Username:    cfg.Username,
						Title:       "keyboard-interactive",
						Instruction: cleanInstruction,
						Questions:   qs,
					})
					if err != nil {
						return nil, err
					}
					if !accepted {
						opts.cancelled.Store(true)
						return nil, errAuthCancelled
					}
					result := make([]string, len(cleanQuestions))
					copy(result, answers)
					if opts.capture != nil {
						// Interactive prompts (OTP, custom challenge, etc.) are treated as
						// non-replayable unless resolved silently from static password.
						opts.capture.recordInteractive(questionRounds, cleanQuestions, echo, result, false)
						opts.capture.markInteractiveChallenge()
					}
					return result, nil
				}))
			}
		}
	}
	return methods
}

func tryAutoInteractiveAnswers(
	h model.HostConfig,
	staticPassword string,
	questions []string,
	echo []bool,
	staticPasswordUsed *atomic.Bool,
	totpUsed *atomic.Bool,
) ([]string, bool, bool) {
	answers := make([]string, len(questions))
	var wantTOTP, wantPassword bool
	for i, q := range questions {
		isEcho := i < len(echo) && echo[i]
		if isEcho {
			if h.Auth.Username != "" {
				answers[i] = h.Auth.Username
				continue
			}
			return nil, false, false
		}
		switch {
		case otp.LooksLikeQuestion(q):
			if strings.TrimSpace(h.TOTPSecret) == "" || totpUsed.Load() {
				return nil, false, false
			}
			parsed, err := otp.Parse(h.TOTPSecret)
			if err != nil {
				return nil, false, false
			}
			code := parsed.Code(time.Now())
			if code == "" {
				return nil, false, false
			}
			answers[i] = code
			wantTOTP = true
		case isStaticPasswordPrompt(q):
			if staticPassword == "" || staticPasswordUsed.Load() {
				return nil, false, false
			}
			answers[i] = staticPassword
			wantPassword = true
		default:
			return nil, false, false
		}
	}
	if !wantTOTP && !wantPassword {
		return nil, false, false
	}
	if wantPassword {
		staticPasswordUsed.Store(true)
	}
	if wantTOTP {
		totpUsed.Store(true)
	}
	return answers, wantTOTP, true
}

type preparedLocalKey struct {
	signer         ssh.Signer
	rawPub         ssh.PublicKey
	lazyOrSK       bool
	needAgentForSK bool
	needsPrompt    bool
	rawKeyData     []byte
	parseErr       error
}

func (d *Dialer) collectPublicKeySigners(
	ctx context.Context,
	opts authBuildOpts,
	preloaded *preparedLocalKey,
	preloadErr error,
	hasAgent bool,
	agentBeforeKey bool,
) ([]ssh.Signer, error) {
	h := opts.host
	cfg := h.Auth

	var (
		localSigner       ssh.Signer
		localRawPub       ssh.PublicKey
		localCertSigner   ssh.Signer
		localIsLazyOrSK   bool
		needAgentForSKKey bool
	)

	if preloadErr != nil {
		if !hasAgent || h.IdentitiesOnly {
			return nil, preloadErr
		}
	} else if preloaded != nil {
		if preloaded.needsPrompt {
			if opts.handshakePrompt == nil {
				return nil, fmt.Errorf("load SSH private key: %w", preloaded.parseErr)
			}
			unlocked, unlockErr := promptUnlockPrivateKey(ctx, h, preloaded.rawKeyData, opts.handshakePrompt, opts.cancelled, opts.trackSecret)
			if unlockErr != nil {
				return nil, unlockErr
			}
			localSigner = unlocked
			localRawPub = unlocked.PublicKey()
		} else {
			localSigner = preloaded.signer
			localRawPub = preloaded.rawPub
			localIsLazyOrSK = preloaded.lazyOrSK
			needAgentForSKKey = preloaded.needAgentForSK
		}
	}

	var agentSigners []ssh.Signer
	var agentClient agent.ExtendedAgent
	if hasAgent || needAgentForSKKey {
		client, closer, err := d.openAgent()
		if err != nil {
			if hasAgent {
				opts.recordAgentErr(err)
			}
		} else {
			agentClient = client
			opts.adoptAgent(client, closer)
			if client != nil {
				list, listErr := client.Signers()
				if listErr != nil {
					if hasAgent {
						opts.recordAgentErr(listErr)
					}
				} else {
					agentSigners = list
				}
			}
		}
	}

	// Build allowed key bytes when IdentitiesOnly=true or when deduplicating.
	allowedPubs := make(map[string]struct{})
	if localRawPub != nil {
		allowedPubs[string(localRawPub.Marshal())] = struct{}{}
	}
	if localSigner != nil {
		if pub := localSigner.PublicKey(); pub != nil {
			allowedPubs[string(pub.Marshal())] = struct{}{}
		}
	}

	// If an agent already holds our configured key (including matching cert key),
	// prefer the already-unlocked agent signer for a seamless handshake.
	var matchedAgentSigners []ssh.Signer
	var unmatchedAgentSigners []ssh.Signer
	usedPubs := make(map[string]bool)

	for _, ag := range agentSigners {
		if ag == nil || ag.PublicKey() == nil {
			continue
		}
		agPubBytes := string(ag.PublicKey().Marshal())
		if localRawPub != nil && agPubBytes == string(localRawPub.Marshal()) {
			certified, certErr := attachUserCertificate(h, cfg.PrivateKeyPath, opts.credCertData, ag)
			if certErr != nil {
				return nil, certErr
			}
			allowedPubs[string(certified.PublicKey().Marshal())] = struct{}{}
			if !usedPubs[string(certified.PublicKey().Marshal())] {
				usedPubs[string(certified.PublicKey().Marshal())] = true
				matchedAgentSigners = append(matchedAgentSigners, certified)
			}
			// Do not prompt or launch ephemeral agent when system agent already holds it.
			if localIsLazyOrSK {
				localSigner = nil
			}
			continue
		}
		if _, isAllowed := allowedPubs[agPubBytes]; isAllowed {
			if !usedPubs[agPubBytes] {
				usedPubs[agPubBytes] = true
				matchedAgentSigners = append(matchedAgentSigners, ag)
			}
			continue
		}
		unmatchedAgentSigners = append(unmatchedAgentSigners, ag)
	}
	if pending, ok := localSigner.(*pendingSecurityKeySigner); ok {
		pending.sysAgent = agentClient
	}

	if localSigner != nil {
		var err error
		localCertSigner, err = attachUserCertificate(h, cfg.PrivateKeyPath, opts.credCertData, localSigner)
		if err != nil {
			return nil, err
		}
		if pub := localCertSigner.PublicKey(); pub != nil {
			allowedPubs[string(pub.Marshal())] = struct{}{}
		}
	}

	if h.IdentitiesOnly {
		var result []ssh.Signer
		result = append(result, matchedAgentSigners...)
		if localCertSigner != nil {
			if pub := localCertSigner.PublicKey(); pub != nil && !usedPubs[string(pub.Marshal())] {
				usedPubs[string(pub.Marshal())] = true
				result = append(result, localCertSigner)
			}
		}
		return result, nil
	}

	var result []ssh.Signer
	appendUnique := func(list ...ssh.Signer) {
		for _, s := range list {
			if s == nil || s.PublicKey() == nil {
				continue
			}
			k := string(s.PublicKey().Marshal())
			if usedPubs[k] {
				continue
			}
			usedPubs[k] = true
			result = append(result, s)
		}
	}
	if agentBeforeKey {
		appendUnique(matchedAgentSigners...)
		appendUnique(unmatchedAgentSigners...)
		if localCertSigner != nil {
			appendUnique(localCertSigner)
		}
	} else {
		if localCertSigner != nil {
			appendUnique(localCertSigner)
		}
		appendUnique(matchedAgentSigners...)
		appendUnique(unmatchedAgentSigners...)
	}
	return result, nil
}

// preloadConfiguredKey performs non-interactive local key loading and public-half
// inspection prior to dialing so format/file/passphrase errors survive even when the
// server does not advertise publickey authentication, while never prompting the user
// before HostKey verification and server publickey acceptance.
func (d *Dialer) preloadConfiguredKey(
	ctx context.Context,
	opts authBuildOpts,
) (*preparedLocalKey, error) {
	h := opts.host
	cfg := h.Auth

	var rawKeyData []byte
	if cfg.PrivateKeyPem != "" {
		rawKeyData = []byte(cfg.PrivateKeyPem)
		if len(rawKeyData) > keyidentity.MaxPrivateKeyBytes() {
			return nil, fmt.Errorf("load SSH private key: %w", keyidentity.ErrTooLarge)
		}
	} else if cfg.PrivateKeyPath != "" {
		var err error
		rawKeyData, err = keyidentity.ReadFile(cfg.PrivateKeyPath)
		if err != nil {
			return nil, fmt.Errorf("load SSH private key: %w", err)
		}
	}
	if len(rawKeyData) == 0 {
		return nil, nil
	}
	opts.trackSecret(rawKeyData)

	makePendingSK := func(pub ssh.PublicKey) *preparedLocalKey {
		keyCopy := append([]byte(nil), rawKeyData...)
		opts.trackSecret(keyCopy)
		pending := &pendingSecurityKeySigner{
			public:    pub,
			keyPath:   cfg.PrivateKeyPath,
			keyBytes:  keyCopy,
			prompt:    makeHostSKPromptFunc(ctx, h, opts.handshakePrompt),
			ephemeral: opts.skAgent,
		}
		return &preparedLocalKey{
			signer:         pending,
			rawPub:         pub,
			lazyOrSK:       true,
			needAgentForSK: true,
		}
	}

	var rawPub ssh.PublicKey
	if cfg.Passphrase != "" {
		pass := []byte(cfg.Passphrase)
		opts.trackSecret(pass)
		signer, parseErr := keyidentity.Parse(rawKeyData, pass)
		clear(pass)
		if parseErr == nil {
			return &preparedLocalKey{
				signer: signer,
				rawPub: signer.PublicKey(),
			}, nil
		}
		var skErr *keyidentity.SecurityKeyError
		if !errors.As(parseErr, &skErr) {
			return nil, fmt.Errorf("load SSH private key: %w", parseErr)
		}
		rawPub = skErr.PublicKey
	}

	if rawPub != nil {
		return makePendingSK(rawPub), nil
	}

	unencSigner, parseErr := keyidentity.Parse(rawKeyData, nil)
	if parseErr == nil {
		return &preparedLocalKey{
			signer: unencSigner,
			rawPub: unencSigner.PublicKey(),
		}, nil
	}

	// Inspect without unlocking first so encrypted OpenSSH/PPK/sk-* public halves
	// can be offered during publickey probing before asking the user.
	inspectName := cfg.PrivateKeyPath
	if inspectName == "" {
		inspectName = "id_key"
	}
	if info, inspectErr := keyidentity.InspectData(inspectName, rawKeyData); inspectErr == nil && info.PublicKey != "" {
		if pk, _, _, _, pkErr := ssh.ParseAuthorizedKey([]byte(info.PublicKey)); pkErr == nil {
			rawPub = pk
		}
	}
	if rawPub == nil && cfg.PrivateKeyPath != "" {
		if pk, pkErr := keyidentity.PublicKey(cfg.PrivateKeyPath); pkErr == nil {
			rawPub = pk
		}
	}

	var skErr *keyidentity.SecurityKeyError
	if errors.As(parseErr, &skErr) || opts.credIsSK || keyidentity.IsSecurityKey(rawPub) {
		if rawPub == nil && skErr != nil {
			rawPub = skErr.PublicKey
		}
		if rawPub == nil {
			return nil, fmt.Errorf("load SSH security key: %w", parseErr)
		}
		return makePendingSK(rawPub), nil
	}

	if !isPassphraseMissingError(parseErr) {
		return nil, fmt.Errorf("load SSH private key: %w", parseErr)
	}

	keyCopy := append([]byte(nil), rawKeyData...)
	opts.trackSecret(keyCopy)
	if rawPub != nil {
		// Clear public key available: wrap in lazy lockedIdentity so HostKeyCallback
		// and server publickey probe acceptance must succeed before asking passphrase.
		locked := &lockedIdentity{
			public:      rawPub,
			keyBytes:    keyCopy,
			keyPath:     cfg.PrivateKeyPath,
			host:        h,
			prompt:      opts.handshakePrompt,
			cancelled:   opts.cancelled,
			trackSecret: opts.trackSecret,
		}
		return &preparedLocalKey{
			signer:   locked,
			rawPub:   rawPub,
			lazyOrSK: true,
		}, nil
	}

	// Legacy encrypted PEM / PKCS#8 with no unencrypted public half: defer
	// interactive passphrase prompt until PublicKeysCallback runs after HostKeyCallback.
	return &preparedLocalKey{
		needsPrompt: true,
		rawKeyData:  keyCopy,
		parseErr:    parseErr,
	}, nil
}

func isPassphraseMissingError(err error) bool {
	if err == nil {
		return false
	}
	var missing *ssh.PassphraseMissingError
	if errors.As(err, &missing) {
		return true
	}
	if errors.Is(err, ppk.ErrWrongPassphrase) || errors.Is(err, x509.IncorrectPasswordError) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "passphrase") || strings.Contains(msg, "encrypted")
}

func promptUnlockPrivateKey(
	ctx context.Context,
	h model.HostConfig,
	rawKeyData []byte,
	prompt AuthPromptFunc,
	cancelled *atomic.Bool,
	trackSecret func([]byte),
) (ssh.Signer, error) {
	if prompt == nil {
		return nil, errors.New("SSH private key passphrase is required")
	}
	answers, accepted, err := prompt(ctx, model.AuthPromptChallenge{
		ChallengeID: uuid.NewString(),
		Host:        h.Host,
		Port:        h.Port,
		Username:    h.Auth.Username,
		Title:       "passphrase",
		Questions: []model.AuthPromptQuestion{
			{Prompt: "私钥口令", Echo: false},
		},
	})
	if err != nil {
		return nil, err
	}
	if !accepted {
		if cancelled != nil {
			cancelled.Store(true)
		}
		return nil, errAuthCancelled
	}
	if len(answers) == 0 || answers[0] == "" {
		return nil, errors.New("SSH private key passphrase is required")
	}
	passphrase := []byte(answers[0])
	if trackSecret != nil {
		trackSecret(passphrase)
	}
	defer clear(passphrase)
	return keyidentity.Parse(rawKeyData, passphrase)
}

// lockedIdentity exposes a key's clear public half during publickey probing
// and only prompts the user for the passphrase when the server accepts the
// public key and requests an actual signature.
type lockedIdentity struct {
	public      ssh.PublicKey
	keyBytes    []byte
	keyPath     string
	host        model.HostConfig
	prompt      AuthPromptFunc
	cancelled   *atomic.Bool
	trackSecret func([]byte)

	mu     sync.Mutex
	signer ssh.Signer
	err    error
}

func (l *lockedIdentity) PublicKey() ssh.PublicKey { return l.public }

func (l *lockedIdentity) Algorithms() []string {
	l.mu.Lock()
	s := l.signer
	l.mu.Unlock()
	if multi, ok := s.(ssh.MultiAlgorithmSigner); ok {
		return multi.Algorithms()
	}
	pub := l.public
	if cert, ok := pub.(*ssh.Certificate); ok && cert.Key != nil {
		pub = cert.Key
	}
	switch pub.Type() {
	case ssh.KeyAlgoRSA, ssh.CertAlgoRSAv01:
		return []string{ssh.KeyAlgoRSASHA256, ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSA}
	default:
		return []string{pub.Type()}
	}
}

func (l *lockedIdentity) Sign(rand io.Reader, data []byte) (*ssh.Signature, error) {
	s, err := l.unlock()
	if err != nil {
		return nil, err
	}
	return s.Sign(rand, data)
}

func (l *lockedIdentity) SignWithAlgorithm(rand io.Reader, data []byte, algorithm string) (*ssh.Signature, error) {
	s, err := l.unlock()
	if err != nil {
		return nil, err
	}
	if algo, ok := s.(ssh.AlgorithmSigner); ok {
		return algo.SignWithAlgorithm(rand, data, algorithm)
	}
	return s.Sign(rand, data)
}

func (l *lockedIdentity) unlock() (ssh.Signer, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.signer != nil || l.err != nil {
		return l.signer, l.err
	}
	if l.prompt == nil {
		l.err = errKeyLocked
		return nil, l.err
	}
	s, err := promptUnlockPrivateKey(context.Background(), l.host, l.keyBytes, l.prompt, l.cancelled, l.trackSecret)
	if err != nil {
		l.err = err
		return nil, err
	}
	l.signer = s
	return s, nil
}

func wrapCountingSigners(signers []ssh.Signer, counter *atomic.Int32) []ssh.Signer {
	if counter == nil || len(signers) == 0 {
		return signers
	}
	wrapped := make([]ssh.Signer, len(signers))
	for i, s := range signers {
		switch typed := s.(type) {
		case ssh.MultiAlgorithmSigner:
			wrapped[i] = &offeredMultiAlgorithmSigner{MultiAlgorithmSigner: typed, counter: counter}
		case ssh.AlgorithmSigner:
			wrapped[i] = &offeredAlgorithmSigner{AlgorithmSigner: typed, counter: counter}
		default:
			wrapped[i] = &offeredSigner{Signer: s, counter: counter}
		}
	}
	return wrapped
}

type offeredSigner struct {
	ssh.Signer
	counter *atomic.Int32
}

func (s *offeredSigner) Sign(rand io.Reader, data []byte) (*ssh.Signature, error) {
	s.counter.Add(1)
	return s.Signer.Sign(rand, data)
}

type offeredAlgorithmSigner struct {
	ssh.AlgorithmSigner
	counter *atomic.Int32
}

func (s *offeredAlgorithmSigner) Sign(rand io.Reader, data []byte) (*ssh.Signature, error) {
	s.counter.Add(1)
	return s.AlgorithmSigner.Sign(rand, data)
}

func (s *offeredAlgorithmSigner) SignWithAlgorithm(rand io.Reader, data []byte, algorithm string) (*ssh.Signature, error) {
	s.counter.Add(1)
	return s.AlgorithmSigner.SignWithAlgorithm(rand, data, algorithm)
}

type offeredMultiAlgorithmSigner struct {
	ssh.MultiAlgorithmSigner
	counter *atomic.Int32
}

func (s *offeredMultiAlgorithmSigner) Sign(rand io.Reader, data []byte) (*ssh.Signature, error) {
	s.counter.Add(1)
	return s.MultiAlgorithmSigner.Sign(rand, data)
}

func (s *offeredMultiAlgorithmSigner) SignWithAlgorithm(rand io.Reader, data []byte, algorithm string) (*ssh.Signature, error) {
	s.counter.Add(1)
	return s.MultiAlgorithmSigner.SignWithAlgorithm(rand, data, algorithm)
}

type contextDial func(context.Context, string, string) (net.Conn, error)

func (d contextDial) Dial(network, address string) (net.Conn, error) {
	return d(context.Background(), network, address)
}

func (d contextDial) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return d(ctx, network, address)
}

// prefixedConn delivers already-buffered bytes before delegating to the underlying Conn.
type prefixedConn struct {
	net.Conn
	pending []byte
}

func (c *prefixedConn) Read(data []byte) (int, error) {
	if len(c.pending) > 0 {
		n := copy(data, c.pending)
		c.pending = c.pending[n:]
		return n, nil
	}
	return c.Conn.Read(data)
}

func dialThrough(ctx context.Context, dial contextDial, target string, p model.ProxyConfig, root net.Conn) (net.Conn, error) {
	switch p.Type {
	case "", "none":
		return dial(ctx, "tcp", target)
	case "socks5":
		var auth *proxy.Auth
		if p.Username != "" || p.Password != "" {
			auth = &proxy.Auth{User: p.Username, Password: p.Password}
		}
		var stop func() bool
		forward := contextDial(func(ctx context.Context, network, address string) (net.Conn, error) {
			conn, err := dial(ctx, network, address)
			if err == nil {
				stop = context.AfterFunc(ctx, rawClose(root, conn))
			}
			return conn, err
		})
		socks, err := proxy.SOCKS5("tcp", net.JoinHostPort(p.Host, strconv.Itoa(p.Port)), auth, forward)
		if err != nil {
			return nil, err
		}
		conn, err := socks.(proxy.ContextDialer).DialContext(ctx, "tcp", target)
		if stop != nil && !stop() && err == nil {
			conn.Close()
			return nil, ctx.Err()
		}
		return conn, err
	case "http":
		raw, err := dial(ctx, "tcp", net.JoinHostPort(p.Host, strconv.Itoa(p.Port)))
		if err != nil {
			return nil, err
		}
		stop := context.AfterFunc(ctx, rawClose(root, raw))
		conn, err := httpConnectThrough(raw, target, p)
		if !stop() && err == nil {
			err = ctx.Err()
		}
		if err != nil {
			raw.Close()
			return nil, err
		}
		return conn, nil
	default:
		return nil, fmt.Errorf("unsupported proxy type %q", p.Type)
	}
}

func httpConnectThrough(raw net.Conn, target string, p model.ProxyConfig) (net.Conn, error) {
	if strings.ContainsAny(target, " \r\n\t\x00") {
		return nil, fmt.Errorf("invalid target address %q for HTTP CONNECT", target)
	}
	var request strings.Builder
	request.WriteString("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n")
	if p.Username != "" || p.Password != "" {
		credentials := base64.StdEncoding.EncodeToString([]byte(p.Username + ":" + p.Password))
		request.WriteString("Proxy-Authorization: Basic " + credentials + "\r\n")
	}
	request.WriteString("\r\n")
	if _, err := io.WriteString(raw, request.String()); err != nil {
		return nil, err
	}

	reader := bufio.NewReaderSize(io.LimitReader(raw, maxProxyHeader), 1024)
	total := 0
	statusLine, err := readProxyHeaderLine(reader, &total)
	if err != nil {
		return nil, fmt.Errorf("HTTP proxy CONNECT failed: %w", err)
	}
	fields := strings.Fields(statusLine)
	if len(fields) < 2 || !strings.HasPrefix(fields[0], "HTTP/") {
		return nil, errors.New("HTTP proxy returned a malformed response")
	}
	statusCode, err := strconv.Atoi(fields[1])
	if err != nil {
		return nil, errors.New("HTTP proxy returned an invalid status code")
	}
	for {
		headerLine, err := readProxyHeaderLine(reader, &total)
		if err != nil {
			return nil, fmt.Errorf("HTTP proxy response headers invalid: %w", err)
		}
		if headerLine == "" {
			break
		}
	}
	if statusCode < 200 || statusCode > 299 {
		reason := strings.TrimSpace(strings.Join(fields[2:], " "))
		return nil, fmt.Errorf("HTTP proxy CONNECT returned %d %s", statusCode, cleanProxyReason(reason))
	}
	if reader.Buffered() > 0 {
		rest, _ := reader.Peek(reader.Buffered())
		return &prefixedConn{Conn: raw, pending: append([]byte(nil), rest...)}, nil
	}
	return raw, nil
}

func readProxyHeaderLine(reader *bufio.Reader, total *int) (string, error) {
	line, err := reader.ReadString('\n')
	*total += len(line)
	if err != nil {
		if errors.Is(err, io.EOF) && *total >= maxProxyHeader {
			return "", errors.New("proxy response headers exceed 8 KiB")
		}
		return "", err
	}
	if *total > maxProxyHeader {
		return "", errors.New("proxy response headers exceed 8 KiB")
	}
	return strings.TrimRight(line, "\r\n"), nil
}

func cleanProxyReason(value string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, value)
}
