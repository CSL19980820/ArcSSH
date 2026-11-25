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
	Source   string
	HostIDs  []string
	ReadOnly bool
}

func (c Caller) permits(id string) bool {
	return c.Source != "pi-agent" || slices.Contains(c.HostIDs, id)
}

type Args struct {
	Binding    string `json:"-"`
	DstBinding string `json:"-"`
	HostID     string `json:"hostId"`
	Command    string `json:"command"`
	Path       string `json:"path"`
	Content    string `json:"content"`
	ShowHidden bool   `json:"showHidden"`
	TimeoutSec int    `json:"timeoutSec"`
	SrcHostID  string `json:"srcHostId"`
	SrcPath    string `json:"srcPath"`
	DstHostID  string `json:"dstHostId"`
	DstPath    string `json:"dstPath"`
}

type grantKey struct{ source, host, dstHost, tool, args, hash, dstHash, policy string }

type Engine struct {
	Policy    *Policy
	Approvals *Approvals
	Audit     *Audit
	Hosts     func() []model.HostSummary
	Hash      func(string) (string, error)
	Run       func(context.Context, string, Args) (any, error)
	mu        sync.Mutex
	grants    map[grantKey]time.Time
}

func NewEngine(dir string, emit func(string, any)) (*Engine, error) {
	policy, err := OpenPolicy(dir)
	if err != nil {
		return nil, err
	}
	return &Engine{
		Policy:    policy,
		Approvals: NewApprovals(emit),
		Audit:     &Audit{Path: filepath.Join(dir, "mcp-audit.jsonl")},
		grants:    map[grantKey]time.Time{},
	}, nil
}

var Tools = []string{
	"arcssh_list_hosts",
	"arcssh_list_services",
	"arcssh_host_status",
	"arcssh_discover_services",
	"arcssh_sftp_list",
	"arcssh_sftp_read",
	"arcssh_sftp_write",
	"arcssh_sftp_relay",
	"arcssh_exec",
}

func allowed(p model.McpPolicy, h model.HostSummary, c Caller, tool string, class Classification) bool {
	enabled, set := p.EnabledTools[tool]
	return c.permits(h.ID) && (!set || enabled) && class.Deny == "" && levels[Access(p, h, c.ReadOnly)] >= levels[class.Required]
}

func summarizeCall(tool string, args Args) string {
	switch tool {
	case "arcssh_exec":
		return strings.TrimSpace(args.Command)
	case "arcssh_sftp_list", "arcssh_sftp_read":
		return args.Path
	case "arcssh_sftp_write":
		return fmt.Sprintf("write %s (%d bytes)", args.Path, len(args.Content))
	case "arcssh_sftp_relay":
		return fmt.Sprintf("%s:%s -> %s:%s", args.SrcHostID, args.SrcPath, args.DstHostID, args.DstPath)
	default:
		return tool
	}
}

