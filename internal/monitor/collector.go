package monitor

import (
	"arcssh/internal/model"
	"context"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

const (
	IdentityCommand = "printf '@@os\\n'; if [ -r /etc/os-release ]; then cat /etc/os-release; fi; printf '@@uname\\n'; uname -sm; printf '@@cwd\\n'; pwd"

	StaticCommand = "printf '@@os\\n'; if [ -r /etc/os-release ]; then cat /etc/os-release; fi; printf '@@uname\\n'; uname -sm; printf '@@tz\\n'; date '+%z %Z'"

	FastCommand = "printf '@@uptime\\n'; cat /proc/uptime" +
		"; printf '@@cpu\\n'; cat /proc/stat" +
		"; printf '@@mem\\n'; cat /proc/meminfo" +
		"; printf '@@load\\n'; cat /proc/loadavg 2>/dev/null || :" +
		"; printf '@@net\\n'; cat /proc/net/dev" +
		"; printf '@@diskio\\n'; cat /proc/diskstats 2>/dev/null || :" +
		"; printf '@@gpu\\n'; if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null || :; fi" +
		"; printf '@@npu\\n'; if command -v npu-smi >/dev/null 2>&1; then npu-smi info 2>/dev/null || :; fi"

	DiskCommand = "printf '@@disk\\n'; LC_ALL=C df -P -l -B1 2>/dev/null || LC_ALL=C df -P -l -k 2>/dev/null || LC_ALL=C df -P -k || :"

	ProcsCommand = "printf '@@procs\\n'; ps -eo pid=,user=,pcpu=,pmem=,comm= --sort=-%cpu 2>/dev/null | head -n 10 || ps -eo pid=,user=,pcpu=,pmem=,comm= 2>/dev/null | head -n 10 || :"

	Command = IdentityCommand +
		"; printf '@@tz\\n'; date '+%z %Z'" +
		"; " + FastCommand +
		"; " + DiskCommand

	ProbeMetricsCommand = "printf '@@cpu1\\n'; cat /proc/stat" +
		"; printf '@@net1\\n'; cat /proc/net/dev" +
		"; printf '@@diskio1\\n'; cat /proc/diskstats 2>/dev/null || :" +
		"; sleep 0.2 2>/dev/null || sleep 1" +
		"; " + StaticCommand +
		"; " + FastCommand +
		"; " + DiskCommand

	diskCacheTTL = 30 * time.Second
)

type CollectOptions struct {
	IncludeProcs bool
	ForceDisk    bool
}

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
	if IsWindowsServer(client) {
		return windowsIdentity(ctx, client)
	}
	data, err := run(ctx, client, IdentityCommand)
	if err != nil {
		if wName, wVer, wCwd, wErr := windowsIdentity(ctx, client); wErr == nil && wName != "" {
			return wName, wVer, wCwd, nil
		}
		return "", "", "", err
	}
	parts := parseSections(string(data))
	name, version = osIdentity(parts)
	cwd = strings.TrimSpace(parts["cwd"])
	if cwd != "" {
		cwd = NormalizeRemotePath(cwd)
	}
	if name == "" {
		if wName, wVer, wCwd, wErr := windowsIdentity(ctx, client); wErr == nil && wName != "" {
			return wName, wVer, wCwd, nil
		}
	}
	return
}

type counters struct {
	total uint64
	idle  uint64
	valid bool
}

type sample struct {
	at            time.Time
	hasTotal      bool
	cpuTotal      counters
	cpuCores      []counters
	cpuExtras     map[string]counters
	network       []nicCounters
	diskIO        bool
	diskReadSect  uint64
	diskWriteSect uint64
}

type Collector struct {
	mu           sync.Mutex
	previous     sample
	isWindows    bool
	osChecked    bool
	staticLoaded bool
	osName       string
	osVersion    string
	timezone     string
	diskAt       time.Time
	diskTotal    uint64
	diskUsed     uint64
	disks        []model.DiskMount
}

