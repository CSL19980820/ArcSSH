package app

import (
	"arcssh/internal/model"
	"bytes"
	"crypto/des"
	"crypto/md5"
	"encoding/base64"
	"encoding/binary"
	"encoding/csv"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// ImportCandidateItem describes a single host parsed from a third-party export.
type ImportCandidateItem struct {
	Name          string   `json:"name"`
	Host          string   `json:"host"`
	Port          int      `json:"port"`
	Username      string   `json:"username"`
	AuthMethod    string   `json:"authMethod"`
	HasPassword   bool     `json:"hasPassword"`
	KeyPath       string   `json:"keyPath,omitempty"`
	GroupPath     string   `json:"groupPath,omitempty"`
	ProxyJump     string   `json:"proxyJump,omitempty"`
	Note          string   `json:"note,omitempty"`
	Tags          []string `json:"tags,omitempty"`
	AlreadyExists bool     `json:"alreadyExists"`
}

// ThirdPartyImportPreview summarizes parsed candidates and warnings before saving.
type ThirdPartyImportPreview struct {
	Format     string                `json:"format"`
	Items      []ImportCandidateItem `json:"items"`
	Groups     []string              `json:"groups"`
	Warnings   []string              `json:"warnings"`
	Parsed     int                   `json:"parsed"`
	Valid      int                   `json:"valid"`
	Skipped    int                   `json:"skipped"`
	Duplicates int                   `json:"duplicates"`
}

// ThirdPartyImportResult reports actual saved counts after committing an import.
type ThirdPartyImportResult struct {
	Format   string   `json:"format"`
	Imported int      `json:"imported"`
	Skipped  int      `json:"skipped"`
	Warnings []string `json:"warnings"`
}

type parsedThirdPartyHost struct {
	Name       string
	Host       string
	Port       int
	Username   string
	Password   string
	KeyPath    string
	Passphrase string
	GroupPath  string
	ProxyJump  string
	Note       string
	Tags       []string
}

type parsedThirdPartyBatch struct {
	Hosts    []parsedThirdPartyHost
	Warnings []string
	Parsed   int
	Skipped  int
}

// GetCSVImportTemplate returns a UTF-8 CSV template with standard headers and examples.
func (a *App) GetCSVImportTemplate() string {
	return strings.Join([]string{
		"name,host,port,username,password,keyPath,group,tags,proxyJump,note",
		"prod-web-01,10.0.1.10,22,ops,,~/.ssh/id_ed25519,Production/Web,web;nginx,bastion,Main web server",
		"bastion,203.0.113.5,2222,admin,,~/.ssh/bastion_key,Production,jump,,Jump host",
	}, "\n") + "\n"
}

// PreviewThirdPartyImport parses MobaXterm / FinalShell / PuTTY / SecureCRT / CSV / ssh_config
// without modifying the vault, flagging endpoints that already exist.
func (a *App) PreviewThirdPartyImport(format, content, fileName string) (ThirdPartyImportPreview, error) {
	if err := a.AppLockGuard(); err != nil {
		return ThirdPartyImportPreview{}, err
	}
	batch, normFmt, err := parseThirdPartyContent(format, content, fileName)
	if err != nil {
		return ThirdPartyImportPreview{}, err
	}
	existingSet := make(map[string]struct{})
	if a != nil && a.store != nil {
		for _, h := range a.store.ListHosts().Hosts {
			existingSet[endpointDedupeKey(h.Host, h.Port, h.Username)] = struct{}{}
		}
	}

	groupSet := make(map[string]struct{})
	seenBatch := make(map[string]struct{})
	items := make([]ImportCandidateItem, 0, len(batch.Hosts))
	dups := 0

	for _, h := range batch.Hosts {
		k := endpointDedupeKey(h.Host, h.Port, h.Username)
		if _, dup := seenBatch[k]; dup {
			dups++
			continue
		}
		seenBatch[k] = struct{}{}
		_, exists := existingSet[k]
		if h.GroupPath != "" {
			groupSet[h.GroupPath] = struct{}{}
		}
		method := "password"
		if h.KeyPath != "" {
			method = "key"
		}
		items = append(items, ImportCandidateItem{
			Name:          h.Name,
			Host:          h.Host,
			Port:          h.Port,
			Username:      h.Username,
			AuthMethod:    method,
			HasPassword:   h.Password != "",
			KeyPath:       h.KeyPath,
			GroupPath:     h.GroupPath,
			ProxyJump:     h.ProxyJump,
			Note:          h.Note,
			Tags:          h.Tags,
			AlreadyExists: exists,
		})
	}
	groups := make([]string, 0, len(groupSet))
	for g := range groupSet {
		groups = append(groups, g)
	}
	return ThirdPartyImportPreview{
		Format:     normFmt,
		Items:      items,
		Groups:     groups,
		Warnings:   batch.Warnings,
		Parsed:     batch.Parsed,
		Valid:      len(items),
		Skipped:    batch.Skipped,
		Duplicates: dups,
	}, nil
}

// ImportThirdPartyHosts parses a third-party export, creates nested groups if needed,
// links ProxyJump chains automatically, and encrypts/saves all hosts via Store.
func (a *App) ImportThirdPartyHosts(format, content, fileName, targetGroupId string) (ThirdPartyImportResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return ThirdPartyImportResult{}, err
	}
	batch, normFmt, err := parseThirdPartyContent(format, content, fileName)
	if err != nil {
		return ThirdPartyImportResult{}, err
	}
	if len(batch.Hosts) == 0 {
		return ThirdPartyImportResult{
			Format:   normFmt,
			Imported: 0,
			Skipped:  batch.Skipped,
			Warnings: batch.Warnings,
		}, nil
	}

	groupCache := make(map[string]string)
	if a.store != nil {
		// Pre-index existing groups by full path so we reuse them seamlessly.
		payload := a.store.ListHosts()
		byID := make(map[string]model.Group, len(payload.Groups))
		for _, g := range payload.Groups {
			byID[g.ID] = g
		}
		for _, g := range payload.Groups {
			var segs []string
			cur := g
			guard := 0
			for guard < 16 {
				segs = append([]string{cur.Name}, segs...)
				if cur.ParentID == "" {
					break
				}
				parent, ok := byID[cur.ParentID]
				if !ok {
					break
				}
				cur = parent
				guard++
			}
			groupCache[strings.Join(segs, "/")] = g.ID
		}
	}

	ensureGroupPath := func(rawPath string) string {
		clean := normalizeImportGroupPath(rawPath)
		if clean == "" {
			return targetGroupId
		}
		if id, ok := groupCache[clean]; ok {
			return id
		}
		parts := strings.Split(clean, "/")
		parentID := targetGroupId
		built := ""
		for _, part := range parts {
			if built == "" {
				built = part
			} else {
				built = built + "/" + part
			}
			if id, ok := groupCache[built]; ok {
				parentID = id
				continue
			}
			saved, saveErr := a.store.SaveGroup(model.Group{Name: part, ParentID: parentID})
			if saveErr != nil {
				return parentID
			}
			groupCache[built] = saved.ID
			parentID = saved.ID
		}
		return parentID
	}

	configs := make([]model.HostConfig, 0, len(batch.Hosts))
	jumpByIdx := make(map[int]string)
	for _, item := range batch.Hosts {
		gid := ensureGroupPath(item.GroupPath)
		method := "password"
		if item.KeyPath != "" {
			method = "key"
		}
		cfg := model.HostConfig{
			Name:    item.Name,
			GroupID: gid,
			Host:    item.Host,
			Port:    item.Port,
			Note:    item.Note,
			Tags:    item.Tags,
			Auth: model.AuthConfig{
				Method:         method,
				Username:       item.Username,
				Password:       item.Password,
				PrivateKeyPath: item.KeyPath,
				Passphrase:     item.Passphrase,
			},
			Proxy: model.ProxyConfig{Type: "none"},
			Prefs: a.defaultHostPrefs(),
		}
		if err := normalizeHost(&cfg, true); err != nil {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("跳过无效主机 %q: %v", item.Name, err))
			continue
		}
		if pj := strings.TrimSpace(item.ProxyJump); pj != "" && !strings.EqualFold(pj, "none") {
			jumpByIdx[len(configs)] = pj
		}
		configs = append(configs, cfg)
	}

	imported, linkWarnings, err := a.saveImportedHostsWithJumpLinks(configs, jumpByIdx, targetGroupId)
	if err != nil {
		return ThirdPartyImportResult{}, err
	}
	batch.Warnings = append(batch.Warnings, linkWarnings...)
	if imported > 0 {
		a.invalidateMcpApprovals("host_changed")
	}
	return ThirdPartyImportResult{
		Format:   normFmt,
		Imported: imported,
		Skipped:  batch.Skipped,
		Warnings: batch.Warnings,
	}, nil
}

