package mcpcore

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// FormChannel belongs to an initialized transport, never to tool arguments.
type FormChannel struct {
	Session string
	Send    func([]byte) error
	Refresh func() error
	parent  string
}

func (c Caller) external() bool {
	return c.Source == "external-mcp" || c.Source == "http-mcp"
}

func SupportsForms(raw []byte) bool {
	var init struct {
		Method string
		Params struct {
			ProtocolVersion string
			Capabilities    struct{ Elicitation map[string]json.RawMessage }
		}
	}
	if json.Unmarshal(raw, &init) != nil || init.Method != "initialize" || negotiateProtocolVersion(init.Params.ProtocolVersion) == "2025-03-26" {
		return false
	}
	modes := init.Params.Capabilities.Elicitation
	form, ok := modes["form"]
	return modes != nil && (len(modes) == 0 || (ok && len(form) > 0 && form[0] == '{'))
}

const (
	allowOnce    = "放行本次"
	allowSession = "本次会话放行同类命令"
)

func commandForm(r model.McpApprovalRequest) []byte {
	field := "execute"
	choice := object{"type": "boolean", "title": "仅执行本次命令"}
	if r.RequireConfirmWord != "" {
		field = "confirmWord"
		choice = object{"type": "string", "title": "输入 " + r.RequireConfirmWord + " 放行本次"}
	} else if r.SessionScope != "" {
		field = "approval"
		choice = object{"type": "string", "title": "放行范围", "enum": []string{allowOnce, allowSession}}
	}
	risk := "命令"
	if r.Risk == "high_risk" {
		risk = "高危命令"
	}
	if r.RiskLevel == "critical" {
		risk = "极高危命令"
	}
	target := r.HostName
	if r.IsProduction {
		target = "【生产环境】" + target
	}
	mode := "执行"
	if r.Tool == "arcssh_exec_start" {
		mode = "后台执行"
	}
	msg := fmt.Sprintf("是否在「%s」%s这条%s？\n\n%s", target, mode, risk, r.Command)
	if len(r.Reasons) > 0 {
		msg += "\n\n" + strings.Join(r.Reasons, "\n")
	}
	if r.SessionScope != "" {
		msg += "\n\n同类仅限本次 MCP 会话、同一主机及等价命令"
		if r.SessionScope != r.Command {
			msg += "\n" + r.SessionScope
		}
	}
	raw, _ := json.Marshal(object{"jsonrpc": "2.0", "id": r.RequestID, "method": "elicitation/create",
		"params": object{"message": msg, "requestedSchema": object{"type": "object", "properties": object{field: choice}, "required": []string{field}}}})
	return raw
}

func (e *Engine) confirmInClient(ctx context.Context, c Caller, req model.McpApprovalRequest, seconds int) (string, error) {
	// 只发送核对命令需要的字段，桌面弹窗继续使用本地原文。
	clean := req
	secrets := e.hostSecrets(req.HostID)
	redact := func(s string) string {
		s = RedactText(s, secrets)
		if e.isPseudonymizeEnabled() && e.Pseudonyms != nil {
			s = e.Pseudonyms.PseudonymizeString(c.Source, s)
		}
		return s
	}
	clean.HostName = redact(req.HostName)
	if clean.HostName == "" {
		clean.HostName = req.HostID
	}
	clean.Command = redact(req.Command)
	if clean.Command != req.Command || redact(req.SessionScope) != req.SessionScope {
		clean.SessionScope = ""
	}
	clean.Reasons = make([]string, len(req.Reasons))
	for i, s := range req.Reasons {
		clean.Reasons[i] = redact(s)
	}
	clean.AllowTimed = false
	decision, err := e.Approvals.wait(ctx, clean, seconds, c.Form)
	if err == nil && (decision == "once" || decision == "session") && c.Form.Refresh != nil {
		err = c.Form.Refresh()
	}
	if err != nil || decision != "unsupported" {
		return decision, err
	}
	// 仅方法不受支持时回到桌面。取消、拒绝、断开连接均不能再次询问。
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return e.waitApproval(ctx, req, seconds)
}

// HandleFormReply consumes only a matching JSON-RPC response or cancellation.
// A normal tool call cannot supply approval, even if its arguments contain "execute".
func (a *Approvals) HandleFormReply(session string, raw []byte) bool {
	if session == "" {
		return false
	}
	var reply struct {
		JSONRPC, Method string
		ID              json.RawMessage
		Params          struct{ RequestID json.RawMessage }
		Result          json.RawMessage
		Error           *struct{ Code int }
	}
	if json.Unmarshal(raw, &reply) != nil || reply.JSONRPC != "2.0" {
		return false
	}
	if reply.Method == "notifications/cancelled" && len(reply.Params.RequestID) > 0 {
		a.mu.Lock()
		var id string
		for k, v := range a.pending {
			if v.session == session && v.parent == string(reply.Params.RequestID) {
				id = k
				break
			}
		}
		a.mu.Unlock()
		return id != "" && a.settle(id, session, "deny") == nil
	}
	var id string
	if reply.Method != "" || json.Unmarshal(reply.ID, &id) != nil || id == "" {
		return false
	}
	a.mu.Lock()
	p, ok := a.pending[id]
	a.mu.Unlock()
	if !ok || p.session != session {
		return false
	}
	decision := "deny"
	var answer struct {
		Action  string
		Content struct {
			Execute     bool
			Approval    string
			ConfirmWord string
		}
	}
	switch {
	case time.Now().UnixMilli() >= p.req.ExpiresAt:
		decision = "timeout"
	case reply.Error != nil:
		if reply.Error.Code == -32601 && len(reply.Result) == 0 {
			decision = "unsupported"
		}
	case json.Unmarshal(reply.Result, &answer) == nil && answer.Action == "accept":
		word := p.req.RequireConfirmWord
		switch {
		case word != "":
			if strings.TrimSpace(answer.Content.ConfirmWord) == word {
				decision = "once"
			}
		case p.req.SessionScope != "":
			switch answer.Content.Approval {
			case allowOnce:
				decision = "once"
			case allowSession:
				decision = "session"
			}
		case answer.Content.Execute:
			decision = "once"
		}
	}
	return a.settle(id, session, decision) == nil
}
