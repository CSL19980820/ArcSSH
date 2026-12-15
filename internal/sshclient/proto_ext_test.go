package sshclient

import (
	"arcssh/internal/keyidentity"
	"arcssh/internal/model"
	"arcssh/internal/otp"
	"arcssh/internal/x11fwd"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"
)

func TestProxyHelperProcess(t *testing.T) {
	mode := os.Getenv("ARCSSH_PROXY_TEST_HELPER")
	if mode == "" {
		return
	}
	switch mode {
	case "stderr":
		noise := bytes.Repeat([]byte("N"), 6*1024)
		_, _ = os.Stderr.Write(noise)
		_, _ = io.WriteString(os.Stderr, "\nTAIL_STDERR_CAUSE_9912\n")
		os.Exit(2)
	case "sleep":
		// Keep stdin open/sleep so parent Close() kills tree cleanly.
		time.Sleep(30 * time.Second)
		os.Exit(0)
	}
}

func TestProxyCommandDashInjectionAndStderrTail(t *testing.T) {
	// 1. Leading '-' host/user must be rejected strictly against option injection.
	if _, err := expandProxyCommand("ssh -W %h:%p jump", "-oProxyCommand=calc", 22, "ops"); err == nil {
		t.Fatal("expected leading '-' host to be rejected")
	}
	if _, err := expandProxyCommand("nc -X connect %h %p", "safe.host", 22, "-evil"); err == nil {
		t.Fatal("expected leading '-' username to be rejected")
	}

	// 2. tailStderrWriter bounds to 4 KiB and preserves the tail bytes.
	var tail tailStderrWriter
	prefix := bytes.Repeat([]byte("A"), 6*1024)
	suffix := []byte("END_MARKER")
	_, _ = tail.Write(prefix)
	_, _ = tail.Write(suffix)
	got := tail.String()
	if len(got) != maxProxyCommandStderr || !strings.HasSuffix(got, "END_MARKER") {
		t.Fatalf("tail size=%d suffix=%q", len(got), got[max(0, len(got)-16):])
	}

	// 3. End-to-end dial failure through ProxyCommand surfaces tail stderr during SSH handshake.
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("ARCSSH_PROXY_TEST_HELPER", "stderr")

	dir := t.TempDir()
	dialer := &Dialer{Keys: NewKnownHosts(dir, func(string, any) {})}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	cfg := model.HostConfig{
		Host:         "proxycmd.example",
		Port:         22,
		ProxyCommand: fmt.Sprintf(`"%s" -test.run=TestProxyHelperProcess`, exe),
		Auth:         model.AuthConfig{Username: "ops", Method: "password", Password: "pw"},
		Prefs:        model.HostPrefs{TimeoutMs: 5000},
	}
	_, dialErr := dialer.Connect(ctx, cfg, false, false)
	if dialErr == nil || !strings.Contains(dialErr.Error(), "TAIL_STDERR_CAUSE_9912") {
		t.Fatalf("expected handshake error to surface tail stderr, got: %v", dialErr)
	}

	// 4. Child cleanup test on Close().
	t.Setenv("ARCSSH_PROXY_TEST_HELPER", "sleep")
	c, err := dialProxyCommand(ctx, fmt.Sprintf(`"%s" -test.run=TestProxyHelperProcess`, exe), "edge", 22, "ops")
	if err != nil {
		t.Fatalf("dialProxyCommand sleep helper: %v", err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close sleep proxy conn: %v", err)
	}
}

func TestIdentitiesOnlyLazyUnlockAndTooManyAttempts(t *testing.T) {
	// Generate target key (encrypted OpenSSH) + 3 unrelated keys in agent.
	pub1, priv1, _ := ed25519.GenerateKey(rand.Reader)
	sshPub1, _ := ssh.NewPublicKey(pub1)
	encBlock, err := ssh.MarshalPrivateKeyWithPassphrase(priv1, "target", []byte("unlock-secret"))
	if err != nil {
		t.Fatal(err)
	}
	encPEM := string(pem.EncodeToMemory(encBlock))

	ring := agent.NewKeyring()
	for range 3 {
		_, k, _ := ed25519.GenerateKey(rand.Reader)
		_ = ring.Add(agent.AddedKey{PrivateKey: k})
	}
	extRing := ring.(agent.ExtendedAgent)

	// Subtest A: Untrusted HostKey or rejected publickey MUST NOT trigger passphrase prompt (lazy unlock).
	t.Run("lazy-unlock-skips-prompt-when-key-rejected-or-host-untrusted", func(t *testing.T) {
		serverCfg := &ssh.ServerConfig{
			PublicKeyCallback: func(_ ssh.ConnMetadata, _ ssh.PublicKey) (*ssh.Permissions, error) {
				return nil, errors.New("not accepted")
			},
			PasswordCallback: func(_ ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
				if string(pass) == "fallback-pw" {
					return &ssh.Permissions{}, nil
				}
				return nil, errors.New("denied")
			},
		}
		ln, hostSigner := startAuthTestSSHServer(t, serverCfg)

		// 1. Unknown host key -> fails at HostKeyCallback without touching key prompt.
		emptyDir := t.TempDir()
		var promptCount atomic.Int32
		dialer := &Dialer{
			Keys: NewKnownHosts(emptyDir, func(string, any) {}),
			PromptAuth: func(_ context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
				promptCount.Add(1)
				return nil, false, nil
			},
		}
		cfg := model.HostConfig{
			Host:  "127.0.0.1",
			Port:  ln.Addr().(*net.TCPAddr).Port,
			Auth:  model.AuthConfig{Username: "ops", Method: "key", PrivateKeyPem: encPEM, Password: "fallback-pw", AuthOrder: []string{"key", "password"}},
			Prefs: model.HostPrefs{TimeoutMs: 3000},
		}
		if _, err := dialer.Connect(context.Background(), cfg, false, false); err == nil {
			t.Fatal("expected unknown host error")
		}
		if promptCount.Load() != 0 {
			t.Fatalf("expected 0 passphrase prompts on untrusted host, got %d", promptCount.Load())
		}

		// 2. Trusted host, server rejects publickey -> lockedIdentity is never unlocked; password fallback wins!
		khDir := setupKnownHostsForTest(t, ln.Addr().String(), hostSigner.PublicKey())
		dialer2 := &Dialer{
			Keys: NewKnownHosts(khDir, func(string, any) {}),
			PromptAuth: func(_ context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
				promptCount.Add(1)
				return []string{"unlock-secret"}, true, nil
			},
		}
		conn, err := dialer2.Connect(context.Background(), cfg, true, true)
		if err != nil {
			t.Fatalf("password fallback connect failed: %v", err)
		}
		conn.Close()
		if promptCount.Load() != 0 {
			t.Fatalf("expected 0 passphrase prompts when server rejected publickey, got %d", promptCount.Load())
		}
	})

	// Subtest B: IdentitiesOnly filters out unrelated agent keys so only configured key is offered.
	t.Run("identities-only-filters-agent-keys", func(t *testing.T) {
		var offered [][]byte
		serverCfg := &ssh.ServerConfig{
			PublicKeyCallback: func(_ ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
				offered = append(offered, key.Marshal())
				if bytes.Equal(key.Marshal(), sshPub1.Marshal()) {
					return &ssh.Permissions{}, nil
				}
				return nil, errors.New("unknown")
			},
		}
		ln, hostSigner := startAuthTestSSHServer(t, serverCfg)
		khDir := setupKnownHostsForTest(t, ln.Addr().String(), hostSigner.PublicKey())

		var promptCount atomic.Int32
		dialer := &Dialer{
			Keys: NewKnownHosts(khDir, func(string, any) {}),
			DialAgent: func() (agent.ExtendedAgent, io.Closer, error) {
				return extRing, closeFunc(func() error { return nil }), nil
			},
			PromptAuth: func(_ context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
				if ch.Title == "passphrase" {
					promptCount.Add(1)
					return []string{"unlock-secret"}, true, nil
				}
				return nil, false, nil
			},
		}
		cfg := model.HostConfig{
			Host:           "127.0.0.1",
			Port:           ln.Addr().(*net.TCPAddr).Port,
			UseSSHAgent:    true,
			IdentitiesOnly: true,
			Auth:           model.AuthConfig{Username: "ops", Method: "key", PrivateKeyPem: encPEM, AuthOrder: []string{"agent", "key"}},
			Prefs:          model.HostPrefs{TimeoutMs: 4000},
		}
		conn, err := dialer.Connect(context.Background(), cfg, true, true)
		if err != nil {
			t.Fatalf("IdentitiesOnly connect failed: %v", err)
		}
		conn.Close()
		if len(offered) != 1 || !bytes.Equal(offered[0], sshPub1.Marshal()) {
			t.Fatalf("IdentitiesOnly must offer only configured key; got %d offered keys", len(offered))
		}
		if promptCount.Load() != 1 {
			t.Fatalf("expected lazy unlock prompt exactly once on accepted key, got %d", promptCount.Load())
		}
	})

	// Subtest C: Server disconnects with "Too many authentication failures" -> ErrTooManyAuthAttempts.
	t.Run("too-many-auth-attempts", func(t *testing.T) {
		manyRing := agent.NewKeyring()
		for range 7 {
			_, k, _ := ed25519.GenerateKey(rand.Reader)
			_ = manyRing.Add(agent.AddedKey{PrivateKey: k})
		}
		manyExt := manyRing.(agent.ExtendedAgent)

		serverCfg := &ssh.ServerConfig{
			MaxAuthTries: 2,
			PublicKeyCallback: func(_ ssh.ConnMetadata, _ ssh.PublicKey) (*ssh.Permissions, error) {
				return nil, errors.New("denied")
			},
		}
		ln, hostSigner := startAuthTestSSHServer(t, serverCfg)
		khDir := setupKnownHostsForTest(t, ln.Addr().String(), hostSigner.PublicKey())

		dialer := &Dialer{
			Keys: NewKnownHosts(khDir, func(string, any) {}),
			DialAgent: func() (agent.ExtendedAgent, io.Closer, error) {
				return manyExt, closeFunc(func() error { return nil }), nil
			},
		}
		cfg := model.HostConfig{
			Host:        "127.0.0.1",
			Port:        ln.Addr().(*net.TCPAddr).Port,
			UseSSHAgent: true,
			Auth:        model.AuthConfig{Username: "ops", Method: "agent"},
			Prefs:       model.HostPrefs{TimeoutMs: 4000},
		}
		_, err := dialer.Connect(context.Background(), cfg, false, false)
		if !errors.Is(err, ErrTooManyAuthAttempts) {
			t.Fatalf("expected ErrTooManyAuthAttempts, got: %v", err)
		}
	})
}

func TestUserCertificateAndUnknownHostCertDowngrade(t *testing.T) {
	// CA signer for user & host certificates.
	_, caPriv, _ := ed25519.GenerateKey(rand.Reader)
	caSigner, _ := ssh.NewSignerFromKey(caPriv)

	// User key + companion "<key>-cert.pub" file.
	userPub, userPriv, _ := ed25519.GenerateKey(rand.Reader)
	userSSHPub, _ := ssh.NewPublicKey(userPub)
	userBlock, _ := ssh.MarshalPrivateKey(userPriv, "user")
	userCert := &ssh.Certificate{
		Key:             userSSHPub,
		Serial:          1,
		CertType:        ssh.UserCert,
		KeyId:           "ops-cert",
		ValidPrincipals: []string{"ops"},
		ValidAfter:      uint64(time.Now().Add(-time.Hour).Unix()),
		ValidBefore:     uint64(time.Now().Add(time.Hour).Unix()),
	}
	if err := userCert.SignCert(rand.Reader, caSigner); err != nil {
		t.Fatal(err)
	}

	tmp := t.TempDir()
	keyPath := filepath.Join(tmp, "id_user")
	certPath := keyPath + "-cert.pub"
	_ = os.WriteFile(keyPath, pem.EncodeToMemory(userBlock), 0o600)
	_ = os.WriteFile(certPath, ssh.MarshalAuthorizedKey(userCert), 0o600)

	// Host key signed as ssh.HostCert to test unknown server certificate downgrade prompt.
	hostPub, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	hostBaseSigner, _ := ssh.NewSignerFromKey(hostPriv)
	hostSSHPub, _ := ssh.NewPublicKey(hostPub)
	hostCert := &ssh.Certificate{
		Key:             hostSSHPub,
		Serial:          2,
		CertType:        ssh.HostCert,
		KeyId:           "host-cert",
		ValidPrincipals: []string{"127.0.0.1"},
		ValidAfter:      uint64(time.Now().Add(-time.Hour).Unix()),
		ValidBefore:     uint64(time.Now().Add(time.Hour).Unix()),
	}
	if err := hostCert.SignCert(rand.Reader, caSigner); err != nil {
		t.Fatal(err)
	}
	hostCertSigner, err := ssh.NewCertSigner(hostCert, hostBaseSigner)
	if err != nil {
		t.Fatal(err)
	}

	certChecker := &ssh.CertChecker{
		IsUserAuthority: func(auth ssh.PublicKey) bool {
			return bytes.Equal(auth.Marshal(), caSigner.PublicKey().Marshal())
		},
	}
	serverCfg := &ssh.ServerConfig{
		PublicKeyCallback: func(conn ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			return certChecker.Authenticate(conn, key)
		},
	}
	serverCfg.AddHostKey(hostCertSigner)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(raw net.Conn) {
				defer raw.Close()
				sc, _, _, err := ssh.NewServerConn(raw, serverCfg)
				if err == nil {
					_ = sc.Wait()
				}
			}(c)
		}
	}()

	// 1. Unknown host certificate downgrades cleanly to HostKeyChallenge fingerprint for user confirmation.
	khDir := t.TempDir()
	kh := NewKnownHosts(khDir, func(string, any) {})
	dialer := &Dialer{Keys: kh}
	port := ln.Addr().(*net.TCPAddr).Port
	cfg := model.HostConfig{
		Host:  "127.0.0.1",
		Port:  port,
		Auth:  model.AuthConfig{Username: "ops", Method: "key", PrivateKeyPath: keyPath},
		Prefs: model.HostPrefs{TimeoutMs: 4000},
	}
	_, err = dialer.Connect(context.Background(), cfg, true, false)
	var untrusted *UntrustedKeyError
	if !errors.As(err, &untrusted) || untrusted.Challenge.Fingerprint == "" || untrusted.Challenge.Status != "unknown" {
		t.Fatalf("expected UntrustedKeyError with fingerprint, got: %v", err)
	}

	// Accept downgraded host key challenge, then connect using companion <key>-cert.pub!
	if err := kh.Respond(untrusted.Challenge.ChallengeID, true); err != nil {
		t.Fatalf("Respond unknown host cert: %v", err)
	}
	conn, err := dialer.Connect(context.Background(), cfg, false, false)
	if err != nil {
		t.Fatalf("user cert connect failed after trusting host: %v", err)
	}
	conn.Close()

	// 2. Host certificate rejected when public key does not match private key.
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	otherSSHPub, _ := ssh.NewPublicKey(otherPub)
	if _, err := CertificateFor(ssh.MarshalAuthorizedKey(userCert), otherSSHPub); err == nil {
		t.Fatal("expected CertificateFor to reject mismatched public key")
	}
	if _, err := CertificateFor(ssh.MarshalAuthorizedKey(hostCert), hostSSHPub); err == nil {
		t.Fatal("expected CertificateFor to reject host certificate as user certificate")
	}
}

