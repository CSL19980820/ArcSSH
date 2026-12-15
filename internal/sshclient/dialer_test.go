package sshclient

import (
	"arcssh/internal/model"
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"
)

func TestHTTPConnectPreservesBufferedSSHBytes(t *testing.T) {
	client, server := net.Pipe()
	defer server.Close()
	requestErr := make(chan error, 1)
	go func() {
		reader := bufio.NewReader(server)
		req, err := http.ReadRequest(reader)
		if err != nil {
			requestErr <- err
			return
		}
		if req.Method != "CONNECT" || req.Host != "ssh.example:2222" || req.Header.Get("Proxy-Authorization") != "Basic dXNlcjpwYXNz" {
			requestErr <- fmt.Errorf("unexpected HTTP CONNECT request")
			return
		}
		_, err = io.WriteString(server, "HTTP/1.1 200 Connection Established\r\n\r\nSSH-2.0-test\r\n")
		requestErr <- err
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	got, err := dialThrough(ctx, func(_ context.Context, _, address string) (net.Conn, error) {
		if address != "proxy.example:8080" {
			return nil, errors.New("wrong proxy endpoint")
		}
		return client, nil
	}, "ssh.example:2222", model.ProxyConfig{Type: "http", Host: "proxy.example", Port: 8080, Username: "user", Password: "pass"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer got.Close()
	line := make([]byte, len("SSH-2.0-test\r\n"))
	if _, err := io.ReadFull(got, line); err != nil || string(line) != "SSH-2.0-test\r\n" {
		t.Fatalf("buffered SSH banner not preserved: %q %v", line, err)
	}
	if err := <-requestErr; err != nil {
		t.Fatal(err)
	}
}

type noDeadlineConn struct{ net.Conn }

func (noDeadlineConn) SetDeadline(time.Time) error { return os.ErrNoDeadline }

func TestSOCKSCancellationWithoutNetworkDeadlines(t *testing.T) {
	client, server := net.Pipe()
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	read := make(chan error, 1)
	go func() {
		var greeting [3]byte
		_, err := io.ReadFull(server, greeting[:])
		cancel()
		read <- err
	}()
	done := make(chan error, 1)
	go func() {
		conn, err := dialThrough(ctx, func(context.Context, string, string) (net.Conn, error) { return noDeadlineConn{client}, nil },
			"ssh.example:22", model.ProxyConfig{Type: "socks5", Host: "proxy.example", Port: 1080}, nil)
		if conn != nil {
			conn.Close()
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil || !errors.Is(ctx.Err(), context.Canceled) {
			t.Fatal("cancelled SOCKS handshake succeeded", err)
		}
	case <-time.After(time.Second):
		t.Fatal("SOCKS did not cancel when transport deadlines were unavailable")
	}
	if err := <-read; err != nil {
		t.Fatal(err)
	}
}

type countingSigner struct {
	ssh.Signer
	count atomic.Int32
}

func (s *countingSigner) Sign(r io.Reader, data []byte) (*ssh.Signature, error) {
	s.count.Add(1)
	return s.Signer.Sign(r, data)
}

func testSigner(t *testing.T) ssh.Signer {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return signer
}

func TestSSHSessionSurvivesRekey(t *testing.T) {
	signer := &countingSigner{Signer: testSigner(t)}
	config := &ssh.ServerConfig{Config: ssh.Config{RekeyThreshold: 256}, NoClientAuth: true}
	config.AddHostKey(signer)
	listen, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listen.Close()
	srvDone := make(chan error, 1)
	go func() {
		raw, err := listen.Accept()
		if err != nil {
			srvDone <- err
			return
		}
		defer raw.Close()
		conn, _, reqs, err := ssh.NewServerConn(raw, config)
		if err != nil {
			srvDone <- err
			return
		}
		defer conn.Close()
		for req := range reqs {
			if err := req.Reply(true, req.Payload); err != nil {
				srvDone <- err
				return
			}
		}
		srvDone <- nil
	}()
	dir := t.TempDir()
	line := knownhosts.Line([]string{listen.Addr().String()}, signer.PublicKey())
	if err := os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(line+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	d := Dialer{Keys: NewKnownHosts(dir, func(string, any) {})}
	cfg := model.HostConfig{Host: "127.0.0.1", Port: listen.Addr().(*net.TCPAddr).Port, Auth: model.AuthConfig{Username: "test"}, Prefs: model.HostPrefs{TimeoutMs: 5000}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := d.Connect(ctx, cfg, true, true)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	cancel()
	sent := make([]byte, 2048)
	for range 4 {
		ok, data, err := conn.Client.SendRequest("rekey-test", true, sent)
		if err != nil || !ok || len(data) != len(sent) {
			t.Fatalf("SSH request through rekey: %t %d %v", ok, len(data), err)
		}
	}
	if signer.count.Load() < 2 {
		t.Fatal("SSH server did not rekey")
	}
	conn.Close()
	if err := <-srvDone; err != nil {
		t.Fatal(err)
	}
}

func TestRekeyRejectsChangedHostKey(t *testing.T) {
	approved, changed := testSigner(t).PublicKey(), testSigner(t).PublicKey()
	pin := handshakeHostKey{verify: func(string, net.Addr, ssh.PublicKey) error { return nil }}
	if err := pin.callback("host", nil, approved); err != nil {
		t.Fatal(err)
	}
	pin.handshakeDone, pin.verify = true, nil
	if err := pin.callback("host", nil, approved); err != nil {
		t.Fatal(err)
	}
	if err := pin.callback("host", nil, changed); err == nil {
		t.Fatal("changed key during rekey accepted")
	}
}

func startAuthTestSSHServer(t *testing.T, serverCfg *ssh.ServerConfig) (net.Listener, ssh.Signer) {
	t.Helper()
	signer := testSigner(t)
	serverCfg.AddHostKey(signer)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	var conns []net.Conn
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			raw, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, raw)
			mu.Unlock()
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				defer c.Close()
				sc, chans, reqs, err := ssh.NewServerConn(c, serverCfg)
				if err != nil {
					return
				}
				defer sc.Close()
				go ssh.DiscardRequests(reqs)
				for newCh := range chans {
					if newCh.ChannelType() != "session" {
						_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					ch, reqCh, err := newCh.Accept()
					if err != nil {
						continue
					}
					wg.Add(1)
					go func(ch ssh.Channel, reqCh <-chan *ssh.Request) {
						defer wg.Done()
						defer ch.Close()
						for req := range reqCh {
							switch req.Type {
							case "pty-req", "env", "window-change", "shell":
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
							case "exec":
								_ = req.Reply(true, nil)
								_, _ = io.WriteString(ch, "@@os\nNAME=\"AuthLinux\"\n@@uname\nLinux x86_64\n@@cwd\n/root\n")
								_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
								_ = ch.Close()
								return
							default:
								if req.WantReply {
									_ = req.Reply(false, nil)
								}
							}
						}
					}(ch, reqCh)
				}
			}(raw)
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		mu.Lock()
		for _, c := range conns {
			_ = c.Close()
		}
		mu.Unlock()
		wg.Wait()
	})
	return ln, signer
}

func setupKnownHostsForTest(t *testing.T, addr string, pub ssh.PublicKey) string {
	t.Helper()
	dir := t.TempDir()
	line := knownhosts.Line([]string{addr}, pub)
	if err := os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(line+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestInteractiveAuthKeyboardInteractiveOTP(t *testing.T) {
	serverCfg := &ssh.ServerConfig{
		KeyboardInteractiveCallback: func(conn ssh.ConnMetadata, client ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
			// Round 1: standard password prompt (satisfied silently by stored password).
			ans1, err := client(conn.User(), "Primary login", []string{"Password: "}, []bool{false})
			if err != nil {
				return nil, err
			}
			if len(ans1) != 1 || ans1[0] != "static-pass" {
				return nil, errors.New("bad password")
			}
			// Round 2: OTP 2FA challenge (must prompt interactively via auth:prompt).
			ans2, err := client(conn.User(), "Enter authenticator code", []string{"Verification code: "}, []bool{false})
			if err != nil {
				return nil, err
			}
			if len(ans2) != 1 || ans2[0] != "654321" {
				return nil, errors.New("bad otp")
			}
			return &ssh.Permissions{}, nil
		},
	}
	ln, signer := startAuthTestSSHServer(t, serverCfg)
	dir := setupKnownHostsForTest(t, ln.Addr().String(), signer.PublicKey())

	prompts := make(chan model.AuthPromptChallenge, 4)
	emit := func(name string, v any) {
		if name == "auth:prompt" {
			prompts <- v.(model.AuthPromptChallenge)
		}
	}
	mgr := NewManager(&Dialer{Keys: NewKnownHosts(dir, emit)}, emit, "ws://127.0.0.1:0", "tok", func(sid, shid string, ts int64) model.ShellInfo {
		return model.ShellInfo{SessionID: sid, ShellID: shid, CreatedAt: ts}
	})
	defer mgr.Shutdown()

	cfg := model.HostConfig{
		ID:   "otp-host",
		Name: "OTP",
		Host: "127.0.0.1",
		Port: ln.Addr().(*net.TCPAddr).Port,
		Auth: model.AuthConfig{
			Method:    "keyboard-interactive",
			Username:  "ops",
			Password:  "static-pass",
			AuthOrder: []string{"keyboard-interactive"},
		},
		Prefs: model.HostPrefs{TimeoutMs: 5000, TermType: "xterm-256color", Encoding: "utf-8"},
	}

	type connRes struct {
		info model.SessionInfo
		err  error
	}
	done := make(chan connRes, 1)
	go func() {
		info, err := mgr.Connect(cfg)
		done <- connRes{info, err}
	}()

	var ch model.AuthPromptChallenge
	select {
	case ch = <-prompts:
	case <-time.After(2 * time.Second):
		t.Fatal("expected auth:prompt for OTP verification code")
	}
	if ch.Title != "keyboard-interactive" || ch.Instruction != "Enter authenticator code" || len(ch.Questions) != 1 || ch.Questions[0].Echo {
		t.Fatalf("unexpected OTP challenge: %+v", ch)
	}
	if err := mgr.RespondAuthPrompt(ch.ChallengeID, []string{"654321"}, true); err != nil {
		t.Fatalf("RespondAuthPrompt failed: %v", err)
	}

	select {
	case res := <-done:
		if res.err != nil {
			t.Fatalf("OTP connect failed: %v", res.err)
		}
		if res.info.Status != "connected" {
			t.Fatalf("unexpected session status: %+v", res.info)
		}
		if err := mgr.CloseSession(res.info.SessionID); err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("OTP connect timed out")
	}
}

func TestInteractiveAuthEmptyPasswordAndEncryptedKey(t *testing.T) {
	t.Run("empty-password-ask-every-time", func(t *testing.T) {
		serverCfg := &ssh.ServerConfig{
			PasswordCallback: func(conn ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
				if conn.User() == "admin" && string(password) == "typed-secret" {
					return &ssh.Permissions{}, nil
				}
				return nil, errors.New("denied")
			},
		}
		ln, signer := startAuthTestSSHServer(t, serverCfg)
		dir := setupKnownHostsForTest(t, ln.Addr().String(), signer.PublicKey())

		prompts := make(chan model.AuthPromptChallenge, 4)
		emit := func(name string, v any) {
			if name == "auth:prompt" {
				prompts <- v.(model.AuthPromptChallenge)
			}
		}
		mgr := NewManager(&Dialer{Keys: NewKnownHosts(dir, emit)}, emit, "ws://127.0.0.1:0", "tok", func(sid, shid string, ts int64) model.ShellInfo {
			return model.ShellInfo{SessionID: sid, ShellID: shid, CreatedAt: ts}
		})
		defer mgr.Shutdown()

		cfg := model.HostConfig{
			ID:    "ask-pw",
			Name:  "AskPW",
			Host:  "127.0.0.1",
			Port:  ln.Addr().(*net.TCPAddr).Port,
			Auth:  model.AuthConfig{Method: "password", Username: "admin", Password: "", AuthOrder: []string{"password"}},
			Prefs: model.HostPrefs{TimeoutMs: 5000, TermType: "xterm-256color", Encoding: "utf-8"},
		}
		errCh := make(chan error, 1)
		go func() {
			info, err := mgr.Connect(cfg)
			if err == nil {
				_ = mgr.CloseSession(info.SessionID)
			}
			errCh <- err
		}()
		ch := <-prompts
		if ch.Title != "password" || len(ch.Questions) != 1 || ch.Questions[0].Echo {
			t.Fatalf("unexpected password challenge: %+v", ch)
		}
		if err := mgr.RespondAuthPrompt(ch.ChallengeID, []string{"typed-secret"}, true); err != nil {
			t.Fatal(err)
		}
		if err := <-errCh; err != nil {
			t.Fatalf("empty-password interactive connect failed: %v", err)
		}
		if cfg.Auth.Password != "" {
			t.Fatal("interactive password must not mutate host config")
		}
	})

	t.Run("encrypted-key-without-passphrase", func(t *testing.T) {
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		sshPub, err := ssh.NewPublicKey(pub)
		if err != nil {
			t.Fatal(err)
		}
		block, err := ssh.MarshalPrivateKeyWithPassphrase(priv, "", []byte("key-pass-99"))
		if err != nil {
			t.Fatal(err)
		}
		pemText := string(pem.EncodeToMemory(block))

		serverCfg := &ssh.ServerConfig{
			PublicKeyCallback: func(conn ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
				if string(key.Marshal()) == string(sshPub.Marshal()) {
					return &ssh.Permissions{}, nil
				}
				return nil, errors.New("unknown key")
			},
		}
		ln, signer := startAuthTestSSHServer(t, serverCfg)
		dir := setupKnownHostsForTest(t, ln.Addr().String(), signer.PublicKey())

		prompts := make(chan model.AuthPromptChallenge, 4)
		emit := func(name string, v any) {
			if name == "auth:prompt" {
				prompts <- v.(model.AuthPromptChallenge)
			}
		}
		mgr := NewManager(&Dialer{Keys: NewKnownHosts(dir, emit)}, emit, "ws://127.0.0.1:0", "tok", func(sid, shid string, ts int64) model.ShellInfo {
			return model.ShellInfo{SessionID: sid, ShellID: shid, CreatedAt: ts}
		})
		defer mgr.Shutdown()

		cfg := model.HostConfig{
			ID:    "enc-key",
			Name:  "EncKey",
			Host:  "127.0.0.1",
			Port:  ln.Addr().(*net.TCPAddr).Port,
			Auth:  model.AuthConfig{Method: "key", Username: "ops", PrivateKeyPem: pemText, Passphrase: "", AuthOrder: []string{"key"}},
			Prefs: model.HostPrefs{TimeoutMs: 5000, TermType: "xterm-256color", Encoding: "utf-8"},
		}
		errCh := make(chan error, 1)
		go func() {
			info, err := mgr.Connect(cfg)
			if err == nil {
				_ = mgr.CloseSession(info.SessionID)
			}
			errCh <- err
		}()
		ch := <-prompts
		if ch.Title != "passphrase" || len(ch.Questions) != 1 || ch.Questions[0].Echo {
			t.Fatalf("unexpected passphrase challenge: %+v", ch)
		}
		if err := mgr.RespondAuthPrompt(ch.ChallengeID, []string{"key-pass-99"}, true); err != nil {
			t.Fatal(err)
		}
		if err := <-errCh; err != nil {
			t.Fatalf("encrypted-key interactive connect failed: %v", err)
		}
		if cfg.Auth.Passphrase != "" {
			t.Fatal("interactive passphrase must not mutate host config")
		}
	})
}

func TestInteractiveAuthCancelTimeoutAndShutdownZeroLeak(t *testing.T) {
	baseline := runtime.NumGoroutine()
	t.Run("cancel-timeout-shutdown", func(t *testing.T) {
		serverCfg := &ssh.ServerConfig{
			PasswordCallback: func(conn ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
				return nil, errors.New("denied")
			},
			KeyboardInteractiveCallback: func(conn ssh.ConnMetadata, client ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
				_, err := client(conn.User(), "2FA", []string{"Verification code: "}, []bool{false})
				if err != nil {
					return nil, err
				}
				return nil, errors.New("denied")
			},
		}
		ln, signer := startAuthTestSSHServer(t, serverCfg)
		dir := setupKnownHostsForTest(t, ln.Addr().String(), signer.PublicKey())

		// 1. User cancels password prompt -> aborts immediately without opening a second keyboard-interactive prompt.
		var promptCount atomic.Int32
		prompts := make(chan model.AuthPromptChallenge, 8)
		emit := func(name string, v any) {
			if name == "auth:prompt" {
				promptCount.Add(1)
				prompts <- v.(model.AuthPromptChallenge)
			}
		}
		mgr := NewManager(&Dialer{Keys: NewKnownHosts(dir, emit)}, emit, "ws://127.0.0.1:0", "tok", func(sid, shid string, ts int64) model.ShellInfo {
			return model.ShellInfo{SessionID: sid, ShellID: shid, CreatedAt: ts}
		})

		cfg := model.HostConfig{
			ID:   "cancel-host",
			Name: "Cancel",
			Host: "127.0.0.1",
			Port: ln.Addr().(*net.TCPAddr).Port,
			Auth: model.AuthConfig{
				Method:    "password",
				Username:  "root",
				AuthOrder: []string{"password", "keyboard-interactive"},
			},
			Prefs: model.HostPrefs{TimeoutMs: 5000, TermType: "xterm-256color", Encoding: "utf-8"},
		}
		cancelDone := make(chan error, 1)
		go func() {
			_, err := mgr.Connect(cfg)
			cancelDone <- err
		}()
		ch := <-prompts
		if err := mgr.RespondAuthPrompt(ch.ChallengeID, nil, false); err != nil {
			t.Fatal(err)
		}
		err := <-cancelDone
		if err == nil || !strings.Contains(err.Error(), "cancelled") {
			t.Fatalf("expected cancellation error, got %v", err)
		}
		if got := promptCount.Load(); got != 1 {
			t.Fatalf("expected single prompt before abort, got %d", got)
		}

		// 2. Context timeout during PromptAuth aborts cleanly.
		dialerTimeout := &Dialer{
			Keys: NewKnownHosts(dir, func(string, any) {}),
			PromptAuth: func(ctx context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
				<-ctx.Done()
				return nil, false, ctx.Err()
			},
		}
		tctx, tcancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
		defer tcancel()
		if _, err := dialerTimeout.Connect(tctx, cfg, true, true); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected DeadlineExceeded on prompt timeout, got %v", err)
		}

		// 3. Manager.Shutdown unblocks pending auth prompt cleanly with zero hang.
		pendingDone := make(chan error, 1)
		go func() {
			_, err := mgr.Connect(cfg)
			pendingDone <- err
		}()
		<-prompts
		mgr.Shutdown()
		select {
		case err := <-pendingDone:
			if err == nil {
				t.Fatal("expected error when manager shuts down during prompt")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Manager.Shutdown hung while waiting on pending auth prompt")
		}
	})

	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > baseline && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > baseline {
		buf := make([]byte, 1<<18)
		t.Fatalf("goroutine leak after interactive auth tests: baseline=%d after=%d\n%s", baseline, n, buf[:runtime.Stack(buf, true)])
	}
}

func TestExpandProxyCommandAndInjectionGuard(t *testing.T) {
	got, err := expandProxyCommand("cloudflared access ssh --hostname %h --port %p --user %r %%ok", "db.internal", 2222, "ops")
	if err != nil {
		t.Fatalf("expandProxyCommand failed: %v", err)
	}
	want := "cloudflared access ssh --hostname db.internal --port 2222 --user ops %ok"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	if _, err := expandProxyCommand("nc %h %p", "bad;whoami", 22, "root"); err == nil {
		t.Fatal("expected shell metacharacter in host to be rejected")
	}
	if _, err := expandProxyCommand("nc %h %p", "ok.host", 22, "root$(id)"); err == nil {
		t.Fatal("expected shell metacharacter in username to be rejected")
	}
}

func TestDialProxyCommandStdioConn(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cmdTpl := "echo PROXY_READY_%h_%p"
	conn, err := dialProxyCommand(ctx, cmdTpl, "edge.local", 2200, "admin")
	if err != nil {
		t.Fatalf("dialProxyCommand failed: %v", err)
	}
	defer conn.Close()

	data, err := io.ReadAll(conn)
	if err != nil {
		t.Fatalf("read from ProxyCommand conn failed: %v", err)
	}
	if !strings.Contains(string(data), "PROXY_READY_edge.local_2200") {
		t.Fatalf("unexpected ProxyCommand stdout: %q", string(data))
	}
}

func TestDialWithInMemorySSHAgent(t *testing.T) {
	_, privKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubSigner, err := ssh.NewSignerFromKey(privKey)
	if err != nil {
		t.Fatal(err)
	}
	expectedPub := pubSigner.PublicKey().Marshal()

	keyring := agent.NewKeyring()
	if err := keyring.Add(agent.AddedKey{PrivateKey: privKey, Comment: "test-fido-or-agent"}); err != nil {
		t.Fatal(err)
	}

	serverCfg := &ssh.ServerConfig{
		PublicKeyCallback: func(_ ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if string(key.Marshal()) == string(expectedPub) {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("unknown public key")
		},
	}
	ln, hostSigner := startAuthTestSSHServer(t, serverCfg)
	dir := t.TempDir()
	line := knownhosts.Line([]string{ln.Addr().String()}, hostSigner.PublicKey())
	if err := os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(line+"\n"), 0600); err != nil {
		t.Fatal(err)
	}

	var agentClosed atomic.Bool
	dialer := &Dialer{
		Keys: NewKnownHosts(dir, func(string, any) {}),
		DialAgent: func() (agent.ExtendedAgent, io.Closer, error) {
			ext, ok := keyring.(agent.ExtendedAgent)
			if !ok {
				return nil, nil, errors.New("keyring does not implement ExtendedAgent")
			}
			return ext, closeFunc(func() error {
				agentClosed.Store(true)
				return nil
			}), nil
		},
	}
	cfg := model.HostConfig{
		Host:        "127.0.0.1",
		Port:        ln.Addr().(*net.TCPAddr).Port,
		UseSSHAgent: true,
		Auth:        model.AuthConfig{Username: "agentuser", Method: "agent"},
		Prefs:       model.HostPrefs{TimeoutMs: 5000},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := dialer.Connect(ctx, cfg, false, false)
	if err != nil {
		t.Fatalf("SSH Agent auth failed: %v", err)
	}
	conn.Close()
	if !agentClosed.Load() {
		t.Fatal("expected SSH Agent closer to be closed")
	}
}

type closeFunc func() error

func (f closeFunc) Close() error { return f() }
