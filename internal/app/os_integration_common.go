package app

import (
	"arcssh/internal/model"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
)

// NormalizeOpenDirArg strips the trailing sentinel dot appended by Windows Explorer
// ("C:\." -> "C:\") while keeping regular directory paths clean.
func NormalizeOpenDirArg(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.Trim(s, `"`)
	if s == "" {
		return ""
	}
	// Strip the Explorer trailing-backslash guard dot: `C:\.` or `D:\foo\.` or `D:\foo.`
	if len(s) >= 2 && strings.HasSuffix(s, ".") && !strings.HasSuffix(s, "..") {
		candidate := s[:len(s)-1]
		if strings.HasSuffix(candidate, `\`) || strings.HasSuffix(candidate, `/`) {
			s = candidate
		} else if len(candidate) > 0 && candidate != "." {
			s = candidate
		}
	}
	// Strip non-root trailing Windows backslash so Linux hosts normalize Windows paths identically to Windows filepath.Clean.
	if strings.HasSuffix(s, `\`) && !(len(s) == 3 && s[1] == ':') {
		s = strings.TrimRight(s, `\`)
	}
	return filepath.Clean(s)
}

// ParseSSHDeepLink parses ssh://[user@]host[:port][/path] deep links into a QuickConnectRequest.
func ParseSSHDeepLink(raw string) (model.QuickConnectRequest, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return model.QuickConnectRequest{}, false
	}
	lower := strings.ToLower(trimmed)
	if !strings.HasPrefix(lower, "ssh://") {
		return model.QuickConnectRequest{}, false
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return model.QuickConnectRequest{}, false
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return model.QuickConnectRequest{}, false
	}
	port := 22
	if rawPort := strings.TrimSpace(u.Port()); rawPort != "" {
		if parsed, perr := strconv.Atoi(rawPort); perr == nil && parsed >= 1 && parsed <= 65535 {
			port = parsed
		}
	}
	user := ""
	if u.User != nil {
		user = strings.TrimSpace(u.User.Username())
	}
	if user == "" {
		user = "root"
	}
	return model.QuickConnectRequest{
		Host:       host,
		Port:       port,
		Username:   user,
		AuthMethod: "password",
		Name:       host,
	}, true
}

// ParseLaunchArgs extracts --open-dir or ssh:// deep link intents from CLI / second-instance args.
func ParseLaunchArgs(args []string) (openDir string, sshReq *model.QuickConnectRequest) {
	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		if arg == "" {
			continue
		}
		if strings.HasPrefix(arg, "--open-dir=") {
			openDir = NormalizeOpenDirArg(strings.TrimPrefix(arg, "--open-dir="))
			continue
		}
		if arg == "--open-dir" && i+1 < len(args) {
			openDir = NormalizeOpenDirArg(args[i+1])
			i++
			continue
		}
		if req, ok := ParseSSHDeepLink(arg); ok {
			reqCopy := req
			sshReq = &reqCopy
		}
	}
	return openDir, sshReq
}