func (c *Collector) Collect(ctx context.Context, client *ssh.Client, sessionID, ip string) (model.MonitorSnapshot, error) {
	return c.CollectWithOptions(ctx, client, sessionID, ip, CollectOptions{})
}

func (c *Collector) collectPOSIX(ctx context.Context, client *ssh.Client, needStatic, needDisk, includeProcs bool) (model.MonitorSnapshot, sample, bool, bool, error) {
	cmd := buildCollectCommand(needStatic, needDisk, includeProcs)
	data, err := run(ctx, client, cmd)
	if err != nil {
		return model.MonitorSnapshot{}, sample{}, false, false, err
	}
	return parseDetailed(string(data), time.Now(), c.previous)
}

func (c *Collector) collectWindows(ctx context.Context, client *ssh.Client, needStatic, needDisk, includeProcs bool) (model.MonitorSnapshot, sample, bool, bool, error) {
	cmd := buildWindowsCollectCommand(needStatic, needDisk, includeProcs)
	data, err := run(ctx, client, cmd)
	if err != nil {
		return model.MonitorSnapshot{}, sample{}, false, false, err
	}
	return parseWindowsSnapshot(string(data), time.Now(), c.previous)
}

func (c *Collector) CollectWithOptions(ctx context.Context, client *ssh.Client, sessionID, ip string, opts CollectOptions) (model.MonitorSnapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	now := time.Now()
	needStatic := !c.staticLoaded
	needDisk := opts.ForceDisk || c.diskAt.IsZero() || now.Sub(c.diskAt) >= diskCacheTTL

	if !c.osChecked && IsWindowsServer(client) {
		c.isWindows = true
		c.osChecked = true
	}

	var (
		snapshot  model.MonitorSnapshot
		next      sample
		hasStatic bool
		hasDisk   bool
		err       error
	)

	if c.isWindows {
		snapshot, next, hasStatic, hasDisk, err = c.collectWindows(ctx, client, needStatic, needDisk, opts.IncludeProcs)
	} else {
		snapshot, next, hasStatic, hasDisk, err = c.collectPOSIX(ctx, client, needStatic, needDisk, opts.IncludeProcs)
		if err == nil {
			c.osChecked = true
		} else if !c.osChecked {
			if wSnap, wNext, wStatic, wDisk, wErr := c.collectWindows(ctx, client, needStatic, needDisk, opts.IncludeProcs); wErr == nil {
				c.isWindows = true
				c.osChecked = true
				snapshot, next, hasStatic, hasDisk, err = wSnap, wNext, wStatic, wDisk, nil
			}
		}
	}
	if err != nil {
		return model.MonitorSnapshot{}, err
	}

	collectedAt := next.at
	if collectedAt.IsZero() {
		collectedAt = time.Now()
	}
	c.previous = next

	if hasStatic {
		if snapshot.OSName != "" {
			c.osName = snapshot.OSName
		}
		if snapshot.OSVersion != "" {
			c.osVersion = snapshot.OSVersion
		}
		if snapshot.Timezone != "" {
			c.timezone = snapshot.Timezone
		}
		c.staticLoaded = true
	} else {
		snapshot.OSName = c.osName
		snapshot.OSVersion = c.osVersion
		snapshot.Timezone = c.timezone
	}

	if hasDisk {
		c.diskAt = collectedAt
		c.diskTotal = snapshot.DiskTotalBytes
		c.diskUsed = snapshot.DiskUsedBytes
		c.disks = snapshot.Disks
	} else if !c.diskAt.IsZero() {
		snapshot.DiskTotalBytes = c.diskTotal
		snapshot.DiskUsedBytes = c.diskUsed
		snapshot.Disks = c.disks
	}

	snapshot.SessionID, snapshot.IP = sessionID, ip
	return snapshot, nil
}

