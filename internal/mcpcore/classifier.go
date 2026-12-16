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
	RiskLevel           string
	Reasons             []string
	Force, Irreversible bool
	Deny                string
	SaferSuggestion     string
	RequireConfirmWord  string
}

// ToModel converts an internal Classification into the shared model.McpClassification DTO.
func (c Classification) ToModel() model.McpClassification {
	return model.McpClassification{
		Required:           c.Required,
		Risk:               c.Risk,
		RiskLevel:          c.RiskLevel,
		Reasons:            append([]string(nil), c.Reasons...),
		Force:              c.Force,
		Irreversible:       c.Irreversible,
		Deny:               c.Deny,
		SaferSuggestion:    c.SaferSuggestion,
		RequireConfirmWord: c.RequireConfirmWord,
	}
}

var Diagnostics = map[string]string{
	"ls": "ls", "ll": "ls -l", "ls -la /tmp": "ls -la /tmp",
	"uname -sm": "uname -sm", "df": "df", "free": "free", "ps": "ps", "jps": "jps", "netstat -tlpn": "netstat -tlpn",
	"uptime": "uptime", "pwd": "pwd", "id": "id", "whoami": "whoami",
	"uname": "uname", "uname -a": "uname -a", "df -h": "df -h", "free -m": "free -m", "date": "date", "hostname": "hostname",
	"java -version": "java -version", "ss -tlpn": "ss -tlpn", "docker ps": "docker ps", "docker images": "docker images",
	"redis-cli info": "redis-cli info", "redis-cli dbsize": "redis-cli dbsize",
}

var irreversible = regexp.MustCompile(`(?i)\b(rm|rmdir|shred|mkfs(?:\.\w+)?|dd|wipefs|fdisk|parted|reboot|shutdown|poweroff|halt|kill|killall|pkill|flushall|flushdb|drop|truncate)\b`)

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
	unquoted := strings.NewReplacer("'", "", "\"", "", "\\", "").Replace(strings.TrimSpace(p))
	if unquoted == "" {
		return false
	}
	norm, _ := riskNormPath(unquoted)
	return riskIsCredWord(unquoted) || riskIsCredWord(norm)
}

func isSafeReadCommand(command string) bool {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return false
	}
	if _, ok := Diagnostics[trimmed]; ok {
		return true
	}
	acc, hasErr := classifyShellCommand(trimmed)
	return !hasErr && acc.level == riskLow
}

func sensitiveWriteTarget(command string) bool {
	acc, _ := classifyShellCommand(command)
	return acc.level >= riskHigh
}

// Classify assigns required capability level, 4-tier risk level, safer suggestions,
// confirm words, and custom rule overrides for an MCP tool call.
func Classify(tool, command, target, arguments string, rules []model.McpCustomRule) Classification {
	c := Classification{
		Required:  "read",
		Risk:      "read",
		RiskLevel: "low",
		Reasons:   []string{},
	}
	switch tool {
	case "arcssh_list_hosts", "arcssh_host_status", "arcssh_list_services", "arcssh_discover_services", "arcssh_sftp_list", "arcssh_sftp_read", "arcssh_sftp_tail", "arcssh_open_terminal", "arcssh_exec_poll", "arcssh_exec_stop", "arcssh_ask_user":
		if (tool == "arcssh_sftp_read" || tool == "arcssh_sftp_tail") && sensitiveCredentialArg(target) {
			c.Required, c.Risk, c.RiskLevel = "full", "high_risk", "high"
			c.Reasons = append(c.Reasons, "目标为系统敏感凭据路径")
			c.SaferSuggestion = "请避免将私钥或系统凭据直接输出到 AI 对话上下文中"
		}
	case "arcssh_exec_readonly", "arcssh_exec_batch_readonly":
		trimmed := strings.TrimSpace(command)
		if trimmed == "" {
			c.Deny = tool + " 仅允许安全的只读诊断命令"
			return c
		}
		if _, ok := Diagnostics[trimmed]; !ok {
			acc, hasErr := classifyShellCommand(trimmed)
			if hasErr || acc.level != riskLow {
				applyRiskAcc(&c, acc, hasErr)
				c.Deny = tool + " 仅允许安全的只读诊断命令"
				return c
			}
		}
	case "arcssh_sftp_write", "arcssh_sftp_relay":
		c.Required, c.Risk, c.RiskLevel = "write", "write", "medium"
		cleaned := path.Clean(strings.TrimSpace(target))
		if riskIsCriticalWritePath(cleaned) {
			c.Required, c.Risk, c.RiskLevel = "full", "high_risk", "critical"
			c.Reasons = append(c.Reasons, "目标为防锁死核心配置、凭据或原始块设备路径")
			c.SaferSuggestion = "写入此路径可能造成连接锁死或不可逆损毁，请先备份并保持第二条活跃会话"
			c.RequireConfirmWord = "CONFIRM"
		} else if sensitive(target) {
			c.Required, c.Risk, c.RiskLevel = "full", "high_risk", "high"
			c.Reasons = append(c.Reasons, "目标为系统敏感路径")
		}
	case "arcssh_exec", "arcssh_exec_start":
		acc, hasErr := classifyShellCommand(command)
		applyRiskAcc(&c, acc, hasErr)
		c.Irreversible = acc.level >= riskCritical || irreversible.MatchString(command)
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
		if c.RiskLevel == "" || c.RiskLevel == "low" || c.RiskLevel == "medium" {
			c.RiskLevel = "high"
		}
		c.Force = true
	}
	return c
}

func applyRiskAcc(c *Classification, acc riskAcc, hasErr bool) {
	lvl := acc.level
	if hasErr && lvl < riskHigh {
		lvl = riskHigh
	}
	switch lvl {
	case riskLow:
		c.Required, c.Risk, c.RiskLevel = "read", "read", "low"
	case riskMedium:
		c.Required, c.Risk, c.RiskLevel = "write", "write", "medium"
	case riskHigh:
		c.Required, c.Risk, c.RiskLevel = "full", "high_risk", "high"
	case riskCritical:
		c.Required, c.Risk, c.RiskLevel = "full", "high_risk", "critical"
		c.RequireConfirmWord = "CONFIRM"
	}
	for _, e := range acc.es {
		c.Reasons = append(c.Reasons, e.why)
	}
	if len(c.Reasons) == 0 && lvl >= riskMedium {
		c.Reasons = append(c.Reasons, "命令包含变更、写入、提权或不可审阅操作")
	}
	if hint := acc.saferHint(); hint != "" {
		c.SaferSuggestion = hint
	} else if lvl == riskCritical {
		c.SaferSuggestion = "极高危操作不可逆或可能中断连接，请先核实命令参数并做好备份再输入 CONFIRM 确认"
	}
}
