package monitor

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func build64CoreSample(tick uint64) string {
	var b strings.Builder
	b.Grow(16384)
	b.WriteString("@@uptime\n234567.89 987654.32\n")
	b.WriteString("@@cpu\n")
	b.WriteString(fmt.Sprintf("cpu %d 120 %d %d 450 0 210 0 0 0\n", 100000+tick*6400, 30000+tick*1600, 500000+tick*12000))
	for i := 0; i < 64; i++ {
		b.WriteString(fmt.Sprintf("cpu%d %d 2 %d %d 7 0 3 0 0 0\n", i, 1500+tick*uint64(100+i%17), 400+tick*25, 7800+tick*200))
	}
	b.WriteString("@@mem\n")
	b.WriteString("MemTotal:       131888448 kB\n")
	b.WriteString("MemFree:        12345678 kB\n")
	b.WriteString("MemAvailable:   68901234 kB\n")
	b.WriteString("Buffers:        1234567 kB\n")
	b.WriteString("Cached:         45678901 kB\n")
	b.WriteString("SwapCached:     0 kB\n")
	b.WriteString("Active:         54321098 kB\n")
	b.WriteString("Inactive:       34567890 kB\n")
	b.WriteString("SReclaimable:   4567890 kB\n")
	b.WriteString("Shmem:          123456 kB\n")
	b.WriteString("SwapTotal:      8388604 kB\n")
	b.WriteString("SwapFree:       8000000 kB\n")
	b.WriteString("@@load\n4.28 3.91 3.44 5/1482 99412\n")
	b.WriteString("@@net\n")
	b.WriteString("Inter-|   Receive                                                |  Transmit\n")
	b.WriteString(" face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n")
	b.WriteString("    lo: 987654321 12345 0 0 0 0 0 0 987654321 12345 0 0 0 0 0 0\n")
	b.WriteString(fmt.Sprintf("  eth0: %d 98765 0 0 0 0 0 0 %d 54321 0 0 0 0 0 0\n", 900000000+tick*524288, 400000000+tick*262144))
	b.WriteString(fmt.Sprintf("  eth1: %d 45678 0 0 0 0 0 0 %d 23456 0 0 0 0 0 0\n", 200000000+tick*131072, 100000000+tick*65536))
	for i := 0; i < 16; i++ {
		b.WriteString(fmt.Sprintf("veth%04x: 12345678 1000 0 0 0 0 0 0 12345678 1000 0 0 0 0 0 0\n", i))
	}
	b.WriteString("docker0: 99999999 5000 0 0 0 0 0 0 99999999 5000 0 0 0 0 0 0\n")
	b.WriteString("@@disk\n")
	b.WriteString("Filesystem     1-blocks      Used Available Capacity Mounted on\n")
	b.WriteString("/dev/nvme0n1p2 536870912000 268435456000 268435456000 50% /\n")
	b.WriteString("/dev/nvme1n1   2199023255552 1099511627776 1099511627776 50% /data\n")
	b.WriteString("@@procs\n")
	for i := 0; i < 10; i++ {
		b.WriteString(fmt.Sprintf("%d appuser %.1f %.1f worker-%d\n", 1000+i, 42.5-float64(i)*3.1, 8.2-float64(i)*0.5, i))
	}
	return b.String()
}

func BenchmarkParse64Cores(b *testing.B) {
	firstText := build64CoreSample(1)
	secondText := build64CoreSample(2)
	baseTime := time.Unix(1700000000, 0)
	_, prev, err := parse(firstText, baseTime, sample{})
	if err != nil {
		b.Fatal(err)
	}
	now := baseTime.Add(2 * time.Second)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		snap, _, err := parse(secondText, now, prev)
		if err != nil {
			b.Fatal(err)
		}
		if len(snap.CPUCores) != 64 {
			b.Fatalf("expected 64 cores, got %d", len(snap.CPUCores))
		}
	}
}