// CollectProbeMetrics performs a single-session two-point sample (200ms delta)
// for host list metric probing without opening a second SSH session.
func CollectProbeMetrics(ctx context.Context, client *ssh.Client, ip string) (model.MonitorSnapshot, error) {
	if IsWindowsServer(client) {
		data, err := run(ctx, client, windowsProbeCommand())
		if err != nil {
			return model.MonitorSnapshot{}, err
		}
		snapshot, err := parseWindowsProbePair(string(data), time.Now())
		if err != nil {
			return model.MonitorSnapshot{}, err
		}
		snapshot.IP = ip
		return snapshot, nil
	}

	data, err := run(ctx, client, ProbeMetricsCommand)
	if err == nil {
		snapshot, parseErr := parseProbePair(string(data), time.Now())
		if parseErr == nil {
			snapshot.IP = ip
			return snapshot, nil
		}
		err = parseErr
	}

	if wData, wErr := run(ctx, client, windowsProbeCommand()); wErr == nil {
		if wSnap, wParseErr := parseWindowsProbePair(string(wData), time.Now()); wParseErr == nil {
			wSnap.IP = ip
			return wSnap, nil
		}
	}
	return model.MonitorSnapshot{}, err
}

func buildCollectCommand(needStatic, needDisk, includeProcs bool) string {
	var b strings.Builder
	b.Grow(len(StaticCommand) + len(FastCommand) + len(DiskCommand) + len(ProcsCommand) + 8)
	if needStatic {
		b.WriteString(StaticCommand)
		b.WriteString("; ")
	}
	b.WriteString(FastCommand)
	if needDisk {
		b.WriteString("; ")
		b.WriteString(DiskCommand)
	}
	if includeProcs {
		b.WriteString("; ")
		b.WriteString(ProcsCommand)
	}
	return b.String()
}

func parseProbePair(input string, now time.Time) (model.MonitorSnapshot, error) {
	parts := parseSections(input)
	var base sample
	if cpu1, ok := parts["cpu1"]; ok {
		base.at = now.Add(-200 * time.Millisecond)
		var dummy model.MonitorSnapshot
		parseCPU(cpu1, &dummy, &base, sample{})
	}
	if net1, ok := parts["net1"]; ok {
		if base.at.IsZero() {
			base.at = now.Add(-200 * time.Millisecond)
		}
		var dummy model.MonitorSnapshot
		parseNetwork(net1, &dummy, &base, sample{})
	}
	if dio1, ok := parts["diskio1"]; ok {
		if base.at.IsZero() {
			base.at = now.Add(-200 * time.Millisecond)
		}
		var dummy model.MonitorSnapshot
		parseDiskIO(dio1, &dummy, &base, sample{})
	}
	snapshot, _, _, _, err := parseFromParts(parts, now, base)
	return snapshot, err
}

func parseSections(input string) map[string]string {
	result := make(map[string]string, 10)
	s := input
	for {
		idx := strings.Index(s, "@@")
		if idx < 0 {
			break
		}
		s = s[idx+2:]
		nl := strings.IndexByte(s, '\n')
		if nl < 0 {
			break
		}
		key := strings.TrimSpace(s[:nl])
		s = s[nl+1:]
		next := strings.Index(s, "@@")
		var val string
		if next < 0 {
			val = s
			s = ""
		} else {
			val = s[:next]
			s = s[next:]
		}
		result[key] = strings.TrimSpace(val)
	}
	return result
}

func osIdentity(parts map[string]string) (string, string) {
	var name, version, versionID string
	osText := parts["os"]
	for len(osText) > 0 {
		var line string
		if nl := strings.IndexByte(osText, '\n'); nl >= 0 {
			line = osText[:nl]
			osText = osText[nl+1:]
		} else {
			line = osText
			osText = ""
		}
		k, v, found := strings.Cut(line, "=")
		if !found {
			continue
		}
		switch k {
		case "NAME", "VERSION", "VERSION_ID":
			v = strings.TrimSpace(v)
			if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
				if decoded, err := strconv.Unquote(v); err == nil {
					v = decoded
				}
			} else {
				v = strings.Trim(v, "'")
			}
			switch k {
			case "NAME":
				name = v
			case "VERSION":
				version = v
			case "VERSION_ID":
				versionID = v
			}
		}
	}
	if name == "" {
		name = parts["uname"]
	}
	if version == "" {
		version = versionID
	}
	return name, version
}

