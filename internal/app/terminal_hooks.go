package app

import (
	"arcssh/internal/autofill"
	"arcssh/internal/model"
	"arcssh/internal/otp"
	"arcssh/internal/sshclient"
	"bytes"
	"io"
	"strings"
	"sync"
	"time"
)

type terminalExtHolder struct {
	mu       sync.Mutex
	inband   *inbandManager
	autofill map[string]*autofillSessionHook
}

var (
	termExtMu    sync.Mutex
	termExtByApp = make(map[*App]*terminalExtHolder)
)

func (a *App) terminalExtState() *terminalExtHolder {
	if a == nil {
		return nil
	}
	termExtMu.Lock()
	defer termExtMu.Unlock()
	st, ok := termExtByApp[a]
	if !ok {
		st = &terminalExtHolder{
			inband:   newInbandManager(),
			autofill: make(map[string]*autofillSessionHook),
		}
		termExtByApp[a] = st
	}
	return st
}

func (a *App) configureTerminalHooks() {
	if a == nil || a.sessions == nil {
		return
	}
	st := a.terminalExtState()
	a.sessions.ShellHooks = sshclient.ShellHooks{
		WrapRawOutput: []sshclient.ShellOutputWrapper{
			func(next io.Writer, meta sshclient.ShellStreamMeta) io.WriteCloser {
				return newInbandShellPipe(a, st.inband, meta, next)
			},
		},
		WrapRawInput: []sshclient.ShellInputWrapper{
			func(next io.Writer, meta sshclient.ShellStreamMeta) io.WriteCloser {
				return st.inband.inputWrapper(next, meta)
			},
		},
		WrapOutput: []sshclient.ShellOutputWrapper{
			func(next io.Writer, meta sshclient.ShellStreamMeta) io.WriteCloser {
				return a.wrapAutofillOutput(next, meta)
			},
		},
		WrapInput: []sshclient.ShellInputWrapper{
			func(next io.Writer, meta sshclient.ShellStreamMeta) io.WriteCloser {
				return a.wrapAutofillInput(next, meta)
			},
		},
		OnNotify: a.emit,
	}
}

func (a *App) shutdownTerminalHooks() {
	termExtMu.Lock()
	st := termExtByApp[a]
	delete(termExtByApp, a)
	termExtMu.Unlock()
	if st == nil {
		return
	}
	if st.inband != nil {
		st.inband.closeAll()
	}
	st.mu.Lock()
	hooks := make([]*autofillSessionHook, 0, len(st.autofill))
	for _, h := range st.autofill {
		hooks = append(hooks, h)
	}
	clear(st.autofill)
	st.mu.Unlock()
	for _, h := range hooks {
		_ = h.Close()
	}
}

func (a *App) resolveHostAutoFillMaterial(hostID, sessionID string) (cfg model.HostConfig, groupName string, ok bool) {
	if a == nil {
		return cfg, "", false
	}
	if strings.TrimSpace(hostID) != "" && a.store != nil {
		if h, err := a.store.ResolveHostForConnect(hostID); err == nil {
			cfg = h
			ok = true
		} else if h, err := a.store.GetHostForEdit(hostID); err == nil {
			cfg = h
			ok = true
		}
	}
	if !ok && sessionID != "" {
		a.ephemeralMu.Lock()
		if eph, exists := a.ephemeralHosts[sessionID]; exists {
			cfg = eph
			ok = true
		}
		a.ephemeralMu.Unlock()
	}
	if !ok || !cfg.AutoFillEnabled || len(cfg.AutoFillRules) == 0 {
		return model.HostConfig{}, "", false
	}
	if cfg.GroupID != "" && a.store != nil {
		for _, g := range a.store.ListHosts().Groups {
			if g.ID == cfg.GroupID {
				groupName = g.Name
				break
			}
		}
	}
	return cfg, groupName, true
}

func (a *App) getOrCreateAutofillHook(meta sshclient.ShellStreamMeta) *autofillSessionHook {
	cfg, groupName, ok := a.resolveHostAutoFillMaterial(meta.HostID, meta.SessionID)
	if !ok {
		return nil
	}
	rules, _ := autofill.RulesFromModel(cfg.AutoFillRules)
	if len(rules) == 0 {
		return nil
	}
	st := a.terminalExtState()
	st.mu.Lock()
	defer st.mu.Unlock()
	if existing, exists := st.autofill[meta.ShellID]; exists {
		return existing
	}
	replyWriter := meta.EncodedInput
	if replyWriter == nil {
		replyWriter = meta.RawInput
	}
	hook := &autofillSessionHook{
		holder:      st,
		shellID:     meta.ShellID,
		hostLabel:   cfg.Name,
		groupName:   groupName,
		password:    cfg.Auth.Password,
		totpSecret:  cfg.TOTPSecret,
		rules:       rules,
		replyWriter: replyWriter,
		startTime:   time.Now(),
	}
	st.autofill[meta.ShellID] = hook
	return hook
}

