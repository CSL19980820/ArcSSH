package piagent

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMockPersistentACPHelper(t *testing.T) {
	if os.Getenv("MOCK_PERSIST_ACP_MODE") != "1" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	write := func(v any) {
		b, _ := json.Marshal(v)
		fmt.Println(string(b))
	}
	sessSeq := 0
	turnSeq := 0
	pid := os.Getpid()
	for scanner.Scan() {
		var req struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Method  string          `json:"method"`
			Params  json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": 1, "agentInfo": map[string]any{"name": "mock-persist-acp"}},
			})
		case "session/new":
			sessSeq++
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": fmt.Sprintf("persist-sess-%d", sessSeq),
					"configOptions": []map[string]any{
						{
							"id":           "model",
							"category":     "model",
							"currentValue": "fast-model-1",
							"options": []map[string]any{
								{"value": "fast-model-1", "name": "Fast Model 1"},
								{"value": "fast-model-2", "name": "Fast Model 2"},
							},
						},
					},
				},
			})
		case "session/set_config_option":
			write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
		case "session/prompt":
			turnSeq++
			var p struct {
				SessionID string `json:"sessionId"`
				Prompt    []struct {
					Text string `json:"text"`
				} `json:"prompt"`
			}
			_ = json.Unmarshal(req.Params, &p)
			promptText := ""
			if len(p.Prompt) > 0 {
				promptText = p.Prompt[0].Text
			}
			isCont := strings.Contains(promptText, "本轮语言与主机范围提醒") || strings.Contains(promptText, "Turn Scope & Locale Reminder")
			reply := fmt.Sprintf("pid=%d|sess=%s|turn=%d|cont=%v", pid, p.SessionID, turnSeq, isCont)
			// Emit small deltas to exercise deltaCoalescer batching + ordering.
			for _, ch := range reply {
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"text":          string(ch),
						},
					},
				})
			}
			write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
		}
	}
	os.Exit(0)
}

