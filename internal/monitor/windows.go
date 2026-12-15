package monitor

import (
	"arcssh/internal/model"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"golang.org/x/crypto/ssh"
)

// IsWindowsServer performs zero-RTT detection of a Windows OpenSSH server from
// its SSH server version banner.
func IsWindowsServer(client *ssh.Client) bool {
	if client == nil {
		return false
	}
	return strings.Contains(strings.ToLower(string(client.ServerVersion())), "windows")
}

// EncodePowerShellCommand encodes a UTF-8 PowerShell script as UTF-16LE Base64
// and wraps it in a cross-shell invocation compatible with cmd.exe, powershell.exe,
// and pwsh.exe.
func EncodePowerShellCommand(script string) string {
	units := utf16.Encode([]rune(script))
	raw := make([]byte, len(units)*2)
	for i, u := range units {
		binary.LittleEndian.PutUint16(raw[i*2:], u)
	}
	return "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " +
		base64.StdEncoding.EncodeToString(raw)
}

func encodePowerShellCommand(script string) string {
	return EncodePowerShellCommand(script)
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// isWindowsDrivePath reports whether raw represents a Windows drive-qualified path
// in native ("C:", "C:\", "C:/Users/Admin") or normalized ("/C:", "/C:/", "/C:/Users/Admin") form.
func isWindowsDrivePath(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	s = strings.ReplaceAll(s, "\\", "/")
	if len(s) >= 3 && s[0] == '/' && isASCIILetter(s[1]) && s[2] == ':' {
		return len(s) == 3 || s[3] == '/'
	}
	if len(s) >= 2 && isASCIILetter(s[0]) && s[1] == ':' {
		return len(s) == 2 || s[2] == '/'
	}
	return false
}

// NormalizeRemotePath normalizes Windows drive paths and POSIX remote paths into
// a consistent slash form: drive roots become "/C:/", drive subpaths become
// "/C:/Users/Admin", and POSIX paths keep "/..." semantics.
func NormalizeRemotePath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\\", "/")

	var drive, rest string
	switch {
	case len(s) >= 3 && s[0] == '/' && isASCIILetter(s[1]) && s[2] == ':' && (len(s) == 3 || s[3] == '/'):
		drive = strings.ToUpper(s[1:2])
		rest = s[3:]
	case len(s) >= 2 && isASCIILetter(s[0]) && s[1] == ':' && (len(s) == 2 || s[2] == '/'):
		drive = strings.ToUpper(s[0:1])
		rest = s[2:]
	default:
		return path.Clean(s)
	}

	sub := path.Clean("/" + rest)
	if sub == "/" || sub == "" || sub == "." {
		return "/" + drive + ":/"
	}
	return "/" + drive + ":" + sub
}

const windowsIdentityScript = `
$o = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
if (-not $o) { $o = Get-WmiObject Win32_OperatingSystem -ErrorAction SilentlyContinue }
Write-Output '@@os'
if ($o) { Write-Output ($o.Caption + '') }
Write-Output '@@ver'
if ($o) { Write-Output ($o.Version + '') }
Write-Output '@@cwd'
Write-Output ((Get-Location).Path + '')
`

func windowsIdentity(ctx context.Context, client *ssh.Client) (name, version, cwd string, err error) {
	data, psErr := run(ctx, client, encodePowerShellCommand(windowsIdentityScript))
	if psErr == nil {
		name, version, cwd = parseWindowsIdentity(string(data))
		if name != "" {
			return name, version, cwd, nil
		}
	}
	cmdData, cmdErr := run(ctx, client, "cmd /c ver & cd")
	if cmdErr == nil {
		name, version, cwd = parseCmdVerAndCd(string(cmdData))
		if name != "" || cwd != "" {
			if name == "" {
				name = "Microsoft Windows"
			}
			return name, version, cwd, nil
		}
	}
	if psErr != nil {
		return "", "", "", psErr
	}
	if cmdErr != nil {
		return "", "", "", cmdErr
	}
	return "", "", "", errors.New("unable to identify Windows host")
}

func parseWindowsIdentity(raw string) (name, version, cwd string) {
	parts := parseSections(raw)
	if len(parts) > 0 {
		name = strings.TrimSpace(parts["os"])
		version = strings.TrimSpace(parts["ver"])
		if rawCwd := strings.TrimSpace(parts["cwd"]); rawCwd != "" {
			cwd = NormalizeRemotePath(rawCwd)
		}
		if name != "" || cwd != "" {
			return name, version, cwd
		}
	}
	return parseCmdVerAndCd(raw)
}

func parseCmdVerAndCd(raw string) (name, version, cwd string) {
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if name == "" && strings.Contains(strings.ToLower(line), "windows") {
			if open := strings.IndexByte(line, '['); open >= 0 {
				name = strings.TrimSpace(line[:open])
				if closeIdx := strings.IndexByte(line[open+1:], ']'); closeIdx >= 0 {
					inner := strings.TrimSpace(line[open+1 : open+1+closeIdx])
					fields := strings.Fields(inner)
					if len(fields) > 0 {
						version = strings.TrimSpace(fields[len(fields)-1])
					}
				}
			} else {
				name = line
			}
			if name == "" {
				name = "Microsoft Windows"
			}
			continue
		}
		if cwd == "" && isWindowsDrivePath(line) {
			cwd = NormalizeRemotePath(line)
		}
	}
	return name, version, cwd
}

