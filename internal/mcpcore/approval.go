package mcpcore

import (
	"arcssh/internal/model"
	"arcssh/internal/platform"
	"context"
	"errors"
	"sync"
	"time"

	"github.com/google/uuid"
)

const MaxPendingApprovals = 16

var ErrApprovalQueueFull = errors.New("HTTP 429: approval queue full (max 16 pending requests)")

type pending struct {
	req             model.McpApprovalRequest
	decision        chan string
	session, parent string
}

type Approvals struct {
	mu      sync.Mutex
	pending map[string]pending
	emit    func(string, any)
}

func NewApprovals(emit func(string, any)) *Approvals {
	return &Approvals{pending: map[string]pending{}, emit: emit}
}

func (a *Approvals) ListPending() []model.McpApprovalRequest {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]model.McpApprovalRequest, 0, len(a.pending))
	for _, v := range a.pending {
		if v.session == "" {
			out = append(out, v.req)
		}
	}
	return out
}

func (a *Approvals) settle(id, session, decision string) error {
	a.mu.Lock()
	v, ok := a.pending[id]
	if !ok || v.session != session {
		a.mu.Unlock()
		return errors.New("approval already resolved")
	}
	if decision == "hour" && !v.req.AllowTimed {
		a.mu.Unlock()
		return errors.New("timed approval is disabled for high-risk or production operations")
	}
	if decision == "session" && v.req.SessionScope == "" {
		a.mu.Unlock()
		return errors.New("session approval unavailable for this command")
	}
	delete(a.pending, id)
	v.decision <- decision
	a.mu.Unlock()
	if a.emit != nil && session == "" {
		a.emit("mcp:approval:resolved", map[string]string{"requestId": id, "decision": decision})
	}
	return nil
}

// InvalidateAll cancels all in-flight approval requests (e.g. on policy/host change or emergency lock).
func (a *Approvals) InvalidateAll(reason string) {
	if reason == "" {
		reason = "invalidated"
	}
	a.mu.Lock()
	items := make([]pending, 0, len(a.pending))
	for id, v := range a.pending {
		delete(a.pending, id)
		v.decision <- reason
		if v.session == "" {
			items = append(items, v)
		}
	}
	a.mu.Unlock()
	if a.emit != nil {
		for _, v := range items {
			a.emit("mcp:approval:resolved", map[string]string{"requestId": v.req.RequestID, "decision": reason})
		}
	}
}

func (a *Approvals) Respond(id, decision string) error {
	switch decision {
	case "once", "hour", "session", "deny":
		return a.settle(id, "", decision)
	}
	return errors.New("invalid decision")
}

func (a *Approvals) Wait(ctx context.Context, r model.McpApprovalRequest, seconds int) (string, error) {
	return a.wait(ctx, r, seconds, nil)
}

func (a *Approvals) wait(ctx context.Context, r model.McpApprovalRequest, seconds int, form *FormChannel) (string, error) {
	if r.RequestID == "" {
		r.RequestID = uuid.NewString()
	}
	now := time.Now()
	r.CreatedAt = now.UnixMilli()
	deadline := now.Add(time.Duration(seconds) * time.Second)
	r.ExpiresAt = deadline.UnixMilli()
	v := pending{req: r, decision: make(chan string, 1)}
	if form != nil {
		v.session, v.parent = form.Session, form.parent
	}

	a.mu.Lock()
	if len(a.pending) >= MaxPendingApprovals {
		a.mu.Unlock()
		return "", ErrApprovalQueueFull
	}
	a.pending[r.RequestID] = v
	a.mu.Unlock()

	if form != nil {
		if err := form.Send(commandForm(r)); err != nil {
			_ = a.settle(r.RequestID, v.session, "deny")
			return "", err
		}
	} else {
		if a.emit != nil {
			a.emit("mcp:approval", r)
		}
		platform.RequestAttention()
	}

	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	select {
	case decision := <-v.decision:
		return decision, nil
	case <-ctx.Done():
		_ = a.settle(r.RequestID, v.session, "deny")
	case <-timer.C:
		_ = a.settle(r.RequestID, v.session, "timeout")
	}
	return <-v.decision, nil
}
