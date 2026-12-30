package store

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	syncpkg "arcssh/internal/sync"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	keychainFileName   = "keychain.json"
	tunnelsFileName    = "tunnels.json"
	syncConfigFileName = "sync.json"
	tombstonesFileName = "tombstones.json"
)

type persistedKeychain struct {
	Keys          []model.CredentialKey `json:"keys"`
	Identities    []model.Identity      `json:"identities"`
	ProxyProfiles []model.ProxyProfile  `json:"proxyProfiles"`
}

func (s *Store) initVaultExtensions() error {
	var kc persistedKeychain
	if err := s.readObjectFile(filepath.Join(s.dir, keychainFileName), &kc, map[string]any{
		"keys":          model.CredentialKey{},
		"identities":    model.Identity{},
		"proxyProfiles": model.ProxyProfile{},
	}); err != nil {
		return err
	}
	if kc.Keys == nil {
		kc.Keys = []model.CredentialKey{}
	}
	if kc.Identities == nil {
		kc.Identities = []model.Identity{}
	}
	if kc.ProxyProfiles == nil {
		kc.ProxyProfiles = []model.ProxyProfile{}
	}
	s.keys = kc.Keys
	s.identities = kc.Identities
	s.proxyProfiles = kc.ProxyProfiles

	tunnels, envTun, err := readListManaged[model.TunnelRule](s, filepath.Join(s.dir, tunnelsFileName))
	if errors.Is(err, os.ErrNotExist) {
		tunnels = []model.TunnelRule{}
	} else if err != nil {
		return err
	}
	if s.listEnveloped == nil {
		s.listEnveloped = make(map[string]bool)
	}
	s.listEnveloped[tunnelsFileName] = envTun
	s.tunnels = tunnels

	s.syncConfig = model.SyncConfig{Provider: "none", IntervalSec: 300}
	if err := s.readObjectFile(filepath.Join(s.dir, syncConfigFileName), &s.syncConfig, nil); err != nil {
		return err
	}
	if s.syncConfig.Provider == "" {
		s.syncConfig.Provider = "none"
	}

	// 先查完各文件的格式，避免给需要新版程序打开的只读库补写标记。
	s.tombstones = make(map[string]int64)
	s.tombUnread = !s.readTombstonesLocked()
	now := time.Now().UnixMilli()
	pruned := syncpkg.PruneTombstoneMap(s.tombstones, now, syncpkg.DefaultTombstoneRetention)
	syncpkg.PruneTombstoneMap(s.vault.PendingDeletes, now, syncpkg.DefaultTombstoneRetention)
	for key, deletedAt := range s.vault.PendingDeletes {
		if s.tombstones[key] >= deletedAt {
			delete(s.vault.PendingDeletes, key)
			continue
		}
		s.tombstones[key] = deletedAt
	}
	if !s.tombUnread && (pruned > 0 || len(s.vault.PendingDeletes) > 0) {
		s.saveTombstonesLocked()
	}
	return nil
}

func (s *Store) saveKeychainLocked(keys []model.CredentialKey, ids []model.Identity, proxies []model.ProxyProfile) error {
	return s.writeObjectFileLocked(filepath.Join(s.dir, keychainFileName), persistedKeychain{
		Keys:          keys,
		Identities:    ids,
		ProxyProfiles: proxies,
	}, []string{"keys", "identities", "proxyProfiles"})
}

func (s *Store) readTombstonesLocked() bool {
	path := filepath.Join(s.dir, tombstonesFileName)
	data, err := os.ReadFile(path)
	if err != nil {
		return errors.Is(err, os.ErrNotExist)
	}
	var disk map[string]int64
	if err := json.Unmarshal(data, &disk); err != nil {
		if s.checkWritableLocked() != nil {
			return false
		}
		kept, err := quarantineCorruptFile(path)
		if err != nil {
			return false
		}
		if kept != "" {
			s.keptCorrupt = append(s.keptCorrupt, kept)
		}
		return true
	}
	if len(s.tombstones) == 0 && disk != nil {
		s.tombstones = disk
		return true
	}
	for key, ts := range disk {
		if existing, ok := s.tombstones[key]; !ok || ts > existing {
			s.tombstones[key] = ts
		}
	}
	return true
}

func (s *Store) saveTombstonesLocked() {
	if s.checkWritableLocked() != nil {
		return
	}
	// 打开时副文件不可读，恢复后须先合入原记录，不能以本次删除覆盖此前各类标记。
	if s.tombUnread {
		if !s.readTombstonesLocked() {
			return
		}
		s.tombUnread = false
		syncpkg.PruneTombstoneMap(s.tombstones, time.Now().UnixMilli(), syncpkg.DefaultTombstoneRetention)
	}
	if err := writeJSON(filepath.Join(s.dir, tombstonesFileName), s.tombstones); err == nil {
		// 下次正常保存主库时清除恢复字段，无需为确认回执再写一次整库。
		s.vault.PendingDeletes = nil
	}
}

func (s *Store) recordTombstoneLocked(kind, id string) {
	if id == "" || s.formatReadOnly {
		return
	}
	s.tombstones[kind+":"+id] = time.Now().UnixMilli()
	s.saveTombstonesLocked()
}

// ----------------------------------------------------------------------------
// 1. 独立钥匙串（CredentialKey / Identity / ProxyProfile），全部敏感字段 AES-256-GCM 加密
// ----------------------------------------------------------------------------

func sanitizeKeyView(k model.CredentialKey) model.CredentialKey {
	// Never expose raw private key / passphrase in list responses; keep boolean-like presence marker.
	if k.PrivateKeyRef != "" {
		k.PrivateKeyRef = "[sealed]"
	}
	if k.PassphraseRef != "" {
		k.PassphraseRef = "[sealed]"
	}
	return k
}

func sanitizeIdentityView(id model.Identity) model.Identity {
	if id.PasswordRef != "" {
		id.PasswordRef = "[sealed]"
	}
	return id
}

func sanitizeProxyView(p model.ProxyProfile) model.ProxyProfile {
	if p.PasswordRef != "" {
		p.PasswordRef = "[sealed]"
	}
	return p
}

func (s *Store) ListCredentialKeys() []model.CredentialKey {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.CredentialKey, len(s.keys))
	for i, k := range s.keys {
		out[i] = sanitizeKeyView(k)
	}
	return out
}

// SaveCredentialKey encrypts PrivateKeyRef and PassphraseRef before persisting.
// If updating an existing key and PrivateKeyRef/PassphraseRef is "" or "[sealed]",
// the existing encrypted ciphertext is preserved.
func (s *Store) SaveCredentialKey(k model.CredentialKey) (model.CredentialKey, error) {
	k.Name = strings.TrimSpace(k.Name)
	if k.Name == "" {
		return model.CredentialKey{}, errors.New("key name is required")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return model.CredentialKey{}, err
	}

	var prev *model.CredentialKey
	for i := range s.keys {
		if s.keys[i].ID == k.ID && k.ID != "" {
			prev = &s.keys[i]
			break
		}
	}

	if k.PrivateKeyRef == "" || k.PrivateKeyRef == "[sealed]" {
		if prev != nil {
			k.PrivateKeyRef = prev.PrivateKeyRef
		} else {
			return model.CredentialKey{}, errors.New("private key content is required")
		}
	} else {
		enc, err := crypto.ProtectString(k.PrivateKeyRef)
		if err != nil {
			return model.CredentialKey{}, fmt.Errorf("encrypt private key: %w", err)
		}
		k.PrivateKeyRef = enc
	}

	if k.PassphraseRef == "[sealed]" && prev != nil {
		k.PassphraseRef = prev.PassphraseRef
	} else if k.PassphraseRef != "" {
		enc, err := crypto.ProtectString(k.PassphraseRef)
		if err != nil {
			return model.CredentialKey{}, fmt.Errorf("encrypt key passphrase: %w", err)
		}
		k.PassphraseRef = enc
	}

	now := time.Now().UnixMilli()
	k.UpdatedAt = now
	next := slices.Clone(s.keys)
	if k.ID == "" {
		k.ID = uuid.NewString()
		k.CreatedAt = now
		next = append(next, k)
	} else if prev != nil {
		k.CreatedAt = prev.CreatedAt
		for i := range next {
			if next[i].ID == k.ID {
				next[i] = k
				break
			}
		}
	} else {
		k.CreatedAt = now
		next = append(next, k)
	}

	if err := s.saveKeychainLocked(next, s.identities, s.proxyProfiles); err != nil {
		return model.CredentialKey{}, err
	}
	s.keys = next
	return sanitizeKeyView(k), nil
}

// GetCredentialKeyDecrypted returns a single CredentialKey with decrypted private key & passphrase.
func (s *Store) GetCredentialKeyDecrypted(id string) (model.CredentialKey, error) {
	s.mu.RLock()
	var found *model.CredentialKey
	for i := range s.keys {
		if s.keys[i].ID == id {
			c := s.keys[i]
			found = &c
			break
		}
	}
	s.mu.RUnlock()
	if found == nil {
		return model.CredentialKey{}, fmt.Errorf("credential key %q not found", id)
	}
	if found.PrivateKeyRef != "" {
		plain, err := crypto.UnprotectString(found.PrivateKeyRef)
		if err != nil {
			return model.CredentialKey{}, fmt.Errorf("decrypt private key: %w", err)
		}
		found.PrivateKeyRef = plain
	}
	if found.PassphraseRef != "" {
		plain, err := crypto.UnprotectString(found.PassphraseRef)
		if err != nil {
			return model.CredentialKey{}, fmt.Errorf("decrypt key passphrase: %w", err)
		}
		found.PassphraseRef = plain
	}
	return *found, nil
}

func (s *Store) DeleteCredentialKey(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	idx := slices.IndexFunc(s.keys, func(k model.CredentialKey) bool { return k.ID == id })
	if idx < 0 {
		return fmt.Errorf("credential key %q not found", id)
	}
	next := slices.Delete(slices.Clone(s.keys), idx, idx+1)
	if err := s.saveKeychainLocked(next, s.identities, s.proxyProfiles); err != nil {
		return err
	}
	s.keys = next
	s.recordTombstoneLocked("key", id)
	return nil
}

func (s *Store) ListIdentities() []model.Identity {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.Identity, len(s.identities))
	for i, item := range s.identities {
		out[i] = sanitizeIdentityView(item)
	}
	return out
}

func (s *Store) SaveIdentity(item model.Identity) (model.Identity, error) {
	item.Name = strings.TrimSpace(item.Name)
	item.Username = strings.TrimSpace(item.Username)
	if item.Name == "" || item.Username == "" {
		return model.Identity{}, errors.New("identity name and username are required")
	}
	if item.AuthType == "" {
		if item.KeyID != "" {
			item.AuthType = "key"
		} else {
			item.AuthType = "password"
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return model.Identity{}, err
	}

	var prev *model.Identity
	for i := range s.identities {
		if s.identities[i].ID == item.ID && item.ID != "" {
			prev = &s.identities[i]
			break
		}
	}

	if item.PasswordRef == "[sealed]" && prev != nil {
		item.PasswordRef = prev.PasswordRef
	} else if item.PasswordRef != "" {
		enc, err := crypto.ProtectString(item.PasswordRef)
		if err != nil {
			return model.Identity{}, fmt.Errorf("encrypt identity password: %w", err)
		}
		item.PasswordRef = enc
	}

	now := time.Now().UnixMilli()
	item.UpdatedAt = now
	next := slices.Clone(s.identities)
	if item.ID == "" {
		item.ID = uuid.NewString()
		item.CreatedAt = now
		next = append(next, item)
	} else if prev != nil {
		item.CreatedAt = prev.CreatedAt
		for i := range next {
			if next[i].ID == item.ID {
				next[i] = item
				break
			}
		}
	} else {
		item.CreatedAt = now
		next = append(next, item)
	}

	if err := s.saveKeychainLocked(s.keys, next, s.proxyProfiles); err != nil {
		return model.Identity{}, err
	}
	s.identities = next
	return sanitizeIdentityView(item), nil
}

func (s *Store) DeleteIdentity(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	idx := slices.IndexFunc(s.identities, func(v model.Identity) bool { return v.ID == id })
	if idx < 0 {
		return fmt.Errorf("identity %q not found", id)
	}
	next := slices.Delete(slices.Clone(s.identities), idx, idx+1)
	if err := s.saveKeychainLocked(s.keys, next, s.proxyProfiles); err != nil {
		return err
	}
	s.identities = next
	s.recordTombstoneLocked("identity", id)
	return nil
}

func (s *Store) ListProxyProfiles() []model.ProxyProfile {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.ProxyProfile, len(s.proxyProfiles))
	for i, item := range s.proxyProfiles {
		out[i] = sanitizeProxyView(item)
	}
	return out
}

func (s *Store) SaveProxyProfile(item model.ProxyProfile) (model.ProxyProfile, error) {
	item.Name = strings.TrimSpace(item.Name)
	item.Type = strings.ToLower(strings.TrimSpace(item.Type))
	if item.Name == "" || item.Type == "" {
		return model.ProxyProfile{}, errors.New("proxy profile name and type are required")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return model.ProxyProfile{}, err
	}

	var prev *model.ProxyProfile
	for i := range s.proxyProfiles {
		if s.proxyProfiles[i].ID == item.ID && item.ID != "" {
			prev = &s.proxyProfiles[i]
			break
		}
	}
	if item.PasswordRef == "[sealed]" && prev != nil {
		item.PasswordRef = prev.PasswordRef
	} else if item.PasswordRef != "" {
		enc, err := crypto.ProtectString(item.PasswordRef)
		if err != nil {
			return model.ProxyProfile{}, fmt.Errorf("encrypt proxy password: %w", err)
		}
		item.PasswordRef = enc
	}

	now := time.Now().UnixMilli()
	item.UpdatedAt = now
	next := slices.Clone(s.proxyProfiles)
	if item.ID == "" {
		item.ID = uuid.NewString()
		item.CreatedAt = now
		next = append(next, item)
	} else if prev != nil {
		item.CreatedAt = prev.CreatedAt
		for i := range next {
			if next[i].ID == item.ID {
				next[i] = item
				break
			}
		}
	} else {
		item.CreatedAt = now
		next = append(next, item)
	}

	if err := s.saveKeychainLocked(s.keys, s.identities, next); err != nil {
		return model.ProxyProfile{}, err
	}
	s.proxyProfiles = next
	return sanitizeProxyView(item), nil
}

func (s *Store) DeleteProxyProfile(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	idx := slices.IndexFunc(s.proxyProfiles, func(v model.ProxyProfile) bool { return v.ID == id })
	if idx < 0 {
		return fmt.Errorf("proxy profile %q not found", id)
	}
	next := slices.Delete(slices.Clone(s.proxyProfiles), idx, idx+1)
	if err := s.saveKeychainLocked(s.keys, s.identities, next); err != nil {
		return err
	}
	s.proxyProfiles = next
	s.recordTombstoneLocked("proxy", id)
	return nil
}

// ----------------------------------------------------------------------------
// 2. 分组默认继承计算与钥匙串/身份/代理档案展开（兼容旧主机内嵌凭据）
// ----------------------------------------------------------------------------

// ResolveHostForConnect returns a decrypted HostConfig with ancestor Group.Defaults,
// Identity, CredentialKey, and ProxyProfile resolved into concrete dialer fields.
func (s *Store) ResolveHostForConnect(id string) (model.HostConfig, error) {
	h, err := s.GetHostForEdit(id)
	if err != nil {
		return model.HostConfig{}, err
	}
	return s.ResolveHostConfig(h)
}

// 按离主机最近的分组优先。批量移动时整批只需计算一次目标组的祖先。
func hostGroupChain(groups []model.Group, id string) []*model.Group {
	if id == "" {
		return nil
	}
	byID := make(map[string]*model.Group, len(groups))
	for i := range groups {
		byID[groups[i].ID] = &groups[i]
	}
	var chain []*model.Group
	for id != "" {
		g := byID[id]
		if g == nil {
			break
		}
		chain = append(chain, g)
		delete(byID, id) // 旧库即使含环也只访问每组一次。
		id = g.ParentID
	}
	return chain
}

func applyHostGroupDefaults(h *model.HostConfig, chain []*model.Group) {
	for _, g := range chain {
		d := g.Defaults
		if d == nil {
			continue
		}
		if h.Auth.Username == "" && d.Username != "" {
			h.Auth.Username = d.Username
		}
		if h.Port == 0 && d.Port > 0 {
			h.Port = d.Port
		}
		if h.IdentityID == "" && d.IdentityID != "" {
			h.IdentityID = d.IdentityID
		}
		if h.ProxyProfileID == "" && d.ProxyProfileID != "" && (h.Proxy.Type == "" || h.Proxy.Type == "none") && h.ProxyCommand == "" {
			h.ProxyProfileID = d.ProxyProfileID
		}
		if !h.Jump.Enabled && d.JumpHostID != "" && d.JumpHostID != h.ID {
			h.Jump = model.JumpConfig{Enabled: true, HostID: d.JumpHostID}
		}
	}
}

func applyIdentityLogin(h *model.HostConfig, ident *model.Identity) {
	if ident.Username != "" {
		h.Auth.Username = ident.Username
	}
	if ident.AuthType != "" {
		h.Auth.Method = ident.AuthType
	}
}

// ResolveHostConfig applies Group.Defaults inheritance and resolves IdentityID,
// CredentialKeyID, and ProxyProfileID on an already-decrypted HostConfig.
func (s *Store) ResolveHostConfig(h model.HostConfig) (model.HostConfig, error) {
	s.mu.RLock()
	groups := slices.Clone(s.vault.Groups)
	keys := slices.Clone(s.keys)
	identities := slices.Clone(s.identities)
	proxies := slices.Clone(s.proxyProfiles)
	s.mu.RUnlock()

	applyHostGroupDefaults(&h, hostGroupChain(groups, h.GroupID))

	// 2. Resolve Identity (username + password or linked key).
	if h.IdentityID != "" {
		for _, ident := range identities {
			if ident.ID != h.IdentityID {
				continue
			}
			applyIdentityLogin(&h, &ident)
			if ident.PasswordRef != "" && h.Auth.Password == "" {
				plain, err := crypto.UnprotectString(ident.PasswordRef)
				if err != nil {
					return h, fmt.Errorf("decrypt identity %q password: %w", ident.Name, err)
				}
				h.Auth.Password = plain
			}
			if ident.KeyID != "" && h.CredentialKeyID == "" {
				h.CredentialKeyID = ident.KeyID
			}
			break
		}
	}

	// 3. Resolve CredentialKey (PEM private key + passphrase).
	if h.CredentialKeyID != "" {
		for _, k := range keys {
			if k.ID != h.CredentialKeyID {
				continue
			}
			if k.PrivateKeyRef != "" {
				plainKey, err := crypto.UnprotectString(k.PrivateKeyRef)
				if err != nil {
					return h, fmt.Errorf("decrypt credential key %q: %w", k.Name, err)
				}
				h.Auth.PrivateKeyPem = plainKey
				h.Auth.Method = "key"
			}
			if k.PassphraseRef != "" {
				plainPass, err := crypto.UnprotectString(k.PassphraseRef)
				if err != nil {
					return h, fmt.Errorf("decrypt credential key %q passphrase: %w", k.Name, err)
				}
				h.Auth.Passphrase = plainPass
			}
			break
		}
	}

	// 4. Resolve ProxyProfile.
	if h.ProxyProfileID != "" {
		for _, p := range proxies {
			if p.ID != h.ProxyProfileID {
				continue
			}
			if p.Type == "command" {
				if p.Command != "" {
					h.ProxyCommand = p.Command
				}
			} else if p.Type != "" && p.Type != "none" {
				var proxyPass string
				if p.PasswordRef != "" {
					plain, err := crypto.UnprotectString(p.PasswordRef)
					if err != nil {
						return h, fmt.Errorf("decrypt proxy profile %q password: %w", p.Name, err)
					}
					proxyPass = plain
				}
				h.Proxy = model.ProxyConfig{
					Type:     p.Type,
					Host:     p.Host,
					Port:     p.Port,
					Username: p.Username,
					Password: proxyPass,
				}
			}
			break
		}
	}

	if h.Port == 0 {
		h.Port = 22
	}
	return h, nil
}

// ----------------------------------------------------------------------------
// 3. 端口转发规则持久化（TunnelRule）
// ----------------------------------------------------------------------------

func (s *Store) ListTunnelRules() []model.TunnelRule {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return slices.Clone(s.tunnels)
}

func (s *Store) SaveTunnelRule(r model.TunnelRule) (model.TunnelRule, error) {
	r.Name = strings.TrimSpace(r.Name)
	r.Type = strings.ToLower(strings.TrimSpace(r.Type))
	if r.HostID == "" {
		return model.TunnelRule{}, errors.New("tunnel hostId is required")
	}
	if r.Name == "" {
		r.Name = fmt.Sprintf("%s:%d", r.Type, r.LocalPort)
	}
	if r.LocalHost == "" {
		r.LocalHost = "127.0.0.1"
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return model.TunnelRule{}, err
	}

	now := time.Now().UnixMilli()
	r.UpdatedAt = now
	next := slices.Clone(s.tunnels)
	if r.ID == "" {
		r.ID = uuid.NewString()
		r.CreatedAt = now
		next = append(next, r)
	} else {
		found := false
		for i, old := range next {
			if old.ID == r.ID {
				r.CreatedAt = old.CreatedAt
				next[i] = r
				found = true
				break
			}
		}
		if !found {
			r.CreatedAt = now
			next = append(next, r)
		}
	}
	if err := s.writeListFileLocked(filepath.Join(s.dir, tunnelsFileName), next); err != nil {
		return model.TunnelRule{}, err
	}
	s.tunnels = next
	return r, nil
}

func (s *Store) DeleteTunnelRule(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	idx := slices.IndexFunc(s.tunnels, func(r model.TunnelRule) bool { return r.ID == id })
	if idx < 0 {
		return fmt.Errorf("tunnel rule %q not found", id)
	}
	next := slices.Delete(slices.Clone(s.tunnels), idx, idx+1)
	if err := s.writeListFileLocked(filepath.Join(s.dir, tunnelsFileName), next); err != nil {
		return err
	}
	s.tunnels = next
	s.recordTombstoneLocked("tunnel", id)
	return nil
}

// ----------------------------------------------------------------------------
// 4. 云同步配置持久化（Token 始终加密存储，绝不明文落盘）
// ----------------------------------------------------------------------------

// SyncConfig returns a UI-safe SyncConfig where TokenRef is redacted to "[sealed]" if present.
func (s *Store) SyncConfig() model.SyncConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cfg := s.syncConfig
	if cfg.TokenRef != "" {
		cfg.TokenRef = "[sealed]"
	}
	return cfg
}

// SyncConfigDecrypted returns SyncConfig along with its decrypted token/secret for backend use.
func (s *Store) SyncConfigDecrypted() (model.SyncConfig, string, error) {
	s.mu.RLock()
	cfg := s.syncConfig
	s.mu.RUnlock()
	if cfg.TokenRef == "" {
		return cfg, "", nil
	}
	plain, err := crypto.UnprotectString(cfg.TokenRef)
	if err != nil {
		return cfg, "", fmt.Errorf("decrypt sync token: %w", err)
	}
	return cfg, plain, nil
}

// SaveSyncConfig encrypts TokenRef (preserving existing secret when "[sealed]") and writes sync.json.
func (s *Store) SaveSyncConfig(cfg model.SyncConfig) (model.SyncConfig, error) {
	if cfg.Provider == "" {
		cfg.Provider = "none"
	}
	if cfg.IntervalSec < 0 {
		cfg.IntervalSec = 300
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return model.SyncConfig{}, err
	}

	if cfg.TokenRef == "[sealed]" {
		cfg.TokenRef = s.syncConfig.TokenRef
	} else if cfg.TokenRef != "" {
		enc, err := crypto.ProtectString(cfg.TokenRef)
		if err != nil {
			return model.SyncConfig{}, fmt.Errorf("encrypt sync token: %w", err)
		}
		cfg.TokenRef = enc
	}

	if err := s.writeObjectFileLocked(filepath.Join(s.dir, syncConfigFileName), cfg, nil); err != nil {
		return model.SyncConfig{}, err
	}
	s.syncConfig = cfg
	view := cfg
	if view.TokenRef != "" {
		view.TokenRef = "[sealed]"
	}
	return view, nil
}

// UpdateSyncMetadata persists GistID and LastSyncAt without altering credentials.
func (s *Store) UpdateSyncMetadata(gistID string, lastSyncAt int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	next := s.syncConfig
	if gistID != "" {
		next.GistID = gistID
	}
	if lastSyncAt > 0 {
		next.LastSyncAt = lastSyncAt
	}
	if err := s.writeObjectFileLocked(filepath.Join(s.dir, syncConfigFileName), next, nil); err != nil {
		return err
	}
	s.syncConfig = next
	return nil
}

// ----------------------------------------------------------------------------
// 5. 实现 sync.SnapshotSource：全量导出解封快照 / 全量加密落盘恢复
// ----------------------------------------------------------------------------

func (s *Store) ExportSyncSnapshot() (syncpkg.VaultSnapshot, error) {
	s.mu.RLock()
	groups := slices.Clone(s.vault.Groups)
	hosts := slices.Clone(s.vault.Hosts)
	keys := slices.Clone(s.keys)
	ids := slices.Clone(s.identities)
	proxies := slices.Clone(s.proxyProfiles)
	snippets := slices.Clone(s.snippets)
	services := slices.Clone(s.services)
	tunnels := slices.Clone(s.tunnels)
	deleted := make(map[string]int64, len(s.tombstones))
	for k, v := range s.tombstones {
		deleted[k] = v
	}
	syncpkg.PruneTombstoneMap(deleted, time.Now().UnixMilli(), syncpkg.DefaultTombstoneRetention)
	s.mu.RUnlock()

	plainHosts := make([]model.HostConfig, len(hosts))
	for i, h := range hosts {
		cloneHostSlices(&h)
		if err := seal(&h, crypto.UnprotectString); err != nil {
			return syncpkg.VaultSnapshot{}, err
		}
		plainHosts[i] = h
	}
	plainKeys := make([]model.CredentialKey, len(keys))
	for i, k := range keys {
		if k.PrivateKeyRef != "" {
			v, err := crypto.UnprotectString(k.PrivateKeyRef)
			if err != nil {
				return syncpkg.VaultSnapshot{}, err
			}
			k.PrivateKeyRef = v
		}
		if k.PassphraseRef != "" {
			v, err := crypto.UnprotectString(k.PassphraseRef)
			if err != nil {
				return syncpkg.VaultSnapshot{}, err
			}
			k.PassphraseRef = v
		}
		plainKeys[i] = k
	}
	plainIDs := make([]model.Identity, len(ids))
	for i, item := range ids {
		if item.PasswordRef != "" {
			v, err := crypto.UnprotectString(item.PasswordRef)
			if err != nil {
				return syncpkg.VaultSnapshot{}, err
			}
			item.PasswordRef = v
		}
		plainIDs[i] = item
	}
	plainProxies := make([]model.ProxyProfile, len(proxies))
	for i, item := range proxies {
		if item.PasswordRef != "" {
			v, err := crypto.UnprotectString(item.PasswordRef)
			if err != nil {
				return syncpkg.VaultSnapshot{}, err
			}
			item.PasswordRef = v
		}
		plainProxies[i] = item
	}

	return syncpkg.VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     time.Now().UnixMilli(),
		Groups:        groups,
		Hosts:         plainHosts,
		Keys:          plainKeys,
		Identities:    plainIDs,
		ProxyProfiles: plainProxies,
		Snippets:      snippets,
		Services:      services,
		Tunnels:       tunnels,
		Deleted:       deleted,
	}, nil
}

func (s *Store) ApplySyncSnapshot(snap syncpkg.VaultSnapshot) error {
	sealedHosts := make([]model.HostConfig, len(snap.Hosts))
	for i, h := range snap.Hosts {
		cloneHostSlices(&h)
		if err := seal(&h, crypto.ProtectString); err != nil {
			return err
		}
		sealedHosts[i] = h
	}
	sealedKeys := make([]model.CredentialKey, len(snap.Keys))
	for i, k := range snap.Keys {
		if k.PrivateKeyRef != "" {
			v, err := crypto.ProtectString(k.PrivateKeyRef)
			if err != nil {
				return err
			}
			k.PrivateKeyRef = v
		}
		if k.PassphraseRef != "" {
			v, err := crypto.ProtectString(k.PassphraseRef)
			if err != nil {
				return err
			}
			k.PassphraseRef = v
		}
		sealedKeys[i] = k
	}
	sealedIDs := make([]model.Identity, len(snap.Identities))
	for i, item := range snap.Identities {
		if item.PasswordRef != "" {
			v, err := crypto.ProtectString(item.PasswordRef)
			if err != nil {
				return err
			}
			item.PasswordRef = v
		}
		sealedIDs[i] = item
	}
	sealedProxies := make([]model.ProxyProfile, len(snap.ProxyProfiles))
	for i, item := range snap.ProxyProfiles {
		if item.PasswordRef != "" {
			v, err := crypto.ProtectString(item.PasswordRef)
			if err != nil {
				return err
			}
			item.PasswordRef = v
		}
		sealedProxies[i] = item
	}

	groups := slices.Clone(snap.Groups)
	if groups == nil {
		groups = []model.Group{}
	}
	snippets := slices.Clone(snap.Snippets)
	if snippets == nil {
		snippets = []model.Snippet{}
	}
	services := slices.Clone(snap.Services)
	if services == nil {
		services = []model.MountedService{}
	}
	tunnels := slices.Clone(snap.Tunnels)
	if tunnels == nil {
		tunnels = []model.TunnelRule{}
	}
	deleted := make(map[string]int64, len(snap.Deleted))
	for k, v := range snap.Deleted {
		deleted[k] = v
	}
	syncpkg.PruneTombstoneMap(deleted, time.Now().UnixMilli(), syncpkg.DefaultTombstoneRetention)

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}

	nextVault := vault{Groups: groups, Hosts: sealedHosts}
	for key, ts := range deleted {
		if s.tombstones[key] == ts && s.vault.PendingDeletes[key] == 0 {
			continue
		}
		if strings.HasPrefix(key, "host:") || strings.HasPrefix(key, "group:") {
			if nextVault.PendingDeletes == nil {
				nextVault.PendingDeletes = make(map[string]int64)
			}
			nextVault.PendingDeletes[key] = ts
		}
	}
	if err := s.writeObjectFileLocked(filepath.Join(s.dir, "vault.json"), nextVault, []string{"groups", "hosts"}); err != nil {
		return err
	}
	if err := s.saveKeychainLocked(sealedKeys, sealedIDs, sealedProxies); err != nil {
		return err
	}
	if err := s.writeListFileLocked(filepath.Join(s.dir, "snippets.json"), snippets); err != nil {
		return err
	}
	if err := s.writeListFileLocked(filepath.Join(s.dir, "services.json"), services); err != nil {
		return err
	}
	if err := s.writeListFileLocked(filepath.Join(s.dir, tunnelsFileName), tunnels); err != nil {
		return err
	}
	s.vault = nextVault
	s.keys = sealedKeys
	s.identities = sealedIDs
	s.proxyProfiles = sealedProxies
	s.snippets = snippets
	s.services = services
	s.tunnels = tunnels
	s.tombstones = deleted
	s.saveTombstonesLocked()
	s.dirtyVault = false
	s.cancelFlushTimerLocked()
	s.rebuildHostIndexLocked()
	return nil
}

