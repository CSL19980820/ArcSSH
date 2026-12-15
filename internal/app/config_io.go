package app

import (
	"arcssh/internal/model"
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type hostExportEnvelope struct {
	Version    int                `json:"version"`
	ExportedAt int64              `json:"exportedAt"`
	Groups     []model.Group      `json:"groups"`
	Hosts      []model.HostConfig `json:"hosts"`
}

func (a *App) UpdateHostBookmarks(hostId string, bookmarks []string) (model.HostSummary, error) {
	if strings.TrimSpace(hostId) == "" {
		return model.HostSummary{}, errors.New("host id is required")
	}
	for _, b := range bookmarks {
		if strings.ContainsRune(b, 0) {
			return model.HostSummary{}, errors.New("invalid bookmark path")
		}
	}
	return a.store.UpdateHostBookmarks(hostId, bookmarks)
}

func (a *App) ExportHostsJSON(includeSecrets bool) (string, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", err
	}
	groups, hosts, err := a.store.ExportVault(includeSecrets)
	if err != nil {
		return "", err
	}
	payload := hostExportEnvelope{
		Version:    2,
		ExportedAt: time.Now().UnixMilli(),
		Groups:     groups,
		Hosts:      hosts,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func (a *App) ImportHostsJSON(rawJSON string) (int, error) {
	if err := a.AppLockGuard(); err != nil {
		return 0, err
	}
	trimmed := strings.TrimSpace(rawJSON)
	if trimmed == "" {
		return 0, errors.New("import JSON is empty")
	}
	var (
		groups []model.Group
		hosts  []model.HostConfig
	)
	if strings.HasPrefix(trimmed, "[") {
		if err := json.Unmarshal([]byte(trimmed), &hosts); err != nil {
			return 0, fmt.Errorf("parse host array JSON: %w", err)
		}
	} else {
		var env hostExportEnvelope
		if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
			return 0, fmt.Errorf("parse host export JSON: %w", err)
		}
		groups = env.Groups
		hosts = env.Hosts
	}
	valid := make([]model.HostConfig, 0, len(hosts))
	for _, h := range hosts {
		if h.Name == "" && h.Host != "" {
			h.Name = h.Host
		}
		if h.Auth.Username == "" {
			h.Auth.Username = "root"
		}
		if err := normalizeHost(&h, true); err != nil {
			return 0, fmt.Errorf("invalid host %q: %w", h.Name, err)
		}
		valid = append(valid, h)
	}
	if len(valid) == 0 && len(groups) == 0 {
		return 0, nil
	}
	n, err := a.store.ImportVault(groups, valid)
	if err == nil && n > 0 {
		a.invalidateMcpApprovals("host_changed")
	}
	return n, err
}

// SshConfigCandidateFull extends model.SshConfigCandidate with advanced OpenSSH directives.
type SshConfigCandidateFull struct {
	model.SshConfigCandidate
	IdentityFiles       []string `json:"identityFiles,omitempty"`
	ProxyCommand        string   `json:"proxyCommand,omitempty"`
	IdentitiesOnly      bool     `json:"identitiesOnly,omitempty"`
	CertificateFile     string   `json:"certificateFile,omitempty"`
	ForwardAgent        bool     `json:"forwardAgent,omitempty"`
	ServerAliveInterval int      `json:"serverAliveInterval,omitempty"`
	ServerAliveCountMax int      `json:"serverAliveCountMax,omitempty"`
}

func (a *App) ParseOpenSSHConfig() ([]model.SshConfigCandidate, error) {
	full, err := a.ParseOpenSSHConfigDetailed()
	if err != nil {
		return nil, err
	}
	out := make([]model.SshConfigCandidate, len(full))
	for i := range full {
		out[i] = full[i].SshConfigCandidate
	}
	return out, nil
}

// ParseOpenSSHConfigDetailed parses ~/.ssh/config including ProxyCommand, IdentitiesOnly,
// multiple IdentityFile entries, CertificateFile, ForwardAgent, ServerAliveInterval/CountMax,
// and ProxyJump chains.
func (a *App) ParseOpenSSHConfigDetailed() ([]SshConfigCandidateFull, error) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return []SshConfigCandidateFull{}, nil
	}
	configPath := filepath.Join(home, ".ssh", "config")
	candidates, err := parseOpenSSHConfigRich(configPath, home, defaultLocalUsername(), 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []SshConfigCandidateFull{}, nil
		}
		return nil, err
	}
	existing := a.store.ListHosts().Hosts
	existingSet := make(map[string]struct{}, len(existing))
	for _, h := range existing {
		existingSet[fmt.Sprintf("%s:%d:%s", strings.ToLower(h.Host), h.Port, h.Username)] = struct{}{}
	}
	for i := range candidates {
		key := fmt.Sprintf("%s:%d:%s", strings.ToLower(candidates[i].Host), candidates[i].Port, candidates[i].Username)
		_, candidates[i].AlreadyExists = existingSet[key]
	}
	return candidates, nil
}

