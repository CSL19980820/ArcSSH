package monitor

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/crypto/ssh"
)

// ----------------------------------------------------------------------------
// 1. /proc/diskstats 硬件块设备读写吞吐 + NVIDIA GPU / 华为昇腾 NPU 解析
// ----------------------------------------------------------------------------

// isPhysicalBlockDevice filters out virtual devices (loop, ram, dm-, sr, zram)
// and disk partitions (sda1, vda2, nvme0n1p1) to avoid double counting I/O.
func isPhysicalBlockDevice(name string) bool {
	if name == "" {
		return false
	}
	for _, prefix := range []string{"loop", "ram", "dm-", "sr", "zram", "fd", "md", "nbd"} {
		if strings.HasPrefix(name, prefix) {
			return false
		}
	}
	// NVMe / mmcblk partitions end with p<digits>, e.g., nvme0n1p1, mmcblk0p2
	if strings.HasPrefix(name, "nvme") || strings.HasPrefix(name, "mmcblk") {
		if idx := strings.LastIndexByte(name, 'p'); idx > 0 && idx < len(name)-1 {
			allDigits := true
			for i := idx + 1; i < len(name); i++ {
				if name[i] < '0' || name[i] > '9' {
					allDigits = false
					break
				}
			}
			if allDigits {
				return false
			}
		}
		return true
	}
	// Standard SCSI/VirtIO/Xen whole disks (sda, vda, xvda, hda) have no trailing digits.
	for _, prefix := range []string{"sd", "vd", "xvd", "hd"} {
		if strings.HasPrefix(name, prefix) {
			last := name[len(name)-1]
			return last < '0' || last > '9'
		}
	}
	return false
}

func parseDiskIO(input string, result *model.MonitorSnapshot, next *sample, previous sample) {
	var totalReadSect, totalWriteSect uint64
	found := false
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
		// /proc/diskstats fields:
		// 0:major 1:minor 2:name 3:reads 4:reads_merged 5:sectors_read 6:ms_reading
		// 7:writes 8:writes_merged 9:sectors_written ...
		fields := strings.Fields(line)
		if len(fields) < 10 {
			continue
		}
		dev := fields[2]
		if !isPhysicalBlockDevice(dev) {
			continue
		}
		readSect, ok1 := parseUintASCII(fields[5])
		writeSect, ok2 := parseUintASCII(fields[9])
		if !ok1 || !ok2 {
			continue
		}
		totalReadSect += readSect
		totalWriteSect += writeSect
		found = true
	}
	if !found {
		return
	}
	next.diskIO = true
	next.diskReadSect = totalReadSect
	next.diskWriteSect = totalWriteSect

	if seconds := next.at.Sub(previous.at).Seconds(); previous.diskIO && seconds > 0 {
		if next.diskReadSect >= previous.diskReadSect {
			result.DiskReadBps = float64(next.diskReadSect-previous.diskReadSect) * 512.0 / seconds
		}
		if next.diskWriteSect >= previous.diskWriteSect {
			result.DiskWriteBps = float64(next.diskWriteSect-previous.diskWriteSect) * 512.0 / seconds
		}
	}
}

func parseNvidiaGPUs(input string, result *model.MonitorSnapshot) {
	for _, line := range strings.Split(input, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, ",")
		if len(parts) < 5 {
			continue
		}
		name := strings.TrimSpace(parts[0])
		if name == "" {
			continue
		}
		util, _ := parseFloatLoose(parts[1])
		memUsed, _ := parseFloatLoose(parts[2])
		memTotal, _ := parseFloatLoose(parts[3])
		temp, _ := parseFloatLoose(parts[4])
		result.Gpus = append(result.Gpus, model.GpuMetric{
			Name:       name,
			UtilPct:    util,
			MemUsedMB:  memUsed,
			MemTotalMB: memTotal,
			TempC:      temp,
			Vendor:     "nvidia",
		})
	}
}

var (
	npuNameTempRe = regexp.MustCompile(`^\|\s*\d+\s+([A-Za-z0-9_.-]+)\s+\|\s*\S+\s+\|\s*[\d.]+\s+(\d+)\s+`)
	npuMemUtilRe  = regexp.MustCompile(`\|\s*\d+\s+\|\s*[\dA-Fa-f:.]+\s+\|\s*(\d+)\s+\d+\s*/\s*\d+\s+(\d+)\s*/\s*(\d+)`)
)

