package sshclient

import (
	"arcssh/internal/keyidentity"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
)

const fileDialTimeout = 10 * time.Second

// ErrHostKeyChanged indicates a host key mismatch against the primary connection.
var ErrHostKeyChanged = errors.New("SSH host key changed")

// fileSocket wraps the auxiliary net.Conn so close/errors mark it dead
// synchronously and incoming data resets the auxiliary keepalive timer.
type fileSocket struct {
	net.Conn
	received chan struct{}
	dead     atomic.Bool
}

func newFileSocket(raw net.Conn) *fileSocket {
	return &fileSocket{
		Conn:     raw,
		received: make(chan struct{}, 1),
	}
}

func (s *fileSocket) Read(p []byte) (int, error) {
	n, err := s.Conn.Read(p)
	if n > 0 {
		select {
		case s.received <- struct{}{}:
		default:
		}
	}
	if err != nil {
		s.dead.Store(true)
	}
	return n, err
}

func (s *fileSocket) Write(p []byte) (int, error) {
	n, err := s.Conn.Write(p)
	if err != nil {
		s.dead.Store(true)
	}
	return n, err
}

func (s *fileSocket) Close() error {
	s.dead.Store(true)
	return s.Conn.Close()
}

type fileTransport struct {
	client *ssh.Client
	socket *fileSocket
	dead   atomic.Bool
	done   chan struct{}
}

func (t *fileTransport) alive() bool {
	if t == nil {
		return false
	}
	return !t.dead.Load() && !t.socket.dead.Load()
}

func (t *fileTransport) close() {
	if t == nil {
		return
	}
	t.dead.Store(true)
	_ = t.client.Close()
}

// fileAuthSnapshot holds the verified host key and reusable non-interactive
// credentials captured during the target primary handshake.
type fileAuthSnapshot struct {
	method         string
	hostKey        []byte
	hostKeyType    string
	signedSigner   ssh.Signer
	signedIsSK     bool
	password       string
	hasPassword    bool
	kbdQuestion    string
	kbdAnswer      string
	hasKbdAnswer   bool
	partialSuccess bool
}

type fileAuthCapture struct {
	mu       sync.Mutex
	snapshot fileAuthSnapshot
}

func (c *fileAuthCapture) finish(method string) fileAuthSnapshot {
	if c == nil {
		return fileAuthSnapshot{}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	snap := c.snapshot
	if method != "" {
		snap.method = method
	}
	snap.hostKey = append([]byte(nil), snap.hostKey...)
	return snap
}

func (c *fileAuthCapture) recordHostKey(key ssh.PublicKey) {
	if c == nil || key == nil {
		return
	}
	c.mu.Lock()
	c.snapshot.hostKey = append([]byte(nil), key.Marshal()...)
	c.snapshot.hostKeyType = key.Type()
	c.mu.Unlock()
}

func isSecurityKeySigner(signer ssh.Signer) bool {
	if signer == nil {
		return false
	}
	if _, isPendingSK := signer.(*pendingSecurityKeySigner); isPendingSK {
		return true
	}
	return keyidentity.IsSecurityKey(signer.PublicKey())
}

func (c *fileAuthCapture) recordSignedSigner(signer ssh.Signer) {
	if c == nil || signer == nil {
		return
	}
	c.mu.Lock()
	c.snapshot.method = "publickey"
	c.snapshot.signedSigner = signer
	c.snapshot.signedIsSK = isSecurityKeySigner(signer)
	c.mu.Unlock()
}

func (c *fileAuthCapture) recordPassword(password string, reusable bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	if reusable {
		c.snapshot.method = "password"
		c.snapshot.password = password
		c.snapshot.hasPassword = true
	} else {
		c.snapshot.password = ""
		c.snapshot.hasPassword = false
	}
	c.mu.Unlock()
}

func (c *fileAuthCapture) recordInteractive(round int, questions []string, echo []bool, answers []string, reusable bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	if round > 1 || c.snapshot.kbdQuestion != "" && !reusable {
		// Multi-round or non-reusable challenges denote MFA/OTP or interactive secrets.
		c.snapshot.kbdQuestion = ""
		c.snapshot.kbdAnswer = ""
		c.snapshot.hasKbdAnswer = false
		c.snapshot.partialSuccess = true
	} else if reusable && round == 1 && len(questions) == 1 && len(echo) == 1 && len(answers) == 1 && !echo[0] {
		c.snapshot.method = "keyboard-interactive"
		c.snapshot.kbdQuestion = questions[0]
		c.snapshot.kbdAnswer = answers[0]
		c.snapshot.hasKbdAnswer = true
	} else {
		c.snapshot.kbdQuestion = ""
		c.snapshot.kbdAnswer = ""
		c.snapshot.hasKbdAnswer = false
	}
	c.mu.Unlock()
}

func (c *fileAuthCapture) markInteractiveChallenge() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.snapshot.partialSuccess = true
	c.mu.Unlock()
}

