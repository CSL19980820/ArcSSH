package mcpcore

import "strings"

type riskStdinKind uint8

const (
	riskInNone riskStdinKind = iota
	riskInPipe
	riskInFile
	riskInHere
)

type riskStdin struct {
	kind riskStdinKind
	text string
}

type riskCall struct {
	s     *riskState
	name  string
	args  []shellWord
	in    riskStdin
	depth int
	label string
	subAt int
}

func (c *riskCall) inner(ws []shellWord, a *riskAcc) {
	c.s.words(ws, riskStdin{}, c.depth+1, a)
}

func (c *riskCall) optArgs(name string) map[string]bool {
	if r := riskRules[name]; r != nil {
		return r.optArg
	}
	return nil
}

type riskState struct {
	budget int
	funcs  map[string]bool
}

func classifyShellCommand(command string) (riskAcc, bool) {
	st := &riskState{budget: workBudget}
	var a riskAcc
	src := command
	hasParseOrBoundRisk := false

	if len(src) > maxRiskInput {
		hasParseOrBoundRisk = true
		a.add(riskHigh, "命令长度超过 8 KiB 审查上限，已按高危处理", "请拆分为多条更简短的命令分步执行")
		src = src[:maxRiskInput]
	}
	if strings.IndexByte(src, 0) >= 0 {
		hasParseOrBoundRisk = true
		a.add(riskHigh, "命令包含非法 NUL 空字节", "请移除命令中的不可见控制字符后重试")
	}
	if isForkBombText(src) {
		a.add(riskCritical, "检测到 Fork 炸弹模式，可能耗尽系统进程资源", "请勿执行自我复制管道命令")
	}
	subAcc, subErr := st.analyzeWithStatus(src, 0)
	if subErr {
		hasParseOrBoundRisk = true
	}
	a.merge(subAcc)

	// Guard against unparsed/embedded SQL DELETE without WHERE clause.
	upper := strings.ToUpper(src)
	if strings.Contains(upper, "DELETE ") && !strings.Contains(upper, " WHERE ") {
		a.add(riskHigh, "检测到未带 WHERE 条件的 DELETE 语句", "请补充精确的 WHERE 条件或先用 SELECT 核对影响范围")
	}
	return a, hasParseOrBoundRisk
}

func isForkBombText(src string) bool {
	compact := strings.Join(strings.Fields(src), "")
	if !strings.Contains(compact, "(){") || !strings.Contains(compact, "|") {
		return false
	}
	return strings.Contains(compact, ":(){:|:&};:") ||
		strings.Contains(compact, ":(){:|:&}") ||
		strings.Contains(compact, "(){.|.&}")
}

func (s *riskState) analyze(src string, depth int) riskAcc {
	a, _ := s.analyzeWithStatus(src, depth)
	return a
}

func (s *riskState) analyzeWithStatus(src string, depth int) (riskAcc, bool) {
	var a riskAcc
	hadErr := false
	if depth > maxRiskDepth {
		a.add(riskHigh, "命令嵌套层级过深（超过 10 层），已拒绝静默降级", "请将多层嵌套命令拆分为单层操作")
		return a, true
	}
	if s.budget--; s.budget < 0 {
		a.add(riskHigh, "命令解析复杂度超出预算上限（4000 步），已按高危阻断", "请简化命令结构后重试")
		return a, true
	}
	p := &shellParser{s: s, src: src, depth: depth}
	p.run()
	a.merge(p.acc)
	if p.err != "" {
		hadErr = true
		a.add(riskHigh, "命令存在语法错误或未闭合结构: "+p.err, "请检查引号、括号与重定向语法后重写")
	}
	saved := s.funcs
	if len(p.funcs) > 0 {
		merged := make(map[string]bool, len(saved)+len(p.funcs))
		for k := range saved {
			merged[k] = true
		}
		for k := range p.funcs {
			merged[k] = true
		}
		s.funcs = merged
	}
	defer func() { s.funcs = saved }()
	for _, pl := range p.pipes {
		s.pipeline(pl, depth, &a)
		if len(p.funcs) > 0 && len(pl) >= 2 {
			n := 0
			for _, c := range pl {
				if c.nameIdx < len(c.words) && p.funcs[c.words[c.nameIdx].text] {
					n++
				}
			}
			if n >= 2 {
				a.add(riskCritical, "检测到递归管道函数（Fork 炸弹风险）", "请勿将函数在管道中自我调用")
			}
		}
	}
	return a, hadErr
}

func riskFeedText(prev *shellCmd) string {
	text := prev.heredoc
	if prev.nameIdx < len(prev.words) {
		cmdName := riskBaseName(prev.words[prev.nameIdx].text)
		switch cmdName {
		case "echo":
			for _, w := range prev.words[prev.nameIdx+1:] {
				if strings.HasPrefix(w.text, "-") && len(w.text) <= 3 {
					continue
				}
				text += " " + w.text
			}
		case "printf":
			args := prev.words[prev.nameIdx+1:]
			// Skip leading flags such as -v VAR; keep literal format/argument text.
			i := 0
			for i < len(args) && strings.HasPrefix(args[i].text, "-") && len(args[i].text) <= 3 {
				if args[i].text == "-v" {
					i += 2
					continue
				}
				i++
			}
			if i < len(args) {
				if strings.Contains(args[i].text, "%") && i+1 < len(args) {
					for _, arg := range args[i+1:] {
						text += " " + arg.text
					}
				} else {
					for _, arg := range args[i:] {
						text += " " + arg.text
					}
				}
			}
		}
	}
	for _, r := range prev.redirs {
		if r.op == "<<<" {
			text += " " + r.target.text
		}
	}
	return text
}

func (s *riskState) pipeline(pl []*shellCmd, depth int, a *riskAcc) {
	for i, c := range pl {
		in := riskStdin{}
		if i > 0 {
			in = riskStdin{riskInPipe, riskFeedText(pl[i-1])}
		}
		for _, r := range c.redirs {
			switch r.op {
			case "<<", "<<-":
				in = riskStdin{riskInHere, c.heredoc}
			case "<<<":
				in = riskStdin{riskInHere, r.target.text}
			case "<":
				in = riskStdin{riskInFile, ""}
			}
		}
		s.command(c, in, depth, a)
	}
}

func (s *riskState) command(c *shellCmd, in riskStdin, depth int, a *riskAcc) {
	for _, r := range c.redirs {
		if r.target.subst {
			a.add(riskHigh, "重定向目标包含动态命令替换或进程替换", "请改用明确静态路径或拆分为独立步骤执行")
		}
		switch r.op {
		case ">", ">>", ">|", "&>", "&>>", "<>":
			s.writeTarget(r.target, "输出重定向", a)
		case ">&":
			if t := r.target.text; t != "-" && !riskAllDigits(t) {
				s.writeTarget(r.target, "输出重定向", a)
			}
		}
	}
	for _, w := range c.words {
		if w.subst {
			a.add(riskHigh, "命令包含动态命令替换 $()、反引号或进程替换（存在隐式执行风险）", "请展开为静态字面命令或拆分为独立操作执行")
			break
		}
	}
	for _, w := range c.words[:c.nameIdx] {
		if w.isAssign() {
			riskCheckAssignment(w, a)
		}
	}
	if c.noexec || c.nameIdx >= len(c.words) {
		return
	}
	ws := c.words[c.nameIdx:]
	s.words(ws, in, depth, a)
	for _, w := range ws {
		for _, alt := range riskExpandBraces(w.text, 32, 0) {
			p, _ := riskNormPath(alt)
			if riskIsCredWord(alt) || riskIsCredWord(p) {
				a.add(riskHigh, "命令访问系统敏感凭据或私钥路径 ("+riskShort(alt)+")", "避免直接在命令输出中读取敏感凭据")
				break
			}
		}
	}
}

var riskyEnvNames = riskSet("LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT BASH_ENV ENV PROMPT_COMMAND SHELLOPTS BASHOPTS IFS PS4 PERL5OPT PERL5LIB PYTHONSTARTUP PYTHONPATH NODE_OPTIONS RUBYOPT GIT_SSH_COMMAND GIT_EXTERNAL_DIFF")

func riskCheckAssignment(w shellWord, a *riskAcc) {
	eq := strings.IndexByte(w.text, '=')
	if eq <= 0 {
		return
	}
	name := strings.TrimSuffix(w.text[:eq], "+")
	if riskyEnvNames[name] {
		a.add(riskHigh, "设置危险前置环境变量 "+name+"，可能劫持命令或程序执行路径", "请移除危险环境变量后再执行只读诊断")
	}
}

func (s *riskState) writeTarget(w shellWord, why string, a *riskAcc) {
	for _, alt := range riskExpandBraces(w.text, 32, 0) {
		p, _ := riskNormPath(alt)
		switch {
		case riskBenignDev(p):
			continue
		case p == "/proc/sysrq-trigger":
			a.add(riskCritical, why+"写入 /proc/sysrq-trigger（可能立即触发内核崩溃或重启）", "禁止写入 sysrq-trigger")
		case riskIsBlockDev(p):
			a.add(riskCritical, why+"直接写入原始块设备 ("+riskShort(p)+")，将不可逆损毁磁盘分区", "请先使用 lsblk 确认目标，改用普通文件或只读检查")
		case riskIsCriticalWritePath(p):
			a.add(riskCritical, why+"覆盖核心凭据、SSH 配置或系统锁死敏感文件 ("+riskShort(p)+")", "请先备份原文件并保持第二条 SSH 会话连接后再谨慎变更")
		case strings.HasPrefix(p, "/dev/"):
			a.add(riskHigh, why+"写入系统设备节点 ("+riskShort(p)+")", "")
		case riskIsLockoutSensitive(p):
			a.add(riskHigh, why+"修改安全敏感配置文件 ("+riskShort(p)+")", "请先备份并保持备用会话开启")
		case riskInSystemTree(p):
			a.add(riskHigh, why+"写入系统目录 ("+riskShort(p)+")", "")
		default:
			a.add(riskMedium, why+"写入远端文件 ("+riskShort(p)+")", "如仅需查看内容，建议直接打印到终端而非写文件")
		}
	}
	if w.dyn() {
		a.add(riskMedium, why+"目标路径由变量动态拼接", "")
	}
}

var (
	riskShellBins = riskSet("sh bash zsh dash ksh ash csh tcsh fish mksh rbash rsh")
	riskInterp    = riskSet("python python2 python3 pypy pypy3 perl ruby node nodejs php lua luajit deno bun tclsh Rscript julia irb ipython osascript expect")
)

func riskIsInterpreter(name string) bool {
	if riskInterp[name] {
		return true
	}
	for _, pre := range []string{"python3.", "python2.", "perl5.", "ruby3."} {
		if strings.HasPrefix(name, pre) {
			return true
		}
	}
	return false
}

func (s *riskState) words(ws []shellWord, in riskStdin, depth int, a *riskAcc) {
	if s.budget--; s.budget < 0 {
		a.add(riskHigh, "命令解析复杂度超出预算上限，已按高危阻断", "请拆分简化命令")
		return
	}
	if depth > maxRiskDepth {
		a.add(riskHigh, "命令嵌套层级过深，已按高危阻断", "请拆分多层包装命令")
		return
	}
	for len(ws) > 0 && ws[0].isAssign() {
		riskCheckAssignment(ws[0], a)
		ws = ws[1:]
	}
	if len(ws) == 0 {
		return
	}
	n := ws[0]
	args := ws[1:]
	if n.dyn() || n.glob || n.indirect {
		a.add(riskHigh, "命令名包含变量展开、通配符或命令替换（存在混淆绕过风险）", "请直接书写明确的字面命令名称")
		for _, w := range args {
			if w.text == "/" || w.text == "/*" || w.text == "~" {
				a.add(riskCritical, "动态构造命令作用于系统根目录或家目录", "请先明确命令与目标路径")
				break
			}
		}
		return
	}
	name := riskBaseName(n.text)
	if s.funcs[n.text] && riskLookupRule(name) == nil && riskWrappers[name] == nil && !riskShellBins[name] && !riskIsInterpreter(name) {
		return
	}
	if strings.Contains(n.text, "/init.d/") {
		args = append([]shellWord{{text: name, quoteAt: -1}}, args...)
		name = "service"
	}
	c := &riskCall{s: s, name: name, args: args, in: in, depth: depth, label: name, subAt: -1}
	switch {
	case riskWrappers[name] != nil:
		s.wrapper(riskWrappers[name], c, a)
		return
	case riskShellBins[name]:
		s.shell(c, a)
		return
	case riskIsInterpreter(name):
		s.interpreter(c, a)
		return
	}
	r := riskLookupRule(name)
	if r == nil {
		if strings.Contains(n.text, "/") {
			a.add(riskHigh, "无法预判 "+riskShort(name)+" 会修改哪些内容", "请先核对程序来源或脚本内容")
		} else {
			a.add(riskMedium, "未收录的命令 "+riskShort(name)+"，默认按变更类操作审查", "")
		}
		return
	}
	s.applyRule(r, c, a)
}

