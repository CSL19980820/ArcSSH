package service

import (
	"arcssh/internal/model"
	"arcssh/internal/sshclient"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

func Validate(v model.MountedService) error {
	if strings.TrimSpace(v.Name) == "" || v.HostID == "" || v.MatchPattern == "" {
		return errors.New("service name, host and match pattern are required")
	}
	switch v.MatchMode {
	case "listen_port":
		p := number(v.MatchPattern)
		if p == nil || *p < 1 || *p > 65535 {
			return errors.New("invalid listener port")
		}
	case "exe_exact", "cmdline_contains":
	default:
		return errors.New("unknown match mode")
	}
	for _, p := range v.BackendPorts {
		if p <= 0 || p > 65535 {
			return errors.New("invalid backend port")
		}
	}
	if v.FrontendPort < 0 || v.FrontendPort > 65535 {
		return errors.New("invalid frontend port")
	}
	if v.HealthURL != "" {
		_, err := healthURL(v.HealthURL)
		return err
	}
	return nil
}
func Match(v model.MountedService, d model.ServiceDiscovery) model.ServiceProbeResult {
	r := model.ServiceProbeResult{ServiceID: v.ID, HostID: v.HostID, ObservedAt: d.ObservedAt, ProcessStatus: "stopped", HealthStatus: "none", MatchedPids: []int{}, ActivePorts: []int{}}
	unknown := false
	var match *model.DiscoveredService
	var wantedPort *int
	if v.MatchMode == "listen_port" {
		wantedPort = number(v.MatchPattern)
	}
	for i := range d.Services {
		p := &d.Services[i]
		ok := false
		switch v.MatchMode {
		case "listen_port":
			ok = slices.ContainsFunc(p.Listeners, func(l model.ServiceListener) bool { return wantedPort != nil && l.Port == *wantedPort })
		case "exe_exact":
			if p.ExecPath == nil {
				unknown = true
			} else {
				ok = *p.ExecPath == v.MatchPattern
			}
		case "cmdline_contains":
			if p.Cmdline == "" {
				unknown = true
			} else {
				ok = strings.Contains(p.Cmdline, v.MatchPattern)
			}
		}
		if !ok {
			continue
		}
		for _, l := range p.Listeners {
			if !slices.Contains(r.ActivePorts, l.Port) {
				r.ActivePorts = append(r.ActivePorts, l.Port)
			}
		}
		if p.PID == nil {
			unknown = true
			continue
		}
		r.MatchedPids = append(r.MatchedPids, *p.PID)
		match = p
	}
	switch {
	case len(r.MatchedPids) > 1:
		r.ProcessStatus = "ambiguous"
	case len(r.MatchedPids) == 1:
		r.ProcessStatus = "running"
		r.PID = match.PID
		r.MemBytes = match.MemBytes
		r.MemPercent = match.MemPercent
		r.CPUPercent = match.CPUPercent
		r.UptimeSeconds = match.UptimeSeconds
	case unknown:
		r.ProcessStatus = "unknown"
	}
	return r
}
func healthURL(endpoint string) (*url.URL, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	if u.Hostname() == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("expected an HTTP(S) health URL without credentials")
	}
	return u, nil
}
func Health(ctx context.Context, c *sshclient.Connection, endpoint string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	u, err := healthURL(endpoint)
	if err != nil {
		return "unknown", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "unknown", err
	}
	// Channel open has no context-aware SSH primitive. Interrupt the transport only on a stuck cancellation.
	stop := c.InterruptStalled(ctx)
	defer stop()
	port := req.URL.Port()
	if port == "" {
		port = "80"
		if req.URL.Scheme == "https" {
			port = "443"
		}
	}
	if err := ctx.Err(); err != nil {
		return "unknown", err
	}
	tunnel, err := c.Client.Dial("tcp", net.JoinHostPort(req.URL.Hostname(), port))
	if err != nil {
		return "unhealthy", err
	}
	defer tunnel.Close()
	tr := &http.Transport{DisableKeepAlives: true, DialContext: func(context.Context, string, string) (net.Conn, error) {
		return tunnel, nil
	}}
	defer tr.CloseIdleConnections()
	client := http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return "unhealthy", err
	}
	if err := resp.Body.Close(); err != nil {
		return "unknown", err
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 400 {
		return "healthy", nil
	}
	return "unhealthy", fmt.Errorf("HTTP %d", resp.StatusCode)
}
