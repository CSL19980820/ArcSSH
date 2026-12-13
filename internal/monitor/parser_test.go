package monitor

import (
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
