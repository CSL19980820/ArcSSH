package piagent

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"
)

const (
	// EventTopicRunStatus emits fine-grained AiRunStatusEvent updates for UI status badges.
	EventTopicRunStatus = "pi:status"

	DefaultLongWaitThreshold = 15 * time.Second

	RunStatusWaitingModel  = "waiting_model"
	RunStatusWaitingLong   = "waiting_long"
	RunStatusAnalyzing     = "analyzing"
	RunStatusAnswering     = "answering"
	RunStatusUsingTool     = "using_tool"
	RunStatusNeedsApproval = "needs_approval"
	RunStatusStopping      = "stopping"
	RunStatusCompleted     = "completed"
	RunStatusStopped       = "stopped"
	RunStatusFailed        = "failed"
)

// ExternalPermissionRequest describes an ACP reverse permission check for a tool call.
type ExternalPermissionRequest struct {
	RunID      string
	SessionID  string
	ToolCallID string
	ToolName   string
	Kind       string
	RawInput   json.RawMessage
}

// ExternalPermissionHandler explicitly decides whether a non-arcssh_* external ACP tool
// call may proceed. When nil, non-arcssh_* tool requests are always denied (fail-closed).
type ExternalPermissionHandler func(ctx context.Context, req ExternalPermissionRequest) (allow bool, err error)

type runStatusTracker struct {
	mu                sync.Mutex
	runID             string
	sessionID         string
	startedAt         time.Time
	longWaitThreshold time.Duration
	emit              func(string, any)

	status          string
	toolName        string
	finished        bool
	stopping        bool
	waitingActive   bool
	waitingLongSent bool
	usage           *model.AiRunUsage
	usageIncomplete bool

	resetCh chan struct{}
	stopCh  chan struct{}
	doneCh  chan struct{}
}

func newRunStatusTracker(runID, sessionID string, longWait time.Duration, emit func(string, any)) *runStatusTracker {
	if longWait <= 0 {
		longWait = DefaultLongWaitThreshold
	}
	return &runStatusTracker{
		runID:             runID,
		sessionID:         sessionID,
		startedAt:         time.Now(),
		longWaitThreshold: longWait,
		emit:              emit,
		usageIncomplete:   true,
		resetCh:           make(chan struct{}, 1),
		stopCh:            make(chan struct{}),
		doneCh:            make(chan struct{}),
	}
}

func (t *runStatusTracker) start() {
	if t == nil {
		return
	}
	t.mu.Lock()
	if t.finished {
		t.mu.Unlock()
		return
	}
	t.waitingActive = true
	t.waitingLongSent = false
	ev := t.buildEventLocked(RunStatusWaitingModel, "", "", "")
	t.status = RunStatusWaitingModel
	t.mu.Unlock()

	t.emitEvent(ev)
	go t.watchLongWait()
}

func (t *runStatusTracker) watchLongWait() {
	defer close(t.doneCh)
	timer := time.NewTimer(t.longWaitThreshold)
	defer timer.Stop()

	for {
		select {
		case <-t.stopCh:
			return
		case <-t.resetCh:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(t.longWaitThreshold)
		case <-timer.C:
			t.mu.Lock()
			if t.finished || t.stopping || !t.waitingActive || t.waitingLongSent {
				t.mu.Unlock()
				continue
			}
			t.waitingLongSent = true
			t.status = RunStatusWaitingLong
			ev := t.buildEventLocked(RunStatusWaitingLong, "模型响应耗时较长，仍在等待首包返回", "", "")
			t.mu.Unlock()
			t.emitEvent(ev)
		}
	}
}

func (t *runStatusTracker) triggerTimerReset() {
	select {
	case t.resetCh <- struct{}{}:
	default:
	}
}

func (t *runStatusTracker) emitEvent(ev model.AiRunStatusEvent) {
	if t.emit != nil {
		t.emit(EventTopicRunStatus, ev)
	}
}

func (t *runStatusTracker) buildEventLocked(status, detail, toolName, errText string) model.AiRunStatusEvent {
	var usageCopy *model.AiRunUsage
	if t.usage != nil {
		u := *t.usage
		usageCopy = &u
	}
	return model.AiRunStatusEvent{
		RunID:           t.runID,
		SessionID:       t.sessionID,
		Status:          status,
		Detail:          detail,
		ToolName:        toolName,
		ElapsedMs:       time.Since(t.startedAt).Milliseconds(),
		Usage:           usageCopy,
		UsageIncomplete: t.usageIncomplete,
		Error:           errText,
		UpdatedAt:       time.Now().UnixMilli(),
	}
}