// saveImportedHostsWithJumpLinks saves imported hosts, skips duplicates, and
// wires ProxyJump specs (alias, user@host:port, or comma-separated hop chains)
// into concrete HostConfig.Jump links instead of dumping them into Note text.
func (a *App) saveImportedHostsWithJumpLinks(configs []model.HostConfig, jumpByIdx map[int]string, defaultGroupId string) (int, []string, error) {
	if len(configs) == 0 {
		return 0, nil, nil
	}
	var warnings []string
	existingHosts := a.store.ListHosts().Hosts
	existingByEndpoint := make(map[string]string, len(existingHosts))
	aliasToID := make(map[string]string, len(existingHosts)+len(configs))
	hostToID := make(map[string]string, len(existingHosts)+len(configs))
	for _, h := range existingHosts {
		existingByEndpoint[endpointDedupeKey(h.Host, h.Port, h.Username)] = h.ID
		aliasToID[strings.ToLower(h.Name)] = h.ID
		hostToID[strings.ToLower(h.Host)] = h.ID
	}

	// First pass: save all non-duplicate hosts so their IDs exist for jump linking.
	toSave := make([]model.HostConfig, 0, len(configs))
	origIdxOfSaved := make([]int, 0, len(configs))
	for i, cfg := range configs {
		epKey := endpointDedupeKey(cfg.Host, cfg.Port, cfg.Auth.Username)
		if _, dup := existingByEndpoint[epKey]; dup {
			continue
		}
		existingByEndpoint[epKey] = "pending"
		toSave = append(toSave, cfg)
		origIdxOfSaved = append(origIdxOfSaved, i)
	}
	if len(toSave) == 0 {
		return 0, warnings, nil
	}

	savedList, err := a.store.SaveHostsBatch(toSave)
	if err != nil {
		return 0, nil, err
	}
	for _, s := range savedList {
		aliasToID[strings.ToLower(s.Name)] = s.ID
		hostToID[strings.ToLower(s.Host)] = s.ID
	}

	// Second pass: resolve ProxyJump chains (supports single hop and a,b multi-hop).
	resolveOrCreateHop := func(spec string) (string, error) {
		parsed := parseProxyJumpHopSpec(spec)
		if parsed.host == "" {
			return "", errors.New("empty jump target")
		}
		key := strings.ToLower(parsed.host)
		if id, ok := aliasToID[key]; ok {
			return id, nil
		}
		if id, ok := hostToID[key]; ok {
			return id, nil
		}
		// Auto-create inline jump host when not yet in vault.
		port := parsed.port
		if port == 0 {
			port = 22
		}
		user := parsed.user
		if user == "" {
			user = defaultLocalUsername()
		}
		inlineCfg := model.HostConfig{
			Name:    parsed.host,
			GroupID: defaultGroupId,
			Host:    parsed.host,
			Port:    port,
			Note:    "自动创建的 ProxyJump 跳板机",
			Auth: model.AuthConfig{
				Method:   "key",
				Username: user,
			},
			Proxy: model.ProxyConfig{Type: "none"},
			Prefs: a.defaultHostPrefs(),
		}
		if err := normalizeHost(&inlineCfg, true); err != nil {
			return "", err
		}
		created, saveErr := a.store.SaveHost(inlineCfg)
		if saveErr != nil {
			return "", saveErr
		}
		aliasToID[strings.ToLower(created.Name)] = created.ID
		hostToID[strings.ToLower(created.Host)] = created.ID
		warnings = append(warnings, fmt.Sprintf("已为 ProxyJump 自动创建跳板机「%s」", created.Name))
		return created.ID, nil
	}

	for pos, s := range savedList {
		origIdx := origIdxOfSaved[pos]
		pjRaw, hasPJ := jumpByIdx[origIdx]
		if !hasPJ || pjRaw == "" {
			continue
		}
		hops := splitProxyJumpSpecs(pjRaw)
		if len(hops) == 0 {
			continue
		}
		hopIDs := make([]string, 0, len(hops))
		for _, hopSpec := range hops {
			hopID, hErr := resolveOrCreateHop(hopSpec)
			if hErr != nil {
				warnings = append(warnings, fmt.Sprintf("主机「%s」解析跳板机 %q 失败: %v", s.Name, hopSpec, hErr))
				continue
			}
			if hopID == s.ID {
				warnings = append(warnings, fmt.Sprintf("主机「%s」跳板机存在自引用，已跳过", s.Name))
				continue
			}
			hopIDs = append(hopIDs, hopID)
		}
		if len(hopIDs) == 0 {
			continue
		}
		// For multi-hop (e.g. jump1,jump2), chain jump2 -> jump1, then target -> jump2.
		for i := 1; i < len(hopIDs); i++ {
			if hopCfg, getErr := a.store.GetHostForEdit(hopIDs[i]); getErr == nil && !hopCfg.Jump.Enabled && hopIDs[i-1] != hopCfg.ID {
				hopCfg.Jump = model.JumpConfig{Enabled: true, HostID: hopIDs[i-1]}
				_, _ = a.store.SaveHost(hopCfg)
			}
		}
		finalJumpID := hopIDs[len(hopIDs)-1]
		if targetCfg, getErr := a.store.GetHostForEdit(s.ID); getErr == nil {
			targetCfg.Jump = model.JumpConfig{Enabled: true, HostID: finalJumpID}
			if _, saveErr := a.store.SaveHost(targetCfg); saveErr != nil {
				warnings = append(warnings, fmt.Sprintf("主机「%s」绑定跳板机失败: %v", s.Name, saveErr))
			}
		}
	}

	return len(savedList), warnings, nil
}

