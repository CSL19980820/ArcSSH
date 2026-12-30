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
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMockACPSecurityAndEventsHelper(t *testing.T) {
	if os.Getenv("MOCK_ACP_SEC_MODE") != "1" {
		return
	}
	behavior := os.Getenv("MOCK_ACP_SEC_BEHAVIOR")
	served := false
	scanner := bufio.NewScanner(os.Stdin)
	write := func(v any) {
		b, _ := json.Marshal(v)
		fmt.Println(string(b))
	}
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
				"result":  map[string]any{"protocolVersion": 1, "agentInfo": map[string]any{"name": "mock-sec-acp"}},
			})
		case "session/new":
			if served {
				switch behavior {
				case "exit_before_next_session":
					os.Exit(0)
				case "reject_next_session":
					write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32000, "message": "session rejected"}})
					continue
				}
			}
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"sessionId": "acp-sec-1"},
			})
		case "session/prompt":
			switch behavior {
			case "bypass_check":
				askPerm := func(id int, toolName, kind string) string {
					write(map[string]any{
						"jsonrpc": "2.0",
						"id":      id,
						"method":  "session/request_permission",
						"params": map[string]any{
							"sessionId": "acp-sec-1",
							"toolCall": map[string]any{
								"toolCallId": fmt.Sprintf("call-%d", id),
								"name":       toolName,
								"kind":       kind,
							},
							"options": []map[string]any{
								{"optionId": "allow-1", "kind": "allow_once"},
								{"optionId": "reject-1", "kind": "reject_once"},
							},
						},
					})
					if scanner.Scan() {
						var resp struct {
							Result struct {
								Outcome struct {
									Outcome  string `json:"outcome"`
									OptionID string `json:"optionId"`
								} `json:"outcome"`
							} `json:"result"`
						}
						_ = json.Unmarshal(scanner.Bytes(), &resp)
						return resp.Result.Outcome.Outcome + ":" + resp.Result.Outcome.OptionID
					}
					return "eof"
				}
				rBash := askPerm(101, "bash", "execute")
				rWrite := askPerm(102, "write_file", "edit")
				rEdit := askPerm(103, "edit", "edit")
				rEmpty := askPerm(104, "", "execute")
				rControlled := askPerm(105, "arcssh_exec", "execute")
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": fmt.Sprintf("bash=%s|write=%s|edit=%s|empty=%s|ctrl=%s", rBash, rWrite, rEdit, rEmpty, rControlled)},
						},
					},
				})
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				os.Exit(0)

			case "readonly_and_trusted_read":
				askPermWithInput := func(id int, toolName, kind string, rawInput map[string]any) string {
					write(map[string]any{
						"jsonrpc": "2.0",
						"id":      id,
						"method":  "session/request_permission",
						"params": map[string]any{
							"sessionId": "acp-sec-1",
							"toolCall": map[string]any{
								"toolCallId": fmt.Sprintf("call-%d", id),
								"name":       toolName,
								"kind":       kind,
								"rawInput":   rawInput,
							},
							"options": []map[string]any{
								{"optionId": "allow-1", "kind": "allow_once"},
								{"optionId": "reject-1", "kind": "reject_once"},
							},
						},
					})
					if scanner.Scan() {
						var resp struct {
							Result struct {
								Outcome struct {
									Outcome  string `json:"outcome"`
									OptionID string `json:"optionId"`
								} `json:"outcome"`
							} `json:"result"`
						}
						_ = json.Unmarshal(scanner.Bytes(), &resp)
						return resp.Result.Outcome.Outcome + ":" + resp.Result.Outcome.OptionID
					}
					return "eof"
				}
				rStatus := askPermWithInput(201, "arcssh_host_status", "read", map[string]any{"hostId": "h1"})
				rExecRO := askPermWithInput(202, "arcssh_exec_readonly", "read", map[string]any{"hostId": "h1", "command": "uptime"})
				rExecWrite := askPermWithInput(203, "arcssh_exec", "execute", map[string]any{"hostId": "h1", "command": "touch /tmp/x"})
				rMcpRO := askPermWithInput(204, "call_mcp_tool", "execute", map[string]any{"ServerName": "arcssh", "ToolName": "arcssh_exec_readonly"})
				rMcpWrite := askPermWithInput(205, "call_mcp_tool", "execute", map[string]any{"ServerName": "arcssh", "ToolName": "arcssh_exec"})
				rMcpOther := askPermWithInput(206, "call_mcp_tool", "execute", map[string]any{"ServerName": "other", "ToolName": "arcssh_host_status"})
				rSkill := askPermWithInput(207, "read_file", "read", map[string]any{"Path": os.Getenv("TEST_SKILL_PATH")})
				rSchema := askPermWithInput(208, "read_file", "read", map[string]any{"Path": os.Getenv("TEST_SCHEMA_PATH")})
				rOutside := askPermWithInput(209, "read_file", "read", map[string]any{"Path": os.Getenv("TEST_OUTSIDE_PATH")})
				rAskUser := askPermWithInput(210, "arcssh_ask_user", "read", map[string]any{"question": "which host?"})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content": map[string]any{
								"type": "text",
								"text": fmt.Sprintf(
									"status=%s|ro=%s|wr=%s|mcpro=%s|mcpwr=%s|mcpother=%s|skill=%s|schema=%s|outside=%s|ask=%s",
									rStatus, rExecRO, rExecWrite, rMcpRO, rMcpWrite, rMcpOther, rSkill, rSchema, rOutside, rAskUser,
								),
							},
						},
					},
				})
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				os.Exit(0)

			case "hashed_suffix_readonly":
				askPermRaw := func(id int, toolCall map[string]any, options []map[string]any) string {
					write(map[string]any{
						"jsonrpc": "2.0",
						"id":      id,
						"method":  "session/request_permission",
						"params": map[string]any{
							"sessionId": "acp-sec-1",
							"toolCall":  toolCall,
							"options":   options,
						},
					})
					if scanner.Scan() {
						var resp struct {
							Result struct {
								Outcome struct {
									Outcome  string `json:"outcome"`
									OptionID string `json:"optionId"`
								} `json:"outcome"`
							} `json:"result"`
						}
						_ = json.Unmarshal(scanner.Bytes(), &resp)
						return resp.Result.Outcome.Outcome + ":" + resp.Result.Outcome.OptionID
					}
					return "eof"
				}
				opts := []map[string]any{
					{"optionId": "allow-1", "kind": "allow_once"},
					{"optionId": "reject-1", "kind": "reject_once"},
				}
				rExecRO := askPermRaw(301, map[string]any{
					"toolCallId": "hcall-1",
					"name":       "arcssh_d283f580/arcssh_exec_readonly",
					"kind":       "execute",
					"rawInput":   map[string]any{"hostId": "h1", "command": "ss -tulpn"},
				}, opts)
				rAsk := askPermRaw(302, map[string]any{
					"toolCallId": "hcall-2",
					"name":       "mcp__arcssh_d283f580__arcssh_ask_user",
					"kind":       "read",
					"rawInput":   map[string]any{"question": "continue?"},
				}, opts)
				rWrap := askPermRaw(303, map[string]any{
					"toolCallId": "hcall-3",
					"name":       "call_mcp_tool",
					"kind":       "execute",
					"rawInput":   map[string]any{"ServerName": "arcssh_d283f580", "ToolName": "arcssh_exec_readonly"},
				}, opts)
				rMeta := askPermRaw(304, map[string]any{
					"toolCallId": "hcall-4",
					"title":      "Check host",
					"kind":       "read",
					"_meta":      map[string]any{"toolName": "arcssh_d283f580/arcssh_host_status"},
				}, []map[string]any{
					{"optionId": "allow-always", "kind": "allow_always"},
					{"optionId": "reject-1", "kind": "reject_once"},
				})
				rWrite := askPermRaw(305, map[string]any{
					"toolCallId": "hcall-5",
					"name":       "arcssh_d283f580/arcssh_exec",
					"kind":       "execute",
					"rawInput":   map[string]any{"hostId": "h1", "command": "touch /tmp/x"},
				}, opts)
				rAskQ := askPermRaw(306, map[string]any{
					"toolCallId": "hcall-6",
					"name":       "ask_question",
					"kind":       "read",
				}, opts)
				rExt := askPermRaw(307, map[string]any{
					"toolCallId": "hcall-7",
					"name":       "other_srv/run_check",
					"kind":       "execute",
				}, opts)
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content": map[string]any{
								"type": "text",
								"text": fmt.Sprintf(
									"ro=%s|ask=%s|wrap=%s|meta=%s|wr=%s|askq=%s|ext=%s",
									rExecRO, rAsk, rWrap, rMeta, rWrite, rAskQ, rExt,
								),
							},
						},
					},
				})
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				os.Exit(0)

			case "parallel_perm_no_block":
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      401,
					"method":  "session/request_permission",
					"params": map[string]any{
						"sessionId": "acp-sec-1",
						"toolCall":  map[string]any{"toolCallId": "pcall-1", "name": "run_command", "kind": "execute"},
						"options": []map[string]any{
							{"optionId": "allow-1", "kind": "allow_once"},
							{"optionId": "reject-1", "kind": "reject_once"},
						},
					},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      402,
					"method":  "session/request_permission",
					"params": map[string]any{
						"sessionId": "acp-sec-1",
						"toolCall":  map[string]any{"toolCallId": "pcall-2", "name": "arcssh_exec_readonly", "kind": "execute"},
						"options": []map[string]any{
							{"optionId": "allow-1", "kind": "allow_once"},
							{"optionId": "reject-1", "kind": "reject_once"},
						},
					},
				})
				var order []string
				for len(order) < 2 && scanner.Scan() {
					var resp struct {
						ID     int `json:"id"`
						Result struct {
							Outcome struct {
								Outcome  string `json:"outcome"`
								OptionID string `json:"optionId"`
							} `json:"outcome"`
						} `json:"result"`
					}
					if json.Unmarshal(scanner.Bytes(), &resp) == nil && resp.ID != 0 {
						order = append(order, fmt.Sprintf("%d:%s:%s", resp.ID, resp.Result.Outcome.Outcome, resp.Result.Outcome.OptionID))
					}
				}
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"text":          strings.Join(order, ","),
						},
					},
				})
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				os.Exit(0)

			case "auto_recover_after_timeout":
				if os.Getenv("MOCK_RECOVER_COUNT_DONE") != "1" {
					_ = os.Setenv("MOCK_RECOVER_COUNT_DONE", "1")
					write(map[string]any{
						"jsonrpc": "2.0",
						"id":      501,
						"method":  "session/request_permission",
						"params": map[string]any{
							"sessionId": "acp-sec-1",
							"toolCall":  map[string]any{"toolCallId": "rcall-1", "name": "run_command", "kind": "execute"},
							"options": []map[string]any{
								{"optionId": "allow-1", "kind": "allow_once"},
								{"optionId": "reject-1", "kind": "reject_once"},
							},
						},
					})
					if scanner.Scan() {
						// Return empty text end_turn after timeout rejection.
					}
					write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
					continue
				}
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"text":          "recovered summary",
						},
					},
				})
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				os.Exit(0)

			case "empty_reply_fallback":
				if os.Getenv("MOCK_FALLBACK_COUNT_DONE") != "1" {
					_ = os.Setenv("MOCK_FALLBACK_COUNT_DONE", "1")
					write(map[string]any{
						"jsonrpc": "2.0",
						"id":      601,
						"method":  "session/request_permission",
						"params": map[string]any{
							"sessionId": "acp-sec-1",
							"toolCall":  map[string]any{"toolCallId": "fcall-1", "name": "run_command", "kind": "execute"},
							"options": []map[string]any{
								{"optionId": "allow-1", "kind": "allow_once"},
								{"optionId": "reject-1", "kind": "reject_once"},
							},
						},
					})
					if scanner.Scan() {
						// Return empty text end_turn after timeout rejection.
					}
					write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
					continue
				}
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				os.Exit(0)

			case "echo_prompt_scope", "exit_before_next_session", "reject_next_session", "exit_after_next_prompt":
				if served && behavior == "exit_after_next_prompt" {
					os.Exit(0)
				}
				var promptParams struct {
					Prompt []struct {
						Text string `json:"text"`
					} `json:"prompt"`
				}
				_ = json.Unmarshal(req.Params, &promptParams)
				promptText := ""
				if len(promptParams.Prompt) > 0 {
					promptText = promptParams.Prompt[0].Text
				}
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"text":          promptText,
						},
					},
				})
				write(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				if behavior != "echo_prompt_scope" {
					served = true
					continue
				}
				os.Exit(0)

			case "lifecycle_with_usage":
				// Delay before first chunk to trigger waiting_long (test threshold 60ms).
				time.Sleep(130 * time.Millisecond)
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params":  map[string]any{"update": map[string]any{"sessionUpdate": "agent_thought_chunk", "text": "analyzing"}},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params":  map[string]any{"update": map[string]any{"sessionUpdate": "tool_call", "toolCallId": "tc-1", "name": "arcssh_host_status"}},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params":  map[string]any{"update": map[string]any{"sessionUpdate": "tool_call_update", "toolCallId": "tc-1", "name": "arcssh_host_status", "status": "completed", "rawOutput": map[string]any{"text": "ok"}}},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"text":          "done",
							"usage": map[string]any{
								"inputTokens":     120,
								"outputTokens":    45,
								"cacheReadTokens": 30,
								"thoughtTokens":   18,
							},
						},
					},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          226732,
							"size":          512000,
						},
					},
				})
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":     120,
							"outputTokens":    45,
							"cacheReadTokens": 30,
							"output_tokens_details": map[string]any{
								"reasoning_tokens": 18,
							},
						},
					},
				})
				os.Exit(0)

			case "hang_for_abort":
				time.Sleep(5 * time.Second)
				os.Exit(0)

			case "fail_run":
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32001, "message": "upstream model error"},
				})
				os.Exit(0)
			}
		}
	}
	os.Exit(0)
}