func parseAscendNPUs(input string, result *model.MonitorSnapshot) {
	lines := strings.Split(input, "\n")
	var pendingName string
	var pendingTemp float64
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "+") {
			continue
		}
		if m := npuNameTempRe.FindStringSubmatch(line); len(m) >= 3 {
			pendingName = "Ascend " + strings.TrimSpace(m[1])
			pendingTemp, _ = strconv.ParseFloat(m[2], 64)
			continue
		}
		if pendingName != "" {
			if m := npuMemUtilRe.FindStringSubmatch(line); len(m) >= 4 {
				util, _ := strconv.ParseFloat(m[1], 64)
				used, _ := strconv.ParseFloat(m[2], 64)
				total, _ := strconv.ParseFloat(m[3], 64)
				result.Gpus = append(result.Gpus, model.GpuMetric{
					Name:       pendingName,
					UtilPct:    util,
					MemUsedMB:  used,
					MemTotalMB: total,
					TempC:      pendingTemp,
					Vendor:     "huawei-ascend",
				})
				pendingName = ""
				pendingTemp = 0
			}
		}
	}
}

func parseFloatLoose(s string) (float64, bool) {
	t := strings.TrimSpace(s)
	if t == "" || strings.EqualFold(t, "n/a") || strings.EqualFold(t, "[n/a]") {
		return 0, false
	}
	v, err := strconv.ParseFloat(t, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

// ----------------------------------------------------------------------------
// 2. 受控系统运维操作执行器（进程/端口/systemd/Docker，强制 readOnly/isProduction 校验）
// ----------------------------------------------------------------------------

var (
	ErrReadOnlyHost          = errors.New("operation blocked: host is in read-only mode")
	ErrProductionConfirmReq  = errors.New("operation blocked: production host requires explicit confirmation")
	ErrInvalidSignal         = errors.New("unsupported process signal")
	ErrInvalidUnitName       = errors.New("invalid systemd unit name")
	ErrInvalidContainerID    = errors.New("invalid container identifier")
	ErrInvalidOpsAction      = errors.New("unsupported control action")

	safeUnitNameRe    = regexp.MustCompile(`^[A-Za-z0-9@._:-]{1,128}$`)
	safeContainerIDRe = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)
	allowedSignals    = map[string]bool{
		"TERM": true,
		"KILL": true,
		"HUP":  true,
		"INT":  true,
		"STOP": true,
		"CONT": true,
	}
	allowedServiceActions = map[string]bool{
		"start":   true,
		"stop":    true,
		"restart": true,
		"reload":  true,
	}
	allowedContainerActions = map[string]bool{
		"start":   true,
		"stop":    true,
		"restart": true,
	}
)

// GuardMutation enforces ArcSSH's non-bypassable read-only hard lock and
// production confirmation requirement on every mutating system operation.
func GuardMutation(host model.HostConfig, confirmProduction bool) error {
	if host.ReadOnly {
		return ErrReadOnlyHost
	}
	if host.IsProduction && !confirmProduction {
		return ErrProductionConfirmReq
	}
	return nil
}

// SysProcess represents a detailed process entry for the interactive ops panel.
type SysProcess struct {
	PID        int     `json:"pid"`
	User       string  `json:"user"`
	CPUPercent float64 `json:"cpuPercent"`
	MemPercent float64 `json:"memPercent"`
	State      string  `json:"state"`
	Command    string  `json:"command"`
}

// ListeningPort represents a bound TCP/UDP listening socket on the remote host.
type ListeningPort struct {
	Proto   string `json:"proto"`
	Address string `json:"address"`
	Port    int    `json:"port"`
	PID     int    `json:"pid,omitempty"`
	Process string `json:"process,omitempty"`
}

// SystemdUnit represents a systemd service entry.
type SystemdUnit struct {
	Unit        string `json:"unit"`
	Load        string `json:"load"`
	Active      string `json:"active"`
	Sub         string `json:"sub"`
	Description string `json:"description"`
}

// ContainerInfo represents a Docker/Podman container entry.
type ContainerInfo struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Image   string `json:"image"`
	Status  string `json:"status"`
	State   string `json:"state"`
	Ports   string `json:"ports"`
	Runtime string `json:"runtime"` // "docker" | "podman"
}

