package sync

import (
	"arcssh/internal/model"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
)

// DefaultTombstoneRetention is how long deletion tombstones are kept so
// offline devices can observe deletions before tombstones are garbage-collected.
const DefaultTombstoneRetention = 90 * 24 * time.Hour

// VaultSnapshot holds the full plaintext synchronized workspace (secrets included,
// always encrypted before leaving the machine). Local runtime stats like UseCount
// and LastConnectedAt are stripped to avoid noisy sync churn.
type VaultSnapshot struct {
	SchemaVersion int                    `json:"schemaVersion"`
	UpdatedAt     int64                  `json:"updatedAt"`
	Groups        []model.Group          `json:"groups"`
	Hosts         []model.HostConfig     `json:"hosts"`
	Keys          []model.CredentialKey  `json:"keys,omitempty"`
	Identities    []model.Identity       `json:"identities,omitempty"`
	ProxyProfiles []model.ProxyProfile   `json:"proxyProfiles,omitempty"`
	Snippets      []model.Snippet        `json:"snippets,omitempty"`
	Services      []model.MountedService `json:"services,omitempty"`
	Tunnels       []model.TunnelRule     `json:"tunnels,omitempty"`
	Deleted       map[string]int64       `json:"deleted,omitempty"` // "<kind>:<id>" -> deletedAt ms
}

// PruneTombstones removes tombstones older than retention relative to nowMs
// from s.Deleted and returns the number of pruned entries.
func (s *VaultSnapshot) PruneTombstones(nowMs int64, retention time.Duration) int {
	if s == nil || len(s.Deleted) == 0 {
		return 0
	}
	return PruneTombstoneMap(s.Deleted, nowMs, retention)
}

// PruneTombstoneMap removes entries from deleted whose age exceeds retention
// relative to nowMs. Entries with non-positive timestamps are also pruned.
func PruneTombstoneMap(deleted map[string]int64, nowMs int64, retention time.Duration) int {
	if len(deleted) == 0 {
		return 0
	}
	if retention <= 0 {
		retention = DefaultTombstoneRetention
	}
	cutoff := nowMs - retention.Milliseconds()
	pruned := 0
	for key, ts := range deleted {
		if ts <= 0 || ts < cutoff {
			delete(deleted, key)
			pruned++
		}
	}
	return pruned
}

// ShrinkGuardError indicates an abnormal drop in host count blocked from overwriting remote.
type ShrinkGuardError struct {
	LocalCount  int
	RemoteCount int
	Reason      string
}

func (e *ShrinkGuardError) Error() string {
	return e.Reason
}

// CheckShrinkGuard prevents an empty or drastically truncated local vault from
// wiping out a populated remote vault (>50% drop when remote has >=2 hosts, or
// drop >=10 hosts in a single push).
func CheckShrinkGuard(localCount, remoteCount int) error {
	if remoteCount <= 0 {
		return nil
	}
	dropped := remoteCount - localCount
	if dropped <= 0 {
		return nil
	}
	// Dropping to 0 when remote has any hosts is always blocked.
	if localCount == 0 && remoteCount >= 1 {
		return &ShrinkGuardError{
			LocalCount:  localCount,
			RemoteCount: remoteCount,
			Reason:      fmt.Sprintf("shrink guard blocked push: local vault is empty (0 hosts) while remote has %d hosts", remoteCount),
		}
	}
	// Drop > 50% (when remote >= 2) or >= 10 hosts at once.
	if (remoteCount >= 2 && dropped*2 > remoteCount) || dropped >= 10 {
		return &ShrinkGuardError{
			LocalCount:  localCount,
			RemoteCount: remoteCount,
			Reason:      fmt.Sprintf("shrink guard blocked push: local hosts (%d) dropped by more than 50%% compared to remote (%d)", localCount, remoteCount),
		}
	}
	return nil
}

// StripRuntimeStats zeroes ephemeral per-device stats before encrypting.
func StripRuntimeStats(snap VaultSnapshot) VaultSnapshot {
	out := snap
	out.Hosts = make([]model.HostConfig, len(snap.Hosts))
	for i, h := range snap.Hosts {
		h.UseCount = 0
		h.LastConnectedAt = 0
		out.Hosts[i] = h
	}
	return out
}

// ScopeEnabled reports whether a sync category is enabled under scopes.
// Empty/nil scopes means all categories are enabled.
func ScopeEnabled(scopes map[string]bool, category string) bool {
	if len(scopes) == 0 {
		return true
	}
	if enabled, ok := scopes[category]; ok {
		return enabled
	}
	if category == "proxyProfiles" {
		if enabled, ok := scopes["proxies"]; ok {
			return enabled
		}
	}
	if category == "proxies" {
		if enabled, ok := scopes["proxyProfiles"]; ok {
			return enabled
		}
	}
	return true
}

