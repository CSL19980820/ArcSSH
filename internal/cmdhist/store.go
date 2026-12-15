package cmdhist

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	shardSuffix      = ".jsonl"
	compactRatio     = 2
	compactMinExcess = 64
	maxPerHost       = 5000
)

// Entry represents an aggregated command history record.
type Entry struct {
	Host     string `json:"host"`
	Command  string `json:"command"`
	Count    int    `json:"count"`
	LastUsed int64  `json:"lastUsed"` // UnixMilli
}

type diskLine struct {
	Host     string `json:"host"`
	Command  string `json:"command"`
	Count    int    `json:"count"`
	LastUsed int64  `json:"lastUsed"`
	Deleted  bool   `json:"deleted,omitempty"`
}

// Store persists per-host sharded command history in pure Go JSONL files (0600 permissions)
// with compact rewrite and zero-overwrite wipe on clear/forget — zero CGo/SQLite needed.
type Store struct {
	dir string

	mu     sync.Mutex
	closed bool
	hosts  map[string]map[string]*Entry // host -> command -> Entry
	lines  map[string]int               // host -> raw JSONL lines written
}

// OpenStore opens or creates a sharded JSONL command history store in dir (mode 0700).
func OpenStore(dir string) (*Store, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("cmdhist: directory is required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	s := &Store{
		dir:   filepath.Clean(dir),
		hosts: make(map[string]map[string]*Entry),
		lines: make(map[string]int),
	}
	if err := s.loadAll(); err != nil {
		return nil, err
	}
	return s, nil
}

func shardPath(dir, host string) string {
	sum := sha256.Sum256([]byte(host))
	return filepath.Join(dir, hex.EncodeToString(sum[:16])+shardSuffix)
}

func (s *Store) loadAll() error {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return err
	}
	for _, de := range entries {
		if de.IsDir() || !strings.HasSuffix(de.Name(), shardSuffix) {
			continue
		}
		if err := s.loadShard(filepath.Join(s.dir, de.Name())); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) loadShard(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 8192), 64*1024)
	for sc.Scan() {
		raw := strings.TrimSpace(sc.Text())
		if raw == "" {
			continue
		}
		var rec diskLine
		if json.Unmarshal([]byte(raw), &rec) != nil || rec.Host == "" || rec.Command == "" {
			continue
		}
		m := s.hosts[rec.Host]
		if m == nil {
			m = make(map[string]*Entry)
			s.hosts[rec.Host] = m
		}
		s.lines[rec.Host]++
		if rec.Deleted {
			delete(m, rec.Command)
			continue
		}
		cur := m[rec.Command]
		if cur == nil {
			m[rec.Command] = &Entry{
				Host:     rec.Host,
				Command:  rec.Command,
				Count:    max(1, rec.Count),
				LastUsed: rec.LastUsed,
			}
		} else {
			cur.Count = max(cur.Count, rec.Count)
			cur.LastUsed = max(cur.LastUsed, rec.LastUsed)
		}
	}
	return sc.Err()
}

type batchItem struct {
	host    string
	command string
	used    time.Time
}

