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
	Source        string
	Transport     string
	ClientName    string
	ClientVersion string
	HostIDs       []string
	ReadOnly      bool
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
	Binding     string `json:"-"`
	DstBinding  string `json:"-"`
	HostID      string `json:"hostId"`
	HostName    string `json:"hostName"`
	Command     string `json:"command"`
	Path        string `json:"path"`
	RemoteDir   string `json:"remoteDir"`
	Content     string `json:"content"`
	ShowHidden  bool   `json:"showHidden"`
	Lines       int    `json:"lines"`
	OffsetBytes int64  `json:"offsetBytes"`
	MaxBytes    int    `json:"maxBytes"`
	TimeoutSec  int    `json:"timeoutSec"`
	SrcHostID   string `json:"srcHostId"`
	SrcHostName string `json:"srcHostName"`
	SrcPath     string `json:"srcPath"`
	DstHostID   string `json:"dstHostId"`
	DstHostName string `json:"dstHostName"`
	DstPath     string `json:"dstPath"`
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
	Policy    *Policy
	Approvals *Approvals
	Audit     *Audit
	Hosts     func() []model.HostSummary
	Groups    func() []model.Group
	Hash      func(string) (string, error)
	Secrets   func(hostID string) []string
	Run       func(context.Context, string, Args) (any, error)
	// Optional hook for standalone offline arcssh-mcp to forward approvals to the running desktop bridge.
	ApprovalHandler func(ctx context.Context, req model.McpApprovalRequest, timeoutSec int) (string, error)
	mu              sync.Mutex
	grants          map[grantKey]time.Time
	clients         map[string]clientMeta
}

func NewEngine(dir string, emit func(string, any)) (*Engine, error) {
	policy, err := OpenPolicy(dir)
	if err != nil {
		return nil, err
	}
	e := &Engine{
		Policy:    policy,
		Approvals: NewApprovals(emit),
		Audit:     &Audit{Path: filepath.Join(dir, "mcp-audit.jsonl")},
		grants:    map[grantKey]time.Time{},
		clients:   map[string]clientMeta{},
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
		Policy:    policy,
		Approvals: NewApprovals(nil),
		Audit:     &Audit{Path: filepath.Join(dir, "mcp-audit.jsonl")},
		grants:    map[grantKey]time.Time{},
		clients:   map[string]clientMeta{},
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
	"arcssh_open_terminal",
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

// InvalidatePendingAndGrants clears all cached grants and rejects all in-flight approvals.
func (e *Engine) InvalidatePendingAndGrants(reason string) {
	e.mu.Lock()
	clear(e.grants)
	e.mu.Unlock()
	if e.Approvals != nil {
		e.Approvals.InvalidateAll(reason)
	}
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
	case "arcssh_exec", "arcssh_exec_readonly":
		return strings.TrimSpace(args.Command)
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
	isExec := tool == "arcssh_exec" || tool == "arcssh_exec_readonly"
	if !isExec && args.Command != "" {
		return errors.New("unexpected command")
	}
	if isExec && strings.TrimSpace(args.Command) == "" {
		return errors.New("command required")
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
	var args Args
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&args); err != nil {
		return nil, err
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
	if args.TimeoutSec == 0 && (tool == "arcssh_exec" || tool == "arcssh_exec_readonly") {
		args.TimeoutSec = p.DefaultExecTimeoutSec
	}
	if tool == "arcssh_sftp_relay" {
		if args.SrcHostID != "" {
			extraSecretHostIDs = append(extraSecretHostIDs, args.SrcHostID)
		}
		return e.callRelay(ctx, c, p, args, class, raw, &log, &extraSecretHostIDs)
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

		mustConfirm := requiresConfirmation(p, h, class)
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
		value, runErr := e.Run(ctx, tool, current)
		if runErr != nil {
			log.Decision = "error"
			return nil, runErr
		}
		if log.Decision != "approved" {
			log.Decision = "allowed"
			log.ApprovalDecision = "auto"
		}
		return RedactAndCapResult(value, e.hostSecrets(h.ID)), nil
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
		RequestID:     uuid.NewString(),
		HostID:        h.ID,
		HostName:      h.Name,
		IsProduction:  h.IsProduction,
		ClientName:    c.ClientName,
		Tool:          tool,
		Command:       cmdText,
		ArgumentsJSON: string(raw),
		Risk:          class.Risk,
		Reasons:       class.Reasons,
		CallerSource:  c.Source,
		AllowTimed:    allowTimed,
	}
	decision := "cached_grant"
	if !allowTimed || !e.hasTimedGrant(key) {
		log.RequestID = req.RequestID
		var waitErr error
		decision, waitErr = e.waitApproval(ctx, req, p.ApprovalTimeoutSec)
		if waitErr != nil {
			log.Decision = "denied"
			log.ApprovalDecision = "denied"
			return waitErr
		}
		if decision != "once" && decision != "hour" {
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
	log.Decision = "approved"
	switch decision {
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
	srcClass := Classification{Required: "read", Risk: "read"}
	if sensitiveCredentialArg(args.SrcPath) {
		srcClass.Required = "full"
		srcClass.Risk = "high_risk"
		srcClass.Reasons = append(srcClass.Reasons, "源路径为系统敏感凭据路径")
		class.Risk = "high_risk"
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
			RequestID:     uuid.NewString(),
			HostID:        dstHost.ID,
			HostName:      log.HostName,
			IsProduction:  isProd,
			ClientName:    c.ClientName,
			Tool:          "arcssh_sftp_relay",
			Command:       fmt.Sprintf("relay %s:%s -> %s:%s", srcHost.Name, args.SrcPath, dstHost.Name, args.DstPath),
			ArgumentsJSON: string(raw),
			Risk:          class.Risk,
			Reasons:       class.Reasons,
			CallerSource:  c.Source,
			AllowTimed:    allowTimed,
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
	return RedactAndCapResult(value, relaySecrets), nil
}