func parse(input string, now time.Time, previous sample) (model.MonitorSnapshot, sample, error) {
	result, next, _, _, err := parseDetailed(input, now, previous)
	return result, next, err
}

func parseDetailed(input string, now time.Time, previous sample) (model.MonitorSnapshot, sample, bool, bool, error) {
	parts := parseSections(input)
	return parseFromParts(parts, now, previous)
}

func parseFromParts(parts map[string]string, now time.Time, previous sample) (model.MonitorSnapshot, sample, bool, bool, error) {
	coreCap := len(previous.cpuCores)
	if coreCap < 4 {
		coreCap = 4
	}
	next := sample{at: now, cpuCores: make([]counters, 0, coreCap)}
	result := model.MonitorSnapshot{
		Timestamp: now.UnixMilli(),
		Timezone:  parts["tz"],
		CPUCores:  make([]float64, 0, coreCap),
		Disks:     []model.DiskMount{},
	}
	_, hasOS := parts["os"]
	_, hasUname := parts["uname"]
	_, hasTZ := parts["tz"]
	hasStatic := hasOS || hasUname || hasTZ
	if hasStatic {
		result.OSName, result.OSVersion = osIdentity(parts)
	}

	valid := false
	if upText := parts["uptime"]; upText != "" {
		tok, _ := nextField(upText)
		if tok != "" {
			if n, err := strconv.ParseFloat(tok, 64); err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) && n >= 0 {
				result.UptimeSeconds = n
				valid = true
			}
		}
	}

	parseCPU(parts["cpu"], &result, &next, previous)
	parseMemory(parts["mem"], &result)
	load, ok := parseLoad(parts["load"])
	result.LoadUnavailable = !ok
	result.Load1, result.Load5, result.Load15 = load[0], load[1], load[2]
	parseNetwork(parts["net"], &result, &next, previous)
	if dioText, ok := parts["diskio"]; ok && dioText != "" {
		parseDiskIO(dioText, &result, &next, previous)
	}
	if gpuText, ok := parts["gpu"]; ok && gpuText != "" {
		parseNvidiaGPUs(gpuText, &result)
	}
	if npuText, ok := parts["npu"]; ok && npuText != "" {
		parseAscendNPUs(npuText, &result)
	}
	diskText, hasDisk := parts["disk"]
	if hasDisk {
		parseDisks(diskText, &result)
	}
	if procsText, ok := parts["procs"]; ok && procsText != "" {
		parseProcs(procsText, &result)
	}

	if !valid && !next.hasTotal && len(next.cpuCores) == 0 && len(next.cpuExtras) == 0 && result.MemTotalBytes == 0 && len(result.Disks) == 0 && len(next.network) == 0 {
		return result, next, hasStatic, hasDisk, fmt.Errorf("no usable monitor counters")
	}
	return result, next, hasStatic, hasDisk, nil
}

func nextField(s string) (field, rest string) {
	i := 0
	n := len(s)
	for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r') {
		i++
	}
	if i >= n {
		return "", ""
	}
	j := i
	for j < n && s[j] != ' ' && s[j] != '\t' && s[j] != '\r' {
		j++
	}
	return s[i:j], s[j:]
}

func parseUintASCII(s string) (uint64, bool) {
	if len(s) == 0 {
		return 0, false
	}
	var v uint64
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		v = v*10 + uint64(c-'0')
	}
	return v, true
}