func setupSecTestRuntime(t *testing.T, behavior string, allowWrites bool, longWait time.Duration) (*Runtime, *[]model.AiRunStatusEvent, *[]model.PiRunEvent, *sync.Mutex, chan string) {
	t.Helper()
	dir := t.TempDir()
	engine, err := mcpcore.NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	bridge, err := mcpbridge.New(context.Background(), dir, engine, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	var mu sync.Mutex
	var statuses []model.AiRunStatusEvent
	var events []model.PiRunEvent
	doneCh := make(chan string, 4)

	rt := New(context.Background(), dir, bridge, func(topic string, payload any) {
		mu.Lock()
		defer mu.Unlock()
		switch topic {
		case EventTopicRunStatus:
			ev := payload.(model.AiRunStatusEvent)
			statuses = append(statuses, ev)
			if ev.Status == RunStatusCompleted || ev.Status == RunStatusStopped || ev.Status == RunStatusFailed {
				select {
				case doneCh <- ev.Status:
				default:
				}
			}
		case "pi:event":
			events = append(events, payload.(model.PiRunEvent))
		}
	})
	t.Cleanup(rt.Wait)
	rt.longWaitThreshold = longWait

	if _, err := rt.Config.Save(model.PiConfigSaveRequest{AllowWrites: allowWrites}); err != nil {
		t.Fatal(err)
	}
	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "sec-acp",
		Name:     "Sec ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPSecurityAndEventsHelper$"},
		Env:      map[string]string{"MOCK_ACP_SEC_MODE": "1", "MOCK_ACP_SEC_BEHAVIOR": behavior},
		Enabled:  true,
	}); err != nil {
		t.Fatal(err)
	}
	return rt, &statuses, &events, &mu, doneCh
}

