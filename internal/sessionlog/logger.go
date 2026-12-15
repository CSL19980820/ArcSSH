package sessionlog

import (
	"arcssh/internal/mcpcore"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

const (
	defaultFlushInterval = 500 * time.Millisecond
	defaultFlushBytes    = 32 * 1024
	defaultQueueDepth    = 128
	defaultMaxTotalMB    = 200
	defaultMaxFileMB     = 32
	defaultRetentionDays = 30
	maxReadChunkBytes    = 512 * 1024
	defaultSearchLimit   = 100
	maxSearchHitsCap     = 500
	maxSearchWorkers     = 6
)

var (
	ansiCSIRegex = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)
	ansiOSCRegex = regexp.MustCompile(`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	ansiEscRegex = regexp.MustCompile(`\x1b[@-Z\\-_]`)
)

// Policy controls automatic session log recording and retention.
type Policy struct {
	Enabled       bool
	MaxTotalMB    int
	MaxFileMB     int
	RetentionDays int
	FlushInterval time.Duration
}

// Entry represents metadata for one recorded terminal session log file.
type Entry struct {
	ID        string `json:"id"`
	HostID    string `json:"hostId"`
	HostName  string `json:"hostName"`
	SessionID string `json:"sessionId"`
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	StartedAt int64  `json:"startedAt"`
	UpdatedAt int64  `json:"updatedAt"`
}

// SearchHit describes one matched line returned by full-text log search.
type SearchHit struct {
	LogID       string `json:"logId"`
	HostID      string `json:"hostId"`
	HostName    string `json:"hostName"`
	Path        string `json:"path"`
	Line        int    `json:"lineNumber"`
	Text        string `json:"content"`
	MatchStart  int    `json:"matchStart,omitempty"`
	MatchLength int    `json:"matchLength,omitempty"`
	UpdatedAt   int64  `json:"updatedAt"`
}

// ReadResult is returned by paginated / tail log reading.
type ReadResult struct {
	Content   string `json:"content"`
	Offset    int64  `json:"offset"`
	NextOff   int64  `json:"nextOffset"`
	TotalSize int64  `json:"totalSize"`
	HasMore   bool   `json:"hasMore"`
}

// Manager manages streaming session log files rooted strictly inside <DataDir>/logs.
type Manager struct {
	rootDir   string
	indexPath string

	mu      sync.RWMutex
	policy  Policy
	entries map[string]Entry
	active  map[string]*Writer
}

// NewManager initializes the session log manager rooted at filepath.Join(dataDir, "logs").
func NewManager(dataDir string, policy Policy) (*Manager, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, errors.New("dataDir is required for session logs")
	}
	rootDir := filepath.Join(filepath.Clean(dataDir), "logs")
	if err := os.MkdirAll(rootDir, 0700); err != nil {
		return nil, fmt.Errorf("create session log directory: %w", err)
	}
	m := &Manager{
		rootDir:   rootDir,
		indexPath: filepath.Join(rootDir, "index.json"),
		policy:    normalizePolicy(policy),
		entries:   make(map[string]Entry),
		active:    make(map[string]*Writer),
	}
	m.loadIndexLocked()
	m.Prune()
	return m, nil
}

func normalizePolicy(p Policy) Policy {
	if p.MaxTotalMB <= 0 {
		p.MaxTotalMB = defaultMaxTotalMB
	}
	if p.MaxFileMB <= 0 {
		p.MaxFileMB = defaultMaxFileMB
	}
	if p.RetentionDays <= 0 {
		p.RetentionDays = defaultRetentionDays
	}
	if p.FlushInterval <= 0 {
		p.FlushInterval = defaultFlushInterval
	}
	return p
}

func (m *Manager) RootDir() string { return m.rootDir }

func (m *Manager) Policy() Policy {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.policy
}

func (m *Manager) SetPolicy(p Policy) {
	m.mu.Lock()
	m.policy = normalizePolicy(p)
	m.mu.Unlock()
	m.Prune()
}

func (m *Manager) loadIndexLocked() {
	raw, err := os.ReadFile(m.indexPath)
	if err == nil && len(raw) > 0 {
		var list []Entry
		if json.Unmarshal(raw, &list) == nil {
			for _, e := range list {
				if e.ID == "" || e.Path == "" {
					continue
				}
				if abs, ok := m.resolveSafePath(e.Path); ok {
					if info, serr := os.Stat(abs); serr == nil && !info.IsDir() {
						e.Path = abs
						e.Size = info.Size()
						m.entries[e.ID] = e
					}
				}
			}
		}
	}
	// Discover any orphan .log files on disk not yet in index.json.
	existingPaths := make(map[string]bool, len(m.entries))
	for _, e := range m.entries {
		existingPaths[filepath.Clean(e.Path)] = true
	}
	_ = filepath.WalkDir(m.rootDir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if !strings.HasSuffix(strings.ToLower(d.Name()), ".log") {
			return nil
		}
		clean := filepath.Clean(p)
		if existingPaths[clean] {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		id := uuid.NewString()
		ts := info.ModTime().UnixMilli()
		m.entries[id] = Entry{
			ID:        id,
			HostName:  strings.TrimSuffix(d.Name(), filepath.Ext(d.Name())),
			Path:      clean,
			Size:      info.Size(),
			StartedAt: ts,
			UpdatedAt: ts,
		}
		return nil
	})
}

func (m *Manager) persistIndexLocked() {
	list := make([]Entry, 0, len(m.entries))
	for _, e := range m.entries {
		list = append(list, e)
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].UpdatedAt > list[j].UpdatedAt
	})
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	tmp := m.indexPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0600); err != nil {
		return
	}
	_ = os.Rename(tmp, m.indexPath)
}

func (m *Manager) resolveSafePath(candidate string) (string, bool) {
	cleaned := filepath.Clean(strings.TrimSpace(candidate))
	if cleaned == "" {
		return "", false
	}
	if !filepath.IsAbs(cleaned) {
		cleaned = filepath.Join(m.rootDir, cleaned)
	}
	rel, err := filepath.Rel(m.rootDir, cleaned)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", false
	}
	return cleaned, true
}

func sanitizeHostSlug(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "session"
	}
	var b strings.Builder
	for _, r := range trimmed {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.':
			b.WriteRune(r)
		case r > 127:
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
		if b.Len() >= 48 {
			break
		}
	}
	out := strings.Trim(b.String(), "-.")
	if out == "" {
		return "session"
	}
	return out
}

// OpenWriter starts a non-blocking streaming log writer for one terminal session.
// If recording is disabled in policy, it returns (nil, nil).
func (m *Manager) OpenWriter(hostID, hostName, sessionID string, knownSecrets []string) (*Writer, error) {
	m.mu.RLock()
	policy := m.policy
	m.mu.RUnlock()
	if !policy.Enabled {
		return nil, nil
	}

	now := time.Now()
	monthDir := filepath.Join(m.rootDir, now.Format("2006-01"))
	if err := os.MkdirAll(monthDir, 0700); err != nil {
		return nil, fmt.Errorf("create monthly log dir: %w", err)
	}

	logID := uuid.NewString()
	shortID := logID[:8]
	slug := sanitizeHostSlug(hostName)
	fileName := fmt.Sprintf("%s-%s-%s.log", slug, now.Format("20060102-150405"), shortID)
	fullPath := filepath.Join(monthDir, fileName)

	file, err := os.OpenFile(fullPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return nil, fmt.Errorf("create session log file: %w", err)
	}

	nowMs := now.UnixMilli()
	entry := Entry{
		ID:        logID,
		HostID:    hostID,
		HostName:  hostName,
		SessionID: sessionID,
		Path:      fullPath,
		Size:      0,
		StartedAt: nowMs,
		UpdatedAt: nowMs,
	}

	w := &Writer{
		mgr:           m,
		id:            logID,
		file:          file,
		bufWriter:     bufio.NewWriterSize(file, defaultFlushBytes),
		queue:         make(chan []byte, defaultQueueDepth),
		done:          make(chan struct{}),
		flushInterval: policy.FlushInterval,
		maxFileBytes:  int64(policy.MaxFileMB) * 1024 * 1024,
		knownSecrets:  append([]string(nil), knownSecrets...),
	}

	m.mu.Lock()
	m.entries[logID] = entry
	m.active[logID] = w
	m.persistIndexLocked()
	m.mu.Unlock()

	go w.loop()
	return w, nil
}

// Writer is a non-blocking side-tap log recorder that never stalls PTY echo.
type Writer struct {
	mgr           *Manager
	id            string
	file          *os.File
	bufWriter     *bufio.Writer
	queue         chan []byte
	done          chan struct{}
	flushInterval time.Duration
	maxFileBytes  int64
	knownSecrets  []string

	closed  atomic.Bool
	closeMu sync.Mutex
	dropped atomic.Uint64
	written atomic.Int64
}

func (w *Writer) ID() string      { return w.id }
func (w *Writer) Dropped() uint64 { return w.dropped.Load() }

// WriteChunk copies and enqueues data without ever blocking the caller.
func (w *Writer) WriteChunk(data []byte) {
	if w == nil || len(data) == 0 || w.closed.Load() {
		return
	}
	cp := make([]byte, len(data))
	copy(cp, data)

	w.closeMu.Lock()
	if w.closed.Load() {
		w.closeMu.Unlock()
		return
	}
	select {
	case w.queue <- cp:
	default:
		w.dropped.Add(1)
	}
	w.closeMu.Unlock()
}

// Close flushes all queued chunks and closes the log file idempotently.
func (w *Writer) Close() {
	if w == nil {
		return
	}
	w.closeMu.Lock()
	if w.closed.Swap(true) {
		w.closeMu.Unlock()
		<-w.done
		return
	}
	close(w.queue)
	w.closeMu.Unlock()
	<-w.done
}

func sanitizeLogChunk(raw []byte, knownSecrets []string) string {
	s := string(raw)
	if strings.ContainsRune(s, '\x1b') {
		s = ansiOSCRegex.ReplaceAllString(s, "")
		s = ansiCSIRegex.ReplaceAllString(s, "")
		s = ansiEscRegex.ReplaceAllString(s, "")
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")

	// Strip remaining non-printable control chars except \n and \t.
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 && c != '\n' && c != '\t' {
			continue
		}
		if c == 0x7f {
			continue
		}
		b.WriteByte(c)
	}
	return mcpcore.RedactText(b.String(), knownSecrets)
}

func (w *Writer) loop() {
	defer close(w.done)

	ticker := time.NewTicker(w.flushInterval)
	defer ticker.Stop()

	pendingBytes := 0
	dirty := false
	capped := false

	flush := func() {
		if !dirty {
			return
		}
		_ = w.bufWriter.Flush()
		dirty = false
		pendingBytes = 0
		w.syncEntrySize()
	}

	writeOne := func(chunk []byte) {
		if capped {
			return
		}
		cleaned := sanitizeLogChunk(chunk, w.knownSecrets)
		if cleaned == "" {
			return
		}
		if w.maxFileBytes > 0 && w.written.Load()+int64(len(cleaned)) > w.maxFileBytes {
			notice := "\n[ArcSSH] 会话日志已达单文件上限，后续输出已截断\n"
			n, _ := w.bufWriter.WriteString(notice)
			w.written.Add(int64(n))
			dirty = true
			capped = true
			flush()
			return
		}
		n, err := w.bufWriter.WriteString(cleaned)
		if err == nil && n > 0 {
			w.written.Add(int64(n))
			pendingBytes += n
			dirty = true
			if pendingBytes >= defaultFlushBytes {
				flush()
			}
		}
	}

	for {
		select {
		case chunk, ok := <-w.queue:
			if !ok {
				flush()
				_ = w.file.Close()
				w.finish()
				return
			}
			writeOne(chunk)
		case <-ticker.C:
			flush()
		}
	}
}

func (w *Writer) syncEntrySize() {
	size := w.written.Load()
	nowMs := time.Now().UnixMilli()
	w.mgr.mu.Lock()
	if e, ok := w.mgr.entries[w.id]; ok {
		e.Size = size
		e.UpdatedAt = nowMs
		w.mgr.entries[w.id] = e
		w.mgr.persistIndexLocked()
	}
	w.mgr.mu.Unlock()
}

func (w *Writer) finish() {
	w.mgr.mu.Lock()
	delete(w.mgr.active, w.id)
	if e, ok := w.mgr.entries[w.id]; ok {
		if info, err := os.Stat(e.Path); err == nil {
			e.Size = info.Size()
		}
		e.UpdatedAt = time.Now().UnixMilli()
		w.mgr.entries[w.id] = e
		w.mgr.persistIndexLocked()
	}
	w.mgr.mu.Unlock()
	w.mgr.Prune()
}

// List returns recorded logs ordered by most recently updated first.
func (m *Manager) List(hostID string, limit int) []Entry {
	m.mu.RLock()
	out := make([]Entry, 0, len(m.entries))
	for _, e := range m.entries {
		if hostID != "" && e.HostID != hostID {
			continue
		}
		out = append(out, e)
	}
	m.mu.RUnlock()

	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].StartedAt > out[j].StartedAt
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// Read returns a bounded slice of a log file.
// If tailBytes > 0, reads the last tailBytes of the file; otherwise reads from offset.
func (m *Manager) Read(logID string, offset int64, maxBytes int, tailBytes int64) (ReadResult, error) {
	m.mu.RLock()
	entry, ok := m.entries[logID]
	m.mu.RUnlock()
	if !ok {
		return ReadResult{}, fmt.Errorf("session log %q not found", logID)
	}
	safePath, valid := m.resolveSafePath(entry.Path)
	if !valid {
		return ReadResult{}, errors.New("invalid session log path")
	}

	f, err := os.Open(safePath)
	if err != nil {
		return ReadResult{}, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return ReadResult{}, err
	}
	total := info.Size()

	if maxBytes <= 0 || maxBytes > maxReadChunkBytes {
		maxBytes = maxReadChunkBytes
	}

	start := offset
	if tailBytes > 0 {
		if tailBytes > maxReadChunkBytes {
			tailBytes = maxReadChunkBytes
		}
		start = total - tailBytes
		if start < 0 {
			start = 0
		}
		maxBytes = int(total - start)
	}
	if start < 0 {
		start = 0
	}
	if start >= total {
		return ReadResult{Content: "", Offset: total, NextOff: total, TotalSize: total, HasMore: false}, nil
	}

	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return ReadResult{}, err
	}
	buf := make([]byte, maxBytes)
	n, rerr := io.ReadFull(f, buf)
	if rerr != nil && !errors.Is(rerr, io.EOF) && !errors.Is(rerr, io.ErrUnexpectedEOF) {
		return ReadResult{}, rerr
	}
	nextOff := start + int64(n)
	return ReadResult{
		Content:   string(buf[:n]),
		Offset:    start,
		NextOff:   nextOff,
		TotalSize: total,
		HasMore:   nextOff < total,
	}, nil
}

// Search performs concurrent case-insensitive substring search across recorded logs.
func (m *Manager) Search(ctx context.Context, query string, hostID string, limit int) ([]SearchHit, error) {
	needle := strings.ToLower(strings.TrimSpace(query))
	if needle == "" {
		return nil, nil
	}
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	if limit > maxSearchHitsCap {
		limit = maxSearchHitsCap
	}

	entries := m.List(hostID, 0)
	if len(entries) == 0 {
		return nil, nil
	}

	workers := maxSearchWorkers
	if len(entries) < workers {
		workers = len(entries)
	}

	jobs := make(chan Entry)
	var (
		mu   sync.Mutex
		hits []SearchHit
		wg   sync.WaitGroup
	)
	searchCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for entry := range jobs {
				if searchCtx.Err() != nil {
					continue
				}
				fileHits := m.searchFile(searchCtx, entry, needle, limit)
				if len(fileHits) == 0 {
					continue
				}
				mu.Lock()
				remaining := limit - len(hits)
				if remaining > 0 {
					if len(fileHits) > remaining {
						fileHits = fileHits[:remaining]
					}
					hits = append(hits, fileHits...)
					if len(hits) >= limit {
						cancel()
					}
				}
				mu.Unlock()
			}
		}()
	}

	for _, e := range entries {
		select {
		case <-searchCtx.Done():
			break
		case jobs <- e:
		}
	}
	close(jobs)
	wg.Wait()

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].UpdatedAt != hits[j].UpdatedAt {
			return hits[i].UpdatedAt > hits[j].UpdatedAt
		}
		if hits[i].LogID != hits[j].LogID {
			return hits[i].LogID < hits[j].LogID
		}
		return hits[i].Line < hits[j].Line
	})
	return hits, nil
}

func (m *Manager) searchFile(ctx context.Context, entry Entry, lowerNeedle string, maxPerFile int) []SearchHit {
	safePath, ok := m.resolveSafePath(entry.Path)
	if !ok {
		return nil
	}
	f, err := os.Open(safePath)
	if err != nil {
		return nil
	}
	defer f.Close()

	var results []SearchHit
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 16*1024), 512*1024)
	lineNo := 0
	for scanner.Scan() {
		if ctx.Err() != nil {
			break
		}
		lineNo++
		rawLine := scanner.Text()
		lowerLine := strings.ToLower(rawLine)
		idx := strings.Index(lowerLine, lowerNeedle)
		if idx < 0 {
			continue
		}
		excerpt := strings.TrimSpace(rawLine)
		if len(excerpt) > 240 {
			excerpt = excerpt[:240] + "…"
		}
		matchStart := strings.Index(strings.ToLower(excerpt), lowerNeedle)
		matchLen := len(lowerNeedle)
		if matchStart < 0 {
			matchStart = 0
			matchLen = 0
		}
		results = append(results, SearchHit{
			LogID:       entry.ID,
			HostID:      entry.HostID,
			HostName:    entry.HostName,
			Path:        entry.Path,
			Line:        lineNo,
			Text:        excerpt,
			MatchStart:  matchStart,
			MatchLength: matchLen,
			UpdatedAt:   entry.UpdatedAt,
		})
		if len(results) >= maxPerFile {
			break
		}
	}
	return results
}

// Delete removes one non-active session log entry and its backing file.
func (m *Manager) Delete(logID string) error {
	m.mu.Lock()
	if _, live := m.active[logID]; live {
		m.mu.Unlock()
		return errors.New("cannot delete an active session log")
	}
	entry, ok := m.entries[logID]
	if !ok {
		m.mu.Unlock()
		return nil
	}
	delete(m.entries, logID)
	m.persistIndexLocked()
	m.mu.Unlock()

	if safePath, valid := m.resolveSafePath(entry.Path); valid {
		_ = os.Remove(safePath)
	}
	return nil
}

// Clear removes all non-active logs (optionally scoped to one hostID).
func (m *Manager) Clear(hostID string) int {
	m.mu.Lock()
	var toRemove []Entry
	for id, e := range m.entries {
		if _, live := m.active[id]; live {
			continue
		}
		if hostID != "" && e.HostID != hostID {
			continue
		}
		toRemove = append(toRemove, e)
		delete(m.entries, id)
	}
	if len(toRemove) > 0 {
		m.persistIndexLocked()
	}
	m.mu.Unlock()

	for _, e := range toRemove {
		if safePath, valid := m.resolveSafePath(e.Path); valid {
			_ = os.Remove(safePath)
		}
	}
	return len(toRemove)
}

// Prune enforces RetentionDays and MaxTotalMB across non-active logs.
func (m *Manager) Prune() int {
	m.mu.Lock()
	policy := m.policy
	cutoffMs := time.Now().Add(-time.Duration(policy.RetentionDays) * 24 * time.Hour).UnixMilli()
	maxTotalBytes := int64(policy.MaxTotalMB) * 1024 * 1024

	var inactive []Entry
	var activeSize int64
	var toDelete []Entry

	for id, e := range m.entries {
		if _, live := m.active[id]; live {
			activeSize += e.Size
			continue
		}
		if policy.RetentionDays > 0 && e.UpdatedAt > 0 && e.UpdatedAt < cutoffMs {
			toDelete = append(toDelete, e)
			delete(m.entries, id)
			continue
		}
		inactive = append(inactive, e)
	}

	// Sort oldest first for size-based rotation.
	sort.Slice(inactive, func(i, j int) bool {
		return inactive[i].UpdatedAt < inactive[j].UpdatedAt
	})

	total := activeSize
	for _, e := range inactive {
		total += e.Size
	}
	for _, e := range inactive {
		if maxTotalBytes <= 0 || total <= maxTotalBytes {
			break
		}
		total -= e.Size
		toDelete = append(toDelete, e)
		delete(m.entries, e.ID)
	}

	if len(toDelete) > 0 {
		m.persistIndexLocked()
	}
	m.mu.Unlock()

	for _, e := range toDelete {
		if safePath, valid := m.resolveSafePath(e.Path); valid {
			_ = os.Remove(safePath)
		}
	}
	return len(toDelete)
}

// Shutdown flushes and closes all active writers cleanly.
func (m *Manager) Shutdown() {
	m.mu.RLock()
	writers := make([]*Writer, 0, len(m.active))
	for _, w := range m.active {
		writers = append(writers, w)
	}
	m.mu.RUnlock()

	for _, w := range writers {
		w.Close()
	}
}

// Suppress unused bytes import safeguard if helpers evolve.
var _ = bytes.Compare
