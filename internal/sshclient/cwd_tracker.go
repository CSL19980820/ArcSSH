package sshclient

import (
	"arcssh/internal/monitor"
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
	cwdVerifyDebounce = 40 * time.Millisecond
	cwdVerifyTimeout  = 3 * time.Second
	pendingCdTTL      = 20 * time.Second
	maxRecentDirs     = 32
)

const (
	ansiNormal uint8 = iota
	ansiEsc
	ansiCSI
	ansiOSC
	ansiOSCEsc
	ansiCharset
)

const (
	inputNormal uint8 = iota
	inputEsc
	inputCSI
	inputSS3
)

// cwdTracker performs zero-pollution, multi-strategy working directory detection
// on raw PTY output and input without injecting commands into the user's shell.
type cwdTracker struct {
	shell *Shell

	// Parser state (protected by ptyOutput.mu; fixed arrays avoid heap allocs on hot paths).
	state             uint8
	altScreen         bool
	chunkHighProposed bool
	csiBuf            [64]byte
	csiLen            int
	oscBuf            [512]byte
	oscLen            int
	oscOverflow       bool
	lineBuf           [512]byte
	lineLen           int
	lineCursor        int

	// Pending cd/pushd command inferred from user input or echoed command line (protected by cdMu).
	cdMu               sync.Mutex
	hasPending         atomic.Bool
	hasExpectCdDash    atomic.Bool
	pendingCd          string
	pendingCdAt        time.Time
	cdFailed           bool
	expectCdDashOutput bool
	recentDirs         []string
	pathSeq            uint64
	deferredTilde      string
	deferredTildeSeq   uint64
	deferredDefaultDir string
	deferredPendingCd  string
	inAltScreenBit     atomic.Bool

	// Debounced single-flight SFTP Stat verification (protected by verifyMu).
	verifyDir          func(ctx context.Context, candidate string) bool
	verifyDelay        time.Duration
	verifyMu           sync.Mutex
	verifyTimer        *time.Timer
	verifyPending      []string
	verifyPendingHigh  bool
	verifyActive       []string
	verifyActiveHigh   bool
	lastHighVerified   string
	lastHighVerifiedAt time.Time
	verifyEpoch        uint64
	verifyRunning      bool
	verifyClosed       bool
	verifyWg           sync.WaitGroup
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
		t.expectCdDashOutput = false
		t.hasExpectCdDash.Store(false)
		t.hasPending.Store(false)
		t.cdMu.Unlock()
	}
	t.resetLine()
}

func (t *cwdTracker) noteExplicitPathTransitionLocked() {
	t.pathSeq++
	t.deferredTilde = ""
	t.deferredPendingCd = ""
}

func (t *cwdTracker) noteExplicitPathTransition() {
	t.cdMu.Lock()
	t.noteExplicitPathTransitionLocked()
	t.cdMu.Unlock()
}

func (t *cwdTracker) onCwdConfirmed(dir string) {
	t.rememberDir(dir)
	t.noteExplicitPathTransition()
}

func (t *cwdTracker) prepareDefaultRemoteDir(rawDir, homeDir string) {
	rawDir = strings.TrimSpace(rawDir)
	if rawDir == "" {
		return
	}
	if strings.HasPrefix(rawDir, "~") && homeDir == "" {
		t.cdMu.Lock()
		t.deferredDefaultDir = rawDir
		t.cdMu.Unlock()
		return
	}
	if abs, ok := expandHomePath(rawDir, homeDir); ok {
		t.rememberDir(abs)
	}
}

func (t *cwdTracker) markDefaultRemoteDirApplied(rawDir string) {
	rawDir = strings.TrimSpace(rawDir)
	if rawDir == "" {
		return
	}
	_, _, home := t.shell.cwdState()
	if strings.HasPrefix(rawDir, "~") && home == "" {
		t.cdMu.Lock()
		t.deferredDefaultDir = rawDir
		t.pathSeq++
		t.deferredTilde = ""
		if t.pendingCd == "" {
			t.deferredPendingCd = rawDir
		}
		t.cdMu.Unlock()
		return
	}
	if abs, ok := expandHomePath(rawDir, home); ok {
		t.rememberDir(abs)
		t.cdMu.Lock()
		t.noteExplicitPathTransitionLocked()
		if t.pendingCd == "" {
			t.pendingCd = abs
			t.pendingCdAt = time.Now()
			t.cdFailed = false
			t.expectCdDashOutput = false
			t.hasExpectCdDash.Store(false)
			t.hasPending.Store(true)
		}
		t.cdMu.Unlock()
	}
}

func (t *cwdTracker) hasActiveNonHomeTransition(home string) bool {
	t.cdMu.Lock()
	hasCd := t.pendingCd != "" && !t.cdFailed && time.Since(t.pendingCdAt) <= pendingCdTTL && t.pendingCd != home
	hasDefault := t.deferredDefaultDir != "" && t.deferredDefaultDir != "~"
	t.cdMu.Unlock()
	if hasCd || hasDefault {
		return true
	}
	t.verifyMu.Lock()
	hasVerify := containsNonTargetCandidate(t.verifyPending, home) || containsNonTargetCandidate(t.verifyActive, home)
	t.verifyMu.Unlock()
	return hasVerify
}

func containsNonTargetCandidate(cands []string, target string) bool {
	for _, c := range cands {
		if c != "" && c != target {
			return true
		}
	}
	return false
}

func (t *cwdTracker) hasPendingOrActiveVerify() bool {
	t.verifyMu.Lock()
	active := len(t.verifyPending) > 0 || len(t.verifyActive) > 0
	t.verifyMu.Unlock()
	return active
}

