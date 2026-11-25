package mcpcore

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"github.com/google/uuid"
	"sync"
	"time"
)

type pending struct {
	req      model.McpApprovalRequest
	decision chan string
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
		out = append(out, v.req)
	}
	return out
}
func (a *Approvals) settle(id, decision string) error {
	a.mu.Lock()
	v, ok := a.pending[id]
	if !ok {
		a.mu.Unlock()
		return errors.New("approval already resolved")
	}
	if decision == "hour" && !v.req.AllowTimed {
		a.mu.Unlock()
		return errors.New("timed approval is disabled")
	}
	delete(a.pending, id)
	v.decision <- decision
	a.mu.Unlock()
	a.emit("mcp:approval:resolved", map[string]string{"requestId": id, "decision": decision})
	return nil
}
func (a *Approvals) Respond(id, decision string) error {
	switch decision {
	case "once", "hour", "deny":
		return a.settle(id, decision)
	}
	return errors.New("invalid decision")
}
func (a *Approvals) Wait(ctx context.Context, r model.McpApprovalRequest, seconds int) string {
	if r.RequestID == "" {
		r.RequestID = uuid.NewString()
	}
	now := time.Now()
	r.CreatedAt = now.UnixMilli()
	deadline := now.Add(time.Duration(seconds) * time.Second)
	r.ExpiresAt = deadline.UnixMilli()
	v := pending{r, make(chan string, 1)}
	a.mu.Lock()
	a.pending[r.RequestID] = v
	a.mu.Unlock()
	a.emit("mcp:approval", r)
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	select {
	case decision := <-v.decision:
		return decision
	case <-ctx.Done():
		a.settle(r.RequestID, "deny")
	case <-timer.C:
		a.settle(r.RequestID, "timeout")
	}
	return <-v.decision
}
