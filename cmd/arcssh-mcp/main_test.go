package main

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"arcssh/internal/store"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDualModeOfflineAndFailClosed(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ARCSSH_DATA_DIR", dir)
	t.Setenv("ARCSSH_MCP_BRIDGE_URL", "")
	t.Setenv("ARCSSH_MCP_BRIDGE_TOKEN", "")
	os.Unsetenv("ARCSSH_MCP_BRIDGE_URL")
	os.Unsetenv("ARCSSH_MCP_BRIDGE_TOKEN")

	// Seed a host using store.Open, then close it so the desktop app is offline (no mcp-bridge.json).
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	h, err := st.SaveHost(model.HostConfig{
		Name:         "prod-api",
		Host:         "127.0.0.1",
		Port:         2222,
		Auth:         model.AuthConfig{Method: "password", Username: "ops", Password: "super-secret-value"},
		IsProduction: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	// Write a v3 policy allowing full access with high-risk confirmation.
	policyJSON := `{"version":3,"visibility":"all","defaultAccess":"full","callConfirmation":"high_risk"}`
	if err := os.WriteFile(filepath.Join(dir, "mcp-policy.json"), []byte(policyJSON), 0600); err != nil {
		t.Fatal(err)
	}

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","clientInfo":{"name":"claude-code","version":"1.2.3"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"arcssh_list_hosts","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"arcssh_exec","arguments":{"hostName":"prod-api","command":"rm -rf /tmp/a"}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"arcssh_open_terminal","arguments":{"hostId":"` + h.ID + `"}}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := run(strings.NewReader(input), &out); err != nil {
		t.Fatalf("offline run failed: %v", err)
	}
	lines := bytes.Split(bytes.TrimSpace(out.Bytes()), []byte("\n"))
	if len(lines) != 4 {
		t.Fatalf("expected 4 JSON-RPC responses, got %d:\n%s", len(lines), out.String())
	}
	if !bytes.Contains(lines[0], []byte("2025-11-25")) {
		t.Fatalf("unexpected initialize response: %s", lines[0])
	}
	if !bytes.Contains(lines[1], []byte("prod-api")) || bytes.Contains(lines[1], []byte("super-secret-value")) {
		t.Fatalf("unexpected list_hosts response: %s", lines[1])
	}
	if !bytes.Contains(lines[2], []byte("APPROVAL_DESKTOP_REQUIRED")) {
		t.Fatalf("expected fail-closed desktop approval message, got: %s", lines[2])
	}
	if !bytes.Contains(lines[3], []byte("DESKTOP_REQUIRED")) {
		t.Fatalf("expected desktop required message for open_terminal, got: %s", lines[3])
	}
}

func TestUnavailableBackendKeepsTransportAlive(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ARCSSH_DATA_DIR", dir)
	os.Unsetenv("ARCSSH_MCP_BRIDGE_URL")
	os.Unsetenv("ARCSSH_MCP_BRIDGE_TOKEN")

	// Corrupt vault.json so standalone initialization fails.
	if err := os.WriteFile(filepath.Join(dir, "vault.json"), []byte("{not-json"), 0600); err != nil {
		t.Fatal(err)
	}

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"arcssh_list_hosts","arguments":{}}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := run(strings.NewReader(input), &out); err != nil {
		t.Fatalf("unavailable backend should not exit with error: %v", err)
	}
	lines := bytes.Split(bytes.TrimSpace(out.Bytes()), []byte("\n"))
	if len(lines) != 3 {
		t.Fatalf("expected 3 responses, got %d: %s", len(lines), out.String())
	}
	for i, line := range lines {
		if !json.Valid(line) {
			t.Fatalf("line %d is not valid JSON: %s", i, line)
		}
	}
	if !bytes.Contains(lines[1], []byte("arcssh_sftp_tail")) {
		t.Fatalf("expected tool list even in degraded mode: %s", lines[1])
	}
	if !bytes.Contains(lines[2], []byte("ARCSSH_MCP_UNAVAILABLE")) {
		t.Fatalf("expected actionable diagnostic on tools/call: %s", lines[2])
	}
}