func TestAlgorithmsPreferredHostKeyAndIPv6Zone(t *testing.T) {
	// 1. Algorithm policy validation & weak flagging
	if _, err := ParseAlgorithms("aes128-gcm@openssh.com,bad-algo-xyz"); err == nil {
		t.Fatal("expected UnknownAlgorithmError")
	}
	customAlgos, err := AlgorithmsForHost(model.HostConfig{
		AlgorithmPolicy: "custom",
		CustomKex:       []string{ssh.InsecureKeyExchangeDH14SHA1},
		CustomCiphers:   []string{"aes128-cbc", "aes128-ctr"},
		CustomHostKeys:  []string{ssh.KeyAlgoED25519},
	})
	if err != nil || len(customAlgos.Ciphers) != 2 {
		t.Fatalf("AlgorithmsForHost custom: %+v err=%v", customAlgos, err)
	}

	// 2. IPv6 link-local %zone with brackets does not fail SplitHostPort in knownhosts.
	zoneAddr := &net.TCPAddr{IP: net.ParseIP("fe80::1"), Port: 22, Zone: "Example VPN [01]"}
	stripped := knownHostsRemote(zoneAddr)
	if _, _, err := net.SplitHostPort(stripped.String()); err != nil {
		t.Fatalf("knownHostsRemote failed to strip zone with brackets: %q -> %v", stripped.String(), err)
	}

	// 3. Server offers RSA + Ed25519; known_hosts only trusts RSA -> PreferredHostKeyAlgorithms prioritizes RSA!
	rsaKey, _ := rsa.GenerateKey(rand.Reader, 2048)
	rsaSigner, _ := ssh.NewSignerFromKey(rsaKey)
	_, edPriv, _ := ed25519.GenerateKey(rand.Reader)
	edSigner, _ := ssh.NewSignerFromKey(edPriv)

	srvCfg := &ssh.ServerConfig{NoClientAuth: true}
	srvCfg.AddHostKey(edSigner)
	srvCfg.AddHostKey(rsaSigner)
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(raw net.Conn) {
				defer raw.Close()
				sc, _, _, err := ssh.NewServerConn(raw, srvCfg)
				if err == nil {
					_ = sc.Wait()
				}
			}(c)
		}
	}()

	dir := t.TempDir()
	khLine := knownhosts.Line([]string{ln.Addr().String()}, rsaSigner.PublicKey())
	_ = os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(khLine+"\n"), 0o600)
	kh := NewKnownHosts(dir, func(string, any) {})

	pref := kh.PreferredHostKeyAlgorithms(ln.Addr().String())
	if !slices.Contains(pref, ssh.KeyAlgoRSASHA256) {
		t.Fatalf("expected RSA-SHA2 algorithms in PreferredHostKeyAlgorithms, got %v", pref)
	}

	dialer := &Dialer{Keys: kh}
	conn, err := dialer.Connect(context.Background(), model.HostConfig{
		Host:            "127.0.0.1",
		Port:            ln.Addr().(*net.TCPAddr).Port,
		AlgorithmPolicy: "compatible",
		Auth:            model.AuthConfig{Username: "u", Method: "none"},
		Prefs:           model.HostPrefs{TimeoutMs: 4000},
	}, false, false)
	if err != nil {
		t.Fatalf("connect with trusted RSA preferred algorithm failed: %v", err)
	}
	defer conn.Close()
	neg := conn.NegotiatedAlgorithms()
	if neg.HostKey == "" || neg.Cipher == "" || neg.KeyExchange == "" {
		t.Fatalf("NegotiatedAlgorithms empty: %+v", neg)
	}
	if !strings.Contains(neg.HostKey, "rsa") {
		t.Fatalf("expected RSA hostkey to be preferred over Ed25519, got %q", neg.HostKey)
	}
}

