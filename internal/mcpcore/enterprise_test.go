package mcpcore

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestAsyncExecStartPollStopAndSecurityGuards(t *testing.T) {
	dir := t.TempDir()
	asked := make(chan model.McpApprovalRequest, 2)
	e, err := NewEngine(dir, func(name string, data any) {
		if name == "mcp:approval" {
			asked <- data.(model.McpApprovalRequest)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer e.Jobs.StopAll()

	p := e.Policy.Get()
	p.DefaultAccess = "full"
	p.CallConfirmation = "high_risk"
	if _, err := e.Policy.Save(p); err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary {
		return []model.HostSummary{
			{ID: "h-dev", Name: "dev-01", Host: "10.0.1.10"},
			{ID: "h-prod", Name: "prod-01", Host: "10.0.2.10", IsProduction: true},
		}
	}
	e.Secrets = func(id string) []string { return []string{"super-secret-db-pass"} }
	e.Hash = func(id string) (string, error) { return "hash-" + id, nil }

	startedCh := make(chan struct{}, 1)
	e.StartExec = func(ctx context.Context, args Args, emit func(chunk string)) (int, error) {
		emit("line-1 password=super-secret-db-pass\n")
		select {
		case startedCh <- struct{}{}:
		default:
		}
		<-ctx.Done()
		emit("stopped\n")
		return 130, ctx.Err()
	}

	// 1) Start safe diagnostic job asynchronously without approval.
	res, err := e.Call(context.Background(), Caller{Source: "pi-agent", HostIDs: []string{"h-dev"}}, "arcssh_exec_start",
		json.RawMessage(`{"hostId":"h-dev","command":"df -h","timeoutSec":60}`))
	if err != nil {
		t.Fatalf("exec_start failed: %v", err)
	}
	startMap := res.(map[string]any)
	jobID := startMap["jobId"].(string)
	if jobID == "" {
		t.Fatalf("expected non-empty jobId: %+v", startMap)
	}
	<-startedCh

	// 2) Cross-caller isolation: another caller cannot poll or stop this job.
	if _, err := e.Call(context.Background(), Caller{Source: "http-mcp"}, "arcssh_exec_poll",
		json.RawMessage(`{"jobId":"`+jobID+`"}`)); err == nil {
		t.Fatal("cross-caller poll should have been rejected")
	}

	// 3) Owner polls incremental output and verifies secret redaction.
	pollRes, err := e.Call(context.Background(), Caller{Source: "pi-agent", HostIDs: []string{"h-dev"}}, "arcssh_exec_poll",
		json.RawMessage(`{"jobId":"`+jobID+`","offsetBytes":0}`))
	if err != nil {
		t.Fatalf("exec_poll failed: %v", err)
	}
	pollMap := pollRes.(map[string]any)
	outStr := pollMap["output"].(string)
	if !strings.Contains(outStr, "line-1") || strings.Contains(outStr, "super-secret-db-pass") {
		t.Fatalf("unexpected poll output (redaction check): %q", outStr)
	}

	// 4) Stop running job.
	stopRes, err := e.Call(context.Background(), Caller{Source: "pi-agent", HostIDs: []string{"h-dev"}}, "arcssh_exec_stop",
		json.RawMessage(`{"jobId":"`+jobID+`"}`))
	if err != nil {
		t.Fatalf("exec_stop failed: %v", err)
	}
	if stopRes.(map[string]any)["status"] != "stopped" {
		t.Fatalf("expected stopped status, got %+v", stopRes)
	}

	// 5) High-risk command on production via arcssh_exec_start MUST trigger approval and forbid timed allow.
	done := make(chan error, 1)
	go func() {
		_, callErr := e.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_exec_start",
			json.RawMessage(`{"hostId":"h-prod","command":"rm -rf /tmp/old"}`))
		done <- callErr
	}()
	select {
	case req := <-asked:
		if !req.IsProduction || req.AllowTimed {
			t.Fatalf("production high-risk async exec must forbid timed grant: %+v", req)
		}
		if err := e.Approvals.Respond(req.RequestID, "deny"); err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for production approval on arcssh_exec_start")
	}
	if callErr := <-done; callErr == nil {
		t.Fatal("denied production async start should fail")
	}
}

func TestBatchReadonlyAtomicPrecheckAndConcurrency(t *testing.T) {
	dir := t.TempDir()
	e, err := NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	p := e.Policy.Get()
	p.Visibility = "selected"
	p.AllowedHostIDs = []string{"h1", "h2"}
	if _, err := e.Policy.Save(p); err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary {
		return []model.HostSummary{
			{ID: "h1", Name: "node-1", Host: "10.0.0.1"},
			{ID: "h2", Name: "node-2", Host: "10.0.0.2"},
			{ID: "h3", Name: "secret-node", Host: "10.0.0.3"},
		}
	}
	e.Hash = func(id string) (string, error) { return "h-" + id, nil }

	execCount := 0
	e.Run = func(_ context.Context, tool string, args Args) (any, error) {
		execCount++
		return map[string]any{"host": args.HostID, "stdout": "ok:" + args.HostID}, nil
	}

	// Non-readonly command rejected immediately.
	if _, err := e.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_exec_batch_readonly",
		json.RawMessage(`{"hostIds":["h1","h2"],"command":"rm -rf /tmp/x"}`)); err == nil {
		t.Fatal("mutating command should be denied in batch_readonly")
	}
	// Atomic all-or-nothing: h3 is hidden, so neither h1 nor h2 should run.
	if _, err := e.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_exec_batch_readonly",
		json.RawMessage(`{"hostIds":["h1","h3"],"command":"df -h"}`)); err == nil || execCount != 0 {
		t.Fatalf("expected atomic denial with 0 executions, err=%v execCount=%d", err, execCount)
	}
	// Valid 2-host concurrent readonly batch succeeds.
	res, err := e.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_exec_batch_readonly",
		json.RawMessage(`{"hostIds":["h1"],"hostNames":["node-2"],"command":"uptime"}`))
	if err != nil {
		t.Fatalf("batch_readonly failed: %v", err)
	}
	m := res.(map[string]any)
	if m["succeeded"] != 2 && m["succeeded"] != json.Number("2") {
		t.Fatalf("expected 2 succeeded, got %+v", m)
	}
}