const windowsScriptHeader = `
$inv = [System.Globalization.CultureInfo]::InvariantCulture
$ncpu = [Environment]::ProcessorCount
$o = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
if (-not $o) { $o = Get-WmiObject Win32_OperatingSystem -ErrorAction SilentlyContinue }
`

const windowsStaticSnippet = `
$tz = [TimeZoneInfo]::Local
$off = $tz.GetUtcOffset((Get-Date))
$sign = if ($off.TotalMinutes -lt 0) { '-' } else { '+' }
$abs = $off.Duration()
$tzStr = '{0}{1:D2}{2:D2} {3}' -f $sign, $abs.Hours, $abs.Minutes, $tz.Id
Write-Output '@@os'
if ($o) { Write-Output ($o.Caption + '') }
Write-Output '@@ver'
if ($o) { Write-Output ($o.Version + '') }
Write-Output '@@tz'
Write-Output $tzStr
`

const windowsFastSnippet = `
Write-Output '@@ncpu'
Write-Output $ncpu
Write-Output '@@uptime'
if ($o -and $o.LastBootUpTime) {
  $boot = $o.LastBootUpTime
  if ($boot -is [string]) { $boot = $o.ConvertToDateTime($boot) }
  $up = [math]::Max(0, ((Get-Date) - $boot).TotalSeconds)
  Write-Output ([math]::Round($up, 2).ToString($inv))
} else {
  Write-Output ([math]::Round([Environment]::TickCount64 / 1000.0, 2).ToString($inv))
}
Write-Output '@@mem'
if ($o) {
  Write-Output ("$($o.TotalVisibleMemorySize)|$($o.FreePhysicalMemory)|$($o.TotalVirtualMemorySize)|$($o.FreeVirtualMemory)")
}
Write-Output '@@cpu'
$cpus = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -ErrorAction SilentlyContinue
if (-not $cpus) { $cpus = Get-WmiObject Win32_PerfRawData_PerfOS_Processor -ErrorAction SilentlyContinue }
if ($cpus) {
  foreach ($c in $cpus) {
    Write-Output ("$($c.Name)|$($c.PercentProcessorTime)|$($c.Timestamp_Sys100NS)")
  }
} else {
  $lp = (Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Measure-Object -Property LoadPercentage -Average).Average
  if ($null -ne $lp) {
    Write-Output '@@cpuload'
    Write-Output ([math]::Round([double]$lp, 2).ToString($inv))
  }
}
Write-Output '@@net'
$nics = Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue
if (-not $nics) { $nics = Get-WmiObject Win32_PerfRawData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue }
if ($nics) {
  foreach ($n in $nics) {
    Write-Output ("$($n.Name)|$($n.BytesReceivedPersec)|$($n.BytesSentPersec)")
  }
} elseif (Get-Command Get-NetAdapterStatistics -ErrorAction SilentlyContinue) {
  Get-NetAdapterStatistics -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Output ("$($_.Name)|$($_.ReceivedBytes)|$($_.SentBytes)")
  }
}
Write-Output '@@gpu'
$nv = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
if (-not $nv) { $nv = Get-Command nvidia-smi -ErrorAction SilentlyContinue }
if ($nv) {
  & $nv.Source --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>$null
}
`

const windowsDiskSnippet = `
Write-Output '@@disk'
$disks = Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue
if (-not $disks) { $disks = Get-WmiObject Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue }
if ($disks) {
  foreach ($d in $disks) {
    Write-Output ("$($d.DeviceID)|$($d.Size)|$($d.FreeSpace)")
  }
}
`

