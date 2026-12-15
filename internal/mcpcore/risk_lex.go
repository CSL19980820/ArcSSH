package mcpcore

import "strings"

type riskLevel uint8

const (
	riskLow riskLevel = iota
	riskMedium
	riskHigh
	riskCritical
)

func (l riskLevel) riskLevelString() string {
	switch l {
	case riskLow:
		return "low"
	case riskMedium:
		return "medium"
	case riskHigh:
		return "high"
	case riskCritical:
		return "critical"
	}
	return "high"
}

const (
	maxRiskInput   = 8 << 10 // 8 KiB bounded lexical input cap
	maxRiskDepth   = 10      // max nesting depth for substitutions, wrappers, and subshells
	maxRiskReasons = 6
	workBudget     = 4000 // max parser steps/commands per Classify call
)

type riskEntry struct {
	why   string
	safer string
}

type riskAcc struct {
	level riskLevel
	es    []riskEntry
}

func (a *riskAcc) add(l riskLevel, why, safer string) {
	if l == riskLow || l < a.level {
		return
	}
	if l > a.level {
		a.level = l
		a.es = a.es[:0]
	}
	for _, e := range a.es {
		if e.why == why {
			return
		}
	}
	if len(a.es) < maxRiskReasons {
		a.es = append(a.es, riskEntry{why: why, safer: safer})
	}
}

func (a *riskAcc) merge(b riskAcc) {
	for _, e := range b.es {
		a.add(b.level, e.why, e.safer)
	}
}

func (a *riskAcc) mergeWithPrefix(b riskAcc, prefix string) {
	for _, e := range b.es {
		a.add(b.level, prefix+e.why, e.safer)
	}
}

func (a *riskAcc) saferHint() string {
	for _, e := range a.es {
		if e.safer != "" {
			return e.safer
		}
	}
	return ""
}

// shellWord represents one POSIX shell token after quote/escape decoding.
// Parameter/command expansions are tracked structurally without execution.
type shellWord struct {
	text     string
	quoted   bool
	hasVar   bool
	unqVar   bool
	subst    bool
	glob     bool
	indirect bool
	guarded  bool
	fdPrefix bool
	tail     string
	quoteAt  int
}

func (w shellWord) dyn() bool { return w.hasVar || w.subst }

func riskIsIdentStart(c byte) bool {
	return c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func riskIsDigit(c byte) bool { return c >= '0' && c <= '9' }

func riskValidIdent(s string) bool {
	if s == "" || !riskIsIdentStart(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		if !riskIsIdentStart(s[i]) && !riskIsDigit(s[i]) {
			return false
		}
	}
	return true
}

func riskAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !riskIsDigit(s[i]) {
			return false
		}
	}
	return true
}

func (w shellWord) isAssign() bool {
	eq := strings.IndexByte(w.text, '=')
	if eq <= 0 || (w.quoteAt >= 0 && eq >= w.quoteAt) {
		return false
	}
	name := strings.TrimSuffix(w.text[:eq], "+")
	return riskValidIdent(name)
}

type shellRedir struct {
	op     string
	fd     string
	target shellWord
}

type shellCmd struct {
	words   []shellWord
	redirs  []shellRedir
	nameIdx int
	noexec  bool
	heredoc string
}

type hereDocSpec struct {
	c      *shellCmd
	delim  string
	strip  bool
	quoted bool
}

var shellReservedWords = map[string]bool{
	"if": true, "then": true, "else": true, "elif": true, "fi": true,
	"while": true, "until": true, "do": true, "done": true, "esac": true,
	"{": true, "}": true, "!": true, "coproc": true,
}

type shellParser struct {
	s         *riskState
	src       string
	pos       int
	depth     int
	acc       riskAcc
	err       string
	pipes     [][]*shellCmd
	pending   []hereDocSpec
	funcs     map[string]bool
	parens    int
	caseDepth int
	casePat   bool
	dbl       bool
}

func (p *shellParser) fail(msg string) {
	if p.err == "" {
		p.err = msg
	}
}

func (p *shellParser) sub(inner string) {
	r := p.s.analyze(inner, p.depth+1)
	if r.level == riskLow {
		return
	}
	lvl := r.level
	if lvl < riskHigh {
		lvl = riskHigh
	}
	p.acc.mergeWithPrefix(riskAcc{level: lvl, es: r.es}, "命令替换内部: ")
}

