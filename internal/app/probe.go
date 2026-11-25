package app

import (
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/sshclient"
	"context"
	"golang.org/x/crypto/ssh"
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
	err = a.sessions.WithHost(probeCtx, cfg, false, func(ctx context.Context, conn *sshclient.Connection) error {
		stop := conn.InterruptStalled(ctx)
		defer stop()
		start := time.Now()
		if _, _, err := conn.Client.SendRequest("keepalive@openssh.com", true, nil); err != nil {
			return err
		}
		result.LatencyMs = time.Since(start).Milliseconds()
		result.Reachable = true
		result = collectHostMetrics(ctx, conn.Client, result, h.Host)
		return nil
	})
	if err != nil {
		result.Error = err.Error()
		// An authentication failure can still mean the SSH endpoint is reachable.
		if probeCtx.Err() == nil {
			if latency, tcpErr := a.sessions.Dialer.ProbeTCP(probeCtx, cfg); tcpErr == nil {
				result.Reachable = true
				result.LatencyMs = latency.Milliseconds()
			}
		}
	}
	return result
}
func collectHostMetrics(probeCtx context.Context, client *ssh.Client, result model.HostProbeResult, host string) model.HostProbeResult {
	var collector monitor.Collector
	snapshot, err := collector.Collect(probeCtx, client, "", host)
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
	snapshot, err = collector.Collect(probeCtx, client, "", host)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	summary := monitor.Summary(snapshot)
	result.Metrics = &summary
	return result
}
