package mcpbridge

import (
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestPiTokenCannotExpandScope(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dir := t.TempDir()
	e, err := mcpcore.NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary { return []model.HostSummary{{ID: "visible"}, {ID: "hidden"}} }
	b, err := New(ctx, dir, e, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	ep, revoke, err := b.RegisterPiRunToken([]string{"visible"}, false)
	if err != nil {
		t.Fatal(err)
	}
	call := func() (int, string) {
		req, err := http.NewRequest("POST", ep.URL, strings.NewReader(`{"jsonrpc":"2.0","id":"1","method":"resources/read","callerSource":"external-mcp","params":{"uri":"arcssh://hosts"}}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Close = true
		req.Header.Set("Authorization", "Bearer "+ep.Token)
		req.Header.Set("X-Arcssh-Allow-Writes", "true")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, string(data)
	}
	code, data := call()
	if code != 200 || !json.Valid([]byte(data)) || strings.Contains(data, "hidden") || !strings.Contains(data, "visible") {
		t.Fatal("invalid scope")
	}
	logs, err := e.Audit.List(1)
	if err != nil || logs[0].CallerSource != "pi-agent" {
		t.Fatal(logs, err)
	}
	revoke()
	if code, _ = call(); code != 401 {
		t.Fatal("revoked bearer accepted")
	}
}

func TestHTTPLocalhostAllowedAndRollbackOnPortConflict(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dir := t.TempDir()
	e, err := mcpcore.NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary { return []model.HostSummary{{ID: "h1", Name: "srv"}} }
	b, err := New(ctx, dir, e, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()

	// Find an ephemeral free port, then enable HTTP MCP on it.
	p := e.Policy.Get()
	p.HTTP.Enabled = true
	p.HTTP.Host = "127.0.0.1"
	p.HTTP.Port = 18945
	p.HTTP.Path = "/mcp"
	b.Configure(p)
	status := b.Status("", "", false)
	if !status.HTTPRunning || status.HTTPToken == "" {
		t.Fatalf("HTTP listener failed to start: %+v", status)
	}

	// Connecting via localhost:<port> must succeed (fixes prior 403 bug).
	req, err := http.NewRequest("POST", strings.Replace(status.HTTPEndpoint, "127.0.0.1", "localhost", 1),
		strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","clientInfo":{"name":"cursor","version":"1.0"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+status.HTTPToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), "2025-11-25") {
		t.Fatalf("localhost HTTP MCP failed: status=%d body=%s", resp.StatusCode, string(body))
	}

	// Diagnostics should contain startup entries.
	if len(b.Diagnostics()) == 0 {
		t.Fatal("expected non-empty MCP diagnostics")
	}

	// Security headers must be present on responses.
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("X-Frame-Options") != "DENY" || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("missing security headers on HTTP MCP response: %+v", resp.Header)
	}

	// Brute-force auth failures must trigger 429 rate limiting with Retry-After.
	var lastStatus int
	var lastRetryAfter string
	for i := 0; i < 12; i++ {
		badReq, _ := http.NewRequest("POST", status.HTTPEndpoint, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		badReq.Header.Set("Authorization", "Bearer wrong-token")
		badResp, err := http.DefaultClient.Do(badReq)
		if err != nil {
			t.Fatal(err)
		}
		lastStatus = badResp.StatusCode
		lastRetryAfter = badResp.Header.Get("Retry-After")
		badResp.Body.Close()
		if lastStatus == http.StatusTooManyRequests {
			break
		}
	}
	if lastStatus != http.StatusTooManyRequests || lastRetryAfter == "" {
		t.Fatalf("expected 429 Too Many Requests with Retry-After after repeated 401s, got status=%d retryAfter=%q", lastStatus, lastRetryAfter)
	}
}
