package piagent

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type run struct {
	text      strings.Builder
	thinking  strings.Builder
	toolCalls []model.AiToolCall
	sessionID string
	driverID  string
	view      model.PiRunView
	tracker   *runStatusTracker
	cancel    context.CancelFunc
	done      chan struct{}
}

type Runtime struct {
	Config                    *Config
	dir                       string
	bridge                    *mcpbridge.Server
	root                      context.Context
	emit                      func(string, any)
	longWaitThreshold         time.Duration
	ExternalPermissionHandler ExternalPermissionHandler
	mu                        sync.Mutex
	sessionMu                 sync.Mutex
	modelCacheMu              sync.Mutex
	modelCache                map[string]model.AgentModelListResult
	runs                      map[string]*run
	history                   []string
	binary                    string
	systemSkillRoots          []skillRoot
}

func New(root context.Context, dir string, b *mcpbridge.Server, emit func(string, any)) *Runtime {
	return &Runtime{
		Config:     NewConfig(dir),
		dir:        dir,
		bridge:     b,
		root:       root,
		emit:       emit,
		modelCache: map[string]model.AgentModelListResult{},
		runs:       map[string]*run{},
		binary:     Binary(),
	}
}

func (r *Runtime) Get(id string) (model.PiRunView, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	v, ok := r.runs[id]
	if !ok {
		return model.PiRunView{}, errors.New("unknown agent run")
	}
	return v.view, nil
}

func (r *Runtime) longWaitDuration() time.Duration {
	if r != nil && r.longWaitThreshold > 0 {
		return r.longWaitThreshold
	}
	return DefaultLongWaitThreshold
}

func (r *Runtime) trackerForRun(id string) *runStatusTracker {
	r.mu.Lock()
	defer r.mu.Unlock()
	if v := r.runs[id]; v != nil {
		return v.tracker
	}
	return nil
}

func (r *Runtime) Abort(id string) error {
	r.mu.Lock()
	v, ok := r.runs[id]
	var tracker *runStatusTracker
	if ok && v.view.Status == "running" {
		tracker = v.tracker
		v.cancel()
	}
	r.mu.Unlock()
	if !ok {
		return errors.New("unknown agent run")
	}
	if tracker != nil {
		tracker.onStopping()
	}
	<-v.done
	return nil
}

