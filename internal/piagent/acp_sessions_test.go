package piagent

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMockACPHelper(t *testing.T) {
	if os.Getenv("MOCK_ACP_TEST_MODE") != "1" {
		return
	}
	behavior := os.Getenv("MOCK_ACP_BEHAVIOR")
	if behavior == "stderr_exit" {
		fmt.Fprintln(os.Stderr, "simulated fatal startup error: invalid token")
		os.Exit(2)
	}
	scanner := bufio.NewScanner(os.Stdin)
	write := func(v any) {
		b, _ := json.Marshal(v)
		fmt.Println(string(b))
	}
	appliedModel := ""
	appliedThinking := ""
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
				"result":  map[string]any{"protocolVersion": 1, "agentInfo": map[string]any{"name": "mock-acp"}},
			})
		case "session/new":
			if behavior == "auth_err" {
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32000, "message": "Authentication required"},
				})
				os.Exit(0)
			}
			if behavior == "empty_models" {
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"sessionId": "acp-empty-1"},
				})
				continue
			}
			if behavior == "filtered_and_dual_models" {
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "acp-dual-1",
						"configOptions": []map[string]any{
							{
								"id":           "model",
								"category":     "model",
								"currentValue": "real-model-a",
								"options": []map[string]any{
									{
										"group": "Google",
										"options": []map[string]any{
											{"value": "real-model-a", "name": "Real Model A", "description": "Primary"},
											{"value": "hidden-model", "name": "Hidden", "hidden": true},
											{"value": "disabled-model", "name": "Disabled", "disabled": true},
											{"value": "deprecated-model", "name": "Deprecated", "deprecated": true},
											{"value": "unavail-model", "name": "Unavailable", "available": false},
											{"value": "upgrade-model", "name": "Upgrade", "requiresUpgrade": true},
										},
									},
								},
							},
						},
						"models": map[string]any{
							"currentModelId": "legacy-should-be-ignored",
							"availableModels": []map[string]any{
								{"modelId": "legacy-should-be-ignored", "name": "Legacy Ignored"},
							},
						},
					},
				})
				continue
			}
			if behavior == "legacy_models" {
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "acp-legacy-1",
						"models": map[string]any{
							"currentModelId": "legacy-fast",
							"availableModels": []map[string]any{
								{"modelId": "legacy-fast", "name": "Legacy Fast"},
								{"modelId": "legacy-pro", "name": "Legacy Pro"},
							},
						},
					},
				})
				continue
			}
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": "acp-sess-42",
					"configOptions": []map[string]any{
						{
							"id":           "model",
							"category":     "model",
							"currentValue": "gpt-5.4",
							"options": []map[string]any{
								{"value": "gpt-5.4", "name": "GPT-5.4"},
								{
									"group": "Reasoning",
									"options": []map[string]any{
										{"value": "gpt-5.3-codex", "name": "GPT-5.3 Codex", "description": "Codex tuned"},
									},
								},
							},
						},
						{
							"id":           "thought_level",
							"category":     "thought_level",
							"currentValue": "medium",
							"options": []map[string]any{
								{"value": "low", "name": "Low"},
								{"value": "medium", "name": "Medium"},
								{"value": "high", "name": "High"},
							},
						},
					},
				},
			})
		case "session/set_config_option":
			var p struct {
				ConfigID string `json:"configId"`
				Value    string `json:"value"`
			}
			_ = json.Unmarshal(req.Params, &p)
			if behavior == "legacy_models" {
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32601, "message": "Method not found"},
				})
				continue
			}
			if p.ConfigID == "model" {
				appliedModel = p.Value
			} else if p.ConfigID == "thought_level" {
				appliedThinking = p.Value
			}
			write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
		case "session/set_model":
			var p struct {
				ModelID string `json:"modelId"`
			}
			_ = json.Unmarshal(req.Params, &p)
			appliedModel = p.ModelID
			write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
		case "session/prompt":
			if behavior == "rich_timeline" {
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_thought_chunk",
							"text":          "先查看计划并检查目标主机",
						},
					},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "plan",
							"entries": []map[string]any{
								{"content": "检查端口监听", "priority": "high", "status": "completed"},
								{"content": "生成诊断总结", "priority": "medium", "status": "in_progress"},
							},
						},
					},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "tc-rich-1",
							"title":         "Inspect Nginx Config",
							"kind":          "read",
							"name":          "arcssh_sftp_read",
						},
					},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call_update",
							"toolCallId":    "tc-rich-1",
							"status":        "in_progress",
							"rawInput":      map[string]any{"hostId": "h1", "remotePath": "/etc/nginx/nginx.conf"},
							"content": []map[string]any{
								{"type": "content", "content": map[string]any{"type": "text", "text": "reading..."}},
							},
						},
					},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call_update",
							"toolCallId":    "tc-rich-1",
							"status":        "completed",
							"content": []map[string]any{
								{"type": "diff", "path": "/etc/nginx/nginx.conf", "oldText": "port 80", "newText": "port 8080"},
							},
						},
					},
				})
				// Deliberately leave tc-rich-2 without tool_call_end to verify auto-finalization at prompt completion.
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "tc-rich-2",
							"name":          "arcssh_host_status",
							"rawInput":      map[string]any{"hostId": "h1"},
						},
					},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"text":          "排查完成",
						},
					},
				})
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				os.Exit(0)
			}
			write(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"update": map[string]any{
						"sessionUpdate": "agent_thought_chunk",
						"content":       map[string]any{"type": "text", "text": "checking host"},
					},
				},
			})
			write(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"update": map[string]any{
						"sessionUpdate": "tool_call",
						"toolCallId":    "tc-1",
						"name":          "arcssh_host_status",
						"rawInput":      map[string]any{"hostId": "h1"},
					},
				},
			})
			write(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"update": map[string]any{
						"sessionUpdate": "tool_call_update",
						"toolCallId":    "tc-1",
						"name":          "arcssh_host_status",
						"status":        "completed",
						"rawOutput":     map[string]any{"text": "cpu=12%"},
					},
				},
			})
			if behavior == "legacy_models" {
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "legacy_model=" + appliedModel},
						},
					},
				})
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				os.Exit(0)
			}
			// Send a reverse permission request to verify read-only mode denies it safely.
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      99,
				"method":  "session/request_permission",
				"params": map[string]any{
					"options": []map[string]any{{"optionId": "allow-1", "kind": "allow_once"}},
				},
			})
			if scanner.Scan() {
				var permResp struct {
					Result struct {
						Outcome struct {
							Outcome string `json:"outcome"`
						} `json:"outcome"`
					} `json:"result"`
				}
				_ = json.Unmarshal(scanner.Bytes(), &permResp)
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": fmt.Sprintf("model=%s; think=%s; perm=%s; result=ok", appliedModel, appliedThinking, permResp.Result.Outcome.Outcome)},
						},
					},
				})
			}
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"stopReason": "end_turn"},
			})
			os.Exit(0)
		}
	}
	os.Exit(0)
}

