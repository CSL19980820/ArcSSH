package sshclient

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/net/proxy"
)

const authPromptTimeout = 120 * time.Second

var errAuthCancelled = errors.New("SSH authentication cancelled")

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
	Client           *ssh.Client
	jumps            []*ssh.Client
	rootConn         net.Conn
	Latency          time.Duration
	shared           atomic.Bool
	agentClient      agent.ExtendedAgent
	agentConn        io.Closer
	forwardAgent     bool
	forwardAgentOnce sync.Once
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

func (c *Connection) Close() {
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
	result := &Connection{binding: binding, forwardAgent: h.ForwardAgent}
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
	return result, nil
}

type handshakeHostKey struct {
	mu            sync.Mutex
	handshakeDone bool
	approvedKey   []byte
	verify        ssh.HostKeyCallback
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

	// Pre-handshake passphrase prompt runs under parent ctx + 120s timeout before TCP dial.
	var prePrompt AuthPromptFunc
	if mode == trustWait && d.PromptAuth != nil {
		prePrompt = func(callCtx context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
			pctx, cancel := context.WithTimeout(callCtx, authPromptTimeout)
			defer cancel()
			return d.PromptAuth(pctx, ch)
		}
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

	var (
		agentClient agent.ExtendedAgent
		agentCloser io.Closer
		agentErr    error
	)
	if wantsSSHAgent(h) {
		agentClient, agentCloser, agentErr = d.openAgent()
		if agentCloser != nil {
			if isTarget && h.ForwardAgent {
				result.agentClient = agentClient
				result.agentConn = agentCloser
				result.forwardAgent = true
			} else {
				defer agentCloser.Close()
			}
		}
	}

	methods, keyErr := authMethods(ctx, h, prePrompt, handshakePrompt, &cancelled, agentClient)
	if cancelled.Load() {
		return nil, 0, errAuthCancelled
	}
	if errors.Is(keyErr, context.Canceled) || errors.Is(keyErr, context.DeadlineExceeded) {
		return nil, 0, keyErr
	}
	if len(methods) == 0 {
		if keyErr != nil {
			return nil, 0, keyErr
		}
		if agentErr != nil {
			return nil, 0, agentErr
		}
	}
	addr := Address(h)
	start := time.Now()
	netCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	root := result.rootConn
	const tcpSocketBufferBytes = 256 * 1024
	dial := contextDial(func(ctx context.Context, network, address string) (net.Conn, error) {
		d := &net.Dialer{
			Timeout: timeout,
			KeepAliveConfig: net.KeepAliveConfig{
				Enable:   true,
				Idle:     30 * time.Second,
				Interval: 10 * time.Second,
				Count:    6,
			},
		}
		conn, err := d.DialContext(ctx, network, address)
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
	var raw net.Conn
	var err error
	proxyCmd := strings.TrimSpace(h.ProxyCommand)
	if proxyCmd == "" && h.Proxy.Type == "command" {
		proxyCmd = strings.TrimSpace(h.Proxy.Host)
	}
	if proxyCmd != "" && hop == nil {
		raw, err = dialProxyCommand(netCtx, proxyCmd, h.Host, h.Port, h.Auth.Username)
		if err == nil {
			result.rootConn = raw
		}
	} else {
		raw, err = dialThrough(netCtx, dial, addr, h.Proxy, root)
	}
	if err != nil {
		return nil, 0, err
	}
	latency := time.Since(start)
	closeOnTimeout := rawClose(root, raw)
	guard := newDeadlineGuard(ctx, timeout, closeOnTimeout)
	guardPtr.Store(guard)
	defer guard.cleanup()

	// User approval has its own deadline. The transport deadline is paused during approval.
	pin := &handshakeHostKey{verify: d.Keys.callback(netCtx, h, mode)}
	if mode == trustWait {
		pin.verify = func(host string, remote net.Addr, key ssh.PublicKey) error {
			return guard.runInteractive(ctx, authPromptTimeout, timeout, func(approvalCtx context.Context) error {
				return d.Keys.callback(approvalCtx, h, mode)(host, remote, key)
			})
		}
	}
	conn, chans, reqs, err := ssh.NewClientConn(raw, addr, &ssh.ClientConfig{
		Config: ssh.Config{Ciphers: []string{"aes128-gcm@openssh.com", "chacha20-poly1305@openssh.com", "aes256-gcm@openssh.com", "aes128-ctr", "aes192-ctr", "aes256-ctr"}},
		User:   h.Auth.Username, Auth: methods, HostKeyCallback: pin.callback,
	})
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
		if keyErr != nil && strings.Contains(err.Error(), "ssh: unable to authenticate") {
			err = errors.Join(err, keyErr)
		}
		return nil, 0, err
	}
	if !stopped {
		closeOnTimeout()
		return nil, 0, errors.New("SSH handshake deadline expired")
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
	q := strings.ToLower(strings.TrimSpace(question))
	for _, marker := range []string{
		"otp", "token", "code", "verif", "2fa", "mfa", "duo",
		"authenticator", "dynamic", "challenge", "pin", "sms",
		"passcode", "one-time", "验证码", "动态", "令牌",
	} {
		if strings.Contains(q, marker) {
			return false
		}
	}
	return strings.Contains(q, "password") || strings.Contains(q, "密码")
}

func authMethods(
	ctx context.Context,
	h model.HostConfig,
	prePrompt AuthPromptFunc,
	handshakePrompt AuthPromptFunc,
	cancelled *atomic.Bool,
	agentClient agent.ExtendedAgent,
) ([]ssh.AuthMethod, error) {
	cfg := h.Auth
	order := append([]string(nil), cfg.AuthOrder...)
	if len(order) == 0 {
		if cfg.Method != "" {
			order = []string{cfg.Method}
		}
	}
	if (h.UseSSHAgent || h.ForwardAgent) && agentClient != nil {
		hasAgent := false
		for _, m := range order {
			if m == "agent" {
				hasAgent = true
				break
			}
		}
		if !hasAgent {
			order = append([]string{"agent"}, order...)
		}
	}
	var methods []ssh.AuthMethod
	var keyErr error
	var staticPasswordUsed atomic.Bool
	for _, method := range order {
		switch method {
		case "agent":
			if agentClient != nil {
				methods = append(methods, ssh.PublicKeysCallback(agentClient.Signers))
			}
		case "password":
			if cfg.Password != "" {
				methods = append(methods, ssh.Password(cfg.Password))
			} else if handshakePrompt != nil {
				methods = append(methods, ssh.PasswordCallback(func() (string, error) {
					if cancelled.Load() {
						return "", errAuthCancelled
					}
					answers, accepted, err := handshakePrompt(ctx, model.AuthPromptChallenge{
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
						cancelled.Store(true)
						return "", errAuthCancelled
					}
					if len(answers) == 0 {
						return "", nil
					}
					return answers[0], nil
				}))
			}
		case "keyboard-interactive":
			if cfg.Password != "" || handshakePrompt != nil {
				methods = append(methods, ssh.KeyboardInteractive(func(_, instruction string, questions []string, echo []bool) ([]string, error) {
					if len(questions) == 0 {
						return []string{}, nil
					}
					if cancelled.Load() {
						return nil, errAuthCancelled
					}
					// Use stored password silently only when a single non-OTP password prompt is presented once.
					if cfg.Password != "" && !staticPasswordUsed.Load() {
						nonEchoIdx := -1
						canReuseStatic := true
						for i := range questions {
							if i < len(echo) && echo[i] {
								continue
							}
							if nonEchoIdx >= 0 {
								canReuseStatic = false
								break
							}
							if !isStaticPasswordPrompt(questions[i]) {
								canReuseStatic = false
								break
							}
							nonEchoIdx = i
						}
						if canReuseStatic && nonEchoIdx >= 0 {
							staticPasswordUsed.Store(true)
							answers := make([]string, len(questions))
							for i := range questions {
								if i < len(echo) && echo[i] {
									answers[i] = cfg.Username
								} else {
									answers[i] = cfg.Password
								}
							}
							return answers, nil
						}
					}
					if handshakePrompt == nil {
						return nil, errors.New("keyboard-interactive prompt needs an additional credential")
					}
					qs := make([]model.AuthPromptQuestion, len(questions))
					for i, q := range questions {
						isEcho := i < len(echo) && echo[i]
						qs[i] = model.AuthPromptQuestion{Prompt: q, Echo: isEcho}
					}
					answers, accepted, err := handshakePrompt(ctx, model.AuthPromptChallenge{
						ChallengeID: uuid.NewString(),
						Host:        h.Host,
						Port:        h.Port,
						Username:    cfg.Username,
						Title:       "keyboard-interactive",
						Instruction: instruction,
						Questions:   qs,
					})
					if err != nil {
						return nil, err
					}
					if !accepted {
						cancelled.Store(true)
						return nil, errAuthCancelled
					}
					result := make([]string, len(questions))
					copy(result, answers)
					return result, nil
				}))
			}
		case "key":
			if cfg.PrivateKeyPem == "" && cfg.PrivateKeyPath == "" {
				continue
			}
			signer, err := keySigner(ctx, h, prePrompt, cancelled)
			if err != nil {
				if cancelled.Load() || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
					return nil, err
				}
				keyErr = fmt.Errorf("load SSH private key: %w", err)
				continue
			}
			methods = append(methods, ssh.PublicKeys(signer))
		}
	}
	return methods, keyErr
}

func keySigner(ctx context.Context, h model.HostConfig, prompt AuthPromptFunc, cancelled *atomic.Bool) (ssh.Signer, error) {
	cfg := h.Auth
	pem := []byte(cfg.PrivateKeyPem)
	if cfg.PrivateKeyPem == "" {
		var err error
		pem, err = os.ReadFile(cfg.PrivateKeyPath)
		if err != nil {
			return nil, err
		}
	}
	defer clear(pem)
	if cfg.Passphrase != "" {
		passphrase := []byte(cfg.Passphrase)
		defer clear(passphrase)
		return ssh.ParsePrivateKeyWithPassphrase(pem, passphrase)
	}
	signer, err := ssh.ParsePrivateKey(pem)
	if err == nil {
		return signer, nil
	}
	var missing *ssh.PassphraseMissingError
	if !errors.As(err, &missing) || prompt == nil {
		return nil, err
	}
	answers, accepted, promptErr := prompt(ctx, model.AuthPromptChallenge{
		ChallengeID: uuid.NewString(),
		Host:        h.Host,
		Port:        h.Port,
		Username:    cfg.Username,
		Title:       "passphrase",
		Questions: []model.AuthPromptQuestion{
			{Prompt: "私钥口令", Echo: false},
		},
	})
	if promptErr != nil {
		return nil, promptErr
	}
	if !accepted {
		cancelled.Store(true)
		return nil, errAuthCancelled
	}
	if len(answers) == 0 {
		return nil, errors.New("SSH private key passphrase is required")
	}
	passphrase := []byte(answers[0])
	defer clear(passphrase)
	return ssh.ParsePrivateKeyWithPassphrase(pem, passphrase)
}

type contextDial func(context.Context, string, string) (net.Conn, error)

func (d contextDial) Dial(network, address string) (net.Conn, error) {
	return d(context.Background(), network, address)
}

func (d contextDial) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return d(ctx, network, address)
}

type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(data []byte) (int, error) { return c.reader.Read(data) }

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
		req, err := http.NewRequestWithContext(ctx, http.MethodConnect, "http://"+target, nil)
		if err == nil {
			if p.Username != "" || p.Password != "" {
				req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(p.Username+":"+p.Password)))
			}
			err = req.Write(raw)
		}
		reader := bufio.NewReader(raw)
		if err == nil {
			var response *http.Response
			response, err = http.ReadResponse(reader, req)
			if err == nil && response.StatusCode != http.StatusOK {
				err = fmt.Errorf("HTTP proxy CONNECT returned %d", response.StatusCode)
			}
		}
		if !stop() && err == nil {
			err = ctx.Err()
		}
		if err != nil {
			raw.Close()
			return nil, err
		}
		return &bufferedConn{Conn: raw, reader: reader}, nil
	default:
		return nil, fmt.Errorf("unsupported proxy type %q", p.Type)
	}
}
