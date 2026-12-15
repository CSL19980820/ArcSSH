package mcpcore

import (
	"arcssh/internal/model"
	"path"
	"regexp"
	"strings"
)

type Classification struct {
	Required            model.McpAccessLevel
	Risk                string
	Reasons             []string
	Force, Irreversible bool
	Deny                string
}

var Diagnostics = map[string]string{
	"ls": "ls", "ll": "ls -l", "ls -la /tmp": "ls -la /tmp",
	"uname -sm": "uname -sm", "df": "df", "free": "free", "ps": "ps", "jps": "jps", "netstat -tlpn": "netstat -tlpn",
	"uptime": "uptime", "pwd": "pwd", "id": "id", "whoami": "whoami",
	"uname": "uname", "uname -a": "uname -a", "df -h": "df -h", "free -m": "free -m", "date": "date", "hostname": "hostname",
	"java -version": "java -version", "ss -tlpn": "ss -tlpn", "docker ps": "docker ps", "docker images": "docker images",
	"redis-cli info": "redis-cli info", "redis-cli dbsize": "redis-cli dbsize",
}

var readOnlyBinaries = map[string]bool{
	"ls": true, "ll": true, "cat": true, "head": true, "tail": true, "stat": true,
	"ps": true, "jps": true, "df": true, "free": true, "uptime": true, "uname": true,
	"whoami": true, "id": true, "pwd": true, "hostname": true, "date": true, "ss": true,
	"netstat": true, "wc": true, "du": true, "which": true, "grep": true, "find": true,
}

var destructive = regexp.MustCompile(`(?i)\b(rm|rmdir|mkfs(?:\.\w+)?|dd|fdisk|parted|wipefs|reboot|shutdown|poweroff|halt|kill|pkill|killall|chmod|chown|chgrp|iptables|nft|ufw|firewall-cmd|curl|wget|sudo|su|passwd|useradd|userdel|usermod|flushall|flushdb|drop|truncate|alter|grant|slaveof|replicaof)\b|\bsystemctl\s+(stop|restart|disable|mask|enable)\b|\bdocker\s+(system\s+)?(rm|rmi|stop|kill|prune)\b|\bcrontab\s+-[re]|\bconfig\s+set\b|\bredis-cli\b.*\bkeys\b`)
var codeExecBypass = regexp.MustCompile(`(?i)\b(eval|exec|source|xargs|nc|ncat|netcat|socat|mkfifo)\b|\b(?:ba|z|da|a|k)?sh\s+-[a-z]*c\b|\|\s*(?:env\s+)?(?:ba|z|da|a|k)?sh\b|\bpython[23]?\s+-[a-z]*c\b|\b(?:perl|ruby|node)\s+-[a-z]*e\b|\bphp\s+-[a-z]*r\b|\bawk\b[^;\n]*\bsystem\s*\(|/dev/(?:tcp|udp)/|\$\(|` + "`")
var irreversible = regexp.MustCompile(`(?i)\b(rm|mkfs|dd|reboot|shutdown|poweroff|halt|kill|flushall|flushdb|drop|truncate)\b`)

func sensitive(p string) bool {
	p = path.Clean(p)
	for _, root := range []string{"/etc", "/usr", "/boot", "/bin", "/sbin", "/lib", "/var/spool/cron"} {
		if p == root || strings.HasPrefix(p, root+"/") {
			return true
		}
	}
	return strings.Contains("/"+p+"/", "/.ssh/") || path.Base(p) == "authorized_keys" || path.Base(p) == "sudoers"
}

func sensitiveCredentialArg(p string) bool {
	unquoted := strings.NewReplacer("'", "", "\"", "").Replace(strings.TrimSpace(p))
	if unquoted == "" {
		return false
	}
	cleaned := path.Clean(unquoted)
	base := path.Base(cleaned)
	if strings.Contains("/"+cleaned+"/", "/.ssh/") ||
		base == "shadow" || base == "gshadow" || base == "sudoers" || base == "authorized_keys" {
		return true
	}
	// Block wildcard/glob attempts targeting credential files (e.g. /etc/shad*, /root/.ssh/*).
	if strings.ContainsAny(cleaned, "*?[") {
		lower := strings.ToLower(cleaned)
		if strings.Contains(lower, "/.ssh") ||
			strings.HasPrefix(lower, "/etc/shad") ||
			strings.HasPrefix(lower, "/etc/gshad") ||
			strings.HasPrefix(lower, "/etc/sudoer") ||
			strings.Contains(lower, "authorized_key") {
			return true
		}
	}
	return false
}