func (a *App) ImportOpenSSHConfigs(items []model.SshConfigCandidate, groupId string) ([]model.HostSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	if len(items) == 0 {
		return []model.HostSummary{}, nil
	}
	richByAlias := make(map[string]SshConfigCandidateFull)
	if parsed, err := a.ParseOpenSSHConfigDetailed(); err == nil {
		for _, c := range parsed {
			richByAlias[strings.ToLower(c.Alias)] = c
		}
	}
	fullItems := make([]SshConfigCandidateFull, len(items))
	for i, item := range items {
		full := SshConfigCandidateFull{SshConfigCandidate: item}
		if matched, ok := richByAlias[strings.ToLower(strings.TrimSpace(item.Alias))]; ok &&
			strings.EqualFold(matched.Host, strings.TrimSpace(item.Host)) {
			full.IdentityFiles = matched.IdentityFiles
			full.ProxyCommand = matched.ProxyCommand
			full.IdentitiesOnly = matched.IdentitiesOnly
			full.CertificateFile = matched.CertificateFile
			full.ForwardAgent = matched.ForwardAgent
			full.ServerAliveInterval = matched.ServerAliveInterval
			full.ServerAliveCountMax = matched.ServerAliveCountMax
			if full.IdentityFile == "" {
				full.IdentityFile = matched.IdentityFile
			}
		}
		fullItems[i] = full
	}
	return a.ImportOpenSSHConfigsDetailed(fullItems, groupId)
}

// ImportOpenSSHConfigsDetailed imports parsed OpenSSH candidates including advanced directives.
func (a *App) ImportOpenSSHConfigsDetailed(items []SshConfigCandidateFull, groupId string) ([]model.HostSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	if len(items) == 0 {
		return []model.HostSummary{}, nil
	}
	configs := make([]model.HostConfig, 0, len(items))
	jumpByIdx := make(map[int]string)
	for _, item := range items {
		host := strings.TrimSpace(item.Host)
		if host == "" {
			host = strings.TrimSpace(item.Alias)
		}
		name := strings.TrimSpace(item.Alias)
		if name == "" {
			name = host
		}
		port := item.Port
		if port == 0 {
			port = 22
		}
		username := strings.TrimSpace(item.Username)
		if username == "" {
			username = "root"
		}
		keyPath := pickPrimaryIdentityFile(item.IdentityFile, item.IdentityFiles)
		method := "password"
		if keyPath != "" {
			method = "key"
		} else if item.ForwardAgent {
			method = "agent"
		}
		prefs := a.defaultHostPrefs()
		if item.ServerAliveInterval > 0 {
			prefs.KeepaliveMs = item.ServerAliveInterval * 1000
		}
		if item.ServerAliveCountMax > 0 {
			prefs.KeepaliveMaxCount = item.ServerAliveCountMax
		}
		var noteExtras []string
		for _, extraKey := range item.IdentityFiles {
			if extraKey != "" && extraKey != keyPath {
				noteExtras = append(noteExtras, extraKey)
			}
		}
		note := ""
		if len(noteExtras) > 0 {
			note = "Additional IdentityFile: " + strings.Join(noteExtras, ", ")
		}
		cfg := model.HostConfig{
			Name:            name,
			GroupID:         groupId,
			Host:            host,
			Port:            port,
			Note:            note,
			ProxyCommand:    strings.TrimSpace(item.ProxyCommand),
			IdentitiesOnly:  item.IdentitiesOnly,
			CertificatePath: strings.TrimSpace(item.CertificateFile),
			ForwardAgent:    item.ForwardAgent,
			UseSSHAgent:     item.ForwardAgent,
			Auth: model.AuthConfig{
				Method:         method,
				Username:       username,
				PrivateKeyPath: keyPath,
			},
			Proxy: model.ProxyConfig{Type: "none"},
			Prefs: prefs,
		}
		if err := normalizeHost(&cfg, true); err != nil {
			return nil, fmt.Errorf("invalid SSH config host %q: %w", name, err)
		}
		if pj := strings.TrimSpace(item.ProxyJump); pj != "" && !strings.EqualFold(pj, "none") {
			jumpByIdx[len(configs)] = pj
		}
		configs = append(configs, cfg)
	}
	imported, _, err := a.saveImportedHostsWithJumpLinks(configs, jumpByIdx, groupId)
	if err != nil {
		return nil, err
	}
	if imported > 0 {
		a.invalidateMcpApprovals("host_changed")
	}
	all := a.store.ListHosts().Hosts
	if imported > len(all) {
		return all, nil
	}
	return all[len(all)-imported:], nil
}