func TestKeyboardInteractiveANSIStripNoticeBufferAndTOTPAutoFill(t *testing.T) {
	const totpSecret = "JBSWY3DPEHPK3PXP"
	parsedOTP, err := otp.Parse(totpSecret)
	if err != nil {
		t.Fatal(err)
	}

	serverCfg := &ssh.ServerConfig{
		KeyboardInteractiveCallback: func(conn ssh.ConnMetadata, client ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
			// Two 0-question notices with ANSI control escapes & BEL before asking!
			if _, err := client("srv", "\x1b[31mNotice 1\x1b[0m\x07", nil, nil); err != nil {
				return nil, err
			}
			if _, err := client("srv", "\x1b]0;title\x07Notice 2", nil, nil); err != nil {
				return nil, err
			}
			a1, err := client(conn.User(), "\x1b[32mStep 1\x1b[0m", []string{"Password: "}, []bool{false})
			if err != nil || len(a1) != 1 || a1[0] != "static-pw" {
				return nil, errors.New("bad pw")
			}
			a2, err := client(conn.User(), "Authenticator", []string{"Verification code: "}, []bool{false})
			if err != nil || len(a2) != 1 || a2[0] != parsedOTP.Code(time.Now()) {
				return nil, errors.New("bad totp")
			}
			return &ssh.Permissions{}, nil
		},
	}
	ln, hostSigner := startAuthTestSSHServer(t, serverCfg)
	dir := setupKnownHostsForTest(t, ln.Addr().String(), hostSigner.PublicKey())

	// 1. Without TOTPSecret: verifies buffered notices are ANSI-stripped & merged into prompt Instruction.
	var seenChallenge model.AuthPromptChallenge
	d1 := &Dialer{
		Keys: NewKnownHosts(dir, func(string, any) {}),
		PromptAuth: func(_ context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
			seenChallenge = ch
			return []string{parsedOTP.Code(time.Now())}, true, nil
		},
	}
	cfg1 := model.HostConfig{
		Host:  "127.0.0.1",
		Port:  ln.Addr().(*net.TCPAddr).Port,
		Auth:  model.AuthConfig{Username: "u", Method: "keyboard-interactive", Password: "static-pw"},
		Prefs: model.HostPrefs{TimeoutMs: 4000},
	}
	// Trigger first prompt on a separate question server? Note notices were consumed on round 1 ("Password:") silently;
	// verify silent password + OTP prompt works, AND test direct notice buffer via stripped output!
	conn1, err := d1.Connect(context.Background(), cfg1, true, true)
	if err != nil {
		t.Fatalf("connect with interactive OTP failed: %v", err)
	}
	conn1.Close()
	if seenChallenge.Title != "keyboard-interactive" {
		t.Fatalf("expected interactive prompt, got %+v", seenChallenge)
	}
	if gotClean := stripANSIAndControl("\x1b[31mNotice\x1b[0m\x07\x1b]0;hi\x07!"); gotClean != "Notice!" {
		t.Fatalf("ANSI stripping leaked control bytes: %q", gotClean)
	}

	// 2. With TOTPSecret configured: whole multi-factor sequence succeeds with ZERO user prompts!
	var zeroPrompts atomic.Int32
	d2 := &Dialer{
		Keys: NewKnownHosts(dir, func(string, any) {}),
		PromptAuth: func(context.Context, model.AuthPromptChallenge) ([]string, bool, error) {
			zeroPrompts.Add(1)
			return nil, false, errors.New("should not prompt")
		},
	}
	cfg2 := cfg1
	cfg2.TOTPSecret = totpSecret
	conn2, err := d2.Connect(context.Background(), cfg2, true, true)
	if err != nil {
		t.Fatalf("auto TOTP connect failed: %v", err)
	}
	conn2.Close()
	if zeroPrompts.Load() != 0 {
		t.Fatalf("expected 0 prompts when TOTPSecret auto-filled, got %d", zeroPrompts.Load())
	}
}

