package ws

import (
	"slices"
	"testing"
	"time"
	"unsafe"

	"github.com/gorilla/websocket"
	"golang.org/x/sys/windows"
)

// On Windows time.Since can report zero for most sub-millisecond loopback
// messages. Keep an independent performance counter for these measurements.
func newInputClock() func() time.Duration {
	kernel := windows.NewLazySystemDLL("kernel32.dll")
	counter := kernel.NewProc("QueryPerformanceCounter")
	read := func(proc *windows.LazyProc) int64 {
		var ticks int64
		if ok, _, err := proc.Call(uintptr(unsafe.Pointer(&ticks))); ok == 0 {
			panic(err)
		}
		return ticks
	}
	freq := read(kernel.NewProc("QueryPerformanceFrequency"))
	base := read(counter)
	return func() time.Duration {
		ticks := read(counter) - base
		// Split whole seconds before scaling to avoid overflowing long runs.
		return time.Duration(ticks/freq)*time.Second + time.Duration(ticks%freq)*time.Second/time.Duration(freq)
	}
}

// Client writes and server reads overlap, so their times are not additive.
// Use -benchtime=500x to match the sample count in TestPTYInputLatencyP99.
func BenchmarkPTYInputTimingWindows(b *testing.B) {
	now := newInputClock()
	type stamps struct{ ready, write time.Duration }
	ack := make(chan stamps, 1)
	var ready time.Duration
	ep, _ := newPipeEndpoint(writerFunc(func(p []byte) (int, error) {
		ack <- stamps{ready, now()}
		return len(p), nil
	}), nil)
	await := ep.awaitReady
	ep.awaitReady = func() error {
		ready = now()
		return await()
	}
	_, _, wsURL := startTestEndpointServer(b, ep)
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		b.Fatal(err)
	}
	defer conn.Close()

	names := [...]string{"clock", "total", "send", "receive", "ready", "wake"}
	var series [len(names)][]time.Duration
	for i := range series {
		series[i] = make([]time.Duration, b.N)
	}
	key := []byte{0, 'a'}
	for i := -20; i < b.N; i++ {
		if i == 0 {
			b.ResetTimer()
		}
		base := time.Now()
		start := now()
		if err := conn.WriteMessage(websocket.BinaryMessage, key); err != nil {
			b.Fatal(err)
		}
		sent := now()
		s := <-ack
		end := now()
		elapsed := time.Since(base)
		if i < 0 {
			continue
		}
		series[0][i] = elapsed
		series[1][i] = end - start
		series[2][i] = sent - start
		series[3][i] = s.ready - start
		series[4][i] = s.write - s.ready
		series[5][i] = end - s.write
	}
	b.StopTimer()
	for i, name := range names {
		v := series[i]
		slices.Sort(v)
		zeros, _ := slices.BinarySearch(v, time.Nanosecond)
		fast, _ := slices.BinarySearch(v, time.Millisecond+1)
		b.ReportMetric(float64(v[b.N*99/100]), name+"-p99-ns")
		b.Logf("%s p50=%d p95=%d p99=%d max=%d zeros=%d slow=%d ns", name,
			v[b.N/2], v[b.N*95/100], v[b.N*99/100], v[b.N-1], zeros, b.N-fast)
	}
}