func pickPrimaryIdentityFile(primary string, all []string) string {
	candidates := make([]string, 0, len(all)+1)
	if p := strings.TrimSpace(primary); p != "" {
		candidates = append(candidates, p)
	}
	for _, item := range all {
		if p := strings.TrimSpace(item); p != "" {
			candidates = append(candidates, p)
		}
	}
	for _, p := range candidates {
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	if len(candidates) > 0 {
		return candidates[0]
	}
	return ""
}

func (a *App) defaultHostPrefs() model.HostPrefs {
	base := defaultNewHostPrefs()
	if a == nil || a.store == nil {
		return base
	}
	ap := a.store.AppPrefs()
	if ap.DefaultHostTimeoutMs > 0 {
		base.TimeoutMs = ap.DefaultHostTimeoutMs
	}
	if ap.DefaultHostKeepaliveMs >= 0 {
		base.KeepaliveMs = ap.DefaultHostKeepaliveMs
	}
	if ap.DefaultHostKeepaliveMaxCount > 0 {
		base.KeepaliveMaxCount = ap.DefaultHostKeepaliveMaxCount
	}
	if ap.DefaultHostTermType != "" {
		base.TermType = ap.DefaultHostTermType
	}
	if ap.DefaultHostEncoding != "" {
		base.Encoding = ap.DefaultHostEncoding
	}
	base.Compression = ap.DefaultHostCompression
	base.FollowCwd = ap.DefaultHostFollowCwd
	base.OpenFilesByDefault = ap.DefaultHostOpenFiles
	base.OpenMonitorByDefault = ap.DefaultHostOpenMonitor
	return base
}

func defaultNewHostPrefs() model.HostPrefs {
	return model.HostPrefs{
		TimeoutMs:            10000,
		KeepaliveMs:          10000,
		KeepaliveMaxCount:    5,
		TermType:             "xterm-256color",
		Encoding:             "utf-8",
		FollowCwd:            true,
		MonitorIntervalMs:    2000,
		OpenFilesByDefault:   true,
		OpenMonitorByDefault: false,
	}
}

func defaultLocalUsername() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		name := u.Username
		if idx := strings.LastIndexAny(name, `\/`); idx >= 0 {
			name = name[idx+1:]
		}
		if name != "" {
			return name
		}
	}
	return "root"
}

type sshBlock struct {
	aliases             []string
	wildcard            bool
	hostName            string
	port                int
	user                string
	identityFiles       []string
	proxyJump           string
	proxyCommand        string
	identitiesOnly      *bool
	certificateFile     string
	forwardAgent        *bool
	serverAliveInterval *int
	serverAliveCountMax int
}

func appendUniquePath(list []string, p string) []string {
	if p == "" {
		return list
	}
	for _, existing := range list {
		if existing == p {
			return list
		}
	}
	return append(list, p)
}

func parseSSHBool(val string) (bool, bool) {
	switch strings.ToLower(strings.TrimSpace(trimSSHQuotes(val))) {
	case "yes", "true", "on", "1":
		return true, true
	case "no", "false", "off", "0":
		return false, true
	default:
		return false, false
	}
}

func stripSSHComment(line string) string {
	var inSingle, inDouble bool
	for i := 0; i < len(line); i++ {
		switch line[i] {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '#':
			if !inSingle && !inDouble {
				return strings.TrimSpace(line[:i])
			}
		}
	}
	return strings.TrimSpace(line)
}

func parseOpenSSHConfigFile(path, home, fallbackUser string, depth int) ([]model.SshConfigCandidate, error) {
	rich, err := parseOpenSSHConfigRich(path, home, fallbackUser, depth)
	if err != nil {
		return nil, err
	}
	out := make([]model.SshConfigCandidate, len(rich))
	for i := range rich {
		out[i] = rich[i].SshConfigCandidate
	}
	return out, nil
}