func parseCPU(input string, result *model.MonitorSnapshot, next *sample, previous sample) {
	result.CPUTotalPercent = math.NaN()
	s := input
	for len(s) > 0 {
		var line string
		if nl := strings.IndexByte(s, '\n'); nl >= 0 {
			line = s[:nl]
			s = s[nl+1:]
		} else {
			line = s
			s = ""
		}
		key, rest := nextField(line)
		if len(key) < 3 || key[0] != 'c' || key[1] != 'p' || key[2] != 'u' {
			continue
		}
		var current counters
		count := 0
		ok := true
		for count < 8 {
			var tok string
			tok, rest = nextField(rest)
			if tok == "" {
				break
			}
			val, validNum := parseUintASCII(tok)
			if !validNum {
				ok = false
				break
			}
			current.total += val
			if count == 3 || count == 4 {
				current.idle += val
			}
			count++
		}
		if !ok || count < 4 {
			continue
		}
		current.valid = true

		if key == "cpu" {
			next.hasTotal = true
			next.cpuTotal = current
			result.CPUTotalPercent = cpuDeltaPercent(current, previous.cpuTotal, previous.hasTotal)
			continue
		}

		if idx, validIdx := parseUintASCII(key[3:]); validIdx && idx < 4096 {
			coreIdx := int(idx)
			for len(next.cpuCores) <= coreIdx {
				next.cpuCores = append(next.cpuCores, counters{})
			}
			next.cpuCores[coreIdx] = current
			var prev counters
			hasPrev := coreIdx < len(previous.cpuCores) && previous.cpuCores[coreIdx].valid
			if hasPrev {
				prev = previous.cpuCores[coreIdx]
			}
			result.CPUCores = append(result.CPUCores, cpuDeltaPercent(current, prev, hasPrev))
			continue
		}

		if next.cpuExtras == nil {
			next.cpuExtras = make(map[string]counters)
		}
		next.cpuExtras[key] = current
		prev, hasPrev := previous.cpuExtras[key]
		result.CPUCores = append(result.CPUCores, cpuDeltaPercent(current, prev, hasPrev))
	}
	normalizeCPU(result)
}

func cpuDeltaPercent(current, prev counters, hasPrev bool) float64 {
	if hasPrev && current.total > prev.total && current.idle >= prev.idle {
		total := current.total - prev.total
		if idle := current.idle - prev.idle; idle <= total {
			return 100 * float64(total-idle) / float64(total)
		}
	}
	return math.NaN()
}

// JSON 数值沿用原字段，缺测单独标记，保留真实的空闲读数。
func normalizeCPU(result *model.MonitorSnapshot) {
	if !validPercent(result.CPUTotalPercent) {
		result.CPUUnavailable = true
		result.CPUTotalPercent = 0
	}
	for i, value := range result.CPUCores {
		if !validPercent(value) {
			result.UnavailableCores = append(result.UnavailableCores, i)
			result.CPUCores[i] = 0
		}
	}
}

func parseMemory(input string, result *model.MonitorSnapshot) {
	var (
		hasTotal, hasAvail bool
		memTotal           uint64
		memAvailable       uint64
		memFree            uint64
		buffers            uint64
		cached             uint64
		sReclaimable       uint64
		shmem              uint64
		swapTotal          uint64
		swapFree           uint64
	)
	s := input
	for len(s) > 0 {
		var line string
		if nl := strings.IndexByte(s, '\n'); nl >= 0 {
			line = s[:nl]
			s = s[nl+1:]
		} else {
			line = s
			s = ""
		}
		key, rest := nextField(line)
		if key == "" {
			continue
		}
		switch key {
		case "MemTotal:", "MemAvailable:", "MemFree:", "Buffers:", "Cached:", "SReclaimable:", "Shmem:", "SwapTotal:", "SwapFree:":
			valTok, _ := nextField(rest)
			n, ok := parseUintASCII(valTok)
			if !ok {
				continue
			}
			bytesVal := n * 1024
			switch key {
			case "MemTotal:":
				memTotal = bytesVal
				hasTotal = true
			case "MemAvailable:":
				memAvailable = bytesVal
				hasAvail = true
			case "MemFree:":
				memFree = bytesVal
			case "Buffers:":
				buffers = bytesVal
			case "Cached:":
				cached = bytesVal
			case "SReclaimable:":
				sReclaimable = bytesVal
			case "Shmem:":
				shmem = bytesVal
			case "SwapTotal:":
				swapTotal = bytesVal
			case "SwapFree:":
				swapFree = bytesVal
			}
		}
	}
	if !hasTotal {
		return
	}
	cache := cached + sReclaimable
	cache -= min(cache, shmem)
	result.MemTotalBytes = memTotal
	result.MemCachedBytes = cache
	result.MemFreeBytes = memFree
	available := memAvailable
	if !hasAvail {
		available = memFree + buffers + cache
	}
	result.MemUsedBytes = memTotal - min(memTotal, available)
	result.SwapTotalBytes = swapTotal
	result.SwapUsedBytes = swapTotal - min(swapTotal, swapFree)
}