type jumpHopSpec struct {
	user string
	host string
	port int
}

func splitProxyJumpSpecs(raw string) []string {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" && !strings.EqualFold(p, "none") {
			out = append(out, p)
		}
	}
	return out
}

func parseProxyJumpHopSpec(spec string) jumpHopSpec {
	s := strings.TrimSpace(spec)
	if strings.HasPrefix(strings.ToLower(s), "ssh://") {
		if u, err := url.Parse(s); err == nil {
			p, _ := strconv.Atoi(u.Port())
			return jumpHopSpec{user: u.User.Username(), host: u.Hostname(), port: p}
		}
	}
	var out jumpHopSpec
	if at := strings.LastIndexByte(s, '@'); at > 0 {
		out.user = strings.TrimSpace(s[:at])
		s = strings.TrimSpace(s[at+1:])
	}
	if strings.HasPrefix(s, "[") {
		if end := strings.IndexByte(s, ']'); end > 0 {
			out.host = s[1:end]
			rest := s[end+1:]
			if strings.HasPrefix(rest, ":") {
				if p, err := strconv.Atoi(rest[1:]); err == nil && p >= 1 && p <= 65535 {
					out.port = p
				}
			}
			return out
		}
	}
	if colon := strings.LastIndexByte(s, ':'); colon > 0 {
		if p, err := strconv.Atoi(s[colon+1:]); err == nil && p >= 1 && p <= 65535 {
			out.host = strings.TrimSpace(s[:colon])
			out.port = p
			return out
		}
	}
	out.host = s
	return out
}