const windowsProcsSnippet = `
Write-Output '@@procs'
$memKB = if ($o -and $o.TotalVisibleMemorySize -gt 0) { [double]$o.TotalVisibleMemorySize } else { 1.0 }
$memBytes = $memKB * 1024.0
$perfMap = @{}
$perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue
if ($perf) {
  foreach ($pf in $perf) {
    if ($pf.IDProcess -gt 0 -and -not $perfMap.ContainsKey([int]$pf.IDProcess)) {
      $perfMap[[int]$pf.IDProcess] = [math]::Min(100.0, ([double]$pf.PercentProcessorTime / [math]::Max(1, $ncpu)))
    }
  }
}
$procs = $null
try { $procs = Get-Process -IncludeUserName -ErrorAction Stop } catch { $procs = Get-Process -ErrorAction SilentlyContinue }
if ($procs) {
  $rows = foreach ($p in $procs) {
    if ($p.Id -le 0) { continue }
    $cpuPct = if ($perfMap.ContainsKey($p.Id)) { $perfMap[$p.Id] } else { 0.0 }
    $memPct = ([double]$p.WorkingSet64 * 100.0) / $memBytes
    $u = '-'
    if ($p.PSObject.Properties['UserName'] -and $p.UserName) { $u = ($p.UserName + '') -replace '\|', '/' }
    $cmd = ($p.ProcessName + '') -replace '[\r\n|]+', ' '
    [PSCustomObject]@{
      Id = $p.Id
      User = $u
      Cpu = $cpuPct
      Mem = $memPct
      CpuSec = if ($p.CPU) { [double]$p.CPU } else { 0.0 }
      Cmd = $cmd
    }
  }
  $rows | Sort-Object @{Expression='Cpu';Descending=$true}, @{Expression='Mem';Descending=$true}, @{Expression='CpuSec';Descending=$true} | Select-Object -First 10 | ForEach-Object {
    $cStr = ([math]::Round($_.Cpu, 2)).ToString($inv)
    $mStr = ([math]::Round($_.Mem, 2)).ToString($inv)
    Write-Output ("$($_.Id)|$($_.User)|$cStr|$mStr|$($_.Cmd)")
  }
}
`

func buildWindowsCollectCommand(needStatic, needDisk, includeProcs bool) string {
	var b strings.Builder
	b.WriteString(windowsScriptHeader)
	if needStatic {
		b.WriteString(windowsStaticSnippet)
	}
	b.WriteString(windowsFastSnippet)
	if needDisk {
		b.WriteString(windowsDiskSnippet)
	}
	if includeProcs {
		b.WriteString(windowsProcsSnippet)
	}
	return encodePowerShellCommand(b.String())
}

func windowsProbeCommand() string {
	script := windowsScriptHeader + `
$t1 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
Write-Output '@@cpu1'
$cpus1 = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -ErrorAction SilentlyContinue
if (-not $cpus1) { $cpus1 = Get-WmiObject Win32_PerfRawData_PerfOS_Processor -ErrorAction SilentlyContinue }
if ($cpus1) {
  foreach ($c in $cpus1) {
    Write-Output ("$($c.Name)|$($c.PercentProcessorTime)|$($c.Timestamp_Sys100NS)")
  }
}
Write-Output '@@net1'
$useNetAdapter = $false
$nics1 = Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue
if (-not $nics1) { $nics1 = Get-WmiObject Win32_PerfRawData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue }
if ($nics1) {
  foreach ($n in $nics1) {
    Write-Output ("$($n.Name)|$($n.BytesReceivedPersec)|$($n.BytesSentPersec)")
  }
} elseif (Get-Command Get-NetAdapterStatistics -ErrorAction SilentlyContinue) {
  $useNetAdapter = $true
  Get-NetAdapterStatistics -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Output ("$($_.Name)|$($_.ReceivedBytes)|$($_.SentBytes)")
  }
}
Start-Sleep -Milliseconds 200
$t2 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
Write-Output '@@delta_ms'
Write-Output ([math]::Max(1, $t2 - $t1))
` + windowsStaticSnippet + `
Write-Output '@@ncpu'
Write-Output $ncpu
Write-Output '@@uptime'
if ($o -and $o.LastBootUpTime) {
  $boot = $o.LastBootUpTime
  if ($boot -is [string]) { $boot = $o.ConvertToDateTime($boot) }
  $up = [math]::Max(0, ((Get-Date) - $boot).TotalSeconds)
  Write-Output ([math]::Round($up, 2).ToString($inv))
} else {
  Write-Output ([math]::Round([Environment]::TickCount64 / 1000.0, 2).ToString($inv))
}
Write-Output '@@mem'
if ($o) {
  Write-Output ("$($o.TotalVisibleMemorySize)|$($o.FreePhysicalMemory)|$($o.TotalVirtualMemorySize)|$($o.FreeVirtualMemory)")
}
Write-Output '@@cpu'
$cpus2 = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -ErrorAction SilentlyContinue
if (-not $cpus2) { $cpus2 = Get-WmiObject Win32_PerfRawData_PerfOS_Processor -ErrorAction SilentlyContinue }
if ($cpus2) {
  foreach ($c in $cpus2) {
    Write-Output ("$($c.Name)|$($c.PercentProcessorTime)|$($c.Timestamp_Sys100NS)")
  }
} else {
  $lp = (Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Measure-Object -Property LoadPercentage -Average).Average
  if ($null -ne $lp) {
    Write-Output '@@cpuload'
    Write-Output ([math]::Round([double]$lp, 2).ToString($inv))
  }
}
Write-Output '@@net'
if (-not $useNetAdapter) {
  $nics2 = Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue
  if (-not $nics2) { $nics2 = Get-WmiObject Win32_PerfRawData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue }
  if ($nics2) {
    foreach ($n in $nics2) {
      Write-Output ("$($n.Name)|$($n.BytesReceivedPersec)|$($n.BytesSentPersec)")
    }
  }
} else {
  Get-NetAdapterStatistics -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Output ("$($_.Name)|$($_.ReceivedBytes)|$($_.SentBytes)")
  }
}
Write-Output '@@gpu'
$nv = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
if (-not $nv) { $nv = Get-Command nvidia-smi -ErrorAction SilentlyContinue }
if ($nv) {
  & $nv.Source --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>$null
}
` + windowsDiskSnippet
	return encodePowerShellCommand(script)
}

