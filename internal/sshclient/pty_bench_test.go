package sshclient

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

func BenchmarkOSC7Parser(b *testing.B) {
	p := ptyOutput{shell: &Shell{}}
	plain := bytes.Repeat([]byte("2026-12-13 12:00:00 INFO worker handling request id=9876543210 latency=1.2ms\r\n"), 52)
	b.ReportAllocs()
	b.SetBytes(int64(len(plain)))
	b.ResetTimer()
	for b.Loop() {
		p.observe(plain)
	}
}

func BenchmarkOSC7ParserWithANSIAndOSC7(b *testing.B) {
	p := ptyOutput{shell: &Shell{}}
	payload := append(
		bytes.Repeat([]byte("\x1b[32mINFO\x1b[0m service healthy\r\n"), 64),
		[]byte("\x1b]7;file://prod-01/var/log/nginx\a")...,
	)
	b.ReportAllocs()
	b.SetBytes(int64(len(payload)))
	b.ResetTimer()
	for b.Loop() {
		p.observe(payload)
	}
}

func TestOSC7SplitAndCwdDebounceDedup(t *testing.T) {
	var mu sync.Mutex
	var emitted []string
	var lastSession, lastShell string

	p := &ptyOutput{
		shell:     &Shell{},
		sessionID: "sess-1",
		shellID:   "shell-1",
		cwdDelay:  40 * time.Millisecond,
		onCwd: func(sessionID, shellID, cwd string) {
			mu.Lock()
			lastSession = sessionID
			lastShell = shellID
			emitted = append(emitted, cwd)
			mu.Unlock()
		},
	}
	defer p.close()

	// Cross-packet split OSC 7 with percent-encoded spaces and ST terminator (\x1b\\).
	for _, chunk := range []string{"pre\x1b", "]", "7;file://host/opt/my%20app", "\x1b", "\\post"} {
		p.observe([]byte(chunk))
	}
	if p.shell.cwd != "/opt/my app" {
		t.Fatalf("unexpected cwd after split OSC 7: %q", p.shell.cwd)
	}

	// Rapid transitions within debounce window collapse to the latest path.
	p.observe([]byte("\x1b]7;file://host/var/log\a"))
	time.Sleep(10 * time.Millisecond)
	p.observe([]byte("\x1b]7;file://host/etc/nginx\a"))
	time.Sleep(80 * time.Millisecond)

	mu.Lock()
	got := append([]string(nil), emitted...)
	sess, sh := lastSession, lastShell
	mu.Unlock()
	if sess != "sess-1" || sh != "shell-1" {
		t.Fatalf("unexpected callback identifiers: session=%q shell=%q", sess, sh)
	}
	if len(got) != 1 || got[0] != "/etc/nginx" {
		t.Fatalf("expected debounced single emit [/etc/nginx], got %v", got)
	}

	// Duplicate path must not re-emit.
	p.observe([]byte("\x1b]7;file://host/etc/nginx\a"))
	// Round-trip away and back to lastEmitted within debounce cancels pending emit.
	p.observe([]byte("\x1b]7;file://host/tmp\a"))
	time.Sleep(10 * time.Millisecond)
	p.observe([]byte("\x1b]7;file://host/etc/nginx\a"))
	time.Sleep(80 * time.Millisecond)

	mu.Lock()
	countAfterDedup := len(emitted)
	mu.Unlock()
	if countAfterDedup != 1 {
		t.Fatalf("duplicate or round-trip cwd emitted unexpectedly: %v", emitted)
	}

	// Closing stops pending debounce cleanly with no trailing callback.
	p.observe([]byte("\x1b]7;file://host/srv/data\a"))
	p.close()
	time.Sleep(80 * time.Millisecond)
	mu.Lock()
	finalCount := len(emitted)
	mu.Unlock()
	if finalCount != 1 {
		t.Fatalf("callback fired after close: %v", emitted)
	}
}

