package mcpbridge

import (
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestHTTPApprovalSession(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	e, err := mcpcore.NewEngine(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := e.Policy.Get()
	p.DefaultAccess = "write"
	if _, err = e.Policy.Save(p); err != nil {
		t.Fatal(err)
	}
	var ran, desktop atomic.Int32
	e.Hosts = func() []model.HostSummary { return []model.HostSummary{{ID: "h", Name: "demo"}} }
	e.Run = func(context.Context, string, mcpcore.Args) (any, error) { ran.Add(1); return "done", nil }
	e.ApprovalHandler = func(context.Context, model.McpApprovalRequest, int) (string, error) {
		desktop.Add(1)
		return "deny", nil
	}
	b, err := New(ctx, dir, e, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := b.ensureToken(); err != nil {
		t.Fatal(err)
	}
	listener, err := b.listen("127.0.0.1:0", "/mcp", true)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.stop()
	post := func(sid, raw string) *http.Response {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, "POST", "http://"+listener.addr+"/mcp", strings.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+b.token)
		req.Header.Set("Accept", "application/json, text/event-stream")
		if sid != "" {
			req.Header.Set("Mcp-Session-Id", sid)
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { r.Body.Close() })
		return r
	}
	newSession := func(caps string) string {
		r := post("", fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":%s}}`, caps))
		sid := r.Header.Get("Mcp-Session-Id")
		if sid == "" {
			t.Fatal("no session")
		}
		return sid
	}
	sid := newSession(`{"elicitation":{"form":{}}}`)
	other := newSession(`{"elicitation":{}}`)
	const call = `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"arcssh_exec","arguments":{"hostId":"h","command":"/opt/start.sh"}}}`
	r := post(sid, call)
	if r.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatal("expected form stream")
	}
	reader := bufio.NewReader(r.Body)
	first, err := reader.ReadString('\n')
	var form struct{ ID, Method string }
	if err != nil || json.Unmarshal([]byte(strings.TrimPrefix(first, "data: ")), &form) != nil || form.Method != "elicitation/create" {
		t.Fatalf("form=%s err=%v", first, err)
	}
	reply := fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"result":{"action":"accept","content":{"execute":true}}}`, form.ID)
	if post(other, reply).StatusCode == 202 || ran.Load() != 0 || desktop.Load() != 0 {
		t.Fatal("approval not isolated")
	}
	if post(sid, reply).StatusCode != 202 {
		t.Fatal("missing acknowledgement")
	}
	data, err := io.ReadAll(reader)
	if err != nil || !strings.Contains(string(data), `"isError":false`) || ran.Load() != 1 || desktop.Load() != 0 {
		t.Fatalf("result=%s err=%v", data, err)
	}
	if post(sid, reply).StatusCode == 202 {
		t.Fatal("accepted replay")
	}
	plain := post(newSession(`{}`), call)
	data, err = io.ReadAll(plain.Body)
	if err != nil || !strings.Contains(string(data), "approval deny") || ran.Load() != 1 || desktop.Load() != 1 {
		t.Fatalf("fallback=%s err=%v", data, err)
	}
	service := strings.Replace(call, "/opt/start.sh", "systemctl restart demo", 1)
	readPrompt := func(session string) (*bufio.Reader, string) {
		t.Helper()
		stream := bufio.NewReader(post(session, service).Body)
		line, err := stream.ReadString('\n')
		var prompt struct{ ID, Method string }
		if err != nil || json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &prompt) != nil || prompt.Method != "elicitation/create" || !strings.Contains(line, "本次会话放行同类命令") {
			t.Fatalf("prompt=%s err=%v", line, err)
		}
		return stream, prompt.ID
	}
	stream, id := readPrompt(sid)
	if post(sid, fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"result":{"action":"accept","content":{"approval":"本次会话放行同类命令"}}}`, id)).StatusCode != 202 {
		t.Fatal("session choice not accepted")
	}
	if _, err = io.ReadAll(stream); err != nil || ran.Load() != 2 {
		t.Fatal(err, ran.Load())
	}
	equiv := post(sid, strings.Replace(service, "restart demo", "restart demo.service", 1))
	if equiv.Header.Get("Content-Type") == "text/event-stream" || ran.Load() != 3 {
		t.Fatal("equivalent service action was not reused")
	}
	waiting, _ := readPrompt(other)
	for _, session := range []string{sid, other} {
		req, err := http.NewRequestWithContext(ctx, http.MethodDelete, "http://"+listener.addr+"/mcp", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+b.token)
		req.Header.Set("Mcp-Session-Id", session)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent || post(session, service).StatusCode != http.StatusNotFound {
			t.Fatal("session was not closed")
		}
	}
	if _, err = io.ReadAll(waiting); err != nil || ran.Load() != 3 {
		t.Fatal(err, ran.Load())
	}
}
func TestPiConversationGrantLifetime(t *testing.T) {
	dir := t.TempDir()
	e, err := mcpcore.NewEngine(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	b, err := New(t.Context(), dir, e, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	lease, err := b.RegisterManagedPiToken()
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	session := func(same, write bool) *mcpcore.CommandSession {
		end := lease.BeginRun(t.Context(), []string{"h"}, write, same)
		defer end()
		b.mu.RLock()
		defer b.mu.RUnlock()
		return b.runs[lease.key].caller.CommandSession
	}
	first := session(false, true)
	if first == nil || first != session(true, true) {
		t.Fatal("lost grant context within a conversation")
	}
	second := session(false, true)
	if second == nil || first == second {
		t.Fatal("grant context crossed conversations")
	}
	if second == session(true, false) || second == session(true, true) {
		t.Fatal("read-only switch retained grant")
	}
}