func parseWindowsProbePair(input string, now time.Time) (model.MonitorSnapshot, error) {
	parts := parseSections(input)
	delta := 200 * time.Millisecond
	if rawDelta := strings.TrimSpace(parts["delta_ms"]); rawDelta != "" {
		if ms, ok := parseUintASCII(rawDelta); ok && ms > 0 && ms <= 60000 {
			delta = time.Duration(ms) * time.Millisecond
		}
	}
	var base sample
	if cpu1, ok := parts["cpu1"]; ok && strings.TrimSpace(cpu1) != "" {
		base.at = now.Add(-delta)
		var dummy model.MonitorSnapshot
		parseWindowsCPU(cpu1, 0, "", &dummy, &base, sample{})
	}
	if net1, ok := parts["net1"]; ok && strings.TrimSpace(net1) != "" {
		if base.at.IsZero() {
			base.at = now.Add(-delta)
		}
		var dummy model.MonitorSnapshot
		parseWindowsNetwork(net1, &dummy, &base, sample{})
	}
	snap, _, _, _, err := parseWindowsFromParts(parts, now, base)
	return snap, err
}

func parseWindowsSnapshot(input string, now time.Time, previous sample) (model.MonitorSnapshot, sample, bool, bool, error) {
	parts := parseSections(input)
	return parseWindowsFromParts(parts, now, previous)
}

func parseWindowsFromParts(parts map[string]string, now time.Time, previous sample) (model.MonitorSnapshot, sample, bool, bool, error) {
	ncpu := 0
	if rawNCPU := strings.TrimSpace(parts["ncpu"]); rawNCPU != "" {
		if n, ok := parseUintASCII(rawNCPU); ok && n > 0 && n <= 4096 {
			ncpu = int(n)
		}
	}
	coreCap := max(ncpu, len(previous.cpuCores))
	if coreCap < 4 {
		coreCap = 4
	}
	next := sample{at: now, cpuCores: make([]counters, 0, coreCap)}
	result := model.MonitorSnapshot{
		Timestamp: now.UnixMilli(),
		Timezone:  strings.TrimSpace(parts["tz"]),
		CPUCores:  make([]float64, 0, coreCap),
		Disks:     []model.DiskMount{},
	}

	_, hasOS := parts["os"]
	_, hasVer := parts["ver"]
	_, hasTZ := parts["tz"]
	hasStatic := hasOS || hasVer || hasTZ
	if hasStatic {
		result.OSName = strings.TrimSpace(parts["os"])
		result.OSVersion = strings.TrimSpace(parts["ver"])
	}

	valid := false
	if upText := strings.TrimSpace(parts["uptime"]); upText != "" {
		tok, _ := nextField(upText)
		if tok != "" {
			if n, err := strconv.ParseFloat(tok, 64); err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) && n >= 0 {
				result.UptimeSeconds = n
				valid = true
			}
		}
	}

	parseWindowsCPU(parts["cpu"], ncpu, parts["cpuload"], &result, &next, previous)
	parseWindowsMemory(parts["mem"], &result)
	parseWindowsNetwork(parts["net"], &result, &next, previous)
	if gpuText := strings.TrimSpace(parts["gpu"]); gpuText != "" {
		parseNvidiaGPUs(gpuText, &result)
	}
	diskText, hasDisk := parts["disk"]
	if hasDisk {
		parseWindowsDisks(diskText, &result)
	}
	if procsText := strings.TrimSpace(parts["procs"]); procsText != "" {
		parseWindowsTopProcs(procsText, &result)
	}

	if !valid && !next.hasTotal && len(next.cpuCores) == 0 && len(next.cpuExtras) == 0 && len(result.CPUCores) == 0 && result.MemTotalBytes == 0 && len(result.Disks) == 0 && !next.network {
		return result, next, hasStatic, hasDisk, fmt.Errorf("no usable windows monitor counters")
	}
	return result, next, hasStatic, hasDisk, nil
}