func endpointDedupeKey(host string, port int, username string) string {
	if port == 0 {
		port = 22
	}
	return fmt.Sprintf("%s:%d:%s", strings.ToLower(strings.TrimSpace(host)), port, strings.TrimSpace(username))
}

func normalizeImportGroupPath(raw string) string {
	s := strings.ReplaceAll(strings.TrimSpace(raw), `\`, "/")
	parts := strings.Split(s, "/")
	cleaned := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			cleaned = append(cleaned, p)
		}
	}
	return strings.Join(cleaned, "/")
}

func parseThirdPartyContent(format, content, fileName string) (parsedThirdPartyBatch, string, error) {
	trimmed := strings.TrimSpace(strings.TrimPrefix(content, "\uFEFF"))
	if trimmed == "" {
		return parsedThirdPartyBatch{}, "", errors.New("导入内容为空")
	}
	f := strings.ToLower(strings.TrimSpace(format))
	if f == "" || f == "auto" {
		f = detectImportFormat(trimmed, fileName)
	}
	switch f {
	case "mobaxterm":
		return parseMobaXterm(trimmed), "mobaxterm", nil
	case "finalshell":
		b, err := parseFinalShell(trimmed)
		return b, "finalshell", err
	case "putty":
		return parsePuTTYReg(trimmed), "putty", nil
	case "securecrt":
		return parseSecureCRT(trimmed, fileName), "securecrt", nil
	case "csv":
		b, err := parseCSVImport(trimmed)
		return b, "csv", err
	default:
		return parsedThirdPartyBatch{}, f, fmt.Errorf("不支持的导入格式 %q", format)
	}
}

func detectImportFormat(content, fileName string) string {
	lowerName := strings.ToLower(fileName)
	switch {
	case strings.HasSuffix(lowerName, ".mxtsessions"):
		return "mobaxterm"
	case strings.HasSuffix(lowerName, ".reg"):
		return "putty"
	case strings.HasSuffix(lowerName, ".csv"):
		return "csv"
	case strings.HasSuffix(lowerName, ".xml"):
		return "securecrt"
	case strings.HasSuffix(lowerName, ".json"):
		return "finalshell"
	}
	if strings.Contains(content, `Software\SimonTatham\PuTTY\Sessions`) {
		return "putty"
	}
	if strings.Contains(content, "[Bookmarks") && strings.Contains(content, "#109#") {
		return "mobaxterm"
	}
	if strings.Contains(content, `S:"Hostname"=`) || strings.Contains(content, "<VanDyke") {
		return "securecrt"
	}
	if strings.HasPrefix(content, "{") || strings.HasPrefix(content, "[") {
		return "finalshell"
	}
	return "csv"
}

// ----------------------------------------------------------------------------
// 1. MobaXterm (.mxtsessions / .ini)
// ----------------------------------------------------------------------------

var mobaBookmarkSectionRe = regexp.MustCompile(`(?i)^bookmarks(?:_\d+)?$`)

func parseMobaXterm(text string) parsedThirdPartyBatch {
	var res parsedThirdPartyBatch
	section := ""
	sectionGroups := make(map[string]string)

	type rawEntry struct {
		section string
		key     string
		val     string
	}
	var entries []rawEntry

	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.TrimSpace(line[1 : len(line)-1])
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:eq])
		v := strings.TrimSpace(line[eq+1:])
		if mobaBookmarkSectionRe.MatchString(section) {
			if strings.EqualFold(k, "SubRep") {
				sectionGroups[section] = normalizeImportGroupPath(v)
				continue
			}
			if strings.EqualFold(k, "ImgNum") {
				continue
			}
			entries = append(entries, rawEntry{section: section, key: k, val: v})
		} else if strings.EqualFold(section, "Sessions") {
			entries = append(entries, rawEntry{section: section, key: k, val: v})
		}
	}

	for _, e := range entries {
		res.Parsed++
		outer := strings.Split(e.val, "#")
		if len(outer) < 3 {
			res.Skipped++
			continue
		}
		fields := strings.Split(outer[2], "%")
		if len(fields) < 2 {
			res.Skipped++
			continue
		}
		sessType := strings.TrimSpace(fields[0])
		// MobaXterm SSH session types are 0 (SSH) and 7 (SFTP/SSH)
		if sessType != "0" && sessType != "7" {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("MobaXterm 会话 %q 非 SSH 类型 (type=%s)，已跳过", e.key, sessType))
			continue
		}
		host := strings.TrimSpace(fields[1])
		if host == "" {
			res.Skipped++
			continue
		}
		port := 22
		if len(fields) >= 3 {
			if p, err := strconv.Atoi(strings.TrimSpace(fields[2])); err == nil && p >= 1 && p <= 65535 {
				port = p
			}
		}
		user := "root"
		if len(fields) >= 4 {
			u := strings.TrimSpace(fields[3])
			if u != "" && u != "<default>" {
				user = u
			}
		}
		keyPath := ""
		if len(fields) >= 15 {
			kp := strings.TrimSpace(fields[14])
			if kp != "" && kp != "0" && kp != "-1" {
				keyPath = kp
			}
		}
		grp := sectionGroups[e.section]
		name := e.key
		if grp == "" && strings.ContainsAny(e.key, `/\`) {
			parts := strings.Split(strings.ReplaceAll(e.key, `\`, "/"), "/")
			if len(parts) > 1 {
				name = parts[len(parts)-1]
				grp = normalizeImportGroupPath(strings.Join(parts[:len(parts)-1], "/"))
			}
		}
		res.Hosts = append(res.Hosts, parsedThirdPartyHost{
			Name:      name,
			Host:      host,
			Port:      port,
			Username:  user,
			KeyPath:   keyPath,
			GroupPath: grp,
		})
	}
	return res
}

// ----------------------------------------------------------------------------
// 2. FinalShell (conn/*.json + 原生 JavaRandom + MD5 + DES 密码解码)
// ----------------------------------------------------------------------------

type finalShellConn struct {
	Name        string `json:"name"`
	Host        string `json:"host"`
	Port        any    `json:"port"`
	UserName    string `json:"user_name"`
	Password    string `json:"password"`
	Description string `json:"description"`
	ConnType    int    `json:"conection_type"` // FinalShell's real typo field name
	Group       string `json:"group,omitempty"`
}

func parseFinalShell(text string) (parsedThirdPartyBatch, error) {
	var res parsedThirdPartyBatch
	var list []finalShellConn

	if strings.HasPrefix(text, "[") {
		if err := json.Unmarshal([]byte(text), &list); err != nil {
			return res, fmt.Errorf("解析 FinalShell JSON 数组失败: %w", err)
		}
	} else {
		var single finalShellConn
		if err := json.Unmarshal([]byte(text), &single); err != nil {
			return res, fmt.Errorf("解析 FinalShell JSON 失败: %w", err)
		}
		list = []finalShellConn{single}
	}

	for _, item := range list {
		res.Parsed++
		// ConnType 0 (omitted) or 100 means SSH in FinalShell
		if item.ConnType != 0 && item.ConnType != 100 {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("FinalShell 连接 %q 非 SSH 类型 (%d)，已跳过", item.Name, item.ConnType))
			continue
		}
		host := strings.TrimSpace(item.Host)
		if host == "" {
			res.Skipped++
			continue
		}
		port := parseAnyPort(item.Port, 22)
		user := strings.TrimSpace(item.UserName)
		if user == "" {
			user = "root"
		}
		name := strings.TrimSpace(item.Name)
		if name == "" {
			name = host
		}
		pw := ""
		if enc := strings.TrimSpace(item.Password); enc != "" {
			if decoded, ok := DecodeFinalShellPassword(enc); ok {
				pw = decoded
			} else {
				res.Warnings = append(res.Warnings, fmt.Sprintf("FinalShell 主机 %q 的加密密码无法解码，已留空", name))
			}
		}
		res.Hosts = append(res.Hosts, parsedThirdPartyHost{
			Name:      name,
			Host:      host,
			Port:      port,
			Username:  user,
			Password:  pw,
			GroupPath: normalizeImportGroupPath(item.Group),
			Note:      strings.TrimSpace(item.Description),
		})
	}
	return res, nil
}

func parseAnyPort(v any, fallback int) int {
	switch x := v.(type) {
	case float64:
		if int(x) >= 1 && int(x) <= 65535 {
			return int(x)
		}
	case string:
		if p, err := strconv.Atoi(strings.TrimSpace(x)); err == nil && p >= 1 && p <= 65535 {
			return p
		}
	}
	return fallback
}

// javaRandom mirrors java.util.Random (48-bit LCG) used by FinalShell password key derivation.
type javaRandom struct {
	seed uint64
}

const (
	javaRandMult = uint64(0x5DEECE66D)
	javaRandAdd  = uint64(0xB)
	javaRandMask = (uint64(1) << 48) - 1
)

func newJavaRandom(seed int64) *javaRandom {
	return &javaRandom{seed: (uint64(seed) ^ javaRandMult) & javaRandMask}
}

func (r *javaRandom) next(bits uint) int32 {
	r.seed = (r.seed*javaRandMult + javaRandAdd) & javaRandMask
	return int32(r.seed >> (48 - bits))
}

func (r *javaRandom) nextInt(bound int32) int32 {
	if (bound & -bound) == bound {
		return int32((int64(bound) * int64(r.next(31))) >> 31)
	}
	for {
		bits := r.next(31)
		val := bits % bound
		if bits-val+(bound-1) >= 0 {
			return val
		}
	}
}

func (r *javaRandom) nextLong() int64 {
	high := int64(r.next(32))
	low := int64(r.next(32))
	return (high << 32) + low
}

// DecodeFinalShellPassword decrypts FinalShell's Base64(8-byte header + DES-ECB/PKCS5 ciphertext).
func DecodeFinalShellPassword(encoded string) (string, bool) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil || len(raw) < 16 || (len(raw)-8)%8 != 0 {
		return "", false
	}
	head := raw[:8]
	divisor := newJavaRandom(int64(int8(head[5]))).nextInt(127)
	if divisor == 0 {
		return "", false
	}
	rng := newJavaRandom(3680984568597093857 / int64(divisor))
	iters := int(int8(head[0]))
	for i := 0; i < iters; i++ {
		rng.nextLong()
	}
	rng2 := newJavaRandom(rng.nextLong())
	longs := [8]int64{
		int64(int8(head[4])),
		rng2.nextLong(),
		int64(int8(head[7])),
		int64(int8(head[3])),
		rng2.nextLong(),
		int64(int8(head[1])),
		rng.nextLong(),
		int64(int8(head[2])),
	}
	buf := make([]byte, 64)
	for i, v := range longs {
		binary.BigEndian.PutUint64(buf[i*8:], uint64(v))
	}
	keyHash := md5.Sum(buf)
	block, err := des.NewCipher(keyHash[:8])
	if err != nil {
		return "", false
	}
	ct := raw[8:]
	pt := make([]byte, len(ct))
	for off := 0; off < len(ct); off += 8 {
		block.Decrypt(pt[off:off+8], ct[off:off+8])
	}
	pad := int(pt[len(pt)-1])
	if pad < 1 || pad > 8 || pad > len(pt) {
		return "", false
	}
	for i := len(pt) - pad; i < len(pt); i++ {
		if int(pt[i]) != pad {
			return "", false
		}
	}
	plain := pt[:len(pt)-pad]
	if len(plain) == 0 || !utf8.Valid(plain) {
		return "", false
	}
	s := string(plain)
	for _, r := range s {
		if r <= 0x1f || (r >= 0x7f && r <= 0x9f) {
			return "", false
		}
	}
	return s, true
}

// ----------------------------------------------------------------------------
// 3. PuTTY (.reg Windows Registry export)
// ----------------------------------------------------------------------------

var (
	puttySectionRe = regexp.MustCompile(`(?i)^\[HKEY_(?:CURRENT_USER|LOCAL_MACHINE)\\Software\\SimonTatham\\PuTTY\\Sessions\\(.+)\]$`)
	puttyKVRe      = regexp.MustCompile(`^"([^"]+)"=(.+)$`)
	puttyDwordRe   = regexp.MustCompile(`^dword:([0-9a-fA-F]{8})$`)
)