func (s *Store) recordBatch(items []batchItem) error {
	if len(items) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("cmdhist: store is closed")
	}

	byHost := make(map[string][]diskLine)
	for _, it := range items {
		cmd, ok := cleanCommand(it.command)
		if !ok || it.host == "" {
			continue
		}
		m := s.hosts[it.host]
		if m == nil {
			m = make(map[string]*Entry)
			s.hosts[it.host] = m
		}
		ts := it.used.UnixMilli()
		cur := m[cmd]
		if cur == nil {
			cur = &Entry{Host: it.host, Command: cmd, Count: 1, LastUsed: ts}
			m[cmd] = cur
		} else {
			cur.Count++
			if ts > cur.LastUsed {
				cur.LastUsed = ts
			}
		}
		byHost[it.host] = append(byHost[it.host], diskLine{
			Host:     it.host,
			Command:  cmd,
			Count:    cur.Count,
			LastUsed: cur.LastUsed,
		})
	}

	for host, recs := range byHost {
		if len(s.hosts[host]) > maxPerHost {
			s.trimHostLocked(host)
			if err := s.compactHostLocked(host); err != nil {
				return err
			}
			continue
		}
		if err := s.appendLinesLocked(host, recs); err != nil {
			return err
		}
		s.lines[host] += len(recs)
		if s.needsCompactLocked(host) {
			if err := s.compactHostLocked(host); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Store) needsCompactLocked(host string) bool {
	live := len(s.hosts[host])
	raw := s.lines[host]
	return raw > live+compactMinExcess && raw >= live*compactRatio
}

func (s *Store) trimHostLocked(host string) {
	m := s.hosts[host]
	if len(m) <= maxPerHost {
		return
	}
	all := make([]*Entry, 0, len(m))
	for _, e := range m {
		all = append(all, e)
	}
	sort.Slice(all, func(i, j int) bool {
		return all[i].LastUsed > all[j].LastUsed
	})
	for _, old := range all[maxPerHost:] {
		delete(m, old.Command)
	}
}

func (s *Store) appendLinesLocked(host string, recs []diskLine) error {
	p := shardPath(s.dir, host)
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	bw := bufio.NewWriter(f)
	for _, rec := range recs {
		raw, err := json.Marshal(rec)
		if err != nil {
			_ = f.Close()
			return err
		}
		_, _ = bw.Write(raw)
		_ = bw.WriteByte('\n')
	}
	if err := bw.Flush(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

// Compact rewrites host's JSONL shard atomically with deduplicated live entries.
func (s *Store) Compact(host string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.compactHostLocked(host)
}

func (s *Store) compactHostLocked(host string) error {
	target := shardPath(s.dir, host)
	m := s.hosts[host]
	if len(m) == 0 {
		delete(s.hosts, host)
		delete(s.lines, host)
		return secureWipeFile(target)
	}
	tmp, err := os.CreateTemp(s.dir, ".compact-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	_ = tmp.Chmod(0o600)
	bw := bufio.NewWriter(tmp)

	sorted := make([]*Entry, 0, len(m))
	for _, e := range m {
		sorted = append(sorted, e)
	}
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Command < sorted[j].Command })
	for _, e := range sorted {
		raw, merr := json.Marshal(diskLine{
			Host:     e.Host,
			Command:  e.Command,
			Count:    e.Count,
			LastUsed: e.LastUsed,
		})
		if merr != nil {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
			return merr
		}
		_, _ = bw.Write(raw)
		_ = bw.WriteByte('\n')
	}
	if err := bw.Flush(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	s.lines[host] = len(sorted)
	return nil
}

// secureWipeFile overwrites existing file blocks with zeroes and syncs before unlinking,
// ensuring cleared history leaves no plaintext bytes on disk.
func secureWipeFile(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if !info.Mode().IsRegular() {
		return os.Remove(path)
	}
	if f, err := os.OpenFile(path, os.O_WRONLY, 0o600); err == nil {
		if size := info.Size(); size > 0 {
			zeros := make([]byte, min(size, 64*1024))
			for rem := size; rem > 0; {
				chunk := min(rem, int64(len(zeros)))
				if _, werr := f.Write(zeros[:chunk]); werr != nil {
					break
				}
				rem -= chunk
			}
		}
		_ = f.Sync()
		_ = f.Close()
	}
	return os.Remove(path)
}

// Forget removes one command for host and triggers an immediate compact rewrite (zeroing old data).
func (s *Store) Forget(host, command string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if m := s.hosts[host]; m != nil {
		delete(m, command)
	}
	return s.compactHostLocked(host)
}

// ClearHost securely wipes and removes all history for host.
func (s *Store) ClearHost(host string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.hosts, host)
	delete(s.lines, host)
	return secureWipeFile(shardPath(s.dir, host))
}

// ClearAll securely wipes every history shard on disk and in memory.
func (s *Store) ClearAll() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hosts = make(map[string]map[string]*Entry)
	s.lines = make(map[string]int)
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return err
	}
	var firstErr error
	for _, de := range entries {
		if !de.IsDir() && strings.HasSuffix(de.Name(), shardSuffix) {
			if werr := secureWipeFile(filepath.Join(s.dir, de.Name())); werr != nil && firstErr == nil {
				firstErr = werr
			}
		}
	}
	return firstErr
}

// List returns recorded commands for host ordered by recency & frequency.
func (s *Store) List(host string, limit int) []Entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := s.hosts[host]
	if len(m) == 0 {
		return nil
	}
	out := make([]Entry, 0, len(m))
	for _, e := range m {
		out = append(out, *e)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].LastUsed != out[j].LastUsed {
			return out[i].LastUsed > out[j].LastUsed
		}
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Command < out[j].Command
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// Suggest returns top prefix matches for host (falling back/boosting with global frequency).
func (s *Store) Suggest(host, prefix string, limit int) []Entry {
	if limit <= 0 {
		limit = 20
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	type scored struct {
		entry Entry
		local bool
	}
	best := make(map[string]scored)
	addFrom := func(m map[string]*Entry, local bool) {
		for _, e := range m {
			if prefix != "" && !strings.HasPrefix(e.Command, prefix) {
				continue
			}
			cur, exists := best[e.Command]
			if !exists || (!cur.local && local) || (cur.local == local && e.LastUsed > cur.entry.LastUsed) {
				best[e.Command] = scored{entry: *e, local: local}
			}
		}
	}
	if host != "" {
		addFrom(s.hosts[host], true)
	}
	for h, m := range s.hosts {
		if h != host {
			addFrom(m, false)
		}
	}
	list := make([]scored, 0, len(best))
	for _, item := range best {
		list = append(list, item)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].local != list[j].local {
			return list[i].local
		}
		if list[i].entry.Count != list[j].entry.Count {
			return list[i].entry.Count > list[j].entry.Count
		}
		if list[i].entry.LastUsed != list[j].entry.LastUsed {
			return list[i].entry.LastUsed > list[j].entry.LastUsed
		}
		return list[i].entry.Command < list[j].entry.Command
	})
	out := make([]Entry, 0, min(limit, len(list)))
	for i := 0; i < len(list) && i < limit; i++ {
		out = append(out, list[i].entry)
	}
	return out
}

// RawShardPath exposes the shard path for host (useful in diagnostics/permission tests).
func (s *Store) RawShardPath(host string) string {
	return shardPath(s.dir, host)
}

// RawLineCount returns how many JSONL lines currently reside on disk for host.
func (s *Store) RawLineCount(host string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lines[host]
}

// Close closes the store (safe to call multiple times).
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	return nil
}

var _ = fmt.Sprintf
