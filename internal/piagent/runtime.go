package piagent

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/google/uuid"
)

type cachedModelList struct {
	result      model.AgentModelListResult
	fingerprint string
	fetchedAt   time.Time
}

type cachedSessionFile struct {
	modTime int64
	size    int64
	summary model.AiSessionSummary
}

func driverFingerprint(d storedDriver) string {
	return strings.TrimSpace(d.Command) + "\x00" + strings.Join(d.Args, "\x00") + "\x00" + strings.TrimSpace(d.WorkDir)
}

type run struct {
	text               strings.Builder
	thinking           strings.Builder
	toolCalls          []model.AiToolCall
	plan               []model.AiPlanEntry
	blocks             []model.AiTimelineBlock
	lastPermDeniedTool string
	lastPermDeniedKind string
	stopReason         string
	startedAt          time.Time
	sessionID          string
	driverID           string
	view               model.PiRunView
	tracker            *runStatusTracker
	cancel             context.CancelFunc
	done               chan struct{}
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
	modelCache                map[string]cachedModelList
	modelDiskLoaded           bool
	poolMu                    sync.Mutex
	warmSlots                 map[string]*driverWorkerSlot
	probeInflight             map[string]*inflightModelProbe
	reaperStarted             bool
	envCacheMu                sync.Mutex
	envCache                  *model.AgentEnvironmentCheck
	envCacheAt                time.Time
	skillsCacheMu             sync.Mutex
	skillsCache               []model.PiSkillInfo
	skillsCacheAt             time.Time
	sessionsCacheMu           sync.Mutex
	sessionsCache             map[string]cachedSessionFile
	statusCacheMu             sync.Mutex
	statusCacheKey            string
	statusCacheVal            model.PiStatus
	statusCacheAt             time.Time
	runs                      map[string]*run
	history                   []string
	binary                    string
	systemSkillRoots          []skillRoot
}

func New(root context.Context, dir string, b *mcpbridge.Server, emit func(string, any)) *Runtime {
	return &Runtime{
		Config:        NewConfig(dir),
		dir:           dir,
		bridge:        b,
		root:          root,
		emit:          emit,
		modelCache:    map[string]cachedModelList{},
		warmSlots:     map[string]*driverWorkerSlot{},
		probeInflight: map[string]*inflightModelProbe{},
		sessionsCache: map[string]cachedSessionFile{},
		runs:          map[string]*run{},
		binary:        Binary(),
	}
}