func TestDriversConfigPureACPAndMigration(t *testing.T) {
	dir := t.TempDir()
	cfg := NewConfig(dir)

	// Fresh config must contain zero built-in pi-rpc drivers.
	view, err := cfg.Get()
	if err != nil {
		t.Fatal(err)
	}
	if view.ActiveDriverID != "" || len(view.Drivers) != 0 {
		t.Fatalf("expected empty default drivers, got: %+v", view)
	}

	// Saving pi-rpc driver explicitly must fail.
	if _, err := cfg.SaveDriver(model.AgentDriverConfig{
		ID:       "legacy-pi",
		Name:     "Legacy Pi",
		Protocol: "pi-rpc",
		Command:  "pi",
		Enabled:  true,
	}); err == nil {
		t.Fatal("expected pi-rpc driver save to be rejected")
	}

	// Legacy pi-config.json containing pi / pi-rpc drivers must be migrated away cleanly.
	legacyJSON := `{
		"activeDriverId": "pi",
		"drivers": [
			{"id":"pi","name":"Pi","protocol":"pi-rpc","command":"pi","builtin":true,"enabled":true},
			{"id":"old-rpc","name":"OldRPC","protocol":"pi-rpc","command":"old","enabled":true},
			{"id":"codex","name":"OpenAI Codex CLI","protocol":"acp-stdio","command":"codex","adapterKind":"codex-acp","enabled":true}
		]
	}`
	if err := os.WriteFile(filepath.Join(dir, "pi-config.json"), []byte(legacyJSON), 0600); err != nil {
		t.Fatal(err)
	}
	migrated, err := cfg.Get()
	if err != nil {
		t.Fatal(err)
	}
	if migrated.ActiveDriverID != "codex" || len(migrated.Drivers) != 1 || migrated.Drivers[0].ID != "codex" {
		t.Fatalf("expected legacy pi-rpc drivers migrated away, got: %+v", migrated)
	}

	// SyncDetectedDrivers must repair broken bare-command codex driver and add new ACP-ready tools.
	fakeEnv := model.AgentEnvironmentCheck{
		HasNode: true,
		DetectedTools: []model.AgentDetectedTool{
			{
				ID:          "codex",
				Name:        "OpenAI Codex CLI",
				Installed:   true,
				AcpReady:    true,
				AcpCommand:  os.Args[0],
				AcpArgs:     []string{"-test.run=^TestMockACPHelper$"},
				AdapterKind: "codex-acp",
			},
			{
				ID:          "agy",
				Name:        "Antigravity CLI (agy)",
				Installed:   true,
				AcpReady:    true,
				AcpCommand:  os.Args[0],
				AcpArgs:     []string{"acp", "--stdio"},
				AdapterKind: "agy-acp",
			},
		},
	}
	synced, added, updated, err := cfg.SyncDetectedDrivers(fakeEnv)
	if err != nil {
		t.Fatal(err)
	}
	if len(added) != 1 || added[0] != "Antigravity CLI (agy)" || len(updated) != 1 || updated[0] != "OpenAI Codex CLI" {
		t.Fatalf("unexpected sync delta: added=%v updated=%v", added, updated)
	}
	if synced.Drivers[0].Command != os.Args[0] || !slices.Equal(synced.Drivers[0].Args, []string{"-test.run=^TestMockACPHelper$"}) {
		t.Fatalf("expected broken codex driver repaired, got %+v", synced.Drivers[0])
	}

	// SetDriverModel must persist model and thinking level per driver.
	updatedView, err := cfg.SetDriverModel("codex", "gpt-5.3-codex", "high")
	if err != nil {
		t.Fatal(err)
	}
	if updatedView.Drivers[0].Model != "gpt-5.3-codex" || updatedView.Drivers[0].ThinkingLevel != "high" {
		t.Fatalf("expected model/thinking saved on driver, got %+v", updatedView.Drivers[0])
	}

	// Secret encryption on SaveDriver + arbitrary deletion of any driver.
	saved, err := cfg.SaveDriver(model.AgentDriverConfig{
		ID:       "custom-acp",
		Name:     "Custom ACP",
		Protocol: "acp-stdio",
		Command:  "opencode",
		Args:     []string{"acp"},
		Env:      map[string]string{"API_TOKEN": "super-secret-acp-token"},
		Enabled:  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rawDisk, _ := os.ReadFile(filepath.Join(dir, "pi-config.json"))
	if strings.Contains(string(rawDisk), "super-secret-acp-token") {
		t.Fatal("driver env secret stored in plaintext on disk")
	}
	idxCustom := slices.IndexFunc(saved.Drivers, func(d model.AgentDriverConfig) bool { return d.ID == "custom-acp" })
	if idxCustom < 0 || saved.Drivers[idxCustom].Env["API_TOKEN"] != "***" {
		t.Fatalf("expected masked env on view, got %+v", saved.Drivers)
	}
	saved, err = cfg.SaveDriver(model.AgentDriverConfig{
		ID:       "custom-acp",
		Name:     "Custom ACP Renamed",
		Protocol: "acp-stdio",
		Command:  "opencode",
		Args:     []string{"acp"},
		Env:      map[string]string{"API_TOKEN": "***"},
		Enabled:  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, drv, mergedEnv, err := cfg.resolveDriver("custom-acp")
	if err != nil || drv.Name != "Custom ACP Renamed" || mergedEnv["API_TOKEN"] != "super-secret-acp-token" {
		t.Fatalf("resolved driver mismatch: drv=%+v env=%+v err=%v", drv, mergedEnv, err)
	}

	// Deleting active driver should succeed and promote remaining driver or become empty.
	if _, err := cfg.SetActiveDriver("custom-acp"); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.DeleteDriver("custom-acp"); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.DeleteDriver("codex"); err != nil {
		t.Fatal(err)
	}
	afterAll, err := cfg.DeleteDriver("agy")
	if err != nil || afterAll.ActiveDriverID != "" || len(afterAll.Drivers) != 0 {
		t.Fatalf("expected clean empty drivers after deleting all, got %+v err=%v", afterAll, err)
	}
}

func TestMultiTurnSessionsPersistenceAndUndo(t *testing.T) {
	dir := t.TempDir()
	rt := New(context.Background(), dir, nil, func(string, any) {})

	s, err := rt.CreateSession("", "h1", "mock-acp")
	if err != nil {
		t.Fatal(err)
	}
	if _, prior, err := rt.ensureAndRecordUserTurn(s.ID, "检查 80 端口占用情况", "h1", "mock-acp"); err != nil || len(prior) != 0 {
		t.Fatalf("first turn failed: prior=%d err=%v", len(prior), err)
	}
	rt.recordAssistantTurn(s.ID, model.AiMessage{
		Role:    "assistant",
		Content: "80 端口由 nginx(pid 1234) 监听",
		ToolCalls: []model.AiToolCall{
			{ID: "tc1", Name: "arcssh_exec_readonly", Status: "done"},
		},
	}, "")

	_, prior, err := rt.ensureAndRecordUserTurn(s.ID, "它配置文件在哪？", "h1", "mock-acp")
	if err != nil || len(prior) != 2 {
		t.Fatalf("second turn expected 2 prior messages, got %d err=%v", len(prior), err)
	}
	ctxText := buildPriorConversationContext(prior)
	if !strings.Contains(ctxText, "nginx(pid 1234)") || !strings.Contains(ctxText, "arcssh_exec_readonly") {
		t.Fatalf("prior context missing expected history: %s", ctxText)
	}

	// Search by content & rename
	found, err := rt.ListSessions("nginx")
	if err != nil || len(found) != 1 || found[0].ID != s.ID {
		t.Fatalf("search sessions failed: %+v err=%v", found, err)
	}
	renamed, err := rt.RenameSession(s.ID, "Nginx 排障记录")
	if err != nil || renamed.Title != "Nginx 排障记录" {
		t.Fatalf("rename failed: %+v err=%v", renamed, err)
	}

	// Undo last turn removes only turn 2
	afterUndo, err := rt.UndoLastTurn(s.ID)
	if err != nil || len(afterUndo) != 2 {
		t.Fatalf("undo failed: len=%d err=%v", len(afterUndo), err)
	}

	if err := rt.DeleteSession(s.ID); err != nil {
		t.Fatal(err)
	}
}

func TestACPStdioDriverModelsSwitchingAuthAndStderr(t *testing.T) {
	dir := t.TempDir()
	engine, err := mcpcore.NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	bridge, err := mcpbridge.New(context.Background(), dir, engine, func() int { return 10 })
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()

	var evMu sync.Mutex
	var events []model.PiRunEvent
	doneCh := make(chan model.PiRunEvent, 8)
	rt := New(context.Background(), dir, bridge, func(topic string, payload any) {
		if topic != "pi:event" {
			return
		}
		ev := payload.(model.PiRunEvent)
		evMu.Lock()
		events = append(events, ev)
		evMu.Unlock()
		if ev.Type == "agent_end" || ev.Type == "error" {
			doneCh <- ev
		}
	})
	t.Cleanup(rt.Wait)

	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "mock-acp",
		Name:     "Mock ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPHelper$"},
		Env:      map[string]string{"MOCK_ACP_TEST_MODE": "1"},
		Enabled:  true,
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Live model probe parses grouped configOptions + thinking levels.
	probeRes, err := rt.ListDriverModels(context.Background(), "mock-acp", true)
	if err != nil {
		t.Fatalf("ListDriverModels failed: %v", err)
	}
	if probeRes.Source != "acp-live" || len(probeRes.Models) != 2 || probeRes.CurrentModel != "gpt-5.4" ||
		!slices.Equal(probeRes.ThinkingLevels, []string{"low", "medium", "high"}) {
		t.Fatalf("unexpected model probe result: %+v", probeRes)
	}

	// 2. End-to-end ACP run applies model & thinking via session/set_config_option and enforces read-only permissions.
	sess, err := rt.CreateSession("ACP 测试", "h1", "mock-acp")
	if err != nil {
		t.Fatal(err)
	}
	runID, err := rt.Start(model.PiRunRequest{
		Prompt:        "检查主机状态",
		HostIDs:       []string{"h1"},
		ActiveHostID:  "h1",
		SessionID:     sess.ID,
		DriverID:      "mock-acp",
		Model:         "gpt-5.3-codex",
		ThinkingLevel: "high",
	}, []model.HostSummary{{ID: "h1", Name: "web-01"}})
	if err != nil {
		t.Fatalf("ACP Start failed: %v", err)
	}

	select {
	case endEv := <-doneCh:
		if endEv.Type != "agent_end" || endEv.IsError {
			t.Fatalf("unexpected ACP terminal event: %+v", endEv)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for ACP run completion")
	}

	view, err := rt.Get(runID)
	if err != nil || !strings.Contains(view.Text, "model=gpt-5.3-codex; think=high; perm=cancelled; result=ok") {
		t.Fatalf("unexpected ACP view: %+v err=%v", view, err)
	}
	_, msgs, err := rt.GetSessionMessages(sess.ID)
	if err != nil || len(msgs) != 2 || msgs[1].Thinking != "checking host" || len(msgs[1].ToolCalls) != 1 {
		t.Fatalf("expected persisted ACP session messages with thinking and tool call, got %+v err=%v", msgs, err)
	}

	// 3. Legacy session/set_model fallback when configOptions is absent and set_config_option returns -32601.
	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "legacy-acp",
		Name:     "Legacy ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPHelper$"},
		Env:      map[string]string{"MOCK_ACP_TEST_MODE": "1", "MOCK_ACP_BEHAVIOR": "legacy_models"},
		Enabled:  true,
	}); err != nil {
		t.Fatal(err)
	}
	legacyProbe, err := rt.ListDriverModels(context.Background(), "legacy-acp", true)
	if err != nil || len(legacyProbe.Models) != 2 || legacyProbe.Models[1].ID != "legacy-pro" {
		t.Fatalf("unexpected legacy model probe: %+v err=%v", legacyProbe, err)
	}
	legacyRunID, err := rt.Start(model.PiRunRequest{
		Prompt:       "检查版本",
		HostIDs:      []string{"h1"},
		ActiveHostID: "h1",
		DriverID:     "legacy-acp",
		Model:        "legacy-pro",
	}, []model.HostSummary{{ID: "h1", Name: "web-01"}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case endEv := <-doneCh:
		if endEv.Type != "agent_end" || endEv.IsError {
			t.Fatalf("unexpected legacy ACP event: %+v", endEv)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for legacy ACP run")
	}
	if lv, gErr := rt.Get(legacyRunID); gErr != nil || !strings.Contains(lv.Text, "legacy_model=legacy-pro") {
		t.Fatalf("expected fallback session/set_model applied, got %+v err=%v", lv, gErr)
	}

	// 4. Auth required (-32000) surfaces AuthRequired, LoginCmd, and clear login hint.
	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:          "agy-auth-err",
		Name:        "Antigravity",
		Protocol:    "acp-stdio",
		AdapterKind: "native",
		Command:     os.Args[0],
		Args:        []string{"-test.run=^TestMockACPHelper$"},
		Env:         map[string]string{"MOCK_ACP_TEST_MODE": "1", "MOCK_ACP_BEHAVIOR": "auth_err"},
		Enabled:     true,
	}); err != nil {
		t.Fatal(err)
	}
	authProbe, err := rt.ListDriverModels(context.Background(), "agy-auth-err", true)
	if err != nil || !authProbe.AuthRequired || authProbe.Source != "auth-required" || len(authProbe.Models) != 0 ||
		authProbe.LoginCmd != "agy acp --login" || !strings.Contains(authProbe.Warning, "agy acp --login") {
		t.Fatalf("expected AuthRequired + Source=auth-required + zero fake models + login hint, got %+v err=%v", authProbe, err)
	}

	// 5. Unexpected process exit captures stderr tail and returns zero fake models.
	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "stderr-acp",
		Name:     "Broken ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPHelper$"},
		Env:      map[string]string{"MOCK_ACP_TEST_MODE": "1", "MOCK_ACP_BEHAVIOR": "stderr_exit"},
		Enabled:  true,
	}); err != nil {
		t.Fatal(err)
	}
	brokenProbe, err := rt.ListDriverModels(context.Background(), "stderr-acp", true)
	if err != nil || brokenProbe.Source != "error" || len(brokenProbe.Models) != 0 ||
		!strings.Contains(brokenProbe.Warning, "simulated fatal startup error: invalid token") {
		t.Fatalf("expected error source + zero fake models + stderr detail, got %+v err=%v", brokenProbe, err)
	}

	// 5b. Empty model list from successful handshake returns Source="empty" and zero models.
	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "empty-acp",
		Name:     "Empty ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPHelper$"},
		Env:      map[string]string{"MOCK_ACP_TEST_MODE": "1", "MOCK_ACP_BEHAVIOR": "empty_models"},
		Enabled:  true,
	}); err != nil {
		t.Fatal(err)
	}
	emptyProbe, err := rt.ListDriverModels(context.Background(), "empty-acp", true)
	if err != nil || emptyProbe.Source != "empty" || len(emptyProbe.Models) != 0 {
		t.Fatalf("expected empty source and zero models, got %+v err=%v", emptyProbe, err)
	}

	// 5c. configOptions takes strict precedence over legacy models and filters hidden/disabled/deprecated entries.
	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "dual-acp",
		Name:     "Dual ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPHelper$"},
		Env:      map[string]string{"MOCK_ACP_TEST_MODE": "1", "MOCK_ACP_BEHAVIOR": "filtered_and_dual_models"},
		Enabled:  true,
	}); err != nil {
		t.Fatal(err)
	}
	dualProbe, err := rt.ListDriverModels(context.Background(), "dual-acp", true)
	if err != nil || dualProbe.Source != "acp-live" || len(dualProbe.Models) != 1 ||
		dualProbe.Models[0].ID != "real-model-a" || dualProbe.Models[0].Group != "Google" || dualProbe.Models[0].Description != "Primary" {
		t.Fatalf("expected only filtered real-model-a without legacy merge, got %+v err=%v", dualProbe, err)
	}

	// 5d. Rich timeline events: plan, tool_call_update with diff, timeline blocks, and auto-closing open tool calls.
	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "rich-acp",
		Name:     "Rich ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPHelper$"},
		Env:      map[string]string{"MOCK_ACP_TEST_MODE": "1", "MOCK_ACP_BEHAVIOR": "rich_timeline"},
		Enabled:  true,
	}); err != nil {
		t.Fatal(err)
	}
	richSess, err := rt.CreateSession("Rich Timeline", "h1", "rich-acp")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rt.Start(model.PiRunRequest{
		Prompt:       "检查配置",
		HostIDs:      []string{"h1"},
		ActiveHostID: "h1",
		SessionID:    richSess.ID,
		DriverID:     "rich-acp",
	}, []model.HostSummary{{ID: "h1", Name: "web-01"}}); err != nil {
		t.Fatal(err)
	}
	select {
	case endEv := <-doneCh:
		if endEv.Type != "agent_end" || endEv.IsError {
			t.Fatalf("unexpected rich timeline end event: %+v", endEv)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for rich timeline run")
	}
	_, richMsgs, err := rt.GetSessionMessages(richSess.ID)
	if err != nil || len(richMsgs) != 2 {
		t.Fatalf("expected 2 persisted messages, got %+v err=%v", richMsgs, err)
	}
	ast := richMsgs[1]
	if len(ast.Plan) != 2 || ast.Plan[0].Status != "completed" {
		t.Fatalf("expected persisted plan entries, got %+v", ast.Plan)
	}
	if len(ast.ToolCalls) != 2 || ast.ToolCalls[0].Title != "Inspect Nginx Config" || ast.ToolCalls[0].Kind != "read" ||
		!strings.Contains(ast.ToolCalls[0].ResultText, "/etc/nginx/nginx.conf") ||
		ast.ToolCalls[1].Status != "done" {
		t.Fatalf("expected updated diff & auto-closed second tool call, got %+v", ast.ToolCalls)
	}
	if len(ast.Blocks) != 4 || ast.Blocks[0].Type != "thinking" || ast.Blocks[1].Type != "tool" ||
		ast.Blocks[2].Type != "tool" || ast.Blocks[3].Type != "text" {
		t.Fatalf("unexpected persisted timeline block order: %+v", ast.Blocks)
	}

	// 6. On Windows, verify .cmd batch scripts execute cleanly via cmd.exe wrapping.
	if runtime.GOOS == "windows" {
		cmdPath := filepath.Join(dir, "echo_env.cmd")
		if err := os.WriteFile(cmdPath, []byte("@echo off\r\necho hello_from_cmd\r\n"), 0700); err != nil {
			t.Fatal(err)
		}
		p, sErr := startProcess(context.Background(), cmdPath, nil, os.Environ(), dir)
		if sErr != nil {
			t.Fatalf("Windows .cmd wrapper failed to start: %v", sErr)
		}
		defer p.close()
		out, _ := bufio.NewReader(p.out).ReadString('\n')
		if !strings.Contains(out, "hello_from_cmd") {
			t.Fatalf("expected stdout from .cmd script, got %q", out)
		}
	}
}