func TestOutputBufferBackpressureAndCleanClose(t *testing.T) {
	buf := NewOutputBuffer(64)
	payload := bytes.Repeat([]byte("0123456789abcdef"), 32) // 512 bytes

	writeDone := make(chan error, 1)
	go func() {
		for off := 0; off < len(payload); off += 23 {
			end := min(off+23, len(payload))
			if _, err := buf.Write(payload[off:end]); err != nil {
				writeDone <- err
				return
			}
		}
		buf.CloseWrite(nil)
		writeDone <- nil
	}()

	var received bytes.Buffer
	tmp := make([]byte, 19)
	for {
		n, err := buf.Read(tmp)
		if n > 0 {
			received.Write(tmp[:n])
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("unexpected read error: %v", err)
		}
	}
	if err := <-writeDone; err != nil {
		t.Fatalf("unexpected write error: %v", err)
	}
	if !bytes.Equal(received.Bytes(), payload) {
		t.Fatalf("ring buffer data mismatch: got %d bytes, want %d", received.Len(), len(payload))
	}

	// Blocked writer must unblock immediately on Close.
	fullBuf := NewOutputBuffer(32)
	if _, err := fullBuf.Write(make([]byte, 32)); err != nil {
		t.Fatal(err)
	}
	unblocked := make(chan error, 1)
	go func() {
		_, err := fullBuf.Write([]byte("more"))
		unblocked <- err
	}()
	time.Sleep(10 * time.Millisecond)
	_ = fullBuf.Close()
	select {
	case err := <-unblocked:
		if !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("expected ErrClosedPipe, got %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("blocked writer did not unblock on Close")
	}
}

func TestGBKInputReuseEncoder(t *testing.T) {
	var sink bytes.Buffer
	w := newGBKInput(&sink)
	if _, err := w.Write([]byte("你好世界")); err != nil {
		t.Fatalf("valid gbk input failed: %v", err)
	}
	if sink.Len() != 8 {
		t.Fatalf("unexpected gbk byte length: %d", sink.Len())
	}
	if _, err := w.Write([]byte("😀")); !errors.Is(err, ErrInputEncoding) {
		t.Fatalf("expected ErrInputEncoding, got %v", err)
	}
	// Verify zero allocs on repeated ASCII keystrokes once buffer is warm.
	key := []byte("a")
	discard := newGBKInput(io.Discard)
	_, _ = discard.Write(key)
	if allocs := testing.AllocsPerRun(500, func() {
		_, _ = discard.Write(key)
	}); allocs != 0 {
		t.Fatalf("gbkInput allocated %v per keystroke", allocs)
	}
}

func TestKnownHostsCacheConcurrentAndRefresh(t *testing.T) {
	dir := t.TempDir()
	signer1 := testSigner(t)
	signer2 := testSigner(t)
	addr := "127.0.0.1:2222"
	khFile := filepath.Join(dir, "known_hosts")
	if err := os.WriteFile(khFile, []byte(knownhosts.Line([]string{addr}, signer1.PublicKey())+"\n"), 0600); err != nil {
		t.Fatal(err)
	}

	challenges := make(chan model.HostKeyChallenge, 4)
	kh := NewKnownHosts(dir, func(name string, v any) {
		if name == "hostkey:challenge" {
			challenges <- v.(model.HostKeyChallenge)
		}
	})
	cfg := model.HostConfig{Host: "127.0.0.1", Port: 2222}
	remote := &net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 2222}

	// Warm cache and run concurrent RLock verifications.
	cb := kh.callback(context.Background(), cfg, trustExisting)
	if err := cb(addr, remote, signer1.PublicKey()); err != nil {
		t.Fatalf("initial verify failed: %v", err)
	}
	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 50 {
				if err := cb(addr, remote, signer1.PublicKey()); err != nil {
					errCh <- err
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent known_hosts verify failed: %v", err)
	}

	// Trigger mismatch challenge and accept via Respond -> persist must refresh cache immediately.
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- kh.callback(waitCtx, cfg, trustWait)(addr, remote, signer2.PublicKey())
	}()
	ch := <-challenges
	if ch.Status != "mismatch" {
		t.Fatalf("expected mismatch challenge, got %+v", ch)
	}
	if err := kh.Respond(ch.ChallengeID, true); err != nil {
		t.Fatalf("Respond failed: %v", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("wait callback failed after approval: %v", err)
	}
	// Cache must now accept signer2 immediately on RLock path.
	if err := cb(addr, remote, signer2.PublicKey()); err != nil {
		t.Fatalf("refreshed cache rejected newly approved key: %v", err)
	}
}

type mockPTYSize struct {
	cols int
	rows int
}

type mockSSHServer struct {
	listener net.Listener
	signer   ssh.Signer
	mu       sync.Mutex
	ptySizes []mockPTYSize
	conns    []net.Conn
	closed   atomic.Bool
	wg       sync.WaitGroup
}

func startMockSSHServer(t *testing.T) *mockSSHServer {
	t.Helper()
	signer := testSigner(t)
	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &mockSSHServer{listener: ln, signer: signer}
	srv.wg.Add(1)
	go func() {
		defer srv.wg.Done()
		for {
			raw, err := ln.Accept()
			if err != nil {
				return
			}
			srv.mu.Lock()
			srv.conns = append(srv.conns, raw)
			srv.mu.Unlock()
			srv.wg.Add(1)
			go srv.handleConn(raw, cfg)
		}
	}()
	t.Cleanup(func() {
		srv.closed.Store(true)
		_ = ln.Close()
		srv.mu.Lock()
		for _, c := range srv.conns {
			_ = c.Close()
		}
		srv.mu.Unlock()
		srv.wg.Wait()
	})
	return srv
}

func (m *mockSSHServer) handleConn(raw net.Conn, cfg *ssh.ServerConfig) {
	defer m.wg.Done()
	defer raw.Close()
	sconn, chans, reqs, err := ssh.NewServerConn(raw, cfg)
	if err != nil {
		return
	}
	defer sconn.Close()
	go ssh.DiscardRequests(reqs)
	for newCh := range chans {
		if newCh.ChannelType() != "session" {
			_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
			continue
		}
		ch, requests, err := newCh.Accept()
		if err != nil {
			continue
		}
		m.wg.Add(1)
		go func(ch ssh.Channel, requests <-chan *ssh.Request) {
			defer m.wg.Done()
			defer ch.Close()
			for req := range requests {
				switch req.Type {
				case "pty-req":
					if len(req.Payload) >= 4 {
						termLen := int(binary.BigEndian.Uint32(req.Payload[:4]))
						if len(req.Payload) >= 4+termLen+8 {
							cols := int(binary.BigEndian.Uint32(req.Payload[4+termLen : 4+termLen+4]))
							rows := int(binary.BigEndian.Uint32(req.Payload[4+termLen+4 : 4+termLen+8]))
							m.mu.Lock()
							m.ptySizes = append(m.ptySizes, mockPTYSize{cols: cols, rows: rows})
							m.mu.Unlock()
						}
					}
					_ = req.Reply(true, nil)
				case "env", "window-change":
					if req.WantReply {
						_ = req.Reply(true, nil)
					}
				case "shell":
					_ = req.Reply(true, nil)
					_, _ = io.WriteString(ch, "ready\r\n")
				case "exec":
					_ = req.Reply(true, nil)
					var cmd string
					if len(req.Payload) >= 4 {
						n := int(binary.BigEndian.Uint32(req.Payload[:4]))
						if len(req.Payload) >= 4+n {
							cmd = string(req.Payload[4 : 4+n])
						}
					}
					var resp bytes.Buffer
					resp.WriteString("@@os\nNAME=\"MockLinux\"\nVERSION=\"1\"\n@@uname\nLinux x86_64\n@@cwd\n/root\n@@tz\n+0000 UTC\n")
					resp.WriteString("@@uptime\n12345.6 0\n@@cpu\ncpu 100 0 50 850 0 0 0 0\ncpu0 100 0 50 850 0 0 0 0\n")
					resp.WriteString("@@mem\nMemTotal: 1000000 kB\nMemAvailable: 500000 kB\nMemFree: 300000 kB\n")
					resp.WriteString("@@load\n0.25 0.15 0.10 1/100 123\n")
					resp.WriteString("@@net\nInter-| Receive | Transmit\n eth0: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0\n")
					if bytes.Contains([]byte(cmd), []byte("@@disk")) {
						resp.WriteString("@@disk\nFilesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 1000000 400000 600000 40% /\n")
					}
					if bytes.Contains([]byte(cmd), []byte("@@procs")) {
						resp.WriteString("@@procs\n101 root 12.5 3.4 nginx\n")
					}
					_, _ = ch.Write(resp.Bytes())
					_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
					_ = ch.Close()
					return
				default:
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
				}
			}
		}(ch, requests)
	}
}

func TestManagerConnectSizeReconnectAndAsyncCloseNoLeak(t *testing.T) {
	baseline := runtime.NumGoroutine()
	t.Run("size-reconnect-close", func(t *testing.T) {
		srv := startMockSSHServer(t)
		dir := t.TempDir()
		addr := srv.listener.Addr().String()
		if err := os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(knownhosts.Line([]string{addr}, srv.signer.PublicKey())+"\n"), 0600); err != nil {
			t.Fatal(err)
		}

		var statusMu sync.Mutex
		var statuses []model.SessionStatus
		emit := func(name string, v any) {
			if name == "session:status" {
				statusMu.Lock()
				statuses = append(statuses, v.(model.SessionStatus))
				statusMu.Unlock()
			}
		}
		keys := NewKnownHosts(dir, emit)
		dialer := &Dialer{Keys: keys}
		mgr := NewManager(dialer, emit, "ws://127.0.0.1:0", "tok", func(sid, shid string, ts int64) model.ShellInfo {
			return model.ShellInfo{SessionID: sid, ShellID: shid, CreatedAt: ts}
		})
		defer mgr.Shutdown()

		cfg := model.HostConfig{
			ID:   "host-1",
			Name: "Mock",
			Host: "127.0.0.1",
			Port: srv.listener.Addr().(*net.TCPAddr).Port,
			Auth: model.AuthConfig{Username: "root"},
			Prefs: model.HostPrefs{
				TimeoutMs: 5000,
				TermType:  "xterm-256color",
				Encoding:  "utf-8",
			},
		}

		info, err := mgr.ConnectWithSize(cfg, 132, 42)
		if err != nil {
			t.Fatalf("ConnectWithSize failed: %v", err)
		}
		if len(info.Shells) != 1 {
			t.Fatalf("expected 1 initial shell, got %d", len(info.Shells))
		}
		firstShellID := info.Shells[0].ShellID

		if _, err := mgr.OpenShellWithSize(info.SessionID, 140, 50); err != nil {
			t.Fatalf("OpenShellWithSize failed: %v", err)
		}

		// Reconnect in place preserving SessionID.
		statusMu.Lock()
		statuses = nil
		statusMu.Unlock()

		reconnected, err := mgr.ReconnectSession(info.SessionID, cfg, 160, 48)
		if err != nil {
			t.Fatalf("ReconnectSession failed: %v", err)
		}
		if reconnected.SessionID != info.SessionID {
			t.Fatalf("sessionID changed on reconnect: got %q want %q", reconnected.SessionID, info.SessionID)
		}
		if len(reconnected.Shells) != 1 || reconnected.Shells[0].ShellID == firstShellID {
			t.Fatalf("expected fresh primary shell on reconnect: %+v", reconnected.Shells)
		}

		// Old replaced session must NOT emit a spurious "disconnected" status.
		time.Sleep(30 * time.Millisecond)
		statusMu.Lock()
		for _, st := range statuses {
			if st.Status == "disconnected" {
				t.Fatalf("spurious disconnected status emitted during reconnect: %+v", statuses)
			}
		}
		statusMu.Unlock()

		srv.mu.Lock()
		gotSizes := append([]mockPTYSize(nil), srv.ptySizes...)
		srv.mu.Unlock()
		wantSizes := []mockPTYSize{{132, 42}, {140, 50}, {160, 48}}
		if len(gotSizes) != len(wantSizes) {
			t.Fatalf("pty sizes mismatch: got %+v want %+v", gotSizes, wantSizes)
		}
		for i := range wantSizes {
			if gotSizes[i] != wantSizes[i] {
				t.Fatalf("pty size[%d] = %+v want %+v", i, gotSizes[i], wantSizes[i])
			}
		}

		// CloseSession detaches immediately from active list and drains on Shutdown.
		if err := mgr.CloseSession(info.SessionID); err != nil {
			t.Fatalf("CloseSession failed: %v", err)
		}
		if live := mgr.List(); len(live) != 0 {
			t.Fatalf("session still in active list after CloseSession: %+v", live)
		}
	})

	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > baseline && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > baseline {
		buf := make([]byte, 1<<18)
		t.Fatalf("goroutine leak: baseline=%d after=%d\n%s", baseline, n, buf[:runtime.Stack(buf, true)])
	}
}