func (r *Runtime) Get(id string) (model.PiRunView, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	v, ok := r.runs[id]
	if !ok {
		return model.PiRunView{}, errors.New("unknown agent run")
	}
	out := v.view
	if out.Text == "" && v.text.Len() > 0 {
		out.Text = v.text.String()
	}
	return out, nil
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

func closeOpenThinkingBlockLocked(v *run, now int64) {
	if v == nil || len(v.blocks) == 0 {
		return
	}
	last := &v.blocks[len(v.blocks)-1]
	if last.Type == "thinking" && last.EndedAt == 0 {
		last.EndedAt = now
	}
}

func nextBlockIDLocked(v *run, prefix string) string {
	return fmt.Sprintf("%s-%d", prefix, len(v.blocks)+1)
}

func (r *Runtime) recordRunText(id, delta string) {
	now := time.Now().UnixMilli()
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		closeOpenThinkingBlockLocked(v, now)
		v.text.WriteString(delta)
		if n := len(v.blocks); n > 0 && v.blocks[n-1].Type == "text" {
			v.blocks[n-1].Text += delta
		} else {
			v.blocks = append(v.blocks, model.AiTimelineBlock{
				ID:   nextBlockIDLocked(v, "txt"),
				Type: "text",
				Text: delta,
			})
		}
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunThinking(id, delta string) {
	now := time.Now().UnixMilli()
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		v.thinking.WriteString(delta)
		if n := len(v.blocks); n > 0 && v.blocks[n-1].Type == "thinking" && v.blocks[n-1].EndedAt == 0 {
			v.blocks[n-1].Text += delta
		} else {
			v.blocks = append(v.blocks, model.AiTimelineBlock{
				ID:        nextBlockIDLocked(v, "thk"),
				Type:      "thinking",
				Text:      delta,
				StartedAt: now,
			})
		}
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunToolStart(id, toolCallID, toolName, title, kind, argsJSON string) {
	now := time.Now().UnixMilli()
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		closeOpenThinkingBlockLocked(v, now)
		if toolCallID == "" {
			toolCallID = fmt.Sprintf("%s-%d", toolName, len(v.toolCalls)+1)
		}
		foundIdx := -1
		for i, tc := range v.toolCalls {
			if tc.ID == toolCallID {
				foundIdx = i
				break
			}
		}
		if foundIdx < 0 {
			v.toolCalls = append(v.toolCalls, model.AiToolCall{
				ID:        toolCallID,
				Name:      toolName,
				Title:     title,
				Kind:      kind,
				ArgsJSON:  argsJSON,
				Status:    "running",
				StartedAt: now,
			})
			v.blocks = append(v.blocks, model.AiTimelineBlock{
				ID:         nextBlockIDLocked(v, "tool"),
				Type:       "tool",
				ToolCallID: toolCallID,
				StartedAt:  now,
			})
		} else {
			tc := &v.toolCalls[foundIdx]
			if tc.Name == "" || tc.Name == "tool" {
				if toolName != "" {
					tc.Name = toolName
				}
			}
			if tc.Title == "" && title != "" {
				tc.Title = title
			}
			if tc.Kind == "" && kind != "" {
				tc.Kind = kind
			}
			if argsJSON != "" && argsJSON != "{}" && (tc.ArgsJSON == "" || tc.ArgsJSON == "{}") {
				tc.ArgsJSON = argsJSON
			}
		}
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunToolUpdate(id, toolCallID, toolName, title, kind, argsJSON, resultText, status string) {
	now := time.Now().UnixMilli()
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		closeOpenThinkingBlockLocked(v, now)
		idx := -1
		for i := range v.toolCalls {
			if toolCallID != "" && v.toolCalls[i].ID == toolCallID {
				idx = i
				break
			}
		}
		if idx < 0 && toolCallID != "" {
			name := toolName
			if name == "" {
				name = title
			}
			if name == "" {
				name = "tool"
			}
			v.toolCalls = append(v.toolCalls, model.AiToolCall{
				ID:        toolCallID,
				Name:      name,
				Title:     title,
				Kind:      kind,
				ArgsJSON:  argsJSON,
				Status:    "running",
				StartedAt: now,
			})
			v.blocks = append(v.blocks, model.AiTimelineBlock{
				ID:         nextBlockIDLocked(v, "tool"),
				Type:       "tool",
				ToolCallID: toolCallID,
				StartedAt:  now,
			})
			idx = len(v.toolCalls) - 1
		}
		if idx >= 0 {
			tc := &v.toolCalls[idx]
			if toolName != "" && (tc.Name == "" || tc.Name == "tool") {
				tc.Name = toolName
			}
			if title != "" {
				tc.Title = title
			}
			if kind != "" {
				tc.Kind = kind
			}
			if argsJSON != "" && argsJSON != "{}" {
				tc.ArgsJSON = argsJSON
			}
			if resultText != "" {
				if tc.ResultText == "" || strings.HasPrefix(resultText, tc.ResultText) {
					tc.ResultText = resultText
				} else {
					tc.ResultText = resultText
				}
			}
			if status != "" && tc.Status == "" {
				tc.Status = status
			}
		}
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunToolEnd(id, toolCallID, toolName, title, kind, resultText string, isErr bool) int64 {
	now := time.Now().UnixMilli()
	var durMs int64
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		closeOpenThinkingBlockLocked(v, now)
		status := "done"
		if isErr {
			status = "error"
		}
		idx := -1
		for i := range v.toolCalls {
			if (toolCallID != "" && v.toolCalls[i].ID == toolCallID) ||
				(toolCallID == "" && v.toolCalls[i].Name == toolName && v.toolCalls[i].Status == "running") {
				idx = i
				break
			}
		}
		if idx < 0 && toolCallID != "" {
			name := toolName
			if name == "" {
				name = title
			}
			if name == "" {
				name = "tool"
			}
			v.toolCalls = append(v.toolCalls, model.AiToolCall{
				ID:        toolCallID,
				Name:      name,
				Title:     title,
				Kind:      kind,
				Status:    "running",
				StartedAt: now,
			})
			v.blocks = append(v.blocks, model.AiTimelineBlock{
				ID:         nextBlockIDLocked(v, "tool"),
				Type:       "tool",
				ToolCallID: toolCallID,
				StartedAt:  now,
			})
			idx = len(v.toolCalls) - 1
		}
		if idx >= 0 {
			tc := &v.toolCalls[idx]
			if title != "" {
				tc.Title = title
			}
			if kind != "" {
				tc.Kind = kind
			}
			if resultText != "" {
				tc.ResultText = resultText
			}
			tc.IsError = isErr
			tc.Status = status
			if tc.StartedAt > 0 {
				durMs = max(0, now-tc.StartedAt)
				tc.DurationMs = durMs
			}
		}
	}
	r.mu.Unlock()
	return durMs
}

func (r *Runtime) recordRunPlan(id string, entries []model.AiPlanEntry) {
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		v.plan = slices.Clone(entries)
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunPermissionDenied(id, toolName, kind string) {
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		v.lastPermDeniedTool = strings.TrimSpace(toolName)
		v.lastPermDeniedKind = strings.TrimSpace(kind)
	}
	r.mu.Unlock()
}

func (r *Runtime) recordRunStopReason(id, reason string) {
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		v.stopReason = strings.TrimSpace(reason)
	}
	r.mu.Unlock()
}

func (r *Runtime) snapshotRunOutcome(id string) (textLen, thinkLen, toolCount int, lastToolName, lastToolRes, deniedTool, deniedKind, stopReason string) {
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		textLen = len(strings.TrimSpace(v.text.String()))
		thinkLen = len(strings.TrimSpace(v.thinking.String()))
		toolCount = len(v.toolCalls)
		if toolCount > 0 {
			last := v.toolCalls[toolCount-1]
			lastToolName = last.Name
			lastToolRes = last.ResultText
		}
		deniedTool = v.lastPermDeniedTool
		deniedKind = v.lastPermDeniedKind
		stopReason = v.stopReason
	}
	r.mu.Unlock()
	return
}

func (r *Runtime) finalizeOpenToolCalls(id string, aborted bool, errText string) {
	now := time.Now().UnixMilli()
	var toEmit []model.PiRunEvent
	r.mu.Lock()
	if v := r.runs[id]; v != nil {
		closeOpenThinkingBlockLocked(v, now)
		failed := aborted || errText != ""
		for i := range v.toolCalls {
			tc := &v.toolCalls[i]
			if tc.Status != "running" && tc.Status != "" {
				continue
			}
			if tc.StartedAt > 0 && tc.DurationMs == 0 {
				tc.DurationMs = max(0, now-tc.StartedAt)
			}
			if failed {
				tc.Status = "error"
				tc.IsError = true
				if tc.ResultText == "" {
					if aborted {
						tc.ResultText = "运行已中止"
					} else {
						tc.ResultText = errText
					}
				}
			} else {
				tc.Status = "done"
			}
			toEmit = append(toEmit, model.PiRunEvent{
				RunID:      id,
				Type:       "tool_call_end",
				ToolCallID: tc.ID,
				ToolName:   tc.Name,
				Title:      tc.Title,
				Kind:       tc.Kind,
				ResultText: tc.ResultText,
				IsError:    tc.IsError,
				DurationMs: tc.DurationMs,
			})
		}
	}
	r.mu.Unlock()
	for _, ev := range toEmit {
		r.emit("pi:event", ev)
	}
}

func isBlockedInheritedEnvKey(upperKey string) bool {
	if upperKey == "" {
		return true
	}
	if strings.HasPrefix(upperKey, "ARCSSH_") ||
		strings.HasPrefix(upperKey, "T3_") ||
		strings.HasPrefix(upperKey, "T3CODE_") {
		return true
	}
	switch upperKey {
	case "NODE_OPTIONS",
		"ELECTRON_RUN_AS_NODE",
		"LD_PRELOAD",
		"DYLD_INSERT_LIBRARIES",
		"DYLD_LIBRARY_PATH",
		"ANTIGRAVITY_AGENT",
		"ANTIGRAVITY_AGENTAPI_EXE",
		"ANTIGRAVITY_CONVERSATION_ID",
		"ANTIGRAVITY_ROOT_CONVERSATION_ID",
		"ANTIGRAVITY_TRAJECTORY_ID",
		"ANTIGRAVITY_CSRF_TOKEN",
		"ANTIGRAVITY_LS_ADDRESS",
		"ANTIGRAVITY_LS_VERSION",
		"ANTIGRAVITY_SOURCE_METADATA",
		"AGY_ACP_FORCE_FILE_STORAGE":
		return true
	}
	return false
}

func inheritSafeBaseEnv(userEnv map[string]string) map[string]string {
	env := map[string]string{}
	seenUpper := map[string]string{}

	for _, entry := range os.Environ() {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		upper := strings.ToUpper(strings.TrimSpace(k))
		if isBlockedInheritedEnvKey(upper) {
			continue
		}
		outKey := k
		if upper == "PATH" {
			outKey = "PATH"
		}
		if prevKey, exists := seenUpper[upper]; exists && prevKey != outKey {
			delete(env, prevKey)
		}
		seenUpper[upper] = outKey
		env[outKey] = v
	}

	for k, v := range userEnv {
		upper := strings.ToUpper(strings.TrimSpace(k))
		if upper == "" {
			continue
		}
		if prevKey, exists := seenUpper[upper]; exists && prevKey != k {
			delete(env, prevKey)
		}
		seenUpper[upper] = k
		env[k] = v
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

// DetectEnvironment checks Node/npm/pnpm/brew/winget and scans installed ACP CLI agents (cached for 60s).
func (r *Runtime) DetectEnvironment() model.AgentEnvironmentCheck {
	r.envCacheMu.Lock()
	if r.envCache != nil && time.Since(r.envCacheAt) < 60*time.Second {
		cp := *r.envCache
		cp.DetectedTools = slices.Clone(r.envCache.DetectedTools)
		r.envCacheMu.Unlock()
		return cp
	}
	r.envCacheMu.Unlock()
	return r.DetectEnvironmentFresh()
}

// DetectEnvironmentFresh bypasses the 60s cache and runs a live scan of installed ACP CLIs.
func (r *Runtime) DetectEnvironmentFresh() model.AgentEnvironmentCheck {
	res := DetectEnvironment("")
	r.envCacheMu.Lock()
	cp := res
	cp.DetectedTools = slices.Clone(res.DetectedTools)
	r.envCache = &cp
	r.envCacheAt = time.Now()
	r.envCacheMu.Unlock()
	return res
}

// AutoDetectAndSyncDrivers scans local CLIs and automatically creates/repairs ACP driver entries.
func (r *Runtime) AutoDetectAndSyncDrivers() (model.AutoDetectDriversResult, error) {
	env := r.DetectEnvironmentFresh()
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
	cacheKey := driver.ID + "\x00" + strings.TrimSpace(driver.Command)
	r.statusCacheMu.Lock()
	if r.statusCacheKey == cacheKey && time.Since(r.statusCacheAt) < 15*time.Second {
		cached := r.statusCacheVal
		r.statusCacheMu.Unlock()
		return cached
	}
	r.statusCacheMu.Unlock()

	exe, rErr := ResolveExecutable(driver.Command)
	var out model.PiStatus
	if rErr != nil {
		out = model.PiStatus{Source: "missing", Error: rErr.Error()}
	} else {
		out = model.PiStatus{
			Available:    true,
			Source:       "path",
			ResolvedPath: exe,
		}
	}
	r.statusCacheMu.Lock()
	r.statusCacheKey = cacheKey
	r.statusCacheVal = out
	r.statusCacheAt = time.Now()
	r.statusCacheMu.Unlock()
	return out
}

func (r *Runtime) invalidateDriverStatusCache() {
	r.statusCacheMu.Lock()
	r.statusCacheKey = ""
	r.statusCacheAt = time.Time{}
	r.statusCacheMu.Unlock()
}

func (r *Runtime) Start(req model.PiRunRequest, hosts []model.HostSummary) (string, error) {
	if strings.TrimSpace(req.Prompt) == "" {
		return "", errors.New("prompt required")
	}
	type target struct{ ID, Name string }
	ids := make([]string, 0, len(req.HostIDs))
	targets := make([]target, 0, len(req.HostIDs))
	seenIDs := make(map[string]bool, len(req.HostIDs))
	for _, rawID := range req.HostIDs {
		id := strings.TrimSpace(rawID)
		if id == "" || seenIDs[id] {
			continue
		}
		i := slices.IndexFunc(hosts, func(h model.HostSummary) bool { return h.ID == id })
		if i < 0 {
			return "", fmt.Errorf("unknown host %q", id)
		}
		seenIDs[id] = true
		ids = append(ids, id)
		targets = append(targets, target{id, hosts[i].Name})
	}
	activeHostInScope := ""
	if req.ActiveHostID != "" && seenIDs[req.ActiveHostID] {
		activeHostInScope = req.ActiveHostID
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

	sessionRec, priorMessages, err := r.ensureAndRecordUserTurn(req.SessionID, strings.TrimSpace(req.Prompt), activeHostInScope, driver.ID)
	if err != nil {
		return "", err
	}

	id := uuid.NewString()
	ctx, cancel := context.WithCancel(r.root)
	tracker := newRunStatusTracker(id, sessionRec.ID, r.longWaitDuration(), r.emit)
	now := time.Now()
	v := &run{
		startedAt: now,
		sessionID: sessionRec.ID,
		driverID:  driver.ID,
		view:      model.PiRunView{RunID: id, Status: "running", StartedAt: now.UnixMilli()},
		tracker:   tracker,
		cancel:    cancel,
		done:      make(chan struct{}),
	}
	r.mu.Lock()
	if ctx.Err() != nil {
		r.mu.Unlock()
		cancel()
		return "", ctx.Err()
	}
	r.runs[id] = v
	r.mu.Unlock()
	tracker.start()

	go func() {
		defer close(v.done)
		scope, _ := json.Marshal(targets)
		skillPaths, spErr := r.EnabledSkillPaths()
		if spErr != nil {
			skillPaths = nil
		}
		resolvedLocale := resolvePromptLocale(req.Locale, req.Prompt)
		fullPrompt := buildRunPrompt(req, string(scope), len(targets), activeHostInScope, skillPaths, priorMessages)
		contPrompt := buildContinuationPrompt(req, string(scope), len(targets), activeHostInScope)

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

		extSessionID, runErr := r.runACPSession(
			ctx,
			driver,
			env,
			ids,
			sessionRec.ID,
			len(priorMessages),
			modelName,
			thinking,
			fullPrompt,
			contPrompt,
			id,
			cfg.AllowWrites,
			resolvedLocale,
		)

		aborted := ctx.Err() != nil || errors.Is(runErr, context.Canceled)
		errMsg := ""
		if !aborted && runErr != nil {
			errMsg = runErr.Error()
		}
		r.finalizeOpenToolCalls(id, aborted, errMsg)

		// 当底层代理未输出任何正文就结束时，按实际中止原因补全可读说明，避免静默标成绿色已完成。
		if !aborted && errMsg == "" {
			textLen, thinkLen, toolCount, lastToolName, lastToolRes, deniedTool, deniedKind, stopReason := r.snapshotRunOutcome(id)
			if textLen == 0 {
				isZh := resolvedLocale == "zh-CN"
				lastNorm, _ := normalizeArcSSHToolName(lastToolName)
				userSkippedAsk := lastNorm == "arcssh_ask_user" && strings.Contains(strings.ToLower(lastToolRes), "cancelled")
				var fallbackText string
				switch {
				case userSkippedAsk:
					if isZh {
						fallbackText = "你已跳过本次交互确认，如需继续请直接告诉我下一步指令。"
					} else {
						fallbackText = "You skipped the interactive confirmation. Let me know how you'd like to proceed."
					}
				case deniedKind == "timeout":
					toolLabel := deniedTool
					if toolLabel == "" {
						toolLabel = "外部工具"
						if !isZh {
							toolLabel = "external tool"
						}
					}
					if isZh {
						fallbackText = fmt.Sprintf("外部工具「%s」审批超时，底层 AI 代理提前中止了本轮回复。已获取的排查结果仍在当前对话上下文中，可直接回复「继续」让我直接汇总结论。", toolLabel)
						errMsg = fmt.Sprintf("外部工具「%s」审批超时导致提前中止", toolLabel)
					} else {
						fallbackText = fmt.Sprintf("Approval for external tool \"%s\" timed out, so the agent stopped before producing a reply. Previous findings remain in context—send \"continue\" to summarize them.", toolLabel)
						errMsg = fmt.Sprintf("Approval timed out for external tool \"%s\"", toolLabel)
					}
				case deniedKind == "denied":
					toolLabel := deniedTool
					if toolLabel == "" {
						toolLabel = "外部工具"
						if !isZh {
							toolLabel = "external tool"
						}
					}
					if isZh {
						fallbackText = fmt.Sprintf("外部工具「%s」未被批准，底层 AI 代理提前中止了本轮回复。可直接回复「继续」，让我跳过该工具并基于已有结果输出结论。", toolLabel)
					} else {
						fallbackText = fmt.Sprintf("External tool \"%s\" was not approved, so the agent stopped before producing a reply. Send \"continue\" to skip it and summarize existing findings.", toolLabel)
					}
				case (stopReason != "" && !strings.EqualFold(stopReason, "end_turn")) || toolCount > 0 || thinkLen > 0:
					if isZh {
						if stopReason != "" {
							fallbackText = fmt.Sprintf("底层 AI 代理在未输出最终正文的情况下提前结束了本轮（结束原因：%s）。可直接回复「继续」让我接着汇总结论。", stopReason)
						} else {
							fallbackText = "底层 AI 代理在执行排查步骤后未输出最终正文就提前结束了本轮。可直接回复「继续」让我接着汇总结论。"
						}
					} else {
						if stopReason != "" {
							fallbackText = fmt.Sprintf("The underlying AI agent ended this turn without a final reply (stopReason: %s). Send \"continue\" to resume summarizing.", stopReason)
						} else {
							fallbackText = "The underlying AI agent ended this turn without producing a final reply. Send \"continue\" to resume summarizing."
						}
					}
				}
				if fallbackText != "" {
					r.recordRunText(id, fallbackText)
					r.emit("pi:event", model.PiRunEvent{RunID: id, Type: "text_delta", Text: fallbackText})
				}
			}
		}

		inTok, outTok, snapUsage, usageIncomplete := tracker.snapshotUsage()
		var totTok, cacheReadTok, cacheWriteTok, thoughtTok, ctxUsed, ctxSize, stepCnt int
		var firstTokMs int64
		if snapUsage != nil {
			totTok = snapUsage.TotalTokens
			cacheReadTok = snapUsage.CacheReadTokens
			cacheWriteTok = snapUsage.CacheWriteTokens
			thoughtTok = snapUsage.ThoughtTokens
			ctxUsed = snapUsage.ContextUsed
			ctxSize = snapUsage.ContextSize
			firstTokMs = snapUsage.FirstTokenMs
			stepCnt = snapUsage.StepCount
		}

		r.mu.Lock()
		status := "completed"
		if aborted {
			status = "aborted"
		} else if errMsg != "" {
			status = "error"
			v.view.Error = errMsg
		}
		v.view.Status = status
		v.view.Text = v.text.String()
		v.view.EndedAt = time.Now().UnixMilli()
		msgErr := v.view.Error
		elapsedMs := time.Since(v.startedAt).Milliseconds()
		assistantMsg := model.AiMessage{
			ID:               "a_" + id[:12],
			Role:             "assistant",
			Content:          v.text.String(),
			Thinking:         v.thinking.String(),
			CreatedAt:        v.view.EndedAt,
			ToolCalls:        slices.Clone(v.toolCalls),
			Plan:             slices.Clone(v.plan),
			Blocks:           slices.Clone(v.blocks),
			ElapsedMs:        elapsedMs,
			InputTokens:      inTok,
			OutputTokens:     outTok,
			TotalTokens:      totTok,
			CacheReadTokens:  cacheReadTok,
			CacheWriteTokens: cacheWriteTok,
			ThoughtTokens:    thoughtTok,
			ContextUsed:      ctxUsed,
			ContextSize:      ctxSize,
			FirstTokenMs:     firstTokMs,
			StepCount:        stepCnt,
			UsageIncomplete:  usageIncomplete,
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

		if assistantMsg.Content != "" || assistantMsg.Thinking != "" || len(assistantMsg.ToolCalls) > 0 || len(assistantMsg.Plan) > 0 {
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
		kind := "agent_end"
		if status == "error" {
			kind = "error"
		}
		r.emit("pi:event", model.PiRunEvent{
			RunID:            id,
			Type:             kind,
			Error:            msgErr,
			IsError:          status == "error",
			InputTokens:      inTok,
			OutputTokens:     outTok,
			TotalTokens:      totTok,
			CacheReadTokens:  cacheReadTok,
			CacheWriteTokens: cacheWriteTok,
			ThoughtTokens:    thoughtTok,
			ContextUsed:      ctxUsed,
			ContextSize:      ctxSize,
			FirstTokenMs:     firstTokMs,
			StepCount:        stepCnt,
			UsageIncomplete:  usageIncomplete,
		})
		tracker.finish(finalStatus, msgErr)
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
	r.closeAllWarmWorkers()
}

func (r *Runtime) Models(ctx context.Context) ([]model.PiModelInfo, error) {
	res, err := r.ListDriverModels(ctx, "", false)
	if err != nil {
		return nil, err
	}
	return res.Models, nil
}

func resolvePromptLocale(locale, prompt string) string {
	norm := strings.ToLower(strings.TrimSpace(locale))
	if strings.HasPrefix(norm, "zh") {
		return "zh-CN"
	}
	if strings.HasPrefix(norm, "en") {
		return "en"
	}
	for _, r := range prompt {
		if unicode.Is(unicode.Han, r) {
			return "zh-CN"
		}
	}
	return "en"
}

func buildWorkspaceLocaleRule(locale string) string {
	if resolvePromptLocale(locale, "") == "zh-CN" {
		return `# 语言铁律（最高优先级）

当前应用界面语言为简体中文，必须无条件遵守以下约定：

1. 内部思考与思考摘要全程纯简体中文：每一轮思考（特别是刚读完英文工具输出、英文日志、配置文件或参数结构后的每一轮新思考）必须在思考最开头先用纯中文建立隔离（例如先默念“已读完工具结果，以下全程用纯简体中文思考：”），再展开分析；整段内部思考正文严禁出现任何英文字母、英文缩写或英文单词。遇到英文工具名、字段名、路径或报错信息时，一律先意译为中文代称再思考（例如说成“交互提问工具”“主机清单”“命令输出”），防止思考摘要器检测到英文词后把整段思考改写成英文。
2. 正式回复与交互提问全部使用简体中文：最终回复、步骤说明，以及向用户发起的交互式提问（标题、题干、所有选项名称与补充描述）必须全部使用自然简洁的简体中文；仅在正式回复中引用终端命令、文件路径、日志原文或代码符号时保留原样。
3. 向用户提问优先走桌面交互卡片：每当需要向用户提出选择题、确认目标范围或做互动问答时，只要当前会话已挂载桌面交互提问工具，就一律调用该工具弹出可视化问答卡片，严禁改用代理内置的无界面提问工具，也严禁用纯文本手打编号选项列表替代弹窗；若当前会话确未挂载该工具，则不要反复纠结，直接简要说明并以简洁中文文本回复用户。
`
	}
	return `# Language Rule (Highest Priority)

The current application UI locale is English. You MUST follow these rules unconditionally:

1. Internal reasoning and thinking summaries strictly in English: Every thinking turn—including immediately after reading Chinese or non-English tool outputs, host names, or user messages—must be written strictly in clear, natural English.
2. Replies and interactive questions strictly in English: Final replies, status summaries, and every title, question, option label, and description in interactive user questions must be written strictly in clear, natural English (preserve quoted commands, file paths, raw logs, and identifiers verbatim only when quoting them).
3. Interactive user questions MUST use the ArcSSH UI tool when mounted: Whenever asking the user choices, confirmations, or multi-question prompts, always call the mounted arcssh_ask_user tool instead of built-in ask_question or plain-text numbered lists; only if arcssh_ask_user is absent from the active tool registry, do not stall—briefly note it and reply concisely in text.
`
}

func buildRunPrompt(
	req model.PiRunRequest,
	scopeJSON string,
	targetCount int,
	activeHostInScope string,
	skillPaths []string,
	priorMessages []model.AiMessage,
) string {
	isZh := resolvePromptLocale(req.Locale, req.Prompt) == "zh-CN"
	var b strings.Builder
	if isZh {
		b.WriteString("【最高优先级语言铁律】当前应用界面语言为简体中文。每一轮内部思考与思考摘要（特别是刚读完英文工具输出或英文配置后的新一轮思考）开头先用纯中文展开，整段内部思考正文严禁出现任何英文字母或英文单词，遇到英文工具名与字段名一律先转为中文意译再分析，避免思考摘要变成英文；最终回复、步骤说明以及向用户发起交互提问的标题、题干、选项与描述也必须全部使用简体中文（仅正式回复里的命令、路径、日志原文与代码符号保留原样）。凡是需要向用户提问、确认偏好或给出选项（无论排障还是日常互动问答），只要已挂载 arcssh_ask_user 就必须调用它弹出桌面问答卡片，严禁调用内置 ask_question 或手写 [1][2] 文本选项；若极端情况下未挂载该工具则不要卡顿纠结，直接简洁文字回复。\n")
		b.WriteString("远程操作仅允许使用已注册的 arcssh_* 工具（只读查询默认免审批直接执行；写入操作或外部工具会自动向用户发起确认审批，若操作被拒绝或需二次确认，应调用 arcssh_ask_user 向用户说明并确认下一步，避免直接中止）。arcssh_exec_readonly 支持安全只读过滤管道（如 | grep、| awk、| head、| tail、| sort、| uniq、| wc），请优先在远端筛选并控制输出体积；严禁为分析远程命令输出而调用本机 run_command / PowerShell / bash。")
		if targetCount == 0 {
			b.WriteString("当前对话未关联任何远程主机，禁止扫描已保存主机；如需明确目标主机或排查范围，请直接调用 arcssh_ask_user 向用户提问确认，或引导用户在「上下文主机」栏勾选目标主机。")
		} else {
			b.WriteString("当前已授权主机范围（编号与名称）：")
			b.WriteString(scopeJSON)
			if activeHostInScope != "" {
				b.WriteString("；当前激活主机：")
				b.WriteString(activeHostInScope)
			}
			b.WriteString("。当目标主机、排查范围或执行方案存在歧义（尤其是关联多台主机时），必须先调用 arcssh_ask_user 发起结构化提问确认，禁止盲目对全部主机执行命令。")
		}
		if req.ContextSummary != "" {
			b.WriteString("\n附加上下文：")
			b.WriteString(req.ContextSummary)
		}
		if len(skillPaths) > 0 {
			b.WriteString("\n已启用技能文件：")
			b.WriteString(strings.Join(skillPaths, "、"))
		}
		if len(priorMessages) > 0 {
			if historyText := buildPriorConversationContextLocalized(priorMessages, true); historyText != "" {
				b.WriteString("\n\n本会话历史对话：\n")
				b.WriteString(historyText)
			}
		}
		b.WriteString("\n\n当前用户请求：")
		b.WriteString(req.Prompt)
		return b.String()
	}

	b.WriteString("[Strict Language Requirement] The current application UI locale is English. You MUST write ALL internal reasoning/thinking summaries (including thoughts immediately after reading non-English tool outputs or logs), your final reply, and every title, question, option label, and description passed to arcssh_ask_user strictly in clear, natural English (preserve raw commands, paths, log excerpts, and identifiers verbatim only when quoting them). Whenever you need to ask the user questions or present choices (diagnostic or conversational), always call the arcssh MCP tool arcssh_ask_user when available instead of built-in ask_question or plain-text numbered choices; only if arcssh_ask_user is missing, reply concisely without stalling.\n")
	b.WriteString("Use only registered arcssh_* tools for remote SSH/SFTP operations (read-only queries execute directly without approval; write operations or external tools automatically prompt the user for approval—if denied or needing re-confirmation, call arcssh_ask_user to explain and confirm next steps rather than halting abruptly). arcssh_exec_readonly supports safe read-only filter pipes (e.g. | grep, | awk, | head, | tail, | sort, | uniq, | wc); filter output on the remote host first, and do NOT invoke local run_command / PowerShell / bash to parse remote output. ")
	if targetCount == 0 {
		b.WriteString("No SSH host is currently attached to this conversation. Do NOT scan saved hosts; if a target host or clarification is needed, call arcssh_ask_user to ask the user or guide them to select hosts in Context Hosts.")
	} else {
		b.WriteString("Authorized hosts (id/name): ")
		b.WriteString(scopeJSON)
		if activeHostInScope != "" {
			b.WriteString("; active host: ")
			b.WriteString(activeHostInScope)
		}
		b.WriteString(". When target host, diagnostic scope, or action choice is ambiguous—especially with multiple attached hosts—call arcssh_ask_user to ask the user structured questions instead of blindly running commands across all hosts.")
	}
	if req.ContextSummary != "" {
		b.WriteString("\nContext: ")
		b.WriteString(req.ContextSummary)
	}
	if len(skillPaths) > 0 {
		b.WriteString("\nEnabled ArcSSH skill files: ")
		b.WriteString(strings.Join(skillPaths, ", "))
	}
	if len(priorMessages) > 0 {
		if historyText := buildPriorConversationContextLocalized(priorMessages, false); historyText != "" {
			b.WriteString("\n\nPrevious conversation in this session:\n")
			b.WriteString(historyText)
		}
	}
	b.WriteString("\n\nCurrent Request: ")
	b.WriteString(req.Prompt)
	return b.String()
}

// buildContinuationPrompt constructs a compact turn prompt when reusing an active native ACP
// session so we preserve server-side prompt cache and skip re-sending historical transcripts,
// while still enforcing the current locale rule and exact host authorization scope.
func buildContinuationPrompt(
	req model.PiRunRequest,
	scopeJSON string,
	targetCount int,
	activeHostInScope string,
) string {
	isZh := resolvePromptLocale(req.Locale, req.Prompt) == "zh-CN"
	var b strings.Builder
	if isZh {
		b.WriteString("【本轮语言与主机范围提醒】继续严格遵守纯简体中文内部思考/摘要与回复铁律；凡向用户提问或给选项一律调用 arcssh_ask_user（严禁调用内置 ask_question）；只读查询免审直通（arcssh_exec_readonly 支持安全只读管道筛选，请勿调用本机 run_command/PowerShell 解析远程输出），写入或外部工具会自动弹出审批，若被拒绝请用 arcssh_ask_user 向用户确认下一步。")
		if targetCount == 0 {
			b.WriteString("本轮未关联任何远程主机，禁止扫描已保存主机，需要目标主机请用 arcssh_ask_user 提问。")
		} else {
			b.WriteString("本轮最新已授权主机范围：")
			b.WriteString(scopeJSON)
			if activeHostInScope != "" {
				b.WriteString("；当前激活主机：")
				b.WriteString(activeHostInScope)
			}
			b.WriteString("。")
		}
		if req.ContextSummary != "" {
			b.WriteString("\n附加上下文：")
			b.WriteString(req.ContextSummary)
		}
		b.WriteString("\n\n当前用户请求：")
		b.WriteString(req.Prompt)
		return b.String()
	}

	b.WriteString("[Turn Scope & Locale Reminder] Continue following the strict English thinking and reply rule; always use arcssh_ask_user (never built-in ask_question) to ask the user questions. Read-only queries run without approval (arcssh_exec_readonly supports safe read-only filter pipes; do not call local run_command/PowerShell to parse remote output); writes and external tools prompt the user for approval—if denied, call arcssh_ask_user to confirm next steps. ")
	if targetCount == 0 {
		b.WriteString("No SSH host is attached for this turn; do not scan saved hosts and call arcssh_ask_user if a host is needed.")
	} else {
		b.WriteString("Current authorized hosts: ")
		b.WriteString(scopeJSON)
		if activeHostInScope != "" {
			b.WriteString("; active host: ")
			b.WriteString(activeHostInScope)
		}
		b.WriteString(".")
	}
	if req.ContextSummary != "" {
		b.WriteString("\nContext: ")
		b.WriteString(req.ContextSummary)
	}
	b.WriteString("\n\nCurrent Request: ")
	b.WriteString(req.Prompt)
	return b.String()
}