func (t *runStatusTracker) transition(status, detail, toolName string, waitActive bool) {
	if t == nil {
		return
	}
	t.mu.Lock()
	if t.finished || (t.stopping && status != RunStatusStopping) {
		t.mu.Unlock()
		return
	}
	if t.status == status && t.toolName == toolName {
		t.waitingActive = waitActive
		t.mu.Unlock()
		return
	}
	t.status = status
	t.toolName = toolName
	t.waitingActive = waitActive
	if waitActive {
		t.waitingLongSent = false
	}
	ev := t.buildEventLocked(status, detail, toolName, "")
	t.mu.Unlock()

	if waitActive {
		t.triggerTimerReset()
	}
	t.emitEvent(ev)
}

func (t *runStatusTracker) onThinking() {
	t.transition(RunStatusAnalyzing, "", "", false)
}

func (t *runStatusTracker) onText() {
	t.transition(RunStatusAnswering, "", "", false)
}

func (t *runStatusTracker) onToolStart(toolName string) {
	t.transition(RunStatusUsingTool, "", toolName, false)
}

func (t *runStatusTracker) onToolEnd() {
	t.transition(RunStatusWaitingModel, "", "", true)
}

func (t *runStatusTracker) onNeedsApproval(toolName, detail string) {
	t.transition(RunStatusNeedsApproval, detail, toolName, false)
}

func (t *runStatusTracker) onApprovalSettled(allowed bool, toolName string) {
	if allowed {
		t.transition(RunStatusUsingTool, "", toolName, false)
		return
	}
	t.transition(RunStatusWaitingModel, "", "", true)
}

func (t *runStatusTracker) onStopping() {
	if t == nil {
		return
	}
	t.mu.Lock()
	if t.finished || t.stopping {
		t.mu.Unlock()
		return
	}
	t.stopping = true
	t.waitingActive = false
	t.status = RunStatusStopping
	ev := t.buildEventLocked(RunStatusStopping, "", "", "")
	t.mu.Unlock()
	t.emitEvent(ev)
}

func (t *runStatusTracker) recordUsage(u *model.AiRunUsage, incomplete bool) {
	if t == nil || u == nil {
		return
	}
	t.mu.Lock()
	if t.usage == nil {
		cp := *u
		t.usage = &cp
	} else {
		// Update with highest/latest reported cumulative protocol counters.
		if u.InputTokens > t.usage.InputTokens {
			t.usage.InputTokens = u.InputTokens
		}
		if u.OutputTokens > t.usage.OutputTokens {
			t.usage.OutputTokens = u.OutputTokens
		}
		if u.TotalTokens > t.usage.TotalTokens {
			t.usage.TotalTokens = u.TotalTokens
		}
		if u.CacheReadTokens > t.usage.CacheReadTokens {
			t.usage.CacheReadTokens = u.CacheReadTokens
		}
		if u.CacheWriteTokens > t.usage.CacheWriteTokens {
			t.usage.CacheWriteTokens = u.CacheWriteTokens
		}
	}
	if t.usage.TotalTokens == 0 && (t.usage.InputTokens > 0 || t.usage.OutputTokens > 0) && !incomplete {
		t.usage.TotalTokens = t.usage.InputTokens + t.usage.OutputTokens
	}
	t.usageIncomplete = incomplete
	t.mu.Unlock()
}