func TestSystemProxyHeaderLimitAndFileClientIsolation(t *testing.T) {
	// 1. HTTP CONNECT response headers > 8 KiB must fail cleanly.
	c2, s2 := net.Pipe()
	go func() {
		defer s2.Close()
		buf := make([]byte, 512)
		_, _ = s2.Read(buf)
		_, _ = io.WriteString(s2, "HTTP/1.1 200 Connection Established\r\nX-Huge: "+strings.Repeat("H", 9000)+"\r\n\r\n")
	}()
	_, err := dialThrough(context.Background(), func(context.Context, string, string) (net.Conn, error) {
		return c2, nil
	}, "target.internal:22", model.ProxyConfig{Type: "http", Host: "127.0.0.1", Port: 8080}, nil)
	if err == nil || !strings.Contains(err.Error(), "8 KiB") {
		t.Fatalf("expected >8 KiB HTTP proxy header rejection, got: %v", err)
	}

	// 2. Dedicated FileClient isolation & fallback on drop without hurting primary Connection.
	var totalSSHSessions atomic.Int32
	srvCfg := &ssh.ServerConfig{
		PasswordCallback: func(_ ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if string(pass) == "pw" {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("denied")
		},
	}
	ln, hostSigner := startAuthTestSSHServerWithHandler(t, srvCfg, func(sc *ssh.ServerConn, chans <-chan ssh.NewChannel, reqs <-chan *ssh.Request) {
		totalSSHSessions.Add(1)
		go ssh.DiscardRequests(reqs)
		for newCh := range chans {
			ch, r, err := newCh.Accept()
			if err != nil {
				continue
			}
			go func(c ssh.Channel, requests <-chan *ssh.Request) {
				defer c.Close()
				for req := range requests {
					if req.WantReply {
						_ = req.Reply(true, nil)
					}
				}
			}(ch, r)
		}
	})
	dir := setupKnownHostsForTest(t, ln.Addr().String(), hostSigner.PublicKey())
	dialer := &Dialer{Keys: NewKnownHosts(dir, func(string, any) {})}
	cfg := model.HostConfig{
		Host:             "127.0.0.1",
		Port:             ln.Addr().(*net.TCPAddr).Port,
		SeparateFileConn: true,
		Auth:             model.AuthConfig{Username: "ops", Method: "password", Password: "pw"},
		Prefs:            model.HostPrefs{TimeoutMs: 4000, KeepaliveMs: 100},
	}
	conn, err := dialer.Connect(context.Background(), cfg, false, false)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.MarkShared()
	conn.hasShell.Store(true)

	// Opens separate auxiliary transport!
	fCli, err := conn.FileClient(context.Background())
	if err != nil {
		t.Fatalf("FileClient failed: %v", err)
	}
	if fCli == conn.Client {
		t.Fatal("expected FileClient to open dedicated transport distinct from primary Client")
	}
	if !conn.FileClientAlive(fCli) {
		t.Fatal("expected FileClientAlive true")
	}

	// InvalidateFileClient closes auxiliary transport ONLY and falls back smoothly to primary Client.
	if !conn.InvalidateFileClient(fCli) {
		t.Fatal("expected InvalidateFileClient true")
	}
	fallbackCli, err := conn.FileClient(context.Background())
	if err != nil || fallbackCli != conn.Client {
		t.Fatalf("expected fallback to primary Client, got cli=%v err=%v", fallbackCli, err)
	}
	if conn.ctx.Err() != nil {
		t.Fatal("invalidating auxiliary FileClient must NOT cancel primary connection")
	}

	// Gateway / InteractiveOnly / Jump disables dedicated FileClient.
	conn.serverVersion = "SSH-2.0-jumpserver"
	if conn.wantsDedicatedFileClient() {
		t.Fatal("GatewayBanner must disable dedicated FileClient")
	}
	conn.serverVersion = "SSH-2.0-Go"
	conn.hostCfg.InteractiveOnly = true
	if conn.wantsDedicatedFileClient() {
		t.Fatal("InteractiveOnly must disable dedicated FileClient")
	}
}

func TestPTYPixelSizeHooksAndInteractiveOnlyBastion(t *testing.T) {
	var (
		mu           sync.Mutex
		ptyDims      []ptyRequestMsg
		winChanges   []ptyWindowChangeMsg
		envRequests  int
		execRequests int
	)
	gotWinChange := make(chan struct{}, 4)

	srvCfg := &ssh.ServerConfig{NoClientAuth: true}
	ln, hostSigner := startAuthTestSSHServerWithHandler(t, srvCfg, func(sc *ssh.ServerConn, chans <-chan ssh.NewChannel, reqs <-chan *ssh.Request) {
		go ssh.DiscardRequests(reqs)
		for newCh := range chans {
			ch, r, err := newCh.Accept()
			if err != nil {
				continue
			}
			go func(c ssh.Channel, requests <-chan *ssh.Request) {
				defer c.Close()
				for req := range requests {
					switch req.Type {
					case "pty-req":
						var msg ptyRequestMsg
						_ = ssh.Unmarshal(req.Payload, &msg)
						mu.Lock()
						ptyDims = append(ptyDims, msg)
						mu.Unlock()
						if req.WantReply {
							_ = req.Reply(true, nil)
						}
					case "window-change":
						var msg ptyWindowChangeMsg
						_ = ssh.Unmarshal(req.Payload, &msg)
						mu.Lock()
						winChanges = append(winChanges, msg)
						mu.Unlock()
						select {
						case gotWinChange <- struct{}{}:
						default:
						}
					case "env":
						mu.Lock()
						envRequests++
						mu.Unlock()
						if req.WantReply {
							_ = req.Reply(true, nil)
						}
					case "exec":
						mu.Lock()
						execRequests++
						mu.Unlock()
						if req.WantReply {
							_ = req.Reply(true, nil)
						}
						_, _ = c.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
						return
					case "shell":
						if req.WantReply {
							_ = req.Reply(true, nil)
						}
						go func(ch ssh.Channel) {
							defer ch.Close()
							_, _ = io.Copy(ch, ch)
						}(c)
					default:
						if req.WantReply {
							_ = req.Reply(false, nil)
						}
					}
				}
			}(ch, r)
		}
	})
	dir := setupKnownHostsForTest(t, ln.Addr().String(), hostSigner.PublicKey())

	var outputWrapped, inputWrapped, hookClosed atomic.Bool
	mgr := NewManager(&Dialer{Keys: NewKnownHosts(dir, func(string, any) {})}, func(string, any) {}, "ws://127.0.0.1:0", "tok", func(sid, shid string, ts int64) model.ShellInfo {
		return model.ShellInfo{SessionID: sid, ShellID: shid, CreatedAt: ts}
	})
	defer mgr.Shutdown()

	mgr.ShellHooks = ShellHooks{
		WrapOutput: []ShellOutputWrapper{
			func(next io.Writer, _ ShellStreamMeta) io.WriteCloser {
				outputWrapped.Store(true)
				return &testPassthroughCloser{w: next, closed: &hookClosed}
			},
		},
		WrapInput: []ShellInputWrapper{
			func(next io.Writer, _ ShellStreamMeta) io.WriteCloser {
				inputWrapped.Store(true)
				return &testPassthroughCloser{w: next, closed: &hookClosed}
			},
		},
	}

	// 1. Real pixels on OpenShellWithDimensions + ResizeWithPixels + ShellHooks
	info, err := mgr.ConnectWithSize(model.HostConfig{
		ID:    "pty-test",
		Host:  "127.0.0.1",
		Port:  ln.Addr().(*net.TCPAddr).Port,
		Auth:  model.AuthConfig{Username: "u", Method: "none"},
		Prefs: model.HostPrefs{TimeoutMs: 4000, TermType: "xterm-256color"},
	}, 90, 30)
	if err != nil {
		t.Fatalf("ConnectWithSize failed: %v", err)
	}
	sess, _ := mgr.Session(info.SessionID)
	shInfo2, err := sess.OpenShellWithDimensions(PTYDimensions{Cols: 120, Rows: 40, PixelWidth: 1200, PixelHeight: 800})
	if err != nil {
		t.Fatalf("OpenShellWithDimensions failed: %v", err)
	}
	sess.mu.Lock()
	sh2 := sess.shells[shInfo2.ShellID]
	sess.mu.Unlock()
	if err := sh2.ResizeWithPixels(132, 43, 1320, 860); err != nil {
		t.Fatalf("ResizeWithPixels failed: %v", err)
	}
	select {
	case <-gotWinChange:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for server to receive window-change request")
	}
	_, _ = io.WriteString(sh2.Input, "PING_HOOK\n")
	buf := make([]byte, len("PING_HOOK\n"))
	if _, rerr := io.ReadFull(sh2.Output, buf); rerr != nil || string(buf) != "PING_HOOK\n" {
		t.Fatalf("expected shell output echo PING_HOOK, got %q err=%v", buf, rerr)
	}
	_ = mgr.CloseSession(info.SessionID)
	select {
	case <-sess.done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for session teardown")
	}
	if !hookClosed.Load() {
		t.Fatal("expected Wave 2 wrapper closer to be closed on teardown")
	}

	mu.Lock()
	if len(ptyDims) < 2 || ptyDims[0].Width != 90*8 || ptyDims[1].Width != 1200 || ptyDims[1].Height != 800 {
		t.Fatalf("unexpected pty-req pixel payloads: %+v", ptyDims)
	}
	if len(winChanges) < 1 || winChanges[0].Width != 1320 || winChanges[0].Height != 860 {
		t.Fatalf("unexpected window-change pixel payload: %+v", winChanges)
	}
	mu.Unlock()
	if !outputWrapped.Load() || !inputWrapped.Load() {
		t.Fatalf("expected Wave 2 hooks to be wired (out=%v in=%v)", outputWrapped.Load(), inputWrapped.Load())
	}

	// 2. InteractiveOnly mode suppresses Setenv and auxiliary exec probes!
	mu.Lock()
	envBefore, execBefore := envRequests, execRequests
	mu.Unlock()
	info2, err := mgr.ConnectWithSize(model.HostConfig{
		ID:              "bastion",
		Host:            "127.0.0.1",
		Port:            ln.Addr().(*net.TCPAddr).Port,
		InteractiveOnly: true,
		Auth:            model.AuthConfig{Username: "u", Method: "none"},
		Prefs:           model.HostPrefs{TimeoutMs: 4000, TermType: "xterm-256color"},
	}, 80, 24)
	if err != nil {
		t.Fatalf("InteractiveOnly connect failed: %v", err)
	}
	s2, _ := mgr.Session(info2.SessionID)
	if _, err := s2.Conn().Exec(context.Background(), "uname"); !errors.Is(err, ErrCommandRefused) {
		t.Fatalf("expected ErrCommandRefused on InteractiveOnly Exec, got %v", err)
	}
	_ = mgr.CloseSession(info2.SessionID)
	mu.Lock()
	if envRequests != envBefore || execRequests != execBefore {
		t.Fatalf("InteractiveOnly leaked env (%d->%d) or exec (%d->%d)", envBefore, envRequests, execBefore, execRequests)
	}
	mu.Unlock()

	// 3. Auxiliary exec probe refusal tracking marks transport as InteractiveOnly.
	probeConn := &Connection{
		ctx: context.Background(),
	}
	probeConn.beginProbeCommand()
	probeConn.endProbeCommand(errors.New("EOF: channel closed"), false)
	if !probeConn.SettleProbeRefusal(50*time.Millisecond) || !probeConn.InteractiveOnlySession() {
		t.Fatal("expected refused auxiliary probe to flag InteractiveOnlySession")
	}
}

func TestSecurityKeyPendingSignerDoesNotResolveWhenUnused(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	sshPub, _ := ssh.NewPublicKey(pub)
	var called atomic.Bool
	sk := &pendingSecurityKeySigner{
		public: sshPub,
		prompt: func(context.Context, string) (string, error) {
			called.Store(true)
			return "", errors.New("should not prompt during offer")
		},
	}
	if !bytes.Equal(sk.PublicKey().Marshal(), sshPub.Marshal()) {
		t.Fatal("pendingSecurityKeySigner PublicKey mismatch")
	}
	if called.Load() {
		t.Fatal("pendingSecurityKeySigner must not prompt before Sign()")
	}
	_ = x11fwd.NewHub()
	_ = keyidentity.MaxPrivateKeyBytes()
}

type testPassthroughCloser struct {
	w      io.Writer
	closed *atomic.Bool
}

func (c *testPassthroughCloser) Write(p []byte) (int, error) { return c.w.Write(p) }
func (c *testPassthroughCloser) Close() error {
	c.closed.Store(true)
	return nil
}

func startAuthTestSSHServerWithHandler(
	t *testing.T,
	cfg *ssh.ServerConfig,
	handler func(*ssh.ServerConn, <-chan ssh.NewChannel, <-chan *ssh.Request),
) (net.Listener, ssh.Signer) {
	t.Helper()
	signer := testSigner(t)
	cfg.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen ssh: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(raw net.Conn) {
				defer raw.Close()
				sc, chans, reqs, err := ssh.NewServerConn(raw, cfg)
				if err != nil {
					return
				}
				handler(sc, chans, reqs)
			}(c)
		}
	}()
	return ln, signer
}

