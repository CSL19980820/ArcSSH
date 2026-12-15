package cmdhist

import (
	"strings"
	"time"
	"unicode/utf8"
)

const (
	QuietBefore = 40 * time.Millisecond
	maxRows     = 8
	maxTyped    = 4 * MaxCommand
)

// Recorder tracks typed terminal keystrokes and verifies each submitted line against
// the terminal Screen echo, dropping blind/non-echoed passwords, REPL prompts, and secrets.
type Recorder struct {
	lastOutput  time.Duration
	heard       bool
	promptOwned bool

	armed bool
	skip  bool
	multi bool

	promptX    int
	promptRows int
	right      string
	rightShown string

	typed   []byte
	tainted bool
	inPaste bool
	last    string
}

func (r *Recorder) Output(now time.Duration)       { r.lastOutput, r.heard = now, true }
func (r *Recorder) SetPromptOwned(owned bool)     { r.promptOwned = owned }
func (r *Recorder) Reset() {
	r.armed, r.skip, r.multi, r.tainted, r.inPaste, r.promptOwned = false, false, false, false, false, false
	r.typed = r.typed[:0]
}

// Typed inspects user input bytes against screen and returns a verified command line when Enter ends one.
func (r *Recorder) Typed(p []byte, screen Screen, now time.Duration) (command string, ok bool) {
	if screen == nil || screen.Alt() {
		r.Reset()
		return "", false
	}
	for i := 0; i < len(p); i++ {
		if !r.armed && !r.skip {
			r.begin(screen, now)
		}
		b := p[i]
		switch {
		case b == 0x1b:
			if rest := p[i:]; hasPrefixStr(rest, "\x1b[200~") {
				r.inPaste = true
				i += len("\x1b[200~") - 1
			} else if hasPrefixStr(rest, "\x1b[201~") {
				r.inPaste = false
				i += len("\x1b[201~") - 1
			} else {
				i += escapeLen(rest) - 1
			}
			r.edit()
		case b == '\r' || b == '\n':
			if b == '\n' && i > 0 && p[i-1] == '\r' {
				continue
			}
			if r.inPaste {
				r.multi = true
				continue
			}
			if i != len(p)-1 && !(b == '\r' && i == len(p)-2 && p[i+1] == '\n') {
				r.Reset()
				r.skip = true
				continue
			}
			command, ok = r.finish(screen)
			r.Reset()
			if ok && command == r.last {
				return "", false
			}
			if ok {
				r.last = command
			}
			return command, ok
		case b == 0x03 || b == 0x04:
			r.Reset()
		case b == 0x7f || b == 0x08:
			if n := len(r.typed); n > 0 {
				_, size := utf8.DecodeLastRune(r.typed)
				r.typed = r.typed[:n-size]
			} else {
				r.tainted = true
			}
		case b < 0x20:
			r.edit()
		default:
			if len(r.typed) >= maxTyped {
				r.skip = true
				continue
			}
			r.typed = append(r.typed, b)
		}
	}
	return "", false
}

func (r *Recorder) edit() {
	r.tainted = true
	r.typed = r.typed[:0]
}

func (r *Recorder) begin(screen Screen, now time.Duration) {
	if screen.Alt() || screen.Scrolled() {
		r.skip = true
		return
	}
	if !r.promptOwned && r.heard && now-r.lastOutput < QuietBefore {
		r.skip = true
		return
	}
	x, y := screen.Cursor()
	r.promptX = x
	r.promptRows = 0
	for row := y; row > 0 && screen.Wrapped(row-1) && r.promptRows < maxRows; row-- {
		r.promptRows++
	}
	r.right = strings.TrimSpace(screen.Span(y, x, -1, true))
	r.rightShown = strings.TrimSpace(screen.Span(y, x, -1, false))
	r.armed = true
}

