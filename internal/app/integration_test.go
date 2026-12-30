package app_test

import (
	"arcssh/internal/app"
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

type harness struct {
	app      *app.App
	demo     *demo.Server
	dir      string
	keys     chan model.HostKeyChallenge
	monitors chan model.MonitorSnapshot
	progress chan model.TransferProgress
}

func setup(t *testing.T) *harness {
	t.Helper()
	return setupWithProgress(t, nil)
}

func setupWithProgress(t *testing.T, hook func(model.TransferProgress)) *harness {
	t.Helper()
	h := &harness{dir: t.TempDir(), keys: make(chan model.HostKeyChallenge, 16), monitors: make(chan model.MonitorSnapshot, 64), progress: make(chan model.TransferProgress, 128)}
	h.demo = must(demo.Start(t.TempDir()))(t)
	t.Cleanup(func() { check(t, h.demo.Close()) })
	h.app = must(app.New(h.dir, app.EmitterFunc(func(name string, value any) {
		switch name {
		case "hostkey:challenge":
			h.keys <- value.(model.HostKeyChallenge)
		case "monitor:update":
			select {
			case h.monitors <- value.(model.MonitorSnapshot):
			default:
			}
		case "sftp:progress":
			if hook != nil {
				hook(value.(model.TransferProgress))
			}
			select {
			case h.progress <- value.(model.TransferProgress):
			default:
			}
		}
	}), app.Dialogs{SelectDownload: func(name string) (string, error) { return filepath.Join(h.dir, name), nil }}))(t)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		check(t, app.Shutdown(ctx, h.app))
	})
	return h
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func must[T any](result T, err error) func(*testing.T) T {
	return func(t *testing.T) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
}

func receive[T any](t *testing.T, c <-chan T) T {
	t.Helper()
	select {
	case value := <-c:
		return value
	case <-time.After(5 * time.Second):
		t.Fatal("event not received")
	}
	var zero T
	return zero
}

