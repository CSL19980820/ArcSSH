package sshclient

import (
	"bytes"
	"context"
	"io"
	"net/url"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	cwdVerifyDebounce = 80 * time.Millisecond
	cwdVerifyTimeout  = 800 * time.Millisecond
	pendingCdTTL      = 5 * time.Second
)

const (
	ansiNormal uint8 = iota
	ansiEsc
	ansiCSI
	ansiOSC
	ansiOSCEsc
	ansiCharset
)

// cwdTracker performs zero-pollution, multi-strategy working directory detection
// on raw PTY output and input without injecting commands into the user's shell.
type cwdTracker struct {
	shell *Shell

	// Parser state (protected by ptyOutput.mu; fixed arrays avoid heap allocs on hot paths).
	state       uint8
	altScreen   bool
	csiBuf      [64]byte
	csiLen      int
	oscBuf      [512]byte
	oscLen      int
	oscOverflow bool
	lineBuf     [512]byte
	lineLen     int

	// Pending cd/pushd command inferred from user input (protected by cdMu).
	cdMu           sync.Mutex
	hasPending     atomic.Bool
	pendingCd      string
	pendingCdAt    time.Time
	cdFailed       bool
	deferredTilde  string
	inAltScreenBit atomic.Bool

	// Debounced single-flight SFTP Stat verification (protected by verifyMu).
	verifyDir     func(ctx context.Context, candidate string) bool
	verifyDelay   time.Duration
	verifyMu      sync.Mutex
	verifyTimer   *time.Timer
	verifyPending []string
	verifyEpoch   uint64
	verifyRunning bool
	verifyClosed  bool
	verifyWg      sync.WaitGroup
}

func (t *cwdTracker) isAltScreen() bool {
	return t.inAltScreenBit.Load()
}

func (t *cwdTracker) setAltScreen(v bool) {
	if t.altScreen == v {
		return
	}
	t.altScreen = v
	t.inAltScreenBit.Store(v)
	if v {
		t.cdMu.Lock()
		t.pendingCd = ""
		t.cdFailed = false
		t.hasPending.Store(false)
		t.cdMu.Unlock()
		t.lineLen = 0
	}
}

func (t *cwdTracker) onHomeDirReady(home string) {
	if home == "" {
		return
	}
	t.cdMu.Lock()
	deferred := t.deferredTilde
	t.deferredTilde = ""
	t.cdMu.Unlock()
	if deferred != "" {
		if expanded, ok := expandHomePath(deferred, home); ok {
			t.proposeCandidates([]string{expanded})
		}
	}
}

func (t *cwdTracker) recordCdCommand(line string) {
	if t.isAltScreen() {
		return
	}
	arg, isBare, ok := parseCdCommand(line)
	if !ok {
		return
	}
	cur, prev, home := t.shell.cwdState()
	candidate, ok := resolveCdTarget(arg, isBare, cur, prev, home)
	if !ok {
		return
	}
	t.cdMu.Lock()
	t.pendingCd = candidate
	t.pendingCdAt = time.Now()
	t.cdFailed = false
	t.hasPending.Store(true)
	t.cdMu.Unlock()
}

