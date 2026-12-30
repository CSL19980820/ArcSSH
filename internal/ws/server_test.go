package ws

import (
	"arcssh/internal/model"
	"arcssh/internal/sshclient"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

func startTestEndpointServer(t testing.TB, ep ptyEndpoint) (*Server, *httptest.Server, string) {
	t.Helper()
	srv, err := New()
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		srv.wg.Add(1)
		defer srv.wg.Done()
		srv.streamEndpoint(conn, ep)
	}))
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		hs.Close()
	})
	wsURL := "ws" + strings.TrimPrefix(hs.URL, "http")
	return srv, hs, wsURL
}

func newPipeEndpoint(input io.Writer, resize func(cols, rows int) error) (ptyEndpoint, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	out := sshclient.NewOutputBuffer(sshclient.DefaultPTYBufferSize)
	if input == nil {
		input = io.Discard
	}
	if resize == nil {
		resize = func(int, int) error { return nil }
	}
	ep := ptyEndpoint{
		ctx:        ctx,
		input:      input,
		output:     out,
		awaitReady: func() error { return ctx.Err() },
		resize:     resize,
		exit:       func() (int, string) { return 0, "" },
		close: func() {
			cancel()
			_ = out.Close()
		},
	}
	return ep, cancel
}

func startMinimalSSH(t *testing.T) (net.Listener, ssh.Signer) {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)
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
				sc, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				defer sc.Close()
				go ssh.DiscardRequests(reqs)
				for chReq := range chans {
					if chReq.ChannelType() != "session" {
						_ = chReq.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					ch, reqCh, err := chReq.Accept()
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
								_, _ = io.WriteString(ch, "@@os\nNAME=\"Test\"\n@@uname\nLinux x86_64\n@@cwd\n/root\n")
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

func TestServePTYAuthOriginAndDuplicateAttach(t *testing.T) {
	ln, signer := startMinimalSSH(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(knownhosts.Line([]string{ln.Addr().String()}, signer.PublicKey())+"\n"), 0600); err != nil {
		t.Fatal(err)
	}

	srv, err := New()
	if err != nil {
		t.Fatal(err)
	}
	emit := func(string, any) {}
	mgr := sshclient.NewManager(&sshclient.Dialer{Keys: sshclient.NewKnownHosts(dir, emit)}, emit, srv.BaseURL, srv.Token, srv.ShellInfo)
	srv.Sessions = mgr
	srv.Start()
	t.Cleanup(func() {
		mgr.Shutdown()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	})

	info, err := mgr.Connect(model.HostConfig{
		ID:    "h1",
		Name:  "Test",
		Host:  "127.0.0.1",
		Port:  ln.Addr().(*net.TCPAddr).Port,
		Auth:  model.AuthConfig{Username: "root"},
		Prefs: model.HostPrefs{TimeoutMs: 5000, TermType: "xterm-256color", Encoding: "utf-8"},
	})
	if err != nil {
		t.Fatal(err)
	}
	validURL := info.Shells[0].WSUrl

	// 1. Invalid token -> 403 Forbidden.
	u, _ := url.Parse(validURL)
	q := u.Query()
	q.Set("token", "wrong-token")
	u.RawQuery = q.Encode()
	_, resp, err := websocket.DefaultDialer.Dial(u.String(), nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for bad token, got err=%v resp=%v", err, resp)
	}

	// 2. Disallowed Origin -> 403 Forbidden.
	evilHeaders := http.Header{"Origin": {"https://evil.example"}}
	_, resp, err = websocket.DefaultDialer.Dial(validURL, evilHeaders)
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed origin, got err=%v resp=%v", err, resp)
	}

	// 3a. Replaying a scoped shell token against another session or shell -> 403 Forbidden.
	u2, _ := url.Parse(validURL)
	q2 := u2.Query()
	q2.Set("sessionId", "no-such-session")
	u2.RawQuery = q2.Encode()
	_, resp, err = websocket.DefaultDialer.Dial(u2.String(), nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-session token replay, got err=%v resp=%v", err, resp)
	}
	u3, _ := url.Parse(validURL)
	q3 := u3.Query()
	q3.Set("shellId", "other-shell")
	u3.RawQuery = q3.Encode()
	_, resp, err = websocket.DefaultDialer.Dial(u3.String(), nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-shell token replay, got err=%v resp=%v", err, resp)
	}

	// 3b. Unknown session with process fallback token -> 404 Not Found.
	u4, _ := url.Parse(validURL)
	q4 := u4.Query()
	q4.Set("sessionId", "no-such-session")
	q4.Set("token", srv.Token)
	u4.RawQuery = q4.Encode()
	_, resp, err = websocket.DefaultDialer.Dial(u4.String(), nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown session with process token, got err=%v resp=%v", err, resp)
	}

	// 4. Valid localhost Origin attaches cleanly; duplicate attach returns 409 Conflict.
	conn, _, err := websocket.DefaultDialer.Dial(validURL, http.Header{"Origin": {"http://localhost:5173"}})
	if err != nil {
		t.Fatalf("valid WS dial failed: %v", err)
	}
	defer conn.Close()

	_, resp, err = websocket.DefaultDialer.Dial(validURL, nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for duplicate attach, got err=%v resp=%v", err, resp)
	}
}

func TestResizeDoesNotBlockInputAndConflates(t *testing.T) {
	inputCh := make(chan []byte, 8)
	var resizeMu sync.Mutex
	var applied [][2]int
	resizeStarted := make(chan struct{}, 1)
	releaseResize := make(chan struct{})

	ep, _ := newPipeEndpoint(writerFunc(func(p []byte) (int, error) {
		cp := append([]byte(nil), p...)
		inputCh <- cp
		return len(p), nil
	}), func(cols, rows int) error {
		select {
		case resizeStarted <- struct{}{}:
		default:
		}
		<-releaseResize
		resizeMu.Lock()
		applied = append(applied, [2]int{cols, rows})
		resizeMu.Unlock()
		return nil
	})
	_, _, wsURL := startTestEndpointServer(t, ep)

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// First resize blocks inside WindowChange; subsequent 20 resizes must conflate and NEVER block Ctrl+C.
	if err := conn.WriteJSON(map[string]any{"type": "resize", "cols": 90, "rows": 25}); err != nil {
		t.Fatal(err)
	}
	<-resizeStarted

	for i := range 20 {
		if err := conn.WriteJSON(map[string]any{"type": "resize", "cols": 100 + i, "rows": 30 + i}); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte{0x00, 0x03}); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-inputCh:
		if len(got) != 1 || got[0] != 0x03 {
			t.Fatalf("unexpected input bytes: %v", got)
		}
		if elapsed := time.Since(start); elapsed > 50*time.Millisecond {
			t.Fatalf("Ctrl+C was delayed by resize: %v", elapsed)
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("Ctrl+C blocked by stalled WindowChange")
	}

	close(releaseResize)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		resizeMu.Lock()
		n := len(applied)
		last := [2]int{}
		if n > 0 {
			last = applied[n-1]
		}
		resizeMu.Unlock()
		if n >= 2 && last == [2]int{119, 49} {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	resizeMu.Lock()
	gotApplied := append([][2]int(nil), applied...)
	resizeMu.Unlock()
	if len(gotApplied) > 3 {
		t.Fatalf("expected single-slot conflation (<=3 calls), got %d: %v", len(gotApplied), gotApplied)
	}
	if len(gotApplied) == 0 || gotApplied[len(gotApplied)-1] != [2]int{119, 49} {
		t.Fatalf("latest resize (119,49) was lost: %v", gotApplied)
	}
}

func TestFlowControlAckBackpressureAndCompatibility(t *testing.T) {
	t.Run("ack-window-backpressure", func(t *testing.T) {
		ep, _ := newPipeEndpoint(nil, nil)
		_, _, wsURL := startTestEndpointServer(t, ep)
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()

		// Activate strict 512 KiB ACK window and sync via ping/pong before producing.
		sendAck := func(n uint32) {
			var frame [5]byte
			frame[0] = 0x01
			binary.BigEndian.PutUint32(frame[1:], n)
			if err := conn.WriteMessage(websocket.BinaryMessage, frame[:]); err != nil {
				t.Fatal(err)
			}
		}
		sendAck(1)
		if err := conn.WriteJSON(map[string]any{"type": "ping"}); err != nil {
			t.Fatal(err)
		}
		if kind, msg, err := conn.ReadMessage(); err != nil || kind != websocket.TextMessage || !strings.Contains(string(msg), "pong") {
			t.Fatalf("expected pong sync before flow test: kind=%d msg=%q err=%v", kind, msg, err)
		}

		// Dedicated reader goroutine avoids gorilla/websocket fatal read-deadline state.
		recvCh := make(chan int, 256)
		readErrCh := make(chan error, 1)
		go func() {
			defer close(recvCh)
			for {
				kind, msg, err := conn.ReadMessage()
				if err != nil {
					readErrCh <- err
					return
				}
				if kind == websocket.BinaryMessage && len(msg) > 1 && msg[0] == 0x00 {
					recvCh <- len(msg) - 1
				}
			}
		}()

		const total = 1024 * 1024
		go func() {
			chunk := bytes.Repeat([]byte("A"), 32*1024)
			for sent := 0; sent < total; sent += len(chunk) {
				if _, err := ep.output.Write(chunk); err != nil {
					return
				}
			}
			ep.output.CloseWrite(nil)
		}()

		// Read initial window (512 KiB) without sending more ACKs.
		received := 0
		readUntil := func(target int, label string) {
			t.Helper()
			for received < target {
				select {
				case n, ok := <-recvCh:
					if !ok {
						t.Fatalf("%s: stream closed early at %d/%d bytes: %v", label, received, target, <-readErrCh)
					}
					received += n
				case <-time.After(2 * time.Second):
					t.Fatalf("timed out waiting for %s, received=%d", label, received)
				}
			}
		}
		readUntil(wsFlowWindowBytes, "initial window")
		if received != wsFlowWindowBytes {
			t.Fatalf("expected exactly %d bytes before next ACK, got %d", wsFlowWindowBytes, received)
		}

		// Server must pause when credit is exhausted.
		select {
		case n, ok := <-recvCh:
			if !ok {
				t.Fatalf("stream closed during credit pause: %v", <-readErrCh)
			}
			t.Fatalf("server sent %d extra bytes beyond 512 KiB ACK credit window", n)
		case <-time.After(40 * time.Millisecond):
		}

		// Return credit in two steps and drain the rest cleanly.
		sendAck(256 * 1024)
		readUntil(768*1024, "after first ACK")
		sendAck(512 * 1024)
		readUntil(total, "after second ACK")
		if received != total {
			t.Fatalf("received %d bytes, want %d", received, total)
		}
	})

	t.Run("legacy-client-without-ack", func(t *testing.T) {
		ep, _ := newPipeEndpoint(nil, nil)
		_, _, wsURL := startTestEndpointServer(t, ep)
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()

		const total = 1024 * 1024
		go func() {
			chunk := bytes.Repeat([]byte("B"), 32*1024)
			for sent := 0; sent < total; sent += len(chunk) {
				if _, err := ep.output.Write(chunk); err != nil {
					return
				}
			}
			ep.output.CloseWrite(nil)
		}()

		received := 0
		for {
			kind, msg, err := conn.ReadMessage()
			if err != nil {
				break
			}
			if kind == websocket.BinaryMessage && len(msg) > 1 && msg[0] == 0x00 {
				received += len(msg) - 1
			}
			if kind == websocket.TextMessage {
				break
			}
		}
		if received != total {
			t.Fatalf("legacy client received %d bytes, want %d", received, total)
		}
	})
}

func TestOutputPumpLowLatencyAndCoalescing(t *testing.T) {
	ep, _ := newPipeEndpoint(nil, nil)
	_, _, wsURL := startTestEndpointServer(t, ep)
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// Low-frequency burst (>8ms gap) should flush with minimal latency.
	time.Sleep(12 * time.Millisecond)
	t0 := time.Now()
	if _, err := ep.output.Write([]byte("echo")); err != nil {
		t.Fatal(err)
	}
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if string(msg[1:]) != "echo" {
		t.Fatalf("unexpected first message: %q", msg[1:])
	}
	if latency := time.Since(t0); latency > 15*time.Millisecond {
		t.Fatalf("low-frequency output was delayed: %v", latency)
	}

	// High-frequency small bursts should coalesce into far fewer WS frames.
	const lines = 200
	line := []byte("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\r\n")
	go func() {
		for i := range lines {
			if _, err := ep.output.Write(line); err != nil {
				return
			}
			if i%32 == 31 {
				runtime.Gosched()
			}
		}
		ep.output.CloseWrite(nil)
	}()

	frames := 0
	totalBytes := 0
	for {
		kind, msg, err := conn.ReadMessage()
		if err != nil {
			break
		}
		if kind == websocket.BinaryMessage && len(msg) > 1 && msg[0] == 0x00 {
			frames++
			totalBytes += len(msg) - 1
		}
		if kind == websocket.TextMessage {
			break
		}
	}
	if totalBytes != lines*len(line) {
		t.Fatalf("coalesced total bytes = %d, want %d", totalBytes, lines*len(line))
	}
	if frames >= lines/4 {
		t.Fatalf("expected coalescing to compress %d writes into far fewer frames, got %d", lines, frames)
	}
}

func TestSlowConsumerGracefulCloseZeroLeak(t *testing.T) {
	baseline := runtime.NumGoroutine()
	t.Run("slow-consumer", func(t *testing.T) {
		ep, _ := newPipeEndpoint(nil, nil)
		srv, hs, wsURL := startTestEndpointServer(t, ep)
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatal(err)
		}

		// Activate ACK backpressure and never send another ACK while flooding output.
		if err := conn.WriteMessage(websocket.BinaryMessage, []byte{0x01, 0, 0, 0, 1}); err != nil {
			t.Fatal(err)
		}

		producerDone := make(chan error, 1)
		go func() {
			chunk := bytes.Repeat([]byte("X"), 32*1024)
			for {
				if _, err := ep.output.Write(chunk); err != nil {
					producerDone <- err
					return
				}
			}
		}()

		// Let producer fill both the 512 KiB flow window and 512 KiB ring buffer.
		time.Sleep(40 * time.Millisecond)

		// Close client connection cleanly; producer and server stream must exit cleanly.
		_ = conn.Close()
		select {
		case err := <-producerDone:
			if !errors.Is(err, io.ErrClosedPipe) {
				t.Fatalf("expected ErrClosedPipe for producer, got %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("producer blocked after slow consumer disconnect")
		}

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			t.Fatalf("server shutdown failed: %v", err)
		}
		hs.Close()
	})

	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > baseline && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > baseline {
		buf := make([]byte, 1<<18)
		t.Fatalf("goroutine leak after slow consumer close: baseline=%d after=%d\n%s", baseline, n, buf[:runtime.Stack(buf, true)])
	}
}

func TestPTYInputLatencyP99(t *testing.T) {
	ackCh := make(chan struct{}, 1)
	ep, _ := newPipeEndpoint(writerFunc(func(p []byte) (int, error) {
		ackCh <- struct{}{}
		return len(p), nil
	}), nil)
	_, _, wsURL := startTestEndpointServer(t, ep)
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// Warm up connection.
	key := []byte{0x00, 'a'}
	for range 20 {
		if err := conn.WriteMessage(websocket.BinaryMessage, key); err != nil {
			t.Fatal(err)
		}
		<-ackCh
	}

	const samples = 500
	now := newInputClock()
	latencies := make([]time.Duration, samples)
	var reference [samples]time.Duration
	for i := range samples {
		start := now()
		var t0 time.Time
		if runtime.GOOS == "windows" {
			t0 = time.Now()
		}
		if err := conn.WriteMessage(websocket.BinaryMessage, key); err != nil {
			t.Fatal(err)
		}
		<-ackCh
		if runtime.GOOS == "windows" {
			reference[i] = time.Since(t0)
		}
		latencies[i] = now() - start
	}
	if runtime.GOOS == "windows" {
		slices.Sort(reference[:])
		zeros, _ := slices.BinarySearch(reference[:], time.Nanosecond)
		t.Logf("Windows time.Since reference P50=%v P95=%v P99=%v zeros=%d/%d",
			reference[samples/2], reference[samples*95/100], reference[samples*99/100], zeros, samples)
	}
	slices.Sort(latencies)
	p99 := latencies[samples*99/100]
	t.Logf("PTY input latency P50=%v P95=%v P99=%v", latencies[samples/2], latencies[samples*95/100], p99)
	if p99 > time.Millisecond {
		t.Fatalf("PTY input P99 latency %v exceeded 1ms target", p99)
	}
}

func TestPTYInputFrames(t *testing.T) {
	input := make(chan []byte, 1)
	ep, cancel := newPipeEndpoint(writerFunc(func(p []byte) (int, error) {
		input <- bytes.Clone(p)
		return len(p), nil
	}), nil)
	defer cancel()
	_, _, url := startTestEndpointServer(t, ep)
	dialer := websocket.Dialer{WriteBufferSize: 128}
	conn, _, err := dialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// A paste may span several WebSocket fragments. Deliver it once, with
	// no bytes left over when the next small message arrives.
	for _, data := range [][]byte{[]byte("x"), bytes.Repeat([]byte("中文"), 9000), {0x03}, {}, []byte("done\r")} {
		if err := conn.WriteMessage(websocket.BinaryMessage, append([]byte{0}, data...)); err != nil {
			t.Fatal(err)
		}
		select {
		case got := <-input:
			if !bytes.Equal(got, data) {
				t.Fatalf("input mismatch, got %d bytes, want %d", len(got), len(data))
			}
		case <-time.After(2 * time.Second):
			t.Fatal("input not received")
		}
	}
}

func TestPTYInputRejectsIncompleteFrame(t *testing.T) {
	written := make(chan struct{}, 1)
	ep, cancel := newPipeEndpoint(writerFunc(func(p []byte) (int, error) {
		written <- struct{}{}
		return len(p), nil
	}), nil)
	defer cancel()
	_, _, url := startTestEndpointServer(t, ep)
	dialer := websocket.Dialer{WriteBufferSize: 128}
	conn, _, err := dialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	writer, err := conn.NextWriter(websocket.BinaryMessage)
	if err != nil {
		t.Fatal(err)
	}
	// Disconnect after several fragments but before the end of the message.
	if _, err := writer.Write(make([]byte, 16<<10)); err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	select {
	case <-ep.ctx.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("input stream not closed")
	}
	select {
	case <-written:
		t.Fatal("incomplete command delivered")
	default:
	}
}

func BenchmarkPTYInputFrames(b *testing.B) {
	for _, tc := range []struct {
		name string
		size int
	}{{"Key", 1}, {"Paste4K", 4 << 10}, {"Paste64K", 64 << 10}} {
		b.Run(tc.name, func(b *testing.B) {
			ack := make(chan int, 1)
			ep, cancel := newPipeEndpoint(writerFunc(func(p []byte) (int, error) {
				ack <- len(p)
				return len(p), nil
			}), nil)
			defer cancel()
			_, _, url := startTestEndpointServer(b, ep)
			conn, _, err := websocket.DefaultDialer.Dial(url, nil)
			if err != nil {
				b.Fatal(err)
			}
			defer conn.Close()
			payload := bytes.Repeat([]byte{'x'}, tc.size+1)
			payload[0] = 0
			b.ReportAllocs()
			b.SetBytes(int64(tc.size))
			for b.Loop() {
				if err := conn.WriteMessage(websocket.BinaryMessage, payload); err != nil {
					b.Fatal(err)
				}
				select {
				case size := <-ack:
					if size != tc.size {
						b.Fatalf("received %d bytes, want %d", size, tc.size)
					}
				case <-ep.ctx.Done():
					b.Fatal("input stream closed")
				}
			}
		})
	}
}

func BenchmarkPTYOutputPump(b *testing.B) {
	ep, _ := newPipeEndpoint(nil, nil)
	_, _, wsURL := startTestEndpointServer(b, ep)
	dialer := websocket.Dialer{
		ReadBufferSize:  64 * 1024,
		WriteBufferSize: 16 * 1024,
	}
	conn, _, err := dialer.Dial(wsURL, nil)
	if err != nil {
		b.Fatal(err)
	}
	defer conn.Close()

	const chunkSize = 64 * 1024
	const batchChunks = 16 // 1 MiB per iteration
	const bytesPerIter = chunkSize * batchChunks
	payload := bytes.Repeat([]byte("0123456789abcdef"), chunkSize/16)

	var ackFrame [5]byte
	ackFrame[0] = 0x01
	binary.BigEndian.PutUint32(ackFrame[1:], 1)
	if err := conn.WriteMessage(websocket.BinaryMessage, ackFrame[:]); err != nil {
		b.Fatal(err)
	}

	b.ReportAllocs()
	b.SetBytes(bytesPerIter)
	b.ResetTimer()

	for b.Loop() {
		errCh := make(chan error, 1)
		go func() {
			for range batchChunks {
				if _, err := ep.output.Write(payload); err != nil {
					errCh <- err
					return
				}
			}
			errCh <- nil
		}()

		got := 0
		unacked := 0
		for got < bytesPerIter {
			_, msg, err := conn.ReadMessage()
			if err != nil {
				b.Fatal(err)
			}
			n := len(msg) - 1
			got += n
			unacked += n
			if unacked >= 256*1024 || got == bytesPerIter {
				binary.BigEndian.PutUint32(ackFrame[1:], uint32(unacked))
				if err := conn.WriteMessage(websocket.BinaryMessage, ackFrame[:]); err != nil {
					b.Fatal(err)
				}
				unacked = 0
			}
		}
		if err := <-errCh; err != nil {
			b.Fatal(err)
		}
	}
	b.StopTimer()
}

func BenchmarkPTYInputLatency(b *testing.B) {
	ackCh := make(chan struct{}, 1)
	ep, _ := newPipeEndpoint(writerFunc(func(p []byte) (int, error) {
		ackCh <- struct{}{}
		return len(p), nil
	}), nil)
	_, _, wsURL := startTestEndpointServer(b, ep)
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		b.Fatal(err)
	}
	defer conn.Close()

	key := []byte{0x00, 'x'}
	latencies := make([]time.Duration, 0, b.N)
	now := newInputClock()
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		t0 := now()
		if err := conn.WriteMessage(websocket.BinaryMessage, key); err != nil {
			b.Fatal(err)
		}
		<-ackCh
		latencies = append(latencies, now()-t0)
	}
	b.StopTimer()
	if len(latencies) > 0 {
		slices.Sort(latencies)
		p99 := latencies[(len(latencies)-1)*99/100]
		b.ReportMetric(float64(p99.Microseconds()), "p99_us")
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }
