package store

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type vault struct {
	Groups []model.Group      `json:"groups"`
	Hosts  []model.HostConfig `json:"hosts"`
}

type Store struct {
	lock  *os.File
	mu    sync.RWMutex
	dir   string
	vault vault
	prefs model.AppPrefs
}

func Open(dir string) (_ *Store, err error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	lock, err := lockDir(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{lock: lock, dir: dir, vault: vault{Groups: []model.Group{}, Hosts: []model.HostConfig{}}, prefs: model.AppPrefs{
		PrivacyMask: true, FontFamily: "Consolas, 'Cascadia Mono', monospace", FontSize: 14, Scrollback: 3000,
		VisibleColumns: []string{"favorite", "os", "latency", "name", "address", "metrics", "note", "actions"},
	}}
	defer func() {
		if err != nil {
			if closeErr := s.Close(); closeErr != nil {
				err = errors.Join(err, closeErr)
			}
		}
	}()
	if err := readJSON(filepath.Join(dir, "vault.json"), &s.vault); err != nil {
		return nil, err
	}
	if err := readJSON(filepath.Join(dir, "prefs.json"), &s.prefs); err != nil {
		return nil, err
	}
	s.prefs = normalizePrefs(s.prefs)
	if err := s.initLists(); err != nil {
		return nil, err
	}
	return s, nil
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

func (s *Store) change(fn func(*vault) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lock == nil {
		return os.ErrClosed
	}
	next := vault{Groups: slices.Clone(s.vault.Groups), Hosts: slices.Clone(s.vault.Hosts)}
	if err := fn(&next); err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(s.dir, "vault.json"), next); err != nil {
		return err
	}
	s.vault = next
	return nil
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
	prefs := s.prefs
	prefs.VisibleColumns = append([]string{}, prefs.VisibleColumns...)
	return model.HostListPayload{Groups: groups, Hosts: hosts, Prefs: prefs}
}

func normalizePrefs(p model.AppPrefs) model.AppPrefs {
	if p.Theme == "" {
		p.Theme = "obsidian"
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
	p.TerminalLineHeight = max(1.0, min(1.8, p.TerminalLineHeight))
	switch p.TerminalCursorStyle {
	case "underline", "bar":
	default:
		p.TerminalCursorStyle = "block"
	}
	if p.MaxEditFileSizeMB == 0 {
		p.MaxEditFileSizeMB = 5
	}
	p.MaxEditFileSizeMB = max(1, min(model.MaxEditFileSizeMB, p.MaxEditFileSizeMB))
	return p
}

func (s *Store) AppPrefs() model.AppPrefs {
	s.mu.RLock()
	defer s.mu.RUnlock()
	p := s.prefs
	p.VisibleColumns = slices.Clone(p.VisibleColumns)
	return p
}

func (s *Store) SaveAppPrefs(prefs model.AppPrefs) error {
	prefs = normalizePrefs(prefs)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lock == nil {
		return os.ErrClosed
	}
	if err := writeJSON(filepath.Join(s.dir, "prefs.json"), prefs); err != nil {
		return err
	}
	prefs.VisibleColumns = slices.Clone(prefs.VisibleColumns)
	s.prefs = prefs
	return nil
}

func (s *Store) SaveGroup(g model.Group) (model.Group, error) {
	err := s.change(func(v *vault) error {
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
	return s.change(func(v *vault) error {
		index := slices.IndexFunc(v.Groups, func(g model.Group) bool { return g.ID == id })
		if index < 0 {
			return fmt.Errorf("group %q not found", id)
		}
		v.Groups = slices.Delete(v.Groups, index, index+1)
		for i := range v.Hosts {
			if v.Hosts[i].GroupID == id {
				v.Hosts[i].GroupID = ""
				v.Hosts[i].UpdatedAt = time.Now().UnixMilli()
			}
		}
		return nil
	})
}

func (s *Store) SaveHost(h model.HostConfig) (model.HostSummary, error) {
	h.Auth.AuthOrder = append([]string{}, h.Auth.AuthOrder...)
	h.Prefs.InitCommands = append([]string{}, h.Prefs.InitCommands...)
	if err := seal(&h, crypto.ProtectString); err != nil {
		return model.HostSummary{}, err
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

func hostIndex(hosts []model.HostConfig, id string) (int, error) {
	i := slices.IndexFunc(hosts, func(h model.HostConfig) bool { return h.ID == id })
	if i < 0 {
		return i, fmt.Errorf("host %q not found", id)
	}
	return i, nil
}

func (s *Store) host(id string) (model.HostConfig, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	i, err := hostIndex(s.vault.Hosts, id)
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
	if err := seal(&h, crypto.UnprotectString); err != nil {
		return model.HostConfig{}, err
	}
	h.Auth.AuthOrder = append([]string{}, h.Auth.AuthOrder...)
	h.Prefs.InitCommands = append([]string{}, h.Prefs.InitCommands...)
	return h, nil
}

func (s *Store) DeleteHost(id string) error {
	return s.change(func(v *vault) error {
		i, err := hostIndex(v.Hosts, id)
		if err != nil {
			return err
		}
		v.Hosts = slices.Delete(v.Hosts, i, i+1)
		return nil
	})
}

func (s *Store) DuplicateHost(id string) (model.HostSummary, error) {
	var h model.HostConfig
	err := s.change(func(v *vault) error {
		i, err := hostIndex(v.Hosts, id)
		if err != nil {
			return err
		}
		h = v.Hosts[i]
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

func (s *Store) RecordUsage(id string) error {
	return s.updateHost(id, func(h *model.HostConfig) {
		h.UseCount++
		h.LastConnectedAt = time.Now().UnixMilli()
	})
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
	// Single-quoted PowerShell arguments escape quote characters by doubling them.
	quoted := strings.NewReplacer("'", "''", "‘", "‘‘", "’", "’’").Replace(value)
	return "'" + quoted + "'"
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
		index, err := hostIndex(s.vault.Hosts, id)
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
	for _, secret := range []*string{&h.Auth.Password, &h.Auth.PrivateKeyPem, &h.Auth.Passphrase, &h.Proxy.Password} {
		value, err := transform(*secret)
		if err != nil {
			return fmt.Errorf("process saved credentials: %w", err)
		}
		*secret = value
	}
	return nil
}

func summary(h model.HostConfig) model.HostSummary {
	return model.HostSummary{
		ID: h.ID, Name: h.Name, GroupID: h.GroupID, Host: h.Host, Port: h.Port, Username: h.Auth.Username, AuthMethod: h.Auth.Method,
		Note: h.Note, Favorite: h.Favorite, OSHint: h.OSHint, JumpEnabled: h.Jump.Enabled, ProxyType: h.Proxy.Type,
		HasPassword: h.Auth.Password != "", HasPrivateKey: h.Auth.PrivateKeyPath != "" || h.Auth.PrivateKeyPem != "",
		UseCount: h.UseCount, LastConnectedAt: h.LastConnectedAt, CreatedAt: h.CreatedAt, UpdatedAt: h.UpdatedAt,
	}
}