func isWindowsTarget(client *ssh.Client, host model.HostConfig) bool {
	return IsWindowsServer(client) || strings.EqualFold(strings.TrimSpace(host.OSHint), "windows")
}

// ListProcesses lists up to limit processes sorted by CPU usage.
func ListProcesses(ctx context.Context, client *ssh.Client, limit int) ([]SysProcess, error) {
	if limit <= 0 || limit > 300 {
		limit = 100
	}
	if IsWindowsServer(client) {
		return listWindowsProcesses(ctx, client, limit)
	}
	cmd := fmt.Sprintf("LC_ALL=C ps -eo pid=,user=,pcpu=,pmem=,stat=,args= --sort=-%%cpu 2>/dev/null | head -n %d || LC_ALL=C ps -eo pid=,user=,pcpu=,pmem=,stat=,comm= 2>/dev/null | head -n %d", limit, limit)
	out, err := run(ctx, client, cmd)
	if err != nil {
		if wList, wErr := listWindowsProcesses(ctx, client, limit); wErr == nil {
			return wList, nil
		}
		return nil, err
	}
	return ParseProcessesOutput(string(out)), nil
}

// ParseProcessesOutput parses ps output into SysProcess records.
func ParseProcessesOutput(raw string) []SysProcess {
	var list []SysProcess
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		pidTok, rest := nextField(line)
		pid, err := strconv.Atoi(pidTok)
		if err != nil || pid <= 0 {
			continue
		}
		user, rest := nextField(rest)
		cpuTok, rest := nextField(rest)
		memTok, rest := nextField(rest)
		stat, rest := nextField(rest)
		cmd := strings.TrimSpace(rest)
		if user == "" || cmd == "" {
			continue
		}
		cpuPct, _ := strconv.ParseFloat(cpuTok, 64)
		memPct, _ := strconv.ParseFloat(memTok, 64)
		list = append(list, SysProcess{
			PID:        pid,
			User:       user,
			CPUPercent: cpuPct,
			MemPercent: memPct,
			State:      stat,
			Command:    cmd,
		})
	}
	return list
}

// SignalProcess sends an allowlisted POSIX signal to a remote PID after passing
// the mandatory readOnly/isProduction safety guard.
func SignalProcess(ctx context.Context, client *ssh.Client, host model.HostConfig, pid int, signal string, confirmProduction bool) error {
	if err := GuardMutation(host, confirmProduction); err != nil {
		return err
	}
	if pid <= 1 {
		return errors.New("refusing to signal PID <= 1")
	}
	sig := strings.ToUpper(strings.TrimPrefix(strings.TrimSpace(signal), "SIG"))
	if !allowedSignals[sig] {
		return fmt.Errorf("%w: %s", ErrInvalidSignal, signal)
	}
	if isWindowsTarget(client, host) {
		return signalWindowsProcess(ctx, client, pid, sig)
	}
	_, err := run(ctx, client, fmt.Sprintf("kill -s %s %d", sig, pid))
	return err
}

// ListListeningPorts queries listening TCP/UDP sockets via ss (with netstat fallback).
func ListListeningPorts(ctx context.Context, client *ssh.Client) ([]ListeningPort, error) {
	if IsWindowsServer(client) {
		return listWindowsListeningPorts(ctx, client)
	}
	cmd := "LC_ALL=C ss -tulnpH 2>/dev/null || LC_ALL=C netstat -tulnp 2>/dev/null || :"
	out, err := run(ctx, client, cmd)
	if err != nil {
		if wPorts, wErr := listWindowsListeningPorts(ctx, client); wErr == nil {
			return wPorts, nil
		}
		return nil, err
	}
	return ParseListeningPortsOutput(string(out)), nil
}

var (
	ssProcRe      = regexp.MustCompile(`"([^"]+)",pid=(\d+)`)
	netstatProcRe = regexp.MustCompile(`^(\d+)/(.+)$`)
)

