package mcpcore

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

type Policy struct {
	mu       sync.RWMutex
	path     string
	value    model.McpPolicy
	onChange func(int64)
}

func defaults() model.McpPolicy {
	return model.McpPolicy{
		Version:               3,
		Visibility:            "all",
		AllowedGroupIDs:       []string{},
		AllowedHostIDs:        []string{},
		DefaultAccess:         "read",
		CallConfirmation:      "high_risk",
		ConfirmPolicy:         "high_risk",
		ApprovalTimeoutSec:    90,
		DefaultExecTimeoutSec: 30,
		GroupRules:            map[string]model.McpAccessLevel{},
		HostRules:             map[string]model.McpHostRule{},
		EnabledTools:          map[string]bool{},
		CustomRules:           []model.McpCustomRule{},
		HTTP: model.McpHTTPConfig{
			Enabled:        false,
			Host:           "127.0.0.1",
			Port:           18930,
			Path:           "/mcp",
			AllowRemote:    false,
			AllowedHosts:   []string{},
			AllowedOrigins: []string{},
		},
		HTTPEnabled:        false,
		HTTPHost:           "127.0.0.1",
		HTTPPort:           18930,
		EmergencyReadOnly:  false,
		AuditRetentionDays: 30,
		AuditMaxEntries:    2000,
		Generation:         1,
	}
}

var levels = map[model.McpAccessLevel]int{"none": 0, "read": 1, "write": 2, "full": 3}

func validOverrideLevel(v model.McpAccessLevel) bool {
	if v == "" || v == "inherit" {
		return true
	}
	_, ok := levels[v]
	return ok
}