func TestACPRejectsNonArcSSHToolsEvenWhenAllowWritesTrue(t *testing.T) {
	rt, statuses, _, mu, doneCh := setupSecTestRuntime(t, "bypass_check", true, 5*time.Second)

	runID, err := rt.Start(model.PiRunRequest{Prompt: "test bypass", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for bypass_check run")
	}

	view, err := rt.Get(runID)
	if err != nil {
		t.Fatal(err)
	}
	wantSub := "bash=selected:reject-1|write=selected:reject-1|edit=selected:reject-1|empty=selected:reject-1|ctrl=selected:allow-1"
	if !strings.Contains(view.Text, wantSub) {
		t.Fatalf("non-arcssh_* permission bypass check failed:\n got: %q\nwant: %q", view.Text, wantSub)
	}

	mu.Lock()
	var sawNeedsApproval bool
	for _, st := range *statuses {
		if st.Status == RunStatusNeedsApproval {
			sawNeedsApproval = true
		}
	}
	mu.Unlock()
	if !sawNeedsApproval {
		t.Fatal("expected needs_approval status event during permission check")
	}

	// Verify explicit ExternalPermissionHandler is invoked for non-arcssh_* tools when configured.
	var handlerSaw []string
	rt2, _, _, _, doneCh2 := setupSecTestRuntime(t, "bypass_check", true, 5*time.Second)
	rt2.ExternalPermissionHandler = func(_ context.Context, req ExternalPermissionRequest) (bool, error) {
		handlerSaw = append(handlerSaw, req.ToolName)
		return req.ToolName == "bash", nil
	}
	runID2, err := rt2.Start(model.PiRunRequest{Prompt: "test handler", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh2:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for handler run")
	}
	view2, _ := rt2.Get(runID2)
	if !strings.Contains(view2.Text, "bash=selected:allow-1|write=selected:reject-1") {
		t.Fatalf("explicit handler behavior unexpected: %q (saw=%v)", view2.Text, handlerSaw)
	}

	// Verify Run without protocol usage reports Usage == nil and UsageIncomplete == true (never fabricated).
	mu.Lock()
	last := (*statuses)[len(*statuses)-1]
	mu.Unlock()
	if last.Usage != nil || !last.UsageIncomplete {
		t.Fatalf("expected Usage=nil and UsageIncomplete=true when ACP does not report tokens, got %+v", last)
	}
}

func TestRunStatusLifecycleLongWaitUsageAbortAndFailure(t *testing.T) {
	// 1. Complete lifecycle with waiting_long (60ms threshold) + real protocol usage.
	rt, statuses, events, mu, doneCh := setupSecTestRuntime(t, "lifecycle_with_usage", false, 60*time.Millisecond)
	runID, err := rt.Start(model.PiRunRequest{Prompt: "run diag", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case st := <-doneCh:
		if st != RunStatusCompleted {
			t.Fatalf("expected completed, got %q", st)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for lifecycle run")
	}

	mu.Lock()
	var statusSeq []string
	var lastStatus model.AiRunStatusEvent
	for _, s := range *statuses {
		statusSeq = append(statusSeq, s.Status)
		lastStatus = s
	}
	var endEv model.PiRunEvent
	for _, ev := range *events {
		if ev.Type == "agent_end" {
			endEv = ev
		}
	}
	mu.Unlock()

	for _, required := range []string{RunStatusWaitingModel, RunStatusWaitingLong, RunStatusAnalyzing, RunStatusUsingTool, RunStatusAnswering, RunStatusCompleted} {
		if !slices.Contains(statusSeq, required) {
			t.Fatalf("missing status %q in sequence %v", required, statusSeq)
		}
	}
	if lastStatus.RunID != runID || lastStatus.ElapsedMs <= 0 || lastStatus.Usage == nil ||
		lastStatus.Usage.InputTokens != 120 || lastStatus.Usage.OutputTokens != 45 ||
		lastStatus.Usage.TotalTokens != 165 || lastStatus.Usage.CacheReadTokens != 30 ||
		lastStatus.Usage.ThoughtTokens != 18 || lastStatus.Usage.ContextUsed != 226732 ||
		lastStatus.Usage.ContextSize != 512000 || lastStatus.Usage.StepCount != 1 ||
		lastStatus.UsageIncomplete {
		t.Fatalf("unexpected final status event: %+v", lastStatus)
	}
	if endEv.InputTokens != 120 || endEv.OutputTokens != 45 ||
		endEv.ThoughtTokens != 18 || endEv.ContextUsed != 226732 ||
		endEv.ContextSize != 512000 || endEv.UsageIncomplete {
		t.Fatalf("PiRunEvent did not mirror real protocol usage: %+v", endEv)
	}
	mu.Lock()
	for _, s := range *statuses {
		if strings.EqualFold(strings.TrimSpace(s.Detail), "execute") || strings.Contains(s.Detail, "模型响应耗时") {
			mu.Unlock()
			t.Fatalf("status event leaked forbidden detail %q: %+v", s.Detail, s)
		}
	}
	mu.Unlock()

	// 2. Abort transition: stopping -> stopped.
	rtAbort, abortStatuses, _, abortMu, abortDone := setupSecTestRuntime(t, "hang_for_abort", false, 5*time.Second)
	abortRunID, err := rtAbort.Start(model.PiRunRequest{Prompt: "hang", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	if err := rtAbort.Abort(abortRunID); err != nil {
		t.Fatal(err)
	}
	select {
	case st := <-abortDone:
		if st != RunStatusStopped {
			t.Fatalf("expected stopped status on abort, got %q", st)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for stopped status")
	}
	abortMu.Lock()
	var abortSeq []string
	for _, s := range *abortStatuses {
		abortSeq = append(abortSeq, s.Status)
	}
	abortMu.Unlock()
	if !slices.Contains(abortSeq, RunStatusStopping) || !slices.Contains(abortSeq, RunStatusStopped) {
		t.Fatalf("expected stopping and stopped in %v", abortSeq)
	}

	// 3. Failure transition: failed with Error populated.
	rtFail, failStatuses, _, failMu, failDone := setupSecTestRuntime(t, "fail_run", false, 5*time.Second)
	if _, err := rtFail.Start(model.PiRunRequest{Prompt: "fail", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}}); err != nil {
		t.Fatal(err)
	}
	select {
	case st := <-failDone:
		if st != RunStatusFailed {
			t.Fatalf("expected failed status, got %q", st)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for failed status")
	}
	failMu.Lock()
	failLast := (*failStatuses)[len(*failStatuses)-1]
	failMu.Unlock()
	if failLast.Status != RunStatusFailed || !strings.Contains(failLast.Error, "upstream model error") {
		t.Fatalf("unexpected failed event: %+v", failLast)
	}
}

func TestACPPermissionReadOnlyArcSSHToolsAndTrustedReads(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("USERPROFILE", fakeHome)
	t.Setenv("HOME", fakeHome)

	schemaDir := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "mcp", "arcssh")
	if err := os.MkdirAll(schemaDir, 0700); err != nil {
		t.Fatal(err)
	}
	schemaFile := filepath.Join(schemaDir, "arcssh_host_status.json")
	if err := os.WriteFile(schemaFile, []byte(`{"name":"arcssh_host_status"}`), 0600); err != nil {
		t.Fatal(err)
	}

	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0600); err != nil {
		t.Fatal(err)
	}

	rt, _, _, _, doneCh := setupSecTestRuntime(t, "readonly_and_trusted_read", false, 5*time.Second)
	skills, err := rt.ListSkills()
	if err != nil || len(skills) == 0 {
		t.Fatalf("expected builtin skills for test, got %+v err=%v", skills, err)
	}
	skillFile := skills[0].Path

	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "sec-acp",
		Name:     "Sec ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPSecurityAndEventsHelper$"},
		Env: map[string]string{
			"MOCK_ACP_SEC_MODE":     "1",
			"MOCK_ACP_SEC_BEHAVIOR": "readonly_and_trusted_read",
			"TEST_SKILL_PATH":       skillFile,
			"TEST_SCHEMA_PATH":      schemaFile,
			"TEST_OUTSIDE_PATH":     outsideFile,
		},
		Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}

	runID, err := rt.Start(
		model.PiRunRequest{Prompt: "test readonly and trusted reads", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}},
	)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for readonly_and_trusted_read run")
	}

	view, err := rt.Get(runID)
	if err != nil {
		t.Fatal(err)
	}
	want := "status=selected:allow-1|ro=selected:allow-1|wr=selected:reject-1|mcpro=selected:allow-1|mcpwr=selected:reject-1|mcpother=selected:reject-1|skill=selected:allow-1|schema=selected:allow-1|outside=selected:reject-1|ask=selected:allow-1"
	if !strings.Contains(view.Text, want) {
		t.Fatalf("unexpected permission outcomes:\n got: %q\nwant: %q", view.Text, want)
	}
}

func TestRuntimeStrictZeroHostScopeWhenHostIDsEmpty(t *testing.T) {
	rt, _, _, _, doneCh := setupSecTestRuntime(t, "echo_prompt_scope", false, 5*time.Second)
	firstID, err := rt.Start(
		model.PiRunRequest{Prompt: "inspect servers", HostIDs: []string{}, ActiveHostID: "h2", DriverID: "sec-acp"},
		[]model.HostSummary{
			{ID: "h1", Name: "alpha"},
			{ID: "h2", Name: "beta"},
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	first := waitForEcho(t, rt, doneCh, firstID)
	if !strings.Contains(first, "No SSH host is currently attached") || strings.Contains(first, "alpha") || strings.Contains(first, "beta") {
		t.Fatalf("unexpected prompt for empty host list: %q", first)
	}
	// Run with single explicit host keeps only h1.
	runID2, err := rt.Start(
		model.PiRunRequest{Prompt: "check alpha", HostIDs: []string{"h1"}, ActiveHostID: "h2", DriverID: "sec-acp"},
		[]model.HostSummary{
			{ID: "h1", Name: "alpha"},
			{ID: "h2", Name: "beta"},
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	second := waitForEcho(t, rt, doneCh, runID2)
	if !strings.Contains(second, `"ID":"h1"`) || strings.Contains(second, `"ID":"h2"`) || strings.Contains(second, "beta") {
		t.Fatalf("expected strict single host h1 without injecting activeHost h2, got %q", second)
	}
	if !strings.Contains(second, "arcssh_ask_user") {
		t.Fatalf("expected prompt to guide arcssh_ask_user usage, got %q", second)
	}

	// Verify 0-host run prompt never injects saved hosts.
	runID1, err := rt.Start(
		model.PiRunRequest{Prompt: "inspect servers", HostIDs: nil, ActiveHostID: "h2", DriverID: "sec-acp"},
		[]model.HostSummary{
			{ID: "h1", Name: "alpha"},
			{ID: "h2", Name: "beta"},
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	third := waitForEcho(t, rt, doneCh, runID1)
	if !strings.Contains(third, "No SSH host is currently attached") || strings.Contains(third, "alpha") || strings.Contains(third, "beta") {
		t.Fatalf("expected zero-host prompt without expanding saved hosts, got %q", third)
	}
}

func waitForEcho(t *testing.T, rt *Runtime, done <-chan string, runID string) string {
	t.Helper()
	select {
	case status := <-done:
		view, err := rt.Get(runID)
		if err != nil {
			t.Fatal(err)
		}
		if status != RunStatusCompleted || view.Status != "completed" {
			t.Fatalf("echo run %s finished with %s/%s: %s", runID, status, view.Status, view.Error)
		}
		return view.Text
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for echo run %s", runID)
		return ""
	}
}

func TestRuntimeCachedWorkerExitsBeforeNewSession(t *testing.T) {
	rt, _, _, _, done := setupSecTestRuntime(t, "exit_before_next_session", false, 5*time.Second)
	for _, prompt := range []string{"first echo", "next echo"} {
		runID, err := rt.Start(model.PiRunRequest{Prompt: prompt, DriverID: "sec-acp"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if text := waitForEcho(t, rt, done, runID); !strings.Contains(text, prompt) {
			t.Fatalf("missing echo of %q", prompt)
		}
	}
}

func TestRuntimeCachedWorkerDoesNotReplay(t *testing.T) {
	for _, tc := range []struct{ behavior, want string }{
		{"reject_next_session", "session rejected"},
		{"exit_after_next_prompt", "ACP 代理进程意外退出"},
	} {
		t.Run(tc.behavior, func(t *testing.T) {
			rt, _, _, _, done := setupSecTestRuntime(t, tc.behavior, false, 5*time.Second)
			start := func(prompt string) string {
				t.Helper()
				id, err := rt.Start(model.PiRunRequest{Prompt: prompt, DriverID: "sec-acp"}, nil)
				if err != nil {
					t.Fatal(err)
				}
				return id
			}
			waitForEcho(t, rt, done, start("first echo"))
			id := start("do not replay")
			select {
			case status := <-done:
				view, err := rt.Get(id)
				if err != nil || status != RunStatusFailed || !strings.Contains(view.Error, tc.want) || view.Text != "" {
					t.Fatalf("unexpected retry or lost error: status=%s, error=%q, lookup=%v", status, view.Error, err)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("failed run did not finish")
			}
		})
	}
}

func TestBuildRunPromptEnforcesLocaleForThinkingAndReply(t *testing.T) {
	zhPrompt := buildRunPrompt(
		model.PiRunRequest{Prompt: "hello check status", Locale: "zh-CN"},
		`[{"ID":"h1","Name":"node-a"}]`,
		1,
		"h1",
		nil,
		[]model.AiMessage{{Role: "user", Content: "上一轮问候"}},
	)
	if !strings.Contains(zhPrompt, "【最高优先级语言铁律】") || !strings.Contains(zhPrompt, "内部思考与思考摘要") || !strings.Contains(zhPrompt, "arcssh_ask_user") || !strings.Contains(zhPrompt, "ask_question") {
		t.Fatalf("expected strict Chinese thinking/reply and ask_user rule in zh-CN prompt, got %q", zhPrompt)
	}
	if strings.Contains(zhPrompt, "Current Request:") || strings.Contains(zhPrompt, "Previous conversation") {
		t.Fatalf("expected zh-CN prompt scaffolding to avoid English headers, got %q", zhPrompt)
	}
	if !strings.Contains(zhPrompt, "用户: 上一轮问候") {
		t.Fatalf("expected localized Chinese history role label, got %q", zhPrompt)
	}

	tmpZh := t.TempDir()
	seedTempWorkspaceLocaleRules(tmpZh, "zh-CN")
	for _, name := range []string{"AGENTS.md", "CLAUDE.md"} {
		raw, err := os.ReadFile(filepath.Join(tmpZh, name))
		if err != nil {
			t.Fatalf("expected %s to be seeded: %v", name, err)
		}
		ruleText := string(raw)
		if !strings.Contains(ruleText, "语言铁律") {
			t.Fatalf("expected Chinese workspace rule in %s, got %q", name, ruleText)
		}
		for _, r := range ruleText {
			if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') {
				t.Fatalf("expected pure Chinese workspace rule without ASCII letters in %s, found %q in %q", name, r, ruleText)
			}
		}
	}

	tmpEn := t.TempDir()
	seedTempWorkspaceLocaleRules(tmpEn, "en")
	rawEn, err := os.ReadFile(filepath.Join(tmpEn, "AGENTS.md"))
	if err != nil || !strings.Contains(string(rawEn), "Language Rule (Highest Priority)") {
		t.Fatalf("expected English workspace rule in AGENTS.md, got %q err=%v", string(rawEn), err)
	}

	enPrompt := buildRunPrompt(
		model.PiRunRequest{Prompt: "帮我看看服务状态", Locale: "en"},
		"[]",
		0,
		"",
		nil,
		nil,
	)
	if !strings.Contains(enPrompt, "[Strict Language Requirement]") || !strings.Contains(enPrompt, "No SSH host is currently attached") {
		t.Fatalf("expected strict English thinking/reply rule in en prompt, got %q", enPrompt)
	}
}

func TestDetectEnvironmentCacheAndTrackerDetailSanitization(t *testing.T) {
	rt, statuses, _, mu, doneCh := setupSecTestRuntime(t, "readonly_and_trusted_read", true, 5*time.Second)
	skills, err := rt.ListSkills()
	if err != nil || len(skills) == 0 {
		t.Fatalf("expected builtin skills, got %+v err=%v", skills, err)
	}
	if _, err := rt.Config.SaveDriver(model.AgentDriverConfig{
		ID:       "sec-acp",
		Name:     "Sec ACP",
		Protocol: "acp-stdio",
		Command:  os.Args[0],
		Args:     []string{"-test.run=^TestMockACPSecurityAndEventsHelper$"},
		Env: map[string]string{
			"MOCK_ACP_SEC_MODE":     "1",
			"MOCK_ACP_SEC_BEHAVIOR": "readonly_and_trusted_read",
			"TEST_SKILL_PATH":       skills[0].Path,
			"TEST_SCHEMA_PATH":      skills[0].Path,
			"TEST_OUTSIDE_PATH":     filepath.Join(t.TempDir(), "x.txt"),
		},
		Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := rt.Start(
		model.PiRunRequest{Prompt: "check approval detail", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}},
	); err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for approval detail test")
	}
	mu.Lock()
	for _, s := range *statuses {
		if strings.EqualFold(strings.TrimSpace(s.Detail), "execute") {
			mu.Unlock()
			t.Fatalf("approval status leaked raw kind detail %q: %+v", s.Detail, s)
		}
	}
	mu.Unlock()

	// Verify DetectEnvironment 60s cache returns fast on second invocation.
	freshStart := time.Now()
	_ = rt.DetectEnvironmentFresh()
	freshDur := time.Since(freshStart)
	start := time.Now()
	cached := rt.DetectEnvironment()
	elapsed := time.Since(start)
	if len(cached.DetectedTools) == 0 || elapsed > 50*time.Millisecond || (freshDur > 100*time.Millisecond && elapsed > freshDur/5) {
		t.Fatalf("expected cached DetectEnvironment within 50ms (fresh=%v), got len=%d elapsed=%v", freshDur, len(cached.DetectedTools), elapsed)
	}
}

func TestArcSSHToolNormalizationAndHashedServerSuffix(t *testing.T) {
	// Ensure isKnownArcSSHTool covers every tool exported by mcpcore.Tools.
	for _, tool := range mcpcore.Tools {
		if !isKnownArcSSHTool(tool) {
			t.Fatalf("isKnownArcSSHTool missing mcpcore tool %q", tool)
		}
		if norm, ok := normalizeArcSSHToolName("arcssh_d283f580/" + tool); !ok || norm != tool {
			t.Fatalf("normalizeArcSSHToolName failed for hashed server tool %q: norm=%q ok=%v", tool, norm, ok)
		}
	}

	for _, okSrv := range []string{"arcssh", "arcssh_d283f580", "arcssh-a1b2c3d4", "ARCSSH_00FF"} {
		if !isArcSSHServerName(okSrv) {
			t.Fatalf("expected valid ArcSSH server name %q", okSrv)
		}
	}
	for _, badSrv := range []string{"", "other", "arcssh_evil", "arcssh_12", "arcssh_zzzz", "arcssh_d283f580_extra", "arcssh_0123456789abcdef0"} {
		if isArcSSHServerName(badSrv) {
			t.Fatalf("expected invalid ArcSSH server name %q to be rejected", badSrv)
		}
	}

	validCases := map[string]string{
		"arcssh_d283f580/arcssh_exec_readonly":       "arcssh_exec_readonly",
		"mcp__arcssh_d283f580__arcssh_ask_user":      "arcssh_ask_user",
		"arcssh_d283f580:arcssh_host_status":         "arcssh_host_status",
		"arcssh_d283f580__arcssh_exec_readonly":      "arcssh_exec_readonly",
		"mcp_arcssh_d283f580_arcssh_exec_readonly":   "arcssh_exec_readonly",
		"mcp(arcssh_d283f580/arcssh_exec_readonly)":  "arcssh_exec_readonly",
		"MCP Tool arcssh_d283f580/arcssh_ask_user":   "arcssh_ask_user",
		`mcp "arcssh_d283f580/arcssh_exec_readonly"`: "arcssh_exec_readonly",
		"arcssh-deadbeef/arcssh_sftp_read":           "arcssh_sftp_read",
		"arcssh_exec":                                "arcssh_exec",
	}
	for raw, want := range validCases {
		got, ok := normalizeArcSSHToolName(raw)
		if !ok || got != want {
			t.Fatalf("normalizeArcSSHToolName(%q) = (%q, %v), want (%q, true)", raw, got, ok, want)
		}
	}

	for _, bad := range []string{
		"",
		"arcssh_evil/arcssh_exec_readonly",
		"arcssh_d283f580",
		"arcssh_d283f580/unknown_tool",
		"ask_question",
		"other/arcssh_exec_readonly",
	} {
		if got, ok := normalizeArcSSHToolName(bad); ok {
			t.Fatalf("normalizeArcSSHToolName(%q) unexpectedly matched (%q)", bad, got)
		}
	}

	if norm, ro, ok := resolveControlledArcSSHTool("call_mcp_tool", json.RawMessage(`{"ServerName":"arcssh_d283f580","ToolName":"arcssh_exec_readonly"}`)); !ok || !ro || norm != "arcssh_exec_readonly" {
		t.Fatalf("call_mcp_tool hashed readonly unexpected: norm=%q ro=%v ok=%v", norm, ro, ok)
	}
	if norm, ro, ok := resolveControlledArcSSHTool("call_mcp_tool", json.RawMessage(`{"server_name":"arcssh_d283f580","tool_name":"arcssh_exec"}`)); !ok || ro || norm != "arcssh_exec" {
		t.Fatalf("call_mcp_tool hashed write unexpected: norm=%q ro=%v ok=%v", norm, ro, ok)
	}
	if _, _, ok := resolveControlledArcSSHTool("call_mcp_tool", json.RawMessage(`{"ServerName":"arcssh_evil","ToolName":"arcssh_exec_readonly"}`)); ok {
		t.Fatal("call_mcp_tool with forged server arcssh_evil must be rejected")
	}
	if norm, ro, ok := resolveControlledArcSSHTool("read_resource", json.RawMessage(`{"server":"arcssh_d283f580"}`)); !ok || !ro || norm != "read_resource" {
		t.Fatalf("read_resource hashed server unexpected: norm=%q ro=%v ok=%v", norm, ro, ok)
	}

	fakeHome := t.TempDir()
	t.Setenv("USERPROFILE", fakeHome)
	t.Setenv("HOME", fakeHome)
	rt := New(context.Background(), t.TempDir(), nil, func(string, any) {})
	okSchema := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "mcp", "arcssh_d283f580", "arcssh_exec_readonly.json")
	evilSchema := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "mcp", "arcssh_evil", "arcssh_exec_readonly.json")
	otherSchema := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "mcp", "other", "arcssh_exec_readonly.json")
	makeInput := func(p string) json.RawMessage {
		b, _ := json.Marshal(map[string]string{"Path": p})
		return b
	}
	if !rt.isTrustedInternalReadRequest("read_file", "read", makeInput(okSchema), "") {
		t.Fatalf("expected hashed arcssh schema read to be trusted: %s", okSchema)
	}
	if rt.isTrustedInternalReadRequest("read_file", "read", makeInput(evilSchema), "") {
		t.Fatalf("expected forged schema dir to be rejected: %s", evilSchema)
	}
	if rt.isTrustedInternalReadRequest("read_file", "read", makeInput(otherSchema), "") {
		t.Fatalf("expected other schema dir to be rejected: %s", otherSchema)
	}
	stepOut := filepath.Join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "steps", "28", "output.txt")
	plainTxt := filepath.Join(fakeHome, "Documents", "notes.txt")
	if !rt.isTrustedInternalReadRequest("read_file", "read", makeInput(stepOut), "") {
		t.Fatalf("expected agent step output spill file to be trusted: %s", stepOut)
	}
	if rt.isTrustedInternalReadRequest("read_file", "read", makeInput(plainTxt), "") {
		t.Fatalf("expected arbitrary txt outside .system_generated/steps/ to be rejected: %s", plainTxt)
	}
}

func TestACPParallelPermissionDoesNotBlockReadOnlyTool(t *testing.T) {
	rt, _, _, _, doneCh := setupSecTestRuntime(t, "parallel_perm_no_block", false, 5*time.Second)
	rt.ExternalPermissionHandler = func(_ context.Context, req ExternalPermissionRequest) (bool, error) {
		time.Sleep(120 * time.Millisecond)
		return true, nil
	}
	runID, err := rt.Start(
		model.PiRunRequest{Prompt: "test parallel perm", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}},
	)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for parallel_perm_no_block run")
	}
	view, err := rt.Get(runID)
	if err != nil {
		t.Fatal(err)
	}
	want := "402:selected:allow-1,401:selected:allow-1"
	if view.Text != want {
		t.Fatalf("expected readonly tool 402 to be approved before slow external tool 401:\n got: %q\nwant: %q", view.Text, want)
	}
}

func TestACPAutoRecoverAndFallbackOnEmptyReply(t *testing.T) {
	// 1. Auto-recover sends a follow-up summary prompt after external timeout and completes with recovered text.
	rt, _, _, _, doneCh := setupSecTestRuntime(t, "auto_recover_after_timeout", false, 5*time.Second)
	rt.ExternalPermissionHandler = func(_ context.Context, _ ExternalPermissionRequest) (bool, error) {
		return false, ErrPermissionTimeout
	}
	runID, err := rt.Start(
		model.PiRunRequest{Prompt: "排查端口连接数", Locale: "zh-CN", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}},
	)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case st := <-doneCh:
		if st != RunStatusCompleted {
			t.Fatalf("expected completed after auto-recover, got %q", st)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for auto_recover_after_timeout run")
	}
	view, err := rt.Get(runID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(view.Text, "recovered summary") {
		t.Fatalf("expected recovered summary text, got %q", view.Text)
	}

	// 2. If recovery still produces empty text, final message shows timeout explanation and status is failed.
	rt2, _, _, _, doneCh2 := setupSecTestRuntime(t, "empty_reply_fallback", false, 5*time.Second)
	rt2.ExternalPermissionHandler = func(_ context.Context, _ ExternalPermissionRequest) (bool, error) {
		return false, ErrPermissionTimeout
	}
	runID2, err := rt2.Start(
		model.PiRunRequest{Prompt: "排查端口连接数", Locale: "zh-CN", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}},
	)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case st := <-doneCh2:
		if st != RunStatusFailed {
			t.Fatalf("expected failed status when empty reply follows timeout, got %q", st)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for empty_reply_fallback run")
	}
	view2, err := rt2.Get(runID2)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(view2.Text, "审批超时") || view2.Status != "error" {
		t.Fatalf("expected timeout fallback message and error status, got status=%q text=%q", view2.Status, view2.Text)
	}
}

func TestACPPermissionHashedServerSuffixAndMetaToolName(t *testing.T) {
	rt, _, _, _, doneCh := setupSecTestRuntime(t, "hashed_suffix_readonly", false, 5*time.Second)
	var sawExt []string
	rt.ExternalPermissionHandler = func(_ context.Context, req ExternalPermissionRequest) (bool, error) {
		sawExt = append(sawExt, req.ToolName)
		return true, nil
	}
	runID, err := rt.Start(
		model.PiRunRequest{Prompt: "test hashed server suffix", HostIDs: []string{"h1"}, DriverID: "sec-acp"},
		[]model.HostSummary{{ID: "h1", Name: "srv"}},
	)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for hashed_suffix_readonly run")
	}
	view, err := rt.Get(runID)
	if err != nil {
		t.Fatal(err)
	}
	want := "ro=selected:allow-1|ask=selected:allow-1|wrap=selected:allow-1|meta=selected:allow-always|wr=selected:reject-1|askq=selected:reject-1|ext=selected:allow-1"
	if !strings.Contains(view.Text, want) {
		t.Fatalf("unexpected hashed suffix permission outcomes:\n got: %q\nwant: %q", view.Text, want)
	}
	if !slices.Equal(sawExt, []string{"other_srv/run_check"}) {
		t.Fatalf("expected only external non-ask_question tool to hit ExternalPermissionHandler, got %v", sawExt)
	}
}