func riskLevelPhrase(l riskLevel) string {
	switch l {
	case riskMedium:
		return "可能修改文件、配置或系统状态"
	case riskHigh:
		return "包含删除、提权、服务变更或不可逆风险"
	case riskCritical:
		return "可能导致系统锁死、硬件毁损或灾难性数据丢失"
	}
	return "只读安全检查"
}

func (s *riskState) applyRule(r *riskRule, c *riskCall, a *riskAcc) {
	lvl := r.level
	c.label = c.name
	c.subAt = -1
	if len(r.subs) > 0 || len(r.nested) > 0 {
		if at := riskFindSub(c.args, r.optArg, r.subIdx); at >= 0 {
			c.subAt = at
			sub := c.args[at].text
			c.label = c.name + " " + riskShort(sub)
			if l, ok := r.subs[sub]; ok {
				lvl = l
			} else if r.hasDef {
				lvl = r.def
			}
			if nr := r.nested[sub]; nr != nil {
				nc := *c
				nc.name = c.label
				nc.args = c.args[at+1:]
				s.applyRule(nr, &nc, a)
				return
			}
		}
	}
	for _, f := range r.flags {
		if riskHasFlag(c.args, f.short, f.long...) {
			a.add(f.level, c.label+": "+f.why, r.safer)
			if f.level > lvl {
				lvl = f.level
			}
		}
	}
	reason := c.label + ": " + riskLevelPhrase(lvl)
	switch c.label {
	case "systemctl start":
		reason = "将启动指定服务"
	case "systemctl restart":
		reason = "重启服务可能中断当前请求"
	case "systemctl reload":
		reason = "将重新加载服务配置"
	case "systemctl stop":
		reason = "停止后服务将不可用"
	}
	a.add(lvl, reason, r.safer)
	if r.check != nil {
		r.check(c, a)
	}
}

type riskWrapSpec struct {
	level  riskLevel
	optArg map[string]bool
	pos    int
	env    bool
	script bool
	why    string
	safer  string
}

func (s *riskState) wrapper(w *riskWrapSpec, c *riskCall, a *riskAcc) {
	if c.name == "command" && riskHasFlag(c.args, "vV") {
		return
	}
	a.add(w.level, c.name+": "+w.why, w.safer)
	args := c.args
	posLeft := w.pos
	i := 0
	for i < len(args) {
		t := args[i].text
		if t == "--" {
			i++
			break
		}
		if len(t) > 1 && t[0] == '-' {
			if w.optArg[t] {
				i++
			}
			i++
			continue
		}
		if w.env && args[i].isAssign() {
			riskCheckAssignment(args[i], a)
			i++
			continue
		}
		if posLeft > 0 {
			posLeft--
			i++
			continue
		}
		break
	}
	if i > len(args) {
		i = len(args)
	}
	inner := args[i:]
	if len(inner) == 0 {
		return
	}
	if w.script {
		parts := make([]string, 0, len(inner))
		for _, x := range inner {
			if x.dyn() {
				a.add(riskHigh, c.name+" 执行由变量动态拼接的命令行", "请展开字面命令后再执行")
				return
			}
			parts = append(parts, x.text)
		}
		a.merge(s.analyze(strings.Join(parts, " "), c.depth+1))
		return
	}
	in := c.in
	if c.name == "xargs" {
		in = riskStdin{}
	}
	s.words(inner, in, c.depth+1, a)
}

func (s *riskState) shell(c *riskCall, a *riskAcc) {
	args := c.args
	hasC := false
	i := 0
	for i < len(args) {
		t := args[i].text
		if t == "--" {
			i++
			break
		}
		if len(t) > 1 && (t[0] == '-' || t[0] == '+') {
			if t[0] == '-' && t[1] != '-' && strings.IndexByte(t, 'c') >= 0 {
				hasC = true
			}
			if t == "-o" || t == "+o" || t == "-O" || t == "+O" || t == "--rcfile" || t == "--init-file" {
				i++
			}
			i++
			continue
		}
		break
	}
	if i > len(args) {
		i = len(args)
	}
	rest := args[i:]
	if hasC {
		if len(rest) == 0 {
			a.add(riskHigh, c.name+" -c 缺少可执行脚本参数", "")
			return
		}
		sc := rest[0]
		if sc.dyn() {
			a.add(riskHigh, c.name+" -c 执行变量或命令替换拼接脚本", "请将待执行脚本改为字面命令")
			return
		}
		a.add(riskHigh, c.name+" -c 通过子外壳执行命令存在间接执行绕过风险", "请直接执行具体命令而非通过 "+c.name+" -c 包装")
		a.merge(s.analyze(sc.text, c.depth+1))
		return
	}
	if len(rest) == 0 && len(args) > 0 {
		allInfo := true
		for _, x := range args {
			if x.text != "--version" && x.text != "--help" && x.text != "-version" {
				allInfo = false
			}
		}
		if allInfo {
			return
		}
	}
	switch c.in.kind {
	case riskInPipe:
		a.add(riskHigh, "通过管道向 "+c.name+" 喂入命令流执行（存在间接代码执行风险）", "请先查看文本内容，确认后直接执行具体命令")
	case riskInHere:
		a.add(riskHigh, "通过 here-document/here-string 向 "+c.name+" 喂入脚本执行", "请审阅脚本内容后直接执行单步命令")
	case riskInFile:
		a.add(riskHigh, c.name+" 从文件或标准输入读取脚本执行", "")
	default:
		if len(rest) > 0 {
			a.add(riskHigh, "通过 "+c.name+" 执行无法静态审阅的脚本文件", "请先查看脚本内容后再执行")
		} else {
			a.add(riskHigh, "启动交互式 "+c.name+" 会话", "")
		}
	}
	if c.in.text != "" {
		a.merge(s.analyze(c.in.text, c.depth+1))
	}
}

func (s *riskState) interpreter(c *riskCall, a *riskAcc) {
	if len(c.args) == 1 {
		switch c.args[0].text {
		case "--version", "-V", "-v", "--help", "-h", "-version":
			return
		}
	}
	if c.in.kind == riskInPipe {
		a.add(riskHigh, "通过管道向解释器 "+c.name+" 喂入代码执行", "请先保存并审查脚本后再执行")
		return
	}
	a.add(riskHigh, c.name+" 执行脚本或内联代码，无法静态保证只读安全", "请先审查脚本内容后再执行")
}

func riskHasFlag(args []shellWord, short string, long ...string) bool {
	for _, w := range args {
		t := w.text
		if t == "--" {
			return false
		}
		if len(t) < 2 || t[0] != '-' {
			continue
		}
		if t[1] == '-' {
			name := t
			if i := strings.IndexByte(t, '='); i > 0 {
				name = t[:i]
			}
			for _, l := range long {
				if name == l {
					return true
				}
			}
			continue
		}
		for j := 1; j < len(t); j++ {
			if strings.IndexByte(short, t[j]) >= 0 {
				return true
			}
		}
	}
	return false
}

func riskPositional(args []shellWord, optArg map[string]bool) []shellWord {
	var out []shellWord
	for i := 0; i < len(args); i++ {
		t := args[i].text
		if t == "--" {
			out = append(out, args[i+1:]...)
			break
		}
		if len(t) > 1 && t[0] == '-' {
			if optArg[t] {
				i++
			}
			continue
		}
		out = append(out, args[i])
	}
	return out
}

func riskFindSub(args []shellWord, optArg map[string]bool, idx int) int {
	n := 0
	for i := 0; i < len(args); i++ {
		t := args[i].text
		if t == "--" {
			if i+1+(idx-n) < len(args) {
				return i + 1 + (idx - n)
			}
			return -1
		}
		if len(t) > 1 && t[0] == '-' {
			if optArg[t] {
				i++
			}
			continue
		}
		if n == idx {
			return i
		}
		n++
	}
	return -1
}

func riskJoinText(ws []shellWord) string {
	parts := make([]string, len(ws))
	for i, w := range ws {
		parts[i] = w.text
	}
	return strings.Join(parts, " ")
}

func riskAnyDyn(ws []shellWord) bool {
	for _, w := range ws {
		if w.dyn() {
			return true
		}
	}
	return false
}

// ============================================================================
// Command rules, wrappers, git/docker/kubectl subcommands & anti-lockout checks
// ============================================================================

type riskFlagRule struct {
	short string
	long  []string
	level riskLevel
	why   string
}

type riskRule struct {
	level  riskLevel
	subs   map[string]riskLevel
	subIdx int
	def    riskLevel
	hasDef bool
	optArg map[string]bool
	nested map[string]*riskRule
	flags  []riskFlagRule
	check  func(c *riskCall, a *riskAcc)
	safer  string
}

type riskSubSet struct {
	l     riskLevel
	names string
}

func riskSubs(sets ...riskSubSet) map[string]riskLevel {
	m := map[string]riskLevel{}
	for _, s := range sets {
		for _, n := range strings.Fields(s.names) {
			m[n] = s.l
		}
	}
	return m
}

func rSub(l riskLevel, names string) riskSubSet { return riskSubSet{l, names} }

var (
	riskRules    = map[string]*riskRule{}
	riskWrappers = map[string]*riskWrapSpec{}
)

func regRisk(names string, r *riskRule) {
	for _, n := range strings.Fields(names) {
		riskRules[n] = r
	}
}

func regRiskLow(names string) { regRisk(names, &riskRule{level: riskLow}) }

func riskLookupRule(name string) *riskRule {
	if r := riskRules[name]; r != nil {
		return r
	}
	for _, pre := range []string{"mkfs", "fsck", "mkswap"} {
		if strings.HasPrefix(name, pre) {
			return riskRules[pre]
		}
	}
	return nil
}

func regWrap(names string, w *riskWrapSpec) {
	for _, n := range strings.Fields(names) {
		riskWrappers[n] = w
	}
}

const (
	saferRmTip     = "请先用 ls 核实待删除清单，仅对确认的显式路径或使用 ${VAR:?} 守卫后再操作"
	saferNoSudoTip = "如非必要，请尝试不使用特权提权执行只读检查"
)