func (t *cwdTracker) observe(p *ptyOutput, data []byte) {
	if len(data) == 0 {
		return
	}

	// Fast path: plain text with no ESC byte and parser in normal state.
	if t.state == ansiNormal && bytes.IndexByte(data, 0x1b) < 0 {
		t.observePlainFast(p, data)
		return
	}

	for _, b := range data {
		switch t.state {
		case ansiNormal:
			switch b {
			case 0x1b:
				t.state = ansiEsc
			case '\n':
				t.checkLineForCdError()
				t.lineLen = 0
			case '\r':
				t.lineLen = 0
			case '\b':
				if t.lineLen > 0 {
					t.lineLen--
				}
			default:
				if b >= 0x20 && b != 0x7f && t.lineLen < len(t.lineBuf) {
					t.lineBuf[t.lineLen] = b
					t.lineLen++
				}
			}
		case ansiEsc:
			switch b {
			case '[':
				t.state = ansiCSI
				t.csiLen = 0
			case ']':
				t.state = ansiOSC
				t.oscLen = 0
				t.oscOverflow = false
			case '(', ')', '*', '+':
				t.state = ansiCharset
			default:
				t.state = ansiNormal
			}
		case ansiCharset:
			t.state = ansiNormal
		case ansiCSI:
			if b >= 0x40 && b <= 0x7e {
				t.handleCSI(t.csiBuf[:t.csiLen], b)
				t.state = ansiNormal
			} else if t.csiLen < len(t.csiBuf) {
				t.csiBuf[t.csiLen] = b
				t.csiLen++
			}
		case ansiOSC:
			switch b {
			case 0x07:
				if !t.oscOverflow {
					t.handleOSC(p, t.oscBuf[:t.oscLen])
				}
				t.state = ansiNormal
			case 0x1b:
				t.state = ansiOSCEsc
			default:
				if t.oscLen < len(t.oscBuf) {
					t.oscBuf[t.oscLen] = b
					t.oscLen++
				} else {
					t.oscOverflow = true
				}
			}
		case ansiOSCEsc:
			if !t.oscOverflow {
				t.handleOSC(p, t.oscBuf[:t.oscLen])
			}
			if b == '\\' {
				t.state = ansiNormal
				continue
			}
			// Non-ST ESC: treat byte as following a fresh ESC.
			switch b {
			case '[':
				t.state = ansiCSI
				t.csiLen = 0
			case ']':
				t.state = ansiOSC
				t.oscLen = 0
				t.oscOverflow = false
			default:
				t.state = ansiNormal
			}
		}
	}

	if !t.altScreen && t.state == ansiNormal && t.lineLen > 0 {
		t.analyzePromptLine(t.lineBuf[:t.lineLen])
	}
}

func (t *cwdTracker) observePlainFast(p *ptyOutput, data []byte) {
	if data[len(data)-1] == '\n' {
		if t.hasActivePendingCd() {
			t.scanChunkForCdError(data)
		}
		t.lineLen = 0
		return
	}
	if t.altScreen {
		return
	}
	start := 0
	if nl := bytes.LastIndexByte(data, '\n'); nl >= 0 {
		if t.hasActivePendingCd() {
			t.scanChunkForCdError(data[:nl])
		}
		t.lineLen = 0
		start = nl + 1
	}
	for _, b := range data[start:] {
		switch b {
		case '\r':
			t.lineLen = 0
		case '\b':
			if t.lineLen > 0 {
				t.lineLen--
			}
		default:
			if b >= 0x20 && b != 0x7f && t.lineLen < len(t.lineBuf) {
				t.lineBuf[t.lineLen] = b
				t.lineLen++
			}
		}
	}
	if t.lineLen > 0 {
		t.analyzePromptLine(t.lineBuf[:t.lineLen])
	}
	_ = p
}

func (t *cwdTracker) hasActivePendingCd() bool {
	return t.hasPending.Load()
}

func (t *cwdTracker) checkLineForCdError() {
	if t.lineLen == 0 || !t.hasActivePendingCd() {
		return
	}
	t.scanChunkForCdError(t.lineBuf[:t.lineLen])
}

func (t *cwdTracker) scanChunkForCdError(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	for _, marker := range cdErrorMarkers {
		if bytes.Contains(chunk, marker) {
			t.cdMu.Lock()
			t.cdFailed = true
			t.hasPending.Store(false)
			t.cdMu.Unlock()
			return
		}
	}
}

var cdErrorMarkers = [...][]byte{
	[]byte("No such file"),
	[]byte("No such directory"),
	[]byte("Not a directory"),
	[]byte("not a directory"),
	[]byte("Permission denied"),
	[]byte("can't cd to"),
	[]byte("no such file or directory"),
}

func (t *cwdTracker) handleCSI(params []byte, final byte) {
	if (final != 'h' && final != 'l') || len(params) < 2 || params[0] != '?' {
		return
	}
	num := 0
	hasDigit := false
	for i := 1; i <= len(params); i++ {
		if i < len(params) && params[i] >= '0' && params[i] <= '9' {
			num = num*10 + int(params[i]-'0')
			hasDigit = true
			continue
		}
		if hasDigit && (num == 47 || num == 1047 || num == 1049) {
			t.setAltScreen(final == 'h')
		}
		num = 0
		hasDigit = false
	}
}