func (p *shellParser) scanText(text string) {
	n := len(text)
	for i := 0; i < n && p.err == ""; {
		switch text[i] {
		case '\\':
			i += 2
		case '`':
			j := riskBacktickEnd(text, i+1)
			if j < 0 {
				p.fail("反引号未闭合")
				return
			}
			p.sub(riskUnescapeBacktick(text[i+1 : j]))
			i = j + 1
		case '$':
			if i+1 < n && text[i+1] == '(' {
				j, ok := riskScanClose(text, i+2, ')', 0)
				if !ok {
					p.fail("命令替换 $() 未闭合")
					return
				}
				inner := text[i+2 : j]
				if strings.HasPrefix(inner, "(") && strings.HasSuffix(inner, ")") {
					p.scanText(inner)
				} else {
					p.sub(inner)
				}
				i = j + 1
			} else {
				i++
			}
		default:
			i++
		}
	}
}

func riskBacktickEnd(s string, i int) int {
	for i < len(s) {
		switch s[i] {
		case '\\':
			i += 2
		case '`':
			return i
		default:
			i++
		}
	}
	return -1
}

func riskUnescapeBacktick(s string) string {
	if strings.IndexByte(s, '\\') < 0 {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) && (s[i+1] == '`' || s[i+1] == '\\' || s[i+1] == '$') {
			i++
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func riskScanClose(s string, i int, closer byte, depth int) (int, bool) {
	if depth > 24 {
		return 0, false
	}
	n := len(s)
	for i < n {
		c := s[i]
		switch c {
		case '\\':
			i += 2
		case '\'':
			j := strings.IndexByte(s[i+1:], '\'')
			if j < 0 {
				return 0, false
			}
			i += j + 2
		case '"':
			j, ok := riskScanDQ(s, i+1, depth+1)
			if !ok {
				return 0, false
			}
			i = j + 1
		case '`':
			j := riskBacktickEnd(s, i+1)
			if j < 0 {
				return 0, false
			}
			i = j + 1
		case '$':
			switch {
			case i+1 < n && s[i+1] == '(':
				j, ok := riskScanClose(s, i+2, ')', depth+1)
				if !ok {
					return 0, false
				}
				i = j + 1
			case i+1 < n && s[i+1] == '{':
				j, ok := riskScanClose(s, i+2, '}', depth+1)
				if !ok {
					return 0, false
				}
				i = j + 1
			case i+1 < n && s[i+1] == '\'':
				i += 2
				for i < n && s[i] != '\'' {
					if s[i] == '\\' {
						i++
					}
					i++
				}
				if i >= n {
					return 0, false
				}
				i++
			default:
				i++
			}
		case '(':
			if closer == ')' {
				j, ok := riskScanClose(s, i+1, ')', depth+1)
				if !ok {
					return 0, false
				}
				i = j + 1
			} else {
				i++
			}
		case '#':
			if closer == ')' && (i == 0 || strings.IndexByte(" \t\n;(", s[i-1]) >= 0) {
				for i < n && s[i] != '\n' {
					i++
				}
			} else {
				i++
			}
		default:
			if c == closer {
				return i, true
			}
			i++
		}
	}
	return 0, false
}

func riskScanDQ(s string, i, depth int) (int, bool) {
	if depth > 24 {
		return 0, false
	}
	n := len(s)
	for i < n {
		switch s[i] {
		case '\\':
			i += 2
		case '"':
			return i, true
		case '`':
			j := riskBacktickEnd(s, i+1)
			if j < 0 {
				return 0, false
			}
			i = j + 1
		case '$':
			switch {
			case i+1 < n && s[i+1] == '(':
				j, ok := riskScanClose(s, i+2, ')', depth+1)
				if !ok {
					return 0, false
				}
				i = j + 1
			case i+1 < n && s[i+1] == '{':
				j, ok := riskScanClose(s, i+2, '}', depth+1)
				if !ok {
					return 0, false
				}
				i = j + 1
			default:
				i++
			}
		default:
			i++
		}
	}
	return 0, false
}

type wordBuilder struct {
	w         shellWord
	sb        strings.Builder
	tailStart int
}

func newWordBuilder() *wordBuilder {
	return &wordBuilder{w: shellWord{quoteAt: -1}}
}

func (b *wordBuilder) quote() {
	if b.w.quoteAt < 0 {
		b.w.quoteAt = b.sb.Len()
	}
	b.w.quoted = true
}

func (b *wordBuilder) variable(raw string, inDQ bool) {
	b.sb.WriteString(raw)
	b.tailStart = b.sb.Len()
	b.w.hasVar = true
	if !inDQ {
		b.w.unqVar = true
	}
}

func (b *wordBuilder) finish() shellWord {
	b.w.text = b.sb.String()
	if b.w.text == "[" || b.w.text == "[[" {
		b.w.glob = false
	}
	if b.tailStart <= len(b.w.text) {
		b.w.tail = b.w.text[b.tailStart:]
	}
	return b.w
}

func riskIsSpecialParam(c byte) bool {
	return strings.IndexByte("@*#?!$-", c) >= 0
}

func riskHexVal(c byte) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10
	}
	return -1
}

