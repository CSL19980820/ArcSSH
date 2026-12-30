package mcpcore

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type Caller struct {
	Source         string
	Transport      string
	ClientName     string
	ClientVersion  string
	HostIDs        []string
	ReadOnly       bool
	Form           *FormChannel
	CommandSession *CommandSession
}

func (c Caller) permits(id string) bool {
	return c.Source != "pi-agent" || slices.Contains(c.HostIDs, id)
}

func (c Caller) resolvedTransport() string {
	if c.Transport != "" {
		return c.Transport
	}
	switch c.Source {
	case "http-mcp":
		return "http"
	case "pi-agent":
		return "pi"
	default:
		return "stdio"
	}
}

type Args struct {
	Binding        string   `json:"-"`
	DstBinding     string   `json:"-"`
	HostID         string   `json:"hostId"`
	HostName       string   `json:"hostName"`
	Command        string   `json:"command"`
	Path           string   `json:"path"`
	RemoteDir      string   `json:"remoteDir"`
	Content        string   `json:"content"`
	ShowHidden     bool     `json:"showHidden"`
	Lines          int      `json:"lines"`
	OffsetBytes    int64    `json:"offsetBytes"`
	MaxBytes       int      `json:"maxBytes"`
	TimeoutSec     int      `json:"timeoutSec"`
	SrcHostID      string   `json:"srcHostId"`
	SrcHostName    string   `json:"srcHostName"`
	SrcPath        string   `json:"srcPath"`
	DstHostID      string   `json:"dstHostId"`
	DstHostName    string   `json:"dstHostName"`
	DstPath        string   `json:"dstPath"`
	JobID          string   `json:"jobId"`
	HostIDs        []string `json:"hostIds"`
	HostNames      []string `json:"hostNames"`
	MaxConcurrency int      `json:"maxConcurrency"`
}

type grantKey struct {
	source, host, dstHost, tool, args, hash, dstHash, policy string
	generation                                               int64
}

type clientMeta struct {
	name    string
	version string
}

type Engine struct {
	Policy     *Policy
	Approvals  *Approvals
	AskUser    *AskUserBroker
	Audit      *Audit
	Jobs       *ExecJobManager
	Pseudonyms *Pseudonymizer
	Hosts      func() []model.HostSummary
	Groups     func() []model.Group
	Hash       func(string) (string, error)
	Secrets    func(hostID string) []string
	Run        func(context.Context, string, Args) (any, error)
	// Optional streaming executor for arcssh_exec_start; falls back to Run("arcssh_exec") if nil.
	StartExec func(ctx context.Context, args Args, onChunk func(chunk string)) (int, error)
	// Optional toggle for reversible session IP pseudonymization (e.g. AppPrefs.McpPseudonymize).
	PseudonymizeEnabled func() bool
	// Optional hook for standalone offline arcssh-mcp to forward approvals to the running desktop bridge.
	ApprovalHandler func(ctx context.Context, req model.McpApprovalRequest, timeoutSec int) (string, error)
	mu              sync.Mutex
	grants          map[grantKey]time.Time
	grantEpoch      uint64
	clients         map[string]clientMeta
}

func NewEngine(dir string, emit func(string, any)) (*Engine, error) {
	policy, err := OpenPolicy(dir)
	if err != nil {
		return nil, err
	}
	e := &Engine{
		Policy:     policy,
		Approvals:  NewApprovals(emit),
		AskUser:    NewAskUserBroker(emit),
		Audit:      &Audit{Path: filepath.Join(dir, "mcp-audit.jsonl")},
		Jobs:       NewExecJobManager(),
		Pseudonyms: NewPseudonymizer(),
		grants:     map[grantKey]time.Time{},
		clients:    map[string]clientMeta{},
	}
	policy.SetOnChange(func(int64) {
		e.InvalidatePendingAndGrants("policy_changed")
	})
	return e, nil
}

// NewReadOnlyEngine opens policy without writing files; used by standalone offline arcssh-mcp.
func NewReadOnlyEngine(dir string) (*Engine, error) {
	policy, err := OpenPolicyReadOnly(dir)
	if err != nil {
		return nil, err
	}
	return &Engine{
		Policy:     policy,
		Approvals:  NewApprovals(nil),
		AskUser:    NewAskUserBroker(nil),
		Audit:      &Audit{Path: filepath.Join(dir, "mcp-audit.jsonl")},
		Jobs:       NewExecJobManager(),
		Pseudonyms: NewPseudonymizer(),
		grants:     map[grantKey]time.Time{},
		clients:    map[string]clientMeta{},
	}, nil
}

var Tools = []string{
	"arcssh_list_hosts",
	"arcssh_list_services",
	"arcssh_host_status",
	"arcssh_discover_services",
	"arcssh_sftp_list",
	"arcssh_sftp_read",
	"arcssh_sftp_tail",
	"arcssh_sftp_write",
	"arcssh_sftp_relay",
	"arcssh_exec_readonly",
	"arcssh_exec",
	"arcssh_exec_start",
	"arcssh_exec_poll",
	"arcssh_exec_stop",
	"arcssh_exec_batch_readonly",
	"arcssh_open_terminal",
	"arcssh_ask_user",
}

func (e *Engine) rememberClient(source, name, ver string) {
	e.mu.Lock()
	e.clients[source] = clientMeta{name: name, version: ver}
	e.mu.Unlock()
}

func (e *Engine) lastClient(source string) (string, string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	m := e.clients[source]
	return m.name, m.version
}

// InvalidatePendingAndGrants clears all cached grants, resets IP pseudonym tables,
// and rejects all in-flight approvals.
func (e *Engine) InvalidatePendingAndGrants(reason string) {
	e.mu.Lock()
	clear(e.grants)
	e.grantEpoch++
	e.mu.Unlock()
	if e.Pseudonyms != nil {
		e.Pseudonyms.ResetAll()
	}
	if e.Approvals != nil {
		e.Approvals.InvalidateAll(reason)
	}
}

func (e *Engine) isPseudonymizeEnabled() bool {
	return e.PseudonymizeEnabled != nil && e.PseudonymizeEnabled()
}

