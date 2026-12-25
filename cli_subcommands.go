package main

import (
	"arcssh/internal/app"
	"arcssh/internal/buildinfo"
	"arcssh/internal/fidoaskpass"
	"arcssh/internal/model"
	"arcssh/internal/paths"
	"arcssh/internal/selfupdate"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	subcommandFidoAskpass = "--fido-askpass"
	subcommandApplyUpdate = "--apply-update"
)

type localShellIntent struct {
	Profile     string `json:"profile,omitempty"`
	Directory   string `json:"directory,omitempty"`
	ReuseWindow bool   `json:"reuseWindow,omitempty"`
}

type desktopLaunchIntent struct {
	OpenDir         string
	SSHReq          *model.QuickConnectRequest
	LocalShell      *localShellIntent
	Background      bool
	ReuseWindow     bool
	InteractiveOnly bool
}

// maybeRunSubcommand intercepts short-lived CLI helper modes at the earliest point in main()
// before asyncpreempt checks, crashlog initialization, GUI startup, or single-instance locking.
func maybeRunSubcommand(args []string) (handled bool, exitCode int) {
	return runSubcommandWithIO(args, os.Getenv(fidoaskpass.EnvFlag) == "1", os.Stdout, os.Stderr, func(ctx context.Context, job selfupdate.HelperJob) error {
		return selfupdate.RunHelperJob(ctx, job)
	})
}

func runSubcommandWithIO(
	args []string,
	envAskpass bool,
	stdout io.Writer,
	stderr io.Writer,
	runUpdate func(context.Context, selfupdate.HelperJob) error,
) (bool, int) {
	if envAskpass {
		return true, fidoaskpass.HandleCLI(args, stdout)
	}
	if len(args) > 0 && args[0] == subcommandFidoAskpass {
		return true, fidoaskpass.HandleCLI(args[1:], stdout)
	}
	if len(args) > 0 && args[0] == subcommandApplyUpdate {
		job, err := parseApplyUpdateJob(args[1:])
		if err != nil {
			_, _ = fmt.Fprintln(stderr, "arcssh apply-update:", err)
			return true, 2
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		if err := runUpdate(ctx, job); err != nil {
			_, _ = fmt.Fprintln(stderr, "arcssh apply-update:", err)
			return true, 1
		}
		return true, 0
	}
	return false, 0
}

func parseApplyUpdateJob(args []string) (selfupdate.HelperJob, error) {
	if len(args) == 1 {
		jobPath := ""
		if !strings.HasPrefix(args[0], "-") {
			jobPath = strings.TrimSpace(args[0])
		} else if after, ok := strings.CutPrefix(args[0], "--job="); ok {
			jobPath = strings.TrimSpace(after)
		}
		if jobPath != "" {
			raw, err := os.ReadFile(jobPath)
			if err != nil {
				return selfupdate.HelperJob{}, fmt.Errorf("read update job file %q: %w", jobPath, err)
			}
			var wrapped struct {
				Job selfupdate.HelperJob `json:"job"`
			}
			var job selfupdate.HelperJob
			if err := json.Unmarshal(raw, &wrapped); err == nil && (wrapped.Job.StagedExe != "" || wrapped.Job.Install.Exe != "") {
				job = wrapped.Job
			} else if err := json.Unmarshal(raw, &job); err != nil {
				return selfupdate.HelperJob{}, fmt.Errorf("parse update job file %q: %w", jobPath, err)
			}
			if job.Install.Root == "" && job.Install.Exe != "" {
				job.Install.Root = filepath.Dir(job.Install.Exe)
			}
			if job.Install.Exe == "" || job.Install.Root == "" || job.StagedExe == "" {
				return selfupdate.HelperJob{}, errors.New("incomplete update job paths")
			}
			return job, nil
		}
	}

	var job selfupdate.HelperJob
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			job.Args = append(job.Args, args[i+1:]...)
			break
		}
		name, val, hasEq := strings.Cut(arg, "=")
		nextVal := func() (string, error) {
			if hasEq {
				return val, nil
			}
			if i+1 >= len(args) {
				return "", fmt.Errorf("missing value for %s", name)
			}
			i++
			return args[i], nil
		}
		switch name {
		case "--parent-pid", "--pid":
			raw, err := nextVal()
			if err != nil {
				return selfupdate.HelperJob{}, err
			}
			pid, err := strconv.Atoi(strings.TrimSpace(raw))
			if err != nil || pid < 0 {
				return selfupdate.HelperJob{}, fmt.Errorf("invalid parent pid %q", raw)
			}
			job.ParentPID = pid
		case "--exe", "--target", "--target-exe":
			v, err := nextVal()
			if err != nil {
				return selfupdate.HelperJob{}, err
			}
			job.Install.Exe = strings.TrimSpace(v)
		case "--root":
			v, err := nextVal()
			if err != nil {
				return selfupdate.HelperJob{}, err
			}
			job.Install.Root = strings.TrimSpace(v)
		case "--staged", "--staged-exe":
			v, err := nextVal()
			if err != nil {
				return selfupdate.HelperJob{}, err
			}
			job.StagedExe = strings.TrimSpace(v)
		case "--relaunch":
			if !hasEq {
				job.Relaunch = true
			} else {
				b, err := strconv.ParseBool(strings.TrimSpace(val))
				if err != nil {
					return selfupdate.HelperJob{}, fmt.Errorf("invalid relaunch flag %q", val)
				}
				job.Relaunch = b
			}
		case "--arg":
			v, err := nextVal()
			if err != nil {
				return selfupdate.HelperJob{}, err
			}
			job.Args = append(job.Args, v)
		default:
			return selfupdate.HelperJob{}, fmt.Errorf("unknown option %q", arg)
		}
	}
	if job.Install.Root == "" && job.Install.Exe != "" {
		job.Install.Root = filepath.Dir(job.Install.Exe)
	}
	if job.Install.Exe == "" || job.Install.Root == "" || job.StagedExe == "" {
		return selfupdate.HelperJob{}, errors.New("incomplete update job paths")
	}
	return job, nil
}

