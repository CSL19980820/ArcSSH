package app

import (
	"archive/zip"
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
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
)

const (
	importMaxFileSize    = 16 << 20
	importMaxArchiveSize = 64 << 20
	importMaxEntries     = 5000
	importMaxGroupDepth  = 32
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
	Name         string
	Host         string
	Port         int
	Username     string
	Password     string
	KeyPath      string
	Passphrase   string
	GroupPath    string
	ProxyJump    string
	ProxyCommand string
	Proxy        *model.ProxyConfig
	InitCommands []string
	Note         string
	Tags         []string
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

// PreviewThirdPartyImport parses MobaXterm / FinalShell / PuTTY / SecureCRT / CSV / Xshell / Tabby / WindTerm / WinSCP
// without modifying the vault, flagging endpoints that already exist.
func (a *App) PreviewThirdPartyImport(format, content, fileName string) (ThirdPartyImportPreview, error) {
	if err := a.AppLockGuard(); err != nil {
		return ThirdPartyImportPreview{}, err
	}
	batch, normFmt, err := parseThirdPartyContent(format, content, fileName)
	if err != nil {
		return ThirdPartyImportPreview{}, err
	}
	return a.buildImportPreview(batch, normFmt), nil
}

// PreviewThirdPartyImportFile reads a third-party session file, .xts archive, or directory
// directly from disk (supporting UTF-16, GB18030, and 16 MiB / 5000 entries / 32 depth limits).
func (a *App) PreviewThirdPartyImportFile(format, filePath string) (ThirdPartyImportPreview, error) {
	if err := a.AppLockGuard(); err != nil {
		return ThirdPartyImportPreview{}, err
	}
	batch, normFmt, err := parseThirdPartyPath(format, filePath)
	if err != nil {
		return ThirdPartyImportPreview{}, err
	}
	return a.buildImportPreview(batch, normFmt), nil
}

func (a *App) buildImportPreview(batch parsedThirdPartyBatch, normFmt string) ThirdPartyImportPreview {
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
	}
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
	return a.commitThirdPartyBatch(batch, normFmt, targetGroupId)
}

// ImportThirdPartyHostsFromFile imports hosts directly from a file, .xts archive, or Xshell directory.
func (a *App) ImportThirdPartyHostsFromFile(format, filePath, targetGroupId string) (ThirdPartyImportResult, error) {
	if err := a.AppLockGuard(); err != nil {
		return ThirdPartyImportResult{}, err
	}
	batch, normFmt, err := parseThirdPartyPath(format, filePath)
	if err != nil {
		return ThirdPartyImportResult{}, err
	}
	return a.commitThirdPartyBatch(batch, normFmt, targetGroupId)
}