func (t *cwdTracker) handleOSC(p *ptyOutput, osc []byte) {
	// Strategy A1: native OSC 7 (authoritative, zero extra SFTP round-trip).
	if bytes.HasPrefix(osc, osc7BodyPrefix) {
		u, err := url.Parse(string(osc[len(osc7BodyPrefix):]))
		if err == nil && u.Scheme == "file" && strings.HasPrefix(u.Path, "/") {
			clean := path.Clean(u.Path)
			t.clearPendingCd()
			t.shell.setCwd(clean)
			p.scheduleCwd(clean)
		}
		return
	}

	if t.altScreen {
		return
	}

	// Strategy A2: OSC 0 / OSC 2 window title (e.g. "root@VM-0-8-debian: ~/backups").
	if bytes.HasPrefix(osc, osc0BodyPrefix) || bytes.HasPrefix(osc, osc2BodyPrefix) {
		rawTitle := strings.TrimSpace(string(osc[2:]))
		if candidate, ok := extractPathFromTitle(rawTitle); ok {
			t.submitParsedPath(candidate)
		}
	}
}

var (
	osc7BodyPrefix = []byte("7;")
	osc0BodyPrefix = []byte("0;")
	osc2BodyPrefix = []byte("2;")
)

func extractPathFromTitle(title string) (string, bool) {
	if title == "" || len(title) > 256 {
		return "", false
	}
	// Format "user@host: ~/backups" or "user@host:/etc/nginx".
	if idx := strings.LastIndexByte(title, ':'); idx >= 0 {
		left := strings.TrimSpace(title[:idx])
		right := strings.TrimSpace(title[idx+1:])
		if !strings.Contains(left, "/") && isExplicitPathToken(right) {
			return right, true
		}
	}
	if isExplicitPathToken(title) {
		return title, true
	}
	return "", false
}

func isExplicitPathToken(s string) bool {
	if s == "" {
		return false
	}
	if s == "~" || s == "/" {
		return true
	}
	return strings.HasPrefix(s, "~/") || strings.HasPrefix(s, "/")
}

func (t *cwdTracker) analyzePromptLine(raw []byte) {
	trimmed := trimRightSpaces(raw)
	if len(trimmed) == 0 || len(trimmed) > 256 {
		return
	}
	body, ok := stripPromptSigil(trimmed)
	if !ok {
		return
	}

	fullPath, shortName := parsePromptBody(body)
	if fullPath != "" {
		t.submitParsedPath(fullPath)
		return
	}

	cur, _, home := t.shell.cwdState()
	pending, failed := t.takePendingCd()

	if shortName != "" {
		// Strategy B + C cross-validation for CentOS/Rocky short basename prompts like "[root@node1 nginx]#".
		if pending != "" && !failed && path.Base(pending) == shortName {
			t.proposeCandidates([]string{pending})
			return
		}
		if cur != "" && path.Base(cur) == shortName {
			return
		}
		var candidates []string
		if cur != "" {
			candidates = append(candidates, path.Join(cur, shortName))
			parent := path.Dir(cur)
			if path.Base(parent) == shortName {
				candidates = append(candidates, parent)
			} else if parent != "/" {
				candidates = append(candidates, path.Join(parent, shortName))
			}
		}
		if home != "" && path.Base(home) == shortName {
			candidates = append(candidates, home)
		}
		if len(candidates) > 0 {
			t.proposeCandidates(candidates)
		}
		return
	}

	// Minimal prompt (e.g. "# " or "bash-5.1$ "): verify non-failed pending cd via SFTP Stat.
	if pending != "" && !failed {
		t.proposeCandidates([]string{pending})
	}
}

func trimRightSpaces(b []byte) []byte {
	end := len(b)
	for end > 0 && (b[end-1] == ' ' || b[end-1] == '\t') {
		end--
	}
	return b[:end]
}

func stripPromptSigil(b []byte) (string, bool) {
	if len(b) == 0 {
		return "", false
	}
	last := b[len(b)-1]
	switch last {
	case '#', '$', '%', '>':
		return strings.TrimSpace(string(b[:len(b)-1])), true
	}
	// UTF-8 prompt sigils: ❯ (E2 9D AF), » (C2 BB), ➜ (E2 9E 9C).
	for _, sigil := range utf8PromptSigils {
		if bytes.HasSuffix(b, sigil) {
			return strings.TrimSpace(string(b[:len(b)-len(sigil)])), true
		}
	}
	return "", false
}