// resolveSingleInstanceID combines canonical data directory isolation with
// buildinfo.Development namespace isolation and privilege elevation isolation.
func resolveSingleInstanceID(dataDir string, elevated bool) string {
	base := paths.SingleInstanceIDWithOptions(dataDir, elevated)
	if !buildinfo.Development {
		return base
	}
	const releasePrefix = "com.arcssh.desktop."
	if after, ok := strings.CutPrefix(base, releasePrefix); ok {
		return buildinfo.Namespace + "." + after
	}
	return base + ".dev"
}

// parseDesktopLaunchArgs extends app.ParseLaunchArgs with --local-shell, --background,
// --reuse-window, PuTTY, Xshell, SecureCRT, and common 4A bastion launch flags.
func parseDesktopLaunchArgs(args []string) desktopLaunchIntent {
	return parseDesktopLaunchArgsWithWorkDir(args, "")
}

func parseDesktopLaunchArgsWithWorkDir(args []string, workDir string) desktopLaunchIntent {
	baseOpenDir, baseSSHReq := app.ParseLaunchArgs(args)

	var intent desktopLaunchIntent
	var hasLocalShell bool
	var localProfile string
	var explicitDir string

	rest := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		raw := strings.TrimSpace(args[i])
		if raw == "" || strings.HasPrefix(raw, "-psn_") {
			continue
		}
		name, val, hasEq := strings.Cut(raw, "=")
		switch name {
		case "--background":
			if !hasEq {
				intent.Background = true
			}
			continue
		case "--reuse-window":
			if !hasEq {
				intent.ReuseWindow = true
			}
			continue
		case "--interactive-only":
			if !hasEq {
				intent.InteractiveOnly = true
			}
			continue
		case "--local-shell":
			hasLocalShell = true
			if hasEq {
				localProfile = strings.TrimSpace(val)
			}
			continue
		case "--open-dir", "--dir":
			if hasEq {
				explicitDir = app.NormalizeOpenDirArg(val)
				continue
			}
			if i+1 < len(args) {
				explicitDir = app.NormalizeOpenDirArg(args[i+1])
				i++
			}
			continue
		}
		rest = append(rest, args[i])
	}

	if explicitDir == "" {
		explicitDir = baseOpenDir
	}
	if explicitDir != "" && workDir != "" && !filepath.IsAbs(explicitDir) && filepath.VolumeName(explicitDir) == "" {
		explicitDir = filepath.Clean(filepath.Join(workDir, explicitDir))
	}

	// Suppress implicit local-shell / directory launches when auto-started in background.
	if intent.Background {
		if len(rest) == 0 && !hasLocalShell && explicitDir == "" {
			return intent
		}
		if hasLocalShell || explicitDir != "" {
			if _, ok := parseCompatibleSSHArgs(rest); !ok {
				return intent
			}
		}
	}

	if req, ok := parseCompatibleSSHArgs(rest); ok {
		intent.SSHReq = req
	} else if baseSSHReq != nil {
		reqCopy := *baseSSHReq
		intent.SSHReq = &reqCopy
	}

	if hasLocalShell {
		intent.LocalShell = &localShellIntent{
			Profile:     localProfile,
			Directory:   explicitDir,
			ReuseWindow: intent.ReuseWindow,
		}
		if localProfile == "" && explicitDir != "" {
			intent.OpenDir = explicitDir
		}
	} else if explicitDir != "" {
		intent.OpenDir = explicitDir
	} else if intent.SSHReq == nil && len(rest) == 1 && !strings.HasPrefix(rest[0], "-") && !strings.HasPrefix(rest[0], "/") {
		candidate := rest[0]
		if workDir != "" && !filepath.IsAbs(candidate) && filepath.VolumeName(candidate) == "" {
			candidate = filepath.Join(workDir, candidate)
		}
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			if abs, absErr := filepath.Abs(candidate); absErr == nil {
				intent.OpenDir = filepath.Clean(abs)
			} else {
				intent.OpenDir = filepath.Clean(candidate)
			}
		}
	}

	return intent
}