func parseOpenSSHConfigRich(path, home, fallbackUser string, depth int) ([]SshConfigCandidateFull, error) {
	if depth > 4 {
		return nil, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var (
		blocks  []*sshBlock
		current *sshBlock
		global  sshBlock
	)
	var included []SshConfigCandidateFull

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = stripSSHComment(line)
		if line == "" {
			continue
		}
		key, val := splitSSHConfigDirective(line)
		if key == "" || val == "" {
			continue
		}
		switch strings.ToLower(key) {
		case "include":
			for _, pattern := range strings.Fields(val) {
				expanded := expandSSHPath(trimSSHQuotes(pattern), home)
				if !filepath.IsAbs(expanded) {
					expanded = filepath.Join(filepath.Dir(path), expanded)
				}
				matches, _ := filepath.Glob(expanded)
				for _, match := range matches {
					sub, subErr := parseOpenSSHConfigRich(match, home, fallbackUser, depth+1)
					if subErr == nil {
						included = append(included, sub...)
					}
				}
			}
		case "host":
			patterns := strings.Fields(val)
			blk := &sshBlock{}
			for _, p := range patterns {
				if p == "*" {
					blk.wildcard = true
					continue
				}
				if strings.ContainsAny(p, "*?!") {
					continue
				}
				blk.aliases = append(blk.aliases, p)
			}
			current = blk
			blocks = append(blocks, blk)
		case "match":
			// Stop applying directives to the previous Host block.
			current = nil
		case "hostname":
			if current != nil && current.hostName == "" {
				current.hostName = trimSSHQuotes(val)
			}
		case "port":
			if p, err := strconv.Atoi(trimSSHQuotes(val)); err == nil && p >= 1 && p <= 65535 {
				if current == nil {
					if global.port == 0 {
						global.port = p
					}
				} else if current.port == 0 {
					current.port = p
				}
			}
		case "user":
			u := trimSSHQuotes(val)
			if current == nil {
				if global.user == "" {
					global.user = u
				}
			} else if current.user == "" {
				current.user = u
			}
		case "identityfile":
			idFile := expandSSHPath(trimSSHQuotes(val), home)
			if current == nil {
				global.identityFiles = appendUniquePath(global.identityFiles, idFile)
			} else {
				current.identityFiles = appendUniquePath(current.identityFiles, idFile)
			}
		case "certificatefile":
			certFile := expandSSHPath(trimSSHQuotes(val), home)
			if current == nil {
				if global.certificateFile == "" {
					global.certificateFile = certFile
				}
			} else if current.certificateFile == "" {
				current.certificateFile = certFile
			}
		case "proxyjump":
			pj := trimSSHQuotes(val)
			if current == nil {
				if global.proxyJump == "" {
					global.proxyJump = pj
				}
			} else if current.proxyJump == "" {
				current.proxyJump = pj
			}
		case "proxycommand":
			pc := trimSSHQuotes(val)
			if strings.EqualFold(pc, "none") {
				pc = ""
			}
			if current == nil {
				if global.proxyCommand == "" {
					global.proxyCommand = pc
				}
			} else if current.proxyCommand == "" {
				current.proxyCommand = pc
			}
		case "identitiesonly":
			if b, ok := parseSSHBool(val); ok {
				if current == nil {
					if global.identitiesOnly == nil {
						global.identitiesOnly = &b
					}
				} else if current.identitiesOnly == nil {
					current.identitiesOnly = &b
				}
			}
		case "forwardagent":
			if b, ok := parseSSHBool(val); ok {
				if current == nil {
					if global.forwardAgent == nil {
						global.forwardAgent = &b
					}
				} else if current.forwardAgent == nil {
					current.forwardAgent = &b
				}
			}
		case "serveraliveinterval":
			if sec, err := strconv.Atoi(trimSSHQuotes(val)); err == nil && sec >= 0 {
				if current == nil {
					if global.serverAliveInterval == nil {
						global.serverAliveInterval = &sec
					}
				} else if current.serverAliveInterval == nil {
					current.serverAliveInterval = &sec
				}
			}
		case "serveralivecountmax":
			if cnt, err := strconv.Atoi(trimSSHQuotes(val)); err == nil && cnt >= 1 {
				if current == nil {
					if global.serverAliveCountMax == 0 {
						global.serverAliveCountMax = cnt
					}
				} else if current.serverAliveCountMax == 0 {
					current.serverAliveCountMax = cnt
				}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}

	// Merge Host * defaults as fallback values.
	for _, blk := range blocks {
		if !blk.wildcard {
			continue
		}
		if global.port == 0 && blk.port != 0 {
			global.port = blk.port
		}
		if global.user == "" && blk.user != "" {
			global.user = blk.user
		}
		for _, idFile := range blk.identityFiles {
			global.identityFiles = appendUniquePath(global.identityFiles, idFile)
		}
		if global.certificateFile == "" && blk.certificateFile != "" {
			global.certificateFile = blk.certificateFile
		}
		if global.proxyJump == "" && blk.proxyJump != "" {
			global.proxyJump = blk.proxyJump
		}
		if global.proxyCommand == "" && blk.proxyCommand != "" {
			global.proxyCommand = blk.proxyCommand
		}
		if global.identitiesOnly == nil && blk.identitiesOnly != nil {
			v := *blk.identitiesOnly
			global.identitiesOnly = &v
		}
		if global.forwardAgent == nil && blk.forwardAgent != nil {
			v := *blk.forwardAgent
			global.forwardAgent = &v
		}
		if global.serverAliveInterval == nil && blk.serverAliveInterval != nil {
			v := *blk.serverAliveInterval
			global.serverAliveInterval = &v
		}
		if global.serverAliveCountMax == 0 && blk.serverAliveCountMax != 0 {
			global.serverAliveCountMax = blk.serverAliveCountMax
		}
	}

	out := make([]SshConfigCandidateFull, 0, len(included)+len(blocks))
	out = append(out, included...)
	seenAlias := make(map[string]struct{}, len(out))
	for _, c := range out {
		seenAlias[c.Alias] = struct{}{}
	}
	for _, blk := range blocks {
		for _, alias := range blk.aliases {
			if _, dup := seenAlias[alias]; dup {
				continue
			}
			seenAlias[alias] = struct{}{}
			host := blk.hostName
			if host == "" {
				host = alias
			}
			port := blk.port
			if port == 0 {
				port = global.port
			}
			if port == 0 {
				port = 22
			}
			username := blk.user
			if username == "" {
				username = global.user
			}
			if username == "" {
				username = fallbackUser
			}

			var mergedIDs []string
			for _, idFile := range blk.identityFiles {
				mergedIDs = appendUniquePath(mergedIDs, idFile)
			}
			for _, idFile := range global.identityFiles {
				mergedIDs = appendUniquePath(mergedIDs, idFile)
			}
			primaryID := ""
			if len(mergedIDs) > 0 {
				primaryID = mergedIDs[0]
			}

			pj := blk.proxyJump
			if pj == "" {
				pj = global.proxyJump
			}
			pc := blk.proxyCommand
			if pc == "" {
				pc = global.proxyCommand
			}
			cert := blk.certificateFile
			if cert == "" {
				cert = global.certificateFile
			}
			identOnly := false
			if blk.identitiesOnly != nil {
				identOnly = *blk.identitiesOnly
			} else if global.identitiesOnly != nil {
				identOnly = *global.identitiesOnly
			}
			fwdAgent := false
			if blk.forwardAgent != nil {
				fwdAgent = *blk.forwardAgent
			} else if global.forwardAgent != nil {
				fwdAgent = *global.forwardAgent
			}
			aliveInterval := 0
			if blk.serverAliveInterval != nil {
				aliveInterval = *blk.serverAliveInterval
			} else if global.serverAliveInterval != nil {
				aliveInterval = *global.serverAliveInterval
			}
			aliveCount := blk.serverAliveCountMax
			if aliveCount == 0 {
				aliveCount = global.serverAliveCountMax
			}

			out = append(out, SshConfigCandidateFull{
				SshConfigCandidate: model.SshConfigCandidate{
					Alias:        alias,
					Host:         host,
					Port:         port,
					Username:     username,
					IdentityFile: primaryID,
					ProxyJump:    pj,
				},
				IdentityFiles:       mergedIDs,
				ProxyCommand:        pc,
				IdentitiesOnly:      identOnly,
				CertificateFile:     cert,
				ForwardAgent:        fwdAgent,
				ServerAliveInterval: aliveInterval,
				ServerAliveCountMax: aliveCount,
			})
		}
	}
	return out, nil
}

func splitSSHConfigDirective(line string) (string, string) {
	if eq := strings.IndexByte(line, '='); eq > 0 {
		sp := strings.IndexAny(line, " \t")
		if sp < 0 || eq < sp {
			return strings.TrimSpace(line[:eq]), strings.TrimSpace(line[eq+1:])
		}
	}
	i := strings.IndexAny(line, " \t")
	if i < 0 {
		return line, ""
	}
	return strings.TrimSpace(line[:i]), strings.TrimSpace(line[i+1:])
}

func trimSSHQuotes(v string) string {
	if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
		return v[1 : len(v)-1]
	}
	return v
}

func expandSSHPath(p, home string) string {
	if p == "~" {
		return home
	}
	if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		return filepath.Join(home, p[2:])
	}
	return p
}
