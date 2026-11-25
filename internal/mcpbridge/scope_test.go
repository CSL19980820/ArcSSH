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
