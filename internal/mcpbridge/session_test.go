package mcpbridge

import (
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestBridgeSessionIssuanceAnd404OnStaleSession(t *testing.T) {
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

	status := b.Status("", "", false)
	_ = status
	p := e.Policy.Get()
	p.HTTP.Enabled = true
	p.HTTP.Host = "127.0.0.1"
	p.HTTP.Port = 18946
	p.HTTP.Path = "/mcp"
	b.Configure(p)
	status = b.Status("", "", false)
	if !status.HTTPRunning {
		t.Fatalf("HTTP bridge failed to listen: %+v", status)
	}

	// 1. initialize returns a non-empty Mcp-Session-Id.
	req, _ := http.NewRequest("POST", status.HTTPEndpoint, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}`))
	req.Header.Set("Authorization", "Bearer "+status.HTTPToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	sid := resp.Header.Get("Mcp-Session-Id")
	if resp.StatusCode != 200 || sid == "" {
		t.Fatalf("expected 200 and Mcp-Session-Id, got status=%d sid=%q", resp.StatusCode, sid)
	}

	// 2. Subsequent call with active session ID succeeds and echoes Mcp-Session-Id.
	req2, _ := http.NewRequest("POST", status.HTTPEndpoint, strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"ping"}`))
	req2.Header.Set("Authorization", "Bearer "+status.HTTPToken)
	req2.Header.Set("Mcp-Session-Id", sid)
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp2.Body)
	resp2.Body.Close()
	if resp2.StatusCode != 200 || resp2.Header.Get("Mcp-Session-Id") != sid {
		t.Fatalf("active session failed: status=%d sid=%q", resp2.StatusCode, resp2.Header.Get("Mcp-Session-Id"))
	}

	// 3. Stale/unknown session ID returns HTTP 404.
	req3, _ := http.NewRequest("POST", status.HTTPEndpoint, strings.NewReader(`{"jsonrpc":"2.0","id":3,"method":"ping"}`))
	req3.Header.Set("Authorization", "Bearer "+status.HTTPToken)
	req3.Header.Set("Mcp-Session-Id", "stale-session-id-999")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp3.Body)
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for stale session, got %d", resp3.StatusCode)
	}
}
