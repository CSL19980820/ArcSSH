package monitor

import (
	"arcssh/internal/model"
	"context"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

const IdentityCommand = "printf '@@os\\n'; if [ -r /etc/os-release ]; then cat /etc/os-release; fi; printf '@@uname\\n'; uname -sm; printf '@@cwd\\n'; pwd"

const Command = "set -e; " + IdentityCommand +
	"; printf '@@tz\\n'; date '+%z %Z'" +
	"; printf '@@uptime\\n'; cat /proc/uptime" +
	"; printf '@@cpu\\n'; cat /proc/stat" +
	"; printf '@@mem\\n'; cat /proc/meminfo" +
	"; printf '@@net\\n'; cat /proc/net/dev" +
	"; printf '@@disk\\n'; df -P -B1"

func run(ctx context.Context, client *ssh.Client, command string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	session, err := client.NewSession()
	if err != nil {
		return nil, err
	}
	defer session.Close()
	stop := context.AfterFunc(ctx, func() { session.Close() })
	defer stop()
	data, err := session.Output(command)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, fmt.Errorf("remote command: %w", err)
	}
	return data, nil
}

func Identity(ctx context.Context, client *ssh.Client) (name, version, cwd string, err error) {
	data, err := run(ctx, client, IdentityCommand)
	if err != nil {
		return "", "", "", err
	}
	parts := sections(string(data))
	name, version = osIdentity(parts)
	cwd = strings.TrimSpace(parts["cwd"])
	return
}

type counters struct {
	total uint64
	idle  uint64
}

type sample struct {
	at  time.Time
	cpu map[string]counters
	rx  uint64
	tx  uint64
}

type Collector struct {
	mu       sync.Mutex
	previous sample
}

func (c *Collector) Collect(ctx context.Context, client *ssh.Client, sessionID, ip string) (model.MonitorSnapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	data, err := run(ctx, client, Command)
	if err != nil {
		return model.MonitorSnapshot{}, err
	}
	snapshot, next, err := parse(string(data), time.Now(), c.previous)
	if err != nil {
		return model.MonitorSnapshot{}, err
	}
	c.previous = next
	snapshot.SessionID, snapshot.IP = sessionID, ip
	return snapshot, nil
}

func sections(input string) map[string]string {
	result := make(map[string]string)
	for _, part := range strings.Split(input, "@@")[1:] {
		key, value, found := strings.Cut(part, "\n")
		if found {
			result[key] = strings.TrimSpace(value)
		}
	}
	return result
}

func osIdentity(parts map[string]string) (string, string) {
	values := make(map[string]string)
	for _, line := range strings.Split(parts["os"], "\n") {
		k, v, found := strings.Cut(line, "=")
		if found {
			if decoded, err := strconv.Unquote(v); err == nil {
				v = decoded
			} else {
				v = strings.Trim(v, "'")
			}
			values[k] = v
		}
	}
	name := values["NAME"]
	if name == "" {
		name = parts["uname"]
	}
	version := values["VERSION"]
	if version == "" {
		version = values["VERSION_ID"]
	}
	return name, version
}

func parse(input string, now time.Time, previous sample) (model.MonitorSnapshot, sample, error) {
	parts := sections(input)
	next := sample{at: now, cpu: make(map[string]counters)}
	result := model.MonitorSnapshot{Timestamp: now.UnixMilli(), Timezone: parts["tz"], CPUCores: []float64{}, Disks: []model.DiskMount{}}
	result.OSName, result.OSVersion = osIdentity(parts)
	uptime := strings.Fields(parts["uptime"])
	if len(uptime) == 0 {
		return result, next, fmt.Errorf("missing /proc/uptime")
	}
	var err error
	result.UptimeSeconds, err = strconv.ParseFloat(uptime[0], 64)
	if err != nil {
		return result, next, fmt.Errorf("parse /proc/uptime: %w", err)
	}
	if math.IsNaN(result.UptimeSeconds) || math.IsInf(result.UptimeSeconds, 0) {
		return result, next, fmt.Errorf("non-finite /proc/uptime value %q", uptime[0])
	}
	if err := parseCPU(parts["cpu"], &result, &next, previous); err != nil {
		return result, next, err
	}
	if err := parseMemory(parts["mem"], &result); err != nil {
		return result, next, err
	}
	if err := parseNetwork(parts["net"], &result, &next, previous); err != nil {
		return result, next, err
	}
	if err := parseDisks(parts["disk"], &result); err != nil {
		return result, next, err
	}
	return result, next, nil
}