var utf8PromptSigils = [...][]byte{
	[]byte("❯"),
	[]byte("»"),
	[]byte("➜"),
}

// parsePromptBody extracts either a full/tilde path (e.g. "~/backups", "/var/log")
// or a short basename (e.g. "nginx" from "[root@node1 nginx]").
func parsePromptBody(body string) (fullPath string, shortName string) {
	if body == "" {
		return "", ""
	}

	// 1. Bracketed CentOS / RHEL / Rocky prompt: "[root@node1 nginx]" or "[ops@web /etc/nginx]".
	if strings.HasSuffix(body, "]") {
		if open := strings.LastIndexByte(body, '['); open >= 0 {
			inner := strings.TrimSpace(body[open+1 : len(body)-1])
			if sp := strings.LastIndexByte(inner, ' '); sp > 0 {
				left := strings.TrimSpace(inner[:sp])
				right := strings.TrimSpace(inner[sp+1:])
				if strings.Contains(left, "@") {
					if isExplicitPathToken(right) {
						return right, ""
					}
					if isValidBasename(right) {
						return "", right
					}
				}
			}
		}
	}

	// 2. Colon-separated Debian / Ubuntu / Alpine prompt: "root@VM-0-8-debian:~/backups".
	if colon := strings.LastIndexByte(body, ':'); colon > 0 {
		left := strings.TrimSpace(body[:colon])
		right := strings.TrimSpace(body[colon+1:])
		if hasPromptUserHost(left) && isExplicitPathToken(right) && !strings.ContainsAny(right, "\r\n\t") {
			return right, ""
		}
	}

	// 3. Space-separated zsh / fish / starship prompt: "user@host ~/my backups" or "~/proj".
	if isExplicitPathToken(body) {
		return body, ""
	}
	for i := 0; i < len(body); {
		for i < len(body) && body[i] == ' ' {
			i++
		}
		start := i
		for i < len(body) && body[i] != ' ' {
			i++
		}
		tok := body[start:i]
		if hasPromptUserHost(tok) && i < len(body) {
			right := strings.TrimSpace(body[i+1:])
			if isExplicitPathToken(right) {
				return right, ""
			}
		}
	}

	return "", ""
}

func hasPromptUserHost(left string) bool {
	if !strings.Contains(left, "@") {
		return false
	}
	// Pick the token containing '@' (allows optional "(venv) " prefix before user@host).
	token := left
	if sp := strings.LastIndexByte(left, ' '); sp >= 0 {
		token = left[sp+1:]
	}
	at := strings.IndexByte(token, '@')
	return at > 0 && at < len(token)-1 && !strings.ContainsAny(token, "/\\")
}

func isValidBasename(s string) bool {
	if s == "" || s == "." || s == ".." || len(s) > 128 {
		return false
	}
	return !strings.ContainsAny(s, "/\\ \t\r\n:")
}

func expandHomePath(raw, homeDir string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	if strings.HasPrefix(raw, "/") {
		return path.Clean(raw), true
	}
	if raw == "~" {
		if homeDir == "" {
			return "", false
		}
		return path.Clean(homeDir), true
	}
	if strings.HasPrefix(raw, "~/") {
		if homeDir == "" {
			return "", false
		}
		return path.Clean(path.Join(homeDir, raw[2:])), true
	}
	return "", false
}

func (t *cwdTracker) submitParsedPath(raw string) {
	_, _, home := t.shell.cwdState()
	if strings.HasPrefix(raw, "~") && home == "" {
		t.cdMu.Lock()
		t.deferredTilde = raw
		t.cdMu.Unlock()
		return
	}
	abs, ok := expandHomePath(raw, home)
	if !ok {
		return
	}
	t.clearPendingCd()
	t.proposeCandidates([]string{abs})
}

func (t *cwdTracker) clearPendingCd() {
	if !t.hasPending.Load() {
		return
	}
	t.cdMu.Lock()
	t.pendingCd = ""
	t.cdFailed = false
	t.hasPending.Store(false)
	t.cdMu.Unlock()
}

func (t *cwdTracker) takePendingCd() (string, bool) {
	t.cdMu.Lock()
	defer t.cdMu.Unlock()
	if t.pendingCd == "" {
		t.hasPending.Store(false)
		return "", false
	}
	if time.Since(t.pendingCdAt) > pendingCdTTL {
		t.pendingCd = ""
		t.cdFailed = false
		t.hasPending.Store(false)
		return "", false
	}
	p, failed := t.pendingCd, t.cdFailed
	t.pendingCd = ""
	t.cdFailed = false
	t.hasPending.Store(false)
	return p, failed
}