func clampPercent(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

func parseWindowsCPU(input string, ncpu int, fallbackLoad string, result *model.MonitorSnapshot, next *sample, previous sample) {
	var extraKeys []string
	extraVals := make(map[string]float64)

	for _, line := range strings.Split(input, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.Split(line, "|")
		if len(cols) < 3 {
			continue
		}
		name := strings.TrimSpace(cols[0])
		idleVal, ok1 := parseUintASCII(strings.TrimSpace(cols[1]))
		tsVal, ok2 := parseUintASCII(strings.TrimSpace(cols[2]))
		if name == "" || !ok1 || !ok2 {
			continue
		}
		cur := counters{total: tsVal, idle: idleVal, valid: true}
		if strings.EqualFold(name, "_Total") {
			next.hasTotal = true
			next.cpuTotal = cur
			result.CPUTotalPercent = clampPercent(cpuDeltaPercent(cur, previous.cpuTotal, previous.hasTotal))
			continue
		}
		if idx, validIdx := parseUintASCII(name); validIdx && idx < 4096 {
			coreIdx := int(idx)
			for len(next.cpuCores) <= coreIdx {
				next.cpuCores = append(next.cpuCores, counters{})
			}
			for len(result.CPUCores) <= coreIdx {
				result.CPUCores = append(result.CPUCores, 0)
			}
			next.cpuCores[coreIdx] = cur
			var prev counters
			hasPrev := coreIdx < len(previous.cpuCores) && previous.cpuCores[coreIdx].valid
			if hasPrev {
				prev = previous.cpuCores[coreIdx]
			}
			result.CPUCores[coreIdx] = clampPercent(cpuDeltaPercent(cur, prev, hasPrev))
			continue
		}

		if next.cpuExtras == nil {
			next.cpuExtras = make(map[string]counters)
		}
		next.cpuExtras[name] = cur
		prev, hasPrev := previous.cpuExtras[name]
		extraKeys = append(extraKeys, name)
		extraVals[name] = clampPercent(cpuDeltaPercent(cur, prev, hasPrev))
	}

	if len(extraKeys) > 0 {
		sort.Strings(extraKeys)
		for _, k := range extraKeys {
			result.CPUCores = append(result.CPUCores, extraVals[k])
		}
	}

	if len(result.CPUCores) == 0 && strings.TrimSpace(fallbackLoad) != "" {
		if v, ok := parseFloatLoose(fallbackLoad); ok {
			pct := clampPercent(v)
			result.CPUTotalPercent = pct
			if ncpu > 0 {
				result.CPUCores = make([]float64, ncpu)
				for i := range result.CPUCores {
					result.CPUCores[i] = pct
				}
			}
		}
	}

	if ncpu > 0 {
		if len(result.CPUCores) < ncpu {
			pad := make([]float64, ncpu-len(result.CPUCores))
			result.CPUCores = append(result.CPUCores, pad...)
		} else if len(result.CPUCores) > ncpu {
			result.CPUCores = result.CPUCores[:ncpu]
		}
	}
}

func parseWindowsMemory(input string, result *model.MonitorSnapshot) {
	line := strings.TrimSpace(input)
	if line == "" {
		return
	}
	cols := strings.Split(line, "|")
	if len(cols) < 4 {
		return
	}
	totalVisKB, ok1 := parseUintASCII(strings.TrimSpace(cols[0]))
	freePhysKB, ok2 := parseUintASCII(strings.TrimSpace(cols[1]))
	totalVirtKB, ok3 := parseUintASCII(strings.TrimSpace(cols[2]))
	freeVirtKB, ok4 := parseUintASCII(strings.TrimSpace(cols[3]))
	if !ok1 || !ok2 || totalVisKB == 0 {
		return
	}
	memTotal := totalVisKB * 1024
	memFree := min(memTotal, freePhysKB*1024)
	memUsed := memTotal - memFree
	result.MemTotalBytes = memTotal
	result.MemFreeBytes = memFree
	result.MemUsedBytes = memUsed

	if ok3 && ok4 && totalVirtKB > totalVisKB {
		virtTotal := totalVirtKB * 1024
		virtFree := min(virtTotal, freeVirtKB*1024)
		commitUsed := virtTotal - virtFree
		swapTotal := virtTotal - memTotal
		var swapUsed uint64
		if commitUsed > memUsed {
			swapUsed = min(swapTotal, commitUsed-memUsed)
		}
		result.SwapTotalBytes = swapTotal
		result.SwapUsedBytes = swapUsed
	}
}

func isWindowsVirtualNIC(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	if low == "" {
		return true
	}
	return strings.Contains(low, "loopback") ||
		strings.Contains(low, "isatap") ||
		strings.Contains(low, "teredo")
}

func parseWindowsNetwork(input string, result *model.MonitorSnapshot, next *sample, previous sample) {
	for _, line := range strings.Split(input, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.Split(line, "|")
		if len(cols) < 3 {
			continue
		}
		name := strings.TrimSpace(cols[0])
		if isWindowsVirtualNIC(name) {
			continue
		}
		rx, ok1 := parseUintASCII(strings.TrimSpace(cols[1]))
		tx, ok2 := parseUintASCII(strings.TrimSpace(cols[2]))
		if !ok1 || !ok2 {
			continue
		}
		next.network = true
		next.rx += rx
		next.tx += tx
	}
	result.NetRxTotalBytes, result.NetTxTotalBytes = next.rx, next.tx
	if seconds := next.at.Sub(previous.at).Seconds(); previous.network && next.network && seconds > 0 {
		if next.rx >= previous.rx {
			result.NetRxBytesPerSec = float64(next.rx-previous.rx) / seconds
		}
		if next.tx >= previous.tx {
			result.NetTxBytesPerSec = float64(next.tx-previous.tx) / seconds
		}
	}
}

func parseWindowsDisks(input string, result *model.MonitorSnapshot) {
	seen := make(map[string]bool, 8)
	for _, line := range strings.Split(input, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.Split(line, "|")
		if len(cols) < 3 {
			continue
		}
		devID := strings.TrimSpace(cols[0])
		total, ok1 := parseUintASCII(strings.TrimSpace(cols[1]))
		free, ok2 := parseUintASCII(strings.TrimSpace(cols[2]))
		if devID == "" || !ok1 || !ok2 || total == 0 {
			continue
		}
		used := total - min(total, free)
		mount := NormalizeRemotePath(devID)
		result.Disks = append(result.Disks, model.DiskMount{
			Filesystem: devID,
			MountPoint: mount,
			TotalBytes: total,
			UsedBytes:  used,
			Percent:    percentage(used, total),
		})
		key := strings.ToUpper(devID)
		if !seen[key] {
			seen[key] = true
			result.DiskTotalBytes += total
			result.DiskUsedBytes += used
		}
	}
}

func parseWindowsTopProcs(input string, result *model.MonitorSnapshot) {
	procs := make([]model.ProcInfo, 0, 10)
	for _, line := range strings.Split(input, "\n") {
		if len(procs) >= 10 {
			break
		}
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.SplitN(line, "|", 5)
		if len(cols) < 5 {
			continue
		}
		pid, err := strconv.Atoi(strings.TrimSpace(cols[0]))
		if err != nil || pid <= 0 {
			continue
		}
		user := strings.TrimSpace(cols[1])
		cpuPct, err1 := strconv.ParseFloat(strings.TrimSpace(cols[2]), 64)
		memPct, err2 := strconv.ParseFloat(strings.TrimSpace(cols[3]), 64)
		cmd := strings.TrimSpace(cols[4])
		if user == "" || cmd == "" || err1 != nil || err2 != nil {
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

// ----------------------------------------------------------------------------
// Windows 系统运维适配（进程 / 端口 / Windows 服务 / 容器）
// ----------------------------------------------------------------------------

func listWindowsProcesses(ctx context.Context, client *ssh.Client, limit int) ([]SysProcess, error) {
	script := fmt.Sprintf(`
$inv = [System.Globalization.CultureInfo]::InvariantCulture
$ncpu = [math]::Max(1, [Environment]::ProcessorCount)
$o = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
if (-not $o) { $o = Get-WmiObject Win32_OperatingSystem -ErrorAction SilentlyContinue }
$memKB = if ($o -and $o.TotalVisibleMemorySize -gt 0) { [double]$o.TotalVisibleMemorySize } else { 1.0 }
$memBytes = $memKB * 1024.0
$perfMap = @{}
$perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue
if ($perf) {
  foreach ($pf in $perf) {
    if ($pf.IDProcess -gt 0 -and -not $perfMap.ContainsKey([int]$pf.IDProcess)) {
      $perfMap[[int]$pf.IDProcess] = [math]::Min(100.0, ([double]$pf.PercentProcessorTime / $ncpu))
    }
  }
}
$cmdMap = @{}
$wprocs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
if ($wprocs) {
  foreach ($wp in $wprocs) {
    if ($wp.CommandLine) { $cmdMap[[int]$wp.ProcessId] = ($wp.CommandLine -replace '[\r\n]+', ' ').Trim() }
  }
}
$procs = $null
try { $procs = Get-Process -IncludeUserName -ErrorAction Stop } catch { $procs = Get-Process -ErrorAction SilentlyContinue }
if ($procs) {
  $rows = foreach ($p in $procs) {
    if ($p.Id -le 0) { continue }
    $cpuPct = if ($perfMap.ContainsKey($p.Id)) { $perfMap[$p.Id] } else { 0.0 }
    $memPct = ([double]$p.WorkingSet64 * 100.0) / $memBytes
    $u = '-'
    if ($p.PSObject.Properties['UserName'] -and $p.UserName) { $u = ($p.UserName + '') -replace '\|', '/' }
    $cmd = if ($cmdMap.ContainsKey($p.Id) -and $cmdMap[$p.Id]) { $cmdMap[$p.Id] } else { $p.ProcessName + '' }
    $cmd = ($cmd -replace '[\r\n]+', ' ').Trim()
    $st = if ($p.Responding) { 'running' } else { 'unresponsive' }
    [PSCustomObject]@{
      Id = $p.Id; User = $u; Cpu = $cpuPct; Mem = $memPct
      CpuSec = if ($p.CPU) { [double]$p.CPU } else { 0.0 }
      State = $st; Cmd = $cmd
    }
  }
  $rows | Sort-Object @{Expression='Cpu';Descending=$true}, @{Expression='Mem';Descending=$true}, @{Expression='CpuSec';Descending=$true} | Select-Object -First %d | ForEach-Object {
    $cStr = ([math]::Round($_.Cpu, 2)).ToString($inv)
    $mStr = ([math]::Round($_.Mem, 2)).ToString($inv)
    Write-Output ("$($_.Id)|$($_.User)|$cStr|$mStr|$($_.State)|$($_.Cmd)")
  }
}
`, limit)
	out, err := run(ctx, client, encodePowerShellCommand(script))
	if err != nil {
		return nil, err
	}
	return ParseWindowsProcessesOutput(string(out)), nil
}

// ParseWindowsProcessesOutput parses pipe-delimited Windows process output.
func ParseWindowsProcessesOutput(raw string) []SysProcess {
	var list []SysProcess
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.SplitN(line, "|", 6)
		if len(cols) < 6 {
			continue
		}
		pid, err := strconv.Atoi(strings.TrimSpace(cols[0]))
		if err != nil || pid <= 0 {
			continue
		}
		user := strings.TrimSpace(cols[1])
		cpuPct, _ := strconv.ParseFloat(strings.TrimSpace(cols[2]), 64)
		memPct, _ := strconv.ParseFloat(strings.TrimSpace(cols[3]), 64)
		state := strings.TrimSpace(cols[4])
		cmd := strings.TrimSpace(cols[5])
		if user == "" || cmd == "" {
			continue
		}
		list = append(list, SysProcess{
			PID:        pid,
			User:       user,
			CPUPercent: cpuPct,
			MemPercent: memPct,
			State:      state,
			Command:    cmd,
		})
	}
	return list
}

func signalWindowsProcess(ctx context.Context, client *ssh.Client, pid int, sig string) error {
	switch sig {
	case "TERM", "KILL", "INT":
		script := fmt.Sprintf(`Stop-Process -Id %d -Force -ErrorAction Stop`, pid)
		_, err := run(ctx, client, encodePowerShellCommand(script))
		return err
	default:
		return fmt.Errorf("%w: Windows 进程不支持信号 %s（请使用 TERM/KILL/INT）", ErrInvalidSignal, sig)
	}
}

func listWindowsListeningPorts(ctx context.Context, client *ssh.Client) ([]ListeningPort, error) {
	script := `
$procMap = @{}
Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procMap[[int]$_.Id] = ($_.ProcessName + '') -replace '\|', '_' }
$hasCmd = (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) -ne $null
if ($hasCmd) {
  Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
    $p = $procMap[[int]$_.OwningProcess]
    Write-Output ("tcp|$($_.LocalAddress)|$($_.LocalPort)|$($_.OwningProcess)|$p")
  }
  Get-NetUDPEndpoint -ErrorAction SilentlyContinue | ForEach-Object {
    $p = $procMap[[int]$_.OwningProcess]
    Write-Output ("udp|$($_.LocalAddress)|$($_.LocalPort)|$($_.OwningProcess)|$p")
  }
} else {
  Write-Output '@@netstat'
  netstat -ano
}
`
	out, err := run(ctx, client, encodePowerShellCommand(script))
	if err != nil {
		fallback, fErr := run(ctx, client, "netstat -ano")
		if fErr != nil {
			return nil, err
		}
		return ParseWindowsListeningPortsOutput(string(fallback)), nil
	}
	raw := string(out)
	if parts := parseSections(raw); len(parts) > 0 {
		if ns, ok := parts["netstat"]; ok {
			return ParseWindowsListeningPortsOutput(ns), nil
		}
	}
	return ParseWindowsListeningPortsOutput(raw), nil
}

// ParseWindowsListeningPortsOutput parses PowerShell NetTCPConnection/NetUDPEndpoint
// pipe-delimited output as well as fallback `netstat -ano` output.
func ParseWindowsListeningPortsOutput(raw string) []ListeningPort {
	var out []ListeningPort
	seen := make(map[string]bool)
	addEntry := func(proto, addr string, port, pid int, proc string) {
		if port < 1 || port > 65535 {
			return
		}
		addr = strings.Trim(strings.TrimSpace(addr), "[]")
		if addr == "" || addr == "*" {
			addr = "0.0.0.0"
		}
		key := fmt.Sprintf("%s|%s|%d|%d", proto, addr, port, pid)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, ListeningPort{
			Proto:   proto,
			Address: addr,
			Port:    port,
			PID:     pid,
			Process: strings.TrimSpace(proc),
		})
	}

	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if strings.Contains(line, "|") {
			cols := strings.SplitN(line, "|", 5)
			if len(cols) < 4 {
				continue
			}
			proto := strings.ToLower(strings.TrimSpace(cols[0]))
			if proto != "tcp" && proto != "udp" {
				continue
			}
			port, err := strconv.Atoi(strings.TrimSpace(cols[2]))
			if err != nil || port <= 0 {
				continue
			}
			pid, _ := strconv.Atoi(strings.TrimSpace(cols[3]))
			proc := ""
			if len(cols) >= 5 {
				proc = cols[4]
			}
			addEntry(proto, cols[1], port, pid, proc)
			continue
		}

		// Fallback netstat -ano parsing:
		// TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       736
		// UDP    0.0.0.0:5353           *:*                                    4567
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		proto := strings.ToLower(fields[0])
		if strings.HasPrefix(proto, "tcp") {
			if len(fields) < 5 || !strings.EqualFold(fields[3], "LISTENING") {
				continue
			}
			addr, port := splitHostPortLoose(fields[1])
			if port <= 0 {
				continue
			}
			pid, _ := strconv.Atoi(fields[4])
			addEntry(proto, addr, port, pid, "")
		} else if strings.HasPrefix(proto, "udp") {
			addr, port := splitHostPortLoose(fields[1])
			if port <= 0 {
				continue
			}
			pid, _ := strconv.Atoi(fields[len(fields)-1])
			addEntry(proto, addr, port, pid, "")
		}
	}
	return out
}

func listWindowsServices(ctx context.Context, client *ssh.Client) ([]SystemdUnit, error) {
	script := `
Get-Service -ErrorAction SilentlyContinue | Select-Object -First 200 | ForEach-Object {
  $st = ($_.StartType + '').ToLowerInvariant()
  if (-not $st) { $st = 'loaded' }
  $rawStatus = ($_.Status + '').ToLowerInvariant()
  $active = if ($rawStatus -eq 'running') { 'active' } else { 'inactive' }
  $desc = ($_.DisplayName + '') -replace '[\r\n|]+', ' '
  Write-Output ("$($_.Name)|$st|$active|$rawStatus|$desc")
}
`
	out, err := run(ctx, client, encodePowerShellCommand(script))
	if err != nil {
		return nil, err
	}
	return ParseWindowsServicesOutput(string(out)), nil
}

// ParseWindowsServicesOutput parses pipe-delimited Get-Service output into SystemdUnit entries.
func ParseWindowsServicesOutput(raw string) []SystemdUnit {
	var out []SystemdUnit
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		cols := strings.SplitN(line, "|", 5)
		if len(cols) < 4 {
			continue
		}
		name := strings.TrimSpace(cols[0])
		if name == "" {
			continue
		}
		load := strings.TrimSpace(cols[1])
		active := strings.TrimSpace(cols[2])
		sub := strings.TrimSpace(cols[3])
		desc := ""
		if len(cols) >= 5 {
			desc = strings.TrimSpace(cols[4])
		}
		out = append(out, SystemdUnit{
			Unit:        name,
			Load:        load,
			Active:      active,
			Sub:         sub,
			Description: desc,
		})
	}
	return out
}