func TestBridgeTransparent404SessionRenewal(t *testing.T) {
	var (
		mu             sync.Mutex
		activeSessions = map[string]bool{}
		seq            int
		initCount      atomic.Int32
	)
	resetSessions := func() {
		mu.Lock()
		clear(activeSessions)
		mu.Unlock()
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/mcp" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer test-bridge-token" {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		_ = json.Unmarshal(body, &req)
		if req.Method == "initialize" {
			initCount.Add(1)
			mu.Lock()
			seq++
			sid := "sess-" + string(rune('0'+seq))
			activeSessions[sid] = true
			mu.Unlock()
			w.Header().Set("Mcp-Session-Id", sid)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": "2025-11-25"},
			})
			return
		}
		sid := r.Header.Get("Mcp-Session-Id")
		if sid != "" {
			mu.Lock()
			ok := activeSessions[sid]
			mu.Unlock()
			if !ok {
				http.Error(w, "Session not found", http.StatusNotFound)
				return
			}
		}
		if req.Method == "notifications/initialized" {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.Header().Set("Mcp-Session-Id", sid)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"result":  map[string]any{"session": sid, "ok": true},
		})
	}))
	defer srv.Close()

	ep := mcpbridge.Endpoint{URL: srv.URL + "/mcp", Token: "test-bridge-token"}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		done <- runExplicitBridge(ctx, ep, inR, outW)
		_ = outW.Close()
	}()

	br := bufio.NewReader(outR)
	writeLine := func(s string) {
		if _, err := io.WriteString(inW, s+"\n"); err != nil {
			t.Fatal(err)
		}
	}
	readLine := func() string {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read reply: %v", err)
		}
		return strings.TrimSpace(line)
	}

	// 1. Initial client handshake creates sess-1.
	writeLine(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","clientInfo":{"name":"cursor","version":"1.0"}}}`)
	initReply := readLine()
	if !strings.Contains(initReply, "2025-11-25") {
		t.Fatalf("unexpected init reply: %s", initReply)
	}

	// 2. Simulate desktop bridge restart / session table wipe -> next request hits 404.
	resetSessions()
	writeLine(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	listReply := readLine()
	if strings.Contains(listReply, "arcssh-bridge-renew") {
		t.Fatalf("internal renewal initialize leaked to client: %s", listReply)
	}
	if !strings.Contains(listReply, `"id":2`) || !strings.Contains(listReply, `"sess-2"`) {
		t.Fatalf("expected transparent renewal to sess-2, got: %s", listReply)
	}
	if initCount.Load() != 2 {
		t.Fatalf("expected exactly 2 initialize calls (client + 1 renewal), got %d", initCount.Load())
	}

	_ = inW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("bridge exited with err: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("bridge did not exit on stdin EOF")
	}
}

func TestStandaloneEngineWiresStartExec(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	h, err := st.SaveHost(model.HostConfig{
		Name: "offline-node",
		Host: "127.0.0.1",
		Port: 2222,
		Auth: model.AuthConfig{Method: "password", Username: "ops", Password: "secret"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "mcp-policy.json"), []byte(`{"version":3,"visibility":"all","defaultAccess":"full","callConfirmation":"high_risk"}`), 0600); err != nil {
		t.Fatal(err)
	}

	se, err := newStandaloneEngine(dir)
	if err != nil {
		t.Fatal(err)
	}
	if se.engine.StartExec == nil {
		t.Fatal("standaloneEngine must wire StartExec for async streaming jobs")
	}
	// Verify high-risk async job still fails closed when desktop approval is absent.
	res := se.handle(context.Background(), []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"arcssh_exec_start","arguments":{"hostId":"`+h.ID+`","command":"rm -rf /tmp/x"}}}`), clientIdentity{})
	encoded, _ := json.Marshal(res)
	if !bytes.Contains(encoded, []byte("APPROVAL_DESKTOP_REQUIRED")) {
		t.Fatalf("expected APPROVAL_DESKTOP_REQUIRED on offline high-risk arcssh_exec_start, got %s", encoded)
	}
	_ = mcpcore.Tools
}

func TestExplicitBridgeSurvivesHTTP401AndFullIdleHandshake(t *testing.T) {
	dir := t.TempDir()
	eng, err := mcpcore.NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	eng.Hosts = func() []model.HostSummary {
		return []model.HostSummary{{ID: "h1", Name: "node-1"}}
	}
	bridge, err := mcpbridge.New(context.Background(), dir, eng, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	lease, err := bridge.RegisterManagedPiToken()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Close)

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		done <- runExplicitBridge(ctx, lease.Endpoint(), inR, outW)
		_ = outW.Close()
	}()

	br := bufio.NewReader(outR)
	writeLine := func(s string) {
		t.Helper()
		if _, err := io.WriteString(inW, s+"\n"); err != nil {
			t.Fatal(err)
		}
	}
	readLine := func() string {
		t.Helper()
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read reply: %v", err)
		}
		return strings.TrimSpace(line)
	}

	// 1. Complete full MCP client discovery handshake while the warm lease is still idle.
	writeLine(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"antigravity-client","version":"1.0"}}}`)
	if reply := readLine(); !strings.Contains(reply, `"arcssh"`) {
		t.Fatalf("unexpected initialize reply: %s", reply)
	}
	writeLine(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	writeLine(`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`)
	if reply := readLine(); !strings.Contains(reply, `"arcssh_ask_user"`) {
		t.Fatalf("expected arcssh_ask_user in tools/list, got: %s", reply)
	}
	writeLine(`{"jsonrpc":"2.0","id":3,"method":"resources/list","params":{}}`)
	if reply := readLine(); !strings.Contains(reply, `"arcssh://hosts"`) {
		t.Fatalf("expected resources/list reply, got: %s", reply)
	}
	writeLine(`{"jsonrpc":"2.0","id":4,"method":"resources/templates/list","params":{}}`)
	if reply := readLine(); !strings.Contains(reply, `"resourceTemplates"`) {
		t.Fatalf("expected resources/templates/list reply, got: %s", reply)
	}

	// 2. An out-of-turn tools/call returns a JSON-RPC error instead of crashing the stdio bridge.
	writeLine(`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"arcssh_list_hosts","arguments":{}}}`)
	if reply := readLine(); !strings.Contains(reply, `"error"`) || !strings.Contains(reply, "HTTP 401") {
		t.Fatalf("expected JSON-RPC 401 error while keeping bridge alive, got: %s", reply)
	}

	// 3. Once the run activates the lease, the exact same persistent stdio transport executes tools normally.
	endRun := lease.BeginRun(context.Background(), []string{"h1"}, false, false)
	defer endRun()
	writeLine(`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"arcssh_list_hosts","arguments":{}}}`)
	if reply := readLine(); !strings.Contains(reply, `node-1`) || !strings.Contains(reply, `"isError":false`) {
		t.Fatalf("expected live tools/call to succeed on same transport, got: %s", reply)
	}

	_ = inW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("explicit bridge exited with error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("explicit bridge did not exit on stdin EOF")
	}
}
