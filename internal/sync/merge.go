package sync

import (
	"arcssh/internal/model"
	"fmt"
	"slices"
	"strings"
)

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

// MergeSnapshots merges local and remote snapshots entity-by-entity using UpdatedAt
// timestamps and tombstone deletion maps (newest wins; ties prefer local).
func MergeSnapshots(local, remote VaultSnapshot, nowMs int64) VaultSnapshot {
	deleted := make(map[string]int64, len(local.Deleted)+len(remote.Deleted))
	for k, ts := range remote.Deleted {
		deleted[k] = ts
	}
	for k, ts := range local.Deleted {
		if ts > deleted[k] {
			deleted[k] = ts
		}
	}

	merged := VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     max(nowMs, max(local.UpdatedAt, remote.UpdatedAt)),
		Groups:        mergeByID(local.Groups, remote.Groups, "group", deleted, func(v model.Group) (string, int64) { return v.ID, v.CreatedAt }),
		Hosts:         mergeByID(local.Hosts, remote.Hosts, "host", deleted, func(v model.HostConfig) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) }),
		Keys:          mergeByID(local.Keys, remote.Keys, "key", deleted, func(v model.CredentialKey) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) }),
		Identities:    mergeByID(local.Identities, remote.Identities, "identity", deleted, func(v model.Identity) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) }),
		ProxyProfiles: mergeByID(local.ProxyProfiles, remote.ProxyProfiles, "proxy", deleted, func(v model.ProxyProfile) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) }),
		Snippets:      mergeByID(local.Snippets, remote.Snippets, "snippet", deleted, func(v model.Snippet) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) }),
		Services:      mergeByID(local.Services, remote.Services, "service", deleted, func(v model.MountedService) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) }),
		Tunnels:       mergeByID(local.Tunnels, remote.Tunnels, "tunnel", deleted, func(v model.TunnelRule) (string, int64) { return v.ID, max(v.UpdatedAt, v.CreatedAt) }),
		Deleted:       deleted,
	}
	return merged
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
