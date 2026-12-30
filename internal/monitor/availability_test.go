package monitor

import (
	"arcssh/internal/model"
	"encoding/json"
	"math"
	"strconv"
	"testing"
	"time"
)

func BenchmarkStreamSample256Cores(b *testing.B) {
	before, after := make(map[string]coreCounterPair, 256), make(map[string]coreCounterPair, 256)
	for i := 0; i < 256; i++ {
		before[strconv.Itoa(i)] = coreCounterPair{busy: 50, total: 100}
		after[strconv.Itoa(i)] = coreCounterPair{busy: 75, total: 200}
	}
	first := StreamCounters{CPUBusy: 12800, CPUTotal: 25600, Uptime: 2}
	last := StreamCounters{CPUBusy: 19200, CPUTotal: 51200, Uptime: 3}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		s, ok := ComputeStreamSample(first, last, before, after, "eth0")
		if !ok || len(s.Cores) != 256 || s.Cores[255].ID != "255" || s.Cores[10].Percent != 25 {
			b.Fatal("unexpected sample")
		}
	}
}

func TestNetworkSourceSwitch(t *testing.T) {
	rows := []string{
		"arcssh-net-primary eth0", "arcssh-stats-v2 100 1000 1000 500 1024 512 20",
		"arcssh-net-primary eth1", "arcssh-stats-v2 120 1100 901000 800500 1024 512 21",
		"arcssh-net-primary eth1", "arcssh-stats-v2 140 1200 901010 800520 1024 512 22",
	}
	var got []StreamSample
	err := RunLinuxStream(t.Context(), fakeStreamRunner{lines: rows}, func(s StreamSample) {
		got = append(got, s)
	})
	if err != nil || len(got) != 2 {
		t.Fatalf("got %d samples, %v", len(got), err)
	}
	if !got[0].NetworkUnavailable || !math.IsNaN(got[0].ReceiveBytesPerSec) || !math.IsNaN(got[0].SendBytesPerSec) || got[0].CPUPercent != 20 {
		t.Errorf("unrelated interfaces yielded rx=%v tx=%v, CPU=%v", got[0].ReceiveBytesPerSec, got[0].SendBytesPerSec, got[0].CPUPercent)
	}
	if got[1].ReceiveBytesPerSec != 10 || got[1].SendBytesPerSec != 20 {
		t.Errorf("next rate did not recover: %+v", got[1])
	}
}

func TestNetworkDeltaPerInterface(t *testing.T) {
	at := time.Unix(100, 0)
	for _, tc := range []struct {
		name          string
		parse         func(string, *model.MonitorSnapshot, *sample, sample)
		before, after string
	}{
		{"Windows", parseWindowsNetwork, "eth0|1000|200\neth1|100|100", "eth1|2100|120\neth0|20|210"},
		{"Linux", parseNetwork, "Inter-|\neth0: 1000 0 0 0 0 0 0 0 200 0 0 0 0 0 0 0\neth1: 100 0 0 0 0 0 0 0 100 0 0 0 0 0 0 0",
			"Inter-|\neth1: 2100 0 0 0 0 0 0 0 120 0 0 0 0 0 0 0\neth0: 20 0 0 0 0 0 0 0 210 0 0 0 0 0 0 0"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			prev, next := sample{at: at}, sample{at: at.Add(time.Second)}
			tc.parse(tc.before, &model.MonitorSnapshot{}, &prev, sample{})
			var got model.MonitorSnapshot
			tc.parse(tc.after, &got, &next, prev)
			if !got.NetRxUnavailable || got.NetTxUnavailable || got.NetRxBytesPerSec != 0 || got.NetTxBytesPerSec != 30 || got.NetRxTotalBytes != 2120 {
				t.Errorf("counter reset masked by another interface, rx=%v tx=%v total=%d", got.NetRxBytesPerSec, got.NetTxBytesPerSec, got.NetRxTotalBytes)
			}
		})
	}
}