func (e *Engine) sanitizeResult(source string, v any, knownSecrets []string) any {
	out := RedactAndCapResult(v, knownSecrets)
	if e.isPseudonymizeEnabled() && e.Pseudonyms != nil {
		out = e.Pseudonyms.PseudonymizeValue(source, out)
	}
	return out
}

func (e *Engine) groups() []model.Group {
	if e.Groups == nil {
		return nil
	}
	return e.Groups()
}

func (e *Engine) hostSecrets(hostID string) []string {
	if e.Secrets == nil || hostID == "" {
		return nil
	}
	return e.Secrets(hostID)
}

func (e *Engine) EvaluateAll(callerReadOnly bool) []model.McpEffectiveHostAccess {
	p := e.Policy.Get()
	hosts := e.Hosts()
	groups := e.groups()
	out := make([]model.McpEffectiveHostAccess, 0, len(hosts))
	for _, h := range hosts {
		out = append(out, EvaluateHostAccess(p, h, groups, callerReadOnly))
	}
	return out
}

func allowedEffective(p model.McpPolicy, eff model.McpEffectiveHostAccess, c Caller, tool string, class Classification) bool {
	enabled, set := p.EnabledTools[tool]
	return eff.Visible && c.permits(eff.HostID) && (!set || enabled) && class.Deny == "" && levels[eff.Effective] >= levels[class.Required]
}

func requiresConfirmation(p model.McpPolicy, h model.HostSummary, class Classification) bool {
	if class.Force {
		return true
	}
	if h.IsProduction && class.Risk == "high_risk" {
		return true
	}
	switch p.CallConfirmation {
	case "off":
		return false
	case "write_and_high_risk":
		return class.Risk == "write" || class.Risk == "high_risk"
	default: // "high_risk"
		return class.Risk == "high_risk"
	}
}

func summarizeCall(tool string, args Args) string {
	switch tool {
	case "arcssh_exec", "arcssh_exec_readonly", "arcssh_exec_start", "arcssh_exec_batch_readonly":
		return strings.TrimSpace(args.Command)
	case "arcssh_exec_poll", "arcssh_exec_stop":
		return tool + " " + strings.TrimSpace(args.JobID)
	case "arcssh_sftp_list", "arcssh_sftp_read", "arcssh_sftp_tail":
		return args.Path
	case "arcssh_sftp_write":
		return fmt.Sprintf("write %s (%d bytes)", args.Path, len(args.Content))
	case "arcssh_sftp_relay":
		src := args.SrcHostID
		if src == "" {
			src = args.SrcHostName
		}
		dst := args.DstHostID
		if dst == "" {
			dst = args.DstHostName
		}
		return fmt.Sprintf("%s:%s -> %s:%s", src, args.SrcPath, dst, args.DstPath)
	case "arcssh_open_terminal":
		if args.RemoteDir != "" {
			return "open terminal @ " + args.RemoteDir
		}
		return "open terminal"
	default:
		return tool
	}
}

func validateArgs(tool string, args Args) error {
	isExec := tool == "arcssh_exec" || tool == "arcssh_exec_readonly" || tool == "arcssh_exec_start" || tool == "arcssh_exec_batch_readonly"
	if !isExec && args.Command != "" {
		return errors.New("unexpected command")
	}
	if isExec && strings.TrimSpace(args.Command) == "" {
		return errors.New("command required")
	}
	if tool == "arcssh_exec_poll" || tool == "arcssh_exec_stop" {
		if strings.TrimSpace(args.JobID) == "" {
			return errors.New("jobId required")
		}
	}
	if tool == "arcssh_exec_batch_readonly" {
		total := len(args.HostIDs) + len(args.HostNames)
		if total < 2 || total > 20 {
			return errors.New("arcssh_exec_batch_readonly requires between 2 and 20 target hosts")
		}
	}
	if tool == "arcssh_sftp_list" || tool == "arcssh_sftp_read" || tool == "arcssh_sftp_tail" || tool == "arcssh_sftp_write" {
		if strings.TrimSpace(args.Path) == "" {
			return errors.New("path required")
		}
	}
	if tool == "arcssh_sftp_relay" {
		if args.HostID != "" || args.HostName != "" {
			return errors.New("unexpected hostId/hostName for relay")
		}
		if (strings.TrimSpace(args.SrcHostID) == "" && strings.TrimSpace(args.SrcHostName) == "") ||
			strings.TrimSpace(args.SrcPath) == "" ||
			(strings.TrimSpace(args.DstHostID) == "" && strings.TrimSpace(args.DstHostName) == "") ||
			strings.TrimSpace(args.DstPath) == "" {
			return errors.New("source host, srcPath, destination host and dstPath are required")
		}
	}
	return nil
}