func TestSetMonitorModeUpgradeForcesProcsSnapshot(t *testing.T) {
	srv := startMockSSHServer(t)
	dir := t.TempDir()
	addr := srv.listener.Addr().String()
	if err := os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(knownhosts.Line([]string{addr}, srv.signer.PublicKey())+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	updates := make(chan model.MonitorSnapshot, 16)
	emit := func(name string, v any) {
		if name == "monitor:update" {
			select {
			case updates <- v.(model.MonitorSnapshot):
			default:
			}
		}
	}
	mgr := NewManager(&Dialer{Keys: NewKnownHosts(dir, emit)}, emit, "ws://127.0.0.1:0", "tok", func(sid, shid string, ts int64) model.ShellInfo {
		return model.ShellInfo{SessionID: sid, ShellID: shid, CreatedAt: ts}
	})
	defer mgr.Shutdown()

	info, err := mgr.Connect(model.HostConfig{
		ID:    "host-mon",
		Name:  "MockMon",
		Host:  "127.0.0.1",
		Port:  srv.listener.Addr().(*net.TCPAddr).Port,
		Auth:  model.AuthConfig{Username: "root"},
		Prefs: model.HostPrefs{TimeoutMs: 5000, TermType: "xterm-256color", Encoding: "utf-8"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := mgr.SetMonitorMode(info.SessionID, 500, false); err != nil {
		t.Fatal(err)
	}
	select {
	case snap := <-updates:
		if len(snap.TopProcs) != 0 {
			t.Fatalf("expected no TopProcs in lightweight mode, got %+v", snap.TopProcs)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for lightweight monitor update")
	}

	// Upgrading includeProcs from false -> true must force Snapshot() to fetch TopProcs
	// instead of serving the cached lightweight snapshot.
	if err := mgr.SetMonitorMode(info.SessionID, 500, true); err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.Session(info.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	snap, err := sess.Snapshot()
	if err != nil {
		t.Fatalf("Snapshot after upgrading monitor mode failed: %v", err)
	}
	if len(snap.TopProcs) != 1 || snap.TopProcs[0].Command != "nginx" {
		t.Fatalf("expected TopProcs after includeProcs upgrade, got %+v", snap.TopProcs)
	}
}