func (t *cwdTracker) onHomeDirReady(home string) {
	if home == "" {
		return
	}
	t.rememberDir(home)

	t.cdMu.Lock()
	deferred := t.deferredTilde
	deferredSeq := t.deferredTildeSeq
	curSeq := t.pathSeq
	defaultDir := t.deferredDefaultDir
	deferredCd := t.deferredPendingCd
	hasActivePending := t.pendingCd != "" && !t.cdFailed && time.Since(t.pendingCdAt) <= pendingCdTTL
	t.deferredTilde = ""
	t.deferredDefaultDir = ""
	t.deferredPendingCd = ""
	t.cdMu.Unlock()

	if defaultDir != "" {
		if expandedDefault, ok := expandHomePath(defaultDir, home); ok {
			t.rememberDir(expandedDefault)
		}
	}

	cur, _, _ := t.shell.cwdState()
	if !hasActivePending && deferredCd != "" {
		if expandedCd, ok := expandHomePath(deferredCd, home); ok && (cur == "" || cur == home) {
			t.cdMu.Lock()
			if t.pendingCd == "" {
				t.pendingCd = expandedCd
				t.pendingCdAt = time.Now()
				t.cdFailed = false
				t.expectCdDashOutput = false
				t.hasExpectCdDash.Store(false)
				t.hasPending.Store(true)
				hasActivePending = true
			}
			t.cdMu.Unlock()
		}
	}

	if deferred == "" {
		return
	}
	// Discard stale deferredTilde if a newer path transition occurred, shell already left initial state,
	// or a pending cd / verification is already active.
	if deferredSeq != curSeq || hasActivePending || t.hasPendingOrActiveVerify() {
		return
	}
	if cur != "" && cur != home {
		return
	}
	if expanded, ok := expandHomePath(deferred, home); ok {
		t.proposeCandidatesWithConfidence([]string{expanded}, true)
	}
}

func (t *cwdTracker) rememberDir(dir string) {
	clean := monitor.NormalizeRemotePath(dir)
	if clean == "" || !strings.HasPrefix(clean, "/") {
		return
	}
	t.cdMu.Lock()
	defer t.cdMu.Unlock()
	if len(t.recentDirs) > 0 && t.recentDirs[0] == clean {
		return
	}
	next := make([]string, 0, min(len(t.recentDirs)+1, maxRecentDirs))
	next = append(next, clean)
	for _, item := range t.recentDirs {
		if item != clean && len(next) < maxRecentDirs {
			next = append(next, item)
		}
	}
	t.recentDirs = next
}

func (t *cwdTracker) recentMatchingDirs(shortName, cur string) []string {
	if shortName == "" {
		return nil
	}
	t.cdMu.Lock()
	defer t.cdMu.Unlock()
	var matches []string
	for _, d := range t.recentDirs {
		if d != cur && path.Base(d) == shortName {
			matches = append(matches, d)
		}
	}
	return matches
}

func (t *cwdTracker) recordCdCommand(line string) {
	if t.isAltScreen() {
		return
	}
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return
	}
	winPaths := looksLikeWindowsCd(trimmed)
	segments := splitCommandChain(trimmed, winPaths)
	if len(segments) == 0 {
		return
	}

	cur, prev, home := t.shell.cwdState()
	simCur, simPrev := cur, prev
	var finalCandidate string
	var deferredCdArg string
	var needCdDashOutput bool

	for _, seg := range segments {
		if containsPipeOrLogicOr(seg, winPaths) {
			continue
		}
		arg, isBare, ok := parseCdCommand(seg)
		if !ok {
			continue
		}
		if arg == "-" && simPrev == "" {
			needCdDashOutput = true
			continue
		}
		candidate, ok := resolveCdTarget(arg, isBare, simCur, simPrev, home)
		if !ok {
			if home == "" && (isBare || arg == "~" || strings.HasPrefix(arg, "~/") || strings.HasPrefix(arg, "~\\")) {
				if isBare || arg == "~" {
					deferredCdArg = "~"
				} else {
					deferredCdArg = arg
				}
				finalCandidate = ""
				needCdDashOutput = false
			}
			continue
		}
		deferredCdArg = ""
		needCdDashOutput = false
		if simCur != "" && candidate != simCur {
			simPrev = simCur
		}
		simCur = candidate
		finalCandidate = candidate
	}

	if finalCandidate == "" && deferredCdArg == "" && !needCdDashOutput {
		return
	}

	t.cdMu.Lock()
	if finalCandidate != "" {
		t.noteExplicitPathTransitionLocked()
		t.pendingCd = finalCandidate
		t.pendingCdAt = time.Now()
		t.cdFailed = false
		t.expectCdDashOutput = false
		t.hasExpectCdDash.Store(false)
		t.hasPending.Store(true)
	} else if deferredCdArg != "" {
		t.pathSeq++
		t.deferredTilde = ""
		t.deferredPendingCd = deferredCdArg
		t.pendingCd = ""
		t.cdFailed = false
		t.expectCdDashOutput = false
		t.hasExpectCdDash.Store(false)
		t.hasPending.Store(false)
	} else {
		t.noteExplicitPathTransitionLocked()
		t.expectCdDashOutput = true
		t.hasExpectCdDash.Store(true)
	}
	t.cdMu.Unlock()
}

func (t *cwdTracker) resetLine() {
	t.lineLen = 0
	t.lineCursor = 0
}

func (t *cwdTracker) writeLineByte(b byte) {
	if b < 0x20 || b == 0x7f {
		return
	}
	if t.lineCursor < len(t.lineBuf) {
		for i := t.lineLen; i < t.lineCursor; i++ {
			t.lineBuf[i] = ' '
		}
		t.lineBuf[t.lineCursor] = b
		t.lineCursor++
		if t.lineCursor > t.lineLen {
			t.lineLen = t.lineCursor
		}
	}
}

func (t *cwdTracker) observe(p *ptyOutput, data []byte) {
	if len(data) == 0 {
		return
	}
	t.chunkHighProposed = false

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
				t.finishLine()
				t.resetLine()
			case '\r':
				t.lineCursor = 0
			case '\b':
				if t.lineCursor > 0 {
					t.lineCursor--
				}
			default:
				t.writeLineByte(b)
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
	if t.lineLen == 0 && !t.hasActivePendingCd() && !t.hasExpectCdDash.Load() && data[len(data)-1] == '\n' && !containsPromptSigil(data) {
		t.resetLine()
		return
	}
	for _, b := range data {
		switch b {
		case '\n':
			t.finishLine()
			t.resetLine()
		case '\r':
			t.lineCursor = 0
		case '\b':
			if t.lineCursor > 0 {
				t.lineCursor--
			}
		default:
			t.writeLineByte(b)
		}
	}
	if !t.altScreen && t.lineLen > 0 {
		t.analyzePromptLine(t.lineBuf[:t.lineLen])
	}
	_ = p
}