func (t *runStatusTracker) snapshotUsage() (input, output int, usage *model.AiRunUsage, incomplete bool) {
	if t == nil {
		return 0, 0, nil, true
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.usage != nil {
		cp := *t.usage
		return cp.InputTokens, cp.OutputTokens, &cp, t.usageIncomplete
	}
	return 0, 0, nil, t.usageIncomplete
}

func (t *runStatusTracker) finish(finalStatus, errText string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	if t.finished {
		t.mu.Unlock()
		return
	}
	t.finished = true
	t.waitingActive = false
	t.status = finalStatus
	ev := t.buildEventLocked(finalStatus, "", "", errText)
	close(t.stopCh)
	t.mu.Unlock()

	<-t.doneCh
	t.emitEvent(ev)
}

type acpRawUsage struct {
	InputTokens            *int `json:"inputTokens"`
	InputTokensSnake       *int `json:"input_tokens"`
	PromptTokens           *int `json:"promptTokens"`
	PromptTokensSnake      *int `json:"prompt_tokens"`
	OutputTokens           *int `json:"outputTokens"`
	OutputTokensSnake      *int `json:"output_tokens"`
	CompletionTokens       *int `json:"completionTokens"`
	CompletionTokensSnake  *int `json:"completion_tokens"`
	TotalTokens            *int `json:"totalTokens"`
	TotalTokensSnake       *int `json:"total_tokens"`
	CacheReadTokens        *int `json:"cacheReadTokens"`
	CacheReadTokensSnake   *int `json:"cache_read_tokens"`
	CacheReadInputTokens   *int `json:"cache_read_input_tokens"`
	CachedInputTokens      *int `json:"cachedInputTokens"`
	CachedInputTokensSnake *int `json:"cached_input_tokens"`
	CacheWriteTokens       *int `json:"cacheWriteTokens"`
	CacheWriteTokensSnake  *int `json:"cache_write_tokens"`
	CacheCreateInputTokens *int `json:"cache_creation_input_tokens"`
}

func firstNonNilNonNeg(ptrs ...*int) (int, bool) {
	for _, p := range ptrs {
		if p != nil && *p >= 0 {
			return *p, true
		}
	}
	return 0, false
}

func parseUsageNode(raw json.RawMessage) (*model.AiRunUsage, bool) {
	if len(raw) == 0 || strings.TrimSpace(string(raw)) == "null" {
		return nil, true
	}
	var u acpRawUsage
	if json.Unmarshal(raw, &u) != nil {
		return nil, true
	}
	inVal, hasIn := firstNonNilNonNeg(u.InputTokens, u.InputTokensSnake, u.PromptTokens, u.PromptTokensSnake)
	outVal, hasOut := firstNonNilNonNeg(u.OutputTokens, u.OutputTokensSnake, u.CompletionTokens, u.CompletionTokensSnake)
	totVal, hasTot := firstNonNilNonNeg(u.TotalTokens, u.TotalTokensSnake)
	crVal, hasCR := firstNonNilNonNeg(u.CacheReadTokens, u.CacheReadTokensSnake, u.CacheReadInputTokens, u.CachedInputTokens, u.CachedInputTokensSnake)
	cwVal, hasCW := firstNonNilNonNeg(u.CacheWriteTokens, u.CacheWriteTokensSnake, u.CacheCreateInputTokens)

	if !hasIn && !hasOut && !hasTot && !hasCR && !hasCW {
		return nil, true
	}
	res := &model.AiRunUsage{
		InputTokens:      inVal,
		OutputTokens:     outVal,
		TotalTokens:      totVal,
		CacheReadTokens:  crVal,
		CacheWriteTokens: cwVal,
	}
	incomplete := !hasIn || !hasOut
	if res.TotalTokens == 0 && hasIn && hasOut {
		res.TotalTokens = res.InputTokens + res.OutputTokens
	}
	return res, incomplete
}

// extractACPUsage extracts protocol-reported token usage from ACP result or update payloads
// without ever estimating or fabricating counts from text lengths.
func extractACPUsage(raw json.RawMessage) (*model.AiRunUsage, bool) {
	if len(raw) == 0 {
		return nil, true
	}
	var container struct {
		Usage      json.RawMessage `json:"usage"`
		TokenUsage json.RawMessage `json:"tokenUsage"`
		TokenSnake json.RawMessage `json:"token_usage"`
		Stats      json.RawMessage `json:"stats"`
		Metrics    json.RawMessage `json:"metrics"`
		Update     json.RawMessage `json:"update"`
		Metadata   json.RawMessage `json:"metadata"`
		Meta       json.RawMessage `json:"meta"`
	}
	if json.Unmarshal(raw, &container) == nil {
		for _, candidate := range []json.RawMessage{
			container.Usage,
			container.TokenUsage,
			container.TokenSnake,
			container.Stats,
			container.Metrics,
		} {
			if parsed, incomplete := parseUsageNode(candidate); parsed != nil {
				return parsed, incomplete
			}
		}
		for _, nested := range []json.RawMessage{container.Update, container.Metadata, container.Meta} {
			if len(nested) > 0 {
				if parsed, incomplete := extractACPUsage(nested); parsed != nil {
					return parsed, incomplete
				}
			}
		}
	}
	return parseUsageNode(raw)
}
