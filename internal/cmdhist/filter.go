// Package cmdhist records shell commands verified by terminal screen echo into
// lightweight pure-Go 0600 JSONL/sharded files via a 100ms async batch queue,
// filtering non-echoed passwords, secret patterns, and REPL/pager prompts.
package cmdhist

import (
	"regexp"
	"strings"
	"unicode"
)

// MaxCommand limits the byte length of any recorded command.
const MaxCommand = 2000

var promptWords = regexp.MustCompile(`(?i)password|passphrase|passcode|passwd|\bpass\b|\bpin\b|verification code|security code|auth(?:entication)? code|\botp\b|\bmfa\b|\b2fa\b|token|secret|credential|api key|\[sudo\]|密码|口令|验证码|动态码|安全码|令牌|密钥|密碼|驗證碼|動態碼|安全碼|權杖|金鑰|密鑰`)

// PasswordPrompt reports whether prompt text appears to ask for a password, passphrase, or secret.
func PasswordPrompt(text string) bool {
	return promptWords.MatchString(text)
}

var programPrompt = regexp.MustCompile(`(?i)` + strings.Join([]string{
	`^\s*(?:--+\s*more\s*--+|\(end\))$`, // less / more pagers
	`^\s*:{1,2}$`,                       // vim / ed ex-mode
	`^\s*>{1,3}(?:\s|$)`,                // Python >>> / Node > / bash PS2
	`^\s*\.{3}>(?:\s|$)`,                // continuation prompts
	`^\s*in \[\d+\]:(?:\s|$)`,           // IPython
	`^\s*\((?:gdb|lldb|pdb)\)`,          // debuggers: (gdb), (lldb), (pdb)
	`^\s*(?:mysql|mariadb|sqlite3?|psql|redis-cli|redis|mongo|mongosh|node|deno|irb|pry|julia|scala|ghci|gdb|lldb|cqlsh|hive|spark-sql|jshell|trino|presto|duckdb|lftp|ftp|sftp)\s*>(?:\s|$)`,
	`^\s*irb\([^)]*\)[^>]*>(?:\s|$)`,
	`^\s*(?:\[\d+\]\s+)?pry\([^)]*\)[^>]*>(?:\s|$)`,
	`^\s*mariadb\s*\[[^\]]*\]>(?:\s|$)`,
	`^\s*sql>(?:\s|$)`,
	`^\s*[a-z_][\w.-]*(?:\([^)]*\))?[=*!^#]?['"-]?[#>]\s*$`,
}, "|"))

// ProgramPrompt reports whether text looks like an interactive REPL, DB client,
// debugger ((gdb)), or pager (-- More -- / (END)) rather than a shell prompt.
func ProgramPrompt(text string) bool {
	return programPrompt.MatchString(strings.TrimSpace(text))
}

var secretText = regexp.MustCompile(`(?i)` + strings.Join([]string{
	`(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|auth)\w*\s*=`,
	`--(?:password|passwd|pass|token|secret|api[_-]?key)(?:[= ]|$)`,
	`\bauthorization\s*:`,
	`\bbearer\s+\S`,
	`aws_secret`,
	`-----begin`,
	`://[^\s/:@]+:[^\s/@]+@`,
	`\bsshpass\b`,
}, "|"))

// Secret reports whether a command line carries clear credential/secret patterns.
func Secret(command string) bool {
	return secretText.MatchString(command)
}

func cleanCommand(line string) (string, bool) {
	if line == "" || line[0] == ' ' || line[0] == '\t' {
		return "", false // HISTCONTROL=ignorespace convention
	}
	line = strings.TrimSpace(line)
	if line == "" || len(line) > MaxCommand {
		return "", false
	}
	for _, r := range line {
		if unicode.IsControl(r) || r == '\ufffd' {
			return "", false
		}
	}
	if Secret(line) {
		return "", false
	}
	return line, true
}