func isLoopbackBindHost(host string) bool {
	h := strings.Trim(strings.TrimSpace(host), "[]")
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func normalize(p *model.McpPolicy) error {
	if p.Version == 0 {
		p.Version = 3
	}
	if p.Version != 2 && p.Version != 3 {
		return errors.New("expected MCP policy version 2 or 3")
	}
	wasV2 := p.Version == 2
	p.Version = 3

	if p.Visibility == "" {
		p.Visibility = "all"
	}
	switch p.Visibility {
	case "all", "selected":
	default:
		return errors.New("invalid visibility mode")
	}
	if p.AllowedGroupIDs == nil {
		p.AllowedGroupIDs = []string{}
	}
	if p.AllowedHostIDs == nil {
		p.AllowedHostIDs = []string{}
	}

	if _, ok := levels[p.DefaultAccess]; !ok {
		return errors.New("invalid default access")
	}

	if p.GroupRules == nil {
		p.GroupRules = map[string]model.McpAccessLevel{}
	}
	for id, v := range p.GroupRules {
		if id == "" || !validOverrideLevel(v) {
			return errors.New("invalid access override")
		}
	}

	if p.HostRules == nil {
		p.HostRules = map[string]model.McpHostRule{}
	}
	for id, rule := range p.HostRules {
		if id == "" || !validOverrideLevel(rule.Access) {
			return errors.New("invalid access override")
		}
		if rule.Access == "" {
			rule.Access = "inherit"
		}
		if rule.PathScope == "" {
			rule.PathScope = "all"
		}
		switch rule.PathScope {
		case "all", "selected", "none":
		default:
			return fmt.Errorf("invalid path scope %q", rule.PathScope)
		}
		if len(rule.AllowedPaths) > 0 {
			cleaned := make([]string, 0, len(rule.AllowedPaths))
			seen := make(map[string]struct{}, len(rule.AllowedPaths))
			for _, rawPath := range rule.AllowedPaths {
				trimmed := strings.TrimSpace(rawPath)
				if trimmed == "" {
					continue
				}
				if !strings.HasPrefix(trimmed, "/") || strings.ContainsRune(trimmed, 0) {
					return fmt.Errorf("allowed path %q must be an absolute POSIX path", rawPath)
				}
				cp := path.Clean(trimmed)
				if _, dup := seen[cp]; !dup {
					seen[cp] = struct{}{}
					cleaned = append(cleaned, cp)
				}
			}
			rule.AllowedPaths = cleaned
		}
		p.HostRules[id] = rule
	}

	// Migrate v2 confirmPolicy -> v3 callConfirmation (tighten-only, never relax).
	if p.CallConfirmation == "" {
		switch p.ConfirmPolicy {
		case "off":
			p.CallConfirmation = "off"
		case "high_risk", "confirm_full_tools", "":
			p.CallConfirmation = "high_risk"
		default:
			return errors.New("invalid confirmation policy")
		}
	}
	switch p.CallConfirmation {
	case "off", "high_risk", "write_and_high_risk":
	default:
		return errors.New("invalid call confirmation policy")
	}
	if p.CallConfirmation == "off" {
		p.ConfirmPolicy = "off"
	} else {
		p.ConfirmPolicy = "high_risk"
	}

	if p.ApprovalTimeoutSec == 0 {
		p.ApprovalTimeoutSec = 90
	}
	p.ApprovalTimeoutSec = max(15, min(600, p.ApprovalTimeoutSec))

	if p.DefaultExecTimeoutSec == 0 {
		p.DefaultExecTimeoutSec = 30
	}
	p.DefaultExecTimeoutSec = max(5, min(300, p.DefaultExecTimeoutSec))

	// Merge v2 flat HTTP fields into v3 HTTP config cleanly.
	if wasV2 || (p.HTTP.Host == "" && p.HTTP.Port == 0 && (p.HTTPEnabled || p.HTTPHost != "" || p.HTTPPort != 0)) {
		if !p.HTTP.Enabled && p.HTTPEnabled {
			p.HTTP.Enabled = true
		}
		if p.HTTP.Host == "" && p.HTTPHost != "" {
			p.HTTP.Host = p.HTTPHost
		}
		if p.HTTP.Port == 0 && p.HTTPPort != 0 {
			p.HTTP.Port = p.HTTPPort
		}
	}
	if strings.TrimSpace(p.HTTP.Host) == "" {
		p.HTTP.Host = "127.0.0.1"
	}
	p.HTTP.Host = strings.TrimSpace(p.HTTP.Host)
	if p.HTTP.Port == 0 {
		p.HTTP.Port = 18930
	}
	if p.HTTP.Port < 1 || p.HTTP.Port > 65535 {
		return errors.New("invalid MCP HTTP port")
	}
	if strings.TrimSpace(p.HTTP.Path) == "" {
		p.HTTP.Path = "/mcp"
	}
	if !strings.HasPrefix(p.HTTP.Path, "/") {
		return errors.New("invalid MCP HTTP path")
	}
	if !isLoopbackBindHost(p.HTTP.Host) {
		if !p.HTTP.AllowRemote || len(p.HTTP.AllowedHosts) == 0 || len(p.HTTP.AllowedOrigins) == 0 {
			return errors.New("remote MCP HTTP binding requires allowRemote with non-empty allowedHosts and allowedOrigins")
		}
	}
	if p.HTTP.AllowedHosts == nil {
		p.HTTP.AllowedHosts = []string{}
	}
	if p.HTTP.AllowedOrigins == nil {
		p.HTTP.AllowedOrigins = []string{}
	}
	// Keep legacy flat mirrors synced.
	p.HTTPEnabled = p.HTTP.Enabled
	p.HTTPHost = p.HTTP.Host
	p.HTTPPort = p.HTTP.Port

	if p.EnabledTools == nil {
		p.EnabledTools = map[string]bool{}
	}
	if p.CustomRules == nil {
		p.CustomRules = []model.McpCustomRule{}
	}
	for _, r := range p.CustomRules {
		if strings.TrimSpace(r.Pattern) == "" || (r.Action != "require_approval" && r.Action != "deny") {
			return fmt.Errorf("invalid custom rule %q", r.Name)
		}
		if r.IsRegex {
			if _, err := regexp.Compile(r.Pattern); err != nil {
				return err
			}
		}
	}

	if p.AuditRetentionDays == 0 {
		p.AuditRetentionDays = 30
	}
	p.AuditRetentionDays = max(1, min(365, p.AuditRetentionDays))
	if p.AuditMaxEntries == 0 {
		p.AuditMaxEntries = 2000
	}
	p.AuditMaxEntries = max(100, min(50000, p.AuditMaxEntries))
	if p.Generation <= 0 {
		p.Generation = 1
	}
	return nil
}

func OpenPolicy(dir string) (*Policy, error) {
	p := &Policy{path: filepath.Join(dir, "mcp-policy.json"), value: defaults()}
	data, err := os.ReadFile(p.path)
	if errors.Is(err, os.ErrNotExist) {
		_, err = p.Save(p.value)
		return p, err
	}
	if err != nil {
		return nil, err
	}
	var loaded model.McpPolicy
	if err = json.Unmarshal(data, &loaded); err != nil {
		return nil, err
	}
	if err = normalize(&loaded); err != nil {
		return nil, err
	}
	p.value = clone(loaded)
	return p, nil
}

// OpenPolicyReadOnly loads mcp-policy.json without creating or mutating disk files.
func OpenPolicyReadOnly(dir string) (*Policy, error) {
	p := &Policy{path: filepath.Join(dir, "mcp-policy.json"), value: defaults()}
	if err := p.Reload(); err != nil {
		return nil, err
	}
	return p, nil
}

func (p *Policy) Reload() error {
	data, err := os.ReadFile(p.path)
	if errors.Is(err, os.ErrNotExist) {
		p.mu.Lock()
		p.value = defaults()
		p.mu.Unlock()
		return nil
	}
	if err != nil {
		return err
	}
	var loaded model.McpPolicy
	if err = json.Unmarshal(data, &loaded); err != nil {
		return err
	}
	if err = normalize(&loaded); err != nil {
		return err
	}
	p.mu.Lock()
	p.value = clone(loaded)
	p.mu.Unlock()
	return nil
}

func (p *Policy) SetOnChange(fn func(int64)) {
	p.mu.Lock()
	p.onChange = fn
	p.mu.Unlock()
}

func (p *Policy) Get() model.McpPolicy {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return clone(p.value)
}

func clone(v model.McpPolicy) model.McpPolicy {
	v.AllowedGroupIDs = slices.Clone(v.AllowedGroupIDs)
	v.AllowedHostIDs = slices.Clone(v.AllowedHostIDs)
	v.GroupRules = maps.Clone(v.GroupRules)
	if v.HostRules != nil {
		hr := make(map[string]model.McpHostRule, len(v.HostRules))
		for k, item := range v.HostRules {
			item.AllowedPaths = slices.Clone(item.AllowedPaths)
			hr[k] = item
		}
		v.HostRules = hr
	}
	v.EnabledTools = maps.Clone(v.EnabledTools)
	v.CustomRules = slices.Clone(v.CustomRules)
	v.HTTP.AllowedHosts = slices.Clone(v.HTTP.AllowedHosts)
	v.HTTP.AllowedOrigins = slices.Clone(v.HTTP.AllowedOrigins)
	return v
}

func (p *Policy) Save(v model.McpPolicy) (model.McpPolicy, error) {
	if err := normalize(&v); err != nil {
		return v, err
	}
	p.mu.Lock()
	v.Generation = max(p.value.Generation, v.Generation) + 1
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		p.mu.Unlock()
		return v, err
	}
	if err = store.WriteAtomic(p.path, b); err != nil {
		p.mu.Unlock()
		return v, err
	}
	p.value = clone(v)
	cb := p.onChange
	gen := v.Generation
	p.mu.Unlock()
	if cb != nil {
		cb(gen)
	}
	return clone(v), nil
}