func parsePuTTYReg(text string) parsedThirdPartyBatch {
	var res parsedThirdPartyBatch
	type sess struct {
		name, host, user, proto, keyFile string
		port                             int
	}
	var sessions []sess
	var cur *sess

	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if line == "" {
			continue
		}
		if m := puttySectionRe.FindStringSubmatch(line); len(m) == 2 {
			if cur != nil {
				sessions = append(sessions, *cur)
			}
			decodedName, err := url.PathUnescape(m[1])
			if err != nil {
				decodedName = m[1]
			}
			cur = &sess{name: decodedName, port: 22, proto: "ssh"}
			continue
		}
		if cur == nil {
			continue
		}
		m := puttyKVRe.FindStringSubmatch(line)
		if len(m) != 3 {
			continue
		}
		k, rawV := m[1], strings.TrimSpace(m[2])
		switch k {
		case "HostName":
			cur.host = unescapeRegString(rawV)
		case "UserName":
			cur.user = unescapeRegString(rawV)
		case "Protocol":
			cur.proto = strings.ToLower(unescapeRegString(rawV))
		case "PublicKeyFile":
			cur.keyFile = unescapeRegString(rawV)
		case "PortNumber":
			if dm := puttyDwordRe.FindStringSubmatch(rawV); len(dm) == 2 {
				if p, err := strconv.ParseInt(dm[1], 16, 32); err == nil && p >= 1 && p <= 65535 {
					cur.port = int(p)
				}
			}
		}
	}
	if cur != nil {
		sessions = append(sessions, *cur)
	}

	for _, s := range sessions {
		if s.host == "" {
			continue
		}
		res.Parsed++
		if s.proto != "" && s.proto != "ssh" {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("PuTTY 会话 %q 为 %s 协议，已跳过", s.name, s.proto))
			continue
		}
		// PuTTY HostName can carry user@host
		host := s.host
		user := s.user
		if at := strings.LastIndexByte(host, '@'); at > 0 {
			if user == "" {
				user = host[:at]
			}
			host = host[at+1:]
		}
		if user == "" {
			user = "root"
		}
		res.Hosts = append(res.Hosts, parsedThirdPartyHost{
			Name:     s.name,
			Host:     host,
			Port:     s.port,
			Username: user,
			KeyPath:  s.keyFile,
		})
	}
	return res
}