func (a *App) wrapAutofillOutput(next io.Writer, meta sshclient.ShellStreamMeta) io.WriteCloser {
	hook := a.getOrCreateAutofillHook(meta)
	if hook == nil {
		return nil
	}
	return &autofillOutputWrapper{hook: hook, next: next}
}

func (a *App) wrapAutofillInput(next io.Writer, meta sshclient.ShellStreamMeta) io.WriteCloser {
	hook := a.getOrCreateAutofillHook(meta)
	if hook == nil {
		return nil
	}
	return &autofillInputWrapper{hook: hook, next: next}
}

type autofillInputWrapper struct {
	hook *autofillSessionHook
	next io.Writer
}

func (w *autofillInputWrapper) Write(p []byte) (int, error) {
	if len(p) > 0 {
		w.hook.onUserInput(p)
	}
	return w.next.Write(p)
}

func (w *autofillInputWrapper) Close() error {
	return w.hook.Close()
}

type autofillOutputWrapper struct {
	hook *autofillSessionHook
	next io.Writer
}

func (w *autofillOutputWrapper) Write(p []byte) (int, error) {
	n, err := w.next.Write(p)
	if len(p) > 0 {
		w.hook.onRemoteOutput(p)
	}
	return n, err
}

func (w *autofillOutputWrapper) Close() error {
	return w.hook.Close()
}

const (
	afAnsiNormal uint8 = iota
	afAnsiEsc
	afAnsiCSI
	afAnsiOSC
	afAnsiOSCEsc
	afAnsiCharset
)

type autofillSessionHook struct {
	holder      *terminalExtHolder
	shellID     string
	hostLabel   string
	groupName   string
	password    string
	totpSecret  string
	rules       []*autofill.Rule
	replyWriter io.Writer
	startTime   time.Time

	mu        sync.Mutex
	closed    bool
	watcher   autofill.Watcher
	timer     *time.Timer
	ansiState uint8
	altScreen bool
	csiBuf    [64]byte
	csiLen    int
	lineBuf   []byte
	lineCur   int
}

func (h *autofillSessionHook) onUserInput(p []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.watcher.Typed(p)
}

func (h *autofillSessionHook) onRemoteOutput(p []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.feedTerminalTextLocked(p)
	now := time.Since(h.startTime)
	h.watcher.Output(now)
	if h.altScreen {
		if h.timer != nil {
			h.timer.Stop()
		}
		return
	}
	h.armTimerLocked(autofill.Pause)
}

func (h *autofillSessionHook) armTimerLocked(d time.Duration) {
	if h.closed {
		return
	}
	if d < time.Millisecond {
		d = time.Millisecond
	}
	if h.timer != nil {
		h.timer.Reset(d)
		return
	}
	h.timer = time.AfterFunc(d, h.onPauseExpired)
}

func (h *autofillSessionHook) onPauseExpired() {
	h.mu.Lock()
	if h.closed || h.altScreen {
		h.mu.Unlock()
		return
	}
	now := time.Since(h.startTime)
	wait, pending := h.watcher.Pending(now)
	if !pending {
		h.mu.Unlock()
		return
	}
	if wait > 0 {
		h.armTimerLocked(wait)
		h.mu.Unlock()
		return
	}
	line := strings.TrimRight(string(h.lineBuf), " \t")
	if line == "" {
		h.mu.Unlock()
		return
	}
	rule := h.watcher.ScanLine(line, h.altScreen, h.rules, func(r *autofill.Rule) bool {
		return r.AppliesTo(h.hostLabel, h.groupName)
	})
	if rule == nil {
		h.mu.Unlock()
		return
	}
	answer := h.resolveRuleAnswerLocked(rule)
	if answer == "" {
		h.mu.Unlock()
		return
	}
	// Mark fired atomically under the same lock so an error prompt cannot loop.
	h.watcher.Fired(rule.ID, line)
	writer := h.replyWriter
	enter := rule.Enter
	h.mu.Unlock()

	if writer != nil {
		payload := answer
		if enter {
			payload += "\r"
		}
		_, _ = io.WriteString(writer, payload)
	}
}