func resolveTargetHost(hosts []model.HostSummary, hostID, hostName string) (model.HostSummary, error) {
	id := strings.TrimSpace(hostID)
	name := strings.TrimSpace(hostName)
	if id != "" {
		for _, h := range hosts {
			if h.ID == id {
				return h, nil
			}
		}
		return model.HostSummary{}, fmt.Errorf("unknown or unauthorized host %q", id)
	}
	if name == "" {
		return model.HostSummary{}, errors.New("hostId or hostName required")
	}
	var matches []model.HostSummary
	for _, h := range hosts {
		if strings.EqualFold(h.Name, name) {
			matches = append(matches, h)
		}
	}
	if len(matches) == 0 {
		for _, h := range hosts {
			if strings.EqualFold(h.Host, name) {
				matches = append(matches, h)
			}
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	if len(matches) > 1 {
		var parts []string
		for _, m := range matches {
			parts = append(parts, fmt.Sprintf("%s (id=%s, %s:%d)", m.Name, m.ID, m.Host, m.Port))
		}
		return model.HostSummary{}, fmt.Errorf("ambiguous hostName %q matches multiple hosts: %s; specify hostId", name, strings.Join(parts, "; "))
	}
	return model.HostSummary{}, fmt.Errorf("unknown or unauthorized host %q", name)
}

func (e *Engine) hasTimedGrant(key grantKey) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := time.Now()
	for k, until := range e.grants {
		if now.After(until) {
			delete(e.grants, k)
		}
	}
	_, ok := e.grants[key]
	return ok
}

func (e *Engine) saveTimedGrant(key grantKey) {
	e.mu.Lock()
	e.grants[key] = time.Now().Add(time.Hour)
	e.mu.Unlock()
}

func (e *Engine) waitApproval(ctx context.Context, req model.McpApprovalRequest, timeoutSec int) (string, error) {
	if e.ApprovalHandler != nil {
		return e.ApprovalHandler(ctx, req, timeoutSec)
	}
	return e.Approvals.Wait(ctx, req, timeoutSec)
}

// Call executes an MCP tool after enforcing 7-layer ACLs, path scoping, risk classification,
// approval gating, output redaction/truncation, and audit logging.
func (e *Engine) Call(ctx context.Context, c Caller, tool string, raw json.RawMessage) (result any, err error) {
	if !slices.Contains(Tools, tool) {
		return nil, errors.New("unsupported tool")
	}
	start := time.Now()
	log := model.McpAuditEntry{
		ID:               uuid.NewString(),
		RequestID:        uuid.NewString(),
		Timestamp:        start.UnixMilli(),
		CallerSource:     c.Source,
		Transport:        c.resolvedTransport(),
		ClientName:       c.ClientName,
		ClientVersion:    c.ClientVersion,
		ApprovalDecision: "not_required",
		Tool:             tool,
		Decision:         "policy_denied",
	}
	var extraSecretHostIDs []string
	defer func() {
		log.DurationMs = time.Since(start).Milliseconds()
		if err != nil {
			log.Error = err.Error()
		}
		var auditSecrets []string
		if log.HostID != "" {
			auditSecrets = append(auditSecrets, e.hostSecrets(log.HostID)...)
		}
		for _, id := range extraSecretHostIDs {
			if id != "" && id != log.HostID {
				auditSecrets = append(auditSecrets, e.hostSecrets(id)...)
			}
		}
		if auditErr := e.Audit.AppendWithSecrets(log, auditSecrets); auditErr != nil {
			result = nil
			err = errors.Join(err, auditErr)
		}
	}()
	if len(raw) == 0 {
		raw = json.RawMessage("{}")
	}
	if tool == "arcssh_ask_user" {
		title, items, parseErr := parseAskUserPayload(raw)
		if parseErr != nil {
			return nil, parseErr
		}
		if len(items) > 0 {
			sum := strings.TrimSpace(items[0].Question)
			if len([]rune(sum)) > 80 {
				sum = string([]rune(sum)[:80]) + "…"
			}
			log.Summary = sum
		}
		p := e.Policy.Get()
		class := Classify(tool, "", "", string(raw), p.CustomRules)
		log.Risk = class.Risk
		if class.Deny != "" {
			return nil, errors.New(class.Deny)
		}
		if v, set := p.EnabledTools[tool]; set && !v {
			return nil, errors.New("tool disabled by policy")
		}
		return e.callAskUser(ctx, c, title, items, &log)
	}
	var args Args
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&args); err != nil {
		return nil, err
	}
	if e.isPseudonymizeEnabled() && e.Pseudonyms != nil {
		e.Pseudonyms.RestoreArgs(c.Source, &args)
	}
	if err := validateArgs(tool, args); err != nil {
		return nil, err
	}
	log.Command = args.Command
	log.Summary = summarizeCall(tool, args)

	targetPath := args.Path
	if tool == "arcssh_sftp_relay" {
		targetPath = args.DstPath
	}
	p := e.Policy.Get()
	class := Classify(tool, args.Command, targetPath, string(raw), p.CustomRules)
	log.Risk = class.Risk
	if class.Deny != "" {
		return nil, errors.New(class.Deny)
	}
	if v, set := p.EnabledTools[tool]; set && !v {
		return nil, errors.New("tool disabled by policy")
	}
	// 即使常规审批关闭也要先问。自定义规则的 Force 仍表示必须逐次确认。
	confirmCommand := (c.Source == "pi-agent" || c.external()) && !c.ReadOnly && (tool == "arcssh_exec" || tool == "arcssh_exec_start") &&
		class.Risk == "high_risk" && class.Required == "full"
	if confirmCommand {
		class.Required = "write"
	}
	if args.TimeoutSec == 0 && (tool == "arcssh_exec" || tool == "arcssh_exec_readonly" || tool == "arcssh_exec_batch_readonly") {
		args.TimeoutSec = p.DefaultExecTimeoutSec
	}
	if tool == "arcssh_sftp_relay" {
		if args.SrcHostID != "" {
			extraSecretHostIDs = append(extraSecretHostIDs, args.SrcHostID)
		}
		return e.callRelay(ctx, c, p, args, class, raw, &log, &extraSecretHostIDs)
	}
	if tool == "arcssh_exec_poll" {
		return e.callExecPoll(c, args, &log)
	}
	if tool == "arcssh_exec_stop" {
		return e.callExecStop(c, args, &log)
	}
	if tool == "arcssh_exec_batch_readonly" {
		return e.callExecBatchReadonly(ctx, c, p, args, class, &log, &extraSecretHostIDs)
	}

	hosts := e.Hosts()
	groups := e.groups()
	list := tool == "arcssh_list_hosts" || tool == "arcssh_list_services"

	if !list {
		h, rErr := resolveTargetHost(hosts, args.HostID, args.HostName)
		if rErr != nil {
			return nil, rErr
		}
		eff := EvaluateHostAccess(p, h, groups, c.ReadOnly)
		if !allowedEffective(p, eff, c, tool, class) {
			if !eff.Visible {
				return nil, errors.New("unknown or unauthorized host")
			}
			if eff.ReadOnlyGuard && levels[class.Required] > 1 {
				return nil, errors.New("host is protected as read-only")
			}
			if p.EmergencyReadOnly && levels[class.Required] > 1 {
				return nil, errors.New("MCP emergency read-only lock is active")
			}
			return nil, errors.New("host access denied")
		}
		if tool == "arcssh_sftp_list" || tool == "arcssh_sftp_read" || tool == "arcssh_sftp_tail" || tool == "arcssh_sftp_write" {
			if scopeErr := CheckPathScope(eff, args.Path); scopeErr != nil {
				return nil, scopeErr
			}
		}
		log.HostID, log.HostName = h.ID, h.Name

		mustConfirm := confirmCommand || requiresConfirmation(p, h, class)
		digest := ""
		if e.Hash != nil {
			digest, err = e.Hash(h.ID)
			if err != nil {
				return nil, err
			}
		}
		if mustConfirm {
			if err := e.confirmSingleHost(ctx, c, p, h, tool, args, class, raw, digest, &log); err != nil {
				return nil, err
			}
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		current := args
		current.HostID = h.ID
		current.Binding = digest
		if tool == "arcssh_exec_start" {
			return e.callExecStart(ctx, c, h, current, &log)
		}
		value, runErr := e.Run(ctx, tool, current)
		if runErr != nil {
			log.Decision = "error"
			return nil, runErr
		}
		if log.Decision != "approved" {
			log.Decision = "allowed"
			log.ApprovalDecision = "auto"
		}
		return e.sanitizeResult(c.Source, value, e.hostSecrets(h.ID)), nil
	}

	// List tools: optional hostId / hostName filter; otherwise enumerate all permitted visible hosts.
	var selected []model.HostSummary
	if strings.TrimSpace(args.HostID) != "" || strings.TrimSpace(args.HostName) != "" {
		h, rErr := resolveTargetHost(hosts, args.HostID, args.HostName)
		if rErr != nil {
			return nil, rErr
		}
		eff := EvaluateHostAccess(p, h, groups, c.ReadOnly)
		if !allowedEffective(p, eff, c, tool, class) {
			return nil, errors.New("host access denied")
		}
		selected = []model.HostSummary{h}
	} else {
		for _, h := range hosts {
			eff := EvaluateHostAccess(p, h, groups, c.ReadOnly)
			if allowedEffective(p, eff, c, tool, class) {
				selected = append(selected, h)
			}
		}
	}

	rows := []any{}
	for _, h := range selected {
		log.HostID, log.HostName = h.ID, h.Name
		if requiresConfirmation(p, h, class) {
			digest := ""
			if e.Hash != nil {
				digest, err = e.Hash(h.ID)
				if err != nil {
					return nil, err
				}
			}
			if err := e.confirmSingleHost(ctx, c, p, h, tool, args, class, raw, digest, &log); err != nil {
				return nil, err
			}
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if tool == "arcssh_list_hosts" {
			eff := EvaluateHostAccess(p, h, groups, c.ReadOnly)
			rows = append(rows, map[string]any{
				"id":           h.ID,
				"name":         h.Name,
				"groupId":      h.GroupID,
				"host":         h.Host,
				"port":         h.Port,
				"username":     h.Username,
				"osHint":       h.OSHint,
				"note":         h.Note,
				"readOnly":     h.ReadOnly,
				"isProduction": h.IsProduction,
				"access":       eff.Effective,
				"pathScope":    eff.PathScope,
			})
			continue
		}
		current := args
		current.HostID = h.ID
		value, runErr := e.Run(ctx, tool, current)
		if runErr != nil {
			log.Decision = "error"
			return nil, runErr
		}
		if v, ok := value.([]model.MountedService); ok {
			for _, item := range v {
				rows = append(rows, map[string]any{
					"id": item.ID, "hostId": item.HostID, "name": item.Name,
					"appType": item.AppType, "backendPorts": item.BackendPorts,
					"frontendPort": item.FrontendPort, "frontendUrl": item.FrontendURL,
					"workDir": item.WorkDir, "logPath": item.LogPath, "healthUrl": item.HealthURL,
				})
			}
		} else {
			rows = append(rows, value)
		}
	}
	if log.Decision != "approved" {
		log.Decision = "allowed"
		log.ApprovalDecision = "auto"
	}
	if e.isPseudonymizeEnabled() && e.Pseudonyms != nil {
		return e.Pseudonyms.PseudonymizeValue(c.Source, rows), nil
	}
	return rows, nil
}

func (e *Engine) confirmSingleHost(ctx context.Context, c Caller, p model.McpPolicy, h model.HostSummary, tool string, args Args, class Classification, raw json.RawMessage, digest string, log *model.McpAuditEntry) error {
	policyJSON, err := json.Marshal(p)
	if err != nil {
		return err
	}
	// High-risk, forced, irreversible, or production host operations strictly forbid timed exemptions.
	allowTimed := class.Risk != "high_risk" && !class.Force && !class.Irreversible && !h.IsProduction
	key := grantKey{
		source:     c.Source,
		host:       h.ID,
		tool:       tool,
		args:       string(raw),
		hash:       digest,
		policy:     string(policyJSON),
		generation: p.Generation,
	}
	cmdText := args.Command
	if cmdText == "" && args.Path != "" {
		cmdText = summarizeCall(tool, args)
	}
	req := model.McpApprovalRequest{
		RequestID:          uuid.NewString(),
		HostID:             h.ID,
		HostName:           h.Name,
		IsProduction:       h.IsProduction,
		ClientName:         c.ClientName,
		Tool:               tool,
		Command:            cmdText,
		ArgumentsJSON:      string(raw),
		Risk:               class.Risk,
		RiskLevel:          class.RiskLevel,
		Reasons:            class.Reasons,
		SaferSuggestion:    class.SaferSuggestion,
		RequireConfirmWord: class.RequireConfirmWord,
		CallerSource:       c.Source,
		AllowTimed:         allowTimed,
	}
	var epoch uint64
	decision := ""
	if c.CommandSession != nil && !h.IsProduction && !class.Force && !class.Irreversible &&
		class.RiskLevel == "high" && class.RequireConfirmWord == "" && (tool == "arcssh_exec" || tool == "arcssh_exec_start") {
		req.SessionScope = serviceCommandScope(args.Command)
	}
	if req.SessionScope != "" {
		key.args = req.SessionScope
		e.mu.Lock()
		epoch = e.grantEpoch
		if v, ok := c.CommandSession.grants[key]; ok && v == epoch {
			decision = "cached_session"
		}
		e.mu.Unlock()
	} else if allowTimed && e.hasTimedGrant(key) {
		decision = "cached_grant"
	}
	if decision == "" {
		log.RequestID = req.RequestID
		var waitErr error
		if c.external() && c.Form != nil && (tool == "arcssh_exec" || tool == "arcssh_exec_start") {
			decision, waitErr = e.confirmInClient(ctx, c, req, p.ApprovalTimeoutSec)
		} else {
			decision, waitErr = e.waitApproval(ctx, req, p.ApprovalTimeoutSec)
		}
		if waitErr != nil {
			log.Decision = "denied"
			log.ApprovalDecision = "denied"
			return waitErr
		}
		if decision != "once" && decision != "hour" && !(decision == "session" && req.SessionScope != "") {
			log.Decision = "denied"
			log.ApprovalDecision = "denied"
			if decision == "timeout" {
				log.Decision = "timeout"
				log.ApprovalDecision = "timeout"
			}
			if decision == "invalidated" || decision == "policy_changed" || decision == "host_changed" {
				return errors.New("approval drift: policy or host changed during approval")
			}
			return fmt.Errorf("approval %s", decision)
		}
		if decision == "hour" && !allowTimed {
			log.Decision = "denied"
			log.ApprovalDecision = "denied"
			return errors.New("timed approval is disabled for high-risk or production operations")
		}
	}
	currentPolicy := e.Policy.Get()
	hosts := e.Hosts()
	groups := e.groups()
	i := slices.IndexFunc(hosts, func(live model.HostSummary) bool { return live.ID == h.ID })
	if i < 0 {
		return errors.New("approval drift: host removed")
	}
	liveEff := EvaluateHostAccess(currentPolicy, hosts[i], groups, c.ReadOnly)
	if !allowedEffective(currentPolicy, liveEff, c, tool, class) {
		return errors.New("approval drift: host authorization changed")
	}
	if currentPolicy.Generation != p.Generation {
		return errors.New("approval drift: policy changed")
	}
	live, err := json.Marshal(currentPolicy)
	if err != nil {
		return err
	}
	if e.Hash != nil {
		nowHash, err := e.Hash(h.ID)
		if err != nil || nowHash != digest {
			return errors.New("approval drift: host configuration changed")
		}
	}
	if string(live) != string(policyJSON) {
		return errors.New("approval drift: host or policy changed")
	}
	if decision == "hour" && allowTimed {
		e.saveTimedGrant(key)
	}
	if decision == "session" || decision == "cached_session" {
		e.mu.Lock()
		defer e.mu.Unlock()
		if e.grantEpoch != epoch || hosts[i].IsProduction {
			return errors.New("approval drift: session approval invalidated")
		}
		if decision == "session" {
			if c.CommandSession.grants == nil {
				c.CommandSession.grants = make(map[grantKey]uint64)
			}
			c.CommandSession.grants[key] = epoch
		}
	}
	log.Decision = "approved"
	switch decision {
	case "session":
		log.ApprovalDecision = "approved_session"
	case "cached_session":
		log.ApprovalDecision = "cached_session"
	case "hour":
		log.ApprovalDecision = "approved_timed"
	case "cached_grant":
		log.ApprovalDecision = "cached_grant"
	default:
		log.ApprovalDecision = "approved_once"
	}
	return nil
}

func (e *Engine) callRelay(ctx context.Context, c Caller, p model.McpPolicy, args Args, class Classification, raw json.RawMessage, log *model.McpAuditEntry, extraSecretHostIDs *[]string) (any, error) {
	hosts := e.Hosts()
	groups := e.groups()
	srcHost, err := resolveTargetHost(hosts, args.SrcHostID, args.SrcHostName)
	if err != nil {
		return nil, err
	}
	dstHost, err := resolveTargetHost(hosts, args.DstHostID, args.DstHostName)
	if err != nil {
		return nil, err
	}
	args.SrcHostID = srcHost.ID
	args.DstHostID = dstHost.ID
	if extraSecretHostIDs != nil {
		*extraSecretHostIDs = append(*extraSecretHostIDs, srcHost.ID)
	}

	srcEff := EvaluateHostAccess(p, srcHost, groups, c.ReadOnly)
	dstEff := EvaluateHostAccess(p, dstHost, groups, c.ReadOnly)
	srcClass := Classification{Required: "read", Risk: "read", RiskLevel: "low"}
	if sensitiveCredentialArg(args.SrcPath) {
		srcClass.Required = "full"
		srcClass.Risk = "high_risk"
		srcClass.RiskLevel = "high"
		srcClass.Reasons = append(srcClass.Reasons, "源路径为系统敏感凭据路径")
		class.Risk = "high_risk"
		if class.RiskLevel == "" || class.RiskLevel == "low" || class.RiskLevel == "medium" {
			class.RiskLevel = "high"
		}
		if class.SaferSuggestion == "" {
			class.SaferSuggestion = "跨主机传输系统凭据风险极高，请确认源路径与目标目录的必要性"
		}
		class.Force = true
		class.Reasons = append(class.Reasons, "源路径为系统敏感凭据路径")
		log.Risk = "high_risk"
	}
	if !allowedEffective(p, srcEff, c, "arcssh_sftp_relay", srcClass) || !allowedEffective(p, dstEff, c, "arcssh_sftp_relay", class) {
		return nil, errors.New("host access denied")
	}
	if scopeErr := CheckPathScope(srcEff, args.SrcPath); scopeErr != nil {
		return nil, scopeErr
	}
	if scopeErr := CheckPathScope(dstEff, args.DstPath); scopeErr != nil {
		return nil, scopeErr
	}
	log.HostID = dstHost.ID
	log.HostName = srcHost.Name + " -> " + dstHost.Name

	srcDigest, dstDigest := "", ""
	if e.Hash != nil {
		srcDigest, err = e.Hash(srcHost.ID)
		if err != nil {
			return nil, err
		}
		dstDigest, err = e.Hash(dstHost.ID)
		if err != nil {
			return nil, err
		}
	}
	if requiresConfirmation(p, srcHost, srcClass) || requiresConfirmation(p, dstHost, class) {
		policyJSON, err := json.Marshal(p)
		if err != nil {
			return nil, err
		}
		isProd := srcHost.IsProduction || dstHost.IsProduction
		allowTimed := class.Risk != "high_risk" && srcClass.Risk != "high_risk" && !class.Force && !class.Irreversible && !isProd
		key := grantKey{
			source:     c.Source,
			host:       srcHost.ID,
			dstHost:    dstHost.ID,
			tool:       "arcssh_sftp_relay",
			args:       string(raw),
			hash:       srcDigest,
			dstHash:    dstDigest,
			policy:     string(policyJSON),
			generation: p.Generation,
		}
		req := model.McpApprovalRequest{
			RequestID:          uuid.NewString(),
			HostID:             dstHost.ID,
			HostName:           log.HostName,
			IsProduction:       isProd,
			ClientName:         c.ClientName,
			Tool:               "arcssh_sftp_relay",
			Command:            fmt.Sprintf("relay %s:%s -> %s:%s", srcHost.Name, args.SrcPath, dstHost.Name, args.DstPath),
			ArgumentsJSON:      string(raw),
			Risk:               class.Risk,
			RiskLevel:          class.RiskLevel,
			Reasons:            class.Reasons,
			SaferSuggestion:    class.SaferSuggestion,
			RequireConfirmWord: class.RequireConfirmWord,
			CallerSource:       c.Source,
			AllowTimed:         allowTimed,
		}
		decision := "cached_grant"
		if !allowTimed || !e.hasTimedGrant(key) {
			log.RequestID = req.RequestID
			var waitErr error
			decision, waitErr = e.waitApproval(ctx, req, p.ApprovalTimeoutSec)
			if waitErr != nil {
				log.Decision = "denied"
				log.ApprovalDecision = "denied"
				return nil, waitErr
			}
			if decision != "once" && decision != "hour" {
				log.Decision = "denied"
				log.ApprovalDecision = "denied"
				if decision == "timeout" {
					log.Decision = "timeout"
					log.ApprovalDecision = "timeout"
				}
				if decision == "invalidated" || decision == "policy_changed" || decision == "host_changed" {
					return nil, errors.New("approval drift: policy or host changed during approval")
				}
				return nil, fmt.Errorf("approval %s", decision)
			}
			if decision == "hour" && !allowTimed {
				log.Decision = "denied"
				log.ApprovalDecision = "denied"
				return nil, errors.New("timed approval is disabled for high-risk or production operations")
			}
		}
		currentPolicy := e.Policy.Get()
		liveHosts := e.Hosts()
		liveGroups := e.groups()
		nsi := slices.IndexFunc(liveHosts, func(live model.HostSummary) bool { return live.ID == srcHost.ID })
		ndi := slices.IndexFunc(liveHosts, func(live model.HostSummary) bool { return live.ID == dstHost.ID })
		if nsi < 0 || ndi < 0 {
			return nil, errors.New("approval drift: host removed")
		}
		liveSrcEff := EvaluateHostAccess(currentPolicy, liveHosts[nsi], liveGroups, c.ReadOnly)
		liveDstEff := EvaluateHostAccess(currentPolicy, liveHosts[ndi], liveGroups, c.ReadOnly)
		if !allowedEffective(currentPolicy, liveSrcEff, c, "arcssh_sftp_relay", srcClass) ||
			!allowedEffective(currentPolicy, liveDstEff, c, "arcssh_sftp_relay", class) ||
			currentPolicy.Generation != p.Generation {
			return nil, errors.New("approval drift: host authorization changed")
		}
		livePolicyJSON, err := json.Marshal(currentPolicy)
		if err != nil {
			return nil, err
		}
		if e.Hash != nil {
			nowSrcHash, err1 := e.Hash(srcHost.ID)
			nowDstHash, err2 := e.Hash(dstHost.ID)
			if err1 != nil || err2 != nil || nowSrcHash != srcDigest || nowDstHash != dstDigest {
				return nil, errors.New("approval drift: host or policy changed")
			}
		}
		if string(livePolicyJSON) != string(policyJSON) {
			return nil, errors.New("approval drift: host or policy changed")
		}
		if decision == "hour" && allowTimed {
			e.saveTimedGrant(key)
		}
		log.Decision = "approved"
		switch decision {
		case "hour":
			log.ApprovalDecision = "approved_timed"
		case "cached_grant":
			log.ApprovalDecision = "cached_grant"
		default:
			log.ApprovalDecision = "approved_once"
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	args.Binding = srcDigest
	args.DstBinding = dstDigest
	value, err := e.Run(ctx, "arcssh_sftp_relay", args)
	if err != nil {
		log.Decision = "error"
		return nil, err
	}
	if log.Decision != "approved" {
		log.Decision = "allowed"
		log.ApprovalDecision = "auto"
	}
	relaySecrets := append(slices.Clone(e.hostSecrets(srcHost.ID)), e.hostSecrets(dstHost.ID)...)
	return e.sanitizeResult(c.Source, value, relaySecrets), nil
}

func (e *Engine) callExecStart(_ context.Context, c Caller, h model.HostSummary, args Args, log *model.McpAuditEntry) (any, error) {
	if e.Jobs == nil {
		e.Jobs = NewExecJobManager()
	}
	timeoutSec := args.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 600
	}
	if timeoutSec > 1800 {
		timeoutSec = 1800
	}
	runner := func(jobCtx context.Context, emit func(chunk string)) (int, error) {
		if e.StartExec != nil {
			return e.StartExec(jobCtx, args, emit)
		}
		val, runErr := e.Run(jobCtx, "arcssh_exec", args)
		if val != nil {
			switch v := val.(type) {
			case string:
				emit(v)
			case map[string]any:
				if s, ok := v["stdout"].(string); ok && s != "" {
					emit(s)
				}
				if s, ok := v["stderr"].(string); ok && s != "" {
					emit(s)
				}
			default:
				if raw, mErr := json.Marshal(v); mErr == nil {
					emit(string(raw))
				}
			}
		}
		if runErr != nil {
			return 1, runErr
		}
		return 0, nil
	}
	started, err := e.Jobs.Start(context.Background(), c.Source, h.ID, h.Name, args.Command, time.Duration(timeoutSec)*time.Second, runner)
	if err != nil {
		log.Decision = "error"
		return nil, err
	}
	if log.Decision != "approved" {
		log.Decision = "allowed"
		log.ApprovalDecision = "auto"
	}
	return e.sanitizeResult(c.Source, started, e.hostSecrets(h.ID)), nil
}

func (e *Engine) callExecPoll(c Caller, args Args, log *model.McpAuditEntry) (any, error) {
	if e.Jobs == nil {
		return nil, errors.New("async exec jobs unavailable")
	}
	res, hostID, err := e.Jobs.Poll(c.Source, strings.TrimSpace(args.JobID), args.OffsetBytes, args.MaxBytes)
	if err != nil {
		log.Decision = "error"
		return nil, err
	}
	log.HostID = hostID
	if name, ok := res["hostName"].(string); ok {
		log.HostName = name
	}
	log.Decision = "allowed"
	log.ApprovalDecision = "auto"
	return e.sanitizeResult(c.Source, res, e.hostSecrets(hostID)), nil
}

func (e *Engine) callExecStop(c Caller, args Args, log *model.McpAuditEntry) (any, error) {
	if e.Jobs == nil {
		return nil, errors.New("async exec jobs unavailable")
	}
	res, hostID, err := e.Jobs.Stop(c.Source, strings.TrimSpace(args.JobID))
	if err != nil {
		log.Decision = "error"
		return nil, err
	}
	log.HostID = hostID
	if name, ok := res["hostName"].(string); ok {
		log.HostName = name
	}
	log.Decision = "allowed"
	log.ApprovalDecision = "auto"
	return e.sanitizeResult(c.Source, res, e.hostSecrets(hostID)), nil
}

func (e *Engine) callExecBatchReadonly(ctx context.Context, c Caller, p model.McpPolicy, args Args, class Classification, log *model.McpAuditEntry, extraSecretHostIDs *[]string) (any, error) {
	hosts := e.Hosts()
	groups := e.groups()
	seen := make(map[string]bool, len(args.HostIDs)+len(args.HostNames))
	targets := make([]model.HostSummary, 0, len(args.HostIDs)+len(args.HostNames))

	addTarget := func(hostID, hostName string) error {
		h, err := resolveTargetHost(hosts, hostID, hostName)
		if err != nil {
			return err
		}
		if seen[h.ID] {
			return nil
		}
		eff := EvaluateHostAccess(p, h, groups, c.ReadOnly)
		if !allowedEffective(p, eff, c, "arcssh_exec_batch_readonly", class) {
			return fmt.Errorf("host %q (%s) access denied", h.Name, h.ID)
		}
		seen[h.ID] = true
		targets = append(targets, h)
		return nil
	}

	// Atomic all-or-nothing ACL pre-check before running on any host.
	for _, id := range args.HostIDs {
		if err := addTarget(id, ""); err != nil {
			return nil, err
		}
	}
	for _, name := range args.HostNames {
		if err := addTarget("", name); err != nil {
			return nil, err
		}
	}
	if len(targets) < 2 || len(targets) > 20 {
		return nil, errors.New("arcssh_exec_batch_readonly requires between 2 and 20 distinct authorized hosts")
	}

	digests := make([]string, len(targets))
	var allSecrets []string
	var hostNames []string
	for i, h := range targets {
		if e.Hash != nil {
			d, err := e.Hash(h.ID)
			if err != nil {
				return nil, err
			}
			digests[i] = d
		}
		if extraSecretHostIDs != nil {
			*extraSecretHostIDs = append(*extraSecretHostIDs, h.ID)
		}
		allSecrets = append(allSecrets, e.hostSecrets(h.ID)...)
		hostNames = append(hostNames, h.Name)
	}
	log.HostID = targets[0].ID
	log.HostName = strings.Join(hostNames, ", ")

	concurrency := args.MaxConcurrency
	if concurrency <= 0 {
		concurrency = 6
	}
	if concurrency > 8 {
		concurrency = 8
	}
	sem := make(chan struct{}, concurrency)
	items := make([]any, len(targets))
	var wg sync.WaitGroup
	var okCount int
	var countMu sync.Mutex

	for i, h := range targets {
		wg.Add(1)
		go func(idx int, target model.HostSummary, digest string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				items[idx] = map[string]any{
					"hostId":   target.ID,
					"hostName": target.Name,
					"ok":       false,
					"error":    ctx.Err().Error(),
				}
				return
			}
			t0 := time.Now()
			cur := args
			cur.HostID = target.ID
			cur.HostName = ""
			cur.HostIDs = nil
			cur.HostNames = nil
			cur.Binding = digest
			val, runErr := e.Run(ctx, "arcssh_exec_readonly", cur)
			dur := time.Since(t0).Milliseconds()
			if runErr != nil {
				items[idx] = map[string]any{
					"hostId":     target.ID,
					"hostName":   target.Name,
					"ok":         false,
					"error":      runErr.Error(),
					"durationMs": dur,
				}
				return
			}
			countMu.Lock()
			okCount++
			countMu.Unlock()
			items[idx] = map[string]any{
				"hostId":     target.ID,
				"hostName":   target.Name,
				"ok":         true,
				"result":     val,
				"durationMs": dur,
			}
		}(i, h, digests[i])
	}
	wg.Wait()

	log.Decision = "allowed"
	log.ApprovalDecision = "auto"
	out := map[string]any{
		"command":   args.Command,
		"total":     len(targets),
		"succeeded": okCount,
		"failed":    len(targets) - okCount,
		"results":   items,
	}
	return e.sanitizeResult(c.Source, out, allSecrets), nil
}

func parseAskUserOptions(rawOpts []json.RawMessage) ([]model.AiQuestionOption, error) {
	if len(rawOpts) > 12 {
		return nil, errors.New("arcssh_ask_user supports at most 12 options per question")
	}
	out := make([]model.AiQuestionOption, 0, len(rawOpts))
	for _, rawOpt := range rawOpts {
		var strOpt string
		if json.Unmarshal(rawOpt, &strOpt) == nil {
			clean := strings.TrimSpace(strOpt)
			if clean != "" {
				out = append(out, model.AiQuestionOption{Label: clean})
			}
			continue
		}
		var objOpt struct {
			Label       string `json:"label"`
			Title       string `json:"title"`
			Name        string `json:"name"`
			Value       string `json:"value"`
			Description string `json:"description"`
			Desc        string `json:"desc"`
		}
		if err := json.Unmarshal(rawOpt, &objOpt); err != nil {
			return nil, fmt.Errorf("invalid option in arcssh_ask_user: %w", err)
		}
		lbl := strings.TrimSpace(objOpt.Label)
		if lbl == "" {
			lbl = strings.TrimSpace(objOpt.Title)
		}
		if lbl == "" {
			lbl = strings.TrimSpace(objOpt.Name)
		}
		if lbl == "" {
			lbl = strings.TrimSpace(objOpt.Value)
		}
		if lbl == "" {
			continue
		}
		desc := strings.TrimSpace(objOpt.Description)
		if desc == "" {
			desc = strings.TrimSpace(objOpt.Desc)
		}
		out = append(out, model.AiQuestionOption{
			Label:       lbl,
			Description: desc,
		})
	}
	return out, nil
}

func parseAskUserPayload(raw json.RawMessage) (string, []model.AiQuestionItem, error) {
	type rawQuestion struct {
		ID            string            `json:"id"`
		Header        string            `json:"header"`
		Question      string            `json:"question"`
		Prompt        string            `json:"prompt"`
		MultiSelect   *bool             `json:"multiSelect"`
		MultiSnake    *bool             `json:"multi_select"`
		IsMultiSelect *bool             `json:"is_multi_select"`
		IsMultiCamel  *bool             `json:"isMultiSelect"`
		AllowCustom   *bool             `json:"allowCustom"`
		AllowSnake    *bool             `json:"allow_custom"`
		Options       []json.RawMessage `json:"options"`
	}
	var envelope struct {
		Title         string            `json:"title"`
		Questions     []rawQuestion     `json:"questions"`
		Header        string            `json:"header"`
		Question      string            `json:"question"`
		Prompt        string            `json:"prompt"`
		MultiSelect   *bool             `json:"multiSelect"`
		MultiSnake    *bool             `json:"multi_select"`
		IsMultiSelect *bool             `json:"is_multi_select"`
		IsMultiCamel  *bool             `json:"isMultiSelect"`
		AllowCustom   *bool             `json:"allowCustom"`
		AllowSnake    *bool             `json:"allow_custom"`
		Options       []json.RawMessage `json:"options"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return "", nil, err
	}

	pickBool := func(def bool, ptrs ...*bool) bool {
		for _, p := range ptrs {
			if p != nil {
				return *p
			}
		}
		return def
	}

	rawList := envelope.Questions
	if len(rawList) == 0 && (strings.TrimSpace(envelope.Question) != "" || strings.TrimSpace(envelope.Prompt) != "") {
		rawList = []rawQuestion{{
			ID:            "q1",
			Header:        envelope.Header,
			Question:      envelope.Question,
			Prompt:        envelope.Prompt,
			MultiSelect:   envelope.MultiSelect,
			MultiSnake:    envelope.MultiSnake,
			IsMultiSelect: envelope.IsMultiSelect,
			IsMultiCamel:  envelope.IsMultiCamel,
			AllowCustom:   envelope.AllowCustom,
			AllowSnake:    envelope.AllowSnake,
			Options:       envelope.Options,
		}}
	}
	if len(rawList) == 0 || len(rawList) > 6 {
		return "", nil, errors.New("arcssh_ask_user requires between 1 and 6 questions")
	}

	items := make([]model.AiQuestionItem, 0, len(rawList))
	seenIDs := map[string]bool{}
	for idx, rq := range rawList {
		qText := strings.TrimSpace(rq.Question)
		if qText == "" {
			qText = strings.TrimSpace(rq.Prompt)
		}
		if qText == "" {
			return "", nil, fmt.Errorf("question %d requires non-empty text", idx+1)
		}
		opts, err := parseAskUserOptions(rq.Options)
		if err != nil {
			return "", nil, err
		}
		allowCustom := pickBool(true, rq.AllowCustom, rq.AllowSnake)
		if len(opts) == 0 && !allowCustom {
			return "", nil, fmt.Errorf("question %d requires at least 1 option or allowCustom=true", idx+1)
		}
		qID := strings.TrimSpace(rq.ID)
		if qID == "" || seenIDs[qID] {
			qID = fmt.Sprintf("q%d", idx+1)
		}
		seenIDs[qID] = true
		items = append(items, model.AiQuestionItem{
			ID:          qID,
			Header:      strings.TrimSpace(rq.Header),
			Question:    qText,
			MultiSelect: pickBool(false, rq.MultiSelect, rq.MultiSnake, rq.IsMultiSelect, rq.IsMultiCamel),
			AllowCustom: allowCustom,
			Options:     opts,
		})
	}
	return strings.TrimSpace(envelope.Title), items, nil
}

func (e *Engine) callAskUser(ctx context.Context, c Caller, title string, items []model.AiQuestionItem, log *model.McpAuditEntry) (any, error) {
	if !e.AskUser.HasUI() {
		return nil, errors.New("arcssh_ask_user requires an active ArcSSH desktop UI session")
	}
	req := model.AiQuestionRequest{
		Source:    c.Source,
		Title:     title,
		Questions: items,
	}
	resp, err := e.AskUser.Wait(ctx, req, DefaultQuestionTimeout)
	if err != nil {
		log.Decision = "error"
		return nil, err
	}
	log.Decision = "allowed"
	log.ApprovalDecision = "auto"

	if resp.Cancelled {
		return e.sanitizeResult(c.Source, map[string]any{
			"status":  "cancelled",
			"answers": []any{},
		}, nil), nil
	}

	ansByID := make(map[string]model.AiQuestionAnswer, len(resp.Answers))
	for _, a := range resp.Answers {
		ansByID[a.QuestionID] = a
	}
	formatted := make([]map[string]any, 0, len(items))
	for _, q := range items {
		a := ansByID[q.ID]
		formatted = append(formatted, map[string]any{
			"questionId": q.ID,
			"question":   q.Question,
			"selected":   a.Selected,
			"customText": strings.TrimSpace(a.CustomText),
		})
	}
	return e.sanitizeResult(c.Source, map[string]any{
		"status":  "answered",
		"answers": formatted,
	}, nil), nil
}