func TestDetectEnvironmentAndInstallRecommendation(t *testing.T) {
	env := DetectEnvironment("")
	t.Logf("Node=%v (%s) npm=%v pnpm=%v", env.HasNode, env.NodeVersion, env.HasNpm, env.HasPnpm)
	for _, tool := range env.DetectedTools {
		t.Logf("tool=%s installed=%v acpReady=%v kind=%s cmd=%q args=%v path=%q ver=%q",
			tool.ID, tool.Installed, tool.AcpReady, tool.AdapterKind, tool.AcpCommand, tool.AcpArgs, tool.ResolvedPath, tool.Version)
	}
	if len(env.DetectedTools) != 7 {
		t.Fatalf("expected 7 mainstream CLI specs, got %d (%+v)", len(env.DetectedTools), env.DetectedTools)
	}
	wantIDs := []string{"codex", "agy", "claude", "gemini", "opencode", "kiro", "qwen"}
	for _, id := range wantIDs {
		idx := slices.IndexFunc(env.DetectedTools, func(tool model.AgentDetectedTool) bool { return tool.ID == id })
		if idx < 0 {
			t.Fatalf("missing detected tool spec %q in %+v", id, env.DetectedTools)
		}
		tool := env.DetectedTools[idx]
		if tool.Protocol != "acp-stdio" {
			t.Fatalf("incomplete tool metadata for %q: %+v", id, tool)
		}
		if slices.Contains([]string{"codex", "agy", "claude", "gemini"}, id) && len(tool.RecommendedModels) == 0 {
			t.Fatalf("expected recommendedModels for %q: %+v", id, tool)
		}
		if tool.Installed && tool.AcpReady && (tool.AdapterKind == "" || tool.AcpCommand == "") {
			t.Fatalf("ready tool %q missing AdapterKind/AcpCommand: %+v", id, tool)
		}
	}
	if slices.IndexFunc(env.DetectedTools, func(tool model.AgentDetectedTool) bool { return tool.ID == "pi" }) >= 0 {
		t.Fatalf("removed built-in pi tool must not be in DetectedTools")
	}
	for _, id := range []string{"codex", "claude", "gemini", "opencode"} {
		cmd, hint, err := RecommendInstallCommand(id, env)
		if err != nil || cmd == "" || hint == "" {
			t.Fatalf("unexpected install recommendation for %q: cmd=%q hint=%q err=%v", id, cmd, hint, err)
		}
	}
	if _, hint, err := RecommendInstallCommand("agy", env); err != nil || hint == "" {
		t.Fatalf("unexpected recommendation hint for agy: hint=%q err=%v", hint, err)
	}
}
