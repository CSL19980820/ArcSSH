package mcpcore

import (
	"path"
	"strings"
	"unicode/utf8"
)

func riskSet(s string) map[string]bool {
	m := map[string]bool{}
	for _, f := range strings.Fields(s) {
		m[f] = true
	}
	return m
}

func riskBaseName(s string) string {
	if i := strings.LastIndexByte(s, '/'); i >= 0 {
		return s[i+1:]
	}
	return s
}

func riskShort(s string) string {
	if len(s) > 40 {
		s = s[:40]
		for !utf8.ValidString(s) {
			s = s[:len(s)-1]
		}
		s += "..."
	}
	return strings.Map(func(r rune) rune {
		if r < 32 || r == 127 {
			return '?'
		}
		return r
	}, s)
}

func riskPureGlobSegment(seg string) bool {
	if seg == "" || !strings.Contains(seg, "*") {
		return false
	}
	for i := 0; i < len(seg); i++ {
		if seg[i] != '*' && seg[i] != '.' {
			return false
		}
	}
	return true
}

// riskNormPath lexically normalizes a POSIX path, mapping $HOME/${HOME} to ~
// and flagging trailing pure glob segments such as "*" or ".*".
func riskNormPath(t string) (string, bool) {
	switch {
	case t == "$HOME" || strings.HasPrefix(t, "$HOME/"):
		t = "~" + t[5:]
	case t == "${HOME}" || strings.HasPrefix(t, "${HOME}/"):
		t = "~" + t[7:]
	}
	glob := false
	if i := strings.LastIndexByte(t, '/'); i >= 0 || t != "" {
		seg := t[i+1:]
		if riskPureGlobSegment(seg) {
			glob = true
			t = t[:i+1]
			if t == "" {
				t = "."
			}
		}
	}
	if strings.HasPrefix(t, "~") {
		prefix, rest := t, ""
		if i := strings.IndexByte(t, '/'); i >= 0 {
			prefix, rest = t[:i], t[i:]
		}
		c := path.Clean("/" + rest)
		if c == "/" {
			return prefix, glob
		}
		return prefix + c, glob
	}
	return path.Clean(t), glob
}

var (
	riskDeep2 = riskSet("usr etc bin sbin lib lib32 lib64 libx32 boot dev sys proc")
	riskDeep1 = riskSet("var home root opt srv mnt media snap run lost+found cdrom")
)

func riskIsSystemRoot(p string) bool {
	if p == "/" {
		return true
	}
	if !strings.HasPrefix(p, "/") {
		return false
	}
	segs := strings.Split(p[1:], "/")
	if riskDeep2[segs[0]] && len(segs) <= 2 {
		return true
	}
	return riskDeep1[segs[0]] && len(segs) == 1
}

var riskSystemTrees = riskSet("etc boot usr bin sbin lib lib32 lib64 libx32 sys proc")

func riskInSystemTree(p string) bool {
	if !strings.HasPrefix(p, "/") {
		return false
	}
	seg := p[1:]
	if i := strings.IndexByte(seg, '/'); i >= 0 {
		seg = seg[:i]
	}
	return riskSystemTrees[seg]
}

var riskBenignDevs = riskSet("null zero full random urandom tty stdin stdout stderr console ptmx")

func riskBenignDev(p string) bool {
	if !strings.HasPrefix(p, "/dev/") {
		return false
	}
	r := p[5:]
	if riskBenignDevs[r] {
		return true
	}
	for _, pre := range []string{"fd/", "pts/", "shm/", "tcp/", "udp/", "tty"} {
		if strings.HasPrefix(r, pre) {
			return true
		}
	}
	return false
}

var riskBlockPrefixes = []string{
	"sd", "hd", "vd", "xvd", "nvme", "mmcblk", "loop", "md", "dm-",
	"sr", "disk", "rdisk", "mapper/", "mem", "kmem", "port", "dasd",
	"ram", "nbd", "zram", "rbd", "vg", "mtd", "block/", "fb",
}

func riskIsBlockDev(p string) bool {
	if !strings.HasPrefix(p, "/dev/") {
		return false
	}
	r := p[5:]
	for _, pre := range riskBlockPrefixes {
		if strings.HasPrefix(r, pre) {
			return true
		}
	}
	return false
}

var riskSensNames = riskSet("authorized_keys authorized_keys2 sshd_config ssh_config id_rsa id_dsa id_ecdsa id_ed25519 id_ecdsa_sk id_ed25519_sk shadow gshadow passwd group sudoers fstab crypttab")

// riskIsLockoutSensitive reports files whose modification or removal can lock out
// remote SSH access, break authentication, or render the host unbootable.
func riskIsLockoutSensitive(p string) bool {
	b := path.Base(p)
	if riskSensNames[b] {
		return true
	}
	if strings.HasPrefix(b, "ssh_host_") && strings.HasSuffix(b, "_key") {
		return true
	}
	if b == ".ssh" || b == "sudoers.d" || p == "/etc/ssh" || strings.HasPrefix(p, "/etc/ssh/") ||
		p == "/etc/sudoers.d" || strings.HasPrefix(p, "/etc/sudoers.d/") {
		return true
	}
	return false
}