func init() {
	regWrap("sudo", &riskWrapSpec{level: riskHigh, why: "以更高特权（通常为 root）运行命令", env: true, safer: saferNoSudoTip,
		optArg: riskSet("-u -g -h -p -C -T -r -t -U -D -R")})
	regWrap("doas", &riskWrapSpec{level: riskHigh, why: "以其他用户身份提权运行命令", optArg: riskSet("-u -C"), safer: saferNoSudoTip})
	regWrap("pkexec", &riskWrapSpec{level: riskHigh, why: "通过 PolicyKit 提权运行命令", optArg: riskSet("--user"), safer: saferNoSudoTip})
	regWrap("runuser", &riskWrapSpec{level: riskHigh, why: "以指定用户身份运行命令", optArg: riskSet("-u -g -G -s -l")})
	regWrap("chroot", &riskWrapSpec{level: riskHigh, why: "在切换的根目录下执行命令", pos: 1})
	regWrap("env", &riskWrapSpec{level: riskLow, why: "修改环境变量并执行命令", env: true, optArg: riskSet("-u -C -S")})
	regWrap("nohup setsid fakeroot unbuffer chronic busybox builtin exec time", &riskWrapSpec{level: riskLow, why: "通过执行外壳启动目标命令", optArg: riskSet("-a -f -o")})
	regWrap("command", &riskWrapSpec{level: riskLow, why: "绕过别名查找执行命令"})
	regWrap("nice", &riskWrapSpec{level: riskLow, why: "调整进程优先级运行命令", optArg: riskSet("-n")})
	regWrap("ionice", &riskWrapSpec{level: riskLow, why: "调整 I/O 优先级运行命令", optArg: riskSet("-c -n -p -P -u")})
	regWrap("stdbuf", &riskWrapSpec{level: riskLow, why: "调整标准流缓冲方式运行命令", optArg: riskSet("-i -o -e")})
	regWrap("timeout", &riskWrapSpec{level: riskLow, why: "限时运行目标命令", pos: 1, optArg: riskSet("-s -k")})
	regWrap("flock", &riskWrapSpec{level: riskLow, why: "持文件锁运行目标命令", pos: 1, optArg: riskSet("-w -E")})
	regWrap("taskset", &riskWrapSpec{level: riskLow, why: "绑定 CPU 亲和性运行命令", pos: 1, optArg: riskSet("-c")})
	regWrap("xargs", &riskWrapSpec{level: riskLow, why: "按输入批量构造参数运行目标命令", optArg: riskSet("-n -I -L -P -d -E -s -a -J -R -S")})
	regWrap("watch", &riskWrapSpec{level: riskLow, why: "周期性重复执行命令行", optArg: riskSet("-n -w"), script: true})
	regWrap("parallel", &riskWrapSpec{level: riskHigh, why: "并发生成并执行批处理命令，无法完整审计参数展开", optArg: riskSet("-j -S -a")})

	// Read-only diagnostic & inspection commands
	regRiskLow(`ls ll la dir vdir cat tac bat nl head tail less more most grep egrep fgrep zgrep rg ag ack ps pgrep pidof jps top htop btop atop iotop
		df du free uptime uname whoami id groups pwd echo printf date stat wc sort uniq cut tr paste column fold fmt expand unexpand comm diff cmp
		md5sum sha1sum sha224sum sha256sum sha384sum sha512sum b2sum cksum sum shasum md5 file which type whereis whence hash
		basename dirname realpath readlink pathchk lsblk lsof lscpu lsmod lspci lsusb lsipc lsns lslogins lsattr lsscsi lshw dmidecode inxi
		getfacl getfattr findmnt blkid mountpoint w who users last lastb lastlog finger vmstat iostat mpstat sar nproc getconf locale arch
		nslookup dig host whois ping ping6 traceroute traceroute6 tracepath mtr ss netstat ifstat nstat arp printenv tree jq xxd hexdump od
		strings seq sleep true false : test [ yes tty clear tput history man help info apropos whatis tldr cal ncal bc dc expr factor numfmt
		getent logname readelf objdump nm ldd size sensors smartctl systemd-analyze apt-cache apt-file dpkg-query modinfo rev shuf
		base64 base32 zcat zless bzcat xzcat lz4cat zipinfo cd pushd popd dirs export unset set shift read local declare typeset readonly let
		return exit break continue wait jobs fg bg umask ulimit shopt unalias disown mapfile readarray getopts sha3sum pr tsort
		ntpq chronyc lvs vgs pvs lvdisplay vgdisplay pvdisplay lvscan vgscan pvscan lvmdiskscan showmount zdump iwconfig iwlist`)

	regRisk("java", &riskRule{level: riskHigh, check: func(c *riskCall, a *riskAcc) {
		if len(c.args) == 1 {
			switch c.args[0].text {
			case "-version", "--version", "-showversion", "-h", "-help", "--help":
				a.level = riskLow
				a.es = nil
				return
			}
		}
	}})
	regRisk("redis-cli", &riskRule{level: riskMedium, check: riskRedisCheck})
	regRisk("flushall flushdb slaveof replicaof", &riskRule{level: riskHigh})

	// Writers, deleters & mutators
	regRisk("rm", &riskRule{level: riskHigh, check: riskRmCheck, safer: saferRmTip})
	regRisk("rmdir unlink", &riskRule{level: riskHigh, check: riskRmCheck, safer: saferRmTip})
	regRisk("shred", &riskRule{level: riskHigh, check: riskShredCheck, safer: saferRmTip})
	regRisk("mv", &riskRule{level: riskMedium, check: riskMvCheck})
	regRisk("cp", &riskRule{level: riskMedium, check: riskMvCheck})
	regRisk("rsync", &riskRule{level: riskMedium, check: riskRsyncCheck})
	regRisk("tee", &riskRule{level: riskLow, check: riskWriterCheck})
	regRisk("touch mkdir install ln mktemp mkfifo patch split csplit rename", &riskRule{level: riskMedium, check: riskWriterCheck})
	regRisk("truncate mknod", &riskRule{level: riskHigh, check: riskWriterCheck})
	regRisk("dd", &riskRule{level: riskLow, check: riskDdCheck, safer: "请先用 lsblk 核实 of= 目标，先写入普通文件后再核对"})
	regRisk("ddrescue", &riskRule{level: riskHigh, check: riskWriterCheck})
	regRisk("chmod chown chgrp", &riskRule{level: riskHigh, check: riskChmodCheck})
	regRisk("chattr setfacl setcap chcon semanage setenforce", &riskRule{level: riskHigh})
	regRisk("restorecon", &riskRule{level: riskMedium})
	regRisk("find", &riskRule{level: riskLow, check: riskFindCheck})
	regRisk("tar bsdtar", &riskRule{level: riskLow, check: riskTarCheck})
	regRisk("sed", &riskRule{level: riskLow, check: riskSedCheck})
	regRisk("awk gawk mawk nawk", &riskRule{level: riskLow, check: riskAwkCheck})
	regRisk("yq", &riskRule{level: riskLow, flags: []riskFlagRule{{short: "i", long: []string{"--inplace"}, level: riskMedium, why: "就地修改文件"}}})
	regRisk("sort", &riskRule{level: riskLow, flags: []riskFlagRule{{short: "o", long: []string{"--output"}, level: riskMedium, why: "将排序结果写入文件"}}})
	regRisk("uniq", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if len(riskPositional(c.args, riskSet("-f -s -w"))) >= 2 {
			a.add(riskMedium, "uniq 将结果写入输出文件", "")
		}
	}})
	regRisk("gzip gunzip bzip2 bunzip2 xz unxz zstd lz4", &riskRule{level: riskLow, check: riskCompressCheck})
	regRisk("unzip", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if !riskHasFlag(c.args, "ltpZ") {
			a.add(riskMedium, "unzip 解压文件可能覆盖已有目标", "建议先用 unzip -l 查看压缩包目录")
		}
	}})
	regRisk("zip 7z 7za 7zr cpio ar", &riskRule{level: riskMedium})
	regRisk("curl", &riskRule{level: riskLow, check: riskCurlCheck})
	regRisk("wget wget2", &riskRule{level: riskLow, check: riskWgetCheck})
	regRisk("dmesg", &riskRule{level: riskLow, flags: []riskFlagRule{{short: "cC", long: []string{"--clear", "--read-clear"}, level: riskMedium, why: "清空内核环形日志"}}})
	regRisk("fuser", &riskRule{level: riskLow, flags: []riskFlagRule{{short: "k", long: []string{"--kill"}, level: riskHigh, why: "终止占用文件或端口的进程"}}})
	regRisk("make gmake ninja just", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if !riskHasFlag(c.args, "npq", "--dry-run", "--just-print", "--recon", "--print-data-base", "--question") {
			a.add(riskHigh, c.name+" 将执行构建脚本中的未知命令", "请先执行 "+c.name+" -n 预览步骤")
		}
	}})
	regRisk("hostname", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if len(riskPositional(c.args, nil)) > 0 || riskHasFlag(c.args, "Fb", "--file") {
			a.add(riskHigh, "hostname: 修改主机名", "")
		}
	}})
	regRisk("date", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		for _, w := range riskPositional(c.args, riskSet("-d -r -f")) {
			if !strings.HasPrefix(w.text, "+") {
				a.add(riskHigh, "date: 修改系统时钟", "")
			}
		}
		if riskHasFlag(c.args, "s", "--set") {
			a.add(riskHigh, "date: 修改系统时钟", "")
		}
	}})
	regRisk("sysctl", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		for _, w := range riskPositional(c.args, nil) {
			if strings.Contains(w.text, "=") {
				a.add(riskHigh, "sysctl: 修改内核运行参数", "")
			}
		}
		if riskHasFlag(c.args, "wp", "--write", "--load", "--system") {
			a.add(riskHigh, "sysctl: 修改或加载内核运行参数", "")
		}
	}})
	regRisk("mount", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if len(riskPositional(c.args, riskSet("-t -o -L -U"))) > 0 {
			a.add(riskHigh, "mount: 修改文件系统挂载状态", "")
		}
	}})
	regRisk("umount swapoff", &riskRule{level: riskHigh})
	regRisk("swapon", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if len(riskPositional(c.args, nil)) > 0 || riskHasFlag(c.args, "aeL") {
			a.add(riskHigh, "swapon: 修改交换分区配置", "")
		}
	}})
	regRisk("modprobe insmod rmmod depmod kexec-tools", &riskRule{level: riskHigh})
	regRisk("journalctl", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		for _, w := range c.args {
			switch {
			case strings.HasPrefix(w.text, "--vacuum"):
				a.add(riskHigh, "journalctl: 清理归档系统日志", "")
			case w.text == "--rotate" || w.text == "--flush" || w.text == "--sync" || w.text == "--relinquish-var":
				a.add(riskMedium, "journalctl: 修改日志存储文件", "")
			}
		}
	}})
	regRisk("logrotate", &riskRule{level: riskHigh})

	// Privileges, processes, accounts & shells
	regRisk("su", &riskRule{level: riskHigh, check: riskSuCheck, safer: saferNoSudoTip})
	regRisk("useradd userdel usermod adduser deluser groupadd groupdel groupmod addgroup delgroup passwd chpasswd newusers gpasswd chage chsh chfn visudo vipw vigr",
		&riskRule{level: riskHigh})
	regRisk("eval", &riskRule{level: riskHigh, check: riskEvalCheck, safer: "请将动态求值拆解为直接执行的字面命令"})
	regRisk("source .", &riskRule{level: riskHigh, safer: "请先审阅目标脚本文件内容后再加载执行"})
	regRisk("trap", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		pos := riskPositional(c.args, riskSet("-p"))
		if len(pos) >= 2 && !riskHasFlag(c.args, "lp") {
			if pos[0].dyn() {
				a.add(riskHigh, "trap: 信号处理程序由变量动态构造", "")
			} else {
				a.merge(c.s.analyze(pos[0].text, c.depth+1))
			}
		}
	}})
	regRisk("alias", &riskRule{level: riskMedium})
	regRisk("kill", &riskRule{level: riskHigh, check: riskKillCheck, safer: "请先用 ps/pgrep 核对 PID，优先尝试 SIGTERM 再使用 SIGKILL"})
	regRisk("killall pkill skill", &riskRule{level: riskHigh, check: riskPkillCheck, safer: "请先使用 pgrep -a 列出匹配进程后再确认"})
	regRisk("killall5", &riskRule{level: riskCritical, safer: "此操作将终止全系统用户态进程并立即断开连接"})
	regRisk("renice", &riskRule{level: riskMedium})
	regRisk("at batch atrm systemd-run", &riskRule{level: riskHigh})
	regRisk("atq", &riskRule{level: riskLow})
	regRisk("crontab", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if riskHasFlag(c.args, "eri") || len(riskPositional(c.args, riskSet("-u"))) > 0 {
			a.add(riskHigh, "crontab: 修改定时任务配置", "")
		}
	}})
	regRisk("shutdown", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if riskHasFlag(c.args, "c", "--cancel") {
			a.add(riskMedium, "shutdown: 取消计划中的关机任务", "")
		} else {
			a.add(riskCritical, "shutdown: 立即关机或重启主机，将中断所有远程连接", "确认业务与控制台通道可用后再执行")
		}
	}})
	regRisk("reboot halt poweroff kexec", &riskRule{level: riskCritical, safer: "此操作将直接重启或关闭主机并断开当前所有连接"})
	regRisk("init telinit", &riskRule{level: riskHigh, check: func(c *riskCall, a *riskAcc) {
		for _, w := range riskPositional(c.args, nil) {
			if w.text == "0" || w.text == "6" {
				a.add(riskCritical, c.name+": 切换运行级别 0/6 将立即关机或重启主机", "请确认影响范围后再操作")
			}
		}
	}})
	regRisk("tmux", &riskRule{level: riskHigh, subs: riskSubs(rSub(riskLow, "ls list-sessions list-windows list-panes list-clients list-commands show-options show-environment display-message capture-pane has-session info show-messages list-buffers show-buffer")),
		optArg: riskSet("-L -S -f -c -T")})
	regRisk("screen", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		for _, w := range c.args {
			switch w.text {
			case "-ls", "-list", "-v", "--version", "-wipe":
				return
			}
		}
		a.add(riskHigh, "screen: 启动或控制交互终端会话", "")
	}})
	regRisk("vi vim nvim nano emacs ed ex pico micro", &riskRule{level: riskMedium})
	regRisk("strace ltrace tcpdump nmap ftp lftp sftp scp ssh-agent aria2c", &riskRule{level: riskMedium})
	regRisk("gdb lldb perf", &riskRule{level: riskHigh})
	regRisk("nc ncat netcat telnet socat", &riskRule{level: riskMedium, check: riskNcCheck})
	regRisk("unshare nsenter", &riskRule{level: riskHigh})

	// Remote & crypto tools
	regRisk("ssh", &riskRule{level: riskMedium, check: riskSSHCheck})
	regRisk("ssh-copy-id sshfs mosh rsh", &riskRule{level: riskMedium})
	regRisk("ssh-keygen", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if !riskHasFlag(c.args, "lFyBQ") {
			a.add(riskMedium, "ssh-keygen: 创建或修改密钥文件", "")
		}
	}})
	regRisk("ssh-add", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if !riskHasFlag(c.args, "lL") {
			a.add(riskMedium, "ssh-add: 修改 SSH Agent 中的密钥", "")
		}
	}})
	regRisk("ssh-keyscan", &riskRule{level: riskLow})
	regRisk("openssl", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		pos := riskPositional(c.args, nil)
		if len(pos) == 0 {
			return
		}
		switch pos[0].text {
		case "version", "x509", "s_client", "verify", "list", "ciphers", "dgst", "help", "crl", "asn1parse", "rand":
			if riskHasFlag(c.args, "", "-out", "-in-place") || (pos[0].text == "rand" && riskHasFlag(c.args, "", "-out")) {
				a.add(riskMedium, "openssl: 将输出写入文件", "")
			}
		default:
			a.add(riskMedium, "openssl: 生成或转换密钥与证书材料", "")
		}
	}})
	regRisk("gpg gpg2", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		for _, w := range c.args {
			if strings.HasPrefix(w.text, "--delete") {
				a.add(riskHigh, "gpg: 删除密钥", "")
			}
		}
		if !riskHasFlag(c.args, "kK", "--list-keys", "--list-secret-keys", "--list-sigs", "--fingerprint", "--verify", "--version", "--list-public-keys") {
			a.add(riskMedium, "gpg: 修改密钥环或写文件", "")
		}
	}})

	// Version control
	regRisk("git", riskGitRule())

	// Containers & orchestration
	dRule := riskDockerRule()
	regRisk("docker podman nerdctl", dRule)
	regRisk("kubectl oc", riskKubectlRule())
	regRisk("helm", &riskRule{level: riskLow, subs: riskSubs(
		rSub(riskLow, "list ls status get show search template lint version env history verify"),
		rSub(riskMedium, "repo pull fetch package plugin create dependency dep"),
		rSub(riskHigh, "install upgrade uninstall delete rollback test")), hasDef: true, def: riskHigh,
		optArg: riskSet("-n --namespace --kube-context --kubeconfig")})
	regRisk("terraform tofu", &riskRule{level: riskHigh, subs: riskSubs(
		rSub(riskLow, "plan show output validate version providers graph"),
		rSub(riskMedium, "init fmt refresh get")), hasDef: true, def: riskHigh,
		optArg: riskSet("-chdir")})
	regRisk("aws", &riskRule{level: riskLow, check: riskAWSCheck})

	// Service managers & anti-lockout guards
	regRisk("systemctl", &riskRule{level: riskLow, check: riskSystemctlCheck, hasDef: true, def: riskHigh,
		optArg: riskSet("-H -M -p -t -s -n -o --host --machine --property --type --signal --lines --output"),
		subs: riskSubs(
			rSub(riskLow, "status show list-units list-unit-files list-timers list-sockets list-dependencies list-jobs list-machines is-active is-enabled is-failed is-system-running cat get-default show-environment help"),
			rSub(riskHigh, "start restart reload try-restart reload-or-restart try-reload-or-restart condrestart daemon-reload daemon-reexec enable reenable preset set-environment unset-environment reset-failed link import-environment stop disable mask unmask kill isolate edit revert set-default rescue emergency default set-property switch-root suspend hibernate hybrid-sleep"),
			rSub(riskCritical, "poweroff reboot halt kexec"))})
	regRisk("service", &riskRule{level: riskLow, subIdx: 1, check: riskServiceCheck, hasDef: true, def: riskHigh,
		subs: riskSubs(rSub(riskLow, "status"), rSub(riskHigh, "start restart reload force-reload condrestart try-restart stop"))})
	for _, n := range []string{"loginctl", "hostnamectl", "timedatectl", "localectl", "busctl", "machinectl", "coredumpctl", "networkctl", "resolvectl", "systemd-resolve"} {
		regRisk(n, &riskRule{level: riskLow, check: riskCtlCheck})
	}

	// Package managers
	regRisk("apt apt-get aptitude nala", &riskRule{level: riskMedium, hasDef: true, def: riskMedium, optArg: riskSet("-o -c -t -a --target-release"),
		subs: riskSubs(rSub(riskLow, "list show search policy depends rdepends showpkg madison changelog moo"),
			rSub(riskMedium, "install update upgrade full-upgrade dist-upgrade source download build-dep reinstall clean autoclean satisfy edit-sources"),
			rSub(riskHigh, "remove purge autoremove autopurge"))})
	regRisk("yum dnf microdnf zypper", &riskRule{level: riskMedium, hasDef: true, def: riskMedium, optArg: riskSet("-c -y --enablerepo --disablerepo"),
		subs: riskSubs(rSub(riskLow, "list info search provides repolist history check-update deplist repoquery whatprovides"),
			rSub(riskMedium, "install update upgrade reinstall downgrade makecache clean"),
			rSub(riskHigh, "remove erase autoremove swap distro-sync"))})
	regRisk("apk", &riskRule{level: riskMedium, hasDef: true, def: riskMedium,
		subs: riskSubs(rSub(riskLow, "info list search stats version dot policy"), rSub(riskMedium, "add update upgrade fix cache"), rSub(riskHigh, "del"))})
	regRisk("pacman", &riskRule{level: riskLow, check: riskPacmanCheck})
	regRisk("dpkg", &riskRule{level: riskLow, check: riskDpkgCheck})
	regRisk("rpm", &riskRule{level: riskLow, check: riskRpmCheck})
	regRisk("brew", &riskRule{level: riskMedium, hasDef: true, def: riskMedium,
		subs: riskSubs(rSub(riskLow, "list ls info search outdated deps uses leaves config doctor desc home log options --version -v"),
			rSub(riskMedium, "install update upgrade reinstall tap link unlink pin unpin cleanup services"),
			rSub(riskHigh, "uninstall remove rm untap autoremove"))})
	regRisk("npm pnpm yarn bun", &riskRule{level: riskMedium, hasDef: true, def: riskMedium,
		subs: riskSubs(rSub(riskLow, "ls list ll la view info show search outdated audit why explain ping whoami prefix root bin help version v doctor fund"),
			rSub(riskMedium, "install i add ci update up upgrade rebuild dedupe link pack init create cache config"),
			rSub(riskHigh, "uninstall remove rm un unlink publish unpublish deprecate login logout adduser token owner access dist-tag run run-script start test t exec x dlx"))})
	regRisk("npx bunx", &riskRule{level: riskHigh, safer: "建议先明确并审阅要运行的包后再执行"})
	regRisk("pip pip3", &riskRule{level: riskMedium, hasDef: true, def: riskMedium,
		subs: riskSubs(rSub(riskLow, "list show freeze check search config debug help inspect hash"), rSub(riskMedium, "install download wheel cache"), rSub(riskHigh, "uninstall"))})
	regRisk("gem", &riskRule{level: riskMedium, hasDef: true, def: riskMedium,
		subs: riskSubs(rSub(riskLow, "list info search query environment help which contents dependency outdated"), rSub(riskMedium, "install update cleanup"), rSub(riskHigh, "uninstall"))})
	regRisk("cargo", &riskRule{level: riskMedium, hasDef: true, def: riskMedium,
		subs: riskSubs(rSub(riskLow, "tree metadata version search locate-project pkgid verify-project help"),
			rSub(riskMedium, "build check test doc fetch update add fmt clippy bench install clean"),
			rSub(riskHigh, "uninstall remove publish yank login run"))})
	regRisk("go", &riskRule{level: riskMedium, hasDef: true, def: riskMedium,
		subs: riskSubs(rSub(riskLow, "version env list doc help"), rSub(riskMedium, "build get install mod fmt clean tool vet test"), rSub(riskHigh, "run generate"))})
	regRisk("snap flatpak", &riskRule{level: riskMedium, hasDef: true, def: riskMedium,
		subs: riskSubs(rSub(riskLow, "list info find search"), rSub(riskMedium, "install refresh update"), rSub(riskHigh, "remove uninstall"))})

	// Network & firewall
	regRisk("iptables ip6tables iptables-legacy ip6tables-legacy", &riskRule{level: riskLow, check: riskIptablesCheck})
	regRisk("iptables-restore ip6tables-restore ebtables arptables ipset", &riskRule{level: riskHigh})
	regRisk("iptables-save ip6tables-save", &riskRule{level: riskLow})
	regRisk("nft", &riskRule{level: riskLow, check: riskNftCheck})
	regRisk("ufw", &riskRule{level: riskHigh, hasDef: true, def: riskHigh,
		subs: riskSubs(rSub(riskLow, "status show version"), rSub(riskCritical, "reset disable"))})
	regRisk("firewall-cmd", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		for _, w := range c.args {
			if strings.HasPrefix(w.text, "--") {
				ok := false
				for _, pre := range []string{"--list", "--get", "--state", "--query", "--info", "--version", "--help", "--permanent", "--zone", "--quiet"} {
					if strings.HasPrefix(w.text, pre) {
						ok = true
					}
				}
				if !ok {
					a.add(riskHigh, "firewall-cmd: 修改防火墙规则", "")
				}
			}
		}
	}})
	regRisk("ip", &riskRule{level: riskLow, check: riskIpCheck})
	regRisk("ifconfig", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if len(riskPositional(c.args, nil)) >= 2 {
			a.add(riskHigh, "ifconfig: 修改网卡接口状态", "")
		}
	}})
	regRisk("route", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		for _, w := range riskPositional(c.args, nil) {
			switch w.text {
			case "add", "del", "delete", "flush", "change":
				a.add(riskHigh, "route: 修改系统路由表", "")
			}
		}
	}})
	regRisk("ifup ifdown dhclient dhcpcd netplan wg-quick", &riskRule{level: riskHigh})
	regRisk("nmcli", &riskRule{level: riskLow, check: riskNmcliCheck})
	regRisk("ethtool", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if riskHasFlag(c.args, "sKAGCEfrtLNnW") {
			a.add(riskHigh, "ethtool: 修改网卡硬件或驱动参数", "")
		}
	}})

	// Storage & disks
	regRisk("mkfs mkswap mke2fs mkdosfs mkntfs blkdiscard grub-install", &riskRule{level: riskCritical, safer: "此操作将格式化或覆盖存储设备数据，请先确认设备名称并备份"})
	regRisk("fsck tune2fs resize2fs e2fsck xfs_repair xfs_growfs badblocks losetup-set", &riskRule{level: riskHigh})
	regRisk("fdisk", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if !riskHasFlag(c.args, "ls", "--list", "--show-size") {
			a.add(riskCritical, "fdisk: 修改磁盘分区表", "请先使用 fdisk -l 只读查看分区信息")
		}
	}})
	regRisk("sfdisk", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if !riskHasFlag(c.args, "lsdJF", "--list", "--show-size", "--dump", "--json", "--list-free") {
			a.add(riskCritical, "sfdisk: 修改磁盘分区表", "请先使用 sfdisk -l 查看分区结构")
		}
	}})
	regRisk("gdisk sgdisk", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if !riskHasFlag(c.args, "lp", "--print", "--list") {
			a.add(riskCritical, c.name+": 修改 GPT 磁盘分区表", "请先使用 -l 参数只读查看分区")
		}
	}})
	regRisk("cfdisk", &riskRule{level: riskCritical, safer: "请使用只读命令 lsblk 或 fdisk -l 查看分区"})
	regRisk("parted", &riskRule{level: riskLow, check: riskPartedCheck})
	regRisk("wipefs", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if riskHasFlag(c.args, "aofb", "--all", "--offset", "--force", "--backup") {
			a.add(riskCritical, "wipefs: 擦除文件系统签名，极易导致数据彻底不可读", "不加 -a/-f 仅查看签名，确认后再操作")
		}
	}})
	regRisk("hdparm", &riskRule{level: riskMedium, check: func(c *riskCall, a *riskAcc) {
		for _, w := range c.args {
			if strings.HasPrefix(w.text, "--security") || strings.HasPrefix(w.text, "--dco") || w.text == "--yes-i-know-what-i-am-doing" || strings.HasPrefix(w.text, "--trim") {
				a.add(riskCritical, "hdparm: 可能安全擦除或锁死磁盘设备", "请仅对确认过的空设备使用，切勿在系统盘运行")
			}
		}
	}})
	regRisk("cryptsetup", &riskRule{level: riskHigh, hasDef: true, def: riskHigh, subs: riskSubs(
		rSub(riskLow, "status luksDump isLuks benchmark --version"), rSub(riskMedium, "open luksOpen close luksClose"),
		rSub(riskCritical, "luksFormat erase luksErase luksKillSlot luksRemoveKey reencrypt luksAddKey luksChangeKey"))})
	regRisk("lvremove vgremove pvremove lvreduce vgreduce lvresize vgcfgrestore lvconvert", &riskRule{level: riskCritical, safer: "请先备份卷组元数据并确认非线上系统卷"})
	regRisk("lvcreate vgcreate pvcreate lvextend vgextend lvrename vgrename pvmove", &riskRule{level: riskHigh})
	regRisk("mdadm", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if riskHasFlag(c.args, "", "--zero-superblock", "--create", "--remove", "--fail") || riskHasFlag(c.args, "C") {
			a.add(riskCritical, "mdadm: 重建或销毁软阵列结构", "请先使用 mdadm --detail 检查阵列健康状态")
		} else if !riskHasFlag(c.args, "DEQsV", "--detail", "--examine", "--query", "--scan", "--version") {
			a.add(riskHigh, "mdadm: 修改阵列配置", "")
		}
	}})
	regRisk("losetup", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if !riskHasFlag(c.args, "alljO", "--list", "--all", "--output") {
			a.add(riskHigh, "losetup: 修改回环块设备", "")
		}
	}})
	regRisk("efibootmgr", &riskRule{level: riskLow, check: func(c *riskCall, a *riskAcc) {
		if riskHasFlag(c.args, "BcNoaAnTt", "--delete-bootnum", "--create", "--bootorder") {
			a.add(riskCritical, "efibootmgr: 修改固件 EFI 引导项（可能导致机器无法启动）", "请先只读执行 efibootmgr -v 核对当前引导顺序")
		}
	}})
	regRisk("update-grub grub-mkconfig update-initramfs mkinitcpio dracut update-alternatives ldconfig", &riskRule{level: riskHigh})
	regRisk("btrfs", &riskRule{level: riskHigh, hasDef: true, def: riskHigh, subs: riskSubs(rSub(riskLow, "filesystem subvolume device"))})
	regRisk("zfs zpool", &riskRule{level: riskHigh, hasDef: true, def: riskHigh, subs: riskSubs(
		rSub(riskLow, "list get status iostat history version events"), rSub(riskCritical, "destroy labelclear"))})
}

func riskRedisCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, riskSet("-h -p -s -a -n -u --user --pass --askpass -r -i --raw --csv"))
	if len(pos) == 0 {
		return
	}
	sub := strings.ToLower(pos[0].text)
	switch sub {
	case "info", "dbsize", "ping", "get", "mget", "ttl", "pttl", "type", "exists", "hlen", "llen", "scard", "zcard", "role", "time", "client":
		a.level = riskLow
		a.es = nil
	case "keys", "flushall", "flushdb", "slaveof", "replicaof", "shutdown", "debug", "eval", "evalsha", "script", "migrate", "restore":
		a.add(riskHigh, "redis-cli "+sub+": 危险或阻塞性 Redis 命令", "生产环境建议使用 SCAN 替代 KEYS，严禁随意清空实例")
	case "config":
		if len(pos) > 1 && strings.EqualFold(pos[1].text, "get") {
			a.level = riskLow
			a.es = nil
		} else {
			a.add(riskHigh, "redis-cli config: 修改 Redis 运行时配置", "")
		}
	}
}

func riskSuCheck(c *riskCall, a *riskAcc) {
	args := c.args
	for i, w := range args {
		t := w.text
		if (t == "-c" || t == "--command" || (len(t) > 1 && t[0] == '-' && t[1] != '-' && strings.IndexByte(t, 'c') >= 0)) && i+1 < len(args) {
			if args[i+1].dyn() {
				a.add(riskHigh, "su -c 执行由变量拼接的命令", "")
				return
			}
			a.merge(c.s.analyze(args[i+1].text, c.depth+1))
			return
		}
		if strings.HasPrefix(t, "--command=") {
			a.merge(c.s.analyze(strings.TrimPrefix(t, "--command="), c.depth+1))
			return
		}
	}
}

