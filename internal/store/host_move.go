package store

import (
	"errors"
	"fmt"
	"time"

	"arcssh/internal/model"
)

var errHostGroupUnchanged = errors.New("host group unchanged")

// MoveHostsToGroup 只改分组和更新时间。validate 在写锁内检查继承后的副本，不能回调 Store。
func (s *Store) MoveHostsToGroup(hostIDs []string, groupID string, validate func(model.HostConfig) error) ([]model.HostSummary, error) {
	if len(hostIDs) == 0 {
		return []model.HostSummary{}, nil
	}
	var moved []model.HostSummary
	err := s.change(func(v *vault) error {
		chain := hostGroupChain(v.Groups, groupID)
		if groupID != "" && len(chain) == 0 {
			return fmt.Errorf("group %q not found", groupID)
		}
		indices := make([]int, 0, len(hostIDs))
		seen := make(map[string]bool, len(hostIDs))
		for _, id := range hostIDs {
			if seen[id] {
				continue
			}
			seen[id] = true
			i, err := s.hostIndexLocked(id)
			if err != nil {
				return err
			}
			if v.Hosts[i].GroupID != groupID {
				indices = append(indices, i)
			}
		}
		if len(indices) == 0 {
			return errHostGroupUnchanged
		}

		// 与实际连接共用继承顺序，但不展开凭据，也不将继承值写回主机。
		identities := make(map[string]*model.Identity, len(s.identities))
		for i := range s.identities {
			ident := &s.identities[i]
			if ident.ID != "" && identities[ident.ID] == nil {
				identities[ident.ID] = ident
			}
		}
		for _, i := range indices {
			h := v.Hosts[i]
			h.GroupID = groupID
			applyHostGroupDefaults(&h, chain)
			if ident := identities[h.IdentityID]; ident != nil {
				applyIdentityLogin(&h, ident)
			}
			if err := validate(h); err != nil {
				return fmt.Errorf("host %q: %w", h.Name, err)
			}
		}

		now := time.Now().UnixMilli()
		moved = make([]model.HostSummary, 0, len(indices))
		for _, i := range indices {
			h := &v.Hosts[i]
			h.GroupID, h.UpdatedAt = groupID, now
			moved = append(moved, summary(*h))
		}
		return nil
	})
	if err == errHostGroupUnchanged {
		return []model.HostSummary{}, nil
	}
	if err != nil {
		return nil, err
	}
	return moved, nil
}