func unescapeRegString(raw string) string {
	if len(raw) >= 2 && raw[0] == '"' && raw[len(raw)-1] == '"' {
		inner := raw[1 : len(raw)-1]
		return strings.NewReplacer(`\\`, `\`, `\"`, `"`).Replace(inner)
	}
	return raw
}

// ----------------------------------------------------------------------------
// 4. SecureCRT (.ini session file or exported .xml)
// ----------------------------------------------------------------------------

var (
	scrtKVRe   = regexp.MustCompile(`^[SDB]:"([^"]+)"=(.*)$`)
	hex8PortRe = regexp.MustCompile(`^[0-9a-fA-F]{8}$`)
)

func parseSecureCRT(text, fileName string) parsedThirdPartyBatch {
	if strings.HasPrefix(strings.TrimSpace(text), "<") {
		return parseSecureCRTXML(text)
	}
	var res parsedThirdPartyBatch
	type sess struct {
		label, host, user, proto string
		port, ssh2Port           int
	}
	var list []sess
	var cur sess
	flush := func() {
		if cur.host != "" {
			list = append(list, cur)
		}
		cur = sess{}
	}
	parsePortVal := func(v string) int {
		v = strings.Trim(strings.TrimSpace(v), `"`)
		if hex8PortRe.MatchString(v) {
			if n, err := strconv.ParseInt(v, 16, 32); err == nil && n >= 1 && n <= 65535 {
				return int(n)
			}
		}
		if n, err := strconv.Atoi(v); err == nil && n >= 1 && n <= 65535 {
			return n
		}
		return 0
	}

	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		m := scrtKVRe.FindStringSubmatch(line)
		if len(m) != 3 {
			continue
		}
		k := m[1]
		v := strings.Trim(strings.TrimSpace(m[2]), `"`)
		switch k {
		case "Hostname":
			if cur.host != "" {
				flush()
			}
			cur.host = v
		case "Username":
			cur.user = v
		case "Session Name":
			cur.label = v
		case "Protocol Name":
			cur.proto = strings.ToLower(v)
		case "Port":
			cur.port = parsePortVal(v)
		case "[SSH2] Port":
			cur.ssh2Port = parsePortVal(v)
		}
	}
	flush()

	fallbackName := strings.TrimSuffix(fileName, ".ini")
	if fallbackName == "" {
		fallbackName = "SecureCRT Session"
	}
	for i, s := range list {
		res.Parsed++
		if s.proto != "" && s.proto != "ssh2" && s.proto != "ssh1" && s.proto != "ssh" {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("SecureCRT 会话 %q 为 %s 协议，已跳过", s.label, s.proto))
			continue
		}
		port := s.ssh2Port
		if port == 0 {
			port = s.port
		}
		if port == 0 {
			port = 22
		}
		name := s.label
		if name == "" {
			if len(list) > 1 {
				name = fmt.Sprintf("%s %d", fallbackName, i+1)
			} else {
				name = fallbackName
			}
		}
		user := s.user
		if user == "" {
			user = "root"
		}
		res.Hosts = append(res.Hosts, parsedThirdPartyHost{
			Name:     name,
			Host:     s.host,
			Port:     port,
			Username: user,
		})
	}
	return res
}