func parseCompatibleSSHArgs(args []string) (*model.QuickConnectRequest, bool) {
	if len(args) == 0 {
		return nil, false
	}
	if req, ok := parseSecureCRTArgs(args); ok {
		return req, true
	}
	if req, ok := parseXshellArgs(args); ok {
		return req, true
	}
	if req, ok := parsePuTTYOrOpenSSHArgs(args); ok {
		return req, true
	}
	return nil, false
}

// parseSecureCRTArgs supports SecureCRT & domestic 4A bastion switches:
// /SSH2 [host] [/P port] [/L user] [/PASSWORD pass] [/N tabName] [/TITLEBAR title] [/T]
func parseSecureCRTArgs(args []string) (*model.QuickConnectRequest, bool) {
	var isSSH2 bool
	var host, portStr, user, pass, tabName, titleBar string

	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		if arg == "" {
			continue
		}
		next := func() (string, bool) {
			if i+1 >= len(args) {
				return "", false
			}
			i++
			return args[i], true
		}
		switch {
		case strings.EqualFold(arg, "/SSH2"):
			isSSH2 = true
		case strings.EqualFold(arg, "/SSH1"),
			strings.EqualFold(arg, "/TELNET"),
			strings.EqualFold(arg, "/RLOGIN"),
			strings.EqualFold(arg, "/SERIAL"),
			strings.EqualFold(arg, "/RAW"),
			strings.EqualFold(arg, "/LOCAL"):
			return nil, false
		case strings.EqualFold(arg, "/T"):
			// Tab mode flag accepted and ignored.
		case strings.EqualFold(arg, "/N"):
			v, ok := next()
			if !ok {
				return nil, false
			}
			tabName = strings.TrimSpace(v)
		case strings.EqualFold(arg, "/TITLEBAR"):
			v, ok := next()
			if !ok {
				return nil, false
			}
			titleBar = strings.TrimSpace(v)
		case strings.EqualFold(arg, "/L"):
			v, ok := next()
			if !ok {
				return nil, false
			}
			user = strings.TrimSpace(v)
		case strings.EqualFold(arg, "/P"):
			v, ok := next()
			if !ok {
				return nil, false
			}
			portStr = strings.TrimSpace(v)
		case strings.EqualFold(arg, "/PASSWORD"), strings.EqualFold(arg, "/PW"):
			v, ok := next()
			if !ok {
				return nil, false
			}
			pass = v
		case strings.HasPrefix(arg, "/"):
			return nil, false
		default:
			if host != "" {
				return nil, false
			}
			host = arg
		}
	}
	if !isSSH2 || host == "" {
		return nil, false
	}
	req, ok := buildSSHRequest(host, portStr, user, pass, "")
	if !ok {
		return nil, false
	}
	if tabName != "" {
		req.Name = tabName
	} else if titleBar != "" {
		req.Name = titleBar
	}
	return req, true
}

