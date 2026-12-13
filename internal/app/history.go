package app

import (
	"arcssh/internal/sshclient"
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
)

const (
	defaultRemoteHistoryLimit = 300
	maxRemoteHistoryLimit     = 2000
	remoteHistoryTimeout      = 3 * time.Second
	remoteHistoryCommand      = `sh -c 'seen="|"; for f in "$HOME/.history" "$HOME/.ash_history" "$HOME/.bash_history" "$HOME/.zsh_history" "$HISTFILE"; do [ -n "$f" ] && [ -r "$f" ] || continue; case "$seen" in *"|$f|"*) continue ;; esac; seen="$seen$f|"; tail -n 2000 "$f" 2>/dev/null; done' 2>/dev/null || true`
)

var (
	zshHistoryPrefixRe = regexp.MustCompile(`^:\s*\d+:\d+;`)
	bashTimestampRe    = regexp.MustCompile(`^#\d{9,}$`)
)

// GetRemoteShellHistory reads recent shell command history from the remote host over
// an isolated non-interactive SSH exec channel so interactive terminals and remote history
// files are never polluted. On timeout or missing history files it returns an empty slice.
func (a *App) GetRemoteShellHistory(sessionID string, limit int) ([]string, error) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return []string{}, nil
	}
	if limit <= 0 {
		limit = defaultRemoteHistoryLimit
	}
	if limit > maxRemoteHistoryLimit {
		limit = maxRemoteHistoryLimit
	}

	var raw string
	err := a.withSession(sessionID, func(ctx context.Context, session *sshclient.Session) error {
		execCtx, cancel := context.WithTimeout(ctx, remoteHistoryTimeout)
		defer cancel()
		res, execErr := session.ExecCommand(execCtx, remoteHistoryCommand)
		if execErr != nil {
			if errors.Is(execErr, context.DeadlineExceeded) || errors.Is(execCtx.Err(), context.DeadlineExceeded) {
				return nil
			}
			return execErr
		}
		if res.ExitCode != 0 && strings.TrimSpace(res.Stdout) == "" {
			return nil
		}
		raw = res.Stdout
		return nil
	})
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return []string{}, nil
		}
		return nil, err
	}
	return parseRemoteShellHistory(raw, limit), nil
}

// parseRemoteShellHistory strips zsh extended timestamps and bash timestamp comments,
// merges zsh backslash-continued lines, drops blank entries, and returns up to limit
// unique commands ordered from newest to oldest.
func parseRemoteShellHistory(raw string, limit int) []string {
	if limit <= 0 {
		limit = defaultRemoteHistoryLimit
	}
	if strings.TrimSpace(raw) == "" {
		return []string{}
	}

	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	lines := strings.Split(normalized, "\n")

	commands := make([]string, 0, min(len(lines), limit*2))
	var pending strings.Builder
	continuing := false

	flushPending := func() {
		if !continuing {
			return
		}
		cmd := strings.TrimSpace(pending.String())
		pending.Reset()
		continuing = false
		if cmd != "" {
			commands = append(commands, cmd)
		}
	}

	for _, line := range lines {
		if !continuing {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || bashTimestampRe.MatchString(trimmed) {
				continue
			}
			if loc := zshHistoryPrefixRe.FindStringIndex(line); loc != nil {
				line = line[loc[1]:]
			}
		}

		// Zsh writes multiline history entries with a trailing backslash on each continued line.
		if strings.HasSuffix(line, `\`) && !strings.HasSuffix(line, `\\`) {
			if continuing {
				pending.WriteByte('\n')
			}
			pending.WriteString(strings.TrimSuffix(line, `\`))
			continuing = true
			continue
		}

		if continuing {
			pending.WriteByte('\n')
			pending.WriteString(line)
			flushPending()
			continue
		}

		cmd := strings.TrimSpace(line)
		if cmd != "" {
			commands = append(commands, cmd)
		}
	}
	flushPending()

	if len(commands) == 0 {
		return []string{}
	}

	result := make([]string, 0, min(len(commands), limit))
	seen := make(map[string]struct{}, min(len(commands), limit))
	for i := len(commands) - 1; i >= 0 && len(result) < limit; i-- {
		cmd := commands[i]
		if _, dup := seen[cmd]; dup {
			continue
		}
		seen[cmd] = struct{}{}
		result = append(result, cmd)
	}
	return result
}