func (p *shellParser) ansiEscape(b *wordBuilder) {
	n := len(p.src)
	c := p.src[p.pos]
	switch c {
	case 'n':
		b.sb.WriteByte('\n')
		p.pos++
	case 't':
		b.sb.WriteByte('\t')
		p.pos++
	case 'r':
		b.sb.WriteByte('\r')
		p.pos++
	case 'a':
		b.sb.WriteByte(7)
		p.pos++
	case 'e', 'E':
		b.sb.WriteByte(27)
		p.pos++
	case 'x':
		v, k := 0, 0
		p.pos++
		for k < 2 && p.pos < n && riskHexVal(p.src[p.pos]) >= 0 {
			v = v*16 + riskHexVal(p.src[p.pos])
			p.pos++
			k++
		}
		b.sb.WriteByte(byte(v))
	case '0', '1', '2', '3', '4', '5', '6', '7':
		v, k := 0, 0
		for k < 3 && p.pos < n && p.src[p.pos] >= '0' && p.src[p.pos] <= '7' {
			v = v*8 + int(p.src[p.pos]-'0')
			p.pos++
			k++
		}
		b.sb.WriteByte(byte(v))
	default:
		b.sb.WriteByte(c)
		p.pos++
	}
}

func (p *shellParser) readDollar(b *wordBuilder, inDQ bool) bool {
	n := len(p.src)
	if p.pos+1 >= n {
		b.sb.WriteByte('$')
		p.pos++
		return true
	}
	d := p.src[p.pos+1]
	switch {
	case d == '(':
		end, ok := riskScanClose(p.src, p.pos+2, ')', 0)
		if !ok {
			p.fail("命令替换 $() 未闭合")
			return false
		}
		inner := p.src[p.pos+2 : end]
		if strings.HasPrefix(inner, "(") && strings.HasSuffix(inner, ")") {
			p.scanText(inner)
			b.variable("$((0))", inDQ)
		} else {
			p.sub(inner)
			b.w.subst = true
			b.sb.WriteString("$()")
			b.tailStart = b.sb.Len()
		}
		p.pos = end + 1
	case d == '{':
		end, ok := riskScanClose(p.src, p.pos+2, '}', 0)
		if !ok {
			p.fail("变量展开 ${} 未闭合")
			return false
		}
		inner := p.src[p.pos+2 : end]
		p.scanText(inner)
		if strings.HasPrefix(inner, "!") {
			b.w.indirect = true
		}
		if strings.Contains(inner, ":?") {
			b.w.guarded = true
		}
		b.variable("${"+inner+"}", inDQ)
		p.pos = end + 1
	case d == '\'' && !inDQ:
		p.pos += 2
		b.quote()
		for p.pos < n && p.src[p.pos] != '\'' {
			c := p.src[p.pos]
			if c == '\\' && p.pos+1 < n {
				p.pos++
				p.ansiEscape(b)
				continue
			}
			b.sb.WriteByte(c)
			p.pos++
		}
		if p.pos >= n {
			p.fail("$'...' 转义字符串未闭合")
			return false
		}
		p.pos++
	case d == '"' && !inDQ:
		p.pos++
	case riskIsIdentStart(d):
		j := p.pos + 1
		for j < n && (riskIsIdentStart(p.src[j]) || riskIsDigit(p.src[j])) {
			j++
		}
		b.variable(p.src[p.pos:j], inDQ)
		p.pos = j
	case riskIsDigit(d) || riskIsSpecialParam(d):
		b.variable(p.src[p.pos:p.pos+2], inDQ)
		p.pos += 2
	default:
		b.sb.WriteByte('$')
		p.pos++
	}
	return true
}