func (r *Recorder) finish(screen Screen) (string, bool) {
	if !r.armed || r.skip || r.multi || screen.Alt() || screen.Scrolled() {
		return "", false
	}
	_, y := screen.Cursor()
	first := y
	for first > 0 && screen.Wrapped(first-1) && y-first < maxRows {
		first--
	}
	promptRow := first + r.promptRows
	if y-first >= maxRows || promptRow > y {
		return "", false
	}

	prompt := screen.Span(promptRow, 0, r.promptX, true)
	if strings.TrimSpace(prompt) == "" {
		return "", false
	}
	// Refuse recording inside REPL/DB/debugger/pager prompts as well as password prompts.
	if ProgramPrompt(prompt) {
		return "", false
	}
	ctx := prompt
	for row := first; row < promptRow; row++ {
		ctx = screen.Span(row, 0, -1, false) + " " + ctx
	}
	if first > 0 {
		prevLine := screen.Span(first-1, 0, -1, true)
		if PasswordPrompt(prevLine) {
			ctx = prevLine + " " + ctx
		}
	}
	if PasswordPrompt(ctx) {
		return "", false
	}

	var shown strings.Builder
	for row := promptRow; row <= y; row++ {
		from := 0
		if row == promptRow {
			from = r.promptX
		}
		seg := screen.Span(row, from, -1, row == y)
		if row == y && r.right != "" && strings.HasSuffix(seg, r.right) {
			seg = strings.TrimRight(strings.TrimSuffix(seg, r.right), " ")
		}
		shown.WriteString(seg)
	}
	text := shown.String()

	var line string
	if r.tainted {
		if strings.TrimSpace(text) == "" || !inOrder(string(r.typed), text) {
			return "", false
		}
		line = text
	} else {
		typed := strings.TrimRight(string(r.typed), " ")
		shownText := strings.TrimRight(text, " ")
		// Blind password prompts leave no echo on screen: shownText is empty or differs.
		if shownText == "" || !strings.HasPrefix(typed, shownText) {
			return "", false
		}
		line = string(r.typed)
	}
	return cleanCommand(line)
}

func inOrder(needle, text string) bool {
	rest := text
	for _, r := range needle {
		idx := strings.IndexRune(rest, r)
		if idx < 0 {
			return false
		}
		rest = rest[idx+utf8.RuneLen(r):]
	}
	return true
}

func hasPrefixStr(p []byte, prefix string) bool {
	return len(p) >= len(prefix) && string(p[:len(prefix)]) == prefix
}

func escapeLen(p []byte) int {
	if len(p) < 2 {
		return len(p)
	}
	switch p[1] {
	case '[':
		for i := 2; i < len(p); i++ {
			if p[i] >= 0x40 && p[i] <= 0x7e {
				return i + 1
			}
		}
		return len(p)
	case 'O':
		return min(3, len(p))
	}
	return 2
}

// Line returns the editable line currently after the prompt when safe for suggestions/completion.
func (r *Recorder) Line(screen Screen) (string, bool) {
	line, _, ok := r.lineAt(screen, false)
	return line, ok
}

// LinePrompt returns both the active line and its prompt text.
func (r *Recorder) LinePrompt(screen Screen) (line, prompt string, ok bool) {
	return r.lineAt(screen, false)
}

func (r *Recorder) lineAt(screen Screen, allowSuggestion bool) (line, promptText string, ok bool) {
	if screen == nil || !r.armed || r.skip || r.multi || r.inPaste || screen.Alt() || screen.Scrolled() {
		return "", "", false
	}
	x, y := screen.Cursor()
	first := y
	for first > 0 && screen.Wrapped(first-1) && y-first < maxRows {
		first--
	}
	if first+r.promptRows != y || x < r.promptX || screen.Wrapped(y) {
		return "", "", false
	}
	if allowSuggestion {
		if strings.TrimSpace(screen.Span(y, x, -1, true)) != r.right {
			return "", "", false
		}
	} else if strings.TrimSpace(screen.Span(y, x, -1, false)) != r.rightShown {
		return "", "", false
	}
	prompt := screen.Span(y, 0, r.promptX, true)
	if strings.TrimSpace(prompt) == "" || ProgramPrompt(prompt) {
		return "", "", false
	}
	ctx := prompt
	var full strings.Builder
	for row := first; row < y; row++ {
		part := screen.Span(row, 0, -1, false)
		full.WriteString(part)
		ctx = part + " " + ctx
	}
	full.WriteString(prompt)
	if PasswordPrompt(ctx) {
		return "", "", false
	}
	line = screen.Span(y, r.promptX, x, false)
	if strings.TrimSpace(line) == "" || line[0] == ' ' || line[0] == '\t' {
		return "", "", false
	}
	return line, full.String(), true
}