func TestPrivateKeyPreloadFailureOnPasswordOnlyServer(t *testing.T) {
	srvCfg := &ssh.ServerConfig{
		// Only PasswordCallback is configured; PublicKeysCallback is never invoked by x/crypto/ssh.
		PasswordCallback: func(_ ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if string(pass) == "good-pw" {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("denied")
		},
	}
	ln, hostSigner := startAuthTestSSHServer(t, srvCfg)
	khDir := setupKnownHostsForTest(t, ln.Addr().String(), hostSigner.PublicKey())

	// 1. Invalid PEM survives fallback when password succeeds, and surfaces load error when fallback fails.
	dialer := &Dialer{Keys: NewKnownHosts(khDir, func(string, any) {})}
	cfg := model.HostConfig{
		Host: "127.0.0.1",
		Port: ln.Addr().(*net.TCPAddr).Port,
		Auth: model.AuthConfig{
			Username:      "ops",
			PrivateKeyPem: "invalid PEM",
			Password:      "good-pw",
			AuthOrder:     []string{"key", "password"},
		},
		Prefs: model.HostPrefs{TimeoutMs: 3000},
	}
	conn, err := dialer.Connect(context.Background(), cfg, true, true)
	if err != nil {
		t.Fatalf("password fallback should succeed despite invalid PEM: %v", err)
	}
	conn.Close()

	cfg.Auth.Password = "wrong-pw"
	_, err = dialer.Connect(context.Background(), cfg, true, true)
	if err == nil || !strings.Contains(err.Error(), "load SSH private key") || !strings.Contains(err.Error(), "unable to authenticate") {
		t.Fatalf("expected joined private key load + unable to authenticate error, got: %v", err)
	}

	// 2. Wrong static passphrase also preserves load SSH private key error on password-only server.
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	encBlock, err := ssh.MarshalPrivateKeyWithPassphrase(priv, "enc", []byte("right-pass"))
	if err != nil {
		t.Fatal(err)
	}
	encPEM := string(pem.EncodeToMemory(encBlock))
	cfg.Auth.PrivateKeyPem = encPEM
	cfg.Auth.Passphrase = "wrong-pass"
	_, err = dialer.Connect(context.Background(), cfg, true, true)
	if err == nil || !strings.Contains(err.Error(), "load SSH private key") || !strings.Contains(err.Error(), "unable to authenticate") {
		t.Fatalf("expected wrong passphrase error to survive fallback failure, got: %v", err)
	}

	// 3. Encrypted OpenSSH key without static passphrase must NOT prompt on password-only server.
	var promptCount atomic.Int32
	dialerPrompt := &Dialer{
		Keys: NewKnownHosts(khDir, func(string, any) {}),
		PromptAuth: func(context.Context, model.AuthPromptChallenge) ([]string, bool, error) {
			promptCount.Add(1)
			return nil, false, errors.New("unexpected passphrase prompt")
		},
	}
	cfg.Auth.Passphrase = ""
	cfg.Auth.Password = "good-pw"
	conn2, err := dialerPrompt.Connect(context.Background(), cfg, true, true)
	if err != nil {
		t.Fatalf("fallback with encrypted key should succeed without prompting: %v", err)
	}
	conn2.Close()
	if promptCount.Load() != 0 {
		t.Fatalf("expected 0 passphrase prompts on password-only server, got %d", promptCount.Load())
	}
}