func (p *shellParser) readBacktick(b *wordBuilder) bool {
	j := riskBacktickEnd(p.src, p.pos+1)
	if j < 0 {
		p.fail("反引号未闭合")
		return false
	}
	p.sub(riskUnescapeBacktick(p.src[p.pos+1 : j]))
	b.w.subst = true
	b.sb.WriteString("$()")
	b.tailStart = b.sb.Len()
	p.pos = j + 1
	return true
}

func (p *shellParser) readDQ(b *wordBuilder) bool {
	n := len(p.src)
	p.pos++
	b.quote()
	for p.pos < n {
		c := p.src[p.pos]
		switch c {
		case '"':
			p.pos++
			return true
		case '\\':
			if p.pos+1 < n {
				switch d := p.src[p.pos+1]; d {
				case '$', '`', '"', '\\':
					b.sb.WriteByte(d)
					p.pos += 2
					continue
				case '\n':
					p.pos += 2
					continue
				}
			}
			b.sb.WriteByte('\\')
			p.pos++
		case '$':
			if !p.readDollar(b, true) {
				return false
			}
		case '`':
			if !p.readBacktick(b) {
				return false
			}
		default:
			b.sb.WriteByte(c)
			p.pos++
		}
	}
	p.fail("双引号未闭合")
	return false
}

func (p *shellParser) readWord() (shellWord, bool) {
	b := newWordBuilder()
	n := len(p.src)
loop:
	for p.pos < n {
		c := p.src[p.pos]
		switch c {
		case ' ', '\t', '\n', '\r':
			break loop
		case ';':
			break loop
		case '&', '|', ')':
			if p.dbl {
				b.sb.WriteByte(c)
				p.pos++
				continue
			}
			break loop
		case '(':
			if p.dbl {
				b.sb.WriteByte(c)
				p.pos++
				continue
			}
			cur := b.sb.String()
			if strings.HasSuffix(cur, "=") && b.w.quoteAt < 0 && riskValidIdent(strings.TrimSuffix(strings.TrimSuffix(cur, "="), "+")) {
				end, ok := riskScanClose(p.src, p.pos+1, ')', 0)
				if !ok {
					p.fail("数组赋值未闭合")
					return shellWord{}, false
				}
				p.scanText(p.src[p.pos+1 : end])
				b.sb.WriteString(p.src[p.pos : end+1])
				p.pos = end + 1
				continue
			}
			break loop
		case '<', '>':
			if p.pos+1 < n && p.src[p.pos+1] == '(' {
				end, ok := riskScanClose(p.src, p.pos+2, ')', 0)
				if !ok {
					p.fail("进程替换 <()/>() 未闭合")
					return shellWord{}, false
				}
				p.sub(p.src[p.pos+2 : end])
				b.w.subst = true
				b.sb.WriteString("<()")
				b.tailStart = b.sb.Len()
				p.pos = end + 1
				continue
			}
			if p.dbl {
				b.sb.WriteByte(c)
				p.pos++
				continue
			}
			if b.sb.Len() > 0 && !b.w.quoted && riskAllDigits(b.sb.String()) {
				b.w.fdPrefix = true
			}
			break loop
		case '\\':
			if p.pos+1 >= n {
				b.sb.WriteByte('\\')
				p.pos++
				continue
			}
			d := p.src[p.pos+1]
			if d == '\n' {
				p.pos += 2
				continue
			}
			if d == '\r' && p.pos+2 < n && p.src[p.pos+2] == '\n' {
				p.pos += 3
				continue
			}
			b.quote()
			b.sb.WriteByte(d)
			p.pos += 2
		case '\'':
			j := strings.IndexByte(p.src[p.pos+1:], '\'')
			if j < 0 {
				p.fail("单引号未闭合")
				return shellWord{}, false
			}
			b.quote()
			b.sb.WriteString(p.src[p.pos+1 : p.pos+1+j])
			p.pos += j + 2
		case '"':
			if !p.readDQ(b) {
				return shellWord{}, false
			}
		case '$':
			if !p.readDollar(b, false) {
				return shellWord{}, false
			}
		case '`':
			if !p.readBacktick(b) {
				return shellWord{}, false
			}
		case '*', '?', '[':
			b.w.glob = true
			b.sb.WriteByte(c)
			p.pos++
		default:
			b.sb.WriteByte(c)
			p.pos++
		}
	}
	return b.finish(), true
}

