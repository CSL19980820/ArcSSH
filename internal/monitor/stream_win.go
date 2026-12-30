package monitor

import (
	"arcssh/internal/model"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	defaultMaxWindowsStreamLine = 32 << 10
	windowsStreamPrefix         = `powershell.exe -NoLogo -NoProfile -NonInteractive -Command "& ([scriptblock]::Create(([IO.StreamReader]::new([IO.Compression.GZipStream]::new([IO.MemoryStream]::new([Convert]::FromBase64String('`
	windowsStreamSuffix         = `')),[IO.Compression.CompressionMode]::Decompress))).ReadToEnd()))"`
)

const windowsStreamScriptTemplate = `# arcssh-monitor-windows-v1
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
[Threading.Thread]::CurrentThread.CurrentCulture=[Globalization.CultureInfo]::InvariantCulture
function Query($name) { @(Get-CimInstance -ClassName $name -OperationTimeoutSec 3 -ErrorAction Stop) }
$meta=$null
$lastMeta=[DateTime]::MinValue
$first=$true
while ($true) {
    try { $os=(Query 'Win32_OperatingSystem')[0]; if (!$os -or !$os.TotalVisibleMemorySize -or $null -eq $os.FreePhysicalMemory) { throw 'unavailable' } }
    catch { [Console]::WriteLine('arcssh-stats-unsupported Windows'); exit 0 }
    $cpu=$null; $coreRows=@(); $count=0
    try { $cpus=Query 'Win32_PerfFormattedData_Counters_ProcessorInformation' }
    catch { $cpus=@() }
    if (@($cpus | Where-Object { $_.Name -eq '_Total' -and $null -ne $_.PercentProcessorTime }).Count -eq 0) {
        try { $cpus=Query 'Win32_PerfFormattedData_PerfOS_Processor' } catch { $cpus=@() }
    }
    foreach ($c in $cpus) {
        if ($c.Name -eq '_Total') { if ($null -ne $c.PercentProcessorTime) { $cpu=[double]$c.PercentProcessorTime } }
        elseif ($c.Name -match '^[0-9]+(,[0-9]+)?$') {
            $count++
            if ($coreRows.Count -lt 256 -and $null -ne $c.PercentProcessorTime) { $coreRows+=@{id=[string]$c.Name;percent=[double]$c.PercentProcessorTime} }
        }
    }
    $net=@(); $netOK=$true
    try {
        $adapters=@{}
        try {
            foreach ($a in (Query 'Win32_NetworkAdapterConfiguration' | Where-Object { $_.IPEnabled -eq $true } | Select-Object -First 16)) {
                $desc=([string]$a.Description) -replace '\[R\]','(R)' -replace '\[TM\]','(TM)'
                $addresses=@($a.IPAddress | Where-Object { $_ -and ([string]$_).Length -le 64 } | Select-Object -First 4)
                if ($desc -and $addresses.Count -gt 0) { $adapters[$desc]=$addresses }
            }
        } catch { }
        foreach ($n in (Query 'Win32_PerfFormattedData_Tcpip_NetworkInterface' | Select-Object -First 16)) {
            if ($n.Name -match '(?i)loopback') { continue }
            if ($null -eq $n.BytesReceivedPersec -or $null -eq $n.BytesSentPersec) { $netOK=$false; continue }
            $name=[string]$n.Name; if ($name.Length -gt 64) { $name=$name.Substring(0,64) }
            $entry=@{name=$name;rx=[uint64]$n.BytesReceivedPersec;tx=[uint64]$n.BytesSentPersec}
            $key=([string]$n.Name) -replace '\[R\]','(R)' -replace '\[TM\]','(TM)'
            if ($adapters.ContainsKey($key)) { $entry['addr']=$adapters[$key] }
            $net+=$entry
        }
    } catch { $netOK=$false }
    if ($net.Count -eq 0) { $netOK=$false }
    if (!$meta -or (([DateTime]::UtcNow-$lastMeta).TotalSeconds -ge 5)) {
        $disks=@()
        $diskIO=@{}
        try {
            foreach ($p in (Query 'Win32_PerfFormattedData_PerfDisk_LogicalDisk' | Select-Object -First 64)) {
                if ($p.Name -eq '_Total' -or $null -eq $p.DiskReadBytesPersec -or $null -eq $p.DiskWriteBytesPersec) { continue }
                $diskIO[[string]$p.Name]=@{r=[uint64]$p.DiskReadBytesPersec;w=[uint64]$p.DiskWriteBytesPersec}
            }
        } catch { }
        try {
            foreach ($d in (Query 'Win32_LogicalDisk' | Where-Object { $_.DriveType -eq 3 -and $_.Size -gt 0 -and $null -ne $_.FreeSpace } | Select-Object -First 32)) {
                $id=[string]$d.DeviceID
                $entry=@{path=($id+'\');total=[uint64]$d.Size;free=[uint64]$d.FreeSpace}
                if ($diskIO.ContainsKey($id)) { $entry['read']=[uint64]$diskIO[$id].r; $entry['write']=[uint64]$diskIO[$id].w; $entry['io']=$true }
                $disks+=$entry
            }
        } catch { }
        if ($count -eq 0) { try { $count=[int](Query 'Win32_ComputerSystem')[0].NumberOfLogicalProcessors } catch { } }
        $physical=0
        try {
            foreach ($processor in (Query 'Win32_Processor')) {
                if ($null -eq $processor.NumberOfCores -or $processor.NumberOfCores -le 0) { throw 'unavailable' }
                $physical += [int]$processor.NumberOfCores
            }
        } catch { $physical=0 }
        $meta=@{count=$count;physical=$physical;kernel=('Windows '+[string]$os.Version);disks=$disks;primaryDisk=([string]$os.SystemDrive+'\')}
        $lastMeta=[DateTime]::UtcNow
    }
    $payload=@{cpu=$cpu;total=([uint64]$os.TotalVisibleMemorySize*1024);free=([uint64]$os.FreePhysicalMemory*1024);uptime=[math]::Max(0,([DateTime]::Now-$os.LastBootUpTime).TotalSeconds);cores=@($coreRows);net=@($net);networkAvailable=$netOK;meta=$meta}
    $json=ConvertTo-Json -InputObject $payload -Depth 6 -Compress
    [Console]::WriteLine('arcssh-stats-win-v1 '+$json)
    if ($first) { $first=$false; Start-Sleep -Milliseconds 250 }
    else { Start-Sleep -Seconds __INTERVAL__ }
}`

