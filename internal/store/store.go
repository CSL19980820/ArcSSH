package store

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const usageFlushDelay = 500 * time.Millisecond

// ErrLocked is returned by Open when another ArcSSH process already holds the data directory lock.
var ErrLocked = errors.New("data directory is locked by another instance")

func defaultAuthOrder() []string {
	return []string{"key", "password", "keyboard-interactive"}
}

type vault struct {
	Groups []model.Group      `json:"groups"`
	Hosts  []model.HostConfig `json:"hosts"`
	// 和删除同次保存，防止主库写入成功后、同步标记落盘前退出。
	PendingDeletes map[string]int64 `json:"pendingVaultDeletes,omitempty"`
}

type Store struct {
	lock           *os.File
	mu             sync.RWMutex
	dir            string
	vault          vault
	hostByID       map[string]int
	prefs          model.AppPrefs
	snippets       []model.Snippet
	services       []model.MountedService
	keys           []model.CredentialKey
	identities     []model.Identity
	proxyProfiles  []model.ProxyProfile
	tunnels        []model.TunnelRule
	syncConfig     model.SyncConfig
	tombstones     map[string]int64
	tombUnread     bool
	dirtyVault     bool
	flushTimer     *time.Timer
	flushWg        sync.WaitGroup
	closed         bool
	formatReadOnly bool
	formatErr      error
	keptCorrupt    []string
	loadedSchema   map[string]int
	unknownTop     map[string]map[string]json.RawMessage
	unknownItems   map[string]map[string]map[string]json.RawMessage
	listEnveloped  map[string]bool
}

func defaultAppPrefs() model.AppPrefs {
	return model.AppPrefs{
		Theme:                        "obsidian",
		UIFontSize:                   13,
		UIDensity:                    "compact",
		TerminalLineHeight:           1.25,
		TerminalCursorStyle:          "block",
		TerminalCursorBlink:          true,
		TerminalFontWeight:           "400",
		TerminalFontWeightBold:       "600",
		TerminalLetterSpacing:        0,
		TerminalInlineGhost:          true,
		MaxEditFileSizeMB:            5,
		PrivacyMask:                  false,
		ShowHostMetrics:              true,
		FontFamily:                   "Consolas, 'Cascadia Mono', monospace",
		FontSize:                     14,
		Scrollback:                   3000,
		VisibleColumns:               []string{"favorite", "os", "latency", "name", "address", "metrics", "note", "actions"},
		CopyOnSelect:                 true,
		RightClickAction:             "menu",
		ConfirmMultiLinePaste:        true,
		AutoReconnect:                true,
		SftpDockMode:                 "left",
		SftpSidebarWidth:             260,
		DefaultDownloadDir:           "",
		ShowExtensions:               true,
		ShowSnippetBar:               false,
		SftpShowHidden:               true,
		EditorOpenMode:               "split",
		EditorSplitLayout:            "top",
		EditorWordWrap:               true,
		EditorTabSize:                2,
		EditorFontSize:               13,
		EditorBackupBeforeSave:       false,
		DefaultHostTimeoutMs:         10000,
		DefaultHostKeepaliveMs:       10000,
		DefaultHostKeepaliveMaxCount: 5,
		DefaultHostTermType:          "xterm-256color",
		DefaultHostEncoding:          "utf-8",
		DefaultHostCompression:       false,
		DefaultHostFollowCwd:         true,
		DefaultHostOpenFiles:         true,
		DefaultHostOpenMonitor:       false,
		Bookmarks:                    []model.GlobalBookmark{},
		TerminalHighlightEnabled:     true,
		TerminalHighlightRules:       []model.TerminalHighlightRule{},
	}
}

func Open(dir string) (_ *Store, err error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	lock, err := lockDir(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{
		lock:     lock,
		dir:      dir,
		vault:    vault{Groups: []model.Group{}, Hosts: []model.HostConfig{}},
		hostByID: make(map[string]int),
		prefs:    defaultAppPrefs(),
	}
	defer func() {
		if err != nil {
			if closeErr := s.Close(); closeErr != nil {
				err = errors.Join(err, closeErr)
			}
		}
	}()
	if err := s.readObjectFile(filepath.Join(dir, "vault.json"), &s.vault, map[string]any{
		"groups": model.Group{},
		"hosts":  model.HostConfig{},
	}); err != nil {
		return nil, err
	}
	for i := range s.vault.Hosts {
		if len(s.vault.Hosts[i].Auth.AuthOrder) == 0 {
			s.vault.Hosts[i].Auth.AuthOrder = defaultAuthOrder()
		}
	}
	s.rebuildHostIndexLocked()
	if err := s.readObjectFile(filepath.Join(dir, "prefs.json"), &s.prefs, nil); err != nil {
		return nil, err
	}
	s.prefs = normalizePrefs(s.prefs)
	if err := s.initLists(); err != nil {
		return nil, err
	}
	if err := s.initVaultExtensions(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) rebuildHostIndexLocked() {
	if s.hostByID == nil {
		s.hostByID = make(map[string]int, len(s.vault.Hosts))
	} else {
		clear(s.hostByID)
	}
	for i, h := range s.vault.Hosts {
		s.hostByID[h.ID] = i
	}
}

func readJSON(name string, dest any) error {
	data, err := os.ReadFile(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, dest); err != nil {
		return fmt.Errorf("read %s: %w", filepath.Base(name), err)
	}
	return nil
}

func WriteAtomic(name string, data []byte) (err error) {
	f, err := os.CreateTemp(filepath.Dir(name), ".arcssh-*")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			if removeErr := os.Remove(f.Name()); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				err = errors.Join(err, removeErr)
			}
		}
	}()
	_, writeErr := f.Write(data)
	if writeErr == nil {
		writeErr = f.Sync()
	}
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	return publish(f.Name(), name)
}

