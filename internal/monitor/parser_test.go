package monitor

import (
	"arcssh/internal/model"
	"strings"
	"testing"
	"time"
)

const procSample = `@@os
NAME="Rocky Linux"
VERSION="9.4 (Blue Onyx)"
@@uname
Linux x86_64
@@tz
+0800 CST
@@uptime
100.5 2.0
@@cpu
cpu 20 0 10 70 0 0 0 0 3 0
cpu0 10 0 5 35 0 0 0 0 1 0
cpu1 10 0 5 35 0 0 0 0 2 0
@@mem
MemTotal: 1000 kB
MemAvailable: 400 kB
MemFree: 250 kB
Cached: 200 kB
SReclaimable: 30 kB
Shmem: 5 kB
SwapTotal: 100 kB
SwapFree: 25 kB
@@net
Inter-| Receive | Transmit
 eth0: 1000 0 0 0 0 0 0 0 800 0 0 0 0 0 0 0
 lo: 99999 0 0 0 0 0 0 0 99999 0 0 0 0 0 0 0
@@disk
Filesystem 1-blocks Used Available Capacity Mounted on
/dev/sda 1000 500 500 50% /
/dev/sda 1000 500 500 50% /same device
/dev/sdb 500 250 250 50% /data
`

func TestParseLinuxSampleDeltas(t *testing.T) {
	at := time.Unix(123, 0)
	first, prev, err := parse(procSample, at, sample{})
	if err != nil {
		t.Fatal(err)
	}
	if first.CPUTotalPercent != 0 || first.NetRxBytesPerSec != 0 || first.OSName != "Rocky Linux" || first.UptimeSeconds != 100.5 || first.Timezone != "+0800 CST" {
		t.Fatalf("unexpected first sample: %+v", first)
	}
	changed := strings.NewReplacer("cpu 20 0 10 70", "cpu 40 0 10 90", "cpu0 10 0 5 35", "cpu0 25 0 5 40", "cpu1 10 0 5 35", "cpu1 15 0 5 50", "eth0: 1000", "eth0: 3000", "0 800 0", "0 1200 0").Replace(procSample)
	second, _, err := parse(changed, at.Add(2*time.Second), prev)
	if err != nil {
		t.Fatal(err)
	}
	if second.CPUTotalPercent != 50 || len(second.CPUCores) != 2 || second.CPUCores[0] != 75 || second.CPUCores[1] != 25 {
		t.Fatalf("unexpected CPU deltas: %v %v", second.CPUTotalPercent, second.CPUCores)
	}
	if second.NetRxTotalBytes != 3000 || second.NetTxTotalBytes != 1200 || second.NetRxBytesPerSec != 1000 || second.NetTxBytesPerSec != 200 {
		t.Fatalf("unexpected network deltas: %+v", second)
	}
	if second.MemUsedBytes != 600*1024 || second.MemCachedBytes != 225*1024 || second.MemFreeBytes != 250*1024 || second.SwapUsedBytes != 75*1024 {
		t.Fatalf("unexpected memory: %+v", second)
	}
	if second.DiskTotalBytes != 1500 || second.DiskUsedBytes != 750 || len(second.Disks) != 3 || second.Disks[1].MountPoint != "/same device" {
		t.Fatalf("unexpected disks: %+v", second.Disks)
	}
}

func TestParseMissingAndMalformedCounters(t *testing.T) {
	if _, _, err := parse("", time.Now(), sample{}); err == nil {
		t.Fatal("accepted empty sample")
	}
	for _, header := range []string{"1024-blocks", "1K-blocks"} {
		input := strings.NewReplacer("1-blocks", header, "cpu 20", "cpu invalid", "100.5", "NaN", "SwapFree: 25", "SwapFree: bad", "/dev/sdb", "bad row\n/dev/sdb").Replace(procSample)
		result, _, err := parse(input, time.Now(), sample{})
		if err != nil || result.DiskTotalBytes != 1500*1024 || result.MemTotalBytes != 1000*1024 || result.UptimeSeconds != 0 || len(result.CPUCores) != 2 {
			t.Fatalf("%+v: %v", result, err)
		}
	}
}

func TestLoadAvailability(t *testing.T) {
	for _, raw := range []string{"", "0 0", "1 NaN 2", "1 +Inf 2", "1 2 -3", "0.00 0.00 0.00 1/9 77"} {
		snap, _, err := parse(procSample+"@@load\n"+raw+"\n", time.Unix(200, 0), sample{})
		if err != nil {
			t.Fatal(err)
		}
		if snap.LoadUnavailable != (raw != "0.00 0.00 0.00 1/9 77") {
			t.Errorf("load %q unavailable=%v", raw, snap.LoadUnavailable)
		}
	}
}