type scrtXMLKey struct {
	Name    string          `xml:"name,attr"`
	Strings []scrtXMLString `xml:"string"`
	Dwords  []scrtXMLDword  `xml:"dword"`
	Keys    []scrtXMLKey    `xml:"key"`
}

type scrtXMLString struct {
	Name  string `xml:"name,attr"`
	Value string `xml:",chardata"`
}

type scrtXMLDword struct {
	Name  string `xml:"name,attr"`
	Value string `xml:",chardata"`
}

func parseSecureCRTXML(text string) parsedThirdPartyBatch {
	var res parsedThirdPartyBatch
	dec := xml.NewDecoder(bytes.NewBufferString(text))
	var root struct {
		Keys []scrtXMLKey `xml:"key"`
	}
	if err := dec.Decode(&root); err != nil {
		res.Warnings = append(res.Warnings, fmt.Sprintf("SecureCRT XML 解析失败: %v", err))
		return res
	}
	var walk func(k scrtXMLKey, prefix string)
	walk = func(k scrtXMLKey, prefix string) {
		var host, user, proto string
		var port, ssh2Port int
		for _, s := range k.Strings {
			switch s.Name {
			case "Hostname":
				host = strings.TrimSpace(s.Value)
			case "Username":
				user = strings.TrimSpace(s.Value)
			case "Protocol Name":
				proto = strings.ToLower(strings.TrimSpace(s.Value))
			}
		}
		for _, d := range k.Dwords {
			val := strings.TrimSpace(d.Value)
			n, err := strconv.Atoi(val)
			if err != nil {
				if h, err2 := strconv.ParseInt(val, 16, 32); err2 == nil {
					n = int(h)
				}
			}
			switch d.Name {
			case "Port":
				port = n
			case "[SSH2] Port":
				ssh2Port = n
			}
		}
		if host != "" {
			res.Parsed++
			if proto != "" && proto != "ssh2" && proto != "ssh1" && proto != "ssh" {
				res.Skipped++
			} else {
				p := ssh2Port
				if p == 0 {
					p = port
				}
				if p <= 0 || p > 65535 {
					p = 22
				}
				if user == "" {
					user = "root"
				}
				name := strings.TrimSpace(k.Name)
				if name == "" {
					name = host
				}
				res.Hosts = append(res.Hosts, parsedThirdPartyHost{
					Name:      name,
					Host:      host,
					Port:      p,
					Username:  user,
					GroupPath: normalizeImportGroupPath(prefix),
				})
			}
			return
		}
		nextPrefix := prefix
		if k.Name != "" && !strings.EqualFold(k.Name, "Sessions") {
			if nextPrefix == "" {
				nextPrefix = k.Name
			} else {
				nextPrefix += "/" + k.Name
			}
		}
		for _, child := range k.Keys {
			walk(child, nextPrefix)
		}
	}
	for _, k := range root.Keys {
		walk(k, "")
	}
	return res
}

