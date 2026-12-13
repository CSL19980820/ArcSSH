package app

import (
	"arcssh/internal/model"
	"arcssh/internal/service"
	"arcssh/internal/sshclient"
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	serviceProbeHostWorkers   = 6
	serviceProbeHealthWorkers = 4
)

func (a *App) ListMountedServices(hostId string) ([]model.MountedService, error) {
	return a.store.ListMountedServices(hostId)
}
func (a *App) SaveMountedService(v model.MountedService) (model.MountedService, error) {
	if err := service.Validate(v); err != nil {
		return v, err
	}
	return a.store.SaveMountedService(v)
}
func (a *App) DeleteMountedService(id string) error   { return a.store.DeleteMountedService(id) }
func (a *App) ListSnippets() ([]model.Snippet, error) { return a.store.ListSnippets() }
func (a *App) SaveSnippet(v model.Snippet) (model.Snippet, error) {
	if strings.TrimSpace(v.Name) == "" || strings.TrimSpace(v.Body) == "" || (v.Shell != "linux" && v.Shell != "powershell") {
		return v, errors.New("snippet requires a name, body and supported shell")
	}
	return a.store.SaveSnippet(v)
}
func (a *App) DeleteSnippet(id string) error { return a.store.DeleteSnippet(id) }
func (a *App) inspect(ctx context.Context, c *sshclient.Connection, h model.HostConfig) (model.ServiceDiscovery, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(h.Prefs.TimeoutMs)*time.Millisecond)
	defer cancel()
	data, err := c.Output(ctx, service.Command)
	if err != nil {
		return model.ServiceDiscovery{}, err
	}
	return a.collector.Parse(h.ID, h.Name, string(data))
}
func (a *App) DiscoverHostServices(hostId string) (model.ServiceDiscovery, error) {
	ctx, done, err := a.backgroundWork()
	if err != nil {
		return model.ServiceDiscovery{}, err
	}
	defer done()
	h, err := a.store.GetHostForEdit(hostId)
	if err != nil {
		return model.ServiceDiscovery{}, err
	}
	var result model.ServiceDiscovery
	err = a.sessions.WithHost(ctx, h, true, func(ctx context.Context, c *sshclient.Connection) error {
		var e error
		result, e = a.inspect(ctx, c, h)
		return e
	})
	return result, err
}
func (a *App) ProbeServicesOnce(ids []string) ([]model.ServiceProbeResult, error) {
	ctx, done, err := a.backgroundWork()
	if err != nil {
		return nil, err
	}
	defer done()
	return a.probeServices(ctx, ids)
}

type hostServiceGroup struct {
	hostID  string
	indices []int
}

func (a *App) probeServices(ctx context.Context, ids []string) ([]model.ServiceProbeResult, error) {
	list, err := a.store.ListServicesByIDs(ids)
	if err != nil {
		return nil, err
	}
	out := make([]model.ServiceProbeResult, len(list))
	if len(list) == 0 {
		return out, ctx.Err()
	}

	groupOrder := make([]hostServiceGroup, 0, 8)
	groupIndex := make(map[string]int, 8)
	for i, v := range list {
		idx, ok := groupIndex[v.HostID]
		if !ok {
			idx = len(groupOrder)
			groupIndex[v.HostID] = idx
			groupOrder = append(groupOrder, hostServiceGroup{hostID: v.HostID})
		}
		groupOrder[idx].indices = append(groupOrder[idx].indices, i)
	}

	jobs := make(chan hostServiceGroup, len(groupOrder))
	for _, g := range groupOrder {
		jobs <- g
	}
	close(jobs)

	var hostWorkers sync.WaitGroup
	for range min(serviceProbeHostWorkers, len(groupOrder)) {
		hostWorkers.Go(func() {
			for group := range jobs {
				if ctx.Err() != nil {
					return
				}
				a.probeHostServices(ctx, list, group, out)
			}
		})
	}
	hostWorkers.Wait()
	return out, ctx.Err()
}

func (a *App) probeHostServices(ctx context.Context, list []model.MountedService, group hostServiceGroup, out []model.ServiceProbeResult) {
	h, err := a.store.GetHostForEdit(group.hostID)
	if err == nil {
		err = a.sessions.WithHost(ctx, h, false, func(ctx context.Context, c *sshclient.Connection) error {
			d, inspectErr := a.inspect(ctx, c, h)
			healthJobs := make([]int, 0, len(group.indices))
			for _, i := range group.indices {
				v := list[i]
				r := service.Match(v, d)
				if inspectErr != nil {
					r.ProcessStatus = "unknown"
					r.Error = inspectErr.Error()
					r.ObservedAt = time.Now().UnixMilli()
				}
				out[i] = r
				if v.HealthURL != "" {
					healthJobs = append(healthJobs, i)
				}
			}
			if len(healthJobs) > 0 {
				ch := make(chan int, len(healthJobs))
				for _, idx := range healthJobs {
					ch <- idx
				}
				close(ch)
				var hwg sync.WaitGroup
				for range min(serviceProbeHealthWorkers, len(healthJobs)) {
					hwg.Go(func() {
						for idx := range ch {
							if ctx.Err() != nil {
								return
							}
							status, healthErr := service.Health(ctx, c, list[idx].HealthURL)
							out[idx].HealthStatus = status
							if e := errors.Join(inspectErr, healthErr); e != nil {
								out[idx].Error = e.Error()
							}
						}
					})
				}
				hwg.Wait()
			}
			return nil
		})
	}
	for _, i := range group.indices {
		if err != nil {
			r := service.Match(list[i], model.ServiceDiscovery{ObservedAt: time.Now().UnixMilli()})
			r.Error = err.Error()
			r.ProcessStatus = "unreachable"
			if list[i].HealthURL != "" {
				r.HealthStatus = "unknown"
			}
			out[i] = r
		}
		if ctx.Err() == nil {
			a.emit("service:probe", out[i])
		}
	}
}

func (a *App) StartServiceProbing(ids []string, intervalMs int) error {
	if intervalMs <= 0 || int64(intervalMs) > int64((1<<63-1)/time.Millisecond) {
		return errors.New("invalid service probe interval")
	}
	if _, err := a.store.ListServicesByIDs(ids); err != nil {
		return err
	}
	a.probeMu.Lock()
	defer a.probeMu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return err
	}
	if a.serviceCancel != nil {
		a.serviceCancel()
	}
	ctx, cancel := context.WithCancel(a.ctx)
	a.serviceCancel = cancel
	ids = slices.Clone(ids)
	a.probeWork.Go(func() {
		defer cancel()
		ticker := time.NewTicker(time.Duration(intervalMs) * time.Millisecond)
		defer ticker.Stop()
		for ctx.Err() == nil {
			if _, err := a.probeServices(ctx, ids); err != nil {
				if ctx.Err() == nil {
					for _, id := range ids {
						a.emit("service:probe", model.ServiceProbeResult{ServiceID: id, ProcessStatus: "unknown", HealthStatus: "unknown", Error: err.Error(), ObservedAt: time.Now().UnixMilli()})
					}
				}
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
	return nil
}

// StopServiceProbing cancels active service probing immediately without blocking on remote timeouts.
func (a *App) StopServiceProbing() error {
	a.probeMu.Lock()
	if a.serviceCancel != nil {
		a.serviceCancel()
		a.serviceCancel = nil
	}
	a.probeMu.Unlock()
	return nil
}
