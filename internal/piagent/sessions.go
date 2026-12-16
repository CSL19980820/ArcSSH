package piagent

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

const (
	aiSessionsSubdir        = "ai-sessions"
	maxStoredSessions       = 200
	maxHistoryPromptChars   = 12000
	maxSessionTitleRunes    = 48
	maxTurnSummaryTextChars = 2400
)

var validSessionIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{4,80}$`)

type storedAiSession struct {
	ID                string            `json:"id"`
	Title             string            `json:"title"`
	HostID            string            `json:"hostId,omitempty"`
	DriverID          string            `json:"driverId,omitempty"`
	ExternalSessionID string            `json:"externalSessionId,omitempty"`
	CreatedAt         int64             `json:"createdAt"`
	UpdatedAt         int64             `json:"updatedAt"`
	Messages          []model.AiMessage `json:"messages"`
}

func (s storedAiSession) summary() model.AiSessionSummary {
	return model.AiSessionSummary{
		ID:           s.ID,
		Title:        s.Title,
		HostID:       s.HostID,
		DriverID:     s.DriverID,
		CreatedAt:    s.CreatedAt,
		UpdatedAt:    s.UpdatedAt,
		MessageCount: len(s.Messages),
	}
}

func (r *Runtime) sessionsDir() string {
	return filepath.Join(r.dir, aiSessionsSubdir)
}

func (r *Runtime) sessionFilePath(id string) (string, error) {
	id = strings.TrimSpace(id)
	if !validSessionIDRe.MatchString(id) {
		return "", fmt.Errorf("invalid AI session id %q", id)
	}
	return filepath.Join(r.sessionsDir(), id+".json"), nil
}

// piNativeSessionFile returns the per-session JSONL path passed to Pi via --session
// so Pi preserves true multi-turn conversation memory across runs.
func (r *Runtime) piNativeSessionFile(id string) (string, error) {
	id = strings.TrimSpace(id)
	if !validSessionIDRe.MatchString(id) {
		return "", fmt.Errorf("invalid AI session id %q", id)
	}
	dir := r.sessionsDir()
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	return filepath.Join(dir, id+".pi.jsonl"), nil
}

func deriveSessionTitle(prompt string) string {
	s := strings.TrimSpace(strings.ReplaceAll(prompt, "\r\n", "\n"))
	if idx := strings.IndexByte(s, '\n'); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	if s == "" {
		return "新对话"
	}
	if utf8.RuneCountInString(s) <= maxSessionTitleRunes {
		return s
	}
	runes := []rune(s)
	return strings.TrimSpace(string(runes[:maxSessionTitleRunes-1])) + "…"
}

func (r *Runtime) loadSessionLocked(id string) (storedAiSession, error) {
	p, err := r.sessionFilePath(id)
	if err != nil {
		return storedAiSession{}, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return storedAiSession{}, err
	}
	var s storedAiSession
	if err := json.Unmarshal(data, &s); err != nil {
		return storedAiSession{}, err
	}
	if s.Messages == nil {
		s.Messages = []model.AiMessage{}
	}
	return s, nil
}

func (r *Runtime) saveSessionLocked(s storedAiSession) error {
	p, err := r.sessionFilePath(s.ID)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(r.sessionsDir(), 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	if err := store.WriteAtomic(p, data); err != nil {
		return err
	}
	if fi, statErr := os.Stat(p); statErr == nil {
		r.sessionsCacheMu.Lock()
		if r.sessionsCache == nil {
			r.sessionsCache = map[string]cachedSessionFile{}
		}
		r.sessionsCache[s.ID] = cachedSessionFile{
			modTime: fi.ModTime().UnixNano(),
			size:    fi.Size(),
			summary: s.summary(),
		}
		r.sessionsCacheMu.Unlock()
	}
	return nil
}

func (r *Runtime) ListSessions(query string) ([]model.AiSessionSummary, error) {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()

	entries, err := os.ReadDir(r.sessionsDir())
	if errors.Is(err, os.ErrNotExist) {
		return []model.AiSessionSummary{}, nil
	}
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(query))
	out := make([]model.AiSessionSummary, 0, len(entries))
	liveIDs := make(map[string]struct{}, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".json")
		liveIDs[id] = struct{}{}

		if q == "" {
			if fi, infoErr := entry.Info(); infoErr == nil {
				r.sessionsCacheMu.Lock()
				cached, hit := r.sessionsCache[id]
				r.sessionsCacheMu.Unlock()
				if hit && cached.modTime == fi.ModTime().UnixNano() && cached.size == fi.Size() {
					out = append(out, cached.summary)
					continue
				}
				s, loadErr := r.loadSessionLocked(id)
				if loadErr != nil {
					continue
				}
				sum := s.summary()
				r.sessionsCacheMu.Lock()
				if r.sessionsCache == nil {
					r.sessionsCache = map[string]cachedSessionFile{}
				}
				r.sessionsCache[id] = cachedSessionFile{
					modTime: fi.ModTime().UnixNano(),
					size:    fi.Size(),
					summary: sum,
				}
				r.sessionsCacheMu.Unlock()
				out = append(out, sum)
				continue
			}
		}

		s, loadErr := r.loadSessionLocked(id)
		if loadErr != nil {
			continue
		}
		if q != "" {
			matched := strings.Contains(strings.ToLower(s.Title), q)
			if !matched {
				for _, m := range s.Messages {
					if strings.Contains(strings.ToLower(m.Content), q) {
						matched = true
						break
					}
				}
			}
			if !matched {
				continue
			}
		}
		out = append(out, s.summary())
	}
	if q == "" {
		r.sessionsCacheMu.Lock()
		for id := range r.sessionsCache {
			if _, ok := liveIDs[id]; !ok {
				delete(r.sessionsCache, id)
			}
		}
		r.sessionsCacheMu.Unlock()
	}
	slices.SortFunc(out, func(a, b model.AiSessionSummary) int {
		if a.UpdatedAt != b.UpdatedAt {
			if a.UpdatedAt > b.UpdatedAt {
				return -1
			}
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
	return out, nil
}

func (r *Runtime) CreateSession(title, hostID, driverID string) (model.AiSessionSummary, error) {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	now := time.Now().UnixMilli()
	s := storedAiSession{
		ID:        "ais_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16],
		Title:     strings.TrimSpace(title),
		HostID:    strings.TrimSpace(hostID),
		DriverID:  strings.TrimSpace(driverID),
		CreatedAt: now,
		UpdatedAt: now,
		Messages:  []model.AiMessage{},
	}
	if s.Title == "" {
		s.Title = "新对话"
	}
	if err := r.saveSessionLocked(s); err != nil {
		return model.AiSessionSummary{}, err
	}
	r.pruneOldSessionsLocked()
	return s.summary(), nil
}

func (r *Runtime) GetSessionMessages(id string) (model.AiSessionSummary, []model.AiMessage, error) {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	s, err := r.loadSessionLocked(id)
	if err != nil {
		return model.AiSessionSummary{}, nil, err
	}
	return s.summary(), slices.Clone(s.Messages), nil
}

func (r *Runtime) RenameSession(id, title string) (model.AiSessionSummary, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return model.AiSessionSummary{}, errors.New("session title cannot be empty")
	}
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	s, err := r.loadSessionLocked(id)
	if err != nil {
		return model.AiSessionSummary{}, err
	}
	s.Title = title
	s.UpdatedAt = time.Now().UnixMilli()
	if err := r.saveSessionLocked(s); err != nil {
		return model.AiSessionSummary{}, err
	}
	return s.summary(), nil
}

func (r *Runtime) DeleteSession(id string) error {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	p, err := r.sessionFilePath(id)
	if err != nil {
		return err
	}
	_ = os.Remove(filepath.Join(r.sessionsDir(), strings.TrimSpace(id)+".pi.jsonl"))
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	r.sessionsCacheMu.Lock()
	delete(r.sessionsCache, strings.TrimSpace(id))
	r.sessionsCacheMu.Unlock()
	r.resetWarmAppSession(strings.TrimSpace(id))
	return nil
}

func (r *Runtime) UndoLastTurn(id string) ([]model.AiMessage, error) {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	s, err := r.loadSessionLocked(id)
	if err != nil {
		return nil, err
	}
	if len(s.Messages) == 0 {
		return []model.AiMessage{}, nil
	}
	// Trim trailing assistant/tool messages plus the last user message.
	cut := len(s.Messages)
	for cut > 0 && s.Messages[cut-1].Role != "user" {
		cut--
	}
	if cut > 0 && s.Messages[cut-1].Role == "user" {
		cut--
	}
	s.Messages = s.Messages[:cut]
	s.UpdatedAt = time.Now().UnixMilli()
	// Reset native Pi jsonl transcript so replayed turn stays consistent.
	_ = os.Remove(filepath.Join(r.sessionsDir(), strings.TrimSpace(id)+".pi.jsonl"))
	if err := r.saveSessionLocked(s); err != nil {
		return nil, err
	}
	r.resetWarmAppSession(strings.TrimSpace(id))
	return slices.Clone(s.Messages), nil
}

func (r *Runtime) ensureAndRecordUserTurn(sessionID, prompt, hostID, driverID string) (storedAiSession, []model.AiMessage, error) {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	now := time.Now().UnixMilli()
	var s storedAiSession
	var err error
	if strings.TrimSpace(sessionID) != "" {
		s, err = r.loadSessionLocked(sessionID)
		if errors.Is(err, os.ErrNotExist) {
			s = storedAiSession{
				ID:        strings.TrimSpace(sessionID),
				Title:     deriveSessionTitle(prompt),
				HostID:    strings.TrimSpace(hostID),
				DriverID:  strings.TrimSpace(driverID),
				CreatedAt: now,
				UpdatedAt: now,
				Messages:  []model.AiMessage{},
			}
			err = nil
		}
	} else {
		s = storedAiSession{
			ID:        "ais_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16],
			Title:     deriveSessionTitle(prompt),
			HostID:    strings.TrimSpace(hostID),
			DriverID:  strings.TrimSpace(driverID),
			CreatedAt: now,
			UpdatedAt: now,
			Messages:  []model.AiMessage{},
		}
	}
	if err != nil {
		return storedAiSession{}, nil, err
	}
	prior := slices.Clone(s.Messages)
	if (s.Title == "" || s.Title == "新对话") && len(s.Messages) == 0 {
		s.Title = deriveSessionTitle(prompt)
	}
	if hostID != "" {
		s.HostID = hostID
	}
	if driverID != "" {
		s.DriverID = driverID
	}
	s.Messages = append(s.Messages, model.AiMessage{
		ID:        "u_" + uuid.NewString()[:12],
		Role:      "user",
		Content:   prompt,
		CreatedAt: now,
	})
	s.UpdatedAt = now
	if err := r.saveSessionLocked(s); err != nil {
		return storedAiSession{}, nil, err
	}
	r.pruneOldSessionsLocked()
	return s, prior, nil
}

func (r *Runtime) recordAssistantTurn(sessionID string, msg model.AiMessage, externalSessionID string) {
	if strings.TrimSpace(sessionID) == "" {
		return
	}
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	s, err := r.loadSessionLocked(sessionID)
	if err != nil {
		return
	}
	if msg.ID == "" {
		msg.ID = "a_" + uuid.NewString()[:12]
	}
	if msg.Role == "" {
		msg.Role = "assistant"
	}
	if msg.CreatedAt == 0 {
		msg.CreatedAt = time.Now().UnixMilli()
	}
	s.Messages = append(s.Messages, msg)
	if externalSessionID != "" {
		s.ExternalSessionID = externalSessionID
	}
	s.UpdatedAt = time.Now().UnixMilli()
	_ = r.saveSessionLocked(s)
}

func (r *Runtime) pruneOldSessionsLocked() {
	entries, err := os.ReadDir(r.sessionsDir())
	if err != nil || len(entries) <= maxStoredSessions {
		return
	}
	type item struct {
		id        string
		updatedAt int64
	}
	list := make([]item, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".json")
		if s, err := r.loadSessionLocked(id); err == nil {
			list = append(list, item{id: id, updatedAt: s.UpdatedAt})
		}
	}
	if len(list) <= maxStoredSessions {
		return
	}
	slices.SortFunc(list, func(a, b item) int {
		if a.updatedAt > b.updatedAt {
			return -1
		}
		if a.updatedAt < b.updatedAt {
			return 1
		}
		return 0
	})
	for _, old := range list[maxStoredSessions:] {
		_ = os.Remove(filepath.Join(r.sessionsDir(), old.id+".json"))
		_ = os.Remove(filepath.Join(r.sessionsDir(), old.id+".pi.jsonl"))
	}
}

// buildPriorConversationContext formats recent session history for drivers that do not
// maintain native on-disk transcripts across restarts.
func buildPriorConversationContext(prior []model.AiMessage) string {
	return buildPriorConversationContextLocalized(prior, false)
}

func buildPriorConversationContextLocalized(prior []model.AiMessage, zh bool) string {
	if len(prior) == 0 {
		return ""
	}
	parts := make([]string, 0, len(prior))
	total := 0
	for i := len(prior) - 1; i >= 0; i-- {
		m := prior[i]
		role := "User"
		if zh {
			role = "用户"
		}
		if m.Role == "assistant" {
			role = "Assistant"
			if zh {
				role = "助手"
			}
		}
		body := strings.TrimSpace(m.Content)
		if len(body) > maxTurnSummaryTextChars {
			if zh {
				body = body[:maxTurnSummaryTextChars] + "…[已截断]"
			} else {
				body = body[:maxTurnSummaryTextChars] + "…[truncated]"
			}
		}
		if len(m.ToolCalls) > 0 {
			names := make([]string, 0, len(m.ToolCalls))
			for _, tc := range m.ToolCalls {
				names = append(names, tc.Name)
			}
			if zh {
				body = fmt.Sprintf("[已调工具: %s]\n%s", strings.Join(names, ", "), body)
			} else {
				body = fmt.Sprintf("[tools: %s]\n%s", strings.Join(names, ", "), body)
			}
		}
		if body == "" {
			continue
		}
		entry := role + ": " + body
		if total+len(entry) > maxHistoryPromptChars && len(parts) > 0 {
			break
		}
		parts = append(parts, entry)
		total += len(entry)
	}
	slices.Reverse(parts)
	return strings.Join(parts, "\n\n")
}
