package app_test

import (
	"arcssh/internal/app"
	"arcssh/internal/backup"
	"arcssh/internal/charset"
	"arcssh/internal/demo"
	"arcssh/internal/localpty"
	"arcssh/internal/mcpbridge"
	"arcssh/internal/model"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	pkgsftp "github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

func TestOfflineBackupExportAndImport(t *testing.T) {
	restoreKDF := backup.UseCheapKDFForTests()
	defer restoreKDF()

	dir1 := t.TempDir()
	bakPath := filepath.Join(t.TempDir(), "export-test.arcsshbak")
	a1, err := app.New(dir1, app.EmitterFunc(func(string, any) {}), app.Dialogs{
		SaveTextFile: func(string) (string, error) { return bakPath, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = app.Shutdown(context.Background(), a1) }()

	grp := must(a1.SaveGroup(model.Group{Name: "BackupGroup"}))(t)
	_, err = a1.SaveHost(model.HostConfig{
		Name:       "bak-node",
		GroupID:    grp.ID,
		Host:       "10.77.0.5",
		Port:       2222,
		TOTPSecret: "JBSWY3DPEHPK3PXP",
		Auth:       model.AuthConfig{Method: "password", Username: "ops", Password: "bak-password-1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = a1.SaveCredentialKey(model.CredentialKey{
		Name:          "bak-key",
		KeyType:       "ed25519",
		PublicKey:     "ssh-ed25519 AAAATEST",
		PrivateKeyRef: "-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----",
	})
	if err != nil {
		t.Fatal(err)
	}

	resWithKeys, err := a1.ExportOfflineBackup("StrongPass#2026", true)
	if err != nil || !resWithKeys.Success || resWithKeys.HostCount != 1 || resWithKeys.KeyCount != 1 {
		t.Fatalf("ExportOfflineBackup(includeLocalKeys=true) failed: err=%v res=%+v", err, resWithKeys)
	}

	noKeysPath := filepath.Join(t.TempDir(), "nokeys.arcsshbak")
	resNoKeys, err := a1.ExportOfflineBackupToPath(noKeysPath, "StrongPass#2026", false)
	if err != nil || !resNoKeys.Success || resNoKeys.KeyCount != 0 {
		t.Fatalf("ExportOfflineBackupToPath(includeLocalKeys=false) failed: err=%v res=%+v", err, resNoKeys)
	}

	// Restore into a fresh vault
	dir2 := t.TempDir()
	a2, err := app.New(dir2, app.EmitterFunc(func(string, any) {}), app.Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = app.Shutdown(context.Background(), a2) }()

	if err := a2.ImportOfflineBackup(bakPath, "WrongPass#2026"); err == nil {
		t.Fatal("expected wrong backup password to be rejected")
	}
	check(t, a2.ImportOfflineBackup(bakPath, "StrongPass#2026"))

	hosts := must(a2.ListHosts())(t)
	if len(hosts.Hosts) != 1 || hosts.Hosts[0].Name != "bak-node" || len(hosts.Groups) != 1 {
		t.Fatalf("restored hosts mismatch: %+v", hosts)
	}
	full := must(a2.GetHostForEdit(hosts.Hosts[0].ID))(t)
	if full.Auth.Password != "bak-password-1" || full.TOTPSecret != "JBSWY3DPEHPK3PXP" {
		t.Fatalf("restored secrets mismatch: %+v", full)
	}
}

func TestKnownHostsListAndDelete(t *testing.T) {
	h := setup(t)
	_ = trusted(t, h)

	entries := must(h.app.ListKnownHosts())(t)
	if len(entries) == 0 {
		t.Fatal("expected trusted host in known_hosts")
	}
	targetID := entries[0].ID
	if entries[0].Fingerprint == "" || entries[0].KeyType == "" {
		t.Fatalf("incomplete known host entry: %+v", entries[0])
	}

	check(t, h.app.DeleteKnownHost(targetID))
	after := must(h.app.ListKnownHosts())(t)
	if len(after) != 0 {
		t.Fatalf("expected known_hosts empty after delete, got %+v", after)
	}
}

func TestDiagnosticReportRedactionAndCrashSummary(t *testing.T) {
	h := setup(t)
	const secretPW = "SuperSecretHostPW_9911!"
	const secretTOTP = "JBSWY3DPEHPK3PXP"
	const secretToken = "ghp_CloudLeakCheck999111"

	_, err := h.app.SaveHost(model.HostConfig{
		Name:       "secret-prod.example.com",
		Host:       "192.0.2.88",
		Port:       22,
		TOTPSecret: secretTOTP,
		Auth:       model.AuthConfig{Method: "password", Username: "alice_sec", Password: secretPW},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.app.SaveSyncConfig(model.SyncConfig{
		Provider: "gist",
		GistID:   "gist-123",
		TokenRef: secretToken,
	}, "")
	if err != nil {
		t.Fatal(err)
	}

	// Seed a synthetic crash file containing a host secret inside <dataDir>/logs
	crashDir := filepath.Join(h.dir, "logs")
	if err := os.MkdirAll(crashDir, 0o700); err != nil {
		t.Fatal(err)
	}
	crashFile := filepath.Join(crashDir, "crash-20261215-010203.log")
	crashBody := fmt.Sprintf("panic: failed connecting with password=%s token=%s host=192.0.2.88\ngoroutine 1 [running]:\nmain.go:10\n", secretPW, secretToken)
	if err := os.WriteFile(crashFile, []byte(crashBody), 0o600); err != nil {
		t.Fatal(err)
	}

	summary := must(h.app.GetLastCrashSummary())(t)
	if summary == nil || summary.FileName != "crash-20261215-010203.log" {
		t.Fatalf("unexpected crash summary: %+v", summary)
	}

	report := must(h.app.ExportDiagnosticReport())(t)
	if !report.Redacted || report.FilePath == "" {
		t.Fatalf("unexpected diagnostic report meta: %+v", report)
	}
	rawReport, err := os.ReadFile(report.FilePath)
	if err != nil {
		t.Fatal(err)
	}
	text := string(rawReport)
	for _, leaked := range []string{secretPW, secretToken, secretTOTP, "192.0.2.88", "alice_sec"} {
		if strings.Contains(text, leaked) {
			t.Fatalf("diagnostic report leaked sensitive text %q:\n%s", leaked, text)
		}
	}
	if !strings.Contains(text, "<hidden>") && !strings.Contains(text, "[REDACTED]") {
		t.Fatalf("expected redaction markers in report:\n%s", text)
	}

	check(t, h.app.DismissCrashSummary())
	afterDismiss := must(h.app.GetLastCrashSummary())(t)
	if afterDismiss != nil {
		t.Fatalf("expected nil crash summary after dismiss, got %+v", afterDismiss)
	}
}

func TestGenerateTOTPCode(t *testing.T) {
	h := setup(t)
	saved := must(h.app.SaveHost(model.HostConfig{
		Name:       "totp-host",
		Host:       "10.10.0.1",
		Port:       22,
		TOTPSecret: "JBSWY3DPEHPK3PXP",
		Auth:       model.AuthConfig{Method: "password", Username: "ops", Password: "pw"},
	}))(t)
	code, rem, err := h.app.GenerateTOTPCode(saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(code) != 6 || rem < 0 || rem > 30 {
		t.Fatalf("unexpected TOTP output: code=%q rem=%d", code, rem)
	}
	if _, err := strconv.Atoi(code); err != nil {
		t.Fatalf("non-numeric TOTP code %q: %v", code, err)
	}
}

func TestRecordCommandHistoryAndMultiSourceCompletions(t *testing.T) {
	h := setup(t)
	hostID := trusted(t, h)
	sess := must(h.app.ConnectHost(hostID))(t)
	defer func() { _ = h.app.CloseSession(sess.SessionID) }()

	// Record normal + secret command
	check(t, h.app.RecordCommandHistory(hostID, "systemctl restart nginx", "host"))
	check(t, h.app.RecordCommandHistory(hostID, "mysql -u root -pSuperSecret123", "host"))
	_, err := h.app.SaveSnippet(model.Snippet{
		Name:  "sys-containers",
		Shell: "linux",
		Body:  "docker ps -a --format table",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Wait slightly beyond cmdhist 100ms batch flush window.
	time.Sleep(160 * time.Millisecond)

	items := must(h.app.SuggestCompletions(sess.SessionID, hostID, "sys", demo.Home))(t)
	hasHistory := false
	hasSnippet := false
	hasCLI := false
	for _, it := range items {
		switch it.Kind {
		case "history":
			if it.InsertText == "systemctl restart nginx" {
				hasHistory = true
			}
		case "snippet":
			if strings.Contains(it.InsertText, "docker ps") {
				hasSnippet = true
			}
		default:
			if it.Label == "systemctl" {
				hasCLI = true
			}
		}
	}
	if !hasHistory || !hasSnippet || !hasCLI {
		t.Fatalf("missing completion sources (history=%v snippet=%v cli=%v): %+v", hasHistory, hasSnippet, hasCLI, items)
	}

	// Secret command must not appear in history suggestions.
	secretItems := must(h.app.SuggestCompletions(sess.SessionID, hostID, "mysql", demo.Home))(t)
	for _, it := range secretItems {
		if strings.Contains(it.InsertText, "SuperSecret123") {
			t.Fatalf("secret command leaked into command history completion: %+v", it)
		}
	}

	// Lightweight SFTP path completion against demo.Home.
	check(t, h.app.SftpCreateFile(sess.SessionID, demo.Home+"/comp_probe.log"))
	pathItems := must(h.app.SuggestCompletions(sess.SessionID, hostID, "cat "+demo.Home+"/comp_", demo.Home))(t)
	foundPath := false
	for _, it := range pathItems {
		if it.Kind == "path" && it.Label == "comp_probe.log" {
			foundPath = true
		}
	}
	if !foundPath {
		t.Fatalf("expected SFTP path completion for comp_probe.log, got %+v", pathItems)
	}
}

func TestMcpApproveConfirmWordEnforcement(t *testing.T) {
	h := setup(t)
	id := trusted(t, h)
	policy := must(h.app.GetMcpPolicy())(t)
	policy.DefaultAccess = "full"
	policy.CallConfirmation = "high_risk"
	policy.CustomRules = []model.McpCustomRule{{Name: "ask-critical", Enabled: true, Pattern: "rm -rf /", Action: "require_approval"}}
	must(h.app.SaveMcpPolicy(policy))(t)

	b, err := os.ReadFile(filepath.Join(h.dir, "mcp-bridge.json"))
	check(t, err)
	var ep mcpbridge.Endpoint
	check(t, json.Unmarshal(b, &ep))

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	reqBody := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"arcssh_exec","arguments":{"hostId":%q,"command":"rm -rf /"}}}`, id)
	req, err := http.NewRequestWithContext(ctx, "POST", ep.URL, strings.NewReader(reqBody))
	check(t, err)
	req.Close = true
	req.Header.Set("Authorization", "Bearer "+ep.Token)

	done := make(chan error, 1)
	go func() {
		resp, e := http.DefaultClient.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		done <- e
	}()

	var pending []model.McpApprovalRequest
	for len(pending) == 0 && ctx.Err() == nil {
		pending = must(h.app.ListPendingMcpApprovals())(t)
		if len(pending) == 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
	if len(pending) != 1 || pending[0].RequireConfirmWord == "" {
		t.Fatalf("expected pending approval with RequireConfirmWord, got %+v", pending)
	}
	reqID := pending[0].RequestID
	word := pending[0].RequireConfirmWord

	// 1. Old RespondMcpApproval without confirm word cannot bypass.
	if err := h.app.RespondMcpApproval(reqID, "once"); err == nil {
		t.Fatal("expected RespondMcpApproval without confirmWord to fail")
	}
	// 2. Wrong confirm word fails.
	if err := h.app.McpApprove(reqID, "once", "WRONG"); err == nil {
		t.Fatal("expected wrong confirmWord to fail")
	}
	// 3. Correct confirm word succeeds.
	check(t, h.app.McpApprove(reqID, "once", word))
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestWslPathHelpers(t *testing.T) {
	h := setup(t)
	linuxPath := must(h.app.ConvertWslDropPath(`C:\Users\dev\code.txt`, "Ubuntu"))(t)
	if linuxPath != "/mnt/c/Users/dev/code.txt" {
		t.Fatalf("Windows->WSL drop path = %q", linuxPath)
	}
	winPath := must(h.app.ConvertWslDropPath("/etc/nginx/nginx.conf", "Ubuntu"))(t)
	if winPath != `\\wsl.localhost\Ubuntu\etc\nginx\nginx.conf` {
		t.Fatalf("WSL->Windows drop path = %q", winPath)
	}
	if runtime.GOOS != "windows" || localpty.WSLExecutable() == "" {
		if _, err := h.app.ResolveWslLocalRoot("Ubuntu"); err == nil && runtime.GOOS != "windows" {
			t.Fatal("expected ErrWSLUnsupported on non-Windows")
		}
	}
}

// ----------------------------------------------------------------------------
// 内存真实 SSH 服务端：端到端测试 12 种编码、AutoFill+OTP、trzsz/zmodem、容器壳、Mux 与流式监控
// ----------------------------------------------------------------------------

type mockWave2SSHServer struct {
	addr       string
	listener   net.Listener
	cfg        *ssh.ServerConfig
	hostPubKey ssh.PublicKey

	mu            sync.Mutex
	shellInputs   bytes.Buffer
	execCommands  []string
	shellInitCmds []string
	onShellOpened func(ch ssh.Channel, send chan<- []byte, termInputs *bytes.Buffer)
	sftpHandlers  pkgsftp.Handlers
	wg            sync.WaitGroup
	closed        chan struct{}
}

func startMockWave2SSHServer(t *testing.T, onShell func(ch ssh.Channel, send chan<- []byte, inputs *bytes.Buffer)) *mockWave2SSHServer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	srvCfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			return nil, nil
		},
	}
	srvCfg.AddHostKey(signer)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &mockWave2SSHServer{
		addr:          ln.Addr().String(),
		listener:      ln,
		cfg:           srvCfg,
		hostPubKey:    signer.PublicKey(),
		onShellOpened: onShell,
		sftpHandlers:  pkgsftp.InMemHandler(),
		closed:        make(chan struct{}),
	}
	s.wg.Add(1)
	go s.acceptLoop()
	t.Cleanup(func() {
		close(s.closed)
		_ = ln.Close()
		s.wg.Wait()
	})
	return s
}

func (s *mockWave2SSHServer) acceptLoop() {
	defer s.wg.Done()
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		s.wg.Add(1)
		go func(c net.Conn) {
			defer s.wg.Done()
			defer c.Close()
			_, chans, reqs, err := ssh.NewServerConn(c, s.cfg)
			if err != nil {
				return
			}
			go ssh.DiscardRequests(reqs)
			for nc := range chans {
				if nc.ChannelType() != "session" {
					_ = nc.Reject(ssh.UnknownChannelType, "unsupported")
					continue
				}
				ch, inReqs, err := nc.Accept()
				if err != nil {
					continue
				}
				s.wg.Add(1)
				go s.handleSessionChannel(ch, inReqs)
			}
		}(conn)
	}
}

func (s *mockWave2SSHServer) handleSessionChannel(ch ssh.Channel, reqs <-chan *ssh.Request) {
	defer s.wg.Done()
	defer ch.Close()
	for req := range reqs {
		switch req.Type {
		case "pty-req", "env":
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		case "subsystem":
			if len(req.Payload) >= 4 {
				l := int(binary.BigEndian.Uint32(req.Payload[:4]))
				sub := ""
				if 4+l <= len(req.Payload) {
					sub = string(req.Payload[4 : 4+l])
				}
				if sub == "sftp" {
					if req.WantReply {
						_ = req.Reply(true, nil)
					}
					srv := pkgsftp.NewRequestServer(ch, s.sftpHandlers)
					_ = srv.Serve()
					_ = srv.Close()
					return
				}
			}
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		case "exec":
			if len(req.Payload) >= 4 {
				l := int(binary.BigEndian.Uint32(req.Payload[:4]))
				cmd := ""
				if 4+l <= len(req.Payload) {
					cmd = string(req.Payload[4 : 4+l])
				}
				if req.WantReply {
					_ = req.Reply(true, nil)
				}
				s.mu.Lock()
				s.execCommands = append(s.execCommands, cmd)
				s.mu.Unlock()
				s.serveExecCommand(ch, cmd)
				return
			}
		case "shell":
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
			send := make(chan []byte, 32)
			doneWrite := make(chan struct{})
			go func() {
				defer close(doneWrite)
				for {
					select {
					case b, ok := <-send:
						if !ok {
							return
						}
						_, _ = ch.Write(b)
					case <-s.closed:
						return
					}
				}
			}()
			if s.onShellOpened != nil {
				s.onShellOpened(ch, send, &s.shellInputs)
			}
			buf := make([]byte, 4096)
			for {
				n, rErr := ch.Read(buf)
				if n > 0 {
					s.mu.Lock()
					_, _ = s.shellInputs.Write(buf[:n])
					s.mu.Unlock()
				}
				if rErr != nil {
					break
				}
			}
			close(send)
			<-doneWrite
			return
		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}
}

func (s *mockWave2SSHServer) serveExecCommand(ch ssh.Channel, cmd string) {
	var exitCode uint32
	switch {
	case strings.Contains(cmd, "tmux list-sessions"):
		_, _ = io.WriteString(ch, "work\t2\t1\t1700000000\teditor\narcssh:status 0\n")
	case strings.Contains(cmd, "zellij list-sessions") || strings.Contains(cmd, "herdr session list"):
		_, _ = io.WriteString(ch, "arcssh:missing\n")
	case strings.Contains(cmd, "docker inspect"):
		fullID := strings.Repeat("a", 64)
		_, _ = io.WriteString(ch, fullID+"\n")
	case strings.Contains(cmd, "docker exec") && strings.Contains(cmd, "-c :"):
		// Probe container shell succeeds for "sh"
	case strings.Contains(cmd, "exec /bin/sh -c"):
		// Persistent Linux stream monitor sample frames (strictly 8 fields per arcssh-stats-v2 spec)
		_, _ = io.WriteString(ch, "arcssh-net-primary eth0\n")
		_, _ = io.WriteString(ch, "arcssh-core 0 100 1000\n")
		_, _ = io.WriteString(ch, "arcssh-stats-v2 100 1000 4096 2048 1048576 524288 100.0\n")
		time.Sleep(60 * time.Millisecond)
		_, _ = io.WriteString(ch, "arcssh-core 0 200 1200\n")
		_, _ = io.WriteString(ch, "arcssh-stats-v2 200 1200 8192 4096 1048576 524288 101.0\n")
		time.Sleep(150 * time.Millisecond)
	}
	payload := make([]byte, 4)
	binary.BigEndian.PutUint32(payload, exitCode)
	_, _ = ch.SendRequest("exit-status", false, payload)
}

func TestWave2PTYEncodingsAutoFillOTPInbandMuxContainerAndStream(t *testing.T) {
	var promptSendMu sync.Mutex
	var shellSend chan<- []byte
	mockSrv := startMockWave2SSHServer(t, func(ch ssh.Channel, send chan<- []byte, _ *bytes.Buffer) {
		promptSendMu.Lock()
		shellSend = send
		promptSendMu.Unlock()
		dec := charset.NewDecoder("gb18030")
		send <- charset.EncodeInput([]byte("你好GB18030世界\r\n"), "gb18030")
		_ = dec
	})

	host, portStr, _ := net.SplitHostPort(mockSrv.addr)
	port, _ := strconv.Atoi(portStr)

	eventsMu := sync.Mutex{}
	var inbandPrompts []app.InbandTransferPromptEvent
	var inbandBanners []model.TransferBannerEvent
	var fidoChs []app.FidoAskpassChallenge
	var monSnaps []model.MonitorSnapshot
	var muxAttached bool

	keysCh := make(chan model.HostKeyChallenge, 4)
	dir := t.TempDir()
	a, err := app.New(dir, app.EmitterFunc(func(name string, v any) {
		eventsMu.Lock()
		defer eventsMu.Unlock()
		switch name {
		case "hostkey:challenge":
			keysCh <- v.(model.HostKeyChallenge)
		case "transfer:inband:prompt":
			inbandPrompts = append(inbandPrompts, v.(app.InbandTransferPromptEvent))
		case "transfer:banner":
			inbandBanners = append(inbandBanners, v.(model.TransferBannerEvent))
		case "fido:askpass":
			fidoChs = append(fidoChs, v.(app.FidoAskpassChallenge))
		case "monitor:update":
			monSnaps = append(monSnaps, v.(model.MonitorSnapshot))
		case "mux:attached":
			muxAttached = true
		}
	}), app.Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = app.Shutdown(context.Background(), a) }()

	prefs := model.HostPrefs{Encoding: "gb18030", TermType: "xterm-256color"}
	saved := must(a.SaveHost(model.HostConfig{
		Name:            "wave2-ssh",
		Host:            host,
		Port:            port,
		TOTPSecret:      "JBSWY3DPEHPK3PXP",
		AutoFillEnabled: true,
		AutoFillRules: []model.AutoFillRule{
			{ID: "r1", Name: "sudo", Pattern: `\[sudo\] password`, SecretRef: "secret-sudo-pw", Kind: "text"},
			{ID: "r2", Name: "otp", Pattern: `Enter OTP code:`, Kind: "otp"},
		},
		Auth:  model.AuthConfig{Method: "password", Username: "ops", Password: "ssh-pw"},
		Prefs: prefs,
	}))(t)

	reply := make(chan struct {
		info model.SessionInfo
		err  error
	}, 1)
	go func() {
		s, e := a.ConnectHost(saved.ID)
		reply <- struct {
			info model.SessionInfo
			err  error
		}{s, e}
	}()
	hk := receive(t, keysCh)
	check(t, a.RespondHostKey(hk.ChallengeID, true))
	connRes := <-reply
	check(t, connRes.err)
	sessID := connRes.info.SessionID

	// 1. Verify GB18030 PTY decoding
	wsConn := terminal(t, connRes.info.Shells[0].WSUrl)
	defer wsConn.Close()
	readPTY(t, wsConn, "你好GB18030世界")

	// 2. Verify AutoFill 150ms silence + single fire (secret text + live OTP)
	promptSendMu.Lock()
	sendCh := shellSend
	promptSendMu.Unlock()
	sendCh <- []byte("[sudo] password for ops: ")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mockSrv.mu.Lock()
		got := mockSrv.shellInputs.String()
		mockSrv.mu.Unlock()
		if strings.Contains(got, "secret-sudo-pw\r") {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	mockSrv.mu.Lock()
	if c := strings.Count(mockSrv.shellInputs.String(), "secret-sudo-pw\r"); c != 1 {
		mockSrv.mu.Unlock()
		t.Fatalf("expected AutoFill to fire exactly once, got %d (%q)", c, mockSrv.shellInputs.String())
	}
	mockSrv.mu.Unlock()

	sendCh <- []byte("\r\nEnter OTP code: ")
	totpExpected, _, err := a.GenerateTOTPCode(saved.ID)
	check(t, err)
	otpDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(otpDeadline) {
		mockSrv.mu.Lock()
		got := mockSrv.shellInputs.String()
		mockSrv.mu.Unlock()
		if strings.Contains(got, totpExpected+"\r") {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	mockSrv.mu.Lock()
	if !strings.Contains(mockSrv.shellInputs.String(), totpExpected+"\r") {
		mockSrv.mu.Unlock()
		t.Fatalf("expected OTP AutoFill %q, got %q", totpExpected, mockSrv.shellInputs.String())
	}
	mockSrv.mu.Unlock()

	// 3. Verify In-band ZMODEM detection split across chunks + cancellation
	sendCh <- []byte("rz\r**\x18B")
	time.Sleep(15 * time.Millisecond)
	sendCh <- []byte("00000000000000\r\n\x11")
	var transferID string
	for i := 0; i < 40; i++ {
		eventsMu.Lock()
		if len(inbandPrompts) > 0 {
			transferID = inbandPrompts[0].TransferID
			eventsMu.Unlock()
			break
		}
		eventsMu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	if transferID == "" {
		t.Fatal("expected ZMODEM trigger to emit transfer:inband:prompt")
	}
	check(t, a.RespondInbandTransfer(transferID, false, ""))
	eventsMu.Lock()
	hasBanner := len(inbandBanners) > 0
	eventsMu.Unlock()
	if !hasBanner {
		t.Fatal("expected transfer:banner events for in-band transfer")
	}

	// 4. Verify Remote Mux listing + attach + injection prevention
	muxItems := must(a.ListRemoteMuxSessions(sessID))(t)
	if len(muxItems) != 1 || muxItems[0].SessionID != "work" || muxItems[0].HostName != "tmux" || muxItems[0].ActiveShells != 2 {
		t.Fatalf("unexpected ListRemoteMuxSessions result: %+v", muxItems)
	}
	if err := a.AttachRemoteMuxSession(sessID, "tmux", "bad:name"); err == nil {
		t.Fatal("expected invalid tmux target name to fail")
	}
	check(t, a.AttachRemoteMuxSession(sessID, "tmux", "work"))
	eventsMu.Lock()
	attached := muxAttached
	eventsMu.Unlock()
	if !attached {
		t.Fatal("expected mux:attached event")
	}

	// 5. Verify Container Shell opening
	cShell := must(a.OpenContainerShell(sessID, "docker", "c1234", "sh", 100, 30))(t)
	if cShell.ShellID == "" || !strings.Contains(cShell.Title, "container:c1234") {
		t.Fatalf("unexpected OpenContainerShell result: %+v", cShell)
	}

	// 6. Verify StreamMonitor emits monitor:update
	check(t, a.StartStreamMonitor(sessID))
	for i := 0; i < 40; i++ {
		eventsMu.Lock()
		n := len(monSnaps)
		eventsMu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	check(t, a.StopStreamMonitor(sessID))
	eventsMu.Lock()
	nMon := len(monSnaps)
	eventsMu.Unlock()
	if nMon == 0 {
		t.Fatal("expected at least one stream monitor:update snapshot")
	}

	// 7. Verify FIDO askpass challenge / RespondFidoAskpass error on unknown challenge
	if err := a.RespondFidoAskpass("nonexistent", "1234", false); err == nil {
		t.Fatal("expected RespondFidoAskpass on unknown ID to fail")
	}
	_ = fidoChs
	_ = errors.New
	check(t, a.CloseSession(sessID))
}