func riskEvalCheck(c *riskCall, a *riskAcc) {
	if len(c.args) == 0 {
		return
	}
	if riskAnyDyn(c.args) {
		a.add(riskHigh, "eval 执行动态拼接的字符串命令", "请展开字面命令直接执行")
	}
	a.merge(c.s.analyze(riskJoinText(c.args), c.depth+1))
}

func riskRmCheck(c *riskCall, a *riskAcc) {
	recursive := riskHasFlag(c.args, "rR", "--recursive")
	if riskHasFlag(c.args, "", "--no-preserve-root") {
		a.add(riskCritical, c.name+": 显式禁用根目录删除保护 (--no-preserve-root)", saferRmTip)
	}
	if recursive {
		a.add(riskHigh, c.name+": 递归强制删除目录及文件", saferRmTip)
	}
	for _, w := range riskPositional(c.args, nil) {
		if r := riskDelDanger(w, recursive, true); r != "" {
			a.add(riskCritical, c.name+": "+r, saferRmTip)
		}
		for _, alt := range riskExpandBraces(w.text, 32, 0) {
			p, _ := riskNormPath(alt)
			if riskIsLockoutSensitive(p) || riskIsCriticalWritePath(p) {
				a.add(riskCritical, c.name+": 删除 SSH 密钥、账户凭据、关键配置或块设备 ("+riskShort(p)+")", "请先备份目标并保持第二条 SSH 会话连接后再谨慎处理")
			}
		}
	}
}

func riskShredCheck(c *riskCall, a *riskAcc) {
	for _, w := range riskPositional(c.args, riskSet("-n -s --iterations --size")) {
		p, _ := riskNormPath(w.text)
		if riskIsBlockDev(p) || riskIsLockoutSensitive(p) || riskIsCriticalWritePath(p) {
			a.add(riskCritical, "shred: 不可恢复地覆写存储设备或安全敏感文件 ("+riskShort(p)+")", "请先确认路径并保留备份")
		}
	}
}

func riskMvCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, riskSet("-t -S --target-directory --suffix"))
	for i, w := range pos {
		last := i == len(pos)-1
		p, glob := riskNormPath(w.text)
		if c.name == "mv" && !last {
			if r := riskPathDanger(p, glob, true, false); r != "" {
				a.add(riskCritical, "mv: 移走系统关键目录 ("+r+")", "请确认具体子目录或文件后再移动")
			}
			if riskIsLockoutSensitive(p) || riskIsCriticalWritePath(p) {
				a.add(riskCritical, "mv: 移走 SSH 密钥、账户凭据或系统启动配置 ("+riskShort(p)+")", "移动核心配置前请保持第二条备用会话")
			}
			if riskInSystemTree(p) {
				a.add(riskHigh, "mv: 移出系统目录文件 ("+riskShort(p)+")", "")
			}
		}
		if last && len(pos) >= 2 {
			if c.name == "mv" && p == "/dev/null" {
				a.add(riskHigh, "mv: 将文件移动至 /dev/null 丢弃", "")
				continue
			}
			c.s.writeTarget(w, c.name, a)
		}
	}
}

func riskWriterCheck(c *riskCall, a *riskAcc) {
	files := riskPositional(c.args, riskSet("-m -o -g -t -S -s -r -d -c -n --mode --owner --group --size --reference"))
	if c.name == "tee" && len(files) == 0 {
		return
	}
	if c.name == "tee" {
		a.add(riskMedium, "tee 将输出写入目标文件", "")
	}
	for _, w := range files {
		if c.name == "ddrescue" || c.name == "ln" {
			p, _ := riskNormPath(w.text)
			if riskIsBlockDev(p) {
				a.add(riskCritical, c.name+": 目标指向原始块设备 ("+riskShort(p)+")", "请勿直接覆写原始块设备")
			}
			if riskIsCriticalWritePath(p) {
				a.add(riskCritical, c.name+": 目标指向系统防锁死敏感路径 ("+riskShort(p)+")", "请确认并做好备份")
			}
			continue
		}
		c.s.writeTarget(w, c.name, a)
	}
}

func riskDdCheck(c *riskCall, a *riskAcc) {
	for _, w := range c.args {
		if !strings.HasPrefix(w.text, "of=") {
			continue
		}
		v := w.text[3:]
		if w.dyn() {
			a.add(riskCritical, "dd: 输出目标 of= 由变量动态指定，可能误写块设备", "请显式写出输出文件路径并通过 lsblk 核对")
			continue
		}
		p, _ := riskNormPath(v)
		switch {
		case riskBenignDev(p):
		case strings.HasPrefix(p, "/dev/"):
			a.add(riskCritical, "dd: 直接向设备节点写入数据 ("+riskShort(p)+")", "请先使用 lsblk 确认目标，优先输出到常规镜像文件")
		default:
			c.s.writeTarget(shellWord{text: v, quoteAt: -1}, "dd", a)
		}
	}
}

func riskChmodCheck(c *riskCall, a *riskAcc) {
	recursive := riskHasFlag(c.args, "R", "--recursive")
	for _, w := range riskPositional(c.args, nil) {
		if r := riskDelDanger(w, recursive, false); r != "" {
			a.add(riskCritical, c.name+": "+r, "请将权限变更限定在具体子目录或单一文件")
		}
		p, _ := riskNormPath(w.text)
		if riskIsCriticalWritePath(p) {
			a.add(riskCritical, c.name+": 变更系统核心认证或防锁死路径权限 ("+riskShort(p)+")", "错误权限会导致 sshd 拒接连接，请先备份")
		}
	}
}