func (a *App) commitThirdPartyBatch(batch parsedThirdPartyBatch, normFmt, targetGroupId string) (ThirdPartyImportResult, error) {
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
			for guard < importMaxGroupDepth {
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
		prefs := a.defaultHostPrefs()
		if len(item.InitCommands) > 0 {
			prefs.InitCommands = append([]string(nil), item.InitCommands...)
		}
		proxyCfg := model.ProxyConfig{Type: "none"}
		if item.Proxy != nil && item.Proxy.Type != "" {
			proxyCfg = *item.Proxy
		}
		cfg := model.HostConfig{
			Name:         item.Name,
			GroupID:      gid,
			Host:         item.Host,
			Port:         item.Port,
			Note:         item.Note,
			Tags:         item.Tags,
			ProxyCommand: item.ProxyCommand,
			Auth: model.AuthConfig{
				Method:         method,
				Username:       item.Username,
				Password:       item.Password,
				PrivateKeyPath: item.KeyPath,
				Passphrase:     item.Passphrase,
			},
			Proxy: proxyCfg,
			Prefs: prefs,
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

func normalizeImportGroupPathCapped(raw string) (string, bool) {
	s := strings.ReplaceAll(strings.TrimSpace(raw), `\`, "/")
	parts := strings.Split(s, "/")
	cleaned := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			cleaned = append(cleaned, p)
		}
	}
	cut := len(cleaned) > importMaxGroupDepth
	if cut {
		cleaned = cleaned[len(cleaned)-importMaxGroupDepth:]
	}
	return strings.Join(cleaned, "/"), cut
}

func parseThirdPartyContent(format, content, fileName string) (parsedThirdPartyBatch, string, error) {
	if len(content) > importMaxFileSize {
		return parsedThirdPartyBatch{}, "", fmt.Errorf("导入内容超过 %d MiB 单文件上限", importMaxFileSize>>20)
	}
	decoded := decodeImportBytes([]byte(content))
	trimmed := strings.TrimSpace(strings.TrimPrefix(decoded, "\uFEFF"))
	if trimmed == "" {
		return parsedThirdPartyBatch{}, "", errors.New("导入内容为空")
	}
	f := strings.ToLower(strings.TrimSpace(format))
	if f == "" || f == "auto" {
		f = detectImportFormat(trimmed, fileName)
	}
	var batch parsedThirdPartyBatch
	var err error
	switch f {
	case "mobaxterm":
		batch = parseMobaXterm(trimmed)
	case "finalshell":
		batch, err = parseFinalShell(trimmed)
	case "putty":
		batch = parsePuTTYReg(trimmed)
	case "securecrt":
		batch = parseSecureCRT(trimmed, fileName)
	case "xshell":
		batch, err = parseXshellContent(trimmed, fileName)
	case "tabby":
		batch, err = parseTabbyContent(trimmed, fileName)
	case "windterm":
		batch, err = parseWindTermContent(trimmed, fileName)
	case "winscp":
		batch, err = parseWinSCPContent(trimmed, fileName)
	case "csv":
		batch, err = parseCSVImport(trimmed)
	default:
		return parsedThirdPartyBatch{}, f, fmt.Errorf("不支持的导入格式 %q", format)
	}
	if err != nil {
		return parsedThirdPartyBatch{}, f, err
	}
	finalizeImportBatch(&batch, fileName)
	return batch, f, nil
}

func detectImportFormat(content, fileName string) string {
	lowerName := strings.ToLower(strings.TrimSpace(fileName))
	switch {
	case strings.HasSuffix(lowerName, ".mxtsessions"):
		return "mobaxterm"
	case strings.HasSuffix(lowerName, ".xsh"), strings.HasSuffix(lowerName, ".xts"):
		return "xshell"
	case strings.HasSuffix(lowerName, ".yaml"), strings.HasSuffix(lowerName, ".yml"):
		return "tabby"
	case strings.HasSuffix(lowerName, ".sessions"), strings.EqualFold(filepath.Base(lowerName), "user.sessions"):
		return "windterm"
	case strings.HasSuffix(lowerName, ".reg"):
		return "putty"
	case strings.HasSuffix(lowerName, ".csv"):
		return "csv"
	case strings.HasSuffix(lowerName, ".xml"):
		return "securecrt"
	case strings.HasSuffix(lowerName, ".ini") && (strings.Contains(content, `[Sessions\`) || strings.Contains(content, "HostName=")):
		return "winscp"
	case strings.HasSuffix(lowerName, ".json"):
		if strings.Contains(content, `"session.target"`) || strings.Contains(content, `"session.label"`) {
			return "windterm"
		}
		return "finalshell"
	}
	if strings.Contains(content, `Software\SimonTatham\PuTTY\Sessions`) {
		return "putty"
	}
	if strings.Contains(content, "[Bookmarks") && strings.Contains(content, "#109#") {
		return "mobaxterm"
	}
	if strings.Contains(content, "[CONNECTION]") && (strings.Contains(content, "[SessionInfo]") || strings.Contains(content, "[CONNECTION:AUTHENTICATION]") || strings.Contains(content, "Protocol=")) {
		return "xshell"
	}
	if strings.Contains(content, `[Sessions\`) && strings.Contains(content, "HostName=") {
		return "winscp"
	}
	if strings.Contains(content, `S:"Hostname"=`) || strings.Contains(content, "<VanDyke") {
		return "securecrt"
	}
	if strings.Contains(content, `"session.target"`) || strings.Contains(content, `"session.label"`) {
		return "windterm"
	}
	if strings.Contains(content, "profiles:") && (strings.Contains(content, "type: ssh") || strings.Contains(content, "profileDefaults:") || strings.Contains(content, "version:")) {
		return "tabby"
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

// ----------------------------------------------------------------------------
// 文件读取、硬上限保护、UTF-16/GB18030 解码与 Xshell / Tabby / WindTerm / WinSCP
// ----------------------------------------------------------------------------

func decodeImportBytes(data []byte) string {
	switch {
	case bytes.HasPrefix(data, []byte{0xff, 0xfe}):
		return decodeImportUTF16(data[2:], false)
	case bytes.HasPrefix(data, []byte{0xfe, 0xff}):
		return decodeImportUTF16(data[2:], true)
	case bytes.HasPrefix(data, []byte{0xef, 0xbb, 0xbf}):
		data = data[3:]
	}
	if utf8.Valid(data) {
		return string(data)
	}
	if decoded, ok := decodeGB18030Verified(data); ok {
		return decoded
	}
	return strings.ToValidUTF8(string(data), "")
}

func decodeImportUTF16(data []byte, bigEndian bool) string {
	units := make([]uint16, 0, len(data)/2)
	for i := 0; i+1 < len(data); i += 2 {
		if bigEndian {
			units = append(units, uint16(data[i])<<8|uint16(data[i+1]))
		} else {
			units = append(units, uint16(data[i+1])<<8|uint16(data[i]))
		}
	}
	return string(utf16.Decode(units))
}

func decodeGB18030Verified(data []byte) (string, bool) {
	decoded, err := simplifiedchinese.GB18030.NewDecoder().Bytes(data)
	if err != nil {
		return "", false
	}
	encoded, err := simplifiedchinese.GB18030.NewEncoder().Bytes(decoded)
	if err == nil && bytes.Equal(data, encoded) {
		return string(decoded), true
	}
	return "", false
}

func readLimitedImportFile(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s 不是常规文件", filepath.Base(path))
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, importMaxFileSize+1))
	if err != nil {
		return nil, err
	}
	if len(data) > importMaxFileSize {
		return nil, fmt.Errorf("%s 超过 %d MiB 单文件上限", filepath.Base(path), importMaxFileSize>>20)
	}
	return data, nil
}

func finalizeImportBatch(batch *parsedThirdPartyBatch, source string) {
	if batch == nil {
		return
	}
	src := filepath.Base(strings.TrimSpace(source))
	if src == "" {
		src = "import"
	}
	if len(batch.Hosts) > importMaxEntries {
		batch.Hosts = batch.Hosts[:importMaxEntries]
		batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 条目超过 %d 条上限，已截断剩余条目", src, importMaxEntries))
	}
	shortened := false
	for i := range batch.Hosts {
		gp, cut := normalizeImportGroupPathCapped(batch.Hosts[i].GroupPath)
		batch.Hosts[i].GroupPath = gp
		if cut {
			shortened = true
		}
	}
	if shortened {
		batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 分组目录嵌套超过 %d 层，已保留最内层目录", src, importMaxGroupDepth))
	}
}

func parseThirdPartyPath(format, filePath string) (parsedThirdPartyBatch, string, error) {
	cleanPath := filepath.Clean(strings.TrimSpace(filePath))
	if cleanPath == "" || cleanPath == "." {
		return parsedThirdPartyBatch{}, "", errors.New("导入路径为空")
	}
	info, err := os.Stat(cleanPath)
	if err != nil {
		return parsedThirdPartyBatch{}, "", err
	}
	f := strings.ToLower(strings.TrimSpace(format))
	if info.IsDir() {
		if f != "" && f != "auto" && f != "xshell" {
			return parsedThirdPartyBatch{}, f, fmt.Errorf("格式 %q 不支持目录导入", format)
		}
		batch, err := parseXshellFolder(cleanPath)
		if err != nil {
			return parsedThirdPartyBatch{}, "xshell", err
		}
		finalizeImportBatch(&batch, filepath.Base(cleanPath))
		return batch, "xshell", nil
	}
	if strings.EqualFold(filepath.Ext(cleanPath), ".xts") && (f == "" || f == "auto" || f == "xshell") {
		batch, err := parseXshellArchive(cleanPath)
		if err != nil {
			return parsedThirdPartyBatch{}, "xshell", err
		}
		finalizeImportBatch(&batch, filepath.Base(cleanPath))
		return batch, "xshell", nil
	}
	raw, err := readLimitedImportFile(cleanPath)
	if err != nil {
		return parsedThirdPartyBatch{}, f, err
	}
	text := decodeImportBytes(raw)
	return parseThirdPartyContent(format, text, filepath.Base(cleanPath))
}

func isPlaceholderImportKey(name string) bool {
	name = strings.TrimSpace(name)
	if name == "" {
		return true
	}
	lower := strings.ToLower(name)
	return lower == "fake_rsa" || strings.HasPrefix(lower, "fake_")
}

// ----------------------------------------------------------------------------
// 6. Xshell (.xsh / .xts / Sessions 目录)
// ----------------------------------------------------------------------------

func parseXshellContent(text, fileName string) (parsedThirdPartyBatch, error) {
	var batch parsedThirdPartyBatch
	name := strings.TrimSuffix(filepath.Base(strings.TrimSpace(fileName)), filepath.Ext(strings.TrimSpace(fileName)))
	if name == "" {
		name = "xshell-session"
	}
	if err := parseXshellSession(&batch, text, name, "", filepath.Base(fileName)); err != nil {
		return parsedThirdPartyBatch{}, err
	}
	return batch, nil
}

func parseXshellSession(batch *parsedThirdPartyBatch, text, name, group, source string) error {
	sections := parseSimpleINI(text)
	conn, ok := sections["connection"]
	if !ok || (strings.TrimSpace(conn["host"]) == "" && strings.TrimSpace(conn["protocol"]) == "") {
		return errors.New("不是有效的 Xshell 会话：缺少 [CONNECTION] 段")
	}
	batch.Parsed++
	proto := strings.ToUpper(strings.TrimSpace(conn["protocol"]))
	switch proto {
	case "", "SSH", "SSH2":
	default:
		batch.Skipped++
		batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 跳过非 SSH 协议 %q", source, conn["protocol"]))
		return nil
	}
	host := strings.TrimSpace(conn["host"])
	if host == "" {
		batch.Skipped++
		return nil
	}
	port := 22
	if p, err := strconv.Atoi(strings.TrimSpace(conn["port"])); err == nil && p >= 1 && p <= 65535 {
		port = p
	}
	user := "root"
	var keyPath, note string
	if auth, ok := sections["connection:authentication"]; ok {
		if u := strings.TrimSpace(auth["username"]); u != "" {
			user = u
		}
		if uk := strings.TrimSpace(auth["userkey"]); uk != "" && !isPlaceholderImportKey(uk) {
			if filepath.IsAbs(uk) {
				keyPath = uk
			} else {
				note = fmt.Sprintf("Xshell 引用私钥名称: %s（请在主机设置中绑定私钥文件）", uk)
				batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 引用了 Xshell 命名私钥 %q", source, uk))
			}
		}
		if strings.TrimSpace(auth["password"]) != "" {
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: Xshell 加密密码未自动解密导入，请在连接后保存", source))
		}
	}
	if strings.TrimSpace(name) == "" {
		name = host
	}
	groupPath := normalizeImportGroupPath(group)
	batch.Hosts = append(batch.Hosts, parsedThirdPartyHost{
		Name:      name,
		Host:      host,
		Port:      port,
		Username:  user,
		KeyPath:   keyPath,
		GroupPath: groupPath,
		Note:      note,
		Tags:      []string{"xshell"},
	})
	return nil
}

func parseXshellArchive(path string) (parsedThirdPartyBatch, error) {
	var batch parsedThirdPartyBatch
	zr, err := zip.OpenReader(path)
	if err != nil {
		return batch, fmt.Errorf("无法打开 Xshell .xts 压缩包: %w", err)
	}
	defer zr.Close()
	baseArchive := filepath.Base(path)
	var totalBytes uint64
	var xshCount int
	for _, member := range zr.File {
		if member.FileInfo().IsDir() || !strings.EqualFold(filepath.Ext(member.Name), ".xsh") {
			continue
		}
		if len(batch.Hosts) >= importMaxEntries {
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 条目超过 %d 条上限，已截断", baseArchive, importMaxEntries))
			break
		}
		memberName := member.Name
		if !utf8.ValidString(memberName) {
			decoded, ok := decodeGB18030Verified([]byte(memberName))
			if !ok {
				batch.Skipped++
				batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 压缩包成员文件名编码不受支持", baseArchive))
				continue
			}
			memberName = decoded
		}
		totalBytes += member.UncompressedSize64
		if member.UncompressedSize64 > importMaxFileSize || totalBytes > importMaxArchiveSize {
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 归档体积超过限制，剩余文件未读取", baseArchive))
			break
		}
		rc, err := member.Open()
		if err != nil {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: %v", memberName, err))
			continue
		}
		data, readErr := io.ReadAll(io.LimitReader(rc, importMaxFileSize+1))
		rc.Close()
		if readErr != nil || len(data) > importMaxFileSize {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 读取失败或超过单文件大小上限", memberName))
			continue
		}
		xshCount++
		slashed := strings.Trim(strings.ReplaceAll(memberName, `\`, "/"), "/")
		group, base := "", slashed
		if idx := strings.LastIndexByte(slashed, '/'); idx >= 0 {
			group, base = slashed[:idx], slashed[idx+1:]
		}
		sessName := strings.TrimSuffix(base, filepath.Ext(base))
		if err := parseXshellSession(&batch, decodeImportBytes(data), sessName, group, memberName); err != nil {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: %v", memberName, err))
		}
	}
	if xshCount == 0 && len(batch.Warnings) == 0 {
		return batch, errors.New("Xshell 导出包中未找到 .xsh 会话文件")
	}
	return batch, nil
}

func parseXshellFolder(root string) (parsedThirdPartyBatch, error) {
	var batch parsedThirdPartyBatch
	var totalBytes uint64
	var files int
	walkErr := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if p == root {
				return err
			}
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: %v", filepath.Base(p), err))
			return nil
		}
		if d.IsDir() || d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		if !strings.EqualFold(filepath.Ext(d.Name()), ".xsh") {
			return nil
		}
		if len(batch.Hosts) >= importMaxEntries {
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 条目超过 %d 条上限，已截断", filepath.Base(root), importMaxEntries))
			return filepath.SkipAll
		}
		if info, iErr := d.Info(); iErr == nil {
			if info.Size() > importMaxFileSize {
				batch.Skipped++
				batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 超过 16 MiB 单文件上限，已跳过", d.Name()))
				return nil
			}
			totalBytes += uint64(info.Size())
			if totalBytes > importMaxArchiveSize {
				batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 目录总体积超过限制，剩余文件未读取", filepath.Base(root)))
				return filepath.SkipAll
			}
		}
		rel, relErr := filepath.Rel(root, p)
		if relErr != nil {
			rel = d.Name()
		}
		rel = filepath.ToSlash(rel)
		raw, rErr := readLimitedImportFile(p)
		if rErr != nil {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: %v", rel, rErr))
			return nil
		}
		files++
		groupDir := filepath.ToSlash(filepath.Dir(rel))
		if groupDir == "." {
			groupDir = ""
		}
		sessName := strings.TrimSuffix(d.Name(), filepath.Ext(d.Name()))
		if pErr := parseXshellSession(&batch, decodeImportBytes(raw), sessName, groupDir, rel); pErr != nil {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: %v", rel, pErr))
		}
		return nil
	})
	if walkErr != nil {
		return batch, walkErr
	}
	if files == 0 {
		return batch, errors.New("Xshell 目录中未找到任何 .xsh 会话文件")
	}
	return batch, nil
}

func parseSimpleINI(text string) map[string]map[string]string {
	out := make(map[string]map[string]string)
	curSection := ""
	normalized := strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	for _, rawLine := range strings.Split(normalized, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			curSection = strings.ToLower(strings.TrimSpace(line[1 : len(line)-1]))
			if out[curSection] == nil {
				out[curSection] = make(map[string]string)
			}
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || curSection == "" {
			continue
		}
		out[curSection][strings.ToLower(strings.TrimSpace(k))] = strings.TrimSpace(v)
	}
	return out
}

// ----------------------------------------------------------------------------
// 7. Tabby (config.yaml)
// ----------------------------------------------------------------------------

type tabbyGroupMeta struct {
	ID       string
	Name     string
	ParentID string
	Options  map[string]*tabbyYAMLNode
}

func parseTabbyContent(text, fileName string) (parsedThirdPartyBatch, error) {
	root, err := parseTabbyYAML(text)
	if err != nil {
		return parsedThirdPartyBatch{}, err
	}
	source := filepath.Base(strings.TrimSpace(fileName))
	if source == "" {
		source = "config.yaml"
	}
	if encNode := root.get("encrypted"); encNode != nil && encNode.asBool() {
		return parsedThirdPartyBatch{}, errors.New("Tabby 配置处于加密状态，请先关闭加密或提供未加密的 config.yaml")
	}
	profilesNode := root.get("profiles")
	if profilesNode == nil || profilesNode.Kind != tabbyYAMLSeq {
		return parsedThirdPartyBatch{}, errors.New("不是有效的 Tabby 配置文件：缺少 profiles 列表")
	}

	var batch parsedThirdPartyBatch
	if vaultNode := root.get("vault"); vaultNode != nil && !vaultNode.IsNull && vaultNode.Kind != tabbyYAMLNull {
		batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 检测到 Tabby Vault 加密区，其中保存的凭据未自动解密", source))
	}

	globalOpts := extractTabbySSHOptions(root.get("profileDefaults"))
	groups := make(map[string]tabbyGroupMeta)
	if groupsNode := root.get("groups"); groupsNode != nil && groupsNode.Kind == tabbyYAMLSeq {
		for _, gn := range groupsNode.Seq {
			id, _ := gn.get("id").asString()
			if id == "" {
				continue
			}
			name, _ := gn.get("name").asString()
			parent, _ := gn.get("parentGroupId").asString()
			groups[id] = tabbyGroupMeta{
				ID:       id,
				Name:     name,
				ParentID: parent,
				Options:  extractTabbySSHOptions(gn.get("defaults")),
			}
		}
	}

	for idx, pn := range profilesNode.Seq {
		if len(batch.Hosts) >= importMaxEntries {
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 条目超过 %d 条上限，已截断", source, importMaxEntries))
			break
		}
		if pn == nil || pn.Kind != tabbyYAMLMap {
			batch.Skipped++
			continue
		}
		ptype, _ := pn.get("type").asString()
		if !strings.EqualFold(strings.TrimSpace(ptype), "ssh") {
			batch.Skipped++
			continue
		}
		batch.Parsed++
		name, _ := pn.get("name").asString()
		groupID, _ := pn.get("group").asString()
		var groupOpts map[string]*tabbyYAMLNode
		if gm, ok := groups[groupID]; ok {
			groupOpts = gm.Options
		}
		var profileOpts map[string]*tabbyYAMLNode
		if optNode := pn.get("options"); optNode != nil && optNode.Kind == tabbyYAMLMap {
			profileOpts = optNode.Map
		}
		merged := mergeTabbyOptionLayers(globalOpts, groupOpts, profileOpts)

		host, _ := merged["host"].asString()
		host = strings.TrimSpace(host)
		port := 22
		if pNode := merged["port"]; pNode != nil {
			if p, ok := pNode.asInt(); ok {
				port = p
			}
		}
		user := "root"
		if uNode, hasUser := merged["user"]; hasUser {
			if uNode == nil || uNode.IsNull || uNode.Kind == tabbyYAMLNull {
				user = ""
			} else if u, ok := uNode.asString(); ok {
				user = strings.TrimSpace(u)
			}
		}
		if port < 1 || port > 65535 || host == "" || !isSafeImportHost(host) || user == "" || !isSafeImportUser(user) {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 第 %d 个 Tabby SSH 配置地址、端口或用户名无效，已跳过", source, idx+1))
			continue
		}

		authMode, _ := merged["auth"].asString()
		var password string
		if pwNode := merged["password"]; pwNode != nil && pwNode.isStringScalar() {
			if pw, ok := pwNode.asString(); ok && pw != "" {
				switch authMode {
				case "", "password", "keyboardInteractive":
					password = pw
				}
			}
		}

		var keyPath string
		var extraKeys []string
		if pkNode := merged["privatekeys"]; pkNode != nil && pkNode.Kind == tabbyYAMLSeq {
			for _, kn := range pkNode.Seq {
				rawKey, ok := kn.asString()
				if !ok {
					continue
				}
				cleaned, valid := normalizeTabbyKeyPath(rawKey)
				if !valid {
					batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 第 %d 个配置中的私钥路径 %q 无效或为远程引用，已忽略", source, idx+1, rawKey))
					continue
				}
				if keyPath == "" {
					keyPath = cleaned
				} else if !slices.Contains(extraKeys, cleaned) && cleaned != keyPath {
					extraKeys = append(extraKeys, cleaned)
				}
			}
		}

		jumpHost, _ := merged["jumphost"].asString()
		proxyCmd, _ := merged["proxycommand"].asString()
		socksHost, _ := merged["socksproxyhost"].asString()
		httpHost, _ := merged["httpproxyhost"].asString()

		var proxyCfg *model.ProxyConfig
		if p := parseTabbyProxy(socksHost, httpHost); p != nil {
			proxyCfg = p
		}

		groupPath, cut := resolveTabbyGroupPath(groups, groupID)
		if cut {
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: Tabby 分组嵌套超过 %d 层，已截断", source, importMaxGroupDepth))
		}
		if strings.TrimSpace(name) == "" {
			name = host
		}
		var noteParts []string
		if len(extraKeys) > 0 {
			noteParts = append(noteParts, "额外私钥: "+strings.Join(extraKeys, ", "))
		}
		batch.Hosts = append(batch.Hosts, parsedThirdPartyHost{
			Name:         name,
			Host:         host,
			Port:         port,
			Username:     user,
			Password:     password,
			KeyPath:      keyPath,
			GroupPath:    groupPath,
			ProxyJump:    strings.TrimSpace(jumpHost),
			ProxyCommand: strings.TrimSpace(proxyCmd),
			Proxy:        proxyCfg,
			Note:         strings.Join(noteParts, "; "),
			Tags:         []string{"tabby"},
		})
	}
	return batch, nil
}

func extractTabbySSHOptions(defaultsNode *tabbyYAMLNode) map[string]*tabbyYAMLNode {
	if defaultsNode == nil {
		return nil
	}
	sshNode := defaultsNode.get("ssh")
	if sshNode == nil {
		return nil
	}
	optNode := sshNode.get("options")
	if optNode == nil || optNode.Kind != tabbyYAMLMap {
		return nil
	}
	return optNode.Map
}

func mergeTabbyOptionLayers(layers ...map[string]*tabbyYAMLNode) map[string]*tabbyYAMLNode {
	merged := make(map[string]*tabbyYAMLNode)
	for _, layer := range layers {
		for k, v := range layer {
			merged[strings.ToLower(k)] = v
		}
	}
	return merged
}

func resolveTabbyGroupPath(groups map[string]tabbyGroupMeta, id string) (string, bool) {
	if id == "" {
		return "", false
	}
	var names []string
	visited := make(map[string]bool)
	cut := false
	for id != "" && !visited[id] {
		if len(visited) >= importMaxGroupDepth {
			cut = true
			break
		}
		visited[id] = true
		g, ok := groups[id]
		if !ok {
			names = append(names, id)
			break
		}
		if strings.TrimSpace(g.Name) != "" {
			names = append(names, strings.TrimSpace(g.Name))
		}
		id = g.ParentID
	}
	slices.Reverse(names)
	return strings.Join(names, "/"), cut
}

func normalizeTabbyKeyPath(raw string) (string, bool) {
	p := strings.TrimSpace(raw)
	p = strings.TrimPrefix(p, "file://")
	if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil {
			p = filepath.Join(home, p[2:])
		}
	}
	if p == "" || !filepath.IsAbs(p) || strings.ContainsAny(p, "\x00\r\n") ||
		strings.HasPrefix(p, "//") || strings.HasPrefix(p, `\\`) {
		return "", false
	}
	return filepath.Clean(p), true
}

func parseTabbyProxy(socksRaw, httpRaw string) *model.ProxyConfig {
	parseHostPort := func(raw string, defPort int) (string, int) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return "", 0
		}
		if h, pStr, err := net.SplitHostPort(raw); err == nil {
			if p, err := strconv.Atoi(pStr); err == nil && p >= 1 && p <= 65535 {
				return h, p
			}
		}
		return strings.Trim(raw, "[]"), defPort
	}
	if h, p := parseHostPort(socksRaw, 1080); h != "" {
		return &model.ProxyConfig{Type: "socks5", Host: h, Port: p}
	}
	if h, p := parseHostPort(httpRaw, 8080); h != "" {
		return &model.ProxyConfig{Type: "http", Host: h, Port: p}
	}
	return nil
}

func isSafeImportHost(host string) bool {
	if host == "" || len(host) > 255 || strings.ContainsAny(host, " \t/\\\r\n\x00") {
		return false
	}
	return !strings.ContainsFunc(host, unicode.IsControl)
}

func isSafeImportUser(user string) bool {
	if user == "" || len(user) > 128 || strings.HasPrefix(user, "$") || strings.ContainsAny(user, "\r\n\x00") {
		return false
	}
	return !strings.ContainsFunc(user, unicode.IsControl)
}

// ----------------------------------------------------------------------------
// 8. WindTerm (user.sessions JSON)
// ----------------------------------------------------------------------------

type windTermSessionEntry struct {
	Label         string `json:"session.label"`
	Group         string `json:"session.group"`
	Target        string `json:"session.target"`
	Port          int    `json:"session.port"`
	Protocol      string `json:"session.protocol"`
	User          string `json:"session.user"`
	Identity      string `json:"session.identityFile"`
	AutoExecution string `json:"session.autoExecution"`
}

func parseWindTermContent(text, fileName string) (parsedThirdPartyBatch, error) {
	var sessions []windTermSessionEntry
	if err := json.Unmarshal([]byte(text), &sessions); err != nil {
		return parsedThirdPartyBatch{}, errors.New("不是有效的 WindTerm 会话文件：需要 JSON 会话数组")
	}
	source := filepath.Base(strings.TrimSpace(fileName))
	if source == "" {
		source = "user.sessions"
	}
	var batch parsedThirdPartyBatch
	shortened := false
	for _, s := range sessions {
		if len(batch.Hosts) >= importMaxEntries {
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 条目超过 %d 条上限，已截断", source, importMaxEntries))
			break
		}
		if strings.TrimSpace(s.Target) == "" && strings.TrimSpace(s.Protocol) == "" && strings.TrimSpace(s.Label) == "" {
			continue
		}
		batch.Parsed++
		switch strings.ToUpper(strings.TrimSpace(s.Protocol)) {
		case "", "SSH", "SSH2":
		default:
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 跳过非 SSH 协议 %q", source, s.Protocol))
			continue
		}
		host := strings.TrimSpace(s.Target)
		user := strings.TrimSpace(s.User)
		if at := strings.LastIndexByte(host, '@'); at >= 0 {
			if user == "" {
				user = strings.TrimSpace(host[:at])
			}
			host = strings.TrimSpace(host[at+1:])
		}
		if user == "" {
			user = "root"
		}
		if host == "" {
			batch.Skipped++
			continue
		}
		port := s.Port
		if port < 1 || port > 65535 {
			port = 22
		}
		name := strings.TrimSpace(s.Label)
		if name == "" {
			name = host
		}
		groupRaw := strings.ReplaceAll(s.Group, ">", "/")
		gp := normalizeImportGroupPath(groupRaw)
		var initCmds []string
		if cmd := strings.TrimSpace(s.AutoExecution); cmd != "" {
			initCmds = []string{cmd}
		}
		batch.Hosts = append(batch.Hosts, parsedThirdPartyHost{
			Name:         name,
			Host:         host,
			Port:         port,
			Username:     user,
			KeyPath:      strings.TrimSpace(s.Identity),
			GroupPath:    gp,
			InitCommands: initCmds,
			Tags:         []string{"windterm"},
		})
	}
	_ = shortened
	return batch, nil
}

// ----------------------------------------------------------------------------
// 9. WinSCP (WinSCP.ini)
// ----------------------------------------------------------------------------

func parseWinSCPContent(text, fileName string) (parsedThirdPartyBatch, error) {
	source := filepath.Base(strings.TrimSpace(fileName))
	if source == "" {
		source = "WinSCP.ini"
	}
	lines := strings.Split(strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n"), "\n")
	type winSCPRawSection struct {
		name string
		safe bool
		kv   map[string]string
		dup  bool
	}
	const prefix = `sessions\`
	var sections []winSCPRawSection
	var cur *winSCPRawSection
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		if len(line) >= 2 && line[0] == '[' && line[len(line)-1] == ']' {
			title := line[1 : len(line)-1]
			if len(title) >= len(prefix) && strings.EqualFold(title[:len(prefix)], prefix) {
				rawName := title[len(prefix):]
				decodedName, ok := decodeWinSCPField(rawName)
				sec := winSCPRawSection{
					name: decodedName,
					safe: ok && validWinSCPText(decodedName) && !strings.Contains(rawName, `\`),
					kv:   make(map[string]string),
				}
				sections = append(sections, sec)
				cur = &sections[len(sections)-1]
			} else {
				cur = nil
			}
			continue
		}
		if cur == nil {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(k))
		if _, exists := cur.kv[key]; exists {
			cur.dup = true
			continue
		}
		cur.kv[key] = strings.TrimSpace(v)
	}

	nameCount := make(map[string]int, len(sections))
	for _, sec := range sections {
		nameCount[strings.ToLower(sec.name)]++
	}

	var batch parsedThirdPartyBatch
	for _, sec := range sections {
		if len(batch.Hosts) >= importMaxEntries {
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 条目超过 %d 条上限，已截断", source, importMaxEntries))
			break
		}
		if strings.EqualFold(sec.name, "Default Settings") {
			continue
		}
		batch.Parsed++
		if !sec.safe || sec.dup || nameCount[strings.ToLower(sec.name)] != 1 {
			batch.Skipped++
			continue
		}
		if ws := strings.TrimSpace(sec.kv["isworkspace"]); ws != "" && ws != "0" && !strings.EqualFold(ws, "false") {
			batch.Skipped++
			continue
		}
		if protoRaw := strings.TrimSpace(sec.kv["fsprotocol"]); protoRaw != "" {
			proto, err := strconv.Atoi(protoRaw)
			if err != nil || proto < 0 || proto > 2 {
				batch.Skipped++
				continue
			}
		}

		host, okH := decodeWinSCPField(sec.kv["hostname"])
		user, okU := decodeWinSCPField(sec.kv["username"])
		keyPath, okK := decodeWinSCPField(sec.kv["publickeyfile"])
		if !okH || !okU || !okK || !validWinSCPText(host) || !validWinSCPText(user) || !validWinSCPText(keyPath) {
			batch.Skipped++
			continue
		}
		if at := strings.LastIndexByte(host, '@'); at >= 0 {
			if user == "" {
				user = host[:at]
			}
			host = host[at+1:]
		}
		host = strings.TrimSpace(host)
		user = strings.TrimSpace(user)
		if host == "" {
			batch.Skipped++
			continue
		}
		if user == "" {
			user = "root"
		}
		port := 22
		if pr := strings.TrimSpace(sec.kv["portnumber"]); pr != "" {
			p, err := strconv.ParseUint(pr, 10, 16)
			if err != nil || p == 0 {
				batch.Skipped++
				continue
			}
			port = int(p)
		}

		proxyCfg, okP := parseWinSCPProxy(sec.kv)
		if !okP {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 站点 %q 代理配置不受支持或无效，已跳过", source, sec.name))
			continue
		}
		jumpSpec, jumpNote, okJ := parseWinSCPTunnel(sec.kv)
		if !okJ {
			batch.Skipped++
			batch.Warnings = append(batch.Warnings, fmt.Sprintf("%s: 站点 %q 隧道跳板配置无效，已跳过", source, sec.name))
			continue
		}

		group, itemName := "", sec.name
		if idx := strings.LastIndexByte(sec.name, '/'); idx >= 0 {
			group, itemName = sec.name[:idx], sec.name[idx+1:]
		}
		gp := normalizeImportGroupPath(group)
		if strings.TrimSpace(itemName) == "" {
			itemName = host
		}
		batch.Hosts = append(batch.Hosts, parsedThirdPartyHost{
			Name:      itemName,
			Host:      host,
			Port:      port,
			Username:  user,
			KeyPath:   strings.TrimSpace(keyPath),
			GroupPath: gp,
			ProxyJump: jumpSpec,
			Proxy:     proxyCfg,
			Note:      jumpNote,
			Tags:      []string{"winscp"},
		})
	}
	return batch, nil
}

func parseWinSCPProxy(kv map[string]string) (*model.ProxyConfig, bool) {
	method := strings.TrimSpace(kv["proxymethod"])
	switch method {
	case "", "0":
		return nil, true
	case "2", "3":
		host, okH := decodeWinSCPField(kv["proxyhost"])
		user, okU := decodeWinSCPField(kv["proxyusername"])
		if !okH || !okU || !isSafeImportHost(host) || !validWinSCPText(user) {
			return nil, false
		}
		port := 80
		if pr := strings.TrimSpace(kv["proxyport"]); pr != "" {
			p, err := strconv.ParseUint(pr, 10, 16)
			if err != nil || p == 0 {
				return nil, false
			}
			port = int(p)
		}
		ptype := "socks5"
		if method == "3" {
			ptype = "http"
		}
		return &model.ProxyConfig{
			Type:     ptype,
			Host:     strings.Trim(host, "[]"),
			Port:     port,
			Username: strings.TrimSpace(user),
		}, true
	default:
		return nil, false
	}
}

func parseWinSCPTunnel(kv map[string]string) (string, string, bool) {
	tunnel := strings.ToLower(strings.TrimSpace(kv["tunnel"]))
	switch tunnel {
	case "", "0", "false":
		return "", "", true
	case "1", "true":
		host, okH := decodeWinSCPField(kv["tunnelhostname"])
		user, okU := decodeWinSCPField(kv["tunnelusername"])
		key, okK := decodeWinSCPField(kv["tunnelpublickeyfile"])
		if !okH || !okU || !okK || !validWinSCPText(user) || !validWinSCPText(key) {
			return "", "", false
		}
		if at := strings.LastIndexByte(host, '@'); at >= 0 {
			if user == "" {
				user = host[:at]
			}
			host = host[at+1:]
		}
		host = strings.TrimSpace(host)
		if !isSafeImportHost(host) {
			return "", "", false
		}
		port := 22
		if pr := strings.TrimSpace(kv["tunnelportnumber"]); pr != "" {
			p, err := strconv.ParseUint(pr, 10, 16)
			if err != nil || p == 0 {
				return "", "", false
			}
			port = int(p)
		}
		spec := host
		if user != "" {
			spec = user + "@" + spec
		}
		if port != 22 {
			spec = fmt.Sprintf("%s:%d", spec, port)
		}
		var note string
		if strings.TrimSpace(key) != "" {
			note = "WinSCP 隧道跳板私钥: " + strings.TrimSpace(key)
		}
		return spec, note, true
	default:
		return "", "", false
	}
}

func decodeWinSCPField(raw string) (string, bool) {
	if raw == "" {
		return "", true
	}
	decoded, err := url.PathUnescape(raw)
	if err != nil {
		return raw, false
	}
	decoded = strings.TrimPrefix(decoded, "\uFEFF")
	return decoded, utf8.ValidString(decoded)
}

func validWinSCPText(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsFunc(s, unicode.IsControl)
}