func AllowsWrites(v string) bool { return v == "1" || strings.EqualFold(v, "true") }

// EvaluateHostAccess computes the effective 7-layer MCP access level, visibility,
// path scope, and exact inheritance source for a single host.
func EvaluateHostAccess(p model.McpPolicy, h model.HostSummary, groups []model.Group, callerReadOnly bool) model.McpEffectiveHostAccess {
	out := model.McpEffectiveHostAccess{
		HostID:        h.ID,
		Visible:       true,
		Effective:     p.DefaultAccess,
		Source:        "global",
		ReadOnlyGuard: h.ReadOnly,
		IsProduction:  h.IsProduction,
		PathScope:     "all",
	}

	groupByID := make(map[string]model.Group, len(groups))
	for _, g := range groups {
		groupByID[g.ID] = g
	}
	// Build root -> leaf ancestor chain so closer child groups override parent groups.
	chain := make([]model.Group, 0, 4)
	seen := make(map[string]bool, 4)
	cur := h.GroupID
	for cur != "" && !seen[cur] {
		seen[cur] = true
		g, ok := groupByID[cur]
		if !ok {
			// Still keep direct group ID fallback if groups slice wasn't provided.
			if len(groups) == 0 {
				chain = append(chain, model.Group{ID: cur, Name: cur})
			}
			break
		}
		chain = append(chain, g)
		cur = g.ParentID
	}
	slices.Reverse(chain)

	// Layer 3: Visibility ("all" vs "selected").
	if p.Visibility == "selected" {
		visible := slices.Contains(p.AllowedHostIDs, h.ID)
		if !visible {
			for _, g := range chain {
				if slices.Contains(p.AllowedGroupIDs, g.ID) {
					visible = true
					break
				}
			}
		}
		if !visible {
			out.Visible = false
			out.Effective = "none"
			out.Source = "hidden"
			return out
		}
	}

	// Layer 5: 5-tier inheritance (global -> ancestor group -> child group -> host rule -> path scope).
	for _, g := range chain {
		if rule, ok := p.GroupRules[g.ID]; ok && rule != "" && rule != "inherit" {
			out.Effective = rule
			name := g.Name
			if name == "" {
				name = g.ID
			}
			out.Source = "group:" + name
		}
	}
	if hr, ok := p.HostRules[h.ID]; ok {
		if hr.PathScope != "" {
			out.PathScope = hr.PathScope
		}
		out.AllowedPaths = slices.Clone(hr.AllowedPaths)
		if hr.Access != "" && hr.Access != "inherit" {
			out.Effective = hr.Access
			out.Source = "host"
		}
	}

	// Layer 4 & Layer 1: Hard guards & tighten-only caps (never elevate above effective).
	if levels[out.Effective] > 1 {
		if p.EmergencyReadOnly {
			out.Effective = "read"
			out.Source = "emergency_readonly"
		} else if h.ReadOnly {
			out.Effective = "read"
			out.Source = "readonly_guard"
		} else {
			env, set := os.LookupEnv("ARCSSH_MCP_ALLOW_WRITES")
			if callerReadOnly || (set && !AllowsWrites(env)) {
				out.Effective = "read"
			}
		}
	}
	return out
}

// CheckPathScope enforces per-host SFTP directory sub-scoping (PathScope: all|selected|none).
func CheckPathScope(eff model.McpEffectiveHostAccess, remotePath string) error {
	switch eff.PathScope {
	case "", "all":
		return nil
	case "none":
		return errors.New("PATH_OUT_OF_SCOPE: SFTP path access is disabled for this host")
	case "selected":
		cleaned := path.Clean(remotePath)
		if !strings.HasPrefix(cleaned, "/") {
			return errors.New("PATH_OUT_OF_SCOPE: remote path must be absolute")
		}
		for _, allowed := range eff.AllowedPaths {
			base := path.Clean(allowed)
			if base == "/" || cleaned == base || strings.HasPrefix(cleaned, base+"/") {
				return nil
			}
		}
		return fmt.Errorf("PATH_OUT_OF_SCOPE: path %q is outside host allowed paths", cleaned)
	default:
		return errors.New("PATH_OUT_OF_SCOPE: invalid host path scope")
	}
}

func Access(p model.McpPolicy, h model.HostSummary, readOnly bool) model.McpAccessLevel {
	return EvaluateHostAccess(p, h, nil, readOnly).Effective
}