func riskFindCheck(c *riskCall, a *riskAcc) {
	args := c.args
	danger := false
	for _, w := range args {
		if strings.HasPrefix(w.text, "-") || w.text == "(" || w.text == "!" || w.text == "\\(" {
			break
		}
		p, glob := riskNormPath(w.text)
		if riskPathDanger(p, glob, true, false) != "" {
			danger = true
		}
	}
	for i := 0; i < len(args); i++ {
		t := args[i].text
		switch {
		case t == "-delete":
			a.add(riskHigh, "find -delete 将直接删除所有匹配结果", "请先不带 -delete 运行一次核对清单")
			if danger {
				a.add(riskCritical, "find -delete 从根目录或系统顶级目录发起删除", "请将搜索起始目录限定在具体应用子目录")
			}
		case t == "-exec" || t == "-execdir" || t == "-ok" || t == "-okdir":
			j := i + 1
			for j < len(args) && args[j].text != ";" && args[j].text != "+" {
				j++
			}
			var sub riskAcc
			c.s.words(args[i+1:j], riskStdin{}, c.depth+1, &sub)
			a.merge(sub)
			if danger && sub.level >= riskHigh {
				a.add(riskCritical, "find -exec 在根目录或系统目录上执行高危命令", "请缩小查找范围后再执行")
			}
			i = j
		case t == "-fprint" || t == "-fprint0" || t == "-fprintf" || t == "-fls" ||
			strings.HasPrefix(t, "-fprint=") || strings.HasPrefix(t, "-fprint0=") ||
			strings.HasPrefix(t, "-fprintf=") || strings.HasPrefix(t, "-fls="):
			a.add(riskMedium, "find "+riskShort(t)+" 将结果写入文件", "")
		}
	}
}

func riskTarCheck(c *riskCall, a *riskAcc) {
	mode := byte(0)
	set1 := func(m byte) {
		if mode == 0 {
			mode = m
		}
	}
	args := c.args
	for i, w := range args {
		t := w.text
		if t == "--" {
			break
		}
		if strings.HasPrefix(t, "--") {
			name := t
			if k := strings.IndexByte(t, '='); k > 0 {
				name = t[:k]
			}
			switch name {
			case "--extract", "--get":
				set1('x')
			case "--create", "--list", "--diff", "--compare":
				set1('c')
			case "--append", "--update":
				set1('r')
			case "--delete", "--remove-files":
				a.add(riskHigh, "tar "+name+" 将删除原文件或归档内容", "")
			case "--to-command", "--use-compress-program", "--checkpoint-action", "--info-script", "--new-volume-script", "--rsh-command":
				a.add(riskHigh, "tar "+name+" 会调用外部程序执行", "")
			case "--directory":
				v := ""
				if k := strings.IndexByte(t, '='); k > 0 {
					v = t[k+1:]
				} else if i+1 < len(args) {
					v = args[i+1].text
				}
				riskTarDir(v, a)
			}
			continue
		}
		cluster := ""
		switch {
		case len(t) > 1 && t[0] == '-':
			cluster = t[1:]
		case i == 0 && t != "" && t[0] != '/' && t[0] != '.':
			cluster = t
		}
		for j := 0; j < len(cluster); j++ {
			switch cluster[j] {
			case 'x':
				set1('x')
			case 'c', 't', 'd':
				set1('c')
			case 'r', 'u':
				set1('r')
			case 'C':
				if t[0] == '-' && j == len(cluster)-1 && i+1 < len(args) {
					riskTarDir(args[i+1].text, a)
				}
			}
		}
	}
	switch mode {
	case 'c':
	case 'x':
		a.add(riskMedium, "tar 解压归档可能覆盖目标位置文件", "请先使用 tar -t 查看归档清单")
	default:
		a.add(riskMedium, "tar 修改归档或操作模式不明确", "")
	}
}

func riskTarDir(v string, a *riskAcc) {
	p, _ := riskNormPath(v)
	if p == "/" || riskInSystemTree(p) {
		a.add(riskHigh, "tar 解压目标指向系统目录 ("+riskShort(p)+")", "请先解压至临时目录确认内容后再替换")
	}
}

func riskSedCheck(c *riskCall, a *riskAcc) {
	inplace := riskHasFlag(c.args, "i", "--in-place")
	if inplace {
		a.add(riskMedium, "sed -i 将就地覆写目标文件", "请先不带 -i 执行预览替换结果")
	}
	for _, w := range c.args {
		t := w.text
		if strings.HasPrefix(t, "-") {
			continue
		}
		if t == "e" || strings.HasPrefix(t, "e ") || (strings.Count(t, "/") >= 3 && strings.HasSuffix(t, "/e")) {
			a.add(riskHigh, "sed 'e' 子命令会直接调用外壳执行", "")
		}
		if strings.HasPrefix(t, "w ") || strings.Contains(t, "/w ") {
			a.add(riskMedium, "sed 将处理内容写入文件", "")
		}
		if inplace {
			p, _ := riskNormPath(t)
			if riskIsCriticalWritePath(p) {
				a.add(riskCritical, "sed -i 原地修改防锁死核心配置或凭据文件 ("+riskShort(p)+")", "请先备份原文件并保持第二条会话后再修改")
			} else if riskIsLockoutSensitive(p) || riskInSystemTree(p) {
				a.add(riskHigh, "sed -i 原地修改系统或安全配置文件 ("+riskShort(p)+")", "")
			}
		}
	}
}

func riskAwkCheck(c *riskCall, a *riskAcc) {
	for i, w := range c.args {
		t := w.text
		if (t == "-i" && i+1 < len(c.args) && c.args[i+1].text == "inplace") || t == "-iinplace" {
			a.add(riskMedium, "awk 原地修改文件", "")
		}
		switch {
		case strings.Contains(t, "system(") || strings.Contains(t, "| getline") || strings.Contains(t, "|getline") ||
			strings.Contains(t, "|\"") || strings.Contains(t, "| \"") || strings.Contains(t, "|&"):
			a.add(riskHigh, "awk 脚本内包含命令执行调用", "")
		case strings.Contains(t, ">\"") || strings.Contains(t, "> \"") || strings.Contains(t, ">>") || strings.Contains(t, "> $"):
			a.add(riskMedium, "awk 脚本可能向文件写入数据", "")
		}
	}
}

func riskCompressCheck(c *riskCall, a *riskAcc) {
	if len(riskPositional(c.args, riskSet("-S"))) == 0 {
		return
	}
	if !riskHasFlag(c.args, "ctl", "--stdout", "--to-stdout", "--test", "--list") {
		a.add(riskMedium, c.name+": 就地压缩或解压替换原文件", "如需只读查看请使用 -c 输出到标准输出")
	}
}

func riskFileFlag(a *riskAcc, v string, why string) {
	if v == "" || v == "-" || v == "/dev/null" {
		return
	}
	p, _ := riskNormPath(v)
	switch {
	case riskIsBlockDev(p):
		a.add(riskCritical, why+"指向原始块设备 ("+riskShort(p)+")", "切勿直接覆盖磁盘设备")
	case riskIsCriticalWritePath(p):
		a.add(riskCritical, why+"指向防锁死核心路径 ("+riskShort(p)+")", "请先备份或确认影响范围")
	case riskIsLockoutSensitive(p):
		a.add(riskHigh, why+"指向安全敏感文件 ("+riskShort(p)+")", "")
	case riskInSystemTree(p):
		a.add(riskHigh, why+"指向系统目录 ("+riskShort(p)+")", "")
	default:
		a.add(riskMedium, why+"写入本地文件 ("+riskShort(p)+")", "")
	}
}

func riskCurlCheck(c *riskCall, a *riskAcc) {
	args := c.args
	val := func(i *int, inline string, has bool) string {
		if has {
			return inline
		}
		if *i+1 < len(args) {
			*i++
			return args[*i].text
		}
		return ""
	}
	for i := 0; i < len(args); i++ {
		t := args[i].text
		if t == "--" {
			break
		}
		if len(t) < 2 || t[0] != '-' {
			continue
		}
		if t[1] == '-' {
			name, v, has := strings.Cut(t, "=")
			switch name {
			case "--output", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii", "--stderr":
				riskFileFlag(a, val(&i, v, has), "curl 保存输出文件")
			case "--remote-name", "--remote-name-all", "--remote-header-name":
				a.add(riskMedium, "curl 将下载内容保存为本地文件", "如仅查看响应，请去掉 -O 参数")
			case "--upload-file", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--form", "--form-string", "--json":
				a.add(riskMedium, "curl 向远端服务发送或上传数据", "")
			case "--request":
				m := strings.ToUpper(val(&i, v, has))
				if m != "GET" && m != "HEAD" && m != "OPTIONS" {
					a.add(riskMedium, "curl 发送非只读 HTTP 请求 ("+riskShort(m)+")", "")
				}
			case "--config":
				a.add(riskMedium, "curl 从配置文件加载执行参数", "")
			}
			continue
		}
		for j := 1; j < len(t); j++ {
			rest := t[j+1:]
			switch t[j] {
			case 'o', 'D', 'c':
				riskFileFlag(a, val(&i, rest, rest != ""), "curl 保存输出文件")
				j = len(t)
			case 'O', 'J':
				a.add(riskMedium, "curl 将下载内容保存为本地文件", "请去掉 -O 参数")
			case 'T', 'd', 'F':
				a.add(riskMedium, "curl 向远端服务发送或上传数据", "")
				val(&i, rest, rest != "")
				j = len(t)
			case 'X':
				m := strings.ToUpper(val(&i, rest, rest != ""))
				if m != "GET" && m != "HEAD" && m != "OPTIONS" {
					a.add(riskMedium, "curl 发送非只读 HTTP 请求 ("+riskShort(m)+")", "")
				}
				j = len(t)
			case 'K':
				a.add(riskMedium, "curl 从配置文件读取参数", "")
			}
		}
	}
}

func riskWgetCheck(c *riskCall, a *riskAcc) {
	args := c.args
	toStdout := false
	for i := 0; i < len(args); i++ {
		t := args[i].text
		if t == "--" {
			break
		}
		if len(t) < 2 || t[0] != '-' {
			continue
		}
		if t[1] == '-' {
			name, v, has := strings.Cut(t, "=")
			switch name {
			case "--spider":
				toStdout = true
			case "--output-document":
				if !has && i+1 < len(args) {
					i++
					v = args[i].text
				}
				if v == "-" || v == "/dev/null" {
					toStdout = true
				} else {
					riskFileFlag(a, v, "wget 保存输出文件")
					toStdout = true
				}
			case "--post-data", "--post-file", "--method", "--body-data", "--body-file":
				a.add(riskMedium, "wget 向服务器提交数据", "")
			case "--execute":
				a.add(riskHigh, "wget --execute 运行时注入配置指令", "")
			}
			continue
		}
		for j := 1; j < len(t); j++ {
			if t[j] == 'O' {
				v := t[j+1:]
				if v == "" && i+1 < len(args) {
					i++
					v = args[i].text
				}
				if v == "-" || v == "/dev/null" {
					toStdout = true
				} else {
					riskFileFlag(a, v, "wget 保存输出文件")
					toStdout = true
				}
				break
			}
			if t[j] == 'e' {
				a.add(riskHigh, "wget -e 运行时修改执行配置", "")
			}
		}
	}
	if !toStdout {
		a.add(riskMedium, "wget 默认将下载内容写入磁盘文件", "如需只读查看请使用 wget -qO-")
	}
}

var riskSSHOpt = riskSet("-p -i -l -o -F -J -L -R -D -b -c -E -e -m -O -Q -S -W -w -B -I")