func containsPromptSigil(data []byte) bool {
	return bytes.IndexByte(data, '#') >= 0 ||
		bytes.IndexByte(data, '$') >= 0 ||
		bytes.IndexByte(data, '%') >= 0 ||
		bytes.IndexByte(data, '>') >= 0 ||
		bytes.Contains(data, []byte("❯")) ||
		bytes.Contains(data, []byte("»")) ||
		bytes.Contains(data, []byte("➜"))
}

func (t *cwdTracker) finishLine() {
	if t.lineLen == 0 {
		return
	}
	line := trimRightSpaces(t.lineBuf[:t.lineLen])
	if len(line) == 0 {
		return
	}
	if t.hasActivePendingCd() {
		if t.scanChunkForCdError(line) {
			return
		}
	}
	if t.altScreen {
		return
	}

	if t.hasExpectCdDash.Load() {
		t.cdMu.Lock()
		wantDash := t.expectCdDashOutput
		t.expectCdDashOutput = false
		t.hasExpectCdDash.Store(false)
		t.cdMu.Unlock()
		if wantDash {
			trimmed := strings.TrimSpace(string(line))
			if isExplicitPathToken(trimmed) && !strings.ContainsAny(trimmed, " \t\r\n") {
				_, _, home := t.shell.cwdState()
				if abs, ok := expandHomePath(trimmed, home); ok {
					t.cdMu.Lock()
					t.pendingCd = abs
					t.pendingCdAt = time.Now()
					t.cdFailed = false
					t.hasPending.Store(true)
					t.cdMu.Unlock()
					return
				}
			}
		}
	}

	if cmd, ok := extractCommandAfterPromptBytes(line); ok {
		t.recordCdCommand(cmd)
	}
}

func (t *cwdTracker) hasActivePendingCd() bool {
	return t.hasPending.Load()
}

func (t *cwdTracker) scanChunkForCdError(chunk []byte) bool {
	if len(chunk) == 0 {
		return false
	}
	for _, marker := range cdErrorMarkers {
		if bytes.Contains(chunk, marker) {
			t.cdMu.Lock()
			t.cdFailed = true
			t.expectCdDashOutput = false
			t.hasExpectCdDash.Store(false)
			t.hasPending.Store(false)
			t.cdMu.Unlock()
			return true
		}
	}
	return false
}

var cdErrorMarkers = [...][]byte{
	[]byte("No such file"),
	[]byte("No such directory"),
	[]byte("Not a directory"),
	[]byte("not a directory"),
	[]byte("Permission denied"),
	[]byte("can't cd to"),
	[]byte("no such file or directory"),
	[]byte("The system cannot find the path specified"),
	[]byte("The system cannot find the file specified"),
	[]byte("The directory name is invalid"),
	[]byte("Access is denied"),
	[]byte("Cannot find path"),
	[]byte("Cannot find drive"),
	[]byte("系统找不到指定的路径"),
	[]byte("系统找不到指定的文件"),
	[]byte("目录名称无效"),
	[]byte("拒绝访问"),
	[]byte("找不到路径"),
	[]byte("找不到驱动器"),
}