func writeJSON(name string, value any) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	return WriteAtomic(name, data)
}

func (s *Store) cancelFlushTimerLocked() {
	if s.flushTimer != nil {
		if s.flushTimer.Stop() {
			s.flushWg.Done()
		}
		s.flushTimer = nil
	}
}

func (s *Store) scheduleVaultFlushLocked() {
	if s.closed {
		return
	}
	reused := false
	if s.flushTimer != nil {
		reused = s.flushTimer.Stop()
	}
	if !reused {
		s.flushWg.Add(1)
	}
	s.flushTimer = time.AfterFunc(usageFlushDelay, func() {
		defer s.flushWg.Done()
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.closed || s.lock == nil || !s.dirtyVault || s.formatReadOnly {
			return
		}
		if err := s.writeObjectFileLocked(filepath.Join(s.dir, "vault.json"), s.vault, []string{"groups", "hosts"}); err == nil {
			s.dirtyVault = false
		}
	})
}

func (s *Store) change(fn func(*vault) error) error {
	return s.changeWithDeletes(fn, "")
}

func (s *Store) changeWithDeletes(fn func(*vault) error, kind string, ids ...string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	next := vault{Groups: slices.Clone(s.vault.Groups), Hosts: slices.Clone(s.vault.Hosts)}
	if err := fn(&next); err != nil {
		return err
	}
	next.PendingDeletes = s.vault.PendingDeletes
	if len(ids) > 0 {
		pending := make(map[string]int64, len(next.PendingDeletes)+len(ids))
		maps.Copy(pending, next.PendingDeletes)
		now := time.Now().UnixMilli()
		for _, id := range ids {
			if id != "" {
				pending[kind+":"+id] = now
			}
		}
		next.PendingDeletes = pending
	}
	if err := s.writeObjectFileLocked(filepath.Join(s.dir, "vault.json"), next, []string{"groups", "hosts"}); err != nil {
		return err
	}
	s.vault = next
	s.dirtyVault = false
	s.cancelFlushTimerLocked()
	s.rebuildHostIndexLocked()
	if len(next.PendingDeletes) > 0 {
		for key, deletedAt := range next.PendingDeletes {
			s.tombstones[key] = max(s.tombstones[key], deletedAt)
		}
		s.saveTombstonesLocked()
	}
	return nil
}

func clonePrefs(p model.AppPrefs) model.AppPrefs {
	p.VisibleColumns = slices.Clone(p.VisibleColumns)
	if p.Keybindings != nil {
		p.Keybindings = maps.Clone(p.Keybindings)
	}
	if p.Bookmarks == nil {
		p.Bookmarks = []model.GlobalBookmark{}
	} else {
		p.Bookmarks = slices.Clone(p.Bookmarks)
	}
	if p.TerminalHighlightRules == nil {
		p.TerminalHighlightRules = []model.TerminalHighlightRule{}
	} else {
		p.TerminalHighlightRules = slices.Clone(p.TerminalHighlightRules)
	}
	if p.CustomTerminalThemes != nil {
		p.CustomTerminalThemes = slices.Clone(p.CustomTerminalThemes)
	}
	return p
}

func (s *Store) ListHosts() model.HostListPayload {
	s.mu.RLock()
	defer s.mu.RUnlock()
	hosts := make([]model.HostSummary, 0, len(s.vault.Hosts))
	for _, h := range s.vault.Hosts {
		hosts = append(hosts, summary(h))
	}
	groups := append([]model.Group{}, s.vault.Groups...)
	slices.SortStableFunc(groups, func(a, b model.Group) int {
		if a.SortOrder < b.SortOrder {
			return -1
		}
		if a.SortOrder > b.SortOrder {
			return 1
		}
		return 0
	})
	return model.HostListPayload{Groups: groups, Hosts: hosts, Prefs: clonePrefs(s.prefs)}
}

// QuickConnectHosts 只对候选主机排序，避免打开托盘时复制整库的标签和书签。
// 同名、同一时间的主机按原有顺序展示。
func (s *Store) QuickConnectHosts() []model.HostSummary {
	const limit = 8
	s.mu.RLock()
	defer s.mu.RUnlock()
	best := make([]*model.HostConfig, 0, min(limit, len(s.vault.Hosts)))
	for i := range s.vault.Hosts {
		h := &s.vault.Hosts[i]
		j := len(best)
		for j > 0 && quickConnectBefore(h, best[j-1]) {
			j--
		}
		if j == limit {
			continue
		}
		if len(best) < limit {
			best = append(best, nil)
		}
		copy(best[j+1:], best[j:])
		best[j] = h
	}
	result := make([]model.HostSummary, len(best))
	for i, h := range best {
		result[i] = summary(*h)
	}
	return result
}

func quickConnectBefore(a, b *model.HostConfig) bool {
	if a.Favorite != b.Favorite {
		return a.Favorite
	}
	if a.LastConnectedAt != b.LastConnectedAt {
		return a.LastConnectedAt > b.LastConnectedAt
	}
	return strings.ToLower(a.Name) < strings.ToLower(b.Name)
}

func (s *Store) HostEncoding(id string) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if i, ok := s.hostByID[id]; ok {
		return s.vault.Hosts[i].Prefs.Encoding
	}
	return ""
}

func normalizeFontWeight(raw, fallback string) string {
	switch strings.TrimSpace(strings.ToLower(raw)) {
	case "normal", "bold", "100", "200", "300", "400", "500", "600", "700", "800", "900":
		return strings.TrimSpace(strings.ToLower(raw))
	default:
		return fallback
	}
}