// WindowsStreamCommand builds a gzip-compressed base64 PowerShell streaming monitor
// invocation well under cmd.exe's 8191-character command limit.
func WindowsStreamCommand(intervalSeconds int) string {
	if intervalSeconds < 1 || intervalSeconds > 60 {
		intervalSeconds = 1
	}
	script := strings.ReplaceAll(windowsStreamScriptTemplate, "__INTERVAL__", strconv.Itoa(intervalSeconds))
	lines := strings.Split(script, "\n")
	for i := range lines {
		lines[i] = strings.TrimSpace(lines[i])
	}
	compact := strings.Join(lines, "\n")

	var compressed bytes.Buffer
	gz := gzip.NewWriter(&compressed)
	_, _ = gz.Write([]byte(compact))
	_ = gz.Close()

	payload := base64.StdEncoding.EncodeToString(compressed.Bytes())
	return windowsStreamPrefix + payload + windowsStreamSuffix
}

// ParseWindowsStreamLine parses a single output line produced by WindowsStreamCommand
// (accepting both arcssh-stats-win-v1 and gop-stats-win-v1 prefixes). Missing CPU or
// network samples yield math.NaN() with CPUUnavailable / NetworkUnavailable set.
func ParseWindowsStreamLine(line []byte) (StreamSample, error) {
	s := strings.TrimSpace(string(line))
	if rest, ok := cutAnyPrefix(s, "arcssh-stats-unsupported", "gop-stats-unsupported"); ok {
		osName := strings.TrimSpace(rest)
		if osName == "" {
			osName = "Windows"
		}
		return StreamSample{}, fmt.Errorf("%w: %s", ErrStreamUnsupported, osName)
	}
	jsonPart, matched := cutAnyPrefix(s, "arcssh-stats-win-v1 ", "gop-stats-win-v1 ")
	if !matched || len(line) > defaultMaxWindowsStreamLine {
		return StreamSample{}, ErrStreamMalformed
	}

	var raw struct {
		CPU    *float64 `json:"cpu"`
		Total  uint64   `json:"total"`
		Free   uint64   `json:"free"`
		Uptime float64  `json:"uptime"`
		Cores  []struct {
			ID      string  `json:"id"`
			Percent float64 `json:"percent"`
		} `json:"cores"`
		Net []struct {
			Name string   `json:"name"`
			RX   uint64   `json:"rx"`
			TX   uint64   `json:"tx"`
			Addr []string `json:"addr"`
		} `json:"net"`
		NetworkAvailable bool `json:"networkAvailable"`
		Meta             struct {
			PrimaryDisk string `json:"primaryDisk"`
			Count       int    `json:"count"`
			Physical    int    `json:"physical"`
			Kernel      string `json:"kernel"`
			Disks       []struct {
				Path  string `json:"path"`
				Total uint64 `json:"total"`
				Free  uint64 `json:"free"`
				Read  uint64 `json:"read"`
				Write uint64 `json:"write"`
				IO    bool   `json:"io"`
			} `json:"disks"`
		} `json:"meta"`
	}
	if err := json.Unmarshal([]byte(jsonPart), &raw); err != nil {
		return StreamSample{}, ErrStreamMalformed
	}
	if raw.Total == 0 || raw.Free > raw.Total || math.IsNaN(raw.Uptime) || math.IsInf(raw.Uptime, 0) || raw.Uptime < 0 ||
		len(raw.Cores) > 256 || len(raw.Net) > 16 || len(raw.Meta.Disks) > 32 || raw.Meta.Count < 0 || raw.Meta.Count > 1<<20 {
		return StreamSample{}, ErrStreamMalformed
	}

	sample := StreamSample{
		At:                       time.Now(),
		CPUUnavailable:           raw.CPU == nil,
		NetworkUnavailable:       !raw.NetworkAvailable || len(raw.Net) == 0,
		NetworkTotalsUnavailable: true,
		CPUPercent:               math.NaN(),
		MemoryTotalBytes:         raw.Total,
		MemoryUsedBytes:          raw.Total - raw.Free,
		ReceiveBytesPerSec:       math.NaN(),
		SendBytesPerSec:          math.NaN(),
		UptimeSeconds:            raw.Uptime,
		Kernel:                   raw.Meta.Kernel,
		CPUCount:                 raw.Meta.Count,
		CPUPhysicalCount:         raw.Meta.Physical,
		PrimaryDisk:              raw.Meta.PrimaryDisk,
	}
	if raw.CPU != nil {
		if !validPercent(*raw.CPU) {
			return StreamSample{}, ErrStreamMalformed
		}
		sample.CPUPercent = *raw.CPU
	}
	seenCore := make(map[string]bool, len(raw.Cores))
	for _, c := range raw.Cores {
		if !validWinCoreID(c.ID) || seenCore[c.ID] || !validPercent(c.Percent) {
			return StreamSample{}, ErrStreamMalformed
		}
		seenCore[c.ID] = true
		sample.Cores = append(sample.Cores, StreamCore{ID: c.ID, Percent: c.Percent})
	}
	sort.Slice(sample.Cores, func(i, j int) bool {
		a, b := winCoreOrder(sample.Cores[i].ID)
		x, y := winCoreOrder(sample.Cores[j].ID)
		if a != x {
			return a < x
		}
		return b < y
	})

	if !sample.NetworkUnavailable {
		var rxSum, txSum uint64
		names := make([]string, 0, len(raw.Net))
		for _, n := range raw.Net {
			names = append(names, n.Name)
			if math.MaxUint64-rxSum < n.RX || math.MaxUint64-txSum < n.TX {
				return StreamSample{}, ErrStreamMalformed
			}
			rxSum += n.RX
			txSum += n.TX
		}
		sort.Strings(names)
		sample.NetworkInterface = strings.Join(names, ", ")
		sample.ReceiveBytesPerSec = float64(rxSum)
		sample.SendBytesPerSec = float64(txSum)
	}

	var totalRead, totalWrite uint64
	for _, d := range raw.Meta.Disks {
		if d.Total == 0 || d.Free > d.Total {
			continue
		}
		used := d.Total - d.Free
		sample.Disks = append(sample.Disks, model.DiskMount{
			Filesystem: d.Path,
			MountPoint: d.Path,
			TotalBytes: d.Total,
			UsedBytes:  used,
			Percent:    math.Round((float64(used)*100/float64(d.Total))*10) / 10,
		})
		if d.IO {
			totalRead += d.Read
			totalWrite += d.Write
		}
	}
	sample.DiskReadBps = float64(totalRead)
	sample.DiskWriteBps = float64(totalWrite)
	return sample, nil
}

