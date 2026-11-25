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
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/net/proxy"
)

type Dialer struct {
	Store *store.Store
	Keys  *KnownHosts
}

type Connection struct {
	binding  string
	Client   *ssh.Client
	jumps    []*ssh.Client
	rootConn net.Conn
	Latency  time.Duration
}

func (c *Connection) Close() {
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
	result := &Connection{binding: binding}
	for i := len(chain) - 1; i >= 0; i-- {
		cfg := chain[i]
		var hop *ssh.Client
		if len(result.jumps) > 0 {
			hop = result.jumps[len(result.jumps)-1]
		}
		client, latency, err := d.dial(ctx, cfg, hop, mode, result)
		if err != nil {
			result.Close()
			return nil, fmt.Errorf("connect %s: %w", Address(cfg), err)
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

func (d *Dialer) dial(ctx context.Context, h model.HostConfig, hop *ssh.Client, mode trustMode, result *Connection) (*ssh.Client, time.Duration, error) {
	methods, keyErr := authMethods(h.Auth)
	if len(methods) == 0 && keyErr != nil {
		return nil, 0, keyErr
	}
	addr := Address(h)
	start := time.Now()
	timeout := time.Duration(h.Prefs.TimeoutMs) * time.Millisecond
	netCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	root := result.rootConn
	dial := contextDial(func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := (&net.Dialer{KeepAlive: 15 * time.Second}).DialContext(ctx, network, address)
		if err == nil {
			if tcp, ok := conn.(*net.TCPConn); ok {
				if err := tcp.SetNoDelay(true); err != nil {
					conn.Close()
					return nil, err
				}
			}
			result.rootConn = conn
		}
		return conn, err
	})
	if hop != nil {
		dial = hop.DialContext
	}
	raw, err := dialThrough(netCtx, dial, addr, h.Proxy, root)
	if err != nil {
		return nil, 0, err
	}
	latency := time.Since(start)
	closeOnTimeout := rawClose(root, raw)
	stop := context.AfterFunc(netCtx, closeOnTimeout)
	// User approval has its own deadline. The transport deadline is paused during approval.
	pin := &handshakeHostKey{verify: d.Keys.callback(netCtx, h, mode)}
	var approvalCancel context.CancelFunc
	if mode == trustWait {
		pin.verify = func(host string, remote net.Addr, key ssh.PublicKey) error {
			if !stop() {
				return netCtx.Err()
			}
			approvalCtx, cancelApproval := context.WithTimeout(ctx, 2*time.Minute)
			approvalCancel = cancelApproval
			stop = context.AfterFunc(approvalCtx, closeOnTimeout)
			if err := d.Keys.callback(approvalCtx, h, mode)(host, remote, key); err != nil {
				return err
			}
			if !stop() {
				return approvalCtx.Err()
			}
			authCtx, cancelAuth := context.WithTimeout(ctx, timeout)
			approvalCancel = func() { cancelAuth(); cancelApproval() }
			stop = context.AfterFunc(authCtx, closeOnTimeout)
			return nil
		}
	}
	conn, chans, reqs, err := ssh.NewClientConn(raw, addr, &ssh.ClientConfig{
		Config: ssh.Config{Ciphers: []string{"aes128-gcm@openssh.com", "chacha20-poly1305@openssh.com", "aes256-gcm@openssh.com", "aes128-ctr", "aes192-ctr", "aes256-ctr"}},
		User:   h.Auth.Username, Auth: methods, HostKeyCallback: pin.callback,
	})
	pin.mu.Lock()
	stopped := stop()
	pin.handshakeDone = err == nil
	pin.verify = nil
	pin.mu.Unlock()
	if approvalCancel != nil {
		approvalCancel()
	}
	if err != nil {
		closeOnTimeout()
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

func authMethods(cfg model.AuthConfig) ([]ssh.AuthMethod, error) {
	order := cfg.AuthOrder
	if len(order) == 0 {
		order = []string{cfg.Method}
	}
	var methods []ssh.AuthMethod
	var keyErr error
	for _, method := range order {
		switch method {
		case "password":
			if cfg.Password != "" {
				methods = append(methods, ssh.Password(cfg.Password))
			}
		case "keyboard-interactive":
			if cfg.Password != "" {
				methods = append(methods, ssh.KeyboardInteractive(func(_, _ string, questions []string, echo []bool) ([]string, error) {
					answers := make([]string, len(questions))
					for i := range questions {
						if echo[i] {
							answers[i] = cfg.Username
							continue
						}
						if len(questions) != 1 && !strings.Contains(strings.ToLower(questions[i]), "password") {
							return nil, errors.New("keyboard-interactive prompt needs an additional credential")
						}
						answers[i] = cfg.Password
					}
					return answers, nil
				}))
			}
		case "key":
			if cfg.PrivateKeyPem == "" && cfg.PrivateKeyPath == "" {
				continue
			}
			signer, err := keySigner(cfg)
			if err != nil {
				keyErr = fmt.Errorf("load SSH private key: %w", err)
				continue
			}
			methods = append(methods, ssh.PublicKeys(signer))
		}
	}
	return methods, keyErr
}

func keySigner(cfg model.AuthConfig) (ssh.Signer, error) {
	pem := []byte(cfg.PrivateKeyPem)
	if cfg.PrivateKeyPem == "" {
		var err error
		pem, err = os.ReadFile(cfg.PrivateKeyPath)
		if err != nil {
			return nil, err
		}
	}
	defer clear(pem)
	if cfg.Passphrase == "" {
		return ssh.ParsePrivateKey(pem)
	}
	passphrase := []byte(cfg.Passphrase)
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