func parseLoad(input string) ([3]float64, bool) {
	var load [3]float64
	for i := range load {
		var field string
		field, input = nextField(input)
		v, err := strconv.ParseFloat(field, 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return [3]float64{}, false
		}
		load[i] = v
	}
	return load, true
}

func isVirtualInterface(name string) bool {
	if name == "lo" {
		return true
	}
	return strings.HasPrefix(name, "docker") ||
		strings.HasPrefix(name, "br-") ||
		strings.HasPrefix(name, "veth") ||
		strings.HasPrefix(name, "virbr") ||
		strings.HasPrefix(name, "cali") ||
		strings.HasPrefix(name, "flannel") ||
		strings.HasPrefix(name, "cni") ||
		strings.HasPrefix(name, "kube-")
}

func parseNetwork(input string, result *model.MonitorSnapshot, next *sample, previous sample) {
	if strings.IndexByte(input, '|') < 0 {
		updateNetwork(result, next, previous)
		return
	}
	s := input
	for len(s) > 0 {
		var line string
		if nl := strings.IndexByte(s, '\n'); nl >= 0 {
			line = s[:nl]
			s = s[nl+1:]
		} else {
			line = s
			s = ""
		}
		colon := strings.IndexByte(line, ':')
		if colon < 0 {
			continue
		}
		iface := strings.TrimSpace(line[:colon])
		if iface == "" || isVirtualInterface(iface) {
			continue
		}
		rest := line[colon+1:]
		var rx, tx uint64
		count := 0
		ok := true
		for count < 16 {
			var tok string
			tok, rest = nextField(rest)
			if tok == "" {
				ok = false
				break
			}
			if count == 0 {
				var valid bool
				rx, valid = parseUintASCII(tok)
				if !valid {
					ok = false
					break
				}
			} else if count == 8 {
				var valid bool
				tx, valid = parseUintASCII(tok)
				if !valid {
					ok = false
					break
				}
			}
			count++
		}
		if !ok {
			continue
		}
		next.network = append(next.network, nicCounters{strings.Clone(iface), rx, tx})
	}
	updateNetwork(result, next, previous)
}

type nicCounters struct {
	name   string
	rx, tx uint64
}

func sortNetwork(nics []nicCounters) {
	slices.SortFunc(nics, func(a, b nicCounters) int { return strings.Compare(a.name, b.name) })
}

func networkName(nics []nicCounters) string {
	if len(nics) == 0 {
		return ""
	}
	if len(nics) == 1 {
		return nics[0].name
	}
	var name strings.Builder
	for i, nic := range nics {
		if i > 0 {
			name.WriteString(", ")
		}
		name.WriteString(nic.name)
	}
	return name.String()
}

// 同一组网卡逐卡比较。先合计会让一张网卡的增长掩盖另一张的计数回退。
func networkRates(prev, next []nicCounters, seconds float64) (rx, tx float64) {
	if seconds <= 0 || len(next) == 0 || len(prev) != len(next) {
		return math.NaN(), math.NaN()
	}
	for i, cur := range next {
		old := prev[i]
		if cur.name != old.name {
			return math.NaN(), math.NaN()
		}
		if cur.rx < old.rx {
			rx = math.NaN()
		} else {
			rx += float64(cur.rx - old.rx)
		}
		if cur.tx < old.tx {
			tx = math.NaN()
		} else {
			tx += float64(cur.tx - old.tx)
		}
	}
	return rx / seconds, tx / seconds
}