func validPercent(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= 100
}

func validWinCoreID(id string) bool {
	if id == "" || len(id) > 16 {
		return false
	}
	a, b, ok := strings.Cut(id, ",")
	if _, err := strconv.ParseUint(a, 10, 20); err != nil {
		return false
	}
	if ok {
		if _, err := strconv.ParseUint(b, 10, 20); err != nil {
			return false
		}
	}
	return true
}

func winCoreOrder(id string) (int, int) {
	a, b, ok := strings.Cut(id, ",")
	if !ok {
		n, _ := strconv.Atoi(a)
		return 0, n
	}
	x, _ := strconv.Atoi(a)
	y, _ := strconv.Atoi(b)
	return x, y
}

// RunWindowsStream executes WindowsStreamCommand(intervalSeconds) via runner and
// emits parsed StreamSamples until cancellation or exit.
func RunWindowsStream(ctx context.Context, runner StreamRunner, intervalSeconds int, onSample func(StreamSample)) error {
	var streamErr error
	err := runner.StreamCommand(ctx, WindowsStreamCommand(intervalSeconds), defaultMaxWindowsStreamLine, func(line []byte) bool {
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			return true
		}
		if !bytes.HasPrefix(trimmed, []byte("arcssh-stats-")) && !bytes.HasPrefix(trimmed, []byte("gop-stats-")) {
			return true
		}
		sample, err := ParseWindowsStreamLine(trimmed)
		if err != nil {
			streamErr = err
			return false
		}
		if onSample != nil {
			onSample(sample)
		}
		return true
	})
	if streamErr != nil {
		return streamErr
	}
	return err
}
