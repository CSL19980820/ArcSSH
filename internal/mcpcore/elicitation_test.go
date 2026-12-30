package mcpcore

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestClientFormCapabilities(t *testing.T) {
	for _, tc := range []struct {
		version, cap string
		want         bool
	}{
		{"2025-03-26", `{"elicitation":{}}`, false},
		{"2025-06-18", `{"elicitation":{}}`, true},
		{"2025-11-25", `{"elicitation":{"form":{}}}`, true},
		{"2025-11-25", `{"elicitation":{"url":{}}}`, false},
		{"2025-11-25", `{}`, false},
	} {
		msg := fmt.Sprintf(`{"method":"initialize","params":{"protocolVersion":%q,"capabilities":%s}}`, tc.version, tc.cap)
		if SupportsForms([]byte(msg)) != tc.want {
			t.Error(msg)
		}
	}
}

func TestClientCommandApproval(t *testing.T) {
	for _, tc := range []struct {
		name, command, reply string
		runs, desktop        int
	}{
		{"accept", "/opt/start.sh", `"result":{"action":"accept","content":{"execute":true}}`, 1, 0},
		{"unchecked", "/opt/start.sh", `"result":{"action":"accept","content":{"execute":false}}`, 0, 0},
		{"cancel", "/opt/start.sh", `"result":{"action":"cancel"}`, 0, 0},
		{"decline", "/opt/start.sh", `"result":{"action":"decline"}`, 0, 0},
		{"missing", "/opt/start.sh", `"result":{"action":"accept"}`, 0, 0},
		{"client error", "/opt/start.sh", `"error":{"code":-32603}`, 0, 0},
		{"unsupported", "/opt/start.sh", `"error":{"code":-32601}`, 1, 1},
		{"no capability", "/opt/start.sh", "", 1, 1},
		{"critical without word", "systemctl stop sshd", `"result":{"action":"accept","content":{"execute":true}}`, 0, 0},
		{"critical with word", "systemctl stop sshd", `"result":{"action":"accept","content":{"confirmWord":"CONFIRM"}}`, 1, 0},
		{"cancel notification", "/opt/start.sh", "cancel", 0, 0},
		{"policy changed", "/opt/start.sh", "change", 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e, err := NewEngine(t.TempDir(), nil)
			if err != nil {
				t.Fatal(err)
			}
			p := e.Policy.Get()
			p.DefaultAccess = "write"
			p.CallConfirmation = "off"
			if _, err = e.Policy.Save(p); err != nil {
				t.Fatal(err)
			}
			e.Hosts = func() []model.HostSummary { return []model.HostSummary{{ID: "h", Name: "demo", IsProduction: true}} }
			e.Secrets = func(string) []string { return []string{"demo-private-value"} }
			var runs, desktop, prompts int
			e.Run = func(_ context.Context, _ string, args Args) (any, error) { runs++; return "ok", nil }
			e.ApprovalHandler = func(_ context.Context, r model.McpApprovalRequest, _ int) (string, error) {
				desktop++
				if r.AllowTimed || r.Risk != "high_risk" {
					t.Fatal(r)
				}
				return "once", nil
			}
			c := Caller{Source: "http-mcp"}
			if tc.reply != "" {
				c.Form = &FormChannel{Session: "test", Send: func(raw []byte) error {
					prompts++
					var msg struct{ ID, Method string }
					if err := json.Unmarshal(raw, &msg); err != nil || msg.Method != "elicitation/create" || !strings.Contains(string(raw), "生产环境") || strings.Contains(string(raw), "demo-private-value") {
						t.Fatalf("bad form %s", raw)
					}
					if len(e.Approvals.ListPending()) != 0 || e.Approvals.Respond(msg.ID, "once") == nil {
						t.Fatal("also exposed to desktop")
					}
					switch tc.reply {
					case "cancel":
						if !e.Approvals.HandleFormReply("test", []byte(`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}`)) {
							t.Fatal("not cancelled")
						}
					case "change":
						p.EmergencyReadOnly = true
						_, err := e.Policy.Save(p)
						return err
					default:
						reply := []byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,%s}`, msg.ID, tc.reply))
						if e.Approvals.HandleFormReply("other", reply) || !e.Approvals.HandleFormReply("test", reply) || e.Approvals.HandleFormReply("test", reply) {
							t.Fatal("wrong session or replay accepted")
						}
					}
					return nil
				}}
			}
			raw := fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"arcssh_exec","arguments":{"hostId":"h","command":%q}}}`, tc.command+" demo-private-value")
			result := e.Handle(t.Context(), c, []byte(raw)).(object)["result"].(object)
			if result["isError"] != (tc.runs == 0) || runs != tc.runs || desktop != tc.desktop || (tc.reply != "" && prompts != 1) {
				t.Fatalf("runs=%d, desktop=%d, prompts=%d, result=%v", runs, desktop, prompts, result)
			}
		})
	}
}
