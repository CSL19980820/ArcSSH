package mcpcore

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"fmt"
	"testing"
)

func TestServiceCommandScope(t *testing.T) {
	for command, want := range map[string]string{
		"systemctl  restart demo":                    "systemctl restart demo.service",
		"systemctl --no-pager restart demo.service":  "systemctl restart demo.service",
		"docker restart demo":                        "docker container restart demo",
		"docker container restart demo":              "docker container restart demo",
		"/opt/app/bin/appctl.sh start -m standalone": "/opt/app/bin/appctl.sh start -m standalone",
		"systemctl restart demo other":               "",
		"systemctl restart demo.service\nwhoami":     "",
		"systemctl restart demo && echo extra":       "",
		"systemctl restart demo*":                    "",
		"systemctl restart ${unit}":                  "",
		"systemctl restart demo > file":              "",
		"systemctl restart sshd.service":             "",
		"systemctl stop networking":                  "",
		"sudo systemctl restart demo":                "",
		"docker restart --time 60 demo":              "",
		"/opt/app.sh start $(echo extra)":            "",
		"/opt/app.sh start; echo extra":              "",
		"rm -r /tmp/example":                         "",
	} {
		if got := serviceCommandScope(command); got != want {
			t.Errorf("%q => %q, want %q", command, got, want)
		}
	}
}

func TestCommandSessionApproval(t *testing.T) {
	e, err := NewEngine(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	p := e.Policy.Get()
	p.DefaultAccess = "write"
	p.CallConfirmation = "off"
	p.CustomRules = []model.McpCustomRule{{Enabled: true, Pattern: "manual", Action: "require_approval"}}
	if _, err = e.Policy.Save(p); err != nil {
		t.Fatal(err)
	}
	e.Hosts = func() []model.HostSummary {
		return []model.HostSummary{{ID: "h"}, {ID: "other"}, {ID: "prod", IsProduction: true}}
	}
	hash := "initial"
	e.Hash = func(string) (string, error) { return hash, nil }
	var prompts, runs int
	accept := true
	e.ApprovalHandler = func(_ context.Context, r model.McpApprovalRequest, _ int) (string, error) {
		prompts++
		if accept {
			if r.SessionScope != "systemctl restart demo.service" || r.AllowTimed {
				t.Fatal(r)
			}
			return "session", nil
		}
		if (r.HostID == "prod" || r.Command == "systemctl restart manual" || r.RiskLevel == "critical") && r.SessionScope != "" {
			t.Errorf("unexpected scope: %#v", r)
		}
		return "deny", nil
	}
	e.Run = func(context.Context, string, Args) (any, error) { runs++; return "ok", nil }
	c := Caller{Source: "pi-agent", HostIDs: []string{"h", "other", "prod"}, CommandSession: &CommandSession{}}
	call := func(c Caller, host, cmd, tool string, ok, ask bool) {
		t.Helper()
		before, prev := prompts, runs
		raw := json.RawMessage(fmt.Sprintf(`{"hostId":%q,"command":%q}`, host, cmd))
		_, err := e.Call(t.Context(), c, tool, raw)
		if (err == nil) != ok || (prompts > before) != ask || (runs > prev) != ok {
			t.Fatalf("%q %s: err=%v, prompts=%d, runs=%d", cmd, host, err, prompts-before, runs-prev)
		}
	}
	const action = "systemctl restart demo"
	const exec = "arcssh_exec"
	call(c, "h", action, exec, true, true)
	accept = false
	call(c, "h", action+".service", exec, true, false)
	log, err := e.Audit.List(2)
	if err != nil || len(log) != 2 || log[0].ApprovalDecision != "cached_session" || log[1].ApprovalDecision != "approved_session" {
		t.Fatal(log, err)
	}
	call(c, "other", action, exec, false, true)
	call(c, "prod", action, exec, false, true)
	call(c, "h", "systemctl restart manual", exec, false, true)
	call(c, "h", "systemctl stop sshd", exec, false, true)
	call(c, "h", "systemctl stop demo", exec, false, true)
	call(c, "h", "systemctl restart demo2", exec, false, true)
	call(c, "h", action+" && echo more", exec, false, true)
	call(c, "h", action, "arcssh_exec_start", false, true)
	other := c
	other.CommandSession = &CommandSession{}
	call(other, "h", action, exec, false, true)
	other = c
	other.ReadOnly = true
	call(other, "h", action, exec, false, false)
	hash = "changed"
	call(c, "h", action, exec, false, true)
	hash = "initial"
	e.InvalidatePendingAndGrants("host_changed")
	call(c, "h", action, exec, false, true)
	accept = true
	call(c, "h", action, exec, true, true)
	accept = false
	if _, err = e.Policy.Save(p); err != nil {
		t.Fatal(err)
	}
	call(c, "h", action, exec, false, true)
}

func TestRejectUnrequestedSessionApproval(t *testing.T) {
	var a *Approvals
	a = NewApprovals(func(event string, val any) {
		if event != "mcp:approval" {
			return
		}
		req := val.(model.McpApprovalRequest)
		if a.Respond(req.RequestID, "session") == nil {
			t.Fatal("unexpected grant")
		}
		if err := a.Respond(req.RequestID, "deny"); err != nil {
			t.Fatal(err)
		}
	})
	if result, err := a.Wait(t.Context(), model.McpApprovalRequest{IsProduction: true}, 1); err != nil || result != "deny" {
		t.Fatal(result, err)
	}
}
