package app

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type localMonitorRunner func(context.Context, func([]byte) bool) error

func (run localMonitorRunner) StreamCommand(ctx context.Context, _ string, _ int, line func([]byte) bool) error {
	return run(ctx, line)
}

func TestMonitorStreamReportsUnexpectedExit(t *testing.T) {
	for _, tc := range []struct {
		name, line, want string
		err              error
	}{
		{"eof", "", "监控流已中断", nil},
		{"command", "", "监控流已中断", errors.New("untrusted server text")},
		{"malformed", "arcssh-stats-v2 bad", "监控数据格式无效", nil},
		{"unsupported", "arcssh-stats-unsupported Other", "当前系统不支持流式监控", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var events []map[string]string
			a := &App{ctx: t.Context(), emit: func(name string, payload any) {
				if name != "monitor:error" {
					t.Errorf("unexpected event %s", name)
					return
				}
				events = append(events, payload.(map[string]string))
			}}
			released := make(chan struct{})
			a.launchStreamMonitor("wsl:demo", "", localMonitorRunner(func(_ context.Context, line func([]byte) bool) error {
				if tc.line != "" {
					line([]byte(tc.line))
				}
				return tc.err
			}), false, func() { close(released) })
			select {
			case <-released:
			case <-time.After(2 * time.Second):
				t.Fatal("stream did not release")
			}
			if len(events) != 1 || events[0]["sessionId"] != "wsl:demo" || events[0]["error"] != tc.want {
				t.Fatalf("error events = %+v", events)
			}
			a.streamMonMu.Lock()
			defer a.streamMonMu.Unlock()
			if len(a.streamMonitors) != 0 {
				t.Fatal("ended stream is still registered")
			}
		})
	}
}

func TestMonitorStreamConcurrentReplacementAndStop(t *testing.T) {
	var running, released, events atomic.Int32
	a := &App{ctx: t.Context(), emit: func(name string, _ any) { events.Add(1) }}
	started := make(chan struct{}, 1)
	run := localMonitorRunner(func(ctx context.Context, _ func([]byte) bool) error {
		if running.Add(1) != 1 {
			t.Error("two streams active for the same session")
		}
		select {
		case started <- struct{}{}:
		default:
		}
		<-ctx.Done()
		running.Add(-1)
		return ctx.Err()
	})
	start := func() { a.launchStreamMonitor("test", "", run, false, func() { released.Add(1) }) }
	start()
	<-started
	var wg sync.WaitGroup
	for range 24 {
		wg.Go(start)
	}
	wg.Wait()
	a.stopStreamMonitorByKey("test")
	if released.Load() != 25 || events.Load() != 0 || running.Load() != 0 {
		t.Fatalf("after replacement, released=%d events=%d running=%d", released.Load(), events.Load(), running.Load())
	}
	start()
	a.stopAllStreamMonitors()
	if released.Load() != 26 || events.Load() != 0 || running.Load() != 0 {
		t.Fatalf("after shutdown, released=%d events=%d running=%d", released.Load(), events.Load(), running.Load())
	}
}