func riskSSHCheck(c *riskCall, a *riskAcc) {
	args := c.args
	for _, w := range args {
		l := strings.ToLower(w.text)
		if strings.Contains(l, "proxycommand") || strings.Contains(l, "localcommand") {
			a.add(riskHigh, "ssh 选项包含本地命令执行指令 (ProxyCommand/LocalCommand)", "")
		}
	}
	i := 0
	for ; i < len(args); i++ {
		t := args[i].text
		if t == "--" {
			i++
			break
		}
		if len(t) > 1 && t[0] == '-' {
			if riskSSHOpt[t] {
				i++
			}
			continue
		}
		break
	}
	if i+1 >= len(args) {
		return
	}
	rest := args[i+1:]
	if riskAnyDyn(rest) {
		a.add(riskHigh, "ssh 远端命令由变量或替换拼接而成", "")
	}
	a.merge(c.s.analyze(riskJoinText(rest), c.depth+1))
}

func riskRsyncCheck(c *riskCall, a *riskAcc) {
	for _, w := range c.args {
		if strings.HasPrefix(w.text, "--delete") || w.text == "--remove-source-files" {
			a.add(riskHigh, "rsync "+riskShort(w.text)+" 将删除目标或源文件", "请先增加 --dry-run 预览同步差异")
		}
	}
}

func riskNcCheck(c *riskCall, a *riskAcc) {
	if riskHasFlag(c.args, "ec", "--exec", "--sh-exec", "--lua-exec") {
		a.add(riskHigh, c.name+" 将网络连接直接绑定到外部程序执行", "")
	}
	for _, w := range c.args {
		u := strings.ToUpper(w.text)
		if strings.HasPrefix(u, "EXEC:") || strings.HasPrefix(u, "SYSTEM:") || strings.Contains(u, ",EXEC:") {
			a.add(riskHigh, c.name+" 将网络连接直接绑定到外部程序执行", "")
		}
	}
}

func riskKillCheck(c *riskCall, a *riskAcc) {
	args := c.args
	for _, w := range riskPositional(args, riskSet("-s -n")) {
		if w.text == "1" {
			a.add(riskCritical, "kill: 向 init 进程 (PID 1) 发送信号，可能导致系统崩溃或退出", "切勿对 PID 1 发送终止信号")
		}
	}
	if n := len(args); n >= 2 && args[n-1].text == "-1" && strings.HasPrefix(args[n-2].text, "-") {
		a.add(riskCritical, "kill: 向所有进程群发信号 (PID -1)", "请指定精确的目标进程 PID")
	}
}

var riskCriticalProcs = riskSet("sshd ssh systemd init NetworkManager systemd-networkd dbus-daemon login getty sddm gdm lightdm")

func riskPkillCheck(c *riskCall, a *riskAcc) {
	if c.name == "killall5" {
		return
	}
	for _, w := range riskPositional(c.args, riskSet("-u -g -s -t -P -U -G -n -o -e --signal --user")) {
		if riskCriticalProcs[w.text] {
			a.add(riskCritical, c.name+": 终止远程访问、网络或核心守护进程 ("+riskShort(w.text)+")，极可能导致服务器失联锁死", "请改用精准重载而非杀掉守护进程，并确保存在备用访问路径")
		}
	}
}

var riskLockoutUnits = riskSet("ssh sshd NetworkManager networking systemd-networkd network")

func riskUnitCheck(verb, unit string, a *riskAcc) {
	u := strings.TrimSuffix(strings.TrimSuffix(unit, ".service"), ".socket")
	if !riskLockoutUnits[u] {
		return
	}
	switch verb {
	case "stop", "disable", "mask", "kill", "isolate":
		a.add(riskCritical, "停止或禁用远程接入/网络核心服务 ("+riskShort(u)+")，极可能导致 SSH 失联锁死", "如确需调整，请通过带外控制台或保留第二条活跃会话且确认配置有效后再操作")
	case "restart", "reload", "try-restart", "reload-or-restart", "force-reload", "condrestart":
		a.add(riskHigh, "重启或重载远程接入/网络服务 ("+riskShort(u)+")", "建议先运行配置校验（如 sshd -t）并保持另一条独立会话打开")
	}
}

func riskSystemctlCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, c.optArgs("systemctl"))
	if len(pos) < 2 {
		return
	}
	for _, u := range pos[1:] {
		riskUnitCheck(pos[0].text, u.text, a)
	}
}

func riskServiceCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, nil)
	if len(pos) >= 2 {
		riskUnitCheck(pos[1].text, pos[0].text, a)
	}
}

func riskCtlCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, riskSet("-H -M -n -o -p -t -s --host --machine --lines --output --property --type --signal"))
	if len(pos) == 0 {
		return
	}
	v := pos[0].text
	switch c.name {
	case "hostnamectl", "timedatectl", "localectl":
		switch v {
		case "status", "show", "list-timezones", "list-locales", "list-keymaps", "list-x11-keymap-models", "list-x11-keymap-layouts", "list-x11-keymap-variants", "list-x11-keymap-options":
			return
		}
	case "busctl":
		switch v {
		case "list", "status", "tree", "introspect", "monitor", "capture", "get-property":
			return
		}
	case "machinectl", "coredumpctl", "networkctl":
		switch v {
		case "list", "status", "show", "list-images", "info", "lldp", "show-image":
			return
		}
	case "resolvectl", "systemd-resolve":
		switch v {
		case "status", "query", "statistics", "show-cache", "show-server-state", "monitor", "service", "openpgp", "tlsa", "log-level":
			return
		}
		a.add(riskMedium, c.name+": 修改域名解析器状态", "")
		return
	default:
		if strings.HasPrefix(v, "list-") || strings.HasPrefix(v, "show-") || strings.HasSuffix(v, "-status") || v == "status" {
			return
		}
	}
	a.add(riskHigh, c.name+" "+riskShort(v)+": 修改系统状态", "")
}

func riskIptablesCheck(c *riskCall, a *riskAcc) {
	if riskHasFlag(c.args, "FX", "--flush", "--delete-chain") {
		a.add(riskCritical, c.name+": 清空防火墙规则或删除链，可能导致端口全暴露或远程锁死", "请先使用 -L -n 查看规则并用 iptables-save 备份")
	} else if riskHasFlag(c.args, "P", "--policy") {
		a.add(riskCritical, c.name+": 修改默认链策略（如 DROP），可能立即切断 SSH 接入", "请确认已有放行管理端口的规则再改默认策略")
	} else if riskHasFlag(c.args, "ADIRNE", "--append", "--delete", "--insert", "--replace", "--new-chain", "--rename-chain") {
		a.add(riskHigh, c.name+": 修改防火墙规则", "")
	}
}

func riskNftCheck(c *riskCall, a *riskAcc) {
	for _, w := range c.args {
		if w.text == "flush" {
			a.add(riskCritical, "nft: 清空防火墙规则集，可能导致远程失联锁死", "请先用 nft list ruleset 备份规则")
		}
	}
	pos := riskPositional(c.args, riskSet("-f -i"))
	if riskHasFlag(c.args, "f") {
		a.add(riskHigh, "nft: 加载防火墙规则文件", "")
	}
	if len(pos) > 0 && pos[0].text != "list" && pos[0].text != "monitor" {
		a.add(riskHigh, "nft: 修改防火墙规则", "")
	}
}

func riskIpCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, riskSet("-n -b -batch -rc -netns -l -loops -force"))
	if len(pos) < 2 {
		return
	}
	switch pos[1].text {
	case "show", "list", "ls", "lst", "get", "monitor", "help", "save", "sh", "s":
		return
	}
	a.add(riskHigh, "ip "+riskShort(pos[0].text)+" "+riskShort(pos[1].text)+": 修改网络接口或路由配置，可能中断连接", "")
}

func riskNmcliCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, riskSet("-f -t -m -c -p -w -a -e -s --fields --mode --colors --wait"))
	if len(pos) < 2 {
		return
	}
	switch pos[1].text {
	case "show", "status", "list", "lldp", "monitor", "help", "permissions":
		return
	}
	a.add(riskHigh, "nmcli: 修改 NetworkManager 网络配置，可能中断连接", "")
}

func riskPartedCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, riskSet("-s -a"))
	for _, w := range pos {
		switch w.text {
		case "mklabel", "mktable", "mkpart", "rm", "resizepart", "name", "set", "move", "rescue", "mkfs", "resize", "toggle":
			a.add(riskCritical, "parted: 修改磁盘分区表", "请先使用 parted -l 只读查看分区信息")
			return
		}
	}
	if riskHasFlag(c.args, "l", "--list") {
		return
	}
	for _, w := range pos {
		if w.text == "print" || w.text == "p" || w.text == "unit" {
			return
		}
	}
	a.add(riskCritical, "parted: 可能修改磁盘分区结构", "请加上 -l 参数进行只读检查")
}

func riskPacmanCheck(c *riskCall, a *riskAcc) {
	if len(c.args) == 0 {
		return
	}
	t := c.args[0].text
	switch {
	case strings.HasPrefix(t, "--remove"):
		a.add(riskHigh, "pacman: 卸载软件包", "")
	case strings.HasPrefix(t, "--query") || strings.HasPrefix(t, "--files") || strings.HasPrefix(t, "--version"):
	case strings.HasPrefix(t, "--"):
		a.add(riskMedium, "pacman: 修改已安装软件包", "")
	case strings.HasPrefix(t, "-") && strings.Contains(t, "R"):
		a.add(riskHigh, "pacman: 卸载软件包", "")
	case strings.HasPrefix(t, "-") && (strings.Contains(t, "Q") || strings.Contains(t, "F") || strings.Contains(t, "V") || strings.Contains(t, "h")):
	case strings.HasPrefix(t, "-S") && (strings.Contains(t, "s") || strings.Contains(t, "i") || strings.Contains(t, "l") || strings.Contains(t, "g")) &&
		!strings.Contains(t, "y") && !strings.Contains(t, "u"):
	default:
		a.add(riskMedium, "pacman: 修改已安装软件包", "")
	}
}

func riskDpkgCheck(c *riskCall, a *riskAcc) {
	switch {
	case riskHasFlag(c.args, "rP", "--remove", "--purge"):
		a.add(riskHigh, "dpkg: 卸载软件包", "")
	case riskHasFlag(c.args, "ixa", "--install", "--unpack", "--configure", "--triggers-only"):
		a.add(riskMedium, "dpkg: 安装或配置软件包", "")
	}
}

func riskRpmCheck(c *riskCall, a *riskAcc) {
	if len(c.args) == 0 {
		return
	}
	t := c.args[0].text
	switch {
	case t == "--erase" || (!strings.HasPrefix(t, "--") && strings.HasPrefix(t, "-") && strings.Contains(t, "e") && !strings.Contains(t, "q")):
		a.add(riskHigh, "rpm: 卸载软件包", "")
	case t == "--query" || t == "--verify" || t == "--version" || (!strings.HasPrefix(t, "--") && (strings.Contains(t, "q") || strings.Contains(t, "V"))):
	default:
		a.add(riskMedium, "rpm: 修改已安装软件包", "")
	}
}

func riskAWSCheck(c *riskCall, a *riskAcc) {
	pos := riskPositional(c.args, riskSet("--profile --region --output --query --endpoint-url"))
	if len(pos) < 2 {
		if len(pos) == 1 && pos[0].text == "configure" {
			a.add(riskHigh, "aws configure 将修改本地凭据配置", "")
		}
		return
	}
	v := pos[1].text
	for _, pre := range []string{"describe", "list", "get-", "ls", "head", "wait", "lookup", "batch-get", "search"} {
		if strings.HasPrefix(v, pre) {
			return
		}
	}
	a.add(riskHigh, "aws "+riskShort(pos[0].text)+" "+riskShort(v)+": 变更云资源", "")
}

func riskNest(def riskLevel, sets ...riskSubSet) *riskRule {
	return &riskRule{level: def, subs: riskSubs(sets...), hasDef: true, def: def}
}

var riskyGitConfigKeys = []string{
	"core.pager", "core.sshcommand", "core.fsmonitor", "core.editor", "core.askpass",
	"diff.external", "credential.helper", "protocol.ext.allow", "alias.",
}

