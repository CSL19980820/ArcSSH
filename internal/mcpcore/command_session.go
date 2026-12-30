package mcpcore

import (
	"regexp"
	"strings"
)

// CommandSession 由客户端连接或内置对话持有，随会话销毁。读写由所属 Engine.mu 保护。
type CommandSession struct {
	grants map[grantKey]uint64
}

var (
	systemdAction   = regexp.MustCompile(`^((?:/usr/bin/|/bin/)?systemctl) (?:--no-pager )?(start|restart|reload|stop) ([a-zA-Z0-9_][a-zA-Z0-9_@-]*)(?:\.service)?$`)
	containerAction = regexp.MustCompile(`^(docker|podman) (?:container )?(start|restart|stop) ([a-zA-Z0-9][a-zA-Z0-9_.-]*)$`)
	serviceScript   = regexp.MustCompile(`^/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.sh (?:start|restart|reload|stop)(?: [a-zA-Z0-9_./-]+)*$`)
)

// 只合并明确等价的写法，命令、动作和目标必须完整匹配。脚本参数保持原样。
func serviceCommandScope(command string) string {
	if strings.ContainsAny(command, "\r\n") {
		return ""
	}
	command = strings.Join(strings.FieldsFunc(command, func(r rune) bool { return r == ' ' || r == '\t' }), " ")
	if m := systemdAction.FindStringSubmatch(command); m != nil && !riskLockoutUnits[m[3]] {
		return m[1] + " " + m[2] + " " + m[3] + ".service"
	}
	if m := containerAction.FindStringSubmatch(command); m != nil {
		return m[1] + " container " + m[2] + " " + m[3]
	}
	if serviceScript.MatchString(command) {
		return command
	}
	return ""
}