func normalizePrefs(p model.AppPrefs) model.AppPrefs {
	if p.Theme == "" {
		p.Theme = "obsidian"
	}
	p.ThemeMode = strings.TrimSpace(p.ThemeMode)
	switch p.ThemeMode {
	case "", "dark", "light", "eye-care", "system":
	default:
		p.ThemeMode = ""
	}
	p.EyeCareTheme = strings.TrimSpace(p.EyeCareTheme)
	if p.FontFamily == "" {
		p.FontFamily = "Consolas, 'Cascadia Mono', monospace"
	}
	if p.FontSize == 0 {
		p.FontSize = 14
	}
	if p.UIFontSize == 0 {
		p.UIFontSize = 13
	}
	p.UIFontSize = max(11, min(18, p.UIFontSize))
	switch p.UIDensity {
	case "default", "comfortable":
	default:
		p.UIDensity = "compact"
	}
	if p.TerminalLineHeight == 0 {
		p.TerminalLineHeight = 1.25
	}
	p.TerminalLineHeight = max(1.0, min(2.0, p.TerminalLineHeight))
	switch p.TerminalCursorStyle {
	case "underline", "bar":
	default:
		p.TerminalCursorStyle = "block"
	}
	p.TerminalFontWeight = normalizeFontWeight(p.TerminalFontWeight, "400")
	p.TerminalFontWeightBold = normalizeFontWeight(p.TerminalFontWeightBold, "600")
	p.TerminalLetterSpacing = max(-2, min(6, p.TerminalLetterSpacing))
	if p.MaxEditFileSizeMB == 0 {
		p.MaxEditFileSizeMB = 5
	}
	p.MaxEditFileSizeMB = max(1, min(model.MaxEditFileSizeMB, p.MaxEditFileSizeMB))
	switch p.RightClickAction {
	case "menu", "smart", "paste":
	default:
		p.RightClickAction = "menu"
	}
	switch p.SftpDockMode {
	case "left", "bottom":
	default:
		p.SftpDockMode = "left"
	}
	if p.SftpSidebarWidth == 0 {
		p.SftpSidebarWidth = 260
	}
	p.SftpSidebarWidth = max(180, min(720, p.SftpSidebarWidth))
	if p.VaultSidebarWidth == 0 {
		p.VaultSidebarWidth = 212
	}
	p.VaultSidebarWidth = max(180, min(420, p.VaultSidebarWidth))
	if p.SftpBottomHeight == 0 {
		p.SftpBottomHeight = 240
	}
	p.SftpBottomHeight = max(140, min(560, p.SftpBottomHeight))
	if p.MonitorSidebarWidth == 0 {
		p.MonitorSidebarWidth = 280
	}
	p.MonitorSidebarWidth = max(220, min(680, p.MonitorSidebarWidth))
	if p.AiDrawerWidth == 0 {
		p.AiDrawerWidth = 420
	}
	p.AiDrawerWidth = max(320, min(900, p.AiDrawerWidth))
	if p.FocusSidebarWidth == 0 {
		p.FocusSidebarWidth = 208
	}
	p.FocusSidebarWidth = max(160, min(420, p.FocusSidebarWidth))
	if p.EditorRightWidth == 0 {
		p.EditorRightWidth = 480
	}
	p.EditorRightWidth = max(300, min(900, p.EditorRightWidth))
	if p.EditorBottomTerminalHeight == 0 {
		p.EditorBottomTerminalHeight = 260
	}
	p.EditorBottomTerminalHeight = max(140, min(600, p.EditorBottomTerminalHeight))
	if p.TerminalMinHeight == 0 {
		p.TerminalMinHeight = 160
	}
	p.TerminalMinHeight = max(120, min(360, p.TerminalMinHeight))
	switch p.EditorOpenMode {
	case "split", "modal":
	default:
		p.EditorOpenMode = "split"
	}
	switch p.EditorSplitLayout {
	case "top", "right":
	default:
		p.EditorSplitLayout = "top"
	}
	switch p.EditorTabSize {
	case 2, 4, 8:
	default:
		p.EditorTabSize = 2
	}
	if p.EditorFontSize == 0 {
		p.EditorFontSize = 13
	}
	p.EditorFontSize = max(11, min(20, p.EditorFontSize))
	if p.DefaultHostTimeoutMs == 0 {
		p.DefaultHostTimeoutMs = 10000
	}
	p.DefaultHostTimeoutMs = max(1000, min(120000, p.DefaultHostTimeoutMs))
	p.DefaultHostKeepaliveMs = max(0, min(300000, p.DefaultHostKeepaliveMs))
	if p.DefaultHostKeepaliveMaxCount == 0 {
		p.DefaultHostKeepaliveMaxCount = 5
	}
	p.DefaultHostKeepaliveMaxCount = max(1, min(30, p.DefaultHostKeepaliveMaxCount))
	p.DefaultHostTermType = strings.TrimSpace(p.DefaultHostTermType)
	if p.DefaultHostTermType == "" {
		p.DefaultHostTermType = "xterm-256color"
	}
	p.DefaultHostEncoding = strings.TrimSpace(p.DefaultHostEncoding)
	if p.DefaultHostEncoding == "" {
		p.DefaultHostEncoding = "utf-8"
	}
	if p.VisibleColumns == nil {
		p.VisibleColumns = []string{"favorite", "os", "latency", "name", "address", "metrics", "note", "actions"}
	}
	if p.Bookmarks == nil {
		p.Bookmarks = []model.GlobalBookmark{}
	}
	if p.TerminalHighlightRules == nil {
		p.TerminalHighlightRules = []model.TerminalHighlightRule{}
	}
	return p
}

func (s *Store) AppPrefs() model.AppPrefs {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return clonePrefs(s.prefs)
}

