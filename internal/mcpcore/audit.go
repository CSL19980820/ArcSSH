package mcpcore

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"sync"
	"time"
)

type Audit struct {
	Path string
	mu   sync.Mutex
}

func (a *Audit) Append(v model.McpAuditEntry) error {
	return a.AppendWithSecrets(v, nil)
}

func (a *Audit) AppendWithSecrets(v model.McpAuditEntry, knownSecrets []string) error {
	v.Command = RedactText(v.Command, knownSecrets)
	v.Summary = RedactText(v.Summary, knownSecrets)
	v.Error = RedactText(v.Error, knownSecrets)

	a.mu.Lock()
	defer a.mu.Unlock()
	f, err := os.OpenFile(a.Path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	return errors.Join(json.NewEncoder(f).Encode(v), f.Close())
}

func (a *Audit) Clear() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	err := os.Remove(a.Path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (a *Audit) Prune(retentionDays, maxEntries int) error {
	if retentionDays <= 0 && maxEntries <= 0 {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	f, err := os.Open(a.Path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var cutoff int64
	if retentionDays > 0 {
		cutoff = time.Now().Add(-time.Duration(retentionDays) * 24 * time.Hour).UnixMilli()
	}
	var kept []model.McpAuditEntry
	scan := bufio.NewScanner(f)
	scan.Buffer(make([]byte, 16*1024), 1<<20)
	for scan.Scan() {
		var v model.McpAuditEntry
		if json.Unmarshal(scan.Bytes(), &v) != nil {
			continue
		}
		if cutoff > 0 && v.Timestamp > 0 && v.Timestamp < cutoff {
			continue
		}
		kept = append(kept, v)
	}
	scanErr := scan.Err()
	closeErr := f.Close()
	if err := errors.Join(scanErr, closeErr); err != nil {
		return err
	}
	if maxEntries > 0 && len(kept) > maxEntries {
		kept = kept[len(kept)-maxEntries:]
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, item := range kept {
		if err := enc.Encode(item); err != nil {
			return err
		}
	}
	return store.WriteAtomic(a.Path, buf.Bytes())
}

func (a *Audit) List(limit int) ([]model.McpAuditEntry, error) {
	if limit <= 0 {
		limit = 100
	}
	limit = min(limit, 500)
	a.mu.Lock()
	defer a.mu.Unlock()
	rows := make([]model.McpAuditEntry, 0, limit)
	f, err := os.Open(a.Path)
	if errors.Is(err, os.ErrNotExist) {
		return rows, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	scan := bufio.NewScanner(f)
	scan.Buffer(make([]byte, 16*1024), 1<<20)
	count := 0
	for scan.Scan() {
		var v model.McpAuditEntry
		if err := json.Unmarshal(scan.Bytes(), &v); err != nil {
			return nil, err
		}
		if len(rows) < limit {
			rows = append(rows, v)
		} else {
			rows[count%limit] = v
		}
		count++
	}
	if err := scan.Err(); err != nil {
		return nil, err
	}
	if count > limit {
		offset := count % limit
		rows = append(slices.Clone(rows[offset:]), rows[:offset]...)
	}
	slices.Reverse(rows)
	return rows, nil
}