func (t *cwdTracker) proposeCandidates(candidates []string) {
	if len(candidates) == 0 || t.verifyDir == nil {
		return
	}
	cur, _, _ := t.shell.cwdState()
	filtered := make([]string, 0, len(candidates))
	for _, c := range candidates {
		clean := path.Clean(c)
		if !strings.HasPrefix(clean, "/") {
			continue
		}
		if clean == cur {
			return
		}
		filtered = append(filtered, clean)
	}
	if len(filtered) == 0 {
		return
	}

	delay := t.verifyDelay
	if delay <= 0 {
		delay = cwdVerifyDebounce
	}

	t.verifyMu.Lock()
	defer t.verifyMu.Unlock()
	if t.verifyClosed {
		return
	}
	t.verifyPending = filtered
	t.verifyEpoch++
	if t.verifyTimer != nil {
		t.verifyTimer.Reset(delay)
		return
	}
	t.verifyTimer = time.AfterFunc(delay, t.triggerVerify)
}

func (t *cwdTracker) triggerVerify() {
	t.verifyMu.Lock()
	if t.verifyClosed || t.verifyRunning || len(t.verifyPending) == 0 {
		t.verifyMu.Unlock()
		return
	}
	t.verifyRunning = true
	t.verifyWg.Add(1)
	t.verifyMu.Unlock()

	go t.runVerifyLoop()
}

func (t *cwdTracker) runVerifyLoop() {
	defer t.verifyWg.Done()
	for {
		t.verifyMu.Lock()
		if t.verifyClosed || len(t.verifyPending) == 0 {
			t.verifyRunning = false
			t.verifyMu.Unlock()
			return
		}
		candidates := t.verifyPending
		epoch := t.verifyEpoch
		t.verifyPending = nil
		t.verifyMu.Unlock()

		var verified string
		for _, candidate := range candidates {
			baseCtx := context.Background()
			if t.shell.ctx != nil {
				baseCtx = t.shell.ctx
			}
			ctx, cancel := context.WithTimeout(baseCtx, cwdVerifyTimeout)
			ok := t.verifyDir(ctx, candidate)
			cancel()
			if ok {
				verified = candidate
				break
			}
		}

		t.verifyMu.Lock()
		stale := t.verifyClosed || t.verifyEpoch != epoch
		t.verifyMu.Unlock()
		if !stale && verified != "" {
			if t.shell.setCwd(verified) && t.shell.outPipe != nil {
				t.shell.outPipe.scheduleCwd(verified)
			}
		}
	}
}

func (t *cwdTracker) close() {
	t.verifyMu.Lock()
	t.verifyClosed = true
	t.verifyPending = nil
	if t.verifyTimer != nil {
		t.verifyTimer.Stop()
	}
	t.verifyMu.Unlock()
	t.verifyWg.Wait()
}

// trackedInput observes typed cd/pushd lines without modifying PTY bytes.
type trackedInput struct {
	writer  io.Writer
	tracker *cwdTracker
	mu      sync.Mutex
	buf     []byte
	tainted bool
	escSkip int
}

func newTrackedInput(w io.Writer, tracker *cwdTracker) *trackedInput {
	return &trackedInput{
		writer:  w,
		tracker: tracker,
		buf:     make([]byte, 0, 128),
	}
}

func (w *trackedInput) Write(p []byte) (int, error) {
	w.observe(p)
	return w.writer.Write(p)
}