func TestLinuxStreamWithoutDefaultRoute(t *testing.T) {
	rows := []string{
		"arcssh-net-device eth1 100 100", "arcssh-net-device eth0 1000 200", "arcssh-net-primary -",
		"arcssh-stats-v2 100 1000 1100 300 1024 512 20",
		"arcssh-net-device eth0 20 210", "arcssh-net-device eth1 2100 120", "arcssh-net-primary -",
		"arcssh-stats-v2 110 1100 2120 330 1024 512 21",
		"arcssh-net-missing", "arcssh-net-primary -", "arcssh-stats-v2 120 1200 0 0 1024 512 22",
		"arcssh-net-primary eth0", "arcssh-stats-v2 130 1300 7000 900 1024 512 23",
		"arcssh-net-primary eth0", "arcssh-stats-v2 140 1400 7000 900 1024 512 24",
	}
	var got []model.MonitorSnapshot
	err := RunLinuxStream(t.Context(), fakeStreamRunner{lines: rows}, func(s StreamSample) {
		got = append(got, s.ToSnapshot("a", ""))
	})
	if err != nil || len(got) != 4 {
		t.Fatalf("got %d samples, %v", len(got), err)
	}
	if got[0].NetworkInterface != "eth0, eth1" || !got[0].NetRxUnavailable || got[0].NetTxBytesPerSec != 30 ||
		!got[1].NetworkTotalsUnavailable || !got[1].NetTxUnavailable || !got[1].NetRxUnavailable ||
		got[2].NetworkTotalsUnavailable || !got[2].NetTxUnavailable || got[2].NetRxTotalBytes != 7000 ||
		got[3].NetRxUnavailable || got[3].NetTxUnavailable || got[3].NetRxBytesPerSec != 0 {
		t.Fatalf("missing device or restored counters misreported: %+v", got)
	}
}

func TestWindowsNetworkSourcesAndMissingCounters(t *testing.T) {
	s, err := ParseWindowsStreamLine([]byte(`arcssh-stats-win-v1 {"cpu":null,"total":1000,"free":400,"uptime":10,"net":[{"name":"B","rx":20,"tx":0},{"name":"A","rx":10,"tx":0}],"networkAvailable":true}`))
	if err != nil {
		t.Fatal(err)
	}
	got := s.ToSnapshot("a", "")
	if !got.CPUUnavailable || !got.NetworkTotalsUnavailable || got.NetworkInterface != "A, B" ||
		got.NetRxBytesPerSec != 30 || got.NetTxUnavailable || got.NetTxBytesPerSec != 0 {
		t.Fatalf("misreported Windows sample: %+v", got)
	}
}

func TestCPUCounterValidityByCore(t *testing.T) {
	_, prev, err := parse("@@cpu\ncpu 50 0 0 50\ncpu0 30 0 0 20\ncpu1 20 0 0 30", time.Unix(10, 0), sample{})
	if err != nil {
		t.Fatal(err)
	}
	got, _, err := parse("@@cpu\ncpu 40 0 0 80\ncpu0 30 0 0 30\ncpu1 10 0 0 50", time.Unix(11, 0), prev)
	if err != nil || !got.CPUUnavailable || len(got.UnavailableCores) != 1 || got.UnavailableCores[0] != 1 ||
		got.CPUCores[0] != 0 || !got.NetworkTotalsUnavailable {
		t.Fatalf("expected idle first core and missing second core: %+v, %v", got, err)
	}
}

func TestMonitorSnapshotDistinguishesUnknownAndIdle(t *testing.T) {
	before := StreamCounters{CPUBusy: 100, CPUTotal: 200, Receive: 200, Send: 200, Uptime: 10}
	after := StreamCounters{CPUBusy: 90, CPUTotal: 210, Receive: 10, Send: 200, Uptime: 11}
	s, ok := ComputeStreamSample(before, after, nil, nil, "eth0")
	if !ok {
		t.Fatal("sample dropped")
	}
	data, err := json.Marshal(s.ToSnapshot("a", ""))
	var got map[string]any
	if err != nil || json.Unmarshal(data, &got) != nil {
		t.Fatalf("invalid snapshot: %s, %v", data, err)
	}
	if got["cpuUnavailable"] != true || got["netRxUnavailable"] != true || got["netTxUnavailable"] != nil ||
		got["networkInterface"] != "eth0" || got["netTxBytesPerSec"] != 0.0 || got["netRxTotalBytes"] != 10.0 {
		t.Fatalf("unknown metrics and real zeroes must be distinguishable: %s", data)
	}
}