func (s *Store) SaveAppPrefs(prefs model.AppPrefs) error {
	prefs = normalizePrefs(prefs)
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	if err := s.writeObjectFileLocked(filepath.Join(s.dir, "prefs.json"), prefs, nil); err != nil {
		return err
	}
	s.prefs = clonePrefs(prefs)
	return nil
}

func (s *Store) SaveGroup(g model.Group) (model.Group, error) {
	err := s.change(func(v *vault) error {
		if g.ParentID != "" {
			if g.ID != "" && g.ParentID == g.ID {
				return errors.New("group cannot be its own parent")
			}
			parents := make(map[string]string, len(v.Groups))
			for _, existing := range v.Groups {
				parents[existing.ID] = existing.ParentID
			}
			if _, ok := parents[g.ParentID]; !ok {
				return fmt.Errorf("parent group %q not found", g.ParentID)
			}
			// 历史库中的环可能不经过当前组。新建和移动都不能走过比组数更多的祖先。
			for cur, hops := g.ParentID, 0; cur != ""; hops++ {
				parent, ok := parents[cur]
				if !ok {
					break
				}
				if cur == g.ID || hops >= len(parents) {
					return errors.New("group parent cycle detected")
				}
				cur = parent
			}
		}
		if g.ID == "" {
			g.ID = uuid.NewString()
			g.CreatedAt = time.Now().UnixMilli()
			v.Groups = append(v.Groups, g)
			return nil
		}
		for i, prev := range v.Groups {
			if prev.ID == g.ID {
				g.CreatedAt = prev.CreatedAt
				v.Groups[i] = g
				return nil
			}
		}
		return fmt.Errorf("group %q not found", g.ID)
	})
	return g, err
}

func (s *Store) DeleteGroup(id string) error {
	return s.changeWithDeletes(func(v *vault) error {
		index := slices.IndexFunc(v.Groups, func(g model.Group) bool { return g.ID == id })
		if index < 0 {
			return fmt.Errorf("group %q not found", id)
		}
		v.Groups = slices.Delete(v.Groups, index, index+1)
		for i := range v.Groups {
			if v.Groups[i].ParentID == id {
				v.Groups[i].ParentID = ""
			}
		}
		now := time.Now().UnixMilli()
		for i := range v.Hosts {
			if v.Hosts[i].GroupID == id {
				v.Hosts[i].GroupID = ""
				v.Hosts[i].UpdatedAt = now
			}
		}
		return nil
	}, "group", id)
}

func cloneHostSlices(h *model.HostConfig) {
	if len(h.Auth.AuthOrder) == 0 {
		h.Auth.AuthOrder = defaultAuthOrder()
	} else {
		h.Auth.AuthOrder = slices.Clone(h.Auth.AuthOrder)
	}
	if h.Prefs.InitCommands == nil {
		h.Prefs.InitCommands = []string{}
	} else {
		h.Prefs.InitCommands = slices.Clone(h.Prefs.InitCommands)
	}
	h.Tags = slices.Clone(h.Tags)
	h.Bookmarks = slices.Clone(h.Bookmarks)
	h.CustomKex = slices.Clone(h.CustomKex)
	h.CustomCiphers = slices.Clone(h.CustomCiphers)
	h.CustomMACs = slices.Clone(h.CustomMACs)
	h.CustomHostKeys = slices.Clone(h.CustomHostKeys)
	h.AutoFillRules = slices.Clone(h.AutoFillRules)
}

func (s *Store) SaveHost(h model.HostConfig) (model.HostSummary, error) {
	cloneHostSlices(&h)
	// Preserve existing encrypted AutoFillRules secretRef when UI passes "[sealed]".
	if h.ID != "" && len(h.AutoFillRules) > 0 {
		s.mu.RLock()
		if idx, err := s.hostIndexLocked(h.ID); err == nil {
			prevRules := make(map[string]string, len(s.vault.Hosts[idx].AutoFillRules))
			for _, pr := range s.vault.Hosts[idx].AutoFillRules {
				if pr.ID != "" {
					prevRules[pr.ID] = pr.SecretRef
				}
			}
			for i := range h.AutoFillRules {
				if h.AutoFillRules[i].SecretRef == "[sealed]" {
					if oldRef, ok := prevRules[h.AutoFillRules[i].ID]; ok {
						h.AutoFillRules[i].SecretRef = oldRef
					}
				}
			}
		}
		s.mu.RUnlock()
	}
	sealedSkip := make([]bool, len(h.AutoFillRules))
	for i := range h.AutoFillRules {
		if strings.HasPrefix(h.AutoFillRules[i].SecretRef, "gcm:v1:") || strings.HasPrefix(h.AutoFillRules[i].SecretRef, "dpapi:v1:") {
			sealedSkip[i] = true
		}
	}
	for _, secret := range []*string{&h.Auth.Password, &h.Auth.PrivateKeyPem, &h.Auth.Passphrase, &h.Proxy.Password, &h.TOTPSecret} {
		value, err := crypto.ProtectString(*secret)
		if err != nil {
			return model.HostSummary{}, fmt.Errorf("process saved credentials: %w", err)
		}
		*secret = value
	}
	for i := range h.AutoFillRules {
		if sealedSkip[i] {
			continue
		}
		value, err := crypto.ProtectString(h.AutoFillRules[i].SecretRef)
		if err != nil {
			return model.HostSummary{}, fmt.Errorf("process saved credentials: %w", err)
		}
		h.AutoFillRules[i].SecretRef = value
	}
	err := s.change(func(v *vault) error {
		if h.GroupID != "" && !slices.ContainsFunc(v.Groups, func(g model.Group) bool { return g.ID == h.GroupID }) {
			return fmt.Errorf("group %q not found", h.GroupID)
		}
		now := time.Now().UnixMilli()
		h.UpdatedAt = now
		if h.ID == "" {
			h.ID, h.CreatedAt = uuid.NewString(), now
			h.UseCount, h.LastConnectedAt = 0, 0
			v.Hosts = append(v.Hosts, h)
			return nil
		}
		i, err := hostIndex(v.Hosts, h.ID)
		if err != nil {
			return err
		}
		prev := v.Hosts[i]
		h.CreatedAt, h.UseCount, h.LastConnectedAt = prev.CreatedAt, prev.UseCount, prev.LastConnectedAt
		v.Hosts[i] = h
		return nil
	})
	return summary(h), err
}