func tombstoneKindEnabled(scopes map[string]bool, key string) bool {
	kind, _, ok := strings.Cut(key, ":")
	if !ok {
		return true
	}
	switch kind {
	case "group":
		return ScopeEnabled(scopes, "groups")
	case "host":
		return ScopeEnabled(scopes, "hosts")
	case "key":
		return ScopeEnabled(scopes, "keys")
	case "identity":
		return ScopeEnabled(scopes, "identities")
	case "proxy":
		return ScopeEnabled(scopes, "proxyProfiles")
	case "snippet":
		return ScopeEnabled(scopes, "snippets")
	case "service":
		return ScopeEnabled(scopes, "services")
	case "tunnel":
		return ScopeEnabled(scopes, "tunnels")
	default:
		return true
	}
}

// MergeSnapshots merges local and remote snapshots entity-by-entity using UpdatedAt
// timestamps and tombstone deletion maps (newest wins; ties prefer local),
// pruning tombstones older than DefaultTombstoneRetention (90 days).
func MergeSnapshots(local, remote VaultSnapshot, nowMs int64) VaultSnapshot {
	mergedLocal, mergedRemote := mergeSnapshotsScoped(local, remote, nowMs, nil)
	_ = mergedLocal
	return mergedRemote
}

// mergeSnapshotsScoped computes two snapshots:
//   - forLocal: local retains its own un-synced categories untouched while absorbing enabled remote categories.
//   - forRemote: remote retains its own un-synced categories untouched (preserving cloud data) while uploading merged enabled categories.
func mergeSnapshotsScoped(local, remote VaultSnapshot, nowMs int64, scopes map[string]bool) (forLocal VaultSnapshot, forRemote VaultSnapshot) {
	allDeleted := make(map[string]int64, len(local.Deleted)+len(remote.Deleted))
	for k, ts := range remote.Deleted {
		if tombstoneKindEnabled(scopes, k) {
			allDeleted[k] = ts
		}
	}
	for k, ts := range local.Deleted {
		if tombstoneKindEnabled(scopes, k) && ts > allDeleted[k] {
			allDeleted[k] = ts
		}
	}

	mergedGroups := mergeByID(local.Groups, remote.Groups, "group", allDeleted, func(v model.Group) (string, int64) { return v.ID, v.CreatedAt })
	mergedHosts := mergeByID(local.Hosts, remote.Hosts, "host", allDeleted, func(v model.HostConfig) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) })
	mergedKeys := mergeByID(local.Keys, remote.Keys, "key", allDeleted, func(v model.CredentialKey) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) })
	mergedIDs := mergeByID(local.Identities, remote.Identities, "identity", allDeleted, func(v model.Identity) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) })
	mergedProxies := mergeByID(local.ProxyProfiles, remote.ProxyProfiles, "proxy", allDeleted, func(v model.ProxyProfile) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) })
	mergedSnippets := mergeByID(local.Snippets, remote.Snippets, "snippet", allDeleted, func(v model.Snippet) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) })
	mergedServices := mergeByID(local.Services, remote.Services, "service", allDeleted, func(v model.MountedService) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) })
	mergedTunnels := mergeByID(local.Tunnels, remote.Tunnels, "tunnel", allDeleted, func(v model.TunnelRule) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) })

	// Prune expired tombstones (>90 days) AFTER applying deletion decisions for this merge round.
	PruneTombstoneMap(allDeleted, nowMs, DefaultTombstoneRetention)

	localDeleted := make(map[string]int64, len(allDeleted)+len(local.Deleted))
	remoteDeleted := make(map[string]int64, len(allDeleted)+len(remote.Deleted))
	for k, ts := range allDeleted {
		localDeleted[k] = ts
		remoteDeleted[k] = ts
	}
	for k, ts := range local.Deleted {
		if !tombstoneKindEnabled(scopes, k) {
			localDeleted[k] = ts
		}
	}
	for k, ts := range remote.Deleted {
		if !tombstoneKindEnabled(scopes, k) {
			remoteDeleted[k] = ts
		}
	}
	PruneTombstoneMap(localDeleted, nowMs, DefaultTombstoneRetention)
	PruneTombstoneMap(remoteDeleted, nowMs, DefaultTombstoneRetention)

	updatedAt := max(nowMs, max(local.UpdatedAt, remote.UpdatedAt))

	forLocal = VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     updatedAt,
		Groups:        chooseSlice(ScopeEnabled(scopes, "groups"), mergedGroups, local.Groups),
		Hosts:         chooseSlice(ScopeEnabled(scopes, "hosts"), mergedHosts, local.Hosts),
		Keys:          chooseSlice(ScopeEnabled(scopes, "keys"), mergedKeys, local.Keys),
		Identities:    chooseSlice(ScopeEnabled(scopes, "identities"), mergedIDs, local.Identities),
		ProxyProfiles: chooseSlice(ScopeEnabled(scopes, "proxyProfiles"), mergedProxies, local.ProxyProfiles),
		Snippets:      chooseSlice(ScopeEnabled(scopes, "snippets"), mergedSnippets, local.Snippets),
		Services:      chooseSlice(ScopeEnabled(scopes, "services"), mergedServices, local.Services),
		Tunnels:       chooseSlice(ScopeEnabled(scopes, "tunnels"), mergedTunnels, local.Tunnels),
		Deleted:       localDeleted,
	}

	forRemote = VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     updatedAt,
		Groups:        chooseSlice(ScopeEnabled(scopes, "groups"), mergedGroups, remote.Groups),
		Hosts:         chooseSlice(ScopeEnabled(scopes, "hosts"), mergedHosts, remote.Hosts),
		Keys:          chooseSlice(ScopeEnabled(scopes, "keys"), mergedKeys, remote.Keys),
		Identities:    chooseSlice(ScopeEnabled(scopes, "identities"), mergedIDs, remote.Identities),
		ProxyProfiles: chooseSlice(ScopeEnabled(scopes, "proxyProfiles"), mergedProxies, remote.ProxyProfiles),
		Snippets:      chooseSlice(ScopeEnabled(scopes, "snippets"), mergedSnippets, remote.Snippets),
		Services:      chooseSlice(ScopeEnabled(scopes, "services"), mergedServices, remote.Services),
		Tunnels:       chooseSlice(ScopeEnabled(scopes, "tunnels"), mergedTunnels, remote.Tunnels),
		Deleted:       remoteDeleted,
	}
	return forLocal, forRemote
}

