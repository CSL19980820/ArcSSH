// Package diag provides a 400-line bounded ring log buffer, longest-first two-stage
// redaction for hostnames/IPs/usernames/proxies/keys/home paths/tokens, and
// plaintext diagnostic report export combined with the latest crash log.
package diag

import (
	"arcssh/internal/crashlog"
	"arcssh/internal/model"
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultMaxLines is the bounded ring buffer capacity (400 lines).
	DefaultMaxLines = 400
	DefaultMaxBytes = 256 << 10
)

// Log maintains a thread-safe bounded ring buffer of the latest log lines.
type Log struct {
	mu       sync.Mutex
	lines    []string
	partial  []byte
	bytes    int
	maxLines int
	maxBytes int
}

// NewLog creates a ring buffer retaining at most maxLines lines and about maxBytes bytes.
func NewLog(maxLines, maxBytes int) *Log {
	if maxLines <= 0 {
		maxLines = DefaultMaxLines
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	return &Log{maxLines: maxLines, maxBytes: maxBytes}
}

// NewDefaultLog creates the standard 400-line ring buffer.
func NewDefaultLog() *Log {
	return NewLog(DefaultMaxLines, DefaultMaxBytes)
}

func (l *Log) Write(p []byte) (int, error) {
	if l == nil {
		return len(p), nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	data := append(l.partial, p...)
	for {
		end := bytes.IndexByte(data, '\n')
		if end < 0 {
			break
		}
		l.add(strings.TrimRight(string(data[:end]), "\r"))
		data = data[end+1:]
	}
	if len(data) > 4096 {
		data = data[:4096]
	}
	l.partial = append(l.partial[:0], data...)
	return len(p), nil
}

func (l *Log) add(line string) {
	if len(line) > 2048 {
		line = line[:2048] + "…"
	}
	l.lines = append(l.lines, line)
	l.bytes += len(line)
	for len(l.lines) > l.maxLines || (l.bytes > l.maxBytes && len(l.lines) > 1) {
		l.bytes -= len(l.lines[0])
		l.lines = l.lines[1:]
	}
}

// Lines returns a chronological snapshot of the retained log lines.
func (l *Log) Lines() []string {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]string, len(l.lines))
	copy(out, l.lines)
	return out
}

type redactPair struct {
	secret string
	stand  string
}

// Redactor applies two-stage redaction:
//  1. Explicit host/IP/user/proxy/key replacements sorted longest-first
//  2. Home directory normalization (~) and pattern-based credential/token/address masking
type Redactor struct {
	mu      sync.Mutex
	pairs   []redactPair
	homeDir string
}

// NewRedactor creates a Redactor initialized with the current user's home directory.
func NewRedactor() *Redactor {
	home, _ := os.UserHomeDir()
	return &Redactor{homeDir: home}
}

// Hide registers a literal secret replacement, ordered longest-first.
// Values shorter than 3 characters are skipped to avoid corrupting generic text.
func (r *Redactor) Hide(secret, stand string) {
	secret = strings.TrimSpace(secret)
	if len(secret) < 3 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := range r.pairs {
		if r.pairs[i].secret == secret {
			r.pairs[i].stand = stand
			return
		}
	}
	r.pairs = append(r.pairs, redactPair{secret: secret, stand: stand})
	sort.SliceStable(r.pairs, func(i, j int) bool {
		return len(r.pairs[i].secret) > len(r.pairs[j].secret)
	})
}

func (r *Redactor) HideHost(host string)       { r.Hide(host, "<host>") }
func (r *Redactor) HideUser(user string)       { r.Hide(user, "<user>") }
func (r *Redactor) HideProxy(proxy string)     { r.Hide(proxy, "<proxy>") }
func (r *Redactor) HideKey(keyMaterial string) { r.Hide(keyMaterial, "<key>") }

var (
	privateKeyRe = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	urlCredsRe   = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)([^/\s:@]+):([^/\s@]+)@`)
	authHeaderRe = regexp.MustCompile(`(?i)\b(authorization|bearer)\s*[:=]\s*(bearer\s+)?\S+`)
	keyValueRe   = regexp.MustCompile(`(?i)\b(password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*\S+`)
	knownTokenRe = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b`)
	emailRe      = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	userAtRe     = regexp.MustCompile(`\b[A-Za-z0-9._-]+@(\[?[A-Za-z0-9.:-]+\]?)`)
	ipv4Re       = regexp.MustCompile(`\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b`)
	ipv6Re       = regexp.MustCompile(`(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,6})?::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,6})?`)
)

