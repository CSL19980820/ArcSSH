package mcpcore

import (
	"arcssh/internal/model"
	"arcssh/internal/platform"
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	MaxPendingQuestions    = 8
	DefaultQuestionTimeout = 300
)

var ErrQuestionQueueFull = errors.New("pending user question queue is full")

type pendingQuestion struct {
	req model.AiQuestionRequest
	ch  chan model.AiQuestionResponse
}

// AskUserBroker coordinates interactive structured clarifying questions between
// AI agents calling arcssh_ask_user and the ArcSSH desktop UI.
type AskUserBroker struct {
	mu      sync.Mutex
	pending map[string]pendingQuestion
	emit    func(string, any)
}

func NewAskUserBroker(emit func(string, any)) *AskUserBroker {
	return &AskUserBroker{
		pending: map[string]pendingQuestion{},
		emit:    emit,
	}
}

func (b *AskUserBroker) HasUI() bool {
	return b != nil && b.emit != nil
}

func (b *AskUserBroker) ListPending() []model.AiQuestionRequest {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]model.AiQuestionRequest, 0, len(b.pending))
	for _, item := range b.pending {
		out = append(out, item.req)
	}
	return out
}

func (b *AskUserBroker) settle(id string, resp model.AiQuestionResponse, reason string) error {
	b.mu.Lock()
	item, ok := b.pending[id]
	if !ok {
		b.mu.Unlock()
		return errors.New("question already resolved")
	}
	delete(b.pending, id)
	resp.RequestID = id
	item.ch <- resp
	b.mu.Unlock()

	if b.emit != nil {
		b.emit("pi:ask_user:resolved", map[string]any{
			"requestId": id,
			"cancelled": resp.Cancelled,
			"reason":    reason,
		})
	}
	return nil
}

// Respond delivers the user's answer or cancellation to a waiting arcssh_ask_user call.
func (b *AskUserBroker) Respond(resp model.AiQuestionResponse) error {
	if b == nil {
		return errors.New("ask user broker unavailable")
	}
	id := strings.TrimSpace(resp.RequestID)
	if id == "" {
		return errors.New("question requestId is required")
	}
	reason := "answered"
	if resp.Cancelled {
		reason = "cancelled"
	}
	return b.settle(id, resp, reason)
}

// CancelAll cancels all currently pending questions cleanly.
func (b *AskUserBroker) CancelAll(reason string) {
	if b == nil {
		return
	}
	if reason == "" {
		reason = "cancelled"
	}
	b.mu.Lock()
	items := make([]pendingQuestion, 0, len(b.pending))
	for id, item := range b.pending {
		delete(b.pending, id)
		item.ch <- model.AiQuestionResponse{RequestID: id, Cancelled: true}
		items = append(items, item)
	}
	b.mu.Unlock()

	if b.emit != nil {
		for _, item := range items {
			b.emit("pi:ask_user:resolved", map[string]any{
				"requestId": item.req.RequestID,
				"cancelled": true,
				"reason":    reason,
			})
		}
	}
}

// Wait blocks until the user responds, the timeout expires, or ctx is canceled.
func (b *AskUserBroker) Wait(ctx context.Context, req model.AiQuestionRequest, timeoutSec int) (model.AiQuestionResponse, error) {
	if !b.HasUI() {
		return model.AiQuestionResponse{}, errors.New("arcssh_ask_user requires an active ArcSSH desktop UI session")
	}
	if req.RequestID == "" {
		req.RequestID = uuid.NewString()
	}
	if timeoutSec <= 0 {
		timeoutSec = DefaultQuestionTimeout
	}
	now := time.Now()
	req.CreatedAt = now.UnixMilli()
	deadline := now.Add(time.Duration(timeoutSec) * time.Second)
	req.ExpiresAt = deadline.UnixMilli()

	entry := pendingQuestion{
		req: req,
		ch:  make(chan model.AiQuestionResponse, 1),
	}

	b.mu.Lock()
	if len(b.pending) >= MaxPendingQuestions {
		b.mu.Unlock()
		return model.AiQuestionResponse{}, ErrQuestionQueueFull
	}
	b.pending[req.RequestID] = entry
	b.mu.Unlock()

	b.emit("pi:ask_user", req)
	platform.RequestAttention()

	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()

	select {
	case resp := <-entry.ch:
		return resp, nil
	case <-ctx.Done():
		_ = b.settle(req.RequestID, model.AiQuestionResponse{RequestID: req.RequestID, Cancelled: true}, "aborted")
		select {
		case resp := <-entry.ch:
			if !resp.Cancelled {
				return resp, nil
			}
		default:
		}
		return model.AiQuestionResponse{}, ctx.Err()
	case <-timer.C:
		_ = b.settle(req.RequestID, model.AiQuestionResponse{RequestID: req.RequestID, Cancelled: true}, "timeout")
		return <-entry.ch, nil
	}
}