// riskIsCriticalWritePath reports paths whose write/overwrite is immediately
// Critical for operational anti-lockout protection (/etc/ssh, /etc/shadow, block devices, etc.).
func riskIsCriticalWritePath(p string) bool {
	if riskIsBlockDev(p) || p == "/proc/sysrq-trigger" {
		return true
	}
	b := path.Base(p)
	if p == "/etc/shadow" || p == "/etc/gshadow" || p == "/etc/sudoers" || p == "/etc/passwd" || p == "/etc/fstab" || p == "/etc/crypttab" {
		return true
	}
	if p == "/etc/ssh" || strings.HasPrefix(p, "/etc/ssh/") ||
		p == "/etc/sudoers.d" || strings.HasPrefix(p, "/etc/sudoers.d/") {
		return true
	}
	if b == "authorized_keys" || b == "authorized_keys2" || b == "sshd_config" ||
		strings.Contains("/"+p+"/", "/.ssh/") ||
		(strings.HasPrefix(b, "ssh_host_") && strings.HasSuffix(b, "_key")) {
		return true
	}
	return false
}

var riskCredBases = riskSet("id_rsa id_dsa id_ecdsa id_ed25519 id_ecdsa_sk id_ed25519_sk shadow gshadow sudoers authorized_keys authorized_keys2 .netrc .pgpass .git-credentials")

// riskIsCredWord reports whether a path or argument targets private keys or credentials,
// including glob/wildcard patterns or variable-expanded tails like $HOME/.ssh/id_rsa.
func riskIsCredWord(t string) bool {
	if t == "" {
		return false
	}
	cleaned := path.Clean(strings.TrimSpace(t))
	b := riskBaseName(cleaned)
	if riskCredBases[b] {
		return true
	}
	if strings.Contains("/"+cleaned+"/", "/.ssh/") && !strings.HasSuffix(b, ".pub") {
		return true
	}
	if strings.HasPrefix(b, "ssh_host_") && strings.HasSuffix(b, "_key") {
		return true
	}
	if b == "credentials" && strings.Contains(cleaned, ".aws") {
		return true
	}
	if strings.HasSuffix(b, ".key") && !strings.HasSuffix(b, "_pub.key") {
		return true
	}
	if strings.ContainsAny(cleaned, "*?[") {
		lower := strings.ToLower(cleaned)
		if strings.Contains(lower, "/.ssh") ||
			strings.HasPrefix(lower, "/etc/shad") ||
			strings.HasPrefix(lower, "/etc/gshad") ||
			strings.HasPrefix(lower, "/etc/sudoer") ||
			strings.HasPrefix(lower, "/etc/ssh/ssh_host") ||
			strings.Contains(lower, "authorized_key") {
			return true
		}
	}
	return false
}

func riskIsDotDots(p string) bool {
	for _, s := range strings.Split(p, "/") {
		if s != ".." {
			return false
		}
	}
	return p != ""
}

func riskPathDanger(p string, glob, recursive, rel bool) string {
	switch {
	case p == "/":
		return "操作目标为文件系统根目录"
	case strings.HasPrefix(p, "/"):
		if (recursive || glob) && riskIsSystemRoot(p) {
			return "操作目标为系统顶级目录 (" + riskShort(p) + ")"
		}
	case strings.HasPrefix(p, "~"):
		if !strings.Contains(p, "/") && (recursive || glob) {
			return "操作目标为用户家目录"
		}
	case rel && recursive && (p == "." || p == ".." || riskIsDotDots(p)):
		return "操作目标为当前目录或上级目录"
	}
	return ""
}

func riskEmptyTail(tail string) bool {
	switch tail {
	case "/", "/*", "*", "/.*", "/.", "/**":
		return true
	}
	return false
}

// riskDelDanger checks whether recursively deleting or mutating w is catastrophic,
// including unguarded variable expansions like $DIR/ or "$DIR/*".
func riskDelDanger(w shellWord, recursive, rel bool) string {
	if recursive && w.hasVar && !w.guarded && (w.unqVar || riskEmptyTail(w.tail)) {
		return "删除目标包含未加 ${VAR:?} 守卫且可能为空的变量"
	}
	for _, alt := range riskExpandBraces(w.text, 32, 0) {
		p, glob := riskNormPath(alt)
		if r := riskPathDanger(p, glob, recursive, rel); r != "" {
			return r
		}
	}
	return ""
}

func riskExpandBraces(s string, limit, depth int) []string {
	i := strings.IndexByte(s, '{')
	if i < 0 || depth > 6 {
		return []string{s}
	}
	d, end := 0, -1
	var cuts []int
scan:
	for j := i; j < len(s); j++ {
		switch s[j] {
		case '{':
			d++
		case '}':
			d--
			if d == 0 {
				end = j
				break scan
			}
		case ',':
			if d == 1 {
				cuts = append(cuts, j)
			}
		}
	}
	if end < 0 || len(cuts) == 0 {
		return []string{s}
	}
	pre, post := s[:i], s[end+1:]
	var out []string
	start := i + 1
	for _, c := range append(cuts, end) {
		for _, r := range riskExpandBraces(pre+s[start:c]+post, limit, depth+1) {
			out = append(out, r)
			if len(out) >= limit {
				return out
			}
		}
		start = c + 1
	}
	return out
}
