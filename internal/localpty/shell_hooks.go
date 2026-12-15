package localpty

import (
	"encoding/base64"
	"encoding/binary"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf16"
)

const powerShellPromptHookTemplate = `
if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
    $global:__ArcSSHOriginalPrompt = $function:prompt
    function global:prompt {
        $failed = -not $global:?
        # Keep $LASTEXITCODE untouched and restore $? without polluting $Error.
        if ($failed) { Write-Error 'arcssh-prompt-status' -ErrorAction Ignore }
        $original = $global:__ArcSSHOriginalPrompt.Invoke()
        $esc = [char]27
        $report = "$esc]133;A;arcssh=__ARCSSH_TOKEN__$([char]7)"
        if ($pwd.Provider.Name -eq 'FileSystem') {
            $report += "$esc]9;9;$($pwd.ProviderPath)$([char]7)"
        }
        return "$report$original$esc]133;B;arcssh=__ARCSSH_TOKEN__$([char]7)"
    }
}
`

func validHookToken(token string) bool {
	if token == "" || len(token) > 128 {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return false
		}
	}
	return true
}

// EncodePowerShellEncodedCommand encodes script as UTF-16LE Base64 for `-EncodedCommand`.
func EncodePowerShellEncodedCommand(script string) string {
	units := utf16.Encode([]rune(script))
	raw := make([]byte, len(units)*2)
	for i, u := range units {
		binary.LittleEndian.PutUint16(raw[i*2:], u)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

// PowerShellPromptHookScript returns the diskless prompt integration script bound to token.
func PowerShellPromptHookScript(token string) string {
	if !validHookToken(token) {
		token = "arcssh"
	}
	return strings.ReplaceAll(powerShellPromptHookTemplate, "__ARCSSH_TOKEN__", token)
}

// PowerShellStaysInteractive reports whether userArgs allow PowerShell to remain an
// interactive REPL after running an integration `-NoExit -EncodedCommand` hook.
func PowerShellStaysInteractive(userArgs []string) bool {
	for i := 0; i < len(userArgs); i++ {
		arg := strings.TrimSpace(userArgs[i])
		if arg == "" {
			continue
		}
		lower := strings.ToLower(arg)
		if !strings.HasPrefix(lower, "-") && !strings.HasPrefix(lower, "/") {
			// Positional script/command argument makes PowerShell non-interactive.
			return false
		}
		flag := strings.TrimLeft(lower, "-/")
		switch flag {
		case "c", "cmd", "command",
			"f", "file",
			"e", "ec", "enc", "encodedcommand",
			"noninteractive", "noni",
			"v", "version", "h", "help", "?":
			return false
		}
	}
	return true
}

// CMDPromptHookValue wraps inheritedPrompt with OSC 133 and OSC 9;9 CWD reporting
// without writing anything to disk or using /K commands.
func CMDPromptHookValue(inheritedPrompt, token string) string {
	if !validHookToken(token) {
		token = "arcssh"
	}
	base := inheritedPrompt
	if strings.TrimSpace(base) == "" {
		base = "$P$G"
	}
	prefix := "$e]133;A;arcssh=" + token + "$e\\$e]9;9;$P$e\\"
	suffix := "$e]133;B;arcssh=" + token + "$e\\"
	if strings.Contains(base, "arcssh="+token) {
		return base
	}
	return prefix + base + suffix
}

// PrepareShellLaunch attaches diskless shell CWD/prompt hooks for interactive Windows
// PowerShell (`-NoExit -EncodedCommand ...`) and CMD (`PROMPT` env var) launches.
// Existing arguments or unsupported shells are preserved untouched.
func PrepareShellLaunch(exe string, userArgs, extraEnv []string, token string) (finalArgs, finalEnv []string, integrated bool) {
	finalArgs = slices.Clone(userArgs)
	finalEnv = slices.Clone(extraEnv)
	if !validHookToken(token) {
		return finalArgs, finalEnv, false
	}

	// Normalize separators because filepath.Base on Linux wouldn't split backslashes.
	norm := strings.ReplaceAll(exe, `\`, "/")
	base := strings.ToLower(norm)
	if idx := strings.LastIndexByte(base, '/'); idx >= 0 {
		base = base[idx+1:]
	}

	switch base {
	case "powershell.exe", "pwsh.exe":
		if !PowerShellStaysInteractive(userArgs) {
			return finalArgs, finalEnv, false
		}
		encoded := EncodePowerShellEncodedCommand(PowerShellPromptHookScript(token))
		finalArgs = append(finalArgs, "-NoExit", "-EncodedCommand", encoded)
		return finalArgs, finalEnv, true
	case "cmd.exe":
		if hasNonInteractiveCMDArg(userArgs) {
			return finalArgs, finalEnv, false
		}
		inherited := ""
		promptIdx := -1
		for i, kv := range finalEnv {
			if k, v, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, "PROMPT") {
				inherited = v
				promptIdx = i
			}
		}
		hooked := "PROMPT=" + CMDPromptHookValue(inherited, token)
		if promptIdx >= 0 {
			finalEnv[promptIdx] = hooked
		} else {
			finalEnv = append(finalEnv, hooked)
		}
		return finalArgs, finalEnv, true
	default:
		_ = filepath.Separator
		return finalArgs, finalEnv, false
	}
}

func hasNonInteractiveCMDArg(args []string) bool {
	for _, a := range args {
		lower := strings.ToLower(strings.TrimSpace(a))
		if lower == "/c" || lower == "-c" || strings.HasPrefix(lower, "/c ") {
			return true
		}
	}
	return false
}

func envDisablesHooks(env []string) bool {
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, "ARCSSH_DISABLE_SHELL_HOOKS") {
			v = strings.TrimSpace(v)
			return v == "1" || strings.EqualFold(v, "true")
		}
	}
	return false
}

