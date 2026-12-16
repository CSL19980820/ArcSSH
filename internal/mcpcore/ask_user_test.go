package mcpcore

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestAskUserToolSchemaAndLifecycle(t *testing.T) {
	// Schema must expose arcssh_ask_user cleanly.
	sc := toolSchema("arcssh_ask_user")
	if sc["name"] != "arcssh_ask_user" {
		t.Fatalf("unexpected toolSchema name: %v", sc["name"])
	}

	dir := t.TempDir()
	askedCh := make(chan model.AiQuestionRequest, 4)
	resolvedCh := make(chan map[string]any, 4)

	e, err := NewEngine(dir, func(topic string, payload any) {
		switch topic {
		case "pi:ask_user":
			if req, ok := payload.(model.AiQuestionRequest); ok {
				askedCh <- req
			}
		case "pi:ask_user:resolved":
			if m, ok := payload.(map[string]any); ok {
				resolvedCh <- m
			}
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary {
		return []model.HostSummary{
			{ID: "h1", Name: "node-1", Host: "10.0.0.1", Port: 22},
			{ID: "h2", Name: "node-2", Host: "10.0.0.2", Port: 22},
		}
	}

	// Zero-host caller must receive 0 hosts from arcssh_list_hosts, yet still be allowed to call arcssh_ask_user.
	zeroCaller := Caller{Source: "pi-agent", HostIDs: []string{}, ReadOnly: true}
	hostsRes, err := e.Call(context.Background(), zeroCaller, "arcssh_list_hosts", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("arcssh_list_hosts failed: %v", err)
	}
	rawHosts, _ := json.Marshal(hostsRes)
	if strings.TrimSpace(string(rawHosts)) != "[]" {
		t.Fatalf("zero-host pi-agent caller leaked hosts: %s", string(rawHosts))
	}

	// 1. Answered flow with multiSelect alias, string options, and custom text.
	resCh := make(chan any, 1)
	errCh := make(chan error, 1)
	go func() {
		out, callErr := e.Call(context.Background(), zeroCaller, "arcssh_ask_user", json.RawMessage(`{
			"title": "排查范围确认",
			"questions": [
				{
					"id": "host_pick",
					"header": "目标主机",
					"question": "你想排查哪几台主机？",
					"is_multi_select": true,
					"options": [
						{"label": "生产库-1", "description": "主节点"},
						{"label": "缓存-2", "description": "从节点"}
					]
				},
				{
					"question": "要检查哪些指标？",
					"options": ["CPU", "内存", "磁盘"]
				}
			]
		}`))
		errCh <- callErr
		resCh <- out
	}()

	var req1 model.AiQuestionRequest
	select {
	case req1 = <-askedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for pi:ask_user")
	}
	if req1.Title != "排查范围确认" || len(req1.Questions) != 2 || !req1.Questions[0].MultiSelect || req1.Questions[1].ID != "q2" {
		t.Fatalf("unexpected parsed question request: %+v", req1)
	}
	if len(e.AskUser.ListPending()) != 1 {
		t.Fatalf("expected 1 pending question, got %d", len(e.AskUser.ListPending()))
	}

	if err := e.AskUser.Respond(model.AiQuestionResponse{
		RequestID: req1.RequestID,
		Answers: []model.AiQuestionAnswer{
			{QuestionID: "host_pick", Selected: []string{"生产库-1"}, CustomText: "附带看下 nginx"},
			{QuestionID: "q2", Selected: []string{"内存"}},
		},
	}); err != nil {
		t.Fatal(err)
	}

	if callErr := <-errCh; callErr != nil {
		t.Fatalf("arcssh_ask_user returned error: %v", callErr)
	}
	out1 := <-resCh
	rawOut1, _ := json.Marshal(out1)
	if !strings.Contains(string(rawOut1), `"status":"answered"`) || !strings.Contains(string(rawOut1), "附带看下 nginx") {
		t.Fatalf("unexpected answered payload: %s", string(rawOut1))
	}
	select {
	case <-resolvedCh:
	case <-time.After(time.Second):
		t.Fatal("expected pi:ask_user:resolved event")
	}

	// 2. Cancelled shorthand question flow.
	go func() {
		out, callErr := e.Call(context.Background(), zeroCaller, "arcssh_ask_user", json.RawMessage(`{
			"question": "是否继续执行重启？",
			"options": ["仅检查日志", "重启服务"]
		}`))
		errCh <- callErr
		resCh <- out
	}()
	var req2 model.AiQuestionRequest
	select {
	case req2 = <-askedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for second pi:ask_user")
	}
	if err := e.AskUser.Respond(model.AiQuestionResponse{RequestID: req2.RequestID, Cancelled: true}); err != nil {
		t.Fatal(err)
	}
	if callErr := <-errCh; callErr != nil {
		t.Fatalf("cancelled arcssh_ask_user returned error: %v", callErr)
	}
	rawOut2, _ := json.Marshal(<-resCh)
	if !strings.Contains(string(rawOut2), `"status":"cancelled"`) {
		t.Fatalf("expected cancelled payload, got %s", string(rawOut2))
	}

	// 3. Context cancellation cleans up pending entry immediately without leaking.
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		out, callErr := e.Call(ctx, zeroCaller, "arcssh_ask_user", json.RawMessage(`{
			"question": "测试中断",
			"options": ["A", "B"]
		}`))
		errCh <- callErr
		resCh <- out
	}()
	select {
	case <-askedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for third pi:ask_user")
	}
	cancel()
	callErr3 := <-errCh
	<-resCh
	if !errors.Is(callErr3, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", callErr3)
	}
	if len(e.AskUser.ListPending()) != 0 {
		t.Fatalf("expected 0 pending questions after context cancel, got %d", len(e.AskUser.ListPending()))
	}

	// 4. Headless engine without UI returns explicit error instead of blocking.
	roEng, err := NewReadOnlyEngine(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	_, headlessErr := roEng.Call(context.Background(), zeroCaller, "arcssh_ask_user", json.RawMessage(`{
		"question": "无UI环境",
		"options": ["A"]
	}`))
	if headlessErr == nil || !strings.Contains(headlessErr.Error(), "desktop UI") {
		t.Fatalf("expected desktop UI error on headless engine, got %v", headlessErr)
	}
}
