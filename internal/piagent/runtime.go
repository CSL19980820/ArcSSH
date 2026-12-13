package piagent

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"bufio"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

//go:embed assets/arcssh-pi-mcp-bridge.mjs
var extension []byte

type run struct {
	text   strings.Builder
	view   model.PiRunView
	cancel context.CancelFunc
	done   chan struct{}
}
type Runtime struct {
	Config           *Config
	dir              string
	bridge           *mcpbridge.Server
	root             context.Context
	emit             func(string, any)
	mu               sync.Mutex
	runs             map[string]*run
	history          []string
	binary           string
	systemSkillRoots []skillRoot
}

func New(root context.Context, dir string, b *mcpbridge.Server, emit func(string, any)) *Runtime {
	return &Runtime{Config: NewConfig(dir), dir: dir, bridge: b, root: root, emit: emit, runs: map[string]*run{}, binary: Binary()}
}
func (r *Runtime) Get(id string) (model.PiRunView, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	v, ok := r.runs[id]
	if !ok {
		return model.PiRunView{}, errors.New("unknown Pi run")
	}
	return v.view, nil
}
func (r *Runtime) Abort(id string) error {
	r.mu.Lock()
	v, ok := r.runs[id]
	if ok && v.view.Status == "running" {
		v.cancel()
	}
	r.mu.Unlock()
	if !ok {
		return errors.New("unknown Pi run")
	}
	<-v.done
	return nil
}
func (r *Runtime) Start(req model.PiRunRequest, hosts []model.HostSummary) (string, error) {
	if strings.TrimSpace(req.Prompt) == "" {
		return "", errors.New("prompt required")
	}
	ids := slices.Clone(req.HostIDs)
	if req.ActiveHostID != "" && !slices.Contains(ids, req.ActiveHostID) {
		ids = append(ids, req.ActiveHostID)
	}
	type target struct{ ID, Name string }
	targets := []target{}
	for _, id := range ids {
		i := slices.IndexFunc(hosts, func(h model.HostSummary) bool { return h.ID == id })
		if i < 0 {
			return "", fmt.Errorf("unknown host %q", id)
		}
		targets = append(targets, target{id, hosts[i].Name})
	}
	cfg, env, err := r.Config.load()
	if err != nil {
		return "", err
	}
	if !file(r.binary) {
		return "", fmt.Errorf("MCP program missing: %s", r.binary)
	}
	exe, args, err := cfg.program()
	if err != nil {
		return "", err
	}
	endpoint, revoke, err := r.bridge.RegisterPiRunToken(ids, cfg.AllowWrites)
	if err != nil {
		return "", err
	}
	id := uuid.NewString()
	ctx, cancel := context.WithCancel(r.root)
	v := &run{view: model.PiRunView{RunID: id, Status: "running", StartedAt: time.Now().UnixMilli()}, cancel: cancel, done: make(chan struct{})}
	r.mu.Lock()
	if ctx.Err() != nil {
		r.mu.Unlock()
		cancel()
		revoke()
		return "", ctx.Err()
	}
	r.runs[id] = v
	r.mu.Unlock()
	go func() {
		defer close(v.done)
		scope, _ := json.Marshal(targets)
		prompt := "Use only registered arcssh_* tools. Authorized hosts (id/name): " + string(scope) + "; active host: " + req.ActiveHostID + "\nContext: " + req.ContextSummary + "\nRequest: " + req.Prompt
		modelName := req.Model
		if modelName == "" {
			modelName = cfg.Model
		}
		thinking := req.ThinkingLevel
		if thinking == "" {
			thinking = cfg.ThinkingLevel
		}
		err := r.session(ctx, exe, args, env, endpoint, modelName, thinking, prompt, id, cfg.AllowWrites, nil)
		revoke()
		r.mu.Lock()
		status := "completed"
		if ctx.Err() != nil || errors.Is(err, context.Canceled) {
			status = "aborted"
		} else if err != nil {
			status = "error"
			v.view.Error = err.Error()
		}
		v.view.Status = status
		v.view.EndedAt = time.Now().UnixMilli()
		msg := v.view.Error
		r.history = append(r.history, id)
		if len(r.history) > 128 {
			delete(r.runs, r.history[0])
			r.history = r.history[1:]
		}
		r.mu.Unlock()
		cancel()
		kind := "agent_end"
		if status == "error" {
			kind = "error"
		}
		r.emit("pi:event", model.PiRunEvent{RunID: id, Type: kind, Error: msg, IsError: status == "error"})
	}()
	return id, nil
}
func (r *Runtime) Wait() {
	r.mu.Lock()
	live := []*run{}
	for _, v := range r.runs {
		live = append(live, v)
		v.cancel()
	}
	r.mu.Unlock()
	for _, v := range live {
		<-v.done
	}
}
func (r *Runtime) Models(ctx context.Context) ([]model.PiModelInfo, error) {
	cfg, env, err := r.Config.load()
	if err != nil {
		return nil, err
	}
	exe, args, err := cfg.program()
	if err != nil {
		return nil, err
	}
	models := []model.PiModelInfo{}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	err = r.session(ctx, exe, args, env, mcpbridge.Endpoint{}, "", "", "", "", false, &models)
	return models, err
}