func TestEndToEndNoGoroutineLeak(t *testing.T) {
	baseline := runtime.NumGoroutine()
	t.Run("connect, PTY WebSocket, SFTP, monitor and teardown", func(t *testing.T) {
		h := setup(t)
		cfg := h.demo.Host("生产-API-01", "")
		cfg.Prefs.KeepaliveMs = 25
		cfg.Prefs.Encoding = "gbk"
		saved := must(h.app.SaveHost(cfg))(t)
		pending := must(h.app.TestConnection(cfg))(t)
		if pending.HostKeyPending == nil || pending.HostKeyPending.Status != "unknown" || pending.OK {
			t.Fatalf("expected unknown key challenge: %+v", pending)
		}
		emitted := receive(t, h.keys)
		if emitted != *pending.HostKeyPending {
			t.Fatal("emitted challenge did not match returned challenge")
		}
		check(t, h.app.RespondHostKey(emitted.ChallengeID, false))
		if _, err := os.Stat(filepath.Join(h.dir, "known_hosts")); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("rejected key persisted", err)
		}

		type connResult struct {
			info model.SessionInfo
			err  error
		}
		for i := range 3 {
			reply := make(chan connResult, 1)
			go func() { info, err := h.app.ConnectHost(saved.ID); reply <- connResult{info, err} }()
			if i == 0 {
				challenge := receive(t, h.keys)
				check(t, h.app.RespondHostKey(challenge.ChallengeID, true))
			}
			connected := receive(t, reply)
			check(t, connected.err)
			info := connected.info
			if info.Status != "connected" || len(info.Shells) != 1 {
				t.Fatal("missing session metadata or initial shell")
			}
			second := must(h.app.OpenShell(info.SessionID))(t)
			testInvalidToken(t, second.WSUrl)
			firstWS := terminal(t, info.Shells[0].WSUrl)
			secondWS := terminal(t, second.WSUrl)
			readPTY(t, firstWS, "Welcome to Rocky Linux")
			readPTY(t, secondWS, "Welcome to Rocky Linux")
			check(t, firstWS.WriteJSON(map[string]any{"type": "resize", "cols": 120, "rows": 36}))
			check(t, firstWS.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("😀")...)))
			if frame := readControl(t, firstWS, "error"); frame.Message == "" {
				t.Fatal("missing input encoding error detail")
			}
			check(t, firstWS.WriteJSON(map[string]any{"type": "ping"}))
			readControl(t, firstWS, "pong")
			check(t, firstWS.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("cd logs\rpwd\r")...)))
			readPTY(t, firstWS, demo.Home+"/logs\r\n")
			if got := must(h.app.GetShellCwd(info.SessionID, info.Shells[0].ShellID))(t); got != demo.Home+"/logs" {
				t.Fatalf("tracked shell CWD = %q", got)
			}
			check(t, secondWS.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("echo 第二个终端\rexit\r")...)))
			readPTY(t, secondWS, "\r\n第二个终端\r\n")
			if frame := readControl(t, secondWS, "exit"); frame.Code != 0 || frame.Reason != "" {
				t.Fatalf("shell exit: %+v", frame)
			}
			live := must(h.app.ListSessions())(t)
			if len(live) != 1 || live[0].Encoding != cfg.Prefs.Encoding {
				t.Fatal("saved session lost its configured encoding")
			}
			if len(live) != 1 || live[0].OSName != "Rocky Linux" || live[0].InitialCwd != demo.Home || len(live[0].Shells) != 1 || live[0].Shells[0].ShellID != info.Shells[0].ShellID {
				t.Fatal("exited shell is still listed")
			}
			check(t, h.app.CloseShell(info.SessionID, second.ShellID))

			entries := must(h.app.SftpList(info.SessionID, demo.Home, false))(t)
			var symlink bool
			for _, entry := range entries {
				if entry.Name == ".env.example" {
					t.Fatal("hidden file returned")
				}
				if entry.Name == "bin" {
					symlink = entry.IsSymlink && entry.IsDir && entry.LinkTarget == "usr/bin"
				}
			}
			if !symlink {
				t.Fatalf("demo symlink missing: %+v", entries)
			}
			if i == 0 {
				exerciseFiles(t, h, info.SessionID)
			}

			check(t, h.app.StartMonitor(info.SessionID, 30))
			var snap model.MonitorSnapshot
			for {
				snap = receive(t, h.monitors)
				if snap.SessionID == info.SessionID && snap.CPUTotalPercent > 0 {
					break
				}
			}
			if snap.OSName != "Rocky Linux" || len(snap.CPUCores) != 4 || snap.NetRxBytesPerSec <= 0 || len(snap.Disks) != 2 {
				t.Fatalf("incomplete telemetry: %+v", snap)
			}
			must(h.app.GetMonitorSnapshot(info.SessionID))(t)
			check(t, h.app.CloseSession(info.SessionID))
			if len(must(h.app.ListSessions())(t)) != 0 {
				t.Fatal("session still listed after close")
			}
			firstWS.Close()
			secondWS.Close()
		}
		result := must(h.app.ProbeHostsOnce([]string{saved.ID, "missing"}, true))(t)
		if !result[0].Reachable || result[0].Metrics == nil || result[0].Metrics.CPUPercent <= 0 || result[1].Error == "" {
			t.Fatalf("unexpected probe results: %+v", result)
		}
		check(t, h.app.StartHostProbing([]string{saved.ID}, true))
		check(t, h.app.StopHostProbing())
		view := must(h.app.GetHostForEdit(saved.ID))(t)
		if view.UseCount != 3 || view.LastConnectedAt == 0 {
			t.Fatal("connection usage did not persist")
		}
	})
	until := time.Now().Add(3 * time.Second)
	for runtime.NumGoroutine() > baseline && time.Now().Before(until) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > baseline {
		stack := make([]byte, 1<<20)
		t.Fatalf("goroutine leak: baseline=%d after=%d\n%s", baseline, n, stack[:runtime.Stack(stack, true)])
	}
	t.Logf("goroutines before=%d after=%d", baseline, runtime.NumGoroutine())
}