// ResetLostMasterKeyAndSecrets explicitly resets the unreadable master key and
// clears orphaned ciphertext fields after archiving the unrecoverable raw files.
// It must only be called following explicit user confirmation on crypto.ErrKeyLost.
func (s *Store) ResetLostMasterKeyAndSecrets() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}

	// Archive raw encrypted files before clearing secrets so nothing is silently lost.
	backupDir := filepath.Join(s.dir, "backups")
	if err := os.MkdirAll(backupDir, 0700); err == nil {
		stamp := time.Now().UTC().Format("20060102-150405.000")
		archive := make(map[string]json.RawMessage)
		for _, fname := range []string{"vault.json", keychainFileName, syncConfigFileName} {
			if raw, err := os.ReadFile(filepath.Join(s.dir, fname)); err == nil && json.Valid(raw) {
				archive[fname] = raw
			}
		}
		if len(archive) > 0 {
			if encoded, err := json.MarshalIndent(archive, "", "  "); err == nil {
				_ = WriteAtomic(filepath.Join(backupDir, "lost-key-archive-"+stamp+".json"), encoded)
			}
		}
	}

	nextHosts := slices.Clone(s.vault.Hosts)
	for i := range nextHosts {
		nextHosts[i].Auth.Password = ""
		nextHosts[i].Auth.PrivateKeyPem = ""
		nextHosts[i].Auth.Passphrase = ""
		nextHosts[i].Proxy.Password = ""
		nextHosts[i].TOTPSecret = ""
		rules := slices.Clone(nextHosts[i].AutoFillRules)
		for j := range rules {
			rules[j].SecretRef = ""
		}
		nextHosts[i].AutoFillRules = rules
	}
	nextVault := vault{Groups: slices.Clone(s.vault.Groups), Hosts: nextHosts, PendingDeletes: s.vault.PendingDeletes}
	if err := s.writeObjectFileLocked(filepath.Join(s.dir, "vault.json"), nextVault, []string{"groups", "hosts"}); err != nil {
		return err
	}

	nextKeys := []model.CredentialKey{}
	nextIDs := slices.Clone(s.identities)
	for i := range nextIDs {
		nextIDs[i].PasswordRef = ""
	}
	nextProxies := slices.Clone(s.proxyProfiles)
	for i := range nextProxies {
		nextProxies[i].PasswordRef = ""
	}
	if err := s.saveKeychainLocked(nextKeys, nextIDs, nextProxies); err != nil {
		return err
	}

	nextSync := s.syncConfig
	nextSync.TokenRef = ""
	if err := s.writeObjectFileLocked(filepath.Join(s.dir, syncConfigFileName), nextSync, nil); err != nil {
		return err
	}

	if err := crypto.ResetMasterKey(); err != nil {
		return err
	}

	s.vault = nextVault
	s.keys = nextKeys
	s.identities = nextIDs
	s.proxyProfiles = nextProxies
	s.syncConfig = nextSync
	s.dirtyVault = false
	s.cancelFlushTimerLocked()
	s.rebuildHostIndexLocked()
	return nil
}

// DataDir returns the store's backing directory path.
func (s *Store) DataDir() string {
	return s.dir
}