func chooseSlice[T any](enabled bool, merged, fallback []T) []T {
	if enabled {
		if merged == nil {
			return []T{}
		}
		return merged
	}
	if fallback == nil {
		return []T{}
	}
	return slices.Clone(fallback)
}

func snapshotsEquivalent(a, b VaultSnapshot) bool {
	norm := func(s VaultSnapshot) VaultSnapshot {
		s = StripRuntimeStats(s)
		s.UpdatedAt = 0
		s.SchemaVersion = 0
		if s.Groups == nil {
			s.Groups = []model.Group{}
		}
		if s.Hosts == nil {
			s.Hosts = []model.HostConfig{}
		}
		if len(s.Keys) == 0 {
			s.Keys = nil
		}
		if len(s.Identities) == 0 {
			s.Identities = nil
		}
		if len(s.ProxyProfiles) == 0 {
			s.ProxyProfiles = nil
		}
		if len(s.Snippets) == 0 {
			s.Snippets = nil
		}
		if len(s.Services) == 0 {
			s.Services = nil
		}
		if len(s.Tunnels) == 0 {
			s.Tunnels = nil
		}
		if len(s.Deleted) == 0 {
			s.Deleted = nil
		}
		return s
	}
	ba, errA := json.Marshal(norm(a))
	bb, errB := json.Marshal(norm(b))
	if errA != nil || errB != nil {
		return false
	}
	return string(ba) == string(bb)
}

func mergeByID[T any](
	localList, remoteList []T,
	kind string,
	deleted map[string]int64,
	keyAndTS func(T) (string, int64),
) []T {
	type entry struct {
		val T
		ts  int64
	}
	byID := make(map[string]entry, len(localList)+len(remoteList))
	order := make([]string, 0, len(localList)+len(remoteList))

	for _, item := range remoteList {
		id, ts := keyAndTS(item)
		if id == "" {
			continue
		}
		if delAt, isDel := deleted[kind+":"+id]; isDel && delAt >= ts {
			continue
		}
		if _, exists := byID[id]; !exists {
			order = append(order, id)
		}
		byID[id] = entry{val: item, ts: ts}
	}

	for _, item := range localList {
		id, ts := keyAndTS(item)
		if id == "" {
			continue
		}
		if delAt, isDel := deleted[kind+":"+id]; isDel && delAt > ts {
			continue
		}
		prev, exists := byID[id]
		if !exists {
			order = append(order, id)
			byID[id] = entry{val: item, ts: ts}
			continue
		}
		if ts >= prev.ts {
			byID[id] = entry{val: item, ts: ts}
		}
	}

	slices.SortFunc(order, strings.Compare)
	out := make([]T, 0, len(order))
	for _, id := range order {
		if e, ok := byID[id]; ok {
			out = append(out, e.val)
		}
	}
	return out
}
