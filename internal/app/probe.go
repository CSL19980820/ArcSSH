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

	"golang.org/x/crypto/ssh"
)

const (
	hostProbeBatchInterval  = 150 * time.Millisecond
	hostProbeTCPTimeout     = 3 * time.Second
	hostProbeDialTimeout    = 10 * time.Second
	hostProbeMetricsTimeout = 8 * time.Second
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
	a.probeCancel = cancel
	ids := slices.Clone(hostIds)
	a.probeWork.Go(func() {
		defer cancel()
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
	})
	return nil
}

// StopHostProbing cancels active probing without blocking callers on stalled network timeouts.
// Shutdown still drains all background probe goroutines via probeWork.Wait().
func (a *App) StopHostProbing() error {
	a.probeMu.Lock()
	if a.probeCancel != nil {
		a.probeCancel()
		a.probeCancel = nil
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
	if len(ids) == 0 {
		return results
	}
	hosts := make(map[string]model.HostSummary)
	for _, host := range a.store.ListHosts().Hosts {
		hosts[host.ID] = host
	}

	batchCh := make(chan model.HostProbeResult, min(len(ids), 64))
	var batchWg sync.WaitGroup
	batchWg.Go(func() {
		ticker := time.NewTicker(hostProbeBatchInterval)
		defer ticker.Stop()
		pending := make([]model.HostProbeResult, 0, 16)
		flush := func() {
			if len(pending) == 0 {
				return
			}
			if ctx.Err() == nil {
				a.emit("host:probe:batch", slices.Clone(pending))
			}
			pending = pending[:0]
		}
		for {
			select {
			case item, ok := <-batchCh:
				if !ok {
					flush()
					return
				}
				pending = append(pending, item)
				if len(pending) >= 16 {
					flush()
				}
			case <-ticker.C:
				flush()
			case <-ctx.Done():
				// Drain remaining items without emitting stale updates.
				for range batchCh {
				}
				return
			}
		}
	})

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
					select {
					case batchCh <- results[i]:
					case <-ctx.Done():
					}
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
	close(batchCh)
	batchWg.Wait()
	return results
}

func (a *App) probeHost(ctx context.Context, h model.HostSummary, metrics bool) model.HostProbeResult {
	result := model.HostProbeResult{HostID: h.ID, LatencyMs: -1}
	if !metrics {
		start := time.Now()
		probeCtx, cancel := context.WithTimeout(ctx, hostProbeTCPTimeout)
		defer cancel()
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
	// The SSH handshake gets its own budget; pooled transports skip it on later rounds.
	dialTimeout := time.Duration(cfg.Prefs.TimeoutMs) * time.Millisecond
	if dialTimeout <= 0 || dialTimeout > hostProbeDialTimeout {
		dialTimeout = hostProbeDialTimeout
	}
	err = a.sessions.WithProbeHost(ctx, cfg, dialTimeout, func(ctx context.Context, conn *sshclient.Connection) error {
		opCtx, cancelOp := context.WithTimeout(ctx, hostProbeMetricsTimeout)
		defer cancelOp()
		stop := conn.InterruptStalled(opCtx)
		defer stop()
		start := time.Now()
		if _, _, err := conn.Client.SendRequest("keepalive@openssh.com", true, nil); err != nil {
			return err
		}
		result.LatencyMs = time.Since(start).Milliseconds()
		result.Reachable = true
		result = collectHostMetrics(opCtx, conn.Client, result, h.Host)
		return nil
	})
	if err != nil {
		result.Error = err.Error()
		// An authentication failure can still mean the SSH endpoint is reachable.
		if ctx.Err() == nil {
			tcpCtx, cancel := context.WithTimeout(ctx, hostProbeTCPTimeout)
			defer cancel()
			if latency, tcpErr := a.sessions.Dialer.ProbeTCP(tcpCtx, cfg); tcpErr == nil {
				result.Reachable = true
				result.LatencyMs = latency.Milliseconds()
			}
		}
	}
	return result
}

func collectHostMetrics(probeCtx context.Context, client *ssh.Client, result model.HostProbeResult, host string) model.HostProbeResult {
	snapshot, err := monitor.CollectProbeMetrics(probeCtx, client, host)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	result.OSName = snapshot.OSName
	summary := monitor.Summary(snapshot)
	result.Metrics = &summary
	return result
}
