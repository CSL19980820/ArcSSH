package app

import (
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/sshclient"
	"context"
	"net"
	"slices"
	"strconv"
	"sync"
	"time"
)

func (a *App) backgroundWork() (context.Context, func(), error) {
	a.probeMu.Lock()
	defer a.probeMu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return nil, nil, err
	}
	a.probeWork.Add(1)
	return a.ctx, a.probeWork.Done, nil
}

func (a *App) StartHostProbing(hostIds []string, includeMetrics bool) error {
	a.probeMu.Lock()
	defer a.probeMu.Unlock()
	if err := a.ctx.Err(); err != nil {
		return err
	}
	if a.probeCancel != nil {
		a.probeCancel()
	}
	ctx, cancel := context.WithCancel(a.ctx)
	previous := a.probeDone
	done := make(chan struct{})
	a.probeCancel, a.probeDone = cancel, done
	ids := slices.Clone(hostIds)
	go func() {
		defer close(done)
		if previous != nil {
			<-previous
		}
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for ctx.Err() == nil {
			a.probe(ctx, ids, includeMetrics)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return nil
}

func (a *App) StopHostProbing() error {
	a.probeMu.Lock()
	done := a.probeDone
	if a.probeCancel != nil {
		a.probeCancel()
	}
	a.probeMu.Unlock()
	if done == nil {
		return nil
	}
	<-done
	a.probeMu.Lock()
	if a.probeDone == done {
		a.probeDone, a.probeCancel = nil, nil
	}
	a.probeMu.Unlock()
	return nil
}

func (a *App) ProbeHostsOnce(hostIds []string, includeMetrics bool) ([]model.HostProbeResult, error) {
	ctx, done, err := a.backgroundWork()
	if err != nil {
		return nil, err
	}
	defer done()
	results := a.probe(ctx, hostIds, includeMetrics)
	return results, ctx.Err()
}

func (a *App) probe(ctx context.Context, ids []string, metrics bool) []model.HostProbeResult {
	results := make([]model.HostProbeResult, len(ids))
	hosts := make(map[string]model.HostSummary)
	for _, host := range a.store.ListHosts().Hosts {
		hosts[host.ID] = host
	}
	var workers sync.WaitGroup
	next := make(chan int)
	for range min(8, len(ids)) {
		workers.Go(func() {
			for i := range next {
				id := ids[i]
				host, ok := hosts[id]
				if !ok {
					results[i] = model.HostProbeResult{HostID: id, LatencyMs: -1, Error: "host not found"}
				} else {
					results[i] = a.probeHost(ctx, host, metrics)
				}
				if ctx.Err() == nil {
					a.emit("host:probe", results[i])
				}
			}
		})
	}
loop:
	for i := range ids {
		select {
		case next <- i:
		case <-ctx.Done():
			break loop
		}
	}
	close(next)
	workers.Wait()
	return results
}

func (a *App) probeHost(ctx context.Context, h model.HostSummary, metrics bool) model.HostProbeResult {
	result := model.HostProbeResult{HostID: h.ID, LatencyMs: -1}
	start := time.Now()
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if !metrics {
		address := net.JoinHostPort(h.Host, strconv.Itoa(h.Port))
		if h.JumpEnabled || (h.ProxyType != "" && h.ProxyType != "none") {
			var err error
			address, err = a.store.ProbeEndpoint(h.ID)
			if err != nil {
				result.Error = err.Error()
				return result
			}
		}
		tcp, err := (&net.Dialer{}).DialContext(probeCtx, "tcp", address)
		if err != nil {
			result.Error = err.Error()
			return result
		}
		tcp.Close()
		result.Reachable = true
		result.LatencyMs = time.Since(start).Milliseconds()
		return result
	}
	cfg, err := a.store.GetHostForEdit(h.ID)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	if h.JumpEnabled || (h.ProxyType != "" && h.ProxyType != "none") {
		latency, err := a.sessions.Dialer.ProbeTCP(probeCtx, cfg)
		if err != nil {
			result.Error = err.Error()
			return result
		}
		result.LatencyMs = latency.Milliseconds()
	} else {
		tcp, err := (&net.Dialer{}).DialContext(probeCtx, "tcp", sshclient.Address(cfg))
		if err != nil {
			result.Error = err.Error()
			return result
		}
		tcp.Close()
		result.LatencyMs = time.Since(start).Milliseconds()
	}
	result.Reachable = true
	conn, err := a.sessions.Dialer.Connect(probeCtx, cfg, false, false)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	defer conn.Close()
	stop := context.AfterFunc(probeCtx, conn.Close)
	defer stop()
	var collector monitor.Collector
	snapshot, err := collector.Collect(probeCtx, conn.Client, "", h.Host)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	result.OSName = snapshot.OSName
	timer := time.NewTimer(200 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-probeCtx.Done():
		result.Error = probeCtx.Err().Error()
		return result
	case <-timer.C:
	}
	snapshot, err = collector.Collect(probeCtx, conn.Client, "", h.Host)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	summary := monitor.Summary(snapshot)
	result.Metrics = &summary
	return result
}