func updateNetwork(result *model.MonitorSnapshot, next *sample, previous sample) {
	sortNetwork(next.network)
	result.NetworkInterface = networkName(next.network)
	result.NetworkTotalsUnavailable = len(next.network) == 0
	for _, nic := range next.network {
		result.NetRxTotalBytes += nic.rx
		result.NetTxTotalBytes += nic.tx
	}
	rx, tx := networkRates(previous.network, next.network, next.at.Sub(previous.at).Seconds())
	setNetworkRates(result, rx, tx)
}

func setNetworkRates(result *model.MonitorSnapshot, rx, tx float64) {
	result.NetRxUnavailable = math.IsNaN(rx) || math.IsInf(rx, 0) || rx < 0
	result.NetTxUnavailable = math.IsNaN(tx) || math.IsInf(tx, 0) || tx < 0
	if !result.NetRxUnavailable {
		result.NetRxBytesPerSec = rx
	}
	if !result.NetTxUnavailable {
		result.NetTxBytesPerSec = tx
	}
}

func parseDisks(input string, result *model.MonitorSnapshot) {
	if input == "" {
		return
	}
	nl := strings.IndexByte(input, '\n')
	if nl < 0 {
		return
	}
	header := strings.ToLower(input[:nl])
	unit := uint64(1)
	if strings.Contains(header, "1024-blocks") || strings.Contains(header, "1k-blocks") {
		unit = 1024
	}
	seen := make(map[string]bool, 8)
	s := input[nl+1:]
	for len(s) > 0 {
		var line string
		if idx := strings.IndexByte(s, '\n'); idx >= 0 {
			line = s[:idx]
			s = s[idx+1:]
		} else {
			line = s
			s = ""
		}
		fs, rest := nextField(line)
		t1, rest := nextField(rest)
		t2, rest := nextField(rest)
		_, rest = nextField(rest) // available
		_, rest = nextField(rest) // capacity
		mount := strings.TrimSpace(rest)
		if fs == "" || mount == "" {
			continue
		}
		total, ok1 := parseUintASCII(t1)
		used, ok2 := parseUintASCII(t2)
		if !ok1 || !ok2 {
			continue
		}
		total *= unit
		used *= unit
		if total == 0 {
			continue
		}
		result.Disks = append(result.Disks, model.DiskMount{
			Filesystem: fs,
			MountPoint: mount,
			TotalBytes: total,
			UsedBytes:  used,
			Percent:    percentage(used, total),
		})
		if !seen[fs] {
			seen[fs] = true
			result.DiskTotalBytes += total
			result.DiskUsedBytes += used
		}
	}
}

func parseProcs(input string, result *model.MonitorSnapshot) {
	procs := make([]model.ProcInfo, 0, 10)
	s := input
	for len(s) > 0 && len(procs) < 10 {
		var line string
		if nl := strings.IndexByte(s, '\n'); nl >= 0 {
			line = s[:nl]
			s = s[nl+1:]
		} else {
			line = s
			s = ""
		}
		pidTok, rest := nextField(line)
		pid, err := strconv.Atoi(pidTok)
		if err != nil || pid <= 0 {
			continue
		}
		user, rest := nextField(rest)
		cpuTok, rest := nextField(rest)
		memTok, rest := nextField(rest)
		cmd := strings.TrimSpace(rest)
		if user == "" || cmd == "" {
			continue
		}
		cpuPct, err1 := strconv.ParseFloat(cpuTok, 64)
		memPct, err2 := strconv.ParseFloat(memTok, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		procs = append(procs, model.ProcInfo{
			PID:        pid,
			User:       user,
			CPUPercent: cpuPct,
			MemPercent: memPct,
			Command:    cmd,
		})
	}
	if len(procs) > 0 {
		result.TopProcs = procs
	}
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
