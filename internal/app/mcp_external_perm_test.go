package app

import (
	"arcssh/internal/piagent"
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestHandleExternalAgentPermissionApprovalAndAudit(t *testing.T) {
	dir := t.TempDir()
	a, err := New(dir, EmitterFunc(func(string, any) {}), Dialogs{})
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := Shutdown(ctx, a); err != nil {
			t.Fatalf("app.Shutdown failed: %v", err)
		}
	})

	if a.pi == nil || a.pi.ExternalPermissionHandler == nil {
		t.Fatal("expected startMCP to register ExternalPermissionHandler on a.pi")
	}

	waitPending := func() string {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			list, lErr := a.ListPendingMcpApprovals()
			if lErr != nil {
				t.Fatalf("ListPendingMcpApprovals failed: %v", lErr)
			}
			if len(list) == 1 {
				return list[0].RequestID
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatal("timed out waiting for external tool approval request")
		return ""
	}

	type permResult struct {
		allow bool
		err   error
	}

	// 1. 外部执行类工具：high_risk、禁止 1 小时免审、允许一次后返回 true。
	resCh := make(chan permResult, 1)
	go func() {
		allow, callErr := a.handleExternalAgentPermission(context.Background(), piagent.ExternalPermissionRequest{
			RunID:      "run-1",
			SessionID:  "sess-1",
			ToolCallID: "tc-1",
			ToolName:   "call_mcp_tool",
			Kind:       "execute",
			RawInput:   json.RawMessage(`{"ServerName":"other_srv","ToolName":"run_cmd","Arguments":{"command":"ls -la"}}`),
		})
		resCh <- permResult{allow: allow, err: callErr}
	}()

	reqID := waitPending()
	pending, _ := a.ListPendingMcpApprovals()
	req := pending[0]
	if req.CallerSource != "pi-agent-external" || req.Tool != "other_srv/run_cmd" || req.HostName != "外部 MCP · other_srv" || req.Command != "ls -la" || req.Risk != "high_risk" || req.AllowTimed {
		t.Fatalf("unexpected high-risk external approval request: %+v", req)
	}
	if err := a.RespondMcpApproval(reqID, "hour"); err == nil {
		t.Fatal("expected timed approval (hour) to be rejected for external tool")
	}
	if err := a.RespondMcpApproval(reqID, "once"); err != nil {
		t.Fatalf("RespondMcpApproval(once) failed: %v", err)
	}
	got := <-resCh
	if got.err != nil || !got.allow {
		t.Fatalf("expected allow=true after once approval, got %+v", got)
	}

	// 2. 外部只读搜索类工具：归类为 write（打开抽屉时可走内联确认卡片）、拒绝后返回 false。
	resCh2 := make(chan permResult, 1)
	go func() {
		allow, callErr := a.handleExternalAgentPermission(context.Background(), piagent.ExternalPermissionRequest{
			RunID:      "run-2",
			SessionID:  "sess-2",
			ToolCallID: "tc-2",
			ToolName:   "other_srv/search_docs",
			Kind:       "search",
			RawInput:   json.RawMessage(`{"query":"mysql max_connections"}`),
		})
		resCh2 <- permResult{allow: allow, err: callErr}
	}()

	reqID2 := waitPending()
	pending2, _ := a.ListPendingMcpApprovals()
	req2 := pending2[0]
	if req2.CallerSource != "pi-agent-external" || req2.Tool != "other_srv/search_docs" || req2.Risk != "write" || req2.AllowTimed {
		t.Fatalf("unexpected read-only external approval request: %+v", req2)
	}
	if err := a.RespondMcpApproval(reqID2, "deny"); err != nil {
		t.Fatalf("RespondMcpApproval(deny) failed: %v", err)
	}
	got2 := <-resCh2
	if got2.err != nil || got2.allow {
		t.Fatalf("expected allow=false after deny, got %+v", got2)
	}

	// 3. 审计日志完整记录 approved 和 denied。
	logs, err := a.ListMcpAudit(10)
	if err != nil {
		t.Fatalf("ListMcpAudit failed: %v", err)
	}
	var sawApproved, sawDenied bool
	for _, entry := range logs {
		if entry.CallerSource != "pi-agent-external" {
			continue
		}
		if entry.Tool == "other_srv/run_cmd" && entry.Decision == "approved" && entry.ApprovalDecision == "once" {
			sawApproved = true
		}
		if entry.Tool == "other_srv/search_docs" && entry.Decision == "denied" && entry.ApprovalDecision == "denied" {
			sawDenied = true
		}
	}
	if !sawApproved || !sawDenied {
		t.Fatalf("expected both approved and denied pi-agent-external audit logs, got %+v", logs)
	}
}