func TestParseLoadProcsAndVirtualInterfaceFilter(t *testing.T) {
	extra := procSample + `@@load
1.25 0.90 0.45 2/412 19823
@@procs
1024 root 45.2 12.3 java
2048 nginx 8.5 1.1 nginx
badline ignored
3072 postgres 3.2 4.0 postgres
`
	withVirtualNics := strings.Replace(extra,
		" lo: 99999 0 0 0 0 0 0 0 99999 0 0 0 0 0 0 0",
		" lo: 99999 0 0 0 0 0 0 0 99999 0 0 0 0 0 0 0\n"+
			" docker0: 50000 0 0 0 0 0 0 0 50000 0 0 0 0 0 0 0\n"+
			" br-abcdef12: 50000 0 0 0 0 0 0 0 50000 0 0 0 0 0 0 0\n"+
			" veth9a1b2c: 50000 0 0 0 0 0 0 0 50000 0 0 0 0 0 0 0\n"+
			" virbr0: 50000 0 0 0 0 0 0 0 50000 0 0 0 0 0 0 0\n"+
			" cali12345: 50000 0 0 0 0 0 0 0 50000 0 0 0 0 0 0 0\n"+
			" flannel.1: 50000 0 0 0 0 0 0 0 50000 0 0 0 0 0 0 0\n"+
			" cni0: 50000 0 0 0 0 0 0 0 50000 0 0 0 0 0 0 0\n"+
			" kube-ipvs0: 50000 0 0 0 0 0 0 0 50000 0 0 0 0 0 0 0", 1)

	snap, _, err := parse(withVirtualNics, time.Unix(200, 0), sample{})
	if err != nil {
		t.Fatal(err)
	}
	if snap.NetRxTotalBytes != 1000 || snap.NetTxTotalBytes != 800 {
		t.Fatalf("virtual interfaces leaked into totals: rx=%d tx=%d", snap.NetRxTotalBytes, snap.NetTxTotalBytes)
	}
	if snap.Load1 != 1.25 || snap.Load5 != 0.90 || snap.Load15 != 0.45 {
		t.Fatalf("unexpected loadavg: %v %v %v", snap.Load1, snap.Load5, snap.Load15)
	}
	if len(snap.TopProcs) != 3 || snap.TopProcs[0].PID != 1024 || snap.TopProcs[0].Command != "java" || snap.TopProcs[0].CPUPercent != 45.2 {
		t.Fatalf("unexpected topProcs: %+v", snap.TopProcs)
	}
}

func TestParseProbePair(t *testing.T) {
	input := `@@cpu1
cpu 100 0 0 100 0 0 0 0 0 0
cpu0 50 0 0 50 0 0 0 0 0 0
@@net1
Inter-| Receive | Transmit
 eth0: 1000 0 0 0 0 0 0 0 500 0 0 0 0 0 0 0
` + strings.NewReplacer(
		"cpu 20 0 10 70", "cpu 120 0 0 120",
		"cpu0 10 0 5 35", "cpu0 70 0 0 60",
		"eth0: 1000", "eth0: 3000",
		"0 800 0", "0 900 0",
	).Replace(procSample)

	snap, err := parseProbePair(input, time.Unix(500, 0))
	if err != nil {
		t.Fatal(err)
	}
	if snap.CPUTotalPercent != 50 {
		t.Fatalf("expected 50%% cpu, got %v", snap.CPUTotalPercent)
	}
	if snap.NetRxBytesPerSec != 10000 || snap.NetTxBytesPerSec != 2000 {
		t.Fatalf("expected 10000/2000 B/s over 200ms, got rx=%v tx=%v", snap.NetRxBytesPerSec, snap.NetTxBytesPerSec)
	}
}

