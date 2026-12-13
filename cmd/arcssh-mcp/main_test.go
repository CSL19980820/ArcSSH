package main

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
		Name: "prod-api",
		Host: "127.0.0.1",
		Port: 2222,
		Auth: model.AuthConfig{Method: "password", Username: "ops", Password: "super-secret-value"},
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