func exerciseFiles(t *testing.T, h *harness, id string) {
	t.Helper()
	dir := demo.Home + "/transfer"
	check(t, h.app.SftpMkdir(id, dir))
	target := dir + "/uploaded.txt"
	data := base64.StdEncoding.EncodeToString([]byte("传入的内容\n"))
	if path := must(h.app.SftpUploadBytes(id, target, data))(t); path != target {
		t.Fatalf("upload returned %s", path)
	}
	progress := receive(t, h.progress)
	if progress.Status != "running" || progress.TransferID == "" {
		t.Fatalf("first transfer event: %+v", progress)
	}
	check(t, h.app.SftpWriteText(id, target, "编辑后的内容"))
	if got := must(h.app.SftpReadText(id, target))(t); got != "编辑后的内容" {
		t.Fatal("text edit failed")
	}
	if err := h.app.SftpWriteText(id, target, strings.Repeat("a", 5*1024*1024+1)); err == nil {
		t.Fatal("oversized editor write accepted")
	}
	local := must(h.app.SftpDownloadDialog(id, target))(t)
	if downloaded := must(os.ReadFile(local))(t); string(downloaded) != "编辑后的内容" {
		t.Fatal("download did not preserve content")
	}
	source := filepath.Join(t.TempDir(), "source.txt")
	check(t, os.WriteFile(source, bytes.Repeat([]byte("x"), 65537), 0600))
	paths := must(h.app.SftpUploadPaths(id, dir, []string{source}))(t)
	if len(paths) != 1 || paths[0] != dir+"/source.txt" {
		t.Fatalf("unexpected uploaded paths %v", paths)
	}
	check(t, h.app.SftpCreateFile(id, dir+"/empty"))
	check(t, h.app.SftpRename(id, dir+"/empty", dir+"/empty.txt"))
	check(t, h.app.SftpChmod(id, dir+"/empty.txt", "0640"))
	for _, entry := range must(h.app.SftpList(id, dir, true))(t) {
		if entry.Name == "empty.txt" && entry.PermOctal != "0640" {
			t.Fatalf("chmod did not apply: %+v", entry)
		}
	}
	check(t, h.app.SftpDelete(id, dir))
}

func terminal(t *testing.T, endpoint string) *websocket.Conn {
	t.Helper()
	ws, resp, err := websocket.DefaultDialer.Dial(endpoint, nil)
	if err != nil {
		if resp != nil {
			resp.Body.Close()
		}
		t.Fatal("dial terminal:", err)
	}
	t.Cleanup(func() { ws.Close() })
	check(t, ws.SetReadDeadline(time.Now().Add(15*time.Second)))
	return ws
}

func testInvalidToken(t *testing.T, endpoint string) {
	t.Helper()
	u := must(url.Parse(endpoint))(t)
	q := u.Query()
	q.Set("token", "invalid")
	u.RawQuery = q.Encode()
	conn, resp, err := websocket.DefaultDialer.Dial(u.String(), nil)
	if conn != nil {
		conn.Close()
	}
	if resp != nil {
		defer resp.Body.Close()
	}
	if err == nil || resp == nil || resp.StatusCode != 403 {
		t.Fatal("invalid token was not rejected", err)
	}
}

func readPTY(t *testing.T, ws *websocket.Conn, want string) {
	t.Helper()
	var collected []byte
	for !bytes.Contains(collected, []byte(want)) {
		kind, data, err := ws.ReadMessage()
		check(t, err)
		if kind != websocket.BinaryMessage || len(data) == 0 || data[0] != 0 {
			t.Fatalf("invalid PTY frame %d %q", kind, data)
		}
		collected = append(collected, data[1:]...)
	}
}

type control struct {
	Type    string
	Code    int
	Reason  string
	Message string
}

func readControl(t *testing.T, ws *websocket.Conn, want string) control {
	t.Helper()
	for {
		kind, data, err := ws.ReadMessage()
		check(t, err)
		if kind == websocket.BinaryMessage {
			continue
		}
		var frame control
		check(t, json.Unmarshal(data, &frame))
		if frame.Type != want {
			t.Fatalf("want %q control frame, received %+v", want, frame)
		}
		return frame
	}
}

