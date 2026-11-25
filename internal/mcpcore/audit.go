package mcpcore

import (
	"arcssh/internal/model"
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"sync"
)

type Audit struct {
	Path string
	mu   sync.Mutex
}

func (a *Audit) Append(v model.McpAuditEntry) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	f, err := os.OpenFile(a.Path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	return errors.Join(json.NewEncoder(f).Encode(v), f.Close())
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
