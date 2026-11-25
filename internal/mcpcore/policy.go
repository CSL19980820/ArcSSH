package mcpcore

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

type Policy struct {
	mu    sync.RWMutex
	path  string
	value model.McpPolicy
}

func defaults() model.McpPolicy {
	return model.McpPolicy{Version: 2, DefaultAccess: "read", ConfirmPolicy: "high_risk", ApprovalTimeoutSec: 120, GroupRules: map[string]model.McpAccessLevel{}, HostRules: map[string]model.McpAccessLevel{}, EnabledTools: map[string]bool{}, CustomRules: []model.McpCustomRule{}, HTTPHost: "127.0.0.1", HTTPPort: 18930}
}

var levels = map[model.McpAccessLevel]int{"none": 0, "read": 1, "write": 2, "full": 3}

func normalize(p *model.McpPolicy) error {
	if p.Version != 2 {
		return errors.New("expected MCP policy version 2")
	}
	if _, ok := levels[p.DefaultAccess]; !ok {
		return errors.New("invalid default access")
	}
	for _, rules := range []map[string]model.McpAccessLevel{p.GroupRules, p.HostRules} {
		for id, v := range rules {
			if _, ok := levels[v]; id == "" || !ok {
				return errors.New("invalid access override")
			}
		}
	}
	if p.ConfirmPolicy == "" {
		p.ConfirmPolicy = "high_risk"
	}
	switch p.ConfirmPolicy {
	case "off", "high_risk", "confirm_full_tools":
	default:
		return errors.New("invalid confirmation policy")
	}
	if p.ApprovalTimeoutSec == 0 {
		p.ApprovalTimeoutSec = 120
	}
	p.ApprovalTimeoutSec = max(15, min(600, p.ApprovalTimeoutSec))
	if p.HTTPHost == "" {
		p.HTTPHost = "127.0.0.1"
	}
	if p.HTTPPort == 0 {
		p.HTTPPort = 18930
	}
	if p.HTTPHost != "127.0.0.1" || p.HTTPPort < 1 || p.HTTPPort > 65535 {
		return errors.New("invalid MCP loopback endpoint")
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
	if err = json.Unmarshal(data, &p.value); err != nil {
		return nil, err
	}
	return p, normalize(&p.value)
}
func (p *Policy) Get() model.McpPolicy { p.mu.RLock(); defer p.mu.RUnlock(); return clone(p.value) }
func clone(v model.McpPolicy) model.McpPolicy {
	v.GroupRules = maps.Clone(v.GroupRules)
	v.HostRules = maps.Clone(v.HostRules)
	v.EnabledTools = maps.Clone(v.EnabledTools)
	v.CustomRules = slices.Clone(v.CustomRules)
	return v
}
func (p *Policy) Save(v model.McpPolicy) (model.McpPolicy, error) {
	if err := normalize(&v); err != nil {
		return v, err
	}
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return v, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err = store.WriteAtomic(p.path, b); err == nil {
		p.value = clone(v)
	}
	return v, err
}
func AllowsWrites(v string) bool { return v == "1" || strings.EqualFold(v, "true") }
func Access(p model.McpPolicy, h model.HostSummary, readOnly bool) model.McpAccessLevel {
	v := p.DefaultAccess
	if x, ok := p.GroupRules[h.GroupID]; ok {
		v = x
	}
	if x, ok := p.HostRules[h.ID]; ok {
		v = x
	}
	env, set := os.LookupEnv("ARCSSH_MCP_ALLOW_WRITES")
	if (readOnly || set && !AllowsWrites(env)) && levels[v] > 1 {
		return "read"
	}
	return v
}
