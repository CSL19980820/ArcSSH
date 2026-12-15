package sftp

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	ConflictAsk       = "ask"
	ConflictSkip      = "skip"
	ConflictKeepBoth  = "keep-both"
	ConflictMerge     = "merge"
	ConflictOverwrite = "overwrite"
	ConflictCancel    = "cancel"
)

var ErrTransferSkipped = errors.New("transfer skipped by conflict policy")
var ErrConflictCancelled = errors.New("transfer cancelled by conflict prompt")

// ConflictDecision is supplied by the UI or automated policy for a pending conflict.
type ConflictDecision struct {
	Action     string `json:"action"`
	ApplyToAll bool   `json:"applyToAll"`
}

// NormalizeConflictPolicy sanitizes a conflict resolution mode string.
func NormalizeConflictPolicy(policy string) string {
	switch strings.ToLower(strings.TrimSpace(policy)) {
	case ConflictSkip, ConflictKeepBoth, ConflictMerge, ConflictOverwrite, ConflictCancel, ConflictAsk:
		return strings.ToLower(strings.TrimSpace(policy))
	default:
		return ""
	}
}

// SetDefaultConflictPolicy configures the service-wide conflict policy ("ask", "overwrite", "skip", "keep-both", "merge").
// When set to "" (default), backward-compatible overwrite behavior is preserved.
func (s *Service) SetDefaultConflictPolicy(policy string) {
	s.mu.Lock()
	s.defaultConflict = NormalizeConflictPolicy(policy)
	s.mu.Unlock()
}

// DefaultConflictPolicy returns the active default conflict policy.
func (s *Service) DefaultConflictPolicy() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.defaultConflict
}

// PendingConflicts returns all unresolved conflicts currently awaiting user action.
func (s *Service) PendingConflicts() []model.SftpConflictItem {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]model.SftpConflictItem, 0, len(s.pendingConflicts))
	for _, entry := range s.pendingConflicts {
		out = append(out, entry.item)
	}
	return out
}

// ResolveConflict delivers the user's decision for a pending conflict prompt keyed by transferId.
func (s *Service) ResolveConflict(transferID, action string, applyToAll bool) error {
	normalized := NormalizeConflictPolicy(action)
	if normalized == "" || normalized == ConflictAsk {
		return fmt.Errorf("invalid conflict action %q", action)
	}
	s.mu.Lock()
	entry, ok := s.pendingConflicts[transferID]
	if ok {
		delete(s.pendingConflicts, transferID)
	}
	s.mu.Unlock()
	if !ok {
		return fmt.Errorf("conflict %q not found or already resolved", transferID)
	}
	entry.ch <- ConflictDecision{Action: normalized, ApplyToAll: applyToAll}
	return nil
}

type pendingConflict struct {
	item model.SftpConflictItem
	ch   chan ConflictDecision
}

// batchConflictState tracks an "apply to all" choice across concurrent workers in one transfer batch.
type batchConflictState struct {
	service *Service
	policy  string
	mu      chan struct{} // binary semaphore serializing prompts
	allAct  string
}

func newBatchConflictState(s *Service, overridePolicy string) *batchConflictState {
	p := NormalizeConflictPolicy(overridePolicy)
	if p == "" {
		p = s.DefaultConflictPolicy()
	}
	return &batchConflictState{
		service: s,
		policy:  p,
		mu:      make(chan struct{}, 1),
	}
}

func (b *batchConflictState) resolve(ctx context.Context, item model.SftpConflictItem) (string, error) {
	if b == nil || b.policy == "" {
		return ConflictOverwrite, nil
	}
	if b.policy != ConflictAsk {
		return b.policy, nil
	}

	// Serialize prompts within the same batch so "apply to all" suppresses duplicate dialogs.
	select {
	case b.mu <- struct{}{}:
		defer func() { <-b.mu }()
	case <-ctx.Done():
		return ConflictCancel, ctx.Err()
	}

	if b.allAct != "" {
		return b.allAct, nil
	}

	if item.TransferID == "" {
		item.TransferID = "conflict-" + uuid.NewString()
	}
	key := item.TransferID
	ch := make(chan ConflictDecision, 1)
	b.service.mu.Lock()
	if b.service.pendingConflicts == nil {
		b.service.pendingConflicts = make(map[string]pendingConflict)
	}
	// Ensure key uniqueness if multiple files share one aggregated parent transferId.
	if _, exists := b.service.pendingConflicts[key]; exists {
		key = key + ":" + uuid.NewString()[:8]
		item.TransferID = key
	}
	b.service.pendingConflicts[key] = pendingConflict{item: item, ch: ch}
	b.service.mu.Unlock()

	defer func() {
		b.service.mu.Lock()
		delete(b.service.pendingConflicts, key)
		b.service.mu.Unlock()
	}()

	b.service.emit("sftp:conflict", item)

	timer := time.NewTimer(5 * time.Minute)
	defer timer.Stop()
	select {
	case dec := <-ch:
		if dec.ApplyToAll {
			b.allAct = dec.Action
		}
		return dec.Action, nil
	case <-ctx.Done():
		return ConflictCancel, ctx.Err()
	case <-timer.C:
		return ConflictCancel, errors.New("conflict resolution timed out")
	}
}

// NextCopyPathRemote computes a non-colliding remote path like `name (1).ext` or `archive (1).tar.gz`.
func NextCopyPathRemote(target string, exists func(string) bool) string {
	dir := path.Dir(target)
	base := path.Base(target)
	stem, ext := splitNameExt(base)
	for i := 1; i < 10000; i++ {
		candidate := path.Join(dir, fmt.Sprintf("%s (%d)%s", stem, i, ext))
		if !exists(candidate) {
			return candidate
		}
	}
	return path.Join(dir, fmt.Sprintf("%s (%s)%s", stem, uuid.NewString()[:8], ext))
}

// NextCopyPathLocal computes a non-colliding local OS path like `name (1).ext`.
func NextCopyPathLocal(target string, exists func(string) bool) string {
	dir := filepath.Dir(target)
	base := filepath.Base(target)
	stem, ext := splitNameExt(base)
	for i := 1; i < 10000; i++ {
		candidate := filepath.Join(dir, fmt.Sprintf("%s (%d)%s", stem, i, ext))
		if !exists(candidate) {
			return candidate
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%s (%s)%s", stem, uuid.NewString()[:8], ext))
}

func splitNameExt(base string) (stem, ext string) {
	lower := strings.ToLower(base)
	for _, compound := range []string{".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"} {
		if strings.HasSuffix(lower, compound) && len(base) > len(compound) {
			cut := len(base) - len(compound)
			return base[:cut], base[cut:]
		}
	}
	dot := strings.LastIndexByte(base, '.')
	if dot <= 0 {
		return base, ""
	}
	return base[:dot], base[dot:]
}