func TestWarmACPWorkerReusesProcessAndNativeSession(t *testing.T) {
	dir := t.TempDir()
	engine, err := mcpcore.NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	engine.Hosts = func() []model.HostSummary {
		return []model.HostSummary{{ID: "h1", Name: "node-1"}}
	}
	bridge, err := mcpbridge.New(context.Background(), dir, engine, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	doneCh := make(chan model.PiRunEvent, 8)
	rt := New(context.Background(), dir, bridge, func(topic string, payload any) {
		if topic != "pi:event" {
			return
		}
		ev := payload.(model.PiRunEvent)
		if ev.Type == "agent_end" || ev.Type == "error" {
			doneCh <- ev
		}
	})
	t.Cleanup(rt.Wait)

	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "persist-acp",
		Name:     "Persist ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockPersistentACPHelper$"},
		Env:      map[string]string{"MOCK_PERSIST_ACP_MODE": "1"},
		Enabled:  true,
	}); err != nil {
		t.Fatal(err)
	}

	// Warmup pre-spawns the worker and fills both memory & disk model cache.
	rt.WarmupDriver(context.Background(), "persist-acp", "zh-CN")

	sess, err := rt.CreateSession("多轮复用测试", "h1", "persist-acp")
	if err != nil {
		t.Fatal(err)
	}

	runTurn := func(sessionID, prompt string) string {
		t.Helper()
		runID, rErr := rt.Start(model.PiRunRequest{
			Prompt:    prompt,
			HostIDs:   []string{"h1"},
			SessionID: sessionID,
			DriverID:  "persist-acp",
			Locale:    "zh-CN",
		}, []model.HostSummary{{ID: "h1", Name: "node-1"}})
		if rErr != nil {
			t.Fatalf("Start failed: %v", rErr)
		}
		select {
		case ev := <-doneCh:
			if ev.Type != "agent_end" || ev.IsError {
				t.Fatalf("unexpected end event: %+v", ev)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for turn completion")
		}
		view, gErr := rt.Get(runID)
		if gErr != nil {
			t.Fatal(gErr)
		}
		return view.Text
	}

	t1 := runTurn(sess.ID, "第一轮检查")
	t2 := runTurn(sess.ID, "第二轮追问")

	// Extract pid & session id from replies.
	parseField := func(text, prefix string) string {
		for _, part := range strings.Split(text, "|") {
			if v, ok := strings.CutPrefix(part, prefix); ok {
				return v
			}
		}
		return ""
	}
	pid1, sid1, cont1 := parseField(t1, "pid="), parseField(t1, "sess="), parseField(t1, "cont=")
	pid2, sid2, cont2 := parseField(t2, "pid="), parseField(t2, "sess="), parseField(t2, "cont=")

	if pid1 == "" || pid1 != pid2 {
		t.Fatalf("expected second turn to reuse the exact same warm ACP process: t1=%q t2=%q", t1, t2)
	}
	if sid1 == "" || sid1 != sid2 {
		t.Fatalf("expected second turn to reuse the exact same native session: t1=%q t2=%q", t1, t2)
	}
	if cont1 != "false" || cont2 != "true" {
		t.Fatalf("expected turn1=full prompt and turn2=continuation prompt: t1=%q t2=%q", t1, t2)
	}

	// Starting a brand-new app session keeps the same warm process PID but opens a fresh native session.
	sess2, err := rt.CreateSession("新对话", "h1", "persist-acp")
	if err != nil {
		t.Fatal(err)
	}
	t3 := runTurn(sess2.ID, "新会话第一问")
	pid3, sid3, cont3 := parseField(t3, "pid="), parseField(t3, "sess="), parseField(t3, "cont=")
	if pid3 != pid1 {
		t.Fatalf("expected new app session to reuse warm process PID %s, got %s (%q)", pid1, pid3, t3)
	}
	if sid3 == sid1 {
		t.Fatalf("expected new app session to allocate a fresh native ACP session, got same %s", sid3)
	}
	if cont3 != "false" {
		t.Fatalf("expected new session turn 1 to use full prompt, got %q", t3)
	}

	// Verify disk model cache serves a brand-new Runtime instantly without spawning a subprocess.
	rtReloaded := New(context.Background(), dir, bridge, func(string, any) {})
	t.Cleanup(rtReloaded.Wait)
	start := time.Now()
	cachedRes, err := rtReloaded.ListDriverModels(context.Background(), "persist-acp", false)
	elapsed := time.Since(start)
	if err != nil || cachedRes.Source != "cached" || len(cachedRes.Models) != 2 || cachedRes.Models[0].ID != "fast-model-1" {
		t.Fatalf("expected instant disk-cached model list on fresh Runtime, got %+v err=%v", cachedRes, err)
	}
	if elapsed > 200*time.Millisecond {
		t.Fatalf("expected disk cache hit well under 200ms, took %v", elapsed)
	}
}