// ParseListeningPortsOutput parses ss -tulnpH or netstat -tulnp output.
func ParseListeningPortsOutput(raw string) []ListeningPort {
	var out []ListeningPort
	seen := make(map[string]bool)
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "Netid") || strings.HasPrefix(line, "Proto") || strings.HasPrefix(line, "Active") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		proto := strings.ToLower(fields[0])
		if !strings.HasPrefix(proto, "tcp") && !strings.HasPrefix(proto, "udp") {
			continue
		}
		// ss: proto state recv-q send-q local-addr peer-addr [users:((...))]
		// netstat: proto recv-q send-q local-addr foreign-addr [state] [pid/prog]
		localField := fields[4]
		if strings.Contains(fields[3], ":") && !strings.Contains(fields[4], ":") {
			localField = fields[3]
		} else if len(fields) >= 6 && (fields[5] == "LISTEN" || fields[5] == "ESTABLISHED") {
			localField = fields[3]
		}
		addr, port := splitHostPortLoose(localField)
		if port <= 0 {
			continue
		}
		var pid int
		var proc string
		if m := ssProcRe.FindStringSubmatch(line); len(m) >= 3 {
			proc = m[1]
			pid, _ = strconv.Atoi(m[2])
		} else {
			last := fields[len(fields)-1]
			if m := netstatProcRe.FindStringSubmatch(last); len(m) >= 3 {
				pid, _ = strconv.Atoi(m[1])
				proc = m[2]
			}
		}
		key := fmt.Sprintf("%s|%s|%d|%d", proto, addr, port, pid)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, ListeningPort{
			Proto:   proto,
			Address: addr,
			Port:    port,
			PID:     pid,
			Process: proc,
		})
	}
	return out
}

func splitHostPortLoose(s string) (string, int) {
	idx := strings.LastIndexByte(s, ':')
	if idx < 0 {
		return "", 0
	}
	addr := strings.Trim(s[:idx], "[]")
	if addr == "*" || addr == "" {
		addr = "0.0.0.0"
	}
	port, err := strconv.Atoi(s[idx+1:])
	if err != nil || port < 1 || port > 65535 {
		return "", 0
	}
	return addr, port
}

// ListSystemdUnits lists systemd service units on the remote host.
func ListSystemdUnits(ctx context.Context, client *ssh.Client) ([]SystemdUnit, error) {
	if IsWindowsServer(client) {
		return listWindowsServices(ctx, client)
	}
	cmd := "if command -v systemctl >/dev/null 2>&1; then LC_ALL=C systemctl list-units --type=service --all --no-pager --no-legend --plain 2>/dev/null | head -n 150; fi"
	out, err := run(ctx, client, cmd)
	if err != nil {
		if wUnits, wErr := listWindowsServices(ctx, client); wErr == nil {
			return wUnits, nil
		}
		return nil, err
	}
	return ParseSystemdUnitsOutput(string(out)), nil
}

// ParseSystemdUnitsOutput parses systemctl list-units plain output.
func ParseSystemdUnitsOutput(raw string) []SystemdUnit {
	var out []SystemdUnit
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		unit, rest := nextField(line)
		load, rest := nextField(rest)
		active, rest := nextField(rest)
		sub, rest := nextField(rest)
		desc := strings.TrimSpace(rest)
		if unit == "" || !strings.HasSuffix(unit, ".service") {
			continue
		}
		out = append(out, SystemdUnit{
			Unit:        unit,
			Load:        load,
			Active:      active,
			Sub:         sub,
			Description: desc,
		})
	}
	return out
}

// ControlSystemdUnit executes start/stop/restart/reload on a validated systemd unit
// after enforcing readOnly and production confirmation guards.
func ControlSystemdUnit(ctx context.Context, client *ssh.Client, host model.HostConfig, unit, action string, confirmProduction bool) error {
	if err := GuardMutation(host, confirmProduction); err != nil {
		return err
	}
	unit = strings.TrimSpace(unit)
	action = strings.ToLower(strings.TrimSpace(action))
	if !safeUnitNameRe.MatchString(unit) {
		return fmt.Errorf("%w: %q", ErrInvalidUnitName, unit)
	}
	if !allowedServiceActions[action] {
		return fmt.Errorf("%w: %q", ErrInvalidOpsAction, action)
	}
	if isWindowsTarget(client, host) {
		return controlWindowsService(ctx, client, unit, action)
	}
	_, err := run(ctx, client, fmt.Sprintf("systemctl %s '%s'", action, unit))
	return err
}