// ----------------------------------------------------------------------------
// 5. Standard CSV
// ----------------------------------------------------------------------------

func parseCSVImport(text string) (parsedThirdPartyBatch, error) {
	var res parsedThirdPartyBatch
	r := csv.NewReader(strings.NewReader(text))
	r.FieldsPerRecord = -1
	r.TrimLeadingSpace = true

	header, err := r.Read()
	if err != nil {
		return res, fmt.Errorf("读取 CSV 表头失败: %w", err)
	}
	idxOf := func(aliases ...string) int {
		for i, col := range header {
			norm := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(col, "\uFEFF")))
			for _, a := range aliases {
				if norm == a {
					return i
				}
			}
		}
		return -1
	}
	colName := idxOf("name", "label", "alias", "名称", "主机名")
	colHost := idxOf("host", "hostname", "ip", "address", "地址", "主机地址")
	colPort := idxOf("port", "端口")
	colUser := idxOf("username", "user", "用户名")
	colPass := idxOf("password", "pass", "密码")
	colKey := idxOf("keypath", "key_path", "identityfile", "privatekeypath", "私钥路径")
	colPassphrase := idxOf("passphrase", "私钥口令")
	colGroup := idxOf("group", "folder", "分组")
	colTags := idxOf("tags", "标签")
	colJump := idxOf("proxyjump", "proxy_jump", "jump", "跳板机")
	colNote := idxOf("note", "notes", "description", "remark", "备注")

	if colHost < 0 {
		return res, errors.New("CSV 缺少必需的 host / hostname / ip 列")
	}

	cell := func(row []string, idx int) string {
		if idx < 0 || idx >= len(row) {
			return ""
		}
		return strings.TrimSpace(row[idx])
	}

	for rowNum := 2; ; rowNum++ {
		row, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("CSV 第 %d 行解析失败: %v", rowNum, err))
			continue
		}
		host := cell(row, colHost)
		if host == "" {
			continue
		}
		res.Parsed++
		port := 22
		if ps := cell(row, colPort); ps != "" {
			if p, pErr := strconv.Atoi(ps); pErr == nil && p >= 1 && p <= 65535 {
				port = p
			}
		}
		user := cell(row, colUser)
		if user == "" {
			user = "root"
		}
		name := cell(row, colName)
		if name == "" {
			name = host
		}
		var tags []string
		if ts := cell(row, colTags); ts != "" {
			for _, t := range strings.FieldsFunc(ts, func(r rune) bool { return r == ';' || r == '|' || r == ',' }) {
				if t = strings.TrimSpace(t); t != "" {
					tags = append(tags, t)
				}
			}
		}
		res.Hosts = append(res.Hosts, parsedThirdPartyHost{
			Name:       name,
			Host:       host,
			Port:       port,
			Username:   user,
			Password:   cell(row, colPass),
			KeyPath:    cell(row, colKey),
			Passphrase: cell(row, colPassphrase),
			GroupPath:  normalizeImportGroupPath(cell(row, colGroup)),
			ProxyJump:  cell(row, colJump),
			Note:       cell(row, colNote),
			Tags:       tags,
		})
	}
	return res, nil
}