func (p *shellParser) skipBlanks() {
	n := len(p.src)
	for p.pos < n {
		c := p.src[p.pos]
		switch {
		case c == ' ' || c == '\t' || c == '\r':
			p.pos++
		case c == '\\' && p.pos+1 < n && p.src[p.pos+1] == '\n':
			p.pos += 2
		default:
			return
		}
	}
}

func (p *shellParser) readRedirect(cur *shellCmd, fd string) {
	rest := p.src[p.pos:]
	op := ""
	for _, cand := range []string{"&>>", "&>", "<<<", "<<-", "<<", "<&", "<>", ">>", ">|", ">&", ">", "<"} {
		if strings.HasPrefix(rest, cand) {
			op = cand
			break
		}
	}
	if op == "" {
		p.fail("非法重定向语法")
		return
	}
	p.pos += len(op)
	p.skipBlanks()
	w, ok := p.readWord()
	if !ok {
		return
	}
	if w.text == "" && !w.quoted {
		p.fail("重定向缺少目标")
		return
	}
	if op == "<<" || op == "<<-" {
		p.pending = append(p.pending, hereDocSpec{c: cur, delim: w.text, strip: op == "<<-", quoted: w.quoted})
	}
	cur.redirs = append(cur.redirs, shellRedir{op: op, fd: fd, target: w})
}

func (p *shellParser) readHeredocs() {
	for _, h := range p.pending {
		var body strings.Builder
		found := false
		for p.pos < len(p.src) {
			j := strings.IndexByte(p.src[p.pos:], '\n')
			var line string
			if j < 0 {
				line = p.src[p.pos:]
				p.pos = len(p.src)
			} else {
				line = p.src[p.pos : p.pos+j]
				p.pos += j + 1
			}
			cmp := strings.TrimSuffix(line, "\r")
			if h.strip {
				cmp = strings.TrimLeft(cmp, "\t")
			}
			if cmp == h.delim {
				found = true
				break
			}
			body.WriteString(line)
			body.WriteByte('\n')
		}
		if !found {
			p.fail("here-document 缺少结束分隔符")
		}
		h.c.heredoc += body.String()
		if !h.quoted {
			p.scanText(body.String())
		}
	}
	p.pending = nil
}

func (p *shellParser) readCasePattern() {
	p.casePat = false
	p.skipBlanks()
	for p.pos < len(p.src) && p.err == "" {
		p.skipBlanks()
		if p.pos >= len(p.src) {
			break
		}
		c := p.src[p.pos]
		switch c {
		case '\n':
			p.pos++
			p.casePat = true
			p.readHeredocs()
			return
		case ')':
			p.pos++
			return
		case '|', '(':
			p.pos++
			continue
		}
		if strings.HasPrefix(p.src[p.pos:], "esac") {
			e := p.pos + 4
			if e >= len(p.src) || strings.IndexByte(" \t\n;", p.src[e]) >= 0 {
				if p.caseDepth > 0 {
					p.caseDepth--
				}
				p.pos = e
				return
			}
		}
		before := p.pos
		_, ok := p.readWord()
		if !ok {
			return
		}
		if p.pos == before {
			p.fail("case 模式包含意外字符")
			return
		}
	}
}

func (p *shellParser) addWord(cur *shellCmd, w shellWord) (flush bool) {
	cur.words = append(cur.words, w)
	if p.dbl && w.text == "]]" && !w.quoted {
		p.dbl = false
	}
	if cur.nameIdx == len(cur.words)-1 {
		if w.isAssign() || (!w.quoted && shellReservedWords[w.text]) {
			cur.nameIdx++
			if w.text == "esac" && !w.quoted && p.caseDepth > 0 {
				p.caseDepth--
			}
			return false
		}
		if !w.quoted {
			switch w.text {
			case "[[":
				p.dbl = true
				cur.noexec = true
			case "case", "for", "select", "function":
				cur.noexec = true
			}
		}
		return false
	}
	nm := cur.nameIdx
	if nm < len(cur.words) && cur.words[nm].text == "function" && len(cur.words) == nm+2 {
		if p.funcs == nil {
			p.funcs = map[string]bool{}
		}
		p.funcs[w.text] = true
		return true
	}
	if nm < len(cur.words) && cur.words[nm].text == "case" && !cur.words[nm].quoted &&
		len(cur.words) == nm+3 && w.text == "in" && !w.quoted {
		p.caseDepth++
		p.casePat = true
		return true
	}
	return false
}