// wrapTrackedSigners wraps candidate signers so only the signer that succeeds
// in signing is captured for optional FileClient reuse.
func wrapTrackedSigners(signers []ssh.Signer, capture *fileAuthCapture) []ssh.Signer {
	if capture == nil || len(signers) == 0 {
		return signers
	}
	wrapped := make([]ssh.Signer, 0, len(signers))
	for _, s := range signers {
		if s == nil {
			continue
		}
		switch typed := s.(type) {
		case ssh.MultiAlgorithmSigner:
			wrapped = append(wrapped, &trackedMultiAlgorithmSigner{MultiAlgorithmSigner: typed, capture: capture})
		case ssh.AlgorithmSigner:
			wrapped = append(wrapped, &trackedAlgorithmSigner{AlgorithmSigner: typed, capture: capture})
		default:
			wrapped = append(wrapped, &trackedSigner{Signer: s, capture: capture})
		}
	}
	return wrapped
}

type trackedSigner struct {
	ssh.Signer
	capture *fileAuthCapture
}

func (s *trackedSigner) Sign(rand io.Reader, data []byte) (*ssh.Signature, error) {
	sig, err := s.Signer.Sign(rand, data)
	if err == nil {
		s.capture.recordSignedSigner(s.Signer)
	}
	return sig, err
}

type trackedAlgorithmSigner struct {
	ssh.AlgorithmSigner
	capture *fileAuthCapture
}

func (s *trackedAlgorithmSigner) Sign(rand io.Reader, data []byte) (*ssh.Signature, error) {
	sig, err := s.AlgorithmSigner.Sign(rand, data)
	if err == nil {
		s.capture.recordSignedSigner(s.AlgorithmSigner)
	}
	return sig, err
}

func (s *trackedAlgorithmSigner) SignWithAlgorithm(rand io.Reader, data []byte, algorithm string) (*ssh.Signature, error) {
	sig, err := s.AlgorithmSigner.SignWithAlgorithm(rand, data, algorithm)
	if err == nil {
		s.capture.recordSignedSigner(s.AlgorithmSigner)
	}
	return sig, err
}

type trackedMultiAlgorithmSigner struct {
	ssh.MultiAlgorithmSigner
	capture *fileAuthCapture
}

func (s *trackedMultiAlgorithmSigner) Sign(rand io.Reader, data []byte) (*ssh.Signature, error) {
	sig, err := s.MultiAlgorithmSigner.Sign(rand, data)
	if err == nil {
		s.capture.recordSignedSigner(s.MultiAlgorithmSigner)
	}
	return sig, err
}

func (s *trackedMultiAlgorithmSigner) SignWithAlgorithm(rand io.Reader, data []byte, algorithm string) (*ssh.Signature, error) {
	sig, err := s.MultiAlgorithmSigner.SignWithAlgorithm(rand, data, algorithm)
	if err == nil {
		s.capture.recordSignedSigner(s.MultiAlgorithmSigner)
	}
	return sig, err
}

func (a fileAuthSnapshot) canReplay() bool {
	if len(a.hostKey) == 0 || a.partialSuccess {
		return false
	}
	switch a.method {
	case "publickey":
		return a.signedSigner != nil && !a.signedIsSK
	case "password":
		return a.hasPassword
	case "keyboard-interactive":
		return a.hasKbdAnswer
	default:
		return false
	}
}

func (a fileAuthSnapshot) authMethods() []ssh.AuthMethod {
	switch a.method {
	case "publickey":
		if a.signedSigner != nil && !a.signedIsSK {
			return []ssh.AuthMethod{ssh.PublicKeys(a.signedSigner)}
		}
	case "keyboard-interactive":
		if a.hasKbdAnswer {
			wantQuestion := a.kbdQuestion
			answer := a.kbdAnswer
			var rounds int
			var answered bool
			return []ssh.AuthMethod{ssh.KeyboardInteractive(func(_, _ string, questions []string, echo []bool) ([]string, error) {
				rounds++
				if rounds > maxInteractiveRounds {
					return nil, errors.New("sshclient: file transport exceeded interactive rounds")
				}
				if len(questions) == 0 {
					return nil, nil
				}
				if !answered && len(questions) == 1 && len(echo) == 1 && !echo[0] && questions[0] == wantQuestion {
					answered = true
					return []string{answer}, nil
				}
				return nil, errors.New("sshclient: file transport requires interactive authentication")
			})}
		}
	case "password":
		if a.hasPassword {
			return []ssh.AuthMethod{ssh.Password(a.password)}
		}
	}
	return nil
}