func (r *Runtime) buildSessionArgs(baseArgs []string, extPath, modelName, thinking string, skillPaths []string) []string {
	args := append(
		slices.Clone(baseArgs),
		"--mode", "rpc",
		"--no-session",
		"--no-extensions",
		"--no-mcp",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-builtin-tools",
		"--no-approve",
	)
	if extPath != "" {
		args = append(args, "-e", extPath)
		for _, sp := range skillPaths {
			if strings.TrimSpace(sp) != "" {
				args = append(args, "--skill", sp)
			}
		}
		if modelName != "" && modelName != "default" {
			provider, m, ok := strings.Cut(modelName, "/")
			if ok {
				args = append(args, "--provider", provider, "--model", m)
			} else {
				args = append(args, "--model", modelName)
			}
		}
		if thinking != "" {
			args = append(args, "--thinking", thinking)
		}
	}
	return args
}

func (r *Runtime) session(ctx context.Context, exe string, args []string, env map[string]string, ep mcpbridge.Endpoint, modelName, thinking, prompt, id string, writes bool, models *[]model.PiModelInfo) (err error) {
	dir, err := os.MkdirTemp("", "arcssh-pi-*")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(dir)) }()
	for _, k := range []string{
		"SYSTEMROOT", "COMSPEC", "PATH", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
		"HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "TMPDIR",
	} {
		if _, set := env[k]; !set {
			if v, ok := os.LookupEnv(k); ok {
				env[k] = v
			}
		}
	}
	ready := filepath.Join(dir, "ready")
	extPath := ""
	var skillPaths []string
	if models == nil {
		extPath = filepath.Join(dir, "arcssh-pi-mcp-bridge.mjs")
		if err = os.WriteFile(extPath, extension, 0600); err != nil {
			return err
		}
		skillPaths, err = r.EnabledSkillPaths()
		if err != nil {
			return err
		}
		tools, _ := json.Marshal(mcpcore.Tools)
		env["ARCSSH_PI_ENABLED_TOOLS"] = string(tools)
		env["ARCSSH_PI_MCP_PROGRAM"] = r.binary
		env["ARCSSH_PI_BRIDGE_READY_FILE"] = ready
		env["ARCSSH_DATA_DIR"] = r.dir
		env["ARCSSH_MCP_BRIDGE_URL"] = ep.URL
		env["ARCSSH_MCP_BRIDGE_TOKEN"] = ep.Token
		env["ARCSSH_MCP_ALLOW_WRITES"] = fmt.Sprint(writes)
	}
	args = r.buildSessionArgs(args, extPath, modelName, thinking, skillPaths)
	block := make([]string, 0, len(env))
	for k, v := range env {
		block = append(block, k+"="+v)
	}
	p, err := startProcess(ctx, exe, args, block, dir)
	if err != nil {
		return err
	}
	defer p.close()
	if models == nil {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		deadline := time.NewTimer(30 * time.Second)
		defer deadline.Stop()
		for !file(ready) {
			select {
			case <-ticker.C:
			case <-ctx.Done():
				return ctx.Err()
			case <-p.done:
				return errors.New("Pi exited during tool registration")
			case <-deadline.C:
				return errors.New("Pi tool registration timed out")
			}
		}
	}
	cmd := map[string]string{"type": "prompt", "message": prompt}
	if models != nil {
		cmd = map[string]string{"type": "get_available_models"}
	}
	if err = json.NewEncoder(p.in).Encode(cmd); err != nil {
		return err
	}
	reader := bufio.NewReader(p.out)
	message := messageBlocks{blocks: map[int]*contentBlock{}}
	for {
		line, readErr := reader.ReadBytes('\n')
		if len(line) > 0 {
			var event wire
			if err = json.Unmarshal(line, &event); err != nil {
				return fmt.Errorf("invalid Pi RPC record: %w", err)
			}
			if event.Type == "response" && event.Command == cmd["type"] {
				if !event.Success {
					return errors.New("Pi rejected " + event.Command)
				}
				if models != nil {
					for _, v := range event.Data.Models {
						if v.ThinkingLevels == nil {
							v.ThinkingLevels = modelLevels(v.Reasoning, v.ThinkingLevelMap)
						}
						*models = append(*models, model.PiModelInfo{ID: v.Provider + "/" + v.ID, DisplayName: v.Name, Provider: v.Provider, ThinkingLevels: v.ThinkingLevels})
					}
					return nil
				}
				if event.Data.Disposition == "handled" {
					return nil
				}
			}
			if models == nil {
				if event.Type == "agent_settled" {
					if event.Aborted {
						return context.Canceled
					}
					return nil
				}
				if err = r.event(id, event, &message); err != nil {
					return err
				}
			}
		}
		if readErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(readErr, io.EOF) {
				return errors.New("Pi exited before terminal response")
			}
			return readErr
		}
	}
}