func (p *shellParser) run() {
	cur := &shellCmd{}
	var pipe []*shellCmd
	lastPipe := false
	flush := func(keep bool) {
		if len(cur.words) > 0 || len(cur.redirs) > 0 {
			pipe = append(pipe, cur)
		}
		cur = &shellCmd{}
		if !keep && len(pipe) > 0 {
			p.pipes = append(p.pipes, pipe)
			pipe = nil
		}
		lastPipe = keep
	}
	n := len(p.src)
	for p.err == "" {
		p.skipBlanks()
		if p.pos >= n {
			break
		}
		c := p.src[p.pos]
		atStart := len(cur.words) == 0 && len(cur.redirs) == 0
		if p.casePat && atStart {
			p.readCasePattern()
			continue
		}
		if p.dbl && c == '\n' {
			p.pos++
			continue
		}
		if !p.dbl {
			rest := p.src[p.pos:]
			switch c {
			case '#':
				for p.pos < n && p.src[p.pos] != '\n' {
					p.pos++
				}
				continue
			case '\n':
				p.pos++
				p.readHeredocs()
				if !lastPipe || len(cur.words) > 0 || len(cur.redirs) > 0 {
					flush(false)
				}
				continue
			case ';':
				p.pos++
				arm := false
				if p.pos < n && p.src[p.pos] == ';' {
					p.pos++
					arm = true
					if p.pos < n && p.src[p.pos] == '&' {
						p.pos++
					}
				} else if p.pos < n && p.src[p.pos] == '&' {
					p.pos++
					arm = true
				}
				flush(false)
				if arm && p.caseDepth > 0 {
					p.casePat = true
				}
				continue
			case '&':
				if strings.HasPrefix(rest, "&&") {
					p.pos += 2
					flush(false)
					continue
				}
				if strings.HasPrefix(rest, "&>") {
					p.readRedirect(cur, "")
					continue
				}
				p.pos++
				flush(false)
				continue
			case '|':
				switch {
				case strings.HasPrefix(rest, "||"):
					p.pos += 2
					flush(false)
				case strings.HasPrefix(rest, "|&"):
					p.pos += 2
					flush(true)
				default:
					p.pos++
					flush(true)
				}
				continue
			case '(':
				if atStart && strings.HasPrefix(rest, "((") {
					end, ok := riskScanClose(p.src, p.pos+1, ')', 0)
					if !ok {
						p.fail("算术块 (()) 未闭合")
						continue
					}
					p.scanText(p.src[p.pos+1 : end])
					p.pos = end + 1
					continue
				}
				if len(cur.words) == 1 && len(cur.redirs) == 0 {
					q := p.pos + 1
					for q < n && (p.src[q] == ' ' || p.src[q] == '\t') {
						q++
					}
					if q < n && p.src[q] == ')' {
						if p.funcs == nil {
							p.funcs = map[string]bool{}
						}
						p.funcs[cur.words[0].text] = true
						cur = &shellCmd{}
						p.pos = q + 1
						continue
					}
				}
				p.pos++
				p.parens++
				flush(false)
				continue
			case ')':
				p.pos++
				p.parens--
				if p.parens < 0 {
					if p.caseDepth > 0 {
						p.parens = 0
					} else {
						p.fail("括号 ) 不配对")
					}
				}
				flush(false)
				continue
			case '<', '>':
				if !(p.pos+1 < n && p.src[p.pos+1] == '(') {
					p.readRedirect(cur, "")
					continue
				}
			}
		}
		before := p.pos
		w, ok := p.readWord()
		if !ok {
			break
		}
		if w.fdPrefix {
			p.readRedirect(cur, w.text)
			continue
		}
		if p.pos == before {
			p.fail("命令存在无法解析的意外字符")
			break
		}
		if p.addWord(cur, w) {
			flush(false)
		}
	}
	p.readHeredocs()
	flush(false)
	if p.err == "" && p.parens > 0 {
		p.fail("括号 ( 未闭合")
	}
	if p.err == "" && p.dbl {
		p.fail("条件块 [[ 未闭合")
	}
}