// Apply executes Stage 1 (longest-first explicit secrets) followed by Stage 2
// (home directory -> "~", credentials/keys/tokens/URLs/emails/IPv4/IPv6).
func (r *Redactor) Apply(text string) string {
	if text == "" {
		return ""
	}
	if r != nil {
		r.mu.Lock()
		pairs := append([]redactPair(nil), r.pairs...)
		home := r.homeDir
		r.mu.Unlock()
		for _, p := range pairs {
			text = strings.ReplaceAll(text, p.secret, p.stand)
		}
		if len(home) > 3 {
			text = strings.ReplaceAll(text, home, "~")
			alt := strings.ReplaceAll(home, `\`, "/")
			if alt != home {
				text = strings.ReplaceAll(text, alt, "~")
			}
		}
	}
	text = privateKeyRe.ReplaceAllString(text, "<private-key>")
	text = urlCredsRe.ReplaceAllString(text, "$1<user>:<hidden>@")
	text = authHeaderRe.ReplaceAllString(text, "$1=<hidden>")
	text = keyValueRe.ReplaceAllString(text, "$1=<hidden>")
	text = knownTokenRe.ReplaceAllString(text, "<token>")
	text = emailRe.ReplaceAllString(text, "<account>")
	text = userAtRe.ReplaceAllString(text, "<user>@$1")
	text = ipv4Re.ReplaceAllString(text, "<ip>")
	text = ipv6Re.ReplaceAllString(text, "<ip>")
	return text
}

// Report builds a structured plaintext diagnostic document with automatic redaction.
type Report struct {
	buf      bytes.Buffer
	redactor *Redactor
}

func NewReport(r *Redactor) *Report {
	if r == nil {
		r = NewRedactor()
	}
	return &Report{redactor: r}
}

func (rp *Report) Section(title string) {
	if rp.buf.Len() > 0 {
		rp.buf.WriteByte('\n')
	}
	fmt.Fprintf(&rp.buf, "== %s ==\n", title)
}

func (rp *Report) Field(key, val string) {
	fmt.Fprintf(&rp.buf, "%s: %s\n", key, rp.redactor.Apply(val))
}

func (rp *Report) Fact(key string, val any) {
	fmt.Fprintf(&rp.buf, "%s: %v\n", key, val)
}

func (rp *Report) Line(text string) {
	rp.buf.WriteString(rp.redactor.Apply(text))
	rp.buf.WriteByte('\n')
}

func (rp *Report) String() string { return rp.buf.String() }

// ExportOptions configures assembling and persisting a redacted diagnostic report.
type ExportOptions struct {
	OutputDir    string
	Build        model.BuildInfo
	Log          *Log
	Redactor     *Redactor
	CrashLogPath string
	ExtraFacts   map[string]string
}

// ExportResult holds both the rendered diagnostic content and its metadata descriptor.
type ExportResult struct {
	Content string
	Meta    model.DiagReportResult
}

// ExportReport assembles a redacted diagnostic report combining build metadata,
// up to 400 recent log lines, and the previous crash log (if present), writing it to OutputDir
// when specified.
func ExportReport(opts ExportOptions) (ExportResult, error) {
	red := opts.Redactor
	if red == nil {
		red = NewRedactor()
	}
	if opts.Build.DataDir != "" {
		red.Hide(opts.Build.DataDir, "<data-dir>")
	}
	rp := NewReport(red)
	var includes []string

	rp.Section("Build")
	rp.Fact("Version", opts.Build.Version)
	rp.Fact("Commit", opts.Build.Commit)
	rp.Fact("OS", opts.Build.OS+"/"+opts.Build.Arch)
	rp.Field("DataDirMode", opts.Build.DataDirMode)
	for k, v := range opts.ExtraFacts {
		rp.Field(k, v)
	}
	includes = append(includes, "build")

	if opts.Log != nil {
		lines := opts.Log.Lines()
		rp.Section(fmt.Sprintf("Recent Logs (%d lines)", len(lines)))
		for _, line := range lines {
			rp.Line(line)
		}
		includes = append(includes, "logs")
	}

	var warnings []string
	if opts.CrashLogPath != "" {
		crashBody, err := crashlog.ReadReport(opts.CrashLogPath)
		if err != nil {
			warnings = append(warnings, "crash log unreadable: "+err.Error())
		} else if strings.TrimSpace(crashBody) != "" {
			rp.Section("Previous Crash")
			for _, line := range strings.Split(strings.TrimRight(crashBody, "\r\n"), "\n") {
				rp.Line(line)
			}
			includes = append(includes, "crashlog")
		}
	}

	content := rp.String()
	now := time.Now().UTC()
	reportID := fmt.Sprintf("diag-%s", now.Format("20060102-150405"))
	fileName := reportID + ".txt"
	filePath := ""
	if opts.OutputDir != "" {
		if err := os.MkdirAll(opts.OutputDir, 0o700); err != nil {
			return ExportResult{}, err
		}
		filePath = filepath.Join(opts.OutputDir, fileName)
		if err := os.WriteFile(filePath, []byte(content), 0o600); err != nil {
			return ExportResult{}, err
		}
	}

	return ExportResult{
		Content: content,
		Meta: model.DiagReportResult{
			ReportID:  reportID,
			FilePath:  filePath,
			FileName:  fileName,
			Size:      int64(len(content)),
			CreatedAt: now.UnixMilli(),
			Version:   opts.Build.Version,
			Summary:   fmt.Sprintf("Exported %s (%d bytes)", strings.Join(includes, "+"), len(content)),
			Includes:  includes,
			Redacted:  true,
			Warnings:  warnings,
		},
	}, nil
}
