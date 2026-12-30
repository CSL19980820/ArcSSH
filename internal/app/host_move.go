package app

import "arcssh/internal/model"

func (a *App) MoveHostsToGroup(hostIDs []string, groupID string) ([]model.HostSummary, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	moved, err := a.store.MoveHostsToGroup(hostIDs, groupID, func(h model.HostConfig) error {
		return normalizeHost(&h, true)
	})
	if err == nil && len(moved) != 0 {
		a.invalidateMcpApprovals("host_changed")
	}
	return moved, err
}
