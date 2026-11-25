package mcpcore

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestApprovalDrift(t *testing.T) {
	for _, change := range []string{"host", "policy", "none"} {
		t.Run(change, func(t *testing.T) {
			dir := t.TempDir()
			asked := make(chan model.McpApprovalRequest, 1)
			engine, err := NewEngine(dir, func(name string, data any) {
				if name == "mcp:approval" {
					asked <- data.(model.McpApprovalRequest)
				}
			})
			if err != nil {
				t.Fatal(err)
			}
			p := engine.Policy.Get()
			p.CustomRules = []model.McpCustomRule{{Pattern: "uptime", Enabled: true, Action: "require_approval"}}
			if _, err = engine.Policy.Save(p); err != nil {
				t.Fatal(err)
			}
			engine.Hosts = func() []model.HostSummary { return []model.HostSummary{{ID: "h", Name: "server"}} }
			binding := "before"
			engine.Hash = func(string) (string, error) { return binding, nil }
			called := false
			engine.Run = func(context.Context, string, Args) (any, error) { called = true; return "ok", nil }
			result := make(chan error, 1)
			go func() {
				_, err := engine.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_exec", json.RawMessage(`{"hostId":"h","command":"uptime"}`))
				result <- err
			}()
			req := <-asked
			if req.AllowTimed || req.Command != "uptime" || len(engine.Approvals.ListPending()) != 1 {
				t.Fatal(req)
			}
			if engine.Approvals.Respond(req.RequestID, "hour") == nil {
				t.Fatal("force-confirm cached")
			}
			switch change {
			case "host":
				binding = "after"
			case "policy":
				p.DefaultAccess = "none"
				if _, err = engine.Policy.Save(p); err != nil {
					t.Fatal(err)
				}
			}
			if err = engine.Approvals.Respond(req.RequestID, "once"); err != nil {
				t.Fatal(err)
			}
			err = <-result
			if change == "none" {
				if err != nil || !called {
					t.Fatal(err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "drift") || called {
				t.Fatalf("drift: %v, called=%v", err, called)
			}
			if len(engine.Approvals.ListPending()) != 0 {
				t.Fatal("pending after settle")
			}
			if err := engine.Approvals.Respond(req.RequestID, "once"); err == nil {
				t.Fatal("replayed approval")
			}
		})
	}
}
func TestPolicyAndClassification(t *testing.T) {
	p := defaults()
	p.GroupRules["g"] = "write"
	p.HostRules["h"] = "full"
	h := model.HostSummary{ID: "h", GroupID: "g"}
	for _, v := range []string{"false", "0", "", "unknown", "true", "1"} {
		t.Setenv("ARCSSH_MCP_ALLOW_WRITES", v)
		want := model.McpAccessLevel("read")
		if AllowsWrites(v) {
			want = "full"
		}
		if Access(p, h, false) != want {
			t.Fatal(v)
		}
	}
	delete(p.HostRules, "h")
	if Access(p, h, false) != "write" {
		t.Fatal("group scope")
	}
	delete(p.GroupRules, "g")
	if Access(p, h, false) != "read" {
		t.Fatal("default scope")
	}
	for _, cmd := range []string{"uname | wc", "pwd && id", "tail > file", "sh -c foo", "echo a\nwhoami", "find /tmp -delete", "date -s tomorrow"} {
		if Classify("arcssh_exec", cmd, "", "", nil).Required == "read" {
			t.Fatal(cmd)
		}
	}
	if c := Classify("arcssh_exec", "rm file", "", "", nil); c.Required != "full" || !c.Irreversible {
		t.Fatal(c)
	}
	if c := Classify("arcssh_sftp_write", "", "/etc/passwd", "", nil); c.Risk != "high_risk" {
		t.Fatal(c)
	}
	p.CustomRules = []model.McpCustomRule{{Enabled: true, Action: "deny", Pattern: "[", IsRegex: true}}
	if normalize(&p) == nil {
		t.Fatal("invalid regex accepted")
	}
	p.CustomRules[0].Pattern = "secret"
	if c := Classify("arcssh_exec", "uptime", "", "secret", p.CustomRules); c.Deny == "" {
		t.Fatal(c)
	}
}
func TestScopedResourcesAndAudit(t *testing.T) {
	dir := t.TempDir()
	e, err := NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary {
		return []model.HostSummary{{ID: "mine", Note: "local-note"}, {ID: "hidden"}}
	}
	caller := Caller{Source: "pi-agent", HostIDs: []string{"mine"}}
	r := e.Handle(context.Background(), caller, []byte(`{"jsonrpc":"2.0","id":0,"method":"resources/read","params":{"uri":"arcssh://hosts"}}`))
	encoded, _ := json.Marshal(r)
	if strings.Contains(string(encoded), "hidden") || !strings.Contains(string(encoded), "mine") {
		t.Fatal(string(encoded))
	}
	if _, err = e.Call(context.Background(), caller, "arcssh_host_status", []byte(`{"hostId":"hidden"}`)); err == nil {
		t.Fatal("out-of-scope host")
	}
	b, err := os.ReadFile(filepath.Join(dir, "mcp-audit.jsonl"))
	if err != nil || strings.Contains(string(b), "local-note") {
		t.Fatal("audit", err)
	}
	rows, err := e.Audit.List(1)
	if err != nil || len(rows) != 1 || rows[0].Decision != "policy_denied" {
		t.Fatal(rows, err)
	}
}

func TestArbitraryExecAndNineTools(t *testing.T) {
	dir := t.TempDir()
	e, err := NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary { return []model.HostSummary{{ID: "h1", Name: "srv1"}} }
	e.Hash = func(string) (string, error) { return "hash-1", nil }

	listResp := e.Handle(context.Background(), Caller{Source: "external-mcp"}, []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	encoded, _ := json.Marshal(listResp)
	for _, name := range []string{"arcssh_sftp_list", "arcssh_sftp_read", "arcssh_sftp_write", "arcssh_sftp_relay", "arcssh_exec"} {
		if !strings.Contains(string(encoded), name) {
			t.Fatalf("missing tool %s in tools/list: %s", name, string(encoded))
		}
	}
	if strings.Contains(string(encoded), `"enum"`) {
		t.Fatalf("arcssh_exec should accept arbitrary commands without fixed enum: %s", string(encoded))
	}

	if c := Classify("arcssh_exec", "cat /var/log/app.log", "", "", nil); c.Required != "read" || c.Risk != "read" {
		t.Fatal("expected safe read cat:", c)
	}
	if c := Classify("arcssh_exec", "cat /etc/shadow", "", "", nil); c.Required != "full" || c.Risk != "high_risk" {
		t.Fatal("expected sensitive read escalation:", c)
	}
	if c := Classify("arcssh_exec", "systemctl status nginx", "", "", nil); c.Required != "write" || c.Risk != "write" {
		t.Fatal("expected write classification:", c)
	}
	if c := Classify("arcssh_exec", "systemctl restart nginx", "", "", nil); c.Required != "full" || c.Risk != "high_risk" || c.Irreversible {
		t.Fatal("expected reversible high_risk:", c)
	}
	if c := Classify("arcssh_sftp_write", "", "/tmp/cfg.yml", "", nil); c.Required != "write" || c.Risk != "write" {
		t.Fatal("expected sftp write normal path:", c)
	}
	if c := Classify("arcssh_sftp_relay", "", "/etc/hosts", "", nil); c.Required != "full" || c.Risk != "high_risk" {
		t.Fatal("expected sftp relay sensitive path:", c)
	}
}

func TestExecTimedGrantAndRelayDrift(t *testing.T) {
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
	p := e.Policy.Get()
	p.DefaultAccess = "full"
	if _, err := e.Policy.Save(p); err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary {
		return []model.HostSummary{{ID: "h1", Name: "src"}, {ID: "h2", Name: "dst"}}
	}
	srcHash, dstHash := "src-1", "dst-1"
	e.Hash = func(id string) (string, error) {
		if id == "h1" {
			return srcHash, nil
		}
		return dstHash, nil
	}
	runs := 0
	e.Run = func(ctx context.Context, tool string, args Args) (any, error) {
		runs++
		return map[string]any{"tool": tool, "srcBind": args.Binding, "dstBind": args.DstBinding}, nil
	}

	// Reversible high-risk command supports 1h timed grant on second invocation.
	for i := 0; i < 2; i++ {
		done := make(chan error, 1)
		go func() {
			_, callErr := e.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_exec", json.RawMessage(`{"hostId":"h1","command":"systemctl restart app"}`))
			done <- callErr
		}()
		if i == 0 {
			req := <-asked
			if !req.AllowTimed {
				t.Fatal("expected AllowTimed true for reversible restart")
			}
			if err := e.Approvals.Respond(req.RequestID, "hour"); err != nil {
				t.Fatal(err)
			}
		}
		if callErr := <-done; callErr != nil {
			t.Fatal(callErr)
		}
	}
	if runs != 2 {
		t.Fatalf("expected 2 runs, got %d", runs)
	}

	// Dual-host relay must reject if source host config drifts during approval wait.
	done := make(chan error, 1)
	go func() {
		_, callErr := e.Call(context.Background(), Caller{Source: "external-mcp"}, "arcssh_sftp_relay", json.RawMessage(`{"srcHostId":"h1","srcPath":"/tmp/a","dstHostId":"h2","dstPath":"/etc/a"}`))
		done <- callErr
	}()
	req := <-asked
	srcHash = "src-drifted"
	if err := e.Approvals.Respond(req.RequestID, "once"); err != nil {
		t.Fatal(err)
	}
	if callErr := <-done; callErr == nil || !strings.Contains(callErr.Error(), "drift") {
		t.Fatalf("expected dual-host drift error, got %v", callErr)
	}
}