func (t *cwdTracker) handleCSI(params []byte, final byte) {
	if len(params) > 0 && params[0] == '?' {
		if final != 'h' && final != 'l' {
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
		return
	}
	if t.altScreen {
		return
	}

	n, hasParam := parseFirstCSIParam(params)
	switch final {
	case 'H', 'f': // CUP: Cursor Position
		t.resetLine()
	case 'K': // EL: Erase in Line
		mode := 0
		if hasParam {
			mode = n
		}
		switch mode {
		case 0:
			t.lineLen = t.lineCursor
		case 1:
			limit := min(t.lineCursor, len(t.lineBuf))
			for i := 0; i < limit; i++ {
				t.lineBuf[i] = ' '
			}
		case 2:
			t.resetLine()
		}
	case 'D': // CUB: Cursor Backward
		if !hasParam || n <= 0 {
			n = 1
		}
		t.lineCursor = max(0, t.lineCursor-n)
	case 'C': // CUF: Cursor Forward
		if !hasParam || n <= 0 {
			n = 1
		}
		next := min(len(t.lineBuf), t.lineCursor+n)
		for i := t.lineLen; i < next; i++ {
			t.lineBuf[i] = ' '
		}
		t.lineCursor = next
		if t.lineCursor > t.lineLen {
			t.lineLen = t.lineCursor
		}
	case 'G': // CHA: Cursor Horizontal Absolute (1-based)
		if !hasParam || n <= 0 {
			n = 1
		}
		next := min(len(t.lineBuf), max(0, n-1))
		for i := t.lineLen; i < next; i++ {
			t.lineBuf[i] = ' '
		}
		t.lineCursor = next
		if t.lineCursor > t.lineLen {
			t.lineLen = t.lineCursor
		}
	case 'P': // DCH: Delete Character
		if !hasParam || n <= 0 {
			n = 1
		}
		if t.lineCursor < t.lineLen {
			del := min(n, t.lineLen-t.lineCursor)
			copy(t.lineBuf[t.lineCursor:t.lineLen-del], t.lineBuf[t.lineCursor+del:t.lineLen])
			t.lineLen -= del
		}
	case '@': // ICH: Insert Character (blank)
		if !hasParam || n <= 0 {
			n = 1
		}
		if t.lineCursor < len(t.lineBuf) {
			ins := min(n, len(t.lineBuf)-t.lineCursor)
			newLen := min(len(t.lineBuf), t.lineLen+ins)
			moveCount := max(0, newLen-(t.lineCursor+ins))
			if moveCount > 0 {
				copy(t.lineBuf[t.lineCursor+ins:t.lineCursor+ins+moveCount], t.lineBuf[t.lineCursor:t.lineCursor+moveCount])
			}
			for i := 0; i < ins; i++ {
				t.lineBuf[t.lineCursor+i] = ' '
			}
			t.lineLen = newLen
		}
	case 'X': // ECH: Erase Character
		if !hasParam || n <= 0 {
			n = 1
		}
		limit := min(t.lineLen, t.lineCursor+n)
		for i := t.lineCursor; i < limit; i++ {
			t.lineBuf[i] = ' '
		}
	}
}

func parseFirstCSIParam(params []byte) (int, bool) {
	if len(params) == 0 {
		return 0, false
	}
	num := 0
	hasDigit := false
	for _, b := range params {
		if b >= '0' && b <= '9' {
			num = num*10 + int(b-'0')
			hasDigit = true
		} else {
			break
		}
	}
	return num, hasDigit
}

func (t *cwdTracker) handleOSC(p *ptyOutput, osc []byte) {
	// Strategy A1: native OSC 7 (authoritative, zero extra SFTP round-trip).
	if bytes.HasPrefix(osc, osc7BodyPrefix) {
		u, err := url.Parse(string(osc[len(osc7BodyPrefix):]))
		if err == nil && u.Scheme == "file" && (strings.HasPrefix(u.Path, "/") || isWindowsDrivePath(u.Path)) {
			clean := monitor.NormalizeRemotePath(u.Path)
			t.clearPendingCd()
			t.noteExplicitPathTransition()
			t.cancelPendingVerify()
			t.rememberDir(clean)
			t.chunkHighProposed = true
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
			t.submitParsedPath(candidate, false)
		}
	}
}

var (
	osc7BodyPrefix = []byte("7;")
	osc0BodyPrefix = []byte("0;")
	osc2BodyPrefix = []byte("2;")
)

func isWindowsDrivePath(s string) bool {
	s = strings.TrimSpace(s)
	if len(s) < 2 {
		return false
	}
	if s[0] == '/' && len(s) >= 3 && isASCIILetterByte(s[1]) && s[2] == ':' {
		return len(s) == 3 || s[3] == '/' || s[3] == '\\'
	}
	if isASCIILetterByte(s[0]) && s[1] == ':' {
		return len(s) == 2 || s[2] == '/' || s[2] == '\\'
	}
	return false
}

func isASCIILetterByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func toWindowsNativePath(raw string) string {
	norm := monitor.NormalizeRemotePath(raw)
	if len(norm) >= 4 && norm[0] == '/' && isASCIILetterByte(norm[1]) && norm[2] == ':' && norm[3] == '/' {
		return strings.ReplaceAll(norm[1:], "/", `\`)
	}
	return strings.ReplaceAll(norm, "/", `\`)
}

func stripPowerShellPromptPrefix(s string) (string, bool) {
	rest := strings.TrimSpace(s)
	if strings.HasPrefix(rest, "(") {
		if closeParen := strings.IndexByte(rest, ')'); closeParen > 0 {
			after := strings.TrimSpace(rest[closeParen+1:])
			if len(after) >= 3 && strings.EqualFold(after[:3], "PS ") {
				rest = after
			}
		}
	}
	if len(rest) >= 3 && (rest[:3] == "PS " || rest[:3] == "ps ") {
		body := strings.TrimSpace(rest[3:])
		if idx := strings.Index(body, "FileSystem::"); idx >= 0 {
			body = strings.TrimSpace(body[idx+len("FileSystem::"):])
		}
		if body != "" {
			return body, true
		}
	}
	return "", false
}

func extractPathFromTitle(title string) (string, bool) {
	if title == "" || len(title) > 256 {
		return "", false
	}
	if psPath, ok := stripPowerShellPromptPrefix(title); ok && isExplicitPathToken(psPath) {
		return psPath, true
	}
	// Format "user@host: ~/backups" or "user@host:/etc/nginx" or "user@win: C:\Users\Admin".
	for i := 0; i < len(title); i++ {
		if title[i] != ':' {
			continue
		}
		left := strings.TrimSpace(title[:i])
		right := strings.TrimSpace(title[i+1:])
		if !strings.Contains(left, "/") && hasPromptUserHost(left) && isExplicitPathToken(right) {
			return right, true
		}
	}
	// Format "Administrator: C:\Users\Admin" or "Windows PowerShell - C:\Users\Admin".
	for _, sep := range []string{": ", " - "} {
		if idx := strings.Index(title, sep); idx >= 0 {
			right := strings.TrimSpace(title[idx+len(sep):])
			if psPath, ok := stripPowerShellPromptPrefix(right); ok && isExplicitPathToken(psPath) {
				return psPath, true
			}
			if isWindowsDrivePath(right) {
				return right, true
			}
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
	return strings.HasPrefix(s, "~/") || strings.HasPrefix(s, "~\\") || strings.HasPrefix(s, "/") || isWindowsDrivePath(s)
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
		t.submitParsedPath(fullPath, false)
		return
	}

	cur, _, home := t.shell.cwdState()
	pending, failed := t.peekPendingCd()

	if shortName != "" {
		if pending != "" && failed {
			t.clearPendingCd()
			return
		}
		// Strategy B + C cross-validation for CentOS/Rocky/Kylin short basename prompts like "[root@node1 nginx]#".
		if pending != "" && !failed && path.Base(pending) == shortName {
			t.clearPendingCd()
			t.noteExplicitPathTransition()
			t.chunkHighProposed = true
			t.proposeCandidatesWithConfidence([]string{pending}, true)
			return
		}
		if cur != "" && path.Base(cur) == shortName {
			return
		}
		if t.chunkHighProposed || t.shouldSuppressShortNameGuess(shortName, cur) {
			return
		}
		var candidates []string
		seen := make(map[string]struct{}, 8)
		addCandidate := func(c string) {
			norm := monitor.NormalizeRemotePath(c)
			if norm == "" || !strings.HasPrefix(norm, "/") {
				return
			}
			if _, ok := seen[norm]; ok {
				return
			}
			seen[norm] = struct{}{}
			candidates = append(candidates, norm)
		}
		if cur != "" {
			addCandidate(path.Join(cur, shortName))
			parent := monitor.NormalizeRemotePath(path.Dir(cur))
			if path.Base(parent) == shortName {
				addCandidate(parent)
			} else if parent != "/" {
				addCandidate(path.Join(parent, shortName))
			}
		}
		if home != "" && path.Base(home) == shortName {
			addCandidate(home)
		}
		for _, hist := range t.recentMatchingDirs(shortName, cur) {
			addCandidate(hist)
		}
		if len(candidates) > 0 {
			t.proposeCandidatesWithConfidence(candidates, false)
		}
		return
	}

	// Minimal prompt (e.g. "# " or "bash-5.1$ "): verify non-failed pending cd via SFTP Stat.
	if looksLikeMinimalPrompt(body) && pending != "" {
		t.clearPendingCd()
		if !failed {
			t.noteExplicitPathTransition()
			t.chunkHighProposed = true
			t.proposeCandidatesWithConfidence([]string{pending}, true)
		}
	}
}

func extractCommandAfterPromptBytes(line []byte) (string, bool) {
	if len(line) == 0 || len(line) > 512 || !containsPromptSigil(line) {
		return "", false
	}
	return extractCommandAfterPrompt(string(line))
}

func stripLeadingPromptPrefix(s string) (string, bool) {
	if s == "" {
		return "", false
	}
	for i := 0; i < len(s); {
		sigilLen := 0
		switch s[i] {
		case '#', '$', '%', '>':
			sigilLen = 1
		default:
			for _, sigil := range utf8PromptSigils {
				if strings.HasPrefix(s[i:], string(sigil)) {
					sigilLen = len(sigil)
					break
				}
			}
		}
		if sigilLen == 0 {
			i++
			continue
		}
		afterIdx := i + sigilLen
		if afterIdx < len(s) && (s[afterIdx] == ' ' || s[afterIdx] == '\t') {
			left := strings.TrimSpace(s[:i])
			rest := strings.TrimSpace(s[afterIdx+1:])
			if left != "" && rest != "" {
				fullPath, shortName := parsePromptBody(left)
				if fullPath != "" || shortName != "" || looksLikeExplicitShortShellPrefix(left) {
					return rest, true
				}
			}
		}
		i += sigilLen
	}
	return "", false
}

func extractCommandAfterPrompt(line string) (string, bool) {
	if line == "" || len(line) > 512 {
		return "", false
	}
	rest, ok := stripLeadingPromptPrefix(line)
	if !ok {
		return "", false
	}
	for round := 0; round < 3; round++ {
		next, stripped := stripLeadingPromptPrefix(rest)
		if !stripped {
			break
		}
		rest = next
	}
	return rest, rest != ""
}

func looksLikeExplicitShortShellPrefix(body string) bool {
	if body == "" || len(body) > 96 {
		return false
	}
	if strings.HasPrefix(body, "[") && strings.HasSuffix(body, "]") {
		return strings.Contains(body, "@")
	}
	if hasPromptUserHost(body) {
		return true
	}
	if strings.ContainsAny(body, " \t") {
		return false
	}
	lower := strings.ToLower(strings.TrimPrefix(body, "-"))
	for _, prefix := range []string{"bash", "sh", "zsh", "ash", "dash", "ksh", "fish"} {
		if lower == prefix || strings.HasPrefix(lower, prefix+"-") {
			return true
		}
	}
	return false
}

func looksLikeMinimalPrompt(body string) bool {
	if body == "" {
		return true
	}
	if looksLikeExplicitShortShellPrefix(body) {
		return true
	}
	for depth := 0; depth < 3; depth++ {
		prev, ok := stripPromptSigil([]byte(body))
		if !ok {
			return false
		}
		if prev == "" || looksLikeExplicitShortShellPrefix(prev) {
			return true
		}
		fp, sn := parsePromptBody(prev)
		if fp != "" || sn != "" {
			return true
		}
		body = prev
	}
	return false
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

// parsePromptBody extracts either a full/tilde path (e.g. "~/backups", "/var/log",
// "C:\Users\Admin", "PS C:\Users\Admin") or a short basename (e.g. "nginx" from "[root@node1 nginx]").
func parsePromptBody(body string) (fullPath string, shortName string) {
	if body == "" {
		return "", ""
	}

	// 0. Windows CMD / PowerShell prompts: "C:\Users\Admin" or "PS C:\Users\Admin".
	if psPath, ok := stripPowerShellPromptPrefix(body); ok && isExplicitPathToken(psPath) {
		return psPath, ""
	}
	if isWindowsDrivePath(body) {
		return body, ""
	}

	// 1. Bracketed CentOS / RHEL / Rocky / Kylin prompt:
	// "[root@node1 nginx]", "[14:20 root@node1 workdir]", "[root@node1 my dir]", "[ops@web /etc/nginx]".
	if strings.HasSuffix(body, "]") {
		if open := strings.LastIndexByte(body, '['); open >= 0 {
			inner := strings.TrimSpace(body[open+1 : len(body)-1])
			if splitIdx, ok := findBracketUserHostSplit(inner); ok {
				right := strings.TrimSpace(inner[splitIdx+1:])
				if isExplicitPathToken(right) {
					return right, ""
				}
				if isValidBasename(right) {
					return "", right
				}
			}
		}
	}

	// 2. Colon-separated Debian / Ubuntu / Alpine prompt: "root@VM-0-8-debian:~/backups" or "user@win:C:\Users\Admin".
	for colon := 1; colon < len(body); colon++ {
		if body[colon] != ':' {
			continue
		}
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

func findBracketUserHostSplit(inner string) (int, bool) {
	for i := 0; i < len(inner); {
		for i < len(inner) && (inner[i] == ' ' || inner[i] == '\t') {
			i++
		}
		start := i
		for i < len(inner) && inner[i] != ' ' && inner[i] != '\t' {
			i++
		}
		tok := inner[start:i]
		if hasPromptUserHost(tok) && i < len(inner) {
			return i, true
		}
	}
	return -1, false
}

func isValidBasename(s string) bool {
	if s == "" || s == "." || s == ".." || len(s) > 128 {
		return false
	}
	if strings.TrimSpace(s) != s {
		return false
	}
	return !strings.ContainsAny(s, "/\\\t\r\n:")
}

func expandHomePath(raw, homeDir string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	if isWindowsDrivePath(raw) || strings.HasPrefix(raw, "/") {
		return monitor.NormalizeRemotePath(raw), true
	}
	if raw == "~" {
		if homeDir == "" {
			return "", false
		}
		return monitor.NormalizeRemotePath(homeDir), true
	}
	if strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, "~\\") {
		if homeDir == "" {
			return "", false
		}
		sub := strings.ReplaceAll(raw[2:], `\`, "/")
		return joinNormalizedBase(homeDir, sub), true
	}
	return "", false
}

func joinNormalizedBase(base, rel string) string {
	normBase := monitor.NormalizeRemotePath(base)
	rel = strings.ReplaceAll(strings.TrimSpace(rel), `\`, "/")
	if rel == "" {
		return normBase
	}
	if len(normBase) >= 4 && normBase[0] == '/' && isASCIILetterByte(normBase[1]) && normBase[2] == ':' && normBase[3] == '/' {
		drivePrefix := normBase[:4]
		curSub := normBase[3:]
		nextSub := path.Clean("/" + path.Join(curSub, rel))
		if nextSub == "/" || nextSub == "." {
			return drivePrefix
		}
		return normBase[:3] + strings.TrimPrefix(nextSub, "/")
	}
	return monitor.NormalizeRemotePath(path.Join(normBase, rel))
}

func (t *cwdTracker) submitParsedPath(raw string, clearPendingIfSame bool) {
	cur, _, home := t.shell.cwdState()
	if strings.HasPrefix(raw, "~") && home == "" {
		t.cdMu.Lock()
		t.deferredTilde = raw
		t.deferredTildeSeq = t.pathSeq
		t.cdMu.Unlock()
		return
	}
	abs, ok := expandHomePath(raw, home)
	if !ok {
		return
	}
	t.noteExplicitPathTransition()
	t.chunkHighProposed = true
	if abs == cur {
		if clearPendingIfSame {
			t.clearPendingCd()
		}
		if !t.hasActivePendingCd() {
			t.cancelVerifyIfDifferent(cur)
		}
		return
	}
	t.clearPendingCd()
	t.proposeCandidatesWithConfidence([]string{abs}, true)
}

func (t *cwdTracker) clearPendingCd() {
	if !t.hasPending.Load() && !t.hasExpectCdDash.Load() {
		return
	}
	t.cdMu.Lock()
	t.pendingCd = ""
	t.cdFailed = false
	t.expectCdDashOutput = false
	t.hasExpectCdDash.Store(false)
	t.hasPending.Store(false)
	t.cdMu.Unlock()
}

func (t *cwdTracker) peekPendingCd() (string, bool) {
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
	return t.pendingCd, t.cdFailed
}

func candidatesCoverBase(cands []string, base string) bool {
	if base == "" {
		return false
	}
	for _, c := range cands {
		if path.Base(c) == base {
			return true
		}
	}
	return false
}

func candidatesOverlapByBase(existing, incoming []string) bool {
	for _, c := range incoming {
		if candidatesCoverBase(existing, path.Base(c)) {
			return true
		}
	}
	return false
}

func slicesEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (t *cwdTracker) shouldSuppressShortNameGuess(shortName, readCur string) bool {
	t.verifyMu.Lock()
	suppress := (len(t.verifyPending) > 0 && (t.verifyPendingHigh || candidatesCoverBase(t.verifyPending, shortName))) ||
		(len(t.verifyActive) > 0 && (t.verifyActiveHigh || candidatesCoverBase(t.verifyActive, shortName)))
	recentHigh := t.lastHighVerified
	recentHighAt := t.lastHighVerifiedAt
	t.verifyMu.Unlock()
	if suppress {
		return true
	}
	if recentHigh != "" && time.Since(recentHighAt) < 2*time.Second && path.Base(recentHigh) == shortName {
		curNow, _, _ := t.shell.cwdState()
		if curNow != readCur && path.Base(curNow) == shortName {
			return true
		}
	}
	return false
}

func (t *cwdTracker) cancelPendingVerify() {
	t.verifyMu.Lock()
	if len(t.verifyPending) > 0 || len(t.verifyActive) > 0 {
		t.verifyPending = nil
		t.verifyPendingHigh = false
		t.verifyEpoch++
		if t.verifyTimer != nil {
			t.verifyTimer.Stop()
		}
	}
	t.verifyMu.Unlock()
}

func (t *cwdTracker) cancelVerifyIfDifferent(target string) {
	t.verifyMu.Lock()
	hasDifferent := containsNonTargetCandidate(t.verifyPending, target) || containsNonTargetCandidate(t.verifyActive, target)
	if hasDifferent {
		t.verifyPending = nil
		t.verifyPendingHigh = false
		t.verifyEpoch++
		if t.verifyTimer != nil {
			t.verifyTimer.Stop()
		}
	}
	t.verifyMu.Unlock()
}

func (t *cwdTracker) proposeCandidates(candidates []string) {
	t.proposeCandidatesWithConfidence(candidates, true)
}

func (t *cwdTracker) proposeCandidatesWithConfidence(candidates []string, highConfidence bool) {
	if len(candidates) == 0 || t.verifyDir == nil {
		return
	}
	cur, _, _ := t.shell.cwdState()
	filtered := make([]string, 0, len(candidates))
	seen := make(map[string]struct{}, len(candidates))
	for _, c := range candidates {
		clean := monitor.NormalizeRemotePath(c)
		if !strings.HasPrefix(clean, "/") {
			continue
		}
		if clean == cur {
			if len(candidates) == 1 {
				return
			}
			continue
		}
		if _, ok := seen[clean]; ok {
			continue
		}
		seen[clean] = struct{}{}
		filtered = append(filtered, clean)
	}
	if len(filtered) == 0 {
		return
	}

	if highConfidence {
		t.noteExplicitPathTransition()
	}

	delay := t.verifyDelay
	if delay <= 0 {
		delay = cwdVerifyDebounce
	}

	t.verifyMu.Lock()
	if t.verifyClosed {
		t.verifyMu.Unlock()
		return
	}
	if !highConfidence {
		if (len(t.verifyPending) > 0 && (t.verifyPendingHigh || candidatesOverlapByBase(t.verifyPending, filtered))) ||
			(len(t.verifyActive) > 0 && (t.verifyActiveHigh || candidatesOverlapByBase(t.verifyActive, filtered))) {
			t.verifyMu.Unlock()
			return
		}
		recentHigh := t.lastHighVerified
		recentHighAt := t.lastHighVerifiedAt
		if recentHigh != "" && time.Since(recentHighAt) < 2*time.Second && candidatesCoverBase(filtered, path.Base(recentHigh)) {
			t.verifyMu.Unlock()
			curNow, _, _ := t.shell.cwdState()
			if curNow != cur && path.Base(curNow) == path.Base(recentHigh) {
				return
			}
			t.verifyMu.Lock()
			if t.verifyClosed ||
				(len(t.verifyPending) > 0 && (t.verifyPendingHigh || candidatesOverlapByBase(t.verifyPending, filtered))) ||
				(len(t.verifyActive) > 0 && (t.verifyActiveHigh || candidatesOverlapByBase(t.verifyActive, filtered))) {
				t.verifyMu.Unlock()
				return
			}
		}
	} else {
		if slicesEqual(t.verifyPending, filtered) {
			t.verifyPendingHigh = true
			t.verifyMu.Unlock()
			return
		}
		if len(t.verifyPending) == 0 && t.verifyActiveHigh && slicesEqual(t.verifyActive, filtered) {
			t.verifyMu.Unlock()
			return
		}
	}

	t.verifyPending = filtered
	t.verifyPendingHigh = highConfidence
	t.verifyEpoch++
	if t.verifyTimer != nil {
		t.verifyTimer.Reset(delay)
		t.verifyMu.Unlock()
		return
	}
	t.verifyTimer = time.AfterFunc(delay, t.triggerVerify)
	t.verifyMu.Unlock()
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
	var lastVerifiedHighDir string
	for {
		t.verifyMu.Lock()
		if lastVerifiedHighDir != "" {
			t.lastHighVerified = lastVerifiedHighDir
			t.lastHighVerifiedAt = time.Now()
			lastVerifiedHighDir = ""
		}
		if t.verifyClosed || len(t.verifyPending) == 0 {
			t.verifyActive = nil
			t.verifyActiveHigh = false
			t.verifyRunning = false
			t.verifyMu.Unlock()
			return
		}
		candidates := t.verifyPending
		high := t.verifyPendingHigh
		epoch := t.verifyEpoch
		t.verifyPending = nil
		t.verifyPendingHigh = false
		t.verifyActive = candidates
		t.verifyActiveHigh = high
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
			t.rememberDir(verified)
			if t.shell.setCwd(verified) && t.shell.outPipe != nil {
				t.shell.outPipe.scheduleCwd(verified)
			}
			if high {
				lastVerifiedHighDir = verified
			}
		}
	}
}

func (t *cwdTracker) close() {
	t.verifyMu.Lock()
	t.verifyClosed = true
	t.verifyPending = nil
	t.verifyPendingHigh = false
	t.verifyActive = nil
	t.verifyActiveHigh = false
	if t.verifyTimer != nil {
		t.verifyTimer.Stop()
	}
	t.verifyMu.Unlock()
	t.verifyWg.Wait()
}

// trackedInput observes typed cd/pushd lines without modifying PTY bytes.
type trackedInput struct {
	writer   io.Writer
	tracker  *cwdTracker
	mu       sync.Mutex
	buf      []byte
	tainted  bool
	escState uint8
	csiBuf   [16]byte
	csiLen   int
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
		w.escState = inputNormal
		w.csiLen = 0
		w.mu.Unlock()
		return
	}

	w.mu.Lock()
	var completed []string
	for _, b := range p {
		switch w.escState {
		case inputEsc:
			switch b {
			case '[':
				w.escState = inputCSI
				w.csiLen = 0
			case 'O':
				w.escState = inputSS3
			default:
				w.escState = inputNormal
				w.tainted = true
			}
			continue
		case inputSS3:
			w.escState = inputNormal
			w.tainted = true
			continue
		case inputCSI:
			if b >= 0x40 && b <= 0x7e {
				isBracketedPaste := b == '~' && (bytes.Equal(w.csiBuf[:w.csiLen], []byte("200")) || bytes.Equal(w.csiBuf[:w.csiLen], []byte("201")))
				if !isBracketedPaste {
					w.tainted = true
				}
				w.escState = inputNormal
				w.csiLen = 0
			} else if w.csiLen < len(w.csiBuf) {
				w.csiBuf[w.csiLen] = b
				w.csiLen++
			}
			continue
		}

		switch b {
		case 0x1b:
			w.escState = inputEsc
		case 0x09: // Tab completion: leave resolution to echoed prompt line.
			w.tainted = true
		case 0x01, 0x02, 0x05, 0x06, 0x0b, 0x0e, 0x10, 0x12: // Readline cursor/history editing keys.
			w.tainted = true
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

func isPosixEscapeTarget(b byte) bool {
	switch b {
	case ' ', '\t', '"', '\'', '\\', '(', ')', '&', ';', '|', '$', '#', '!', '*', '?', '[', ']', '{', '}', '<', '>', '~':
		return true
	}
	return false
}

func looksLikeWindowsCd(line string) bool {
	lower := strings.ToLower(line)
	if strings.Contains(lower, " /d ") || strings.HasSuffix(lower, " /d") {
		return true
	}
	hasUnixPathPrefix := false
	for i := 0; i < len(line); i++ {
		if i+2 < len(line) && isASCIILetterByte(line[i]) && line[i+1] == ':' && (line[i+2] == '\\' || line[i+2] == '/') {
			return true
		}
		if line[i] == '~' && i+1 < len(line) && line[i+1] == '\\' {
			return true
		}
		if line[i] == '/' && (i == 0 || line[i-1] == ' ' || line[i-1] == '\'' || line[i-1] == '"' || line[i-1] == '~') {
			hasUnixPathPrefix = true
		}
	}
	if hasUnixPathPrefix {
		return false
	}
	for i := 0; i < len(line); i++ {
		if line[i] == '\\' {
			if i+1 == len(line) {
				return true
			}
			if !isPosixEscapeTarget(line[i+1]) {
				return true
			}
		}
	}
	return false
}

func isUnixCdFlag(tok string) bool {
	if len(tok) < 2 || tok[0] != '-' || tok == "--" {
		return false
	}
	for i := 1; i < len(tok); i++ {
		switch tok[i] {
		case 'L', 'P', 'e', '@':
		default:
			return false
		}
	}
	return true
}

func isTrailingRedirectOrComment(tok string) bool {
	return strings.HasPrefix(tok, ">") ||
		strings.HasPrefix(tok, "2>") ||
		strings.HasPrefix(tok, "&>") ||
		strings.HasPrefix(tok, "<") ||
		strings.HasPrefix(tok, "#")
}

// parseCdCommand extracts the target argument of a simple cd/pushd command.
func parseCdCommand(raw string) (arg string, isBare bool, ok bool) {
	line := strings.TrimSpace(raw)
	if line == "" {
		return "", false, false
	}
	winPaths := looksLikeWindowsCd(line)
	// Strip chained trailing commands (e.g. "cd backups && ls" or "cd /var/log; ls").
	line = cutFirstCommandSegment(line, winPaths)
	tokens, unquotedDynamic, ok := splitShellWordsDetailed(line, winPaths)
	if !ok || len(tokens) == 0 {
		return "", false, false
	}
	verb := tokens[0]
	if !strings.EqualFold(verb, "cd") && !strings.EqualFold(verb, "pushd") {
		return "", false, false
	}
	idx := 1
	for idx < len(tokens) {
		tok := tokens[idx]
		if tok == "--" {
			idx++
			break
		}
		if isUnixCdFlag(tok) || strings.EqualFold(tok, "/d") {
			idx++
			continue
		}
		break
	}
	if idx >= len(tokens) {
		return "", true, strings.EqualFold(verb, "cd")
	}
	if idx+1 < len(tokens) && !isTrailingRedirectOrComment(tokens[idx+1]) {
		return "", false, false
	}
	target := tokens[idx]
	if target == "" {
		return "", false, false
	}
	if idx < len(unquotedDynamic) && unquotedDynamic[idx] {
		return "", false, false
	}
	return target, false, true
}

func splitCommandChain(line string, winPaths bool) []string {
	var segs []string
	var inSingle, inDouble, escaped bool
	start := 0
	for i := 0; i < len(line); i++ {
		c := line[i]
		if escaped {
			escaped = false
			continue
		}
		if !winPaths && c == '\\' && !inSingle {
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
			if c == ';' {
				if seg := strings.TrimSpace(line[start:i]); seg != "" {
					segs = append(segs, seg)
				}
				start = i + 1
			} else if c == '&' && i+1 < len(line) && line[i+1] == '&' {
				if seg := strings.TrimSpace(line[start:i]); seg != "" {
					segs = append(segs, seg)
				}
				i++
				start = i + 1
			}
		}
	}
	if seg := strings.TrimSpace(line[start:]); seg != "" {
		segs = append(segs, seg)
	}
	return segs
}

func containsPipeOrLogicOr(line string, winPaths bool) bool {
	var inSingle, inDouble, escaped bool
	for i := 0; i < len(line); i++ {
		c := line[i]
		if escaped {
			escaped = false
			continue
		}
		if !winPaths && c == '\\' && !inSingle {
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
		if !inSingle && !inDouble && c == '|' {
			return true
		}
	}
	return false
}

func cutFirstCommandSegment(line string, winPaths bool) string {
	var inSingle, inDouble, escaped bool
	for i := 0; i < len(line); i++ {
		c := line[i]
		if escaped {
			escaped = false
			continue
		}
		if !winPaths && c == '\\' && !inSingle {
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

func splitShellWords(line string, winPaths bool) ([]string, bool) {
	words, _, ok := splitShellWordsDetailed(line, winPaths)
	return words, ok
}

func splitShellWordsDetailed(line string, winPaths bool) ([]string, []bool, bool) {
	var words []string
	var unquotedDynamic []bool
	var cur strings.Builder
	var inSingle, inDouble, escaped, hasWord, dynWord bool

	for i := 0; i < len(line); i++ {
		c := line[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			hasWord = true
			continue
		}
		if !winPaths && c == '\\' && !inSingle {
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
				unquotedDynamic = append(unquotedDynamic, dynWord)
				cur.Reset()
				hasWord = false
				dynWord = false
			}
			continue
		}
		if !inSingle {
			switch c {
			case '$', '`':
				dynWord = true
			case '*', '?', '[', '<', '>', '|':
				if !inDouble {
					dynWord = true
				}
			}
		}
		cur.WriteByte(c)
		hasWord = true
	}
	if inSingle || inDouble || escaped {
		return nil, nil, false
	}
	if hasWord {
		words = append(words, cur.String())
		unquotedDynamic = append(unquotedDynamic, dynWord)
	}
	return words, unquotedDynamic, true
}