// FileClient returns an SSH client for file transfers. When SeparateFileConn is
// enabled on a direct connection carrying an interactive shell with reusable
// non-SK credentials and no bastion/MFA restrictions, it lazily establishes an
// auxiliary transport pinned to the primary connection's verified host key. On
// any error or unmet precondition, it falls back cleanly to the primary client.
func (c *Connection) FileClient(ctx context.Context) (*ssh.Client, error) {
	if c == nil || c.Client == nil {
		return nil, errors.New("not connected")
	}
	if !c.wantsDedicatedFileClient() {
		return c.Client, nil
	}
	c.fileMu.Lock()
	defer c.fileMu.Unlock()
	if c.fileClosed || (c.ctx != nil && c.ctx.Err() != nil) {
		return nil, context.Canceled
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if c.fileEntry != nil {
		if c.fileEntry.alive() {
			return c.fileEntry.client, nil
		}
		stale := c.fileEntry
		c.fileEntry = nil
		stale.close()
	}
	if c.fileFallback {
		return c.Client, nil
	}
	entry, dialErr := c.dialFileClient(ctx)
	if dialErr != nil {
		if c.fileClosed || (c.ctx != nil && c.ctx.Err() != nil) {
			return nil, context.Canceled
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		c.fileFallback = true
		return c.Client, nil
	}
	c.fileEntry = entry
	go func() {
		_ = entry.client.Wait()
		entry.dead.Store(true)
		close(entry.done)
		c.fileMu.Lock()
		if c.fileEntry == entry {
			c.fileEntry = nil
		}
		c.fileMu.Unlock()
	}()
	return entry.client, nil
}

// FileClientAlive reports whether client is currently an active transport owned
// by this connection.
func (c *Connection) FileClientAlive(client *ssh.Client) bool {
	if c == nil || client == nil {
		return false
	}
	if c.Client == client {
		return c.ctx == nil || c.ctx.Err() == nil
	}
	c.fileMu.Lock()
	entry := c.fileEntry
	c.fileMu.Unlock()
	return entry != nil && entry.client == client && entry.alive()
}

// InvalidateFileClient drops stale if it is the cached auxiliary file client,
// closes only that auxiliary client synchronously, and latches fallback so
// subsequent file operations reuse the primary connection without touching the
// interactive shell.
func (c *Connection) InvalidateFileClient(stale *ssh.Client) bool {
	if c == nil || stale == nil || stale == c.Client {
		return false
	}
	c.fileMu.Lock()
	matched := c.fileEntry != nil && c.fileEntry.client == stale
	var entry *fileTransport
	if matched {
		entry = c.fileEntry
		c.fileEntry = nil
		c.fileFallback = true
	}
	c.fileMu.Unlock()
	if matched {
		entry.close()
	}
	return matched
}

func (c *Connection) wantsDedicatedFileClient() bool {
	if c == nil || !c.hostCfg.SeparateFileConn {
		return false
	}
	if !c.hasShell.Load() {
		return false
	}
	if c.InteractiveOnlySession() {
		return false
	}
	if len(c.jumps) > 0 || c.hostCfg.Jump.Enabled {
		return false
	}
	if strings.TrimSpace(c.hostCfg.ProxyCommand) != "" || c.hostCfg.Proxy.Type == "command" {
		return false
	}
	if GatewayBanner(c.serverVersion) {
		return false
	}
	c.fileAuthMu.Lock()
	auth := c.fileAuth
	c.fileAuthMu.Unlock()
	return auth.canReplay()
}

func (c *Connection) dialFileClient(ctx context.Context) (*fileTransport, error) {
	c.fileAuthMu.Lock()
	auth := c.fileAuth
	c.fileAuthMu.Unlock()
	if !auth.canReplay() {
		return nil, errors.New("sshclient: no replayable credentials for file transport")
	}

	timeout := fileDialTimeout
	if hostTimeout := time.Duration(c.hostCfg.Prefs.TimeoutMs) * time.Millisecond; hostTimeout > 0 && hostTimeout < timeout {
		timeout = hostTimeout
	}
	dialCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	done := make(chan struct{})
	defer close(done)
	var parentDone <-chan struct{}
	if c.ctx != nil {
		parentDone = c.ctx.Done()
	}
	go func() {
		select {
		case <-done:
		case <-parentDone:
			cancel()
		case <-c.fileStop:
			cancel()
		}
	}()

	address := Address(c.hostCfg)
	directDial := contextDial(func(ctx context.Context, network, addr string) (net.Conn, error) {
		if c.targetDial != nil {
			return c.targetDial(ctx, network, addr)
		}
		const tcpSocketBufferBytes = 256 * 1024
		nd := &net.Dialer{
			Timeout: timeout,
			KeepAliveConfig: net.KeepAliveConfig{
				Enable:   true,
				Idle:     30 * time.Second,
				Interval: 10 * time.Second,
				Count:    6,
			},
		}
		conn, err := nd.DialContext(ctx, network, addr)
		if err == nil {
			if tcp, ok := conn.(*net.TCPConn); ok {
				if err := tcp.SetNoDelay(true); err != nil {
					conn.Close()
					return nil, err
				}
				_ = tcp.SetReadBuffer(tcpSocketBufferBytes)
				_ = tcp.SetWriteBuffer(tcpSocketBufferBytes)
			}
		}
		return conn, err
	})

	rawSocket, err := dialThrough(dialCtx, directDial, address, c.resolvedProxy, nil)
	if err != nil {
		return nil, err
	}
	socket := newFileSocket(rawSocket)

	wanted, err := AlgorithmsForHost(c.hostCfg)
	if err != nil {
		wanted = DefaultAlgorithms()
	}
	keyExchanges := wanted.KeyExchanges
	if len(keyExchanges) == 0 {
		keyExchanges = defaultKeyExchanges()
	}
	pinnedKey := auth.hostKey
	preferredHostKeys := algorithmsForHostKeyType(auth.hostKeyType)

	clientConfig := &ssh.ClientConfig{
		Config: ssh.Config{
			KeyExchanges: keyExchanges,
			Ciphers:      wanted.Ciphers,
			MACs:         wanted.MACs,
		},
		User: c.hostCfg.Auth.Username,
		Auth: auth.authMethods(),
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			if !bytes.Equal(key.Marshal(), pinnedKey) {
				return fmt.Errorf("%w: file transport host key mismatch", ErrHostKeyChanged)
			}
			return nil
		},
		HostKeyAlgorithms: hostKeyAlgorithms(preferredHostKeys, wanted.HostKeys),
	}

	stop := context.AfterFunc(dialCtx, func() { _ = socket.Close() })
	defer stop()

	sshConn, channels, requests, err := ssh.NewClientConn(socket, address, clientConfig)
	if err != nil {
		_ = socket.Close()
		return nil, err
	}
	entry := &fileTransport{
		client: ssh.NewClient(sshConn, channels, requests),
		socket: socket,
		done:   make(chan struct{}),
	}
	c.startFileKeepAlive(entry)
	return entry, nil
}

func (c *Connection) startFileKeepAlive(entry *fileTransport) {
	interval := time.Duration(c.hostCfg.Prefs.KeepaliveMs) * time.Millisecond
	if interval <= 0 {
		return
	}
	maxCount := c.hostCfg.Prefs.KeepaliveMaxCount
	if maxCount <= 0 {
		maxCount = 5
	}
	graceTicks := keepaliveGraceTicks(interval)
	go func() {
		timer := time.NewTimer(interval)
		defer timer.Stop()
		replies := make(chan error, 1)
		pending := false
		inFlightTicks := 0
		failures := 0
		var parentDone <-chan struct{}
		if c.ctx != nil {
			parentDone = c.ctx.Done()
		}
		for {
			select {
			case <-parentDone:
				return
			case <-c.fileStop:
				return
			case <-entry.done:
				return
			case <-entry.socket.received:
				timer.Reset(interval)
			case err := <-replies:
				pending = false
				if err != nil {
					if inFlightTicks < graceTicks {
						failures++
					}
				} else {
					failures = 0
				}
				inFlightTicks = 0
				if failures >= maxCount {
					entry.close()
					return
				}
				timer.Reset(interval)
			case <-timer.C:
				if pending {
					inFlightTicks++
					if inFlightTicks >= graceTicks {
						failures++
					}
					if failures >= maxCount {
						entry.close()
						return
					}
					timer.Reset(interval)
					continue
				}
				pending = true
				inFlightTicks = 0
				go func() {
					_, _, err := entry.client.SendRequest("keepalive@openssh.com", true, nil)
					replies <- err
				}()
				timer.Reset(interval)
			}
		}
	}()
}

func (c *Connection) closeFileClient() {
	if c == nil {
		return
	}
	c.fileStopOnce.Do(func() {
		if c.fileStop != nil {
			close(c.fileStop)
		}
	})
	c.fileMu.Lock()
	c.fileClosed = true
	entry := c.fileEntry
	c.fileEntry = nil
	c.fileMu.Unlock()
	if entry != nil {
		entry.close()
	}
}
