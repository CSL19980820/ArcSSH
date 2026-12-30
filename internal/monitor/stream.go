package monitor

import (
	"arcssh/internal/model"
	"bufio"
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

var (
	ErrStreamUnsupported = errors.New("monitor stream: target host OS unsupported")
	ErrStreamMalformed   = errors.New("monitor stream: malformed stats line")
)

const (
	defaultMaxLinuxStreamLine = 16 << 10
	linuxStreamMarker         = "arcssh-stats-v2"
)

// StreamRunner starts a persistent streaming monitor command and invokes line
// for each output line until ctx is cancelled, the command ends, or line returns false.
type StreamRunner interface {
	StreamCommand(ctx context.Context, command string, maxLineBytes int, line func([]byte) bool) error
}

// SSHStreamRunner implements StreamRunner on top of an *ssh.Client.
type SSHStreamRunner struct {
	Client *ssh.Client
}

// StreamCommand opens a single SSH session, executes command, and streams lines
// up to maxLineBytes without spawning repeated sessions per interval.
func (r SSHStreamRunner) StreamCommand(ctx context.Context, command string, maxLineBytes int, line func([]byte) bool) error {
	if r.Client == nil {
		return errors.New("ssh client is nil")
	}
	if maxLineBytes <= 0 {
		maxLineBytes = defaultMaxLinuxStreamLine
	}
	session, err := r.Client.NewSession()
	if err != nil {
		return err
	}
	defer session.Close()

	stdout, err := session.StdoutPipe()
	if err != nil {
		return err
	}
	if err := session.Start(command); err != nil {
		return err
	}

	stop := context.AfterFunc(ctx, func() {
		_ = session.Close()
	})
	defer stop()

	reader := bufio.NewReaderSize(stdout, 8192)
	for {
		raw, readErr := readBoundedLine(reader, maxLineBytes)
		if len(raw) > 0 && !line(raw) {
			return nil
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				return session.Wait()
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return readErr
		}
	}
}

func readBoundedLine(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	for {
		frag, err := r.ReadSlice('\n')
		if len(buf)+len(frag) > maxBytes {
			// Drain remainder of overlong line cleanly without unbounded growth.
			if len(buf) < maxBytes {
				remain := maxBytes - len(buf)
				buf = append(buf, frag[:remain]...)
			}
			if errors.Is(err, bufio.ErrBufferFull) {
				for errors.Is(err, bufio.ErrBufferFull) {
					_, err = r.ReadSlice('\n')
				}
			}
			return bytes.TrimRight(buf, "\r\n"), err
		}
		buf = append(buf, frag...)
		if !errors.Is(err, bufio.ErrBufferFull) {
			return bytes.TrimRight(buf, "\r\n"), err
		}
	}
}

// StreamCounters holds raw monotonically increasing Linux kernel counter values
// parsed from one frame of the persistent Linux stream script.
type StreamCounters struct {
	CPUBusy     uint64
	CPUTotal    uint64
	Receive     uint64
	Send        uint64
	MemTotalKiB uint64
	MemAvailKiB uint64
	Uptime      float64
}

// StreamCore represents one logical CPU's usage reading (Percent may be NaN if unavailable).
type StreamCore struct {
	ID      string  `json:"id"`
	Percent float64 `json:"percent"`
}

type coreCounterPair struct {
	busy  uint64
	total uint64
}

// StreamSample represents a computed monitoring reading (rates + capacities).
// Missing or unavailable scalar metrics are represented with math.NaN() in addition
// to boolean unavailability flags so gaps do not render as false zeroes.
type StreamSample struct {
	At                       time.Time
	CPUUnavailable           bool
	NetworkUnavailable       bool
	NetworkTotalsUnavailable bool
	CPUPercent               float64
	Cores                    []StreamCore
	MemoryUsedBytes          uint64
	MemoryTotalBytes         uint64
	ReceiveBytes             uint64
	SendBytes                uint64
	Load                     [3]float64
	HasLoad                  bool
	ReceiveBytesPerSec       float64
	SendBytesPerSec          float64
	UptimeSeconds            float64
	NetworkInterface         string
	Kernel                   string
	CPUCount                 int
	CPUPhysicalCount         int
	PrimaryDisk              string
	DiskReadBps              float64
	DiskWriteBps             float64
	Disks                    []model.DiskMount
	GPUs                     []model.GpuMetric
}

// ToSnapshot converts a StreamSample into ArcSSH's standard model.MonitorSnapshot.
// Note that NaN values are clamped to 0 only when JSON serialization requires finite numbers,
// while StreamSample and MetricHistory retain NaN directly.
func (s StreamSample) ToSnapshot(sessionID, ip string) model.MonitorSnapshot {
	cores := make([]float64, 0, len(s.Cores))
	for _, c := range s.Cores {
		cores = append(cores, math.Round(c.Percent*10)/10)
	}
	if s.Disks == nil {
		s.Disks = []model.DiskMount{}
	}
	var diskTotal, diskUsed uint64
	for _, d := range s.Disks {
		diskTotal += d.TotalBytes
		diskUsed += d.UsedBytes
	}
	var memFree uint64
	if s.MemoryTotalBytes >= s.MemoryUsedBytes {
		memFree = s.MemoryTotalBytes - s.MemoryUsedBytes
	}
	snapshot := model.MonitorSnapshot{
		SessionID:                sessionID,
		IP:                       ip,
		OSName:                   s.Kernel,
		Timestamp:                s.At.UnixMilli(),
		UptimeSeconds:            s.UptimeSeconds,
		CPUTotalPercent:          math.Round(s.CPUPercent*10) / 10,
		CPUCores:                 cores,
		MemTotalBytes:            s.MemoryTotalBytes,
		MemUsedBytes:             s.MemoryUsedBytes,
		MemFreeBytes:             memFree,
		LoadUnavailable:          !s.HasLoad,
		Load1:                    s.Load[0],
		Load5:                    s.Load[1],
		Load15:                   s.Load[2],
		NetRxTotalBytes:          s.ReceiveBytes,
		NetTxTotalBytes:          s.SendBytes,
		NetworkInterface:         s.NetworkInterface,
		NetworkTotalsUnavailable: s.NetworkTotalsUnavailable,
		DiskTotalBytes:           diskTotal,
		DiskUsedBytes:            diskUsed,
		DiskReadBps:              s.DiskReadBps,
		DiskWriteBps:             s.DiskWriteBps,
		Disks:                    s.Disks,
		Gpus:                     s.GPUs,
	}
	if s.CPUUnavailable {
		snapshot.CPUTotalPercent = math.NaN()
	}
	normalizeCPU(&snapshot)
	if s.NetworkUnavailable {
		s.ReceiveBytesPerSec, s.SendBytesPerSec = math.NaN(), math.NaN()
	}
	setNetworkRates(&snapshot, s.ReceiveBytesPerSec, s.SendBytesPerSec)
	return snapshot
}

const linuxStreamBody = `# arcssh-stats-v2
LC_ALL=C
export LC_ALL
if [ ! -r /proc/stat ] || [ ! -r /proc/meminfo ] || [ ! -r /proc/net/dev ] || [ ! -r /proc/uptime ]; then
	printf 'arcssh-stats-unsupported %s\n' "$(uname -s 2>/dev/null || printf unknown)"
	exit 0
fi
sample() {
	core_count=0
	while read -r name cu cn cs ci cw cq csq cst _; do
		case $name in cpu[0-9]*)
			cb=$((cu + cn + cs + ${cq:-0} + ${csq:-0} + ${cst:-0}))
			ct=$((cb + ci + ${cw:-0}))
			printf 'arcssh-core %s %s %s\n' "${name#cpu}" "$cb" "$ct"
			core_count=$((core_count + 1))
			[ "$core_count" -ge 256 ] && break
		;; esac
	done </proc/stat
	read -r _ u n s i w q sq st _ </proc/stat
	busy=$((u + n + s + ${q:-0} + ${sq:-0} + ${st:-0}))
	total=$((busy + i + ${w:-0}))
	rx=0
	tx=0
	have_net=
	primary=
	if [ -r /proc/net/route ]; then
		while read -r device destination _; do
			if [ "$destination" = 00000000 ]; then primary=$device; break; fi
		done </proc/net/route
	fi
	while IFS=': ' read -r name r _ _ _ _ _ _ _ t _; do
		case $name in lo | '') continue ;; esac
		if [ -n "$primary" ] && [ "$name" != "$primary" ]; then continue; fi
		case $r in '' | *[!0-9]*) continue ;; esac
		case $t in '' | *[!0-9]*) continue ;; esac
		have_net=1
		if [ -z "$primary" ]; then printf 'arcssh-net-device %s %s %s\n' "$name" "$r" "$t"; fi
		rx=$((rx + r))
		tx=$((tx + t))
	done </proc/net/dev
	if [ -z "$have_net" ]; then printf 'arcssh-net-missing\n'; fi
	mt=
	ma=
	mf=0; mb=0; mc=0; mr=0; ms=0
	while read -r key value _; do
		case $key in
		MemTotal:) mt=$value ;;
		MemAvailable:) ma=$value ;;
		MemFree:) mf=$value ;;
		Buffers:) mb=$value ;;
		Cached:) mc=$value ;;
		SReclaimable:) mr=$value ;;
		Shmem:) ms=$value ;;
		esac
		if [ -n "$mt" ] && [ -n "$ma" ]; then break; fi
	done </proc/meminfo
	if [ -z "$ma" ] && [ -n "$mt" ]; then
		ma=$((mf + mb + mc + mr - ms))
		[ "$ma" -lt 0 ] && ma=0
		[ "$ma" -gt "$mt" ] && ma=$mt
	fi
	[ -n "$ma" ] && [ -n "$mt" ] || return 1
	read -r up _ </proc/uptime
	if [ -r /proc/loadavg ] && read -r one five fifteen _ </proc/loadavg; then
		printf 'arcssh-load %s %s %s\n' "$one" "$five" "$fifteen"
	fi
	printf 'arcssh-net-primary %s\n' "${primary:--}"
	printf 'arcssh-stats-v2 %s %s %s %s %s %s %s\n' "$busy" "$total" "$rx" "$tx" "$mt" "$ma" "$up" || exit 0
}
sample || exit 1
sleep 0.25 2>/dev/null || sleep 1
while :; do
	sample || exit 1
	sleep 1
done`

// LinuxStreamCommand returns the POSIX /bin/sh one-shot persistent monitor script:
// it emits an initial reading immediately, follows up at 0.25s for fast first-frame
// rates, and then streams once per second while locating the primary NIC via /proc/net/route.
func LinuxStreamCommand() string {
	return "exec /bin/sh -c '" + strings.ReplaceAll(linuxStreamBody, "'", `'\''`) + "'"
}

// ParseLinuxPrimaryNICLine extracts the default-route interface reported by arcssh-net-primary / gop-net-primary.
func ParseLinuxPrimaryNICLine(line []byte) (string, bool) {
	s := strings.TrimSpace(string(line))
	if rest, ok := cutAnyPrefix(s, "arcssh-net-primary ", "gop-net-primary "); ok {
		nic := strings.TrimSpace(rest)
		if nic == "-" {
			return "", true
		}
		return nic, nic != ""
	}
	return "", false
}

// ParseLinuxCoreLine parses a per-core line (arcssh-core <id> <busy> <total>).
func ParseLinuxCoreLine(line []byte) (id string, pair coreCounterPair, ok bool) {
	s := strings.TrimSpace(string(line))
	rest, matched := cutAnyPrefix(s, "arcssh-core ", "gop-core ")
	if !matched {
		return "", coreCounterPair{}, false
	}
	fields := strings.Fields(rest)
	if len(fields) != 3 {
		return "", coreCounterPair{}, false
	}
	busy, err1 := strconv.ParseUint(fields[1], 10, 64)
	total, err2 := strconv.ParseUint(fields[2], 10, 64)
	if err1 != nil || err2 != nil || fields[0] == "" {
		return "", coreCounterPair{}, false
	}
	return fields[0], coreCounterPair{busy: busy, total: total}, true
}

// ParseLinuxCountersLine parses one arcssh-stats-v2 (or gop-stats-v2) summary line.
func ParseLinuxCountersLine(line []byte) (StreamCounters, error) {
	s := strings.TrimSpace(string(line))
	fields := strings.Fields(s)
	if len(fields) >= 1 && (fields[0] == "arcssh-stats-unsupported" || fields[0] == "gop-stats-unsupported") {
		osName := "unknown"
		if len(fields) == 2 {
			osName = fields[1]
		} else if len(fields) > 2 {
			return StreamCounters{}, ErrStreamMalformed
		}
		return StreamCounters{}, fmt.Errorf("%w: %s", ErrStreamUnsupported, osName)
	}
	if len(fields) != 8 || (fields[0] != "arcssh-stats-v2" && fields[0] != "gop-stats-v2") {
		return StreamCounters{}, ErrStreamMalformed
	}
	var vals [6]uint64
	for i := range vals {
		v, err := strconv.ParseUint(fields[i+1], 10, 64)
		if err != nil {
			return StreamCounters{}, ErrStreamMalformed
		}
		vals[i] = v
	}
	uptime, err := strconv.ParseFloat(fields[7], 64)
	if err != nil || math.IsNaN(uptime) || math.IsInf(uptime, 0) || uptime < 0 {
		return StreamCounters{}, ErrStreamMalformed
	}
	if vals[4] == 0 || vals[5] > vals[4] {
		return StreamCounters{}, ErrStreamMalformed
	}
	return StreamCounters{
		CPUBusy:     vals[0],
		CPUTotal:    vals[1],
		Receive:     vals[2],
		Send:        vals[3],
		MemTotalKiB: vals[4],
		MemAvailKiB: vals[5],
		Uptime:      uptime,
	}, nil
}

// ComputeStreamSample calculates CPU and network rates between two consecutive counter snapshots.
// Missing or out-of-order counters yield math.NaN() in the unavailable rate fields.
func ComputeStreamSample(before, after StreamCounters, beforeCores, afterCores map[string]coreCounterPair, primaryNIC string) (StreamSample, bool) {
	return computeStreamSample(before, after, beforeCores, afterCores,
		[]nicCounters{{primaryNIC, before.Receive, before.Send}}, []nicCounters{{primaryNIC, after.Receive, after.Send}})
}

func computeStreamSample(before, after StreamCounters, beforeCores, afterCores map[string]coreCounterPair, beforeNet, afterNet []nicCounters) (StreamSample, bool) {
	seconds := after.Uptime - before.Uptime
	if seconds <= 0 {
		return StreamSample{}, false
	}
	cpuPct := busyPercent(before.CPUBusy, before.CPUTotal, after.CPUBusy, after.CPUTotal)

	network := networkName(afterNet)
	rxRate, txRate := networkRates(beforeNet, afterNet, seconds)

	cores := make([]StreamCore, 0, len(afterCores))
	for id, cur := range afterCores {
		pct := math.NaN()
		if prev, ok := beforeCores[id]; ok {
			pct = busyPercent(prev.busy, prev.total, cur.busy, cur.total)
		}
		cores = append(cores, StreamCore{ID: id, Percent: pct})
	}
	slices.SortFunc(cores, func(a, b StreamCore) int {
		i, errA := strconv.Atoi(a.ID)
		j, errB := strconv.Atoi(b.ID)
		if errA == nil && errB == nil {
			return cmp.Compare(i, j)
		}
		return strings.Compare(a.ID, b.ID)
	})

	return StreamSample{
		At:                       time.Now(),
		CPUUnavailable:           math.IsNaN(cpuPct),
		NetworkUnavailable:       math.IsNaN(rxRate) && math.IsNaN(txRate),
		NetworkTotalsUnavailable: len(afterNet) == 0,
		CPUPercent:               cpuPct,
		Cores:                    cores,
		MemoryUsedBytes:          (after.MemTotalKiB - after.MemAvailKiB) << 10,
		MemoryTotalBytes:         after.MemTotalKiB << 10,
		ReceiveBytes:             after.Receive,
		SendBytes:                after.Send,
		ReceiveBytesPerSec:       rxRate,
		SendBytesPerSec:          txRate,
		UptimeSeconds:            after.Uptime,
		NetworkInterface:         network,
		CPUCount:                 len(afterCores),
	}, true
}

func busyPercent(prevBusy, prevTotal, busy, total uint64) float64 {
	if total <= prevTotal || busy < prevBusy || busy-prevBusy > total-prevTotal {
		return math.NaN()
	}
	return float64(busy-prevBusy) * 100 / float64(total-prevTotal)
}

func cutAnyPrefix(s string, prefixes ...string) (string, bool) {
	for _, p := range prefixes {
		if strings.HasPrefix(s, p) {
			return s[len(p):], true
		}
	}
	return "", false
}

// RunLinuxStream starts LinuxStreamCommand over runner and emits parsed StreamSamples
// (first rate frame arrives after the 0.25s warmup sample, subsequent frames every 1s).
func RunLinuxStream(ctx context.Context, runner StreamRunner, onSample func(StreamSample)) error {
	var (
		hasPrev         bool
		prev            StreamCounters
		prevCores       map[string]coreCounterPair
		curCores        = make(map[string]coreCounterPair)
		primaryNIC      string
		prevNet, curNet []nicCounters
		netMissing      bool
		load            [3]float64
		hasLoad         bool
	)
	var streamErr error
	err := runner.StreamCommand(ctx, LinuxStreamCommand(), defaultMaxLinuxStreamLine, func(line []byte) bool {
		if data, found := bytes.CutPrefix(line, []byte("arcssh-load ")); found {
			load, hasLoad = parseLoad(string(data))
			if !hasLoad || len(bytes.Fields(data)) != len(load) {
				streamErr = ErrStreamMalformed
				return false
			}
			return true
		}
		if nic, ok := ParseLinuxPrimaryNICLine(line); ok {
			primaryNIC = nic
			return true
		}
		if bytes.Equal(line, []byte("arcssh-net-missing")) {
			netMissing = true
			return true
		}
		if data, found := bytes.CutPrefix(line, []byte("arcssh-net-device ")); found {
			fields := strings.Fields(string(data))
			if len(fields) != 3 {
				streamErr = ErrStreamMalformed
				return false
			}
			rx, errRx := strconv.ParseUint(fields[1], 10, 64)
			tx, errTx := strconv.ParseUint(fields[2], 10, 64)
			if errRx != nil || errTx != nil {
				streamErr = ErrStreamMalformed
				return false
			}
			curNet = append(curNet, nicCounters{fields[0], rx, tx})
			return true
		}
		if id, pair, ok := ParseLinuxCoreLine(line); ok {
			curCores[id] = pair
			return true
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			return true
		}
		// Ignore non-stats lines such as shell startup noise unless it's a stats/unsupported line.
		if !bytes.HasPrefix(trimmed, []byte("arcssh-stats-")) && !bytes.HasPrefix(trimmed, []byte("gop-stats-")) {
			return true
		}
		counters, err := ParseLinuxCountersLine(trimmed)
		if err != nil {
			streamErr = err
			return false
		}
		frameLoad, frameHasLoad := load, hasLoad
		load, hasLoad = [3]float64{}, false
		frameCores := curCores
		curCores = make(map[string]coreCounterPair, len(frameCores))
		if !netMissing && len(curNet) == 0 {
			curNet = []nicCounters{{primaryNIC, counters.Receive, counters.Send}}
		}
		sortNetwork(curNet)
		if hasPrev {
			if sample, ok := computeStreamSample(prev, counters, prevCores, frameCores, prevNet, curNet); ok && onSample != nil {
				sample.Load, sample.HasLoad = frameLoad, frameHasLoad
				onSample(sample)
			}
		}
		hasPrev = true
		prevNet, curNet, netMissing = curNet, nil, false
		prev = counters
		prevCores = frameCores
		return true
	})
	if streamErr != nil {
		return streamErr
	}
	return err
}

// MetricPoint stores one time-series point where absent/missing metrics are NaN.
type MetricPoint struct {
	At         time.Time
	CPUPercent float64
	MemPercent float64
	RxBytesPS  float64
	TxBytesPS  float64
}

// MetricHistory maintains a bounded rolling history of samples and explicitly inserts
// NaN gap markers when collection stalls beyond gapThreshold or metrics are unavailable.
type MetricHistory struct {
	mu           sync.Mutex
	capacity     int
	gapThreshold time.Duration
	points       []MetricPoint
}

// NewMetricHistory creates a rolling stream history buffer preserving missing samples as NaN.
func NewMetricHistory(capacity int, gapThreshold time.Duration) *MetricHistory {
	if capacity <= 0 {
		capacity = 120
	}
	if gapThreshold <= 0 {
		gapThreshold = 4 * time.Second
	}
	return &MetricHistory{
		capacity:     capacity,
		gapThreshold: gapThreshold,
		points:       make([]MetricPoint, 0, capacity),
	}
}

// Record appends s (using math.NaN() for any missing metric) and inserts an all-NaN
// discontinuity gap point if elapsed time since the previous point exceeds gapThreshold.
func (h *MetricHistory) Record(s StreamSample) {
	at := s.At
	if at.IsZero() {
		at = time.Now()
	}
	pt := MetricPoint{
		At:         at,
		CPUPercent: math.NaN(),
		MemPercent: math.NaN(),
		RxBytesPS:  math.NaN(),
		TxBytesPS:  math.NaN(),
	}
	if !s.CPUUnavailable && !math.IsNaN(s.CPUPercent) && !math.IsInf(s.CPUPercent, 0) {
		pt.CPUPercent = s.CPUPercent
	}
	if s.MemoryTotalBytes > 0 {
		pt.MemPercent = float64(s.MemoryUsedBytes) * 100 / float64(s.MemoryTotalBytes)
	}
	if !s.NetworkUnavailable {
		if !math.IsNaN(s.ReceiveBytesPerSec) && !math.IsInf(s.ReceiveBytesPerSec, 0) {
			pt.RxBytesPS = s.ReceiveBytesPerSec
		}
		if !math.IsNaN(s.SendBytesPerSec) && !math.IsInf(s.SendBytesPerSec, 0) {
			pt.TxBytesPS = s.SendBytesPerSec
		}
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	if n := len(h.points); n > 0 {
		lastAt := h.points[n-1].At
		if at.Sub(lastAt) > h.gapThreshold {
			gapAt := lastAt.Add(time.Millisecond)
			h.pushLocked(MetricPoint{
				At:         gapAt,
				CPUPercent: math.NaN(),
				MemPercent: math.NaN(),
				RxBytesPS:  math.NaN(),
				TxBytesPS:  math.NaN(),
			})
		}
	}
	h.pushLocked(pt)
}

func (h *MetricHistory) pushLocked(pt MetricPoint) {
	if len(h.points) >= h.capacity {
		copy(h.points, h.points[1:])
		h.points[len(h.points)-1] = pt
		return
	}
	h.points = append(h.points, pt)
}

// Snapshot returns a copy of the stored rolling MetricPoints.
func (h *MetricHistory) Snapshot() []MetricPoint {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]MetricPoint, len(h.points))
	copy(out, h.points)
	return out
}