func isSafeReadCommand(command string) bool {
	trimmed := strings.TrimSpace(command)
	if _, ok := Diagnostics[trimmed]; ok {
		return true
	}
	if trimmed == "" || strings.ContainsAny(trimmed, ";|&><`\n\r\"'$*?[{}\\~") {
		return false
	}
	if destructive.MatchString(trimmed) || irreversible.MatchString(trimmed) {
		return false
	}
	fields := strings.Fields(trimmed)
	if len(fields) == 0 || !readOnlyBinaries[fields[0]] {
		return false
	}
	switch fields[0] {
	case "find":
		for _, arg := range fields[1:] {
			if arg == "-delete" ||
				strings.HasPrefix(arg, "-exec") ||
				strings.HasPrefix(arg, "-ok") ||
				strings.HasPrefix(arg, "-fprint") ||
				strings.HasPrefix(arg, "-fls") {
				return false
			}
		}
	case "date":
		for _, arg := range fields[1:] {
			if arg == "-s" || strings.HasPrefix(arg, "--set") {
				return false
			}
		}
	case "cat", "head", "tail", "grep":
		for _, arg := range fields[1:] {
			if sensitiveCredentialArg(arg) {
				return false
			}
		}
	}
	return true
}

func sensitiveWriteTarget(command string) bool {
	if !strings.Contains(command, ">") && !strings.Contains(command, "tee") {
		return false
	}
	for _, tok := range strings.FieldsFunc(command, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '>' || r == ';' || r == '|'
	}) {
		unquoted := strings.NewReplacer("'", "", "\"", "").Replace(tok)
		if strings.HasPrefix(unquoted, "/") && sensitive(unquoted) {
			return true
		}
	}
	return false
}

// Classify assigns required capability level, risk tier, and custom rule overrides for an MCP tool call.
func Classify(tool, command, target, arguments string, rules []model.McpCustomRule) Classification {
	c := Classification{Required: "read", Risk: "read", Reasons: []string{}}
	switch tool {
	case "arcssh_list_hosts", "arcssh_host_status", "arcssh_list_services", "arcssh_discover_services", "arcssh_sftp_list", "arcssh_sftp_read", "arcssh_sftp_tail", "arcssh_open_terminal", "arcssh_exec_poll", "arcssh_exec_stop":
		if (tool == "arcssh_sftp_read" || tool == "arcssh_sftp_tail") && sensitiveCredentialArg(target) {
			c.Required, c.Risk = "full", "high_risk"
			c.Reasons = append(c.Reasons, "目标为系统敏感凭据路径")
		}
	case "arcssh_exec_readonly", "arcssh_exec_batch_readonly":
		if !isSafeReadCommand(command) {
			c.Deny = tool + " 仅允许安全的只读诊断命令"
			return c
		}
	case "arcssh_sftp_write", "arcssh_sftp_relay":
		c.Required, c.Risk = "write", "write"
		if sensitive(target) {
			c.Required, c.Risk = "full", "high_risk"
			c.Reasons = append(c.Reasons, "目标为系统敏感路径")
		}
	case "arcssh_exec", "arcssh_exec_start":
		if !isSafeReadCommand(command) {
			c.Required, c.Risk = "write", "write"
			c.Reasons = append(c.Reasons, "命令包含变更、管道或非常规只读操作")
		}
		for _, tok := range strings.Fields(command) {
			if sensitiveCredentialArg(tok) {
				c.Required, c.Risk = "full", "high_risk"
				c.Reasons = append(c.Reasons, "命令访问系统敏感凭据路径")
				break
			}
		}
		if destructive.MatchString(command) || codeExecBypass.MatchString(command) || sensitiveWriteTarget(command) ||
			(strings.Contains(strings.ToUpper(command), "DELETE ") && !strings.Contains(strings.ToUpper(command), " WHERE ")) {
			c.Required, c.Risk = "full", "high_risk"
			c.Reasons = append(c.Reasons, "命令包含破坏性、间接执行或特权操作")
		}
		c.Irreversible = irreversible.MatchString(command)
	default:
		c.Deny = "unknown tool"
		return c
	}
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		text := tool + "\n" + command + "\n" + target + "\n" + arguments
		matched := strings.Contains(text, r.Pattern)
		if r.IsRegex {
			re, err := regexp.Compile(r.Pattern)
			if err != nil {
				c.Deny = "invalid policy expression"
				return c
			}
			matched = re.MatchString(text)
		}
		if !matched {
			continue
		}
		c.Reasons = append(c.Reasons, "命中规则 "+r.Name)
		if r.Action == "deny" {
			c.Deny = "调用被自定义规则禁止"
			return c
		}
		c.Risk = "high_risk"
		c.Force = true
	}
	return c
}