func controlWindowsService(ctx context.Context, client *ssh.Client, unit, action string) error {
	var cmdlet string
	switch action {
	case "start":
		cmdlet = "Start-Service"
	case "stop":
		cmdlet = "Stop-Service"
	case "restart":
		cmdlet = "Restart-Service"
	case "reload":
		return fmt.Errorf("%w: Windows 服务不支持 reload，请改用 restart", ErrInvalidOpsAction)
	default:
		return fmt.Errorf("%w: %q", ErrInvalidOpsAction, action)
	}
	script := fmt.Sprintf(`%s -Name "%s" -ErrorAction Stop`, cmdlet, unit)
	_, err := run(ctx, client, encodePowerShellCommand(script))
	return err
}

func listWindowsContainers(ctx context.Context, client *ssh.Client) ([]ContainerInfo, error) {
	script := `
$rt = ''
if (Get-Command docker -ErrorAction SilentlyContinue) { $rt = 'docker' }
elseif (Get-Command podman -ErrorAction SilentlyContinue) { $rt = 'podman' }
elseif (Get-Command nerdctl -ErrorAction SilentlyContinue) { $rt = 'nerdctl' }
if ($rt -ne '') {
  Write-Output '@@rt'
  Write-Output $rt
  Write-Output '@@ps'
  if ($rt -eq 'nerdctl') {
    & $rt ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}|{{.Label "nerdctl/networks"}}' 2>$null
  } else {
    & $rt ps -a --format "{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.State}}|{{.Ports}}" 2>$null
  }
}
`
	out, err := run(ctx, client, encodePowerShellCommand(script))
	if err != nil {
		return nil, err
	}
	parts := parseSections(string(out))
	rt := strings.TrimSpace(parts["rt"])
	if rt == "" {
		return []ContainerInfo{}, nil
	}
	return ParseContainersOutput(parts["ps"], rt), nil
}

func controlWindowsContainer(ctx context.Context, client *ssh.Client, rt, containerID, action string) error {
	script := fmt.Sprintf(`& %s %s "%s"`, rt, action, containerID)
	_, err := run(ctx, client, encodePowerShellCommand(script))
	return err
}

func fetchWindowsContainerLogs(ctx context.Context, client *ssh.Client, rt, containerID string, tailLines int) (string, error) {
	script := fmt.Sprintf(`& %s logs --tail %d "%s" 2>&1 | ForEach-Object { "$_" }`, rt, tailLines, containerID)
	out, err := run(ctx, client, encodePowerShellCommand(script))
	return string(out), err
}