func TestManagedPiTokenLeaseStrictIsolation(t *testing.T) {
	dir := t.TempDir()
	engine, err := mcpcore.NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	engine.Hosts = func() []model.HostSummary {
		return []model.HostSummary{{ID: "h1", Name: "node-1"}}
	}
	bridge, err := mcpbridge.New(context.Background(), dir, engine, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	lease, err := bridge.RegisterManagedPiToken()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Close)

	callBridge := func(body string) int {
		t.Helper()
		req, rErr := http.NewRequest(http.MethodPost, lease.Endpoint().URL, bytes.NewReader([]byte(body)))
		if rErr != nil {
			t.Fatal(rErr)
		}
		req.Header.Set("Authorization", "Bearer "+lease.Endpoint().Token)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatal(doErr)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}

	initBody := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`
	notifyInitBody := `{"jsonrpc":"2.0","method":"notifications/initialized"}`
	listBody := `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`
	resListBody := `{"jsonrpc":"2.0","id":21,"method":"resources/list","params":{}}`
	resTplBody := `{"jsonrpc":"2.0","id":22,"method":"resources/templates/list","params":{}}`
	pingBody := `{"jsonrpc":"2.0","id":23,"method":"ping","params":{}}`
	toolCallBody := `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"arcssh_list_hosts","arguments":{}}}`
	resReadBody := `{"jsonrpc":"2.0","id":31,"method":"resources/read","params":{"uri":"arcssh://hosts"}}`
	batchBody := `[{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{}},{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"arcssh_list_hosts","arguments":{}}}]`

	// 1. Idle lease permits full static MCP handshake/discovery (including resources/templates/list)
	//    so persistent ACP workers keep arcssh_* tools attached, while strictly failing closed with 401
	//    on any tools/call, resources/read, or batched RPC payload.
	if code := callBridge(initBody); code != http.StatusOK {
		t.Fatalf("expected idle managed lease initialize handshake to return 200, got %d", code)
	}
	if code := callBridge(notifyInitBody); code != http.StatusAccepted {
		t.Fatalf("expected idle managed lease notifications/initialized to return 202, got %d", code)
	}
	if code := callBridge(listBody); code != http.StatusOK {
		t.Fatalf("expected idle managed lease tools/list discovery to return 200, got %d", code)
	}
	if code := callBridge(resListBody); code != http.StatusOK {
		t.Fatalf("expected idle managed lease resources/list discovery to return 200, got %d", code)
	}
	if code := callBridge(resTplBody); code != http.StatusOK {
		t.Fatalf("expected idle managed lease resources/templates/list discovery to return 200, got %d", code)
	}
	if code := callBridge(pingBody); code != http.StatusOK {
		t.Fatalf("expected idle managed lease ping to return 200, got %d", code)
	}
	if code := callBridge(toolCallBody); code != http.StatusUnauthorized {
		t.Fatalf("expected idle managed lease tools/call to return 401, got %d", code)
	}
	if code := callBridge(resReadBody); code != http.StatusUnauthorized {
		t.Fatalf("expected idle managed lease resources/read to return 401, got %d", code)
	}
	if code := callBridge(batchBody); code != http.StatusUnauthorized {
		t.Fatalf("expected idle managed lease batch payload to return 401, got %d", code)
	}

	// 2. Active run permits real tool calls within authorized scope.
	endRun := lease.BeginRun(context.Background(), []string{"h1"}, false, false)
	if code := callBridge(toolCallBody); code != http.StatusOK {
		t.Fatalf("expected active managed lease tools/call to return 200, got %d", code)
	}

	// 3. After run ends, real tool calls immediately return to fail-closed 401 while discovery stays alive.
	endRun()
	if code := callBridge(toolCallBody); code != http.StatusUnauthorized {
		t.Fatalf("expected ended managed lease tools/call to return 401, got %d", code)
	}
	if code := callBridge(listBody); code != http.StatusOK {
		t.Fatalf("expected ended managed lease tools/list discovery to stay 200, got %d", code)
	}
}

func TestDeltaCoalescerBatchesAndPreservesOrder(t *testing.T) {
	var mu sync.Mutex
	var emitted []model.PiRunEvent
	c := newDeltaCoalescer("run-1", func(_ string, payload any) {
		mu.Lock()
		emitted = append(emitted, payload.(model.PiRunEvent))
		mu.Unlock()
	})
	c.Push("thinking_delta", "思")
	c.Push("thinking_delta", "考")
	c.Push("text_delta", "你")
	c.Push("text_delta", "好")
	c.Push("text_delta", "！")
	c.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(emitted) != 2 {
		t.Fatalf("expected 2 coalesced events (thinking + text), got %d: %+v", len(emitted), emitted)
	}
	if emitted[0].Type != "thinking_delta" || emitted[0].Text != "思考" {
		t.Fatalf("unexpected first coalesced event: %+v", emitted[0])
	}
	if emitted[1].Type != "text_delta" || emitted[1].Text != "你好！" {
		t.Fatalf("unexpected second coalesced event: %+v", emitted[1])
	}
}