// parseXshellArgs handles Xshell CLI flags (-url, -newtab) and bastion custom schemes
// such as xshell://, xftp://, sftp://, ssh://, and jms://.
func parseXshellArgs(args []string) (*model.QuickConnectRequest, bool) {
	var rawURL, tabName string
	var sawXshellFlag bool

	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		if arg == "" {
			continue
		}
		switch {
		case strings.EqualFold(arg, "-url"):
			sawXshellFlag = true
			if i+1 >= len(args) {
				return nil, false
			}
			i++
			rawURL = strings.TrimSpace(args[i])
		case strings.HasPrefix(strings.ToLower(arg), "-url="):
			sawXshellFlag = true
			rawURL = strings.TrimSpace(arg[len("-url="):])
		case strings.EqualFold(arg, "-newtab"):
			sawXshellFlag = true
			if i+1 >= len(args) {
				return nil, false
			}
			i++
			tabName = strings.TrimSpace(args[i])
		case strings.HasPrefix(strings.ToLower(arg), "-newtab="):
			sawXshellFlag = true
			tabName = strings.TrimSpace(arg[len("-newtab="):])
		case strings.HasPrefix(arg, "-"):
			return nil, false
		default:
			if rawURL != "" {
				return nil, false
			}
			rawURL = arg
		}
	}
	if rawURL == "" {
		return nil, false
	}

	if req, ok := parseDeepLinkOrBastionURL(rawURL); ok {
		if tabName != "" {
			req.Name = tabName
		}
		return req, true
	}
	if sawXshellFlag {
		req, ok := buildSSHRequest(rawURL, "", "", "", "")
		if ok && tabName != "" {
			req.Name = tabName
		}
		return req, ok
	}
	return nil, false
}

// parsePuTTYOrOpenSSHArgs handles PuTTY flags (-ssh, -l, -P, -pw, -i) and OpenSSH flags (ssh, -p, -l, -i).
func parsePuTTYOrOpenSSHArgs(args []string) (*model.QuickConnectRequest, bool) {
	var sawFlag bool
	var target, portStr, user, pass, keyPath string

	idx := 0
	if len(args) > 1 {
		base := strings.ToLower(filepath.Base(strings.TrimSpace(args[0])))
		switch base {
		case "ssh", "ssh.exe", "putty", "putty.exe", "xshell", "xshell.exe":
			sawFlag = true
			idx = 1
		}
	}

	for ; idx < len(args); idx++ {
		arg := strings.TrimSpace(args[idx])
		if arg == "" {
			continue
		}
		next := func() (string, bool) {
			if idx+1 >= len(args) {
				return "", false
			}
			idx++
			return args[idx], true
		}
		switch {
		case arg == "-ssh":
			sawFlag = true
		case arg == "-l":
			sawFlag = true
			v, ok := next()
			if !ok {
				return nil, false
			}
			user = strings.TrimSpace(v)
		case strings.HasPrefix(arg, "-l") && len(arg) > 2:
			sawFlag = true
			user = strings.TrimSpace(arg[2:])
		case arg == "-P" || arg == "-p":
			sawFlag = true
			v, ok := next()
			if !ok {
				return nil, false
			}
			portStr = strings.TrimSpace(v)
		case strings.HasPrefix(arg, "-P") && len(arg) > 2:
			sawFlag = true
			portStr = strings.TrimSpace(arg[2:])
		case strings.HasPrefix(arg, "-p") && len(arg) > 2 && arg[2] >= '0' && arg[2] <= '9':
			sawFlag = true
			portStr = strings.TrimSpace(arg[2:])
		case arg == "-pw":
			sawFlag = true
			v, ok := next()
			if !ok {
				return nil, false
			}
			pass = v
		case arg == "-i":
			sawFlag = true
			v, ok := next()
			if !ok {
				return nil, false
			}
			keyPath = strings.TrimSpace(v)
		case strings.HasPrefix(arg, "-"):
			return nil, false
		default:
			if target != "" {
				return nil, false
			}
			target = arg
		}
	}

	if target == "" {
		return nil, false
	}
	if req, ok := parseDeepLinkOrBastionURL(target); ok {
		if user != "" && req.Username == "root" {
			req.Username = user
		}
		if portStr != "" {
			if p, err := parsePort(portStr); err == nil {
				req.Port = p
			}
		}
		if pass != "" && req.Password == "" {
			req.Password = pass
		}
		if keyPath != "" {
			req.PrivateKeyPath = keyPath
			req.AuthMethod = "key"
		}
		return req, true
	}
	// Bare argument without flags must explicitly carry user@host so plain directories/files/noise are never dialed.
	if !sawFlag && !strings.Contains(target, "@") {
		return nil, false
	}
	return buildSSHRequest(target, portStr, user, pass, keyPath)
}