func (h *autofillSessionHook) resolveRuleAnswerLocked(rule *autofill.Rule) string {
	switch rule.Send {
	case autofill.SendPassword:
		return h.password
	case autofill.SendOTP:
		if strings.TrimSpace(h.totpSecret) == "" {
			return ""
		}
		sec, err := otp.Parse(h.totpSecret)
		if err != nil {
			return ""
		}
		return sec.Code(time.Now())
	case autofill.SendText:
		return rule.SecretRef
	default:
		return ""
	}
}

func (h *autofillSessionHook) feedTerminalTextLocked(data []byte) {
	for _, b := range data {
		switch h.ansiState {
		case afAnsiNormal:
			switch b {
			case 0x1b:
				h.ansiState = afAnsiEsc
			case '\n':
				h.lineBuf = h.lineBuf[:0]
				h.lineCur = 0
			case '\r':
				h.lineCur = 0
			case '\b':
				if h.lineCur > 0 {
					h.lineCur--
				}
			default:
				if b >= 0x20 && b != 0x7f && len(h.lineBuf) < 1024 {
					for len(h.lineBuf) < h.lineCur {
						h.lineBuf = append(h.lineBuf, ' ')
					}
					if h.lineCur < len(h.lineBuf) {
						h.lineBuf[h.lineCur] = b
					} else {
						h.lineBuf = append(h.lineBuf, b)
					}
					h.lineCur++
				}
			}
		case afAnsiEsc:
			switch b {
			case '[':
				h.ansiState = afAnsiCSI
				h.csiLen = 0
			case ']':
				h.ansiState = afAnsiOSC
			case '(', ')', '*', '+':
				h.ansiState = afAnsiCharset
			default:
				h.ansiState = afAnsiNormal
			}
		case afAnsiCharset:
			h.ansiState = afAnsiNormal
		case afAnsiCSI:
			if b >= 0x40 && b <= 0x7e {
				h.handleCSILocked(h.csiBuf[:h.csiLen], b)
				h.ansiState = afAnsiNormal
			} else if h.csiLen < len(h.csiBuf) {
				h.csiBuf[h.csiLen] = b
				h.csiLen++
			}
		case afAnsiOSC:
			switch b {
			case 0x07:
				h.ansiState = afAnsiNormal
			case 0x1b:
				h.ansiState = afAnsiOSCEsc
			}
		case afAnsiOSCEsc:
			if b == '\\' {
				h.ansiState = afAnsiNormal
			} else if b == '[' {
				h.ansiState = afAnsiCSI
				h.csiLen = 0
			} else if b == ']' {
				h.ansiState = afAnsiOSC
			} else {
				h.ansiState = afAnsiNormal
			}
		}
	}
}

func (h *autofillSessionHook) handleCSILocked(params []byte, final byte) {
	if len(params) > 0 && params[0] == '?' && (final == 'h' || final == 'l') {
		num := 0
		hasDigit := false
		for i := 1; i <= len(params); i++ {
			if i < len(params) && params[i] >= '0' && params[i] <= '9' {
				num = num*10 + int(params[i]-'0')
				hasDigit = true
				continue
			}
			if hasDigit && (num == 47 || num == 1047 || num == 1049) {
				alt := final == 'h'
				if h.altScreen != alt {
					h.altScreen = alt
					h.watcher.SetAltScreen(alt)
					h.lineBuf = h.lineBuf[:0]
					h.lineCur = 0
				}
			}
			num = 0
			hasDigit = false
		}
		return
	}
	// Erase in Line (CSI K / CSI 0 K / CSI 2 K)
	if !h.altScreen && final == 'K' {
		trimmed := bytes.TrimSpace(params)
		switch string(trimmed) {
		case "", "0":
			if h.lineCur < len(h.lineBuf) {
				h.lineBuf = h.lineBuf[:h.lineCur]
			}
		case "2":
			h.lineBuf = h.lineBuf[:0]
			h.lineCur = 0
		}
	}
}

func (h *autofillSessionHook) Close() error {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil
	}
	h.closed = true
	if h.timer != nil {
		h.timer.Stop()
		h.timer = nil
	}
	h.password = ""
	h.totpSecret = ""
	for _, r := range h.rules {
		if r != nil {
			r.SecretRef = ""
		}
	}
	h.rules = nil
	h.lineBuf = nil
	holder := h.holder
	shellID := h.shellID
	h.mu.Unlock()

	if holder != nil {
		holder.mu.Lock()
		if cur := holder.autofill[shellID]; cur == h {
			delete(holder.autofill, shellID)
		}
		holder.mu.Unlock()
	}
	return nil
}