// ListContainers discovers Docker or Podman containers on the remote host.
func ListContainers(ctx context.Context, client *ssh.Client) ([]ContainerInfo, error) {
	if IsWindowsServer(client) {
		return listWindowsContainers(ctx, client)
	}
	cmd := `if command -v docker >/dev/null 2>&1; then printf '@@rt\ndocker\n@@ps\n'; docker ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.State}}|{{.Ports}}' 2>/dev/null || :; elif command -v podman >/dev/null 2>&1; then printf '@@rt\npodman\n@@ps\n'; podman ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.State}}|{{.Ports}}' 2>/dev/null || :; fi`
	out, err := run(ctx, client, cmd)
	if err != nil {
		if wList, wErr := listWindowsContainers(ctx, client); wErr == nil {
			return wList, nil
		}
		return nil, err
	}
	parts := parseSections(string(out))
	rt := strings.TrimSpace(parts["rt"])
	if rt == "" {
		return []ContainerInfo{}, nil
	}
	return ParseContainersOutput(parts["ps"], rt), nil
}

// ParseContainersOutput parses pipe-delimited docker/podman ps output.
func ParseContainersOutput(raw, runtimeName string) []ContainerInfo {
	var out []ContainerInfo
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.SplitN(line, "|", 6)
		if len(cols) < 5 {
			continue
		}
		ports := ""
		if len(cols) >= 6 {
			ports = strings.TrimSpace(cols[5])
		}
		out = append(out, ContainerInfo{
			ID:      strings.TrimSpace(cols[0]),
			Name:    strings.TrimSpace(cols[1]),
			Image:   strings.TrimSpace(cols[2]),
			Status:  strings.TrimSpace(cols[3]),
			State:   strings.TrimSpace(cols[4]),
			Ports:   ports,
			Runtime: runtimeName,
		})
	}
	return out
}

// ControlContainer runs start/stop/restart on a validated Docker/Podman container
// after enforcing readOnly and production confirmation guards.
func ControlContainer(ctx context.Context, client *ssh.Client, host model.HostConfig, runtimeName, containerID, action string, confirmProduction bool) error {
	if err := GuardMutation(host, confirmProduction); err != nil {
		return err
	}
	rt := strings.ToLower(strings.TrimSpace(runtimeName))
	if rt != "docker" && rt != "podman" {
		rt = "docker"
	}
	containerID = strings.TrimSpace(containerID)
	action = strings.ToLower(strings.TrimSpace(action))
	if !safeContainerIDRe.MatchString(containerID) {
		return fmt.Errorf("%w: %q", ErrInvalidContainerID, containerID)
	}
	if !allowedContainerActions[action] {
		return fmt.Errorf("%w: %q", ErrInvalidOpsAction, action)
	}
	if isWindowsTarget(client, host) {
		return controlWindowsContainer(ctx, client, rt, containerID, action)
	}
	_, err := run(ctx, client, fmt.Sprintf("%s %s '%s'", rt, action, containerID))
	return err
}

// FetchContainerLogs fetches the last tailLines lines of logs for a container (read-only).
func FetchContainerLogs(ctx context.Context, client *ssh.Client, runtimeName, containerID string, tailLines int) (string, error) {
	rt := strings.ToLower(strings.TrimSpace(runtimeName))
	if rt != "docker" && rt != "podman" {
		rt = "docker"
	}
	containerID = strings.TrimSpace(containerID)
	if !safeContainerIDRe.MatchString(containerID) {
		return "", fmt.Errorf("%w: %q", ErrInvalidContainerID, containerID)
	}
	if tailLines <= 0 || tailLines > 1000 {
		tailLines = 200
	}
	if IsWindowsServer(client) {
		return fetchWindowsContainerLogs(ctx, client, rt, containerID, tailLines)
	}
	out, err := run(ctx, client, fmt.Sprintf("%s logs --tail %d '%s' 2>&1", rt, tailLines, containerID))
	if err != nil {
		if wLogs, wErr := fetchWindowsContainerLogs(ctx, client, rt, containerID, tailLines); wErr == nil {
			return wLogs, nil
		}
	}
	return string(out), err
}