func (r *Runtime) recordRunText(id, delta string) {
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		v.text.WriteString(delta)
		v.view.Text = v.text.String()
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunThinking(id, delta string) {
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		v.thinking.WriteString(delta)
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunToolStart(id, toolCallID, toolName, argsJSON string) {
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		if toolCallID == "" {
			toolCallID = fmt.Sprintf("%s-%d", toolName, len(v.toolCalls)+1)
		}
		found := false
		for _, tc := range v.toolCalls {
			if tc.ID == toolCallID {
				found = true
				break
			}
		}
		if !found {
			v.toolCalls = append(v.toolCalls, model.AiToolCall{
				ID:       toolCallID,
				Name:     toolName,
				ArgsJSON: argsJSON,
				Status:   "running",
			})
		}
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunToolEnd(id, toolCallID, toolName, resultText string, isErr bool) {
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		status := "done"
		if isErr {
			status = "error"
		}
		for i := range v.toolCalls {
			if (toolCallID != "" && v.toolCalls[i].ID == toolCallID) ||
				(toolCallID == "" && v.toolCalls[i].Name == toolName && v.toolCalls[i].Status == "running") {
				v.toolCalls[i].ResultText = resultText
				v.toolCalls[i].IsError = isErr
				v.toolCalls[i].Status = status
				break
			}
		}
	}
	r.mu.Unlock()
}

func inheritSafeBaseEnv(userEnv map[string]string) map[string]string {
	env := maps.Clone(userEnv)
	if env == nil {
		env = map[string]string{}
	}
	for _, k := range []string{
		"SYSTEMROOT", "COMSPEC", "PATHEXT", "PATH", "TEMP", "TMP",
		"USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
		"ProgramFiles", "ProgramFiles(x86)", "ProgramData",
		"HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL",
		"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "TMPDIR",
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
		"http_proxy", "https_proxy", "all_proxy", "no_proxy",
		"SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
		"OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME",
		"ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR",
		"GEMINI_API_KEY", "GOOGLE_API_KEY",
	} {
		if _, set := env[k]; !set {
			if v, ok := os.LookupEnv(k); ok {
				env[k] = v
			}
		}
	}
	// Ensure GUI-launched subprocesses (e.g. npx/node) can find tools in extraSearchDirs.
	curPath := env["PATH"]
	sep := string(os.PathListSeparator)
	var extraToAppend []string
	for _, d := range extraSearchDirs() {
		if _, err := os.Stat(d); err != nil {
			continue
		}
		if !strings.Contains(strings.ToLower(curPath), strings.ToLower(d)) {
			extraToAppend = append(extraToAppend, d)
		}
	}
	if len(extraToAppend) > 0 {
		if curPath != "" {
			env["PATH"] = curPath + sep + strings.Join(extraToAppend, sep)
		} else {
			env["PATH"] = strings.Join(extraToAppend, sep)
		}
	}
	return env
}

// DetectEnvironment checks Node/npm/pnpm/brew/winget and scans installed ACP CLI agents.
func (r *Runtime) DetectEnvironment() model.AgentEnvironmentCheck {
	return DetectEnvironment("")
}

// AutoDetectAndSyncDrivers scans local CLIs and automatically creates/repairs ACP driver entries.
func (r *Runtime) AutoDetectAndSyncDrivers() (model.AutoDetectDriversResult, error) {
	env := r.DetectEnvironment()
	cfg, added, updated, err := r.Config.SyncDetectedDrivers(env)
	if err != nil {
		return model.AutoDetectDriversResult{}, err
	}
	if len(added) > 0 || len(updated) > 0 {
		r.InvalidateModelCache("")
	}
	return model.AutoDetectDriversResult{
		Config:  cfg,
		Env:     env,
		Added:   added,
		Updated: updated,
	}, nil
}

// ActiveDriverStatus checks whether the active (or first ready) ACP driver command resolves on this host.
func (r *Runtime) ActiveDriverStatus() model.PiStatus {
	cfg, driver, _, err := r.Config.resolveDriver("")
	if err != nil {
		_ = cfg
		return model.PiStatus{Source: "missing", Error: err.Error()}
	}
	exe, rErr := ResolveExecutable(driver.Command)
	if rErr != nil {
		return model.PiStatus{Source: "missing", Error: rErr.Error()}
	}
	return model.PiStatus{
		Available:    true,
		Source:       "path",
		ResolvedPath: exe,
	}
}

func (r *Runtime) Start(req model.PiRunRequest, hosts []model.HostSummary) (string, error) {
	if strings.TrimSpace(req.Prompt) == "" {
		return "", errors.New("prompt required")
	}
	ids := slices.Clone(req.HostIDs)
	if len(ids) == 0 {
		ids = make([]string, 0, len(hosts))
		for _, h := range hosts {
			ids = append(ids, h.ID)
		}
	}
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
	cfg, driver, env, err := r.Config.resolveDriver(req.DriverID)
	if err != nil {
		return "", err
	}
	if !driver.Enabled {
		return "", fmt.Errorf("agent driver %q is disabled", driver.Name)
	}
	if _, rErr := ResolveExecutable(driver.Command); rErr != nil {
		return "", rErr
	}

	sessionRec, priorMessages, err := r.ensureAndRecordUserTurn(req.SessionID, strings.TrimSpace(req.Prompt), req.ActiveHostID, driver.ID)
	if err != nil {
		return "", err
	}

	endpoint, revoke, err := r.bridge.RegisterPiRunToken(ids, cfg.AllowWrites)
	if err != nil {
		return "", err
	}

	id := uuid.NewString()
	ctx, cancel := context.WithCancel(r.root)
	tracker := newRunStatusTracker(id, sessionRec.ID, r.longWaitDuration(), r.emit)
	v := &run{
		sessionID: sessionRec.ID,
		driverID:  driver.ID,
		view:      model.PiRunView{RunID: id, Status: "running", StartedAt: time.Now().UnixMilli()},
		tracker:   tracker,
		cancel:    cancel,
		done:      make(chan struct{}),
	}
	r.mu.Lock()
	if ctx.Err() != nil {
		r.mu.Unlock()
		cancel()
		revoke()
		return "", ctx.Err()
	}
	r.runs[id] = v
	r.mu.Unlock()
	tracker.start()

	go func() {
		defer close(v.done)
		scope, _ := json.Marshal(targets)
		var promptBuilder strings.Builder
		promptBuilder.WriteString("Use only registered arcssh_* tools for remote SSH/SFTP operations. Authorized hosts (id/name): ")
		promptBuilder.WriteString(string(scope))
		promptBuilder.WriteString("; active host: ")
		promptBuilder.WriteString(req.ActiveHostID)
		if req.ContextSummary != "" {
			promptBuilder.WriteString("\nContext: ")
			promptBuilder.WriteString(req.ContextSummary)
		}

		if skillPaths, spErr := r.EnabledSkillPaths(); spErr == nil && len(skillPaths) > 0 {
			promptBuilder.WriteString("\nEnabled ArcSSH skill files: ")
			promptBuilder.WriteString(strings.Join(skillPaths, ", "))
		}

		if len(priorMessages) > 0 {
			if historyText := buildPriorConversationContext(priorMessages); historyText != "" {
				promptBuilder.WriteString("\n\nPrevious conversation in this session:\n")
				promptBuilder.WriteString(historyText)
			}
		}
		promptBuilder.WriteString("\n\nCurrent Request: ")
		promptBuilder.WriteString(req.Prompt)
		prompt := promptBuilder.String()

		modelName := strings.TrimSpace(req.Model)
		if modelName == "" {
			modelName = strings.TrimSpace(driver.Model)
		}
		if modelName == "" {
			modelName = strings.TrimSpace(cfg.Model)
		}
		thinking := strings.TrimSpace(req.ThinkingLevel)
		if thinking == "" {
			thinking = strings.TrimSpace(driver.ThinkingLevel)
		}
		if thinking == "" {
			thinking = strings.TrimSpace(cfg.ThinkingLevel)
		}

		extSessionID, runErr := r.runACPSession(ctx, driver, env, endpoint, modelName, thinking, prompt, id, cfg.AllowWrites)
		revoke()

		r.mu.Lock()
		status := "completed"
		if ctx.Err() != nil || errors.Is(runErr, context.Canceled) {
			status = "aborted"
		} else if runErr != nil {
			status = "error"
			v.view.Error = runErr.Error()
		}
		v.view.Status = status
		v.view.EndedAt = time.Now().UnixMilli()
		msgErr := v.view.Error
		assistantMsg := model.AiMessage{
			ID:        "a_" + id[:12],
			Role:      "assistant",
			Content:   v.text.String(),
			Thinking:  v.thinking.String(),
			CreatedAt: v.view.EndedAt,
			ToolCalls: slices.Clone(v.toolCalls),
		}
		if assistantMsg.Content == "" && msgErr != "" {
			assistantMsg.Content = "执行失败：" + msgErr
		}
		r.history = append(r.history, id)
		if len(r.history) > 128 {
			delete(r.runs, r.history[0])
			r.history = r.history[1:]
		}
		r.mu.Unlock()

		if assistantMsg.Content != "" || len(assistantMsg.ToolCalls) > 0 {
			r.recordAssistantTurn(sessionRec.ID, assistantMsg, extSessionID)
		}

		cancel()
		finalStatus := RunStatusCompleted
		switch status {
		case "aborted":
			finalStatus = RunStatusStopped
		case "error":
			finalStatus = RunStatusFailed
		}
		tracker.finish(finalStatus, msgErr)
		inTok, outTok, _, _ := tracker.snapshotUsage()
		kind := "agent_end"
		if status == "error" {
			kind = "error"
		}
		r.emit("pi:event", model.PiRunEvent{
			RunID:        id,
			Type:         kind,
			Error:        msgErr,
			IsError:      status == "error",
			InputTokens:  inTok,
			OutputTokens: outTok,
		})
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
	res, err := r.ListDriverModels(ctx, "", false)
	if err != nil {
		return nil, err
	}
	return res.Models, nil
}