func TestKnownHostMismatchAndMultiHop(t *testing.T) {
	h := setup(t)
	cfg := h.demo.Host("target", "")
	_, key, err := ed25519.GenerateKey(rand.Reader)
	check(t, err)
	previous := must(ssh.NewSignerFromKey(key))(t).PublicKey()
	address := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	otherKey := must(ecdsa.GenerateKey(elliptic.P256(), rand.Reader))(t)
	other := must(ssh.NewSignerFromKey(otherKey))(t).PublicKey()
	knownFile := filepath.Join(h.dir, "known_hosts")
	check(t, os.WriteFile(knownFile, []byte(knownhosts.Line([]string{address}, previous)+"\n"+knownhosts.Line([]string{address}, other)+"\n"), 0600))
	result := must(h.app.TestConnection(cfg))(t)
	pending := result.HostKeyPending
	if pending == nil || pending.Status != "mismatch" || pending.PreviousFingerprint != ssh.FingerprintSHA256(previous) {
		t.Fatalf("expected prior fingerprint in mismatch: %+v", pending)
	}
	receive(t, h.keys)
	check(t, h.app.RespondHostKey(pending.ChallengeID, true))
	verify := must(knownhosts.New(knownFile))(t)
	check(t, verify(address, &net.TCPAddr{IP: net.ParseIP(cfg.Host), Port: cfg.Port}, other))
	if result := must(h.app.TestConnection(cfg))(t); !result.OK || result.HostKeyPending != nil {
		t.Fatalf("host key replacement failed: %+v", result)
	}
	first := must(h.app.SaveHost(h.demo.Host("first", "")))(t)
	secondCfg := h.demo.Host("second", "")
	secondCfg.Jump = model.JumpConfig{Enabled: true, HostID: first.ID}
	second := must(h.app.SaveHost(secondCfg))(t)
	cfg.Jump = model.JumpConfig{Enabled: true, HostID: second.ID}
	target := must(h.app.SaveHost(cfg))(t)
	session := must(h.app.ConnectHost(target.ID))(t)
	check(t, h.app.CloseSession(session.SessionID))
	firstCfg := must(h.app.GetHostForEdit(first.ID))(t)
	firstCfg.Jump = model.JumpConfig{Enabled: true, HostID: target.ID}
	must(h.app.SaveHost(firstCfg))(t)
	if _, err := h.app.ConnectHost(target.ID); err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatal("cycle was not detected", err)
	}
}

func TestTransferCancellation(t *testing.T) {
	fixture := must(demo.Start(t.TempDir()))(t)
	defer func() { check(t, fixture.Close()) }()
	var backend *app.App
	var cancelErr error
	var final model.TransferProgress
	backend = must(app.New(t.TempDir(), app.EmitterFunc(func(name string, value any) {
		if name == "sftp:progress" {
			progress := value.(model.TransferProgress)
			if progress.Status == "running" && progress.BytesDone > 0 {
				cancelErr = backend.SftpCancelTransfer(progress.TransferID)
			}
			final = progress
		}
	}), app.Dialogs{}))(t)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		check(t, app.Shutdown(ctx, backend))
	}()
	cfg := fixture.Host("target", "")
	pending := must(backend.TestConnection(cfg))(t).HostKeyPending
	check(t, backend.RespondHostKey(pending.ChallengeID, true))
	saved := must(backend.SaveHost(cfg))(t)
	session := must(backend.ConnectHost(saved.ID))(t)
	target := demo.Home + "/README.md"
	original := must(backend.SftpReadText(session.SessionID, target))(t)
	_, err := backend.SftpUploadBytes(session.SessionID, target, base64.StdEncoding.EncodeToString(make([]byte, 256*1024)))
	if !errors.Is(err, context.Canceled) || final.Status != "cancelled" || final.BytesDone == 0 {
		t.Fatalf("expected active transfer cancellation: %v %+v", err, final)
	}
	check(t, cancelErr)
	if got := must(backend.SftpReadText(session.SessionID, target))(t); got != original {
		t.Fatal("cancelled transfer replaced existing file")
	}
	for _, entry := range must(backend.SftpList(session.SessionID, demo.Home, true))(t) {
		if strings.HasPrefix(entry.Name, ".arcssh-") {
			t.Fatal(fmt.Sprintf("temporary upload left behind: %s", entry.Name))
		}
	}
}

func TestPrivateKeyLoadFailureSurvivesAuthFallback(t *testing.T) {
	h := setup(t)
	cfg := h.demo.Host("password fallback", "")
	cfg.Auth.PrivateKeyPem = "invalid PEM"
	cfg.Auth.AuthOrder = []string{"key", "password"}
	pending := must(h.app.TestConnection(cfg))(t).HostKeyPending
	check(t, h.app.RespondHostKey(pending.ChallengeID, true))
	if result := must(h.app.TestConnection(cfg))(t); !result.OK || result.Error != "" {
		t.Fatalf("password fallback: %+v", result)
	}
	cfg.Auth.Password = "invalid password"
	if result := must(h.app.TestConnection(cfg))(t); result.OK || !strings.Contains(result.Error, "load SSH private key") || !strings.Contains(result.Error, "unable to authenticate") {
		t.Fatalf("missing final authentication errors: %+v", result)
	}
}