func (s *Store) SaveHostsBatch(items []model.HostConfig) ([]model.HostSummary, error) {
	if len(items) == 0 {
		return []model.HostSummary{}, nil
	}
	sealed := make([]model.HostConfig, len(items))
	for i := range items {
		h := items[i]
		cloneHostSlices(&h)
		if err := seal(&h, crypto.ProtectString); err != nil {
			return nil, err
		}
		sealed[i] = h
	}
	summaries := make([]model.HostSummary, len(sealed))
	err := s.change(func(v *vault) error {
		now := time.Now().UnixMilli()
		for i := range sealed {
			h := sealed[i]
			if h.GroupID != "" && !slices.ContainsFunc(v.Groups, func(g model.Group) bool { return g.ID == h.GroupID }) {
				return fmt.Errorf("group %q not found", h.GroupID)
			}
			h.ID, h.CreatedAt, h.UpdatedAt = uuid.NewString(), now, now
			h.UseCount, h.LastConnectedAt = 0, 0
			v.Hosts = append(v.Hosts, h)
			summaries[i] = summary(h)
		}
		return nil
	})
	return summaries, err
}

func hostIndex(hosts []model.HostConfig, id string) (int, error) {
	i := slices.IndexFunc(hosts, func(h model.HostConfig) bool { return h.ID == id })
	if i < 0 {
		return i, fmt.Errorf("host %q not found", id)
	}
	return i, nil
}

func (s *Store) hostIndexLocked(id string) (int, error) {
	if i, ok := s.hostByID[id]; ok && i < len(s.vault.Hosts) && s.vault.Hosts[i].ID == id {
		return i, nil
	}
	return -1, fmt.Errorf("host %q not found", id)
}

func (s *Store) host(id string) (model.HostConfig, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	i, err := s.hostIndexLocked(id)
	if err != nil {
		return model.HostConfig{}, err
	}
	return s.vault.Hosts[i], nil
}

func (s *Store) GetHostForEdit(id string) (model.HostConfig, error) {
	h, err := s.host(id)
	if err != nil {
		return h, err
	}
	cloneHostSlices(&h)
	if err := seal(&h, crypto.UnprotectString); err != nil {
		return model.HostConfig{}, err
	}
	return h, nil
}

func (s *Store) DeleteHost(id string) error {
	return s.changeWithDeletes(func(v *vault) error {
		i, err := hostIndex(v.Hosts, id)
		if err != nil {
			return err
		}
		v.Hosts = slices.Delete(v.Hosts, i, i+1)
		return nil
	}, "host", id)
}

func (s *Store) DeleteHosts(ids []string) error {
	switch len(ids) {
	case 0:
		return nil
	case 1:
		return s.DeleteHost(ids[0])
	}
	return s.changeWithDeletes(func(v *vault) error {
		// 同一把写锁下先核对整批，重复编号只标记一次。按原顺序压缩，避免反复搬移后面的记录。
		remove := make([]bool, len(v.Hosts))
		for _, id := range ids {
			i, err := s.hostIndexLocked(id)
			if err != nil {
				return err
			}
			remove[i] = true
		}
		kept := v.Hosts[:0]
		for i := range v.Hosts {
			if !remove[i] {
				kept = append(kept, v.Hosts[i])
			}
		}
		clear(v.Hosts[len(kept):])
		v.Hosts = kept
		return nil
	}, "host", ids...)
}

func (s *Store) DuplicateHost(id string) (model.HostSummary, error) {
	var h model.HostConfig
	err := s.change(func(v *vault) error {
		i, err := hostIndex(v.Hosts, id)
		if err != nil {
			return err
		}
		h = v.Hosts[i]
		cloneHostSlices(&h)
		h.ID, h.Name = uuid.NewString(), h.Name+" (副本)"
		h.UseCount, h.LastConnectedAt = 0, 0
		h.CreatedAt = time.Now().UnixMilli()
		h.UpdatedAt = h.CreatedAt
		v.Hosts = append(v.Hosts, h)
		return nil
	})
	return summary(h), err
}

func (s *Store) updateHost(id string, update func(*model.HostConfig)) error {
	return s.change(func(v *vault) error {
		i, err := hostIndex(v.Hosts, id)
		if err != nil {
			return err
		}
		update(&v.Hosts[i])
		return nil
	})
}

func (s *Store) ToggleFavorite(id string, favorite bool) error {
	return s.updateHost(id, func(h *model.HostConfig) {
		h.Favorite = favorite
		h.UpdatedAt = time.Now().UnixMilli()
	})
}

func (s *Store) UpdateHostBookmarks(id string, bookmarks []string) (model.HostSummary, error) {
	cleaned := make([]string, 0, len(bookmarks))
	seen := make(map[string]struct{}, len(bookmarks))
	for _, b := range bookmarks {
		b = strings.TrimSpace(b)
		if b == "" {
			continue
		}
		if _, dup := seen[b]; dup {
			continue
		}
		seen[b] = struct{}{}
		cleaned = append(cleaned, b)
	}
	var out model.HostSummary
	err := s.updateHost(id, func(h *model.HostConfig) {
		h.Bookmarks = cleaned
		h.UpdatedAt = time.Now().UnixMilli()
		out = summary(*h)
	})
	return out, err
}