func TestParseDiskIOAndGpusAndSysOpsGuards(t *testing.T) {
	// 1. Disk I/O filtering partitions & virtual devices + computing B/s
	sample1 := procSample + `@@diskio
   8       0 sda 100 0 1000 0 50 0 2000 0 0 0 0
   8       1 sda1 100 0 1000 0 50 0 2000 0 0 0 0
   7       0 loop0 10 0 500 0 0 0 0 0 0 0 0
 259       0 nvme0n1 10 0 400 0 10 0 600 0 0 0 0
 259       1 nvme0n1p1 10 0 400 0 10 0 600 0 0 0 0
@@gpu
NVIDIA A100-SXM4-80GB, 72, 40960, 81920, 61
@@npu
+--------------------------------------------------------------------------------------------------------+
| 0   910B3               | OK            | 82.5       47                0    / 0                      |
| 0                       | 0000:C1:00.0  | 64           0    / 0          32768/ 65536                |
+--------------------------------------------------------------------------------------------------------+
`
	t0 := time.Unix(1000, 0)
	first, prev, err := parse(sample1, t0, sample{})
	if err != nil {
		t.Fatalf("parse1: %v", err)
	}
	if len(first.Gpus) != 2 {
		t.Fatalf("expected 2 accelerators (NVIDIA + Ascend), got %+v", first.Gpus)
	}
	if first.Gpus[0].Vendor != "nvidia" || first.Gpus[0].UtilPct != 72 || first.Gpus[0].TempC != 61 {
		t.Fatalf("unexpected nvidia gpu: %+v", first.Gpus[0])
	}
	if first.Gpus[1].Vendor != "huawei-ascend" || first.Gpus[1].UtilPct != 64 || first.Gpus[1].MemUsedMB != 32768 || first.Gpus[1].TempC != 47 {
		t.Fatalf("unexpected ascend npu: %+v", first.Gpus[1])
	}

	sample2 := strings.NewReplacer(
		"sda 100 0 1000 0 50 0 2000", "sda 120 0 1200 0 60 0 2400",
		"nvme0n1 10 0 400 0 10 0 600", "nvme0n1 15 0 600 0 15 0 800",
	).Replace(sample1)
	second, _, err := parse(sample2, t0.Add(2*time.Second), prev)
	if err != nil {
		t.Fatalf("parse2: %v", err)
	}
	// Delta read = (200+200)=400 sectors * 512 / 2s = 102400 B/s
	// Delta write = (400+200)=600 sectors * 512 / 2s = 153600 B/s
	if second.DiskReadBps != 102400 || second.DiskWriteBps != 153600 {
		t.Fatalf("expected 102400/153600 B/s, got read=%v write=%v", second.DiskReadBps, second.DiskWriteBps)
	}

	// 2. Listening ports, systemd units, and containers parsers
	ports := ParseListeningPortsOutput(`tcp LISTEN 0 128 127.0.0.1:8848 0.0.0.0:* users:(("java",pid=3456,fd=42))
tcp LISTEN 0 511 [::]:443 [::]:* users:(("nginx",pid=998,fd=6))`)
	if len(ports) != 2 || ports[0].Port != 8848 || ports[0].PID != 3456 || ports[1].Process != "nginx" {
		t.Fatalf("unexpected ports: %+v", ports)
	}

	units := ParseSystemdUnitsOutput("nginx.service loaded active running A high performance web server\nmysql.service loaded inactive dead MySQL Server")
	if len(units) != 2 || units[0].Unit != "nginx.service" || units[1].Active != "inactive" {
		t.Fatalf("unexpected units: %+v", units)
	}

	ctrs := ParseContainersOutput("abc123|web-api|nginx:1.25|Up 3 hours|running|0.0.0.0:8080->80/tcp", "docker")
	if len(ctrs) != 1 || ctrs[0].Name != "web-api" || ctrs[0].Runtime != "docker" {
		t.Fatalf("unexpected containers: %+v", ctrs)
	}

	// 3. Safety guards: readOnly hard block & isProduction confirmation requirement
	if err := GuardMutation(model.HostConfig{ReadOnly: true}, true); err != ErrReadOnlyHost {
		t.Fatalf("expected ErrReadOnlyHost, got %v", err)
	}
	if err := GuardMutation(model.HostConfig{IsProduction: true}, false); err != ErrProductionConfirmReq {
		t.Fatalf("expected ErrProductionConfirmReq, got %v", err)
	}
	if err := GuardMutation(model.HostConfig{IsProduction: true}, true); err != nil {
		t.Fatalf("expected confirmed production action allowed, got %v", err)
	}
	// Injection guard checks
	if err := ControlSystemdUnit(t.Context(), nil, model.HostConfig{}, "nginx.service; rm -rf /", "restart", true); err == nil {
		t.Fatalf("expected injection unit name rejected")
	}
	if err := ControlContainer(t.Context(), nil, model.HostConfig{}, "docker", "$(id)", "restart", true); err == nil {
		t.Fatalf("expected injection container id rejected")
	}
}