func TestSessionIPPseudonymizationRoundTripAndPolicyReset(t *testing.T) {
	dir := t.TempDir()
	e, err := NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	enabled := true
	e.PseudonymizeEnabled = func() bool { return enabled }
	e.Hosts = func() []model.HostSummary {
		return []model.HostSummary{
			{ID: "h1", Name: "db-master", Host: "10.24.8.15", Port: 22},
		}
	}
	e.Hash = func(id string) (string, error) { return "h-" + id, nil }

	var seenCommand string
	e.Run = func(_ context.Context, tool string, args Args) (any, error) {
		seenCommand = args.Command
		return map[string]any{"stdout": "connected peer 10.24.8.15 and 192.168.10.50 on 127.0.0.1"}, nil
	}

	// Step 1: arcssh_list_hosts hides real IP behind session alias.
	listRes, err := e.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_list_hosts", nil)
	if err != nil {
		t.Fatal(err)
	}
	rawList, _ := json.Marshal(listRes)
	if strings.Contains(string(rawList), "10.24.8.15") || !strings.Contains(string(rawList), "[HOST_IP_01]") {
		t.Fatalf("expected pseudonymized host IP in list_hosts, got %s", string(rawList))
	}

	// Step 2: Caller passes alias [HOST_IP_01] back in command; Go restores real IP before execution
	// and pseudonymizes both IPs in output while keeping loopback 127.0.0.1 intact.
	execRes, err := e.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_exec_readonly",
		json.RawMessage(`{"hostName":"[HOST_IP_01]","command":"grep [HOST_IP_01] /var/log/app.log"}`))
	if err != nil {
		t.Fatalf("exec with pseudonym alias failed: %v", err)
	}
	if !strings.Contains(seenCommand, "10.24.8.15") || strings.Contains(seenCommand, "[HOST_IP_01]") {
		t.Fatalf("expected real IP restored before Run, got %q", seenCommand)
	}
	rawOut, _ := json.Marshal(execRes)
	if strings.Contains(string(rawOut), "10.24.8.15") || strings.Contains(string(rawOut), "192.168.10.50") {
		t.Fatalf("output leaked real IP: %s", string(rawOut))
	}
	if !strings.Contains(string(rawOut), "[HOST_IP_01]") || !strings.Contains(string(rawOut), "[HOST_IP_02]") || !strings.Contains(string(rawOut), "127.0.0.1") {
		t.Fatalf("expected deterministic aliases + intact loopback, got %s", string(rawOut))
	}

	// Step 3: Policy generation change wipes pseudonym tables immediately.
	p := e.Policy.Get()
	p.ApprovalTimeoutSec = 100
	if _, err := e.Policy.Save(p); err != nil {
		t.Fatal(err)
	}
	restored := e.Pseudonyms.RestoreString("external-mcp", "[HOST_IP_01]")
	if restored != "[HOST_IP_01]" {
		t.Fatalf("expected policy change to clear old pseudonym map, got %q", restored)
	}
}