func parseDeepLinkOrBastionURL(raw string) (*model.QuickConnectRequest, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, false
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "jms://") {
		return parseJMSDeepLink(trimmed)
	}

	normalized := trimmed
	if strings.HasPrefix(lower, "xshell://") || strings.HasPrefix(lower, "xftp://") {
		rest := trimmed[strings.Index(trimmed, "://")+3:]
		rest = strings.TrimLeft(rest, ":/")
		lowerRest := strings.ToLower(rest)
		switch {
		case strings.HasPrefix(lowerRest, "ssh"):
			inner := strings.TrimLeft(rest[3:], ":/")
			normalized = "ssh://" + inner
		case strings.HasPrefix(lowerRest, "sftp"):
			inner := strings.TrimLeft(rest[4:], ":/")
			normalized = "sftp://" + inner
		case strings.Contains(rest, "://"):
			return nil, false
		default:
			normalized = "ssh://" + rest
		}
	} else if strings.HasPrefix(lower, "sftp://") {
		normalized = "ssh://" + trimmed[len("sftp://"):]
	} else if !strings.HasPrefix(lower, "ssh://") {
		return nil, false
	}

	u, err := url.Parse(normalized)
	if err != nil {
		return nil, false
	}
	host := strings.TrimSpace(u.Hostname())
	if !isValidLaunchHost(host) {
		return nil, false
	}
	port := 22
	if rawPort := strings.TrimSpace(u.Port()); rawPort != "" {
		p, err := parsePort(rawPort)
		if err != nil {
			return nil, false
		}
		port = p
	}
	user := "root"
	pass := ""
	if u.User != nil {
		if name := strings.TrimSpace(u.User.Username()); name != "" {
			user = name
		}
		if p, ok := u.User.Password(); ok {
			pass = p
		}
	}
	return &model.QuickConnectRequest{
		Host:       host,
		Port:       port,
		Username:   user,
		AuthMethod: "password",
		Password:   pass,
		Name:       host,
	}, true
}

func parseJMSDeepLink(raw string) (*model.QuickConnectRequest, bool) {
	payload := strings.TrimSpace(raw[len("jms://"):])
	payload = strings.TrimRight(payload, "/")
	if payload == "" {
		return nil, false
	}
	var decoded []byte
	var err error
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		decoded, err = enc.DecodeString(payload)
		if err == nil {
			break
		}
	}
	if err != nil || len(decoded) == 0 {
		return nil, false
	}
	var obj struct {
		Protocol string `json:"protocol"`
		Host     string `json:"host"`
		IP       string `json:"ip"`
		Address  string `json:"address"`
		Port     any    `json:"port"`
		Username string `json:"username"`
		User     string `json:"user"`
		Password string `json:"password"`
		Token    string `json:"token"`
		Name     string `json:"name"`
		Asset    string `json:"asset"`
		Hostname string `json:"hostname"`
		Config   struct {
			Protocol string `json:"protocol"`
			Host     string `json:"host"`
			IP       string `json:"ip"`
			Port     any    `json:"port"`
			Username string `json:"username"`
			User     string `json:"user"`
			Password string `json:"password"`
			Token    string `json:"token"`
			Name     string `json:"name"`
		} `json:"config"`
	}
	if err := json.Unmarshal(decoded, &obj); err != nil {
		return nil, false
	}
	proto := firstNonEmpty(obj.Protocol, obj.Config.Protocol)
	if proto != "" && !strings.EqualFold(proto, "ssh") && !strings.EqualFold(proto, "sftp") {
		return nil, false
	}
	host := firstNonEmpty(obj.Host, obj.IP, obj.Address, obj.Config.Host, obj.Config.IP)
	host = strings.Trim(strings.TrimSpace(host), "[]")
	if !isValidLaunchHost(host) {
		return nil, false
	}
	port := 22
	for _, rawPort := range []any{obj.Port, obj.Config.Port} {
		if p, ok := parseAnyPort(rawPort); ok {
			port = p
			break
		}
	}
	user := firstNonEmpty(obj.Username, obj.User, obj.Config.Username, obj.Config.User)
	if user == "" {
		user = "root"
	}
	pass := firstNonEmpty(obj.Password, obj.Token, obj.Config.Password, obj.Config.Token)
	name := firstNonEmpty(obj.Name, obj.Asset, obj.Hostname, obj.Config.Name, host)
	return &model.QuickConnectRequest{
		Host:       host,
		Port:       port,
		Username:   user,
		AuthMethod: "password",
		Password:   pass,
		Name:       name,
	}, true
}