func riskGitRule() *riskRule {
	return &riskRule{
		level: riskLow, hasDef: true, def: riskMedium,
		optArg: riskSet("-C -c --git-dir --work-tree --namespace --exec-path --config-env"),
		subs: riskSubs(
			rSub(riskLow, "status log diff show blame annotate rev-parse describe ls-files ls-remote ls-tree cat-file shortlog grep show-ref count-objects for-each-ref merge-base diff-tree name-rev rev-list check-ignore var whatchanged help version cherry range-diff fsck show-branch verify-commit verify-tag diff-index diff-files branch tag remote config reflog stash worktree submodule clean"),
			rSub(riskMedium, "add commit checkout switch pull merge rebase cherry-pick revert mv init clone fetch restore apply am bisect archive notes gc repack push reset update-ref stage update-index write-tree hash-object commit-tree format-patch pack-refs maintenance sparse-checkout lfs"),
			rSub(riskHigh, "rm filter-branch filter-repo prune replace")),
		check: riskGitCheck,
	}
}

func riskGitCheck(c *riskCall, a *riskAcc) {
	if c.subAt < 0 {
		return
	}
	for i := 0; i < c.subAt; i++ {
		if c.args[i].text == "-c" && i+1 < c.subAt {
			v := strings.ToLower(c.args[i+1].text)
			for _, r := range riskyGitConfigKeys {
				if strings.Contains(v, r) {
					a.add(riskHigh, "git -c 设置了可执行外部程序的配置项", "")
				}
			}
		}
	}
	sub := c.args[c.subAt].text
	rest := c.args[c.subAt+1:]
	switch sub {
	case "push":
		force := riskHasFlag(rest, "fd", "--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune")
		for _, w := range rest {
			if strings.HasPrefix(w.text, "+") || (len(w.text) > 1 && strings.HasPrefix(w.text, ":")) {
				force = true
			}
		}
		if force {
			a.add(riskHigh, "git push: 强制覆盖或删除远端历史记录", "建议推送至新分支或使用 --force-with-lease")
		}
	case "reset":
		if riskHasFlag(rest, "", "--hard") {
			a.add(riskHigh, "git reset --hard 将不可逆丢弃未提交工作区变更", "建议先使用 git stash 暂存变更")
		}
	case "clean":
		if !riskHasFlag(rest, "n", "--dry-run") {
			a.add(riskHigh, "git clean 将永久删除未追踪文件", "请先运行 git clean -n 预览将被删除的文件")
		}
	case "checkout":
		dot := false
		for _, w := range riskPositional(rest, nil) {
			if w.text == "." {
				dot = true
			}
		}
		if riskHasFlag(rest, "fB", "--force") || dot {
			a.add(riskHigh, "git checkout 将覆盖丢弃本地未提交修改", "建议先使用 git stash")
		}
	case "restore":
		for _, w := range riskPositional(rest, riskSet("-s --source")) {
			if w.text == "." && !riskHasFlag(rest, "", "--staged") {
				a.add(riskHigh, "git restore . 将丢弃本地修改", "建议先使用 git stash")
			}
		}
	case "switch":
		if riskHasFlag(rest, "f", "--force", "--discard-changes") {
			a.add(riskHigh, "git switch --force 将丢弃未提交改动", "")
		}
	case "branch":
		pos := riskPositional(rest, riskSet("-u --set-upstream-to --contains --no-contains --merged --no-merged --points-at"))
		switch {
		case riskHasFlag(rest, "dD", "--delete"):
			a.add(riskHigh, "git branch -d/-D 删除分支", "")
		case riskHasFlag(rest, "mMcCfu", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream", "--edit-description"):
			a.add(riskMedium, "git branch 修改分支设置", "")
		case len(pos) > 0 && !riskHasFlag(rest, "l", "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"):
			a.add(riskMedium, "git branch 创建新分支", "")
		}
	case "tag":
		pos := riskPositional(rest, riskSet("-m -F -u --message --file --local-user"))
		switch {
		case riskHasFlag(rest, "d", "--delete"):
			a.add(riskHigh, "git tag -d 删除标签", "")
		case len(pos) > 0 && !riskHasFlag(rest, "l", "--list", "--contains", "--points-at", "--merged", "--no-merged"):
			a.add(riskMedium, "git tag 创建标签", "")
		}
	case "remote":
		pos := riskPositional(rest, nil)
		if len(pos) > 0 && pos[0].text != "show" && pos[0].text != "get-url" {
			a.add(riskMedium, "git remote 修改远程仓库配置", "")
		}
	case "config":
		if riskHasFlag(rest, "", "--get", "--get-all", "--list", "--get-regexp", "--show-origin") || riskHasFlag(rest, "l") {
			return
		}
		pos := riskPositional(rest, riskSet("--file -f --blob --default --type"))
		if riskHasFlag(rest, "e", "--edit", "--unset", "--unset-all", "--remove-section", "--rename-section", "--replace-all", "--add") || len(pos) >= 2 {
			a.add(riskMedium, "git config 修改配置项", "")
		}
		if len(pos) >= 2 && strings.HasPrefix(pos[1].text, "!") {
			a.add(riskHigh, "git config 定义包含外部 Shell 命令的别名", "")
		}
	case "stash":
		pos := riskPositional(rest, nil)
		if len(pos) == 0 {
			a.add(riskMedium, "git stash 暂存工作区修改", "")
			break
		}
		switch pos[0].text {
		case "list", "show":
		case "drop", "clear":
			a.add(riskHigh, "git stash "+pos[0].text+" 永久清除暂存记录", "")
		default:
			a.add(riskMedium, "git stash 修改暂存区", "")
		}
	case "reflog":
		pos := riskPositional(rest, nil)
		if len(pos) > 0 && (pos[0].text == "expire" || pos[0].text == "delete") {
			a.add(riskHigh, "git reflog "+pos[0].text+" 清理恢复引用历史", "")
		}
	case "update-ref":
		if riskHasFlag(rest, "d") {
			a.add(riskHigh, "git update-ref -d 删除引用", "")
		}
	case "gc":
		for _, w := range rest {
			if w.text == "--prune=now" {
				a.add(riskHigh, "git gc --prune=now 立即永久删除不可达对象", "")
			}
		}
	case "worktree":
		pos := riskPositional(rest, nil)
		if len(pos) > 0 {
			switch pos[0].text {
			case "list":
			case "remove", "prune":
				a.add(riskHigh, "git worktree "+pos[0].text+" 删除工作树", "")
			default:
				a.add(riskMedium, "git worktree 修改工作树", "")
			}
		}
	case "submodule":
		pos := riskPositional(rest, nil)
		if len(pos) > 0 {
			switch pos[0].text {
			case "status", "summary":
			case "foreach", "deinit":
				a.add(riskHigh, "git submodule "+pos[0].text+" 遍历执行命令或删除子模块目录", "")
			default:
				a.add(riskMedium, "git submodule 修改子模块", "")
			}
		}
	case "bisect":
		for _, w := range rest {
			if w.text == "run" {
				a.add(riskHigh, "git bisect run 重复自动执行命令", "")
			}
		}
	case "rebase":
		if riskHasFlag(rest, "ix", "--interactive", "--exec") {
			a.add(riskHigh, "git rebase -i/--exec 改写提交历史或执行命令", "")
		}
	case "log", "diff", "show":
		for _, w := range rest {
			if strings.HasPrefix(w.text, "--output") {
				a.add(riskMedium, "git "+sub+" --output 将输出写入文件", "")
			}
		}
	}
}

func riskDockerRule() *riskRule {
	cont := riskNest(riskMedium, rSub(riskLow, "ls list ps inspect logs top stats diff port"), rSub(riskMedium, "run create start restart exec cp commit pause unpause rename update"), rSub(riskHigh, "rm kill prune stop"))
	cont.check = riskDockerCheck
	comp := riskNest(riskMedium, rSub(riskLow, "ps logs config ls images top version events port"), rSub(riskMedium, "up start restart pull build create exec run pause unpause cp"), rSub(riskHigh, "down rm kill stop"))
	comp.check = riskDockerCheck
	return &riskRule{
		level: riskLow, hasDef: true, def: riskMedium,
		optArg: riskSet("-H --host -c --context --config -l --log-level"),
		subs: riskSubs(
			rSub(riskLow, "ps images logs inspect info version stats top port diff history search events"),
			rSub(riskMedium, "run create exec start restart pause unpause build pull push tag cp commit login logout save load import export rename update wait attach"),
			rSub(riskHigh, "rm kill prune rmi stop")),
		nested: map[string]*riskRule{
			"container": cont,
			"compose":   comp,
			"image":     riskNest(riskMedium, rSub(riskLow, "ls list inspect history"), rSub(riskHigh, "rm prune")),
			"volume":    riskNest(riskHigh, rSub(riskLow, "ls list inspect"), rSub(riskMedium, "create"), rSub(riskHigh, "rm prune")),
			"network":   riskNest(riskHigh, rSub(riskLow, "ls list inspect"), rSub(riskMedium, "create connect disconnect"), rSub(riskHigh, "rm prune")),
			"system":    riskNest(riskMedium, rSub(riskLow, "df info events"), rSub(riskHigh, "prune")),
			"context":   riskNest(riskMedium, rSub(riskLow, "ls inspect show"), rSub(riskHigh, "rm")),
		},
		check: riskDockerCheck,
	}
}

func riskDockerCheck(c *riskCall, a *riskAcc) {
	if c.subAt < 0 {
		return
	}
	sub := c.args[c.subAt].text
	rest := c.args[c.subAt+1:]
	switch sub {
	case "run", "create":
		for _, w := range rest {
			t := w.text
			if t == "--privileged" || t == "--pid=host" || strings.Contains(t, "docker.sock") || strings.HasPrefix(t, "/:") ||
				strings.HasPrefix(t, "-v/:") || strings.HasPrefix(t, "--volume=/:") || strings.Contains(t, "source=/,") || strings.Contains(t, "src=/,") {
				a.add(riskHigh, c.label+": 容器获取宿主机级别特权或挂载根文件系统", "仅挂载业务必需的子目录，避免使用 --privileged")
			}
		}
	case "exec", "run-in":
		opt := riskSet("-e -u -w --env --user --workdir --env-file --detach-keys")
		i := 0
		for i < len(rest) {
			t := rest[i].text
			if t == "--" {
				i++
				break
			}
			if len(t) > 1 && t[0] == '-' {
				if opt[t] {
					i++
				}
				i++
				continue
			}
			break
		}
		if i+1 < len(rest) {
			c.inner(rest[i+1:], a)
		}
	}
}

func riskKubectlRule() *riskRule {
	return &riskRule{
		level: riskLow, hasDef: true, def: riskHigh,
		optArg: riskSet("-n --namespace --context --kubeconfig --cluster --user -s --server"),
		subs: riskSubs(
			rSub(riskLow, "get describe logs top version cluster-info api-resources api-versions explain events diff wait options completion"),
			rSub(riskMedium, "port-forward exec cp attach proxy"),
			rSub(riskHigh, "delete apply replace patch edit drain cordon uncordon taint scale label annotate create expose run autoscale certificate debug set")),
		nested: map[string]*riskRule{
			"config":  riskNest(riskMedium, rSub(riskLow, "view get-contexts current-context get-clusters get-users"), rSub(riskMedium, "use-context set-context set-cluster set-credentials set rename-context delete-context delete-cluster delete-user unset")),
			"auth":    riskNest(riskMedium, rSub(riskLow, "can-i whoami")),
			"rollout": riskNest(riskHigh, rSub(riskLow, "status history")),
		},
		check: func(c *riskCall, a *riskAcc) {
			if c.subAt < 0 || c.args[c.subAt].text != "exec" {
				return
			}
			rest := c.args[c.subAt+1:]
			for i, w := range rest {
				if w.text == "--" {
					c.inner(rest[i+1:], a)
					return
				}
			}
			// Fallback when '--' separator is omitted: skip flags & pod positional arg.
			opt := riskSet("-n --namespace -c --container -f --filename --pod-running-timeout")
			i := 0
			for i < len(rest) {
				t := rest[i].text
				if len(t) > 1 && t[0] == '-' {
					if opt[t] {
						i++
					}
					i++
					continue
				}
				break
			}
			if i+1 < len(rest) {
				c.inner(rest[i+1:], a)
			}
		},
	}
}