func (w *trackedInput) observe(p []byte) {
	if w.tracker == nil || len(p) == 0 {
		return
	}
	if w.tracker.isAltScreen() {
		w.mu.Lock()
		w.buf = w.buf[:0]
		w.tainted = false
		w.escSkip = 0
		w.mu.Unlock()
		return
	}

	w.mu.Lock()
	var completed []string
	for _, b := range p {
		if w.escSkip > 0 {
			w.escSkip--
			continue
		}
		switch b {
		case 0x1b:
			// Arrow keys / history navigation / bracketed paste editing: mark line tainted.
			w.tainted = true
			w.escSkip = 2
		case 0x03, 0x04, 0x15, 0x17: // Ctrl+C, Ctrl+D, Ctrl+U, Ctrl+W
			w.buf = w.buf[:0]
			w.tainted = false
		case 0x08, 0x7f: // Backspace / DEL
			if len(w.buf) > 0 {
				w.buf = w.buf[:len(w.buf)-1]
			}
		case '\r', '\n':
			if !w.tainted && len(w.buf) > 0 {
				completed = append(completed, string(w.buf))
			}
			w.buf = w.buf[:0]
			w.tainted = false
		default:
			if b >= 0x20 {
				if len(w.buf) < 1024 {
					w.buf = append(w.buf, b)
				} else {
					w.tainted = true
				}
			}
		}
	}
	w.mu.Unlock()

	for _, line := range completed {
		w.tracker.recordCdCommand(line)
	}
}

// parseCdCommand extracts the target argument of a simple cd/pushd command.
func parseCdCommand(raw string) (arg string, isBare bool, ok bool) {
	line := strings.TrimSpace(raw)
	if line == "" {
		return "", false, false
	}
	// Strip chained trailing commands (e.g. "cd backups && ls" or "cd /var/log; ls").
	line = cutFirstCommandSegment(line)
	tokens, ok := splitShellWords(line)
	if !ok || len(tokens) == 0 {
		return "", false, false
	}
	verb := tokens[0]
	if verb != "cd" && verb != "pushd" {
		return "", false, false
	}
	idx := 1
	for idx < len(tokens) {
		tok := tokens[idx]
		if tok == "--" {
			idx++
			break
		}
		if tok == "-L" || tok == "-P" || tok == "-e" || tok == "-@" {
			idx++
			continue
		}
		break
	}
	if idx >= len(tokens) {
		return "", true, verb == "cd"
	}
	if idx+1 < len(tokens) {
		return "", false, false
	}
	target := tokens[idx]
	if strings.ContainsAny(target, "$`*?[<>|") {
		return "", false, false
	}
	return target, false, true
}

func cutFirstCommandSegment(line string) string {
	var inSingle, inDouble, escaped bool
	for i := 0; i < len(line); i++ {
		c := line[i]
		if escaped {
			escaped = false
			continue
		}
		if c == '\\' && !inSingle {
			escaped = true
			continue
		}
		if c == '\'' && !inDouble {
			inSingle = !inSingle
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
			continue
		}
		if !inSingle && !inDouble {
			if c == ';' || c == '|' || (c == '&' && i+1 < len(line) && line[i+1] == '&') {
				return strings.TrimSpace(line[:i])
			}
		}
	}
	return line
}

func splitShellWords(line string) ([]string, bool) {
	var words []string
	var cur strings.Builder
	var inSingle, inDouble, escaped, hasWord bool

	for i := 0; i < len(line); i++ {
		c := line[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			hasWord = true
			continue
		}
		if c == '\\' && !inSingle {
			escaped = true
			continue
		}
		if c == '\'' && !inDouble {
			inSingle = !inSingle
			hasWord = true
			continue
		}
		if c == '"' && !inSingle {
			inDouble = !inDouble
			hasWord = true
			continue
		}
		if !inSingle && !inDouble && (c == ' ' || c == '\t') {
			if hasWord {
				words = append(words, cur.String())
				cur.Reset()
				hasWord = false
			}
			continue
		}
		cur.WriteByte(c)
		hasWord = true
	}
	if inSingle || inDouble || escaped {
		return nil, false
	}
	if hasWord {
		words = append(words, cur.String())
	}
	return words, true
}

func resolveCdTarget(arg string, isBare bool, curCwd, prevCwd, homeDir string) (string, bool) {
	if isBare || arg == "~" {
		if homeDir == "" {
			return "", false
		}
		return path.Clean(homeDir), true
	}
	if arg == "-" {
		if prevCwd == "" {
			return "", false
		}
		return path.Clean(prevCwd), true
	}
	if strings.HasPrefix(arg, "~/") {
		if homeDir == "" {
			return "", false
		}
		return path.Clean(path.Join(homeDir, arg[2:])), true
	}
	if strings.HasPrefix(arg, "/") {
		return path.Clean(arg), true
	}
	base := curCwd
	if base == "" {
		base = homeDir
	}
	if base == "" {
		return "", false
	}
	return path.Clean(path.Join(base, arg)), true
}