func resolveCdTarget(arg string, isBare bool, curCwd, prevCwd, homeDir string) (string, bool) {
	if isBare || arg == "~" {
		if homeDir == "" {
			return "", false
		}
		return monitor.NormalizeRemotePath(homeDir), true
	}
	if arg == "-" {
		if prevCwd == "" {
			return "", false
		}
		return monitor.NormalizeRemotePath(prevCwd), true
	}
	if strings.HasPrefix(arg, "~/") || strings.HasPrefix(arg, "~\\") {
		if homeDir == "" {
			return "", false
		}
		return joinNormalizedBase(homeDir, arg[2:]), true
	}
	if isWindowsDrivePath(arg) {
		return monitor.NormalizeRemotePath(arg), true
	}
	if arg == `\` || arg == "/" {
		normCur := monitor.NormalizeRemotePath(curCwd)
		if len(normCur) >= 4 && normCur[0] == '/' && isASCIILetterByte(normCur[1]) && normCur[2] == ':' && normCur[3] == '/' {
			return normCur[:4], true
		}
		return "/", true
	}
	if strings.HasPrefix(arg, "/") {
		return monitor.NormalizeRemotePath(arg), true
	}
	base := curCwd
	if base == "" {
		base = homeDir
	}
	if base == "" {
		return "", false
	}
	return joinNormalizedBase(base, arg), true
}
