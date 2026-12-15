package piagent

import (
	"bytes"
	"strings"
	"sync"
)

const maxStderrTailBytes = 4096

type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(p) >= maxStderrTailBytes {
		t.buf = append(t.buf[:0], p[len(p)-maxStderrTailBytes:]...)
		return len(p), nil
	}
	over := len(t.buf) + len(p) - maxStderrTailBytes
	if over > 0 {
		copy(t.buf, t.buf[over:])
		t.buf = t.buf[:len(t.buf)-over]
	}
	t.buf = append(t.buf, p...)
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.buf) == 0 {
		return ""
	}
	raw := string(bytes.ToValidUTF8(t.buf, []byte{}))
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	raw = strings.ReplaceAll(raw, "\r", "\n")
	lines := strings.Split(raw, "\n")
	cleaned := make([]string, 0, len(lines))
	for _, line := range lines {
		s := strings.TrimSpace(line)
		if s != "" {
			cleaned = append(cleaned, s)
		}
	}
	if len(cleaned) == 0 {
		return ""
	}
	if len(cleaned) > 6 {
		cleaned = cleaned[len(cleaned)-6:]
	}
	summary := strings.Join(cleaned, " | ")
	if len(summary) > 360 {
		summary = summary[len(summary)-360:]
	}
	return summary
}