func buildSSHRequest(target, portStr, user, pass, keyPath string) (*model.QuickConnectRequest, bool) {
	target = strings.TrimSpace(target)
	if target == "" {
		return nil, false
	}
	targetUser := ""
	if at := strings.LastIndex(target, "@"); at >= 0 {
		targetUser = strings.TrimSpace(target[:at])
		target = strings.TrimSpace(target[at+1:])
		if targetUser == "" {
			return nil, false
		}
	}
	host, embeddedPort, err := splitLaunchHostPort(target)
	if err != nil || !isValidLaunchHost(host) {
		return nil, false
	}
	if targetUser != "" {
		user = targetUser
	}
	if user == "" {
		user = "root"
	}
	port := 22
	effectivePort := portStr
	if effectivePort == "" {
		effectivePort = embeddedPort
	}
	if effectivePort != "" {
		p, err := parsePort(effectivePort)
		if err != nil {
			return nil, false
		}
		port = p
	}
	authMethod := "password"
	if keyPath != "" {
		authMethod = "key"
	}
	return &model.QuickConnectRequest{
		Host:           host,
		Port:           port,
		Username:       user,
		AuthMethod:     authMethod,
		Password:       pass,
		PrivateKeyPath: keyPath,
		Name:           host,
	}, true
}

func splitLaunchHostPort(target string) (host, port string, err error) {
	if strings.HasPrefix(target, "[") {
		if !strings.Contains(target, "]:") {
			if !strings.HasSuffix(target, "]") {
				return "", "", errors.New("malformed bracketed IPv6 host")
			}
			return target[1 : len(target)-1], "", nil
		}
		return net.SplitHostPort(target)
	}
	switch strings.Count(target, ":") {
	case 0:
		return target, "", nil
	case 1:
		return net.SplitHostPort(target)
	default:
		return target, "", nil
	}
}

func isValidLaunchHost(host string) bool {
	if host == "" || len(host) > 253 || strings.HasPrefix(host, "-") || strings.ContainsAny(host, " \t\r\n\x00/\\@[]") {
		return false
	}
	if strings.Contains(host, ":") {
		addr, _, _ := strings.Cut(host, "%")
		return net.ParseIP(addr) != nil
	}
	return true
}

func parsePort(raw string) (int, error) {
	p, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || p < 1 || p > 65535 {
		return 0, fmt.Errorf("invalid port %q", raw)
	}
	return p, nil
}

func parseAnyPort(v any) (int, bool) {
	switch val := v.(type) {
	case float64:
		p := int(val)
		if p >= 1 && p <= 65535 {
			return p, true
		}
	case string:
		if p, err := parsePort(val); err == nil {
			return p, true
		}
	}
	return 0, false
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// redactLaunchArgsForLog masks sensitive credentials (-pw, /PASSWORD, user:pass@, jms://) before logging.
func redactLaunchArgsForLog(args []string) string {
	if len(args) == 0 {
		return ""
	}
	out := make([]string, len(args))
	copy(out, args)
	for i := 0; i < len(out); i++ {
		lower := strings.ToLower(strings.TrimSpace(out[i]))
		if strings.HasPrefix(lower, "jms://") {
			out[i] = "jms://***"
			continue
		}
		if (lower == "-pw" || lower == "/password" || lower == "/pw") && i+1 < len(out) {
			out[i+1] = "***"
			i++
			continue
		}
		if at := strings.LastIndex(out[i], "@"); at >= 0 {
			if auth := strings.Index(out[i][:at], "://"); auth >= 0 {
				userinfo := out[i][auth+3 : at]
				if colon := strings.IndexByte(userinfo, ':'); colon >= 0 {
					out[i] = out[i][:auth+3+colon+1] + "***" + out[i][at:]
				}
			}
		}
	}
	return strings.Join(out, " ")
}