// RecordUsage updates in-memory counters immediately and coalesces vault writes
// via a 500ms trailing debounce so SSH connect hot paths never block on fsync.
func (s *Store) RecordUsage(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lock == nil || s.closed {
		return os.ErrClosed
	}
	if s.formatReadOnly {
		return s.checkWritableLocked()
	}
	i, err := s.hostIndexLocked(id)
	if err != nil {
		return err
	}
	s.vault.Hosts[i].UseCount++
	s.vault.Hosts[i].LastConnectedAt = time.Now().UnixMilli()
	s.dirtyVault = true
	s.scheduleVaultFlushLocked()
	return nil
}

func (s *Store) ExportVault(includeSecrets bool) ([]model.Group, []model.HostConfig, error) {
	s.mu.RLock()
	groups := slices.Clone(s.vault.Groups)
	hosts := slices.Clone(s.vault.Hosts)
	s.mu.RUnlock()

	out := make([]model.HostConfig, len(hosts))
	for i, h := range hosts {
		cloneHostSlices(&h)
		if includeSecrets {
			if err := seal(&h, crypto.UnprotectString); err != nil {
				return nil, nil, err
			}
		} else {
			h.Auth.Password = ""
			h.Auth.PrivateKeyPem = ""
			h.Auth.Passphrase = ""
			h.Proxy.Password = ""
			h.TOTPSecret = ""
			for j := range h.AutoFillRules {
				h.AutoFillRules[j].SecretRef = ""
			}
		}
		out[i] = h
	}
	return groups, out, nil
}

func (s *Store) ImportVault(groups []model.Group, hosts []model.HostConfig) (int, error) {
	sealedHosts := make([]model.HostConfig, len(hosts))
	for i := range hosts {
		h := hosts[i]
		cloneHostSlices(&h)
		if err := seal(&h, crypto.ProtectString); err != nil {
			return 0, err
		}
		sealedHosts[i] = h
	}
	imported := 0
	err := s.change(func(v *vault) error {
		now := time.Now().UnixMilli()
		groupIDMap := make(map[string]string, len(groups))
		existingGroupByID := make(map[string]struct{}, len(v.Groups))
		existingGroupByName := make(map[string]string, len(v.Groups))
		for _, g := range v.Groups {
			existingGroupByID[g.ID] = struct{}{}
			existingGroupByName[g.ParentID+"\x00"+g.Name] = g.ID
		}
		for _, g := range groups {
			name := strings.TrimSpace(g.Name)
			if name == "" {
				continue
			}
			oldID := g.ID
			parentID := ""
			if g.ParentID != "" {
				if mapped, ok := groupIDMap[g.ParentID]; ok {
					parentID = mapped
				} else if _, ok := existingGroupByID[g.ParentID]; ok {
					parentID = g.ParentID
				}
			}
			if existID, ok := existingGroupByName[parentID+"\x00"+name]; ok {
				if oldID != "" {
					groupIDMap[oldID] = existID
				}
				continue
			}
			newID := uuid.NewString()
			g.ID = newID
			g.Name = name
			g.ParentID = parentID
			if g.CreatedAt == 0 {
				g.CreatedAt = now
			}
			v.Groups = append(v.Groups, g)
			existingGroupByID[newID] = struct{}{}
			existingGroupByName[parentID+"\x00"+name] = newID
			if oldID != "" {
				groupIDMap[oldID] = newID
			}
		}

		existingEndpoint := make(map[string]struct{}, len(v.Hosts))
		for _, h := range v.Hosts {
			existingEndpoint[fmt.Sprintf("%s:%d:%s", strings.ToLower(h.Host), h.Port, h.Auth.Username)] = struct{}{}
		}
		for _, h := range sealedHosts {
			key := fmt.Sprintf("%s:%d:%s", strings.ToLower(h.Host), h.Port, h.Auth.Username)
			if _, dup := existingEndpoint[key]; dup {
				continue
			}
			if h.GroupID != "" {
				if mapped, ok := groupIDMap[h.GroupID]; ok {
					h.GroupID = mapped
				} else if _, ok := existingGroupByID[h.GroupID]; !ok {
					h.GroupID = ""
				}
			}
			h.ID = uuid.NewString()
			h.CreatedAt = now
			h.UpdatedAt = now
			h.UseCount = 0
			h.LastConnectedAt = 0
			v.Hosts = append(v.Hosts, h)
			existingEndpoint[key] = struct{}{}
			imported++
		}
		return nil
	})
	return imported, err
}

func (s *Store) CopyConnectionInfo(id string, includeSecret bool) (string, error) {
	h, err := s.host(id)
	if err != nil {
		return "", err
	}
	authLabel := map[string]string{"password": "密码", "key": "私钥", "keyboard-interactive": "键盘交互"}[h.Auth.Method]
	var info strings.Builder
	fmt.Fprintf(&info, "名称：%s\n地址：%s\n端口：%d\n用户名：%s\n认证方式：%s\n", h.Name, h.Host, h.Port, h.Auth.Username, authLabel)
	if includeSecret && h.Auth.Password != "" {
		plain, err := crypto.UnprotectString(h.Auth.Password)
		if err != nil {
			return "", err
		}
		fmt.Fprintf(&info, "密码：%s\n", plain)
	}
	if includeSecret && h.Auth.PrivateKeyPath != "" {
		fmt.Fprintf(&info, "私钥路径：%s\n", h.Auth.PrivateKeyPath)
	}
	target := h.Auth.Username + "@" + h.Host
	if strings.HasPrefix(target, "-") {
		fmt.Fprintf(&info, "\nssh -p %d -- %s", h.Port, quoteSSHArg(target))
	} else {
		fmt.Fprintf(&info, "\nssh %s -p %d", quoteSSHArg(target), h.Port)
	}
	return info.String(), nil
}