func validateArgs(tool string, args Args) error {
	if tool != "arcssh_exec" && args.Command != "" {
		return errors.New("unexpected command")
	}
	if tool == "arcssh_exec" && strings.TrimSpace(args.Command) == "" {
		return errors.New("command required")
	}
	if tool == "arcssh_sftp_list" || tool == "arcssh_sftp_read" || tool == "arcssh_sftp_write" {
		if strings.TrimSpace(args.Path) == "" {
			return errors.New("path required")
		}
	}
	if tool == "arcssh_sftp_relay" {
		if args.HostID != "" {
			return errors.New("unexpected hostId for relay")
		}
		if strings.TrimSpace(args.SrcHostID) == "" || strings.TrimSpace(args.SrcPath) == "" ||
			strings.TrimSpace(args.DstHostID) == "" || strings.TrimSpace(args.DstPath) == "" {
			return errors.New("srcHostId, srcPath, dstHostId and dstPath are required")
		}
	}
	return nil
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

// Call executes an MCP tool after enforcing host capability ACLs, risk classification, approval gating, and audit logging.
func (e *Engine) Call(ctx context.Context, c Caller, tool string, raw json.RawMessage) (result any, err error) {
	if !slices.Contains(Tools, tool) {
		return nil, errors.New("unsupported tool")
	}
	start := time.Now()
	log := model.McpAuditEntry{
		ID:           uuid.NewString(),
		RequestID:    uuid.NewString(),
		Timestamp:    start.UnixMilli(),
		CallerSource: c.Source,
		Tool:         tool,
		Decision:     "policy_denied",
	}
	defer func() {
		log.DurationMs = time.Since(start).Milliseconds()
		if err != nil {
			log.Error = err.Error()
		}
		if auditErr := e.Audit.Append(log); auditErr != nil {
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
	if tool == "arcssh_sftp_relay" {
		return e.callRelay(ctx, c, p, args, class, raw, &log)
	}

	list := tool == "arcssh_list_hosts" || tool == "arcssh_list_services"
	if !list && args.HostID == "" {
		return nil, errors.New("hostId required")
	}
	rows := []any{}
	for _, h := range e.Hosts() {
		if args.HostID != "" && args.HostID != h.ID {
			continue
		}
		if !allowed(p, h, c, tool, class) {
			if args.HostID != "" {
				return nil, errors.New("host access denied")
			}
			continue
		}
		log.HostID, log.HostName = h.ID, h.Name
		mustConfirm := class.Force || (p.ConfirmPolicy != "off" && (class.Risk == "high_risk" || (p.ConfirmPolicy == "confirm_full_tools" && class.Required == "full")))
		var digest string
		if !list || mustConfirm {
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
		var value any
		if tool == "arcssh_list_hosts" {
			value = map[string]any{"id": h.ID, "name": h.Name, "groupId": h.GroupID, "host": h.Host, "port": h.Port, "username": h.Username, "osHint": h.OSHint, "note": h.Note}
		} else {
			value, err = e.Run(ctx, tool, current)
			if err != nil {
				log.Decision = "error"
				return nil, err
			}
		}
		if log.Decision != "approved" {
			log.Decision = "allowed"
		}
		if !list {
			return value, nil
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
	if !list || args.HostID != "" && log.HostID == "" {
		return nil, errors.New("unknown or unauthorized host")
	}
	log.Decision = "allowed"
	return rows, nil
}

func (e *Engine) confirmSingleHost(ctx context.Context, c Caller, p model.McpPolicy, h model.HostSummary, tool string, args Args, class Classification, raw json.RawMessage, digest string, log *model.McpAuditEntry) error {
	policyJSON, err := json.Marshal(p)
	if err != nil {
		return err
	}
	key := grantKey{c.Source, h.ID, "", tool, string(raw), digest, "", string(policyJSON)}
	cmdText := args.Command
	if cmdText == "" && args.Path != "" {
		cmdText = summarizeCall(tool, args)
	}
	req := model.McpApprovalRequest{
		RequestID:     uuid.NewString(),
		HostID:        h.ID,
		HostName:      h.Name,
		Tool:          tool,
		Command:       cmdText,
		ArgumentsJSON: string(raw),
		Risk:          class.Risk,
		Reasons:       class.Reasons,
		CallerSource:  c.Source,
		AllowTimed:    !class.Force && !class.Irreversible,
	}
	decision := "once"
	if !e.hasTimedGrant(key) {
		log.RequestID = req.RequestID
		decision = e.Approvals.Wait(ctx, req, p.ApprovalTimeoutSec)
		if decision != "once" && decision != "hour" {
			log.Decision = "denied"
			if decision == "timeout" {
				log.Decision = decision
			}
			return fmt.Errorf("approval %s", decision)
		}
	}
	currentPolicy := e.Policy.Get()
	hosts := e.Hosts()
	i := slices.IndexFunc(hosts, func(live model.HostSummary) bool { return live.ID == h.ID })
	if i < 0 || !allowed(currentPolicy, hosts[i], c, tool, class) {
		return errors.New("approval drift: host authorization changed")
	}
	live, err := json.Marshal(currentPolicy)
	if err != nil {
		return err
	}
	nowHash, err := e.Hash(h.ID)
	if err != nil || nowHash != digest || string(live) != string(policyJSON) {
		return errors.New("approval drift: host or policy changed")
	}
	if decision == "hour" {
		e.saveTimedGrant(key)
	}
	log.Decision = "approved"
	return nil
}

func (e *Engine) callRelay(ctx context.Context, c Caller, p model.McpPolicy, args Args, class Classification, raw json.RawMessage, log *model.McpAuditEntry) (any, error) {
	hosts := e.Hosts()
	si := slices.IndexFunc(hosts, func(h model.HostSummary) bool { return h.ID == args.SrcHostID })
	di := slices.IndexFunc(hosts, func(h model.HostSummary) bool { return h.ID == args.DstHostID })
	if si < 0 || di < 0 {
		return nil, errors.New("unknown or unauthorized host")
	}
	srcHost, dstHost := hosts[si], hosts[di]
	srcClass := Classification{Required: "read", Risk: "read"}
	if !allowed(p, srcHost, c, "arcssh_sftp_relay", srcClass) || !allowed(p, dstHost, c, "arcssh_sftp_relay", class) {
		return nil, errors.New("host access denied")
	}
	log.HostID = dstHost.ID
	log.HostName = srcHost.Name + " -> " + dstHost.Name

	srcDigest, err := e.Hash(srcHost.ID)
	if err != nil {
		return nil, err
	}
	dstDigest, err := e.Hash(dstHost.ID)
	if err != nil {
		return nil, err
	}
	mustConfirm := class.Force || (p.ConfirmPolicy != "off" && (class.Risk == "high_risk" || (p.ConfirmPolicy == "confirm_full_tools" && class.Required == "full")))
	if mustConfirm {
		policyJSON, err := json.Marshal(p)
		if err != nil {
			return nil, err
		}
		key := grantKey{c.Source, srcHost.ID, dstHost.ID, "arcssh_sftp_relay", string(raw), srcDigest, dstDigest, string(policyJSON)}
		req := model.McpApprovalRequest{
			RequestID:     uuid.NewString(),
			HostID:        dstHost.ID,
			HostName:      log.HostName,
			Tool:          "arcssh_sftp_relay",
			Command:       fmt.Sprintf("relay %s:%s -> %s:%s", srcHost.Name, args.SrcPath, dstHost.Name, args.DstPath),
			ArgumentsJSON: string(raw),
			Risk:          class.Risk,
			Reasons:       class.Reasons,
			CallerSource:  c.Source,
			AllowTimed:    !class.Force && !class.Irreversible,
		}
		decision := "once"
		if !e.hasTimedGrant(key) {
			log.RequestID = req.RequestID
			decision = e.Approvals.Wait(ctx, req, p.ApprovalTimeoutSec)
			if decision != "once" && decision != "hour" {
				log.Decision = "denied"
				if decision == "timeout" {
					log.Decision = decision
				}
				return nil, fmt.Errorf("approval %s", decision)
			}
		}
		currentPolicy := e.Policy.Get()
		liveHosts := e.Hosts()
		nsi := slices.IndexFunc(liveHosts, func(live model.HostSummary) bool { return live.ID == srcHost.ID })
		ndi := slices.IndexFunc(liveHosts, func(live model.HostSummary) bool { return live.ID == dstHost.ID })
		if nsi < 0 || ndi < 0 ||
			!allowed(currentPolicy, liveHosts[nsi], c, "arcssh_sftp_relay", srcClass) ||
			!allowed(currentPolicy, liveHosts[ndi], c, "arcssh_sftp_relay", class) {
			return nil, errors.New("approval drift: host authorization changed")
		}
		livePolicyJSON, err := json.Marshal(currentPolicy)
		if err != nil {
			return nil, err
		}
		nowSrcHash, err1 := e.Hash(srcHost.ID)
		nowDstHash, err2 := e.Hash(dstHost.ID)
		if err1 != nil || err2 != nil || nowSrcHash != srcDigest || nowDstHash != dstDigest || string(livePolicyJSON) != string(policyJSON) {
			return nil, errors.New("approval drift: host or policy changed")
		}
		if decision == "hour" {
			e.saveTimedGrant(key)
		}
		log.Decision = "approved"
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
	}
	return value, nil
}