func parseCPU(input string, result *model.MonitorSnapshot, next *sample, previous sample) error {
	for _, line := range strings.Split(input, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || !strings.HasPrefix(fields[0], "cpu") {
			continue
		}
		if len(fields) < 5 {
			return fmt.Errorf("incomplete /proc/stat CPU row")
		}
		var current counters
		// Guest and guest_nice are already included in user and nice.
		for i, field := range fields[1:min(len(fields), 9)] {
			value, err := strconv.ParseUint(field, 10, 64)
			if err != nil {
				return fmt.Errorf("parse /proc/stat: %w", err)
			}
			current.total += value
			if i == 3 || i == 4 {
				current.idle += value
			}
		}
		key := fields[0]
		next.cpu[key] = current
		var percent float64
		if prev, ok := previous.cpu[key]; ok && current.total > prev.total && current.idle >= prev.idle {
			total := current.total - prev.total
			idle := min(total, current.idle-prev.idle)
			percent = 100 * float64(total-idle) / float64(total)
		}
		if key == "cpu" {
			result.CPUTotalPercent = percent
		} else {
			result.CPUCores = append(result.CPUCores, percent)
		}
	}
	if _, ok := next.cpu["cpu"]; !ok {
		return fmt.Errorf("missing aggregate CPU in /proc/stat")
	}
	return nil
}

func parseMemory(input string, result *model.MonitorSnapshot) error {
	values := make(map[string]uint64)
	for _, line := range strings.Split(input, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "MemTotal:", "MemAvailable:", "MemFree:", "Buffers:", "Cached:", "SReclaimable:", "Shmem:", "SwapTotal:", "SwapFree:":
			n, err := strconv.ParseUint(fields[1], 10, 64)
			if err != nil {
				return fmt.Errorf("parse /proc/meminfo: %w", err)
			}
			values[fields[0]] = n * 1024
		}
	}
	total, ok := values["MemTotal:"]
	if !ok {
		return fmt.Errorf("missing MemTotal in /proc/meminfo")
	}
	cache := values["Cached:"] + values["SReclaimable:"]
	cache -= min(cache, values["Shmem:"])
	result.MemTotalBytes = total
	result.MemCachedBytes = cache
	result.MemFreeBytes = values["MemFree:"]
	available, ok := values["MemAvailable:"]
	if !ok {
		available = result.MemFreeBytes + values["Buffers:"] + cache
	}
	result.MemUsedBytes = total - min(total, available)
	result.SwapTotalBytes = values["SwapTotal:"]
	result.SwapUsedBytes = result.SwapTotalBytes - min(result.SwapTotalBytes, values["SwapFree:"])
	return nil
}

func parseNetwork(input string, result *model.MonitorSnapshot, next *sample, previous sample) error {
	if !strings.Contains(input, "|") {
		return fmt.Errorf("missing /proc/net/dev")
	}
	for _, line := range strings.Split(input, "\n") {
		iface, data, ok := strings.Cut(line, ":")
		if !ok || strings.TrimSpace(iface) == "lo" {
			continue
		}
		fields := strings.Fields(data)
		if len(fields) < 16 {
			return fmt.Errorf("incomplete /proc/net/dev row")
		}
		rx, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			return fmt.Errorf("parse network receive counter: %w", err)
		}
		tx, err := strconv.ParseUint(fields[8], 10, 64)
		if err != nil {
			return fmt.Errorf("parse network transmit counter: %w", err)
		}
		next.rx += rx
		next.tx += tx
	}
	result.NetRxTotalBytes, result.NetTxTotalBytes = next.rx, next.tx
	if seconds := next.at.Sub(previous.at).Seconds(); !previous.at.IsZero() && seconds > 0 {
		if next.rx >= previous.rx {
			result.NetRxBytesPerSec = float64(next.rx-previous.rx) / seconds
		}
		if next.tx >= previous.tx {
			result.NetTxBytesPerSec = float64(next.tx-previous.tx) / seconds
		}
	}
	return nil
}

func parseDisks(input string, result *model.MonitorSnapshot) error {
	if input == "" {
		return fmt.Errorf("missing df output")
	}
	rows := strings.Split(input, "\n")
	seen := make(map[string]bool)
	for _, line := range rows[1:] {
		fields := strings.Fields(line)
		if len(fields) < 6 {
			return fmt.Errorf("incomplete df row")
		}
		total, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			return fmt.Errorf("parse disk capacity: %w", err)
		}
		used, err := strconv.ParseUint(fields[2], 10, 64)
		if err != nil {
			return fmt.Errorf("parse disk usage: %w", err)
		}
		if total == 0 {
			continue
		}
		result.Disks = append(result.Disks, model.DiskMount{Filesystem: fields[0], MountPoint: strings.Join(fields[5:], " "), TotalBytes: total, UsedBytes: used, Percent: percentage(used, total)})
		if !seen[fields[0]] {
			seen[fields[0]] = true
			result.DiskTotalBytes += total
			result.DiskUsedBytes += used
		}
	}
	return nil
}

func percentage(used, total uint64) float64 {
	if total == 0 {
		return 0
	}
	return 100 * float64(used) / float64(total)
}

func Summary(s model.MonitorSnapshot) model.HostMetricsSummary {
	return model.HostMetricsSummary{
		CPUCores: len(s.CPUCores), CPUPercent: s.CPUTotalPercent, MemTotalBytes: s.MemTotalBytes, MemPercent: percentage(s.MemUsedBytes, s.MemTotalBytes),
		NetRxBytesPerSec: s.NetRxBytesPerSec, NetTxBytesPerSec: s.NetTxBytesPerSec, DiskTotalBytes: s.DiskTotalBytes, DiskPercent: percentage(s.DiskUsedBytes, s.DiskTotalBytes),
	}
}