var safeSSHArg = regexp.MustCompile(`^[A-Za-z0-9._:@-]+$`)

func quoteSSHArg(value string) string {
	if safeSSHArg.MatchString(value) {
		return value
	}
	if runtime.GOOS == "windows" {
		// Single-quoted PowerShell arguments escape quote characters by doubling them.
		quoted := strings.NewReplacer("'", "''", "‘", "‘‘", "’", "’’").Replace(value)
		return "'" + quoted + "'"
	}
	// POSIX sh single-quote escaping.
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

// ProbeEndpoint returns the first TCP endpoint of a route without opening stored credentials.
func (s *Store) ProbeEndpoint(id string) (string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	visited := make(map[string]bool)
	for {
		if visited[id] {
			return "", fmt.Errorf("ProxyJump cycle at host %q", id)
		}
		visited[id] = true
		index, err := s.hostIndexLocked(id)
		if err != nil {
			return "", err
		}
		host := s.vault.Hosts[index]
		if host.Jump.Enabled {
			id = host.Jump.HostID
			continue
		}
		if host.Proxy.Type != "" && host.Proxy.Type != "none" {
			return net.JoinHostPort(host.Proxy.Host, strconv.Itoa(host.Proxy.Port)), nil
		}
		return net.JoinHostPort(host.Host, strconv.Itoa(host.Port)), nil
	}
}

func seal(h *model.HostConfig, transform func(string) (string, error)) error {
	for _, secret := range []*string{&h.Auth.Password, &h.Auth.PrivateKeyPem, &h.Auth.Passphrase, &h.Proxy.Password, &h.TOTPSecret} {
		value, err := transform(*secret)
		if err != nil {
			return fmt.Errorf("process saved credentials: %w", err)
		}
		*secret = value
	}
	for i := range h.AutoFillRules {
		value, err := transform(h.AutoFillRules[i].SecretRef)
		if err != nil {
			return fmt.Errorf("process saved credentials: %w", err)
		}
		h.AutoFillRules[i].SecretRef = value
	}
	return nil
}

func sanitizeAutoFillRules(rules []model.AutoFillRule) []model.AutoFillRule {
	if rules == nil {
		return nil
	}
	out := make([]model.AutoFillRule, len(rules))
	for i, r := range rules {
		if r.SecretRef != "" {
			r.SecretRef = "[sealed]"
		}
		out[i] = r
	}
	return out
}

func summary(h model.HostConfig) model.HostSummary {
	interval := h.Prefs.MonitorIntervalMs
	if interval == 0 {
		interval = 2000
	}
	encoding := h.Prefs.Encoding
	if encoding == "" {
		encoding = "utf-8"
	}
	return model.HostSummary{
		ID:                     h.ID,
		Name:                   h.Name,
		GroupID:                h.GroupID,
		Host:                   h.Host,
		Port:                   h.Port,
		Username:               h.Auth.Username,
		AuthMethod:             h.Auth.Method,
		Note:                   h.Note,
		Favorite:               h.Favorite,
		OSHint:                 h.OSHint,
		Color:                  h.Color,
		Tags:                   slices.Clone(h.Tags),
		Bookmarks:              slices.Clone(h.Bookmarks),
		ReadOnly:               h.ReadOnly,
		IsProduction:           h.IsProduction,
		CredentialKeyID:        h.CredentialKeyID,
		IdentityID:             h.IdentityID,
		ProxyProfileID:         h.ProxyProfileID,
		TerminalThemeID:        h.TerminalThemeID,
		SudoSftp:               h.SudoSftp,
		RemoteFilenameEncoding: h.RemoteFilenameEncoding,
		UseSSHAgent:            h.UseSSHAgent,
		ForwardAgent:           h.ForwardAgent,
		ProxyCommand:           h.ProxyCommand,
		IdentitiesOnly:         h.IdentitiesOnly,
		CertificatePath:        h.CertificatePath,
		CertificateData:        h.CertificateData,
		AlgorithmPolicy:        h.AlgorithmPolicy,
		CustomKex:              slices.Clone(h.CustomKex),
		CustomCiphers:          slices.Clone(h.CustomCiphers),
		CustomMACs:             slices.Clone(h.CustomMACs),
		CustomHostKeys:         slices.Clone(h.CustomHostKeys),
		HasTOTP:                h.TOTPSecret != "",
		InteractiveOnly:        h.InteractiveOnly,
		UseSystemProxy:         h.UseSystemProxy,
		ProxyBypass:            h.ProxyBypass,
		X11Forwarding:          h.X11Forwarding,
		SeparateFileConn:       h.SeparateFileConn,
		AutoFillEnabled:        h.AutoFillEnabled,
		AutoFillRules:          sanitizeAutoFillRules(h.AutoFillRules),
		OpenFilesByDefault:     h.Prefs.OpenFilesByDefault,
		OpenMonitorByDefault:   h.Prefs.OpenMonitorByDefault,
		FollowCwd:              h.Prefs.FollowCwd,
		MonitorIntervalMs:      interval,
		Encoding:               encoding,
		JumpEnabled:            h.Jump.Enabled,
		ProxyType:              h.Proxy.Type,
		HasPassword:            h.Auth.Password != "",
		HasPrivateKey:          h.Auth.PrivateKeyPath != "" || h.Auth.PrivateKeyPem != "",
		UseCount:               h.UseCount,
		LastConnectedAt:        h.LastConnectedAt,
		CreatedAt:              h.CreatedAt,
		UpdatedAt:              h.UpdatedAt,
	}
}

// ReadOnlySnapshot reads the latest persisted groups, hosts (still encrypted), prefs, and services
// without acquiring the desktop writer lock. Used by standalone offline arcssh-mcp.
type Snapshot struct {
	Groups   []model.Group
	Hosts    []model.HostConfig
	Prefs    model.AppPrefs
	Services []model.MountedService
}

func ReadOnlySnapshot(dir string) (Snapshot, error) {
	snap := Snapshot{
		Groups:   []model.Group{},
		Hosts:    []model.HostConfig{},
		Prefs:    defaultAppPrefs(),
		Services: []model.MountedService{},
	}
	var v vault
	if err := readJSON(filepath.Join(dir, "vault.json"), &v); err != nil {
		return snap, err
	}
	if v.Groups != nil {
		snap.Groups = v.Groups
	}
	for i := range v.Hosts {
		cloneHostSlices(&v.Hosts[i])
	}
	if v.Hosts != nil {
		snap.Hosts = v.Hosts
	}
	if err := readJSON(filepath.Join(dir, "prefs.json"), &snap.Prefs); err != nil {
		return snap, err
	}
	snap.Prefs = normalizePrefs(snap.Prefs)
	services, err := readList[model.MountedService](filepath.Join(dir, "services.json"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return snap, err
	}
	if services != nil {
		snap.Services = services
	}
	return snap, nil
}

// UnsealHost decrypts a HostConfig obtained from ReadOnlySnapshot on demand.
func UnsealHost(h model.HostConfig) (model.HostConfig, error) {
	cloneHostSlices(&h)
	if err := seal(&h, crypto.UnprotectString); err != nil {
		return model.HostConfig{}, err
	}
	return h, nil
}

// HostSummaryOf builds a secret-free HostSummary from a HostConfig.
func HostSummaryOf(h model.HostConfig) model.HostSummary {
	return summary(h)
}

// SnapshotConfigHash computes the route approval binding hash for a host ID in a read-only snapshot.
func (s Snapshot) HostConfigHash(id string) (string, error) {
	byID := make(map[string]model.HostConfig, len(s.Hosts))
	for _, h := range s.Hosts {
		byID[h.ID] = h
	}
	var chain []model.HostConfig
	seen := map[string]bool{}
	for {
		if seen[id] {
			return "", fmt.Errorf("jump cycle at %q", id)
		}
		seen[id] = true
		h, ok := byID[id]
		if !ok {
			return "", fmt.Errorf("host %q not found", id)
		}
		plain, err := UnsealHost(h)
		if err != nil {
			return "", err
		}
		chain = append(chain, plain)
		if !plain.Jump.Enabled {
			break
		}
		id = plain.Jump.HostID
	}
	return ChainHash(chain)
}

// OpenReadOnly opens the data directory without acquiring the desktop writer lock.
// Mutating operations on a read-only Store fail with os.ErrClosed.
func OpenReadOnly(dir string) (*Store, error) {
	s := &Store{
		dir:      dir,
		vault:    vault{Groups: []model.Group{}, Hosts: []model.HostConfig{}},
		hostByID: make(map[string]int),
		prefs:    defaultAppPrefs(),
		services: []model.MountedService{},
		snippets: []model.Snippet{},
	}
	if err := s.ReloadReadOnly(); err != nil {
		return nil, err
	}
	return s, nil
}

// ReloadReadOnly refreshes persisted vault, prefs, and services from disk without taking the writer lock.
func (s *Store) ReloadReadOnly() error {
	nextVault := vault{Groups: []model.Group{}, Hosts: []model.HostConfig{}}
	if err := readJSON(filepath.Join(s.dir, "vault.json"), &nextVault); err != nil {
		return err
	}
	if nextVault.Groups == nil {
		nextVault.Groups = []model.Group{}
	}
	if nextVault.Hosts == nil {
		nextVault.Hosts = []model.HostConfig{}
	}
	for i := range nextVault.Hosts {
		if len(nextVault.Hosts[i].Auth.AuthOrder) == 0 {
			nextVault.Hosts[i].Auth.AuthOrder = defaultAuthOrder()
		}
	}
	nextPrefs := defaultAppPrefs()
	if err := readJSON(filepath.Join(s.dir, "prefs.json"), &nextPrefs); err != nil {
		return err
	}
	nextPrefs = normalizePrefs(nextPrefs)
	nextServices, err := readList[model.MountedService](filepath.Join(s.dir, "services.json"))
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		nextServices = []model.MountedService{}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.vault = nextVault
	s.prefs = nextPrefs
	s.services = nextServices
	s.rebuildHostIndexLocked()
	return nil
}

// HostSecrets returns decrypted non-empty secret strings (password, key passphrase, proxy password)
// for a saved host so MCP outputs and audit logs can redact them automatically.
func (s *Store) HostSecrets(hostID string) []string {
	h, err := s.GetHostForEdit(hostID)
	if err != nil {
		return nil
	}
	var out []string
	for _, candidate := range []string{h.Auth.Password, h.Auth.Passphrase, h.Proxy.Password, h.TOTPSecret} {
		if candidate != "" {
			out = append(out, candidate)
		}
	}
	for _, rule := range h.AutoFillRules {
		if rule.SecretRef != "" {
			out = append(out, rule.SecretRef)
		}
	}
	return out
}

// SnapshotStore adapts a Snapshot to the sshclient.HostStore interface for standalone offline dialing.
func (s Snapshot) GetHostForEdit(id string) (model.HostConfig, error) {
	for _, h := range s.Hosts {
		if h.ID == id {
			return UnsealHost(h)
		}
	}
	return model.HostConfig{}, fmt.Errorf("host %q not found", id)
}
