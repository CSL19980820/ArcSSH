package sshclient

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestOSC7SplitAndPlainAllocations(t *testing.T) {
	p := ptyOutput{shell: &Shell{}}
	line := []byte("normal terminal output\r\n")
	if n := testing.AllocsPerRun(1000, func() { p.observe(line) }); n != 0 {
		t.Fatalf("plain output allocated %v", n)
	}
	for _, part := range []string{"text\x1b", "]7;fi", "le://host/a%20b", "\x1b", "\\"} {
		p.observe([]byte(part))
	}
	if p.shell.cwd != "/a b" {
		t.Fatalf("cwd %q", p.shell.cwd)
	}
}

func TestOutputBufferElasticGrowAndShrink(t *testing.T) {
	buf := NewOutputBuffer(DefaultPTYBufferSize)
	defer buf.Close()
	if got := buf.Cap(); got != initialPTYBufferSize {
		t.Fatalf("initial cap = %d, want %d", got, initialPTYBufferSize)
	}

	// Advance head into the middle so ring wrap-around is exercised during growth.
	seed := bytes.Repeat([]byte("A"), 10*1024)
	if _, err := buf.Write(seed); err != nil {
		t.Fatal(err)
	}
	drain := make([]byte, 8*1024)
	if n, err := buf.Read(drain); err != nil || n != len(drain) {
		t.Fatalf("seed read failed: n=%d err=%v", n, err)
	}

	// Burst 120 KiB -> doubles 16 KiB -> 32 -> 64 -> 128 KiB while wrapping around head.
	burst := bytes.Repeat([]byte("0123456789abcdef"), (120*1024)/16)
	if _, err := buf.Write(burst); err != nil {
		t.Fatal(err)
	}
	if got := buf.Cap(); got < 128*1024 || got > DefaultPTYBufferSize {
		t.Fatalf("unexpected grown cap: %d", got)
	}

	expected := append(seed[len(drain):], burst...)
	var collected bytes.Buffer
	chunk := make([]byte, 16*1024)
	for collected.Len() < len(expected) {
		n, err := buf.TryRead(chunk)
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			break
		}
		collected.Write(chunk[:n])
	}
	if !bytes.Equal(collected.Bytes(), expected) {
		t.Fatalf("wrapped growth corrupted payload: got=%d want=%d", collected.Len(), len(expected))
	}

	// Low-water small drains shrink buffer back to 16 KiB.
	small := []byte("prompt> ")
	for i := range shrinkLowWaterDrains {
		if _, err := buf.Write(small); err != nil {
			t.Fatal(err)
		}
		got := make([]byte, 64)
		n, err := buf.Read(got)
		if err != nil || !bytes.Equal(got[:n], small) {
			t.Fatalf("small cycle %d mismatch: n=%d err=%v", i, n, err)
		}
	}
	if got := buf.Cap(); got != initialPTYBufferSize {
		t.Fatalf("expected shrink to %d after low-water drains, got %d", initialPTYBufferSize, got)
	}

	// Idle timer shrink after draining a big burst.
	buf.mu.Lock()
	buf.shrinkDelay = 20 * time.Millisecond
	buf.mu.Unlock()
	if _, err := buf.Write(bytes.Repeat([]byte("X"), 64*1024)); err != nil {
		t.Fatal(err)
	}
	if got := buf.Cap(); got < 64*1024 {
		t.Fatalf("expected regrowth >= 64 KiB, got %d", got)
	}
	bigRead := make([]byte, 128*1024)
	for total := 0; total < 64*1024; {
		n, err := buf.TryRead(bigRead)
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			break
		}
		total += n
	}
	deadline := time.Now().Add(500 * time.Millisecond)
	for buf.Cap() != initialPTYBufferSize && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := buf.Cap(); got != initialPTYBufferSize {
		t.Fatalf("expected idle shrink to %d, got %d", initialPTYBufferSize, got)
	}

	// Write saturates at DefaultPTYBufferSize and blocks until drained or closed.
	largePayload := bytes.Repeat([]byte("Z"), DefaultPTYBufferSize)
	if _, err := buf.Write(largePayload); err != nil {
		t.Fatal(err)
	}
	if got := buf.Cap(); got != DefaultPTYBufferSize {
		t.Fatalf("expected cap capped at %d, got %d", DefaultPTYBufferSize, got)
	}
	blocked := make(chan error, 1)
	go func() {
		_, err := buf.Write([]byte("overflow"))
		blocked <- err
	}()
	time.Sleep(10 * time.Millisecond)
	_ = buf.Close()
	if err := <-blocked; !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("expected ErrClosedPipe after Close, got %v", err)
	}
}

func TestKeepaliveTimeoutJitterAndNonBlockingExit(t *testing.T) {
	// 1. Slow reply exceeding request timeout marks 1 failure, then resets to 0 when reply eventually succeeds.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var attempt atomic.Int32
	deadCh := make(chan error, 1)
	doneCh := make(chan struct{})
	s := &Session{}
	go func() {
		defer close(doneCh)
		s.runKeepaliveLoop(ctx, 25*time.Millisecond, 3, func() error {
			n := attempt.Add(1)
			if n == 1 {
				// Exceeds 25ms timeout once, then succeeds before accumulating 3 failures.
				time.Sleep(35 * time.Millisecond)
				return nil
			}
			if n <= 3 {
				return nil
			}
			// Permanent failure afterward.
			return errors.New("broken pipe")
		}, func(err error) {
			select {
			case deadCh <- err:
			default:
			}
		})
	}()

	select {
	case err := <-deadCh:
		if err == nil {
			t.Fatal("expected keepalive deadline error")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("keepalive did not detect permanent failures")
	}
	<-doneCh

	// 2. Context cancellation exits immediately even if in-flight probe is still blocked.
	ctx2, cancel2 := context.WithCancel(context.Background())
	probeStarted := make(chan struct{})
	releaseProbe := make(chan struct{})
	exited := make(chan struct{})
	var mu sync.Mutex
	started := false
	go func() {
		defer close(exited)
		s.runKeepaliveLoop(ctx2, 15*time.Millisecond, 5, func() error {
			mu.Lock()
			if !started {
				started = true
				close(probeStarted)
			}
			mu.Unlock()
			<-releaseProbe
			return nil
		}, func(error) {})
	}()
	<-probeStarted
	cancel2()
	select {
	case <-exited:
	case <-time.After(300 * time.Millisecond):
		close(releaseProbe)
		t.Fatal("keepalive blocked on teardown while probe was in-flight")
	}
	close(releaseProbe)
}

type trackingCloseConn struct {
	net.Conn
	closed atomic.Bool
}

func (c *trackingCloseConn) Close() error {
	c.closed.Store(true)
	return c.Conn.Close()
}

func TestSharedConnectionInterruptStalledNeverClosesLiveSession(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	tracked := &trackingCloseConn{Conn: c1}
	sharedConn := &Connection{rootConn: tracked}
	sharedConn.MarkShared()

	ctx, cancel := context.WithCancel(context.Background())
	stop := sharedConn.InterruptStalled(ctx)
	cancel()
	time.Sleep(1150 * time.Millisecond)
	stop()
	if tracked.closed.Load() {
		t.Fatal("InterruptStalled closed a live shared interactive session transport")
	}

	// Dedicated (non-shared) connection must still be interrupted when stalled past 1s.
	d1, d2 := net.Pipe()
	defer d1.Close()
	defer d2.Close()
	dedicatedTrack := &trackingCloseConn{Conn: d1}
	dedicatedConn := &Connection{rootConn: dedicatedTrack}
	dctx, dcancel := context.WithCancel(context.Background())
	dstop := dedicatedConn.InterruptStalled(dctx)
	dcancel()
	time.Sleep(1150 * time.Millisecond)
	dstop()
	if !dedicatedTrack.closed.Load() {
		t.Fatal("InterruptStalled did not close stalled dedicated transport")
	}
}

func TestKeepaliveGraceTicksAndNoDoubleCount(t *testing.T) {
	if got := keepaliveGraceTicks(3 * time.Second); got != 4 {
		t.Fatalf("keepaliveGraceTicks(3s) = %d, want 4 (>=10s grace)", got)
	}
	if got := keepaliveGraceTicks(5 * time.Second); got != 2 {
		t.Fatalf("keepaliveGraceTicks(5s) = %d, want 2 (>=10s grace)", got)
	}
	if got := keepaliveGraceTicks(10 * time.Second); got != 1 {
		t.Fatalf("keepaliveGraceTicks(10s) = %d, want 1", got)
	}

	// Verify a stalled request that times out and then returns an error does NOT double-count
	// and prematurely trip maxCount=3 before 3 full intervals.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &Session{}
	deadAt := make(chan time.Duration, 1)
	start := time.Now()
	var calls atomic.Int32
	go func() {
		s.runKeepaliveLoop(ctx, 30*time.Millisecond, 3, func() error {
			n := calls.Add(1)
			if n == 1 {
				// Stalls across 1 timeout tick (at 60ms), then fails with error at 70ms:
				// must still count as only 1 failure for this request, not 2.
				time.Sleep(45 * time.Millisecond)
				return errors.New("transient timeout")
			}
			// Subsequent probes keep failing until 3 total failures accumulate.
			time.Sleep(45 * time.Millisecond)
			return errors.New("still down")
		}, func(error) {
			deadAt <- time.Since(start)
		})
	}()

	select {
	case elapsed := <-deadAt:
		// First send at 30ms -> failure #1 at 60ms (returns err at 75ms, must NOT become #2).
		// Second send at 90ms -> failure #2 at 120ms (returns err at 135ms, must NOT become #3).
		// Third send at 150ms -> failure #3 at 180ms -> dead!
		// With the old double-count bug it died around ~90-120ms.
		if elapsed < 155*time.Millisecond {
			t.Fatalf("keepalive double-counted failures and died too early at %v", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("keepalive never triggered onDead")
	}
}

func TestProbePoolTransparentRedialOnStaleTransport(t *testing.T) {
	serverCfg := &ssh.ServerConfig{NoClientAuth: true}
	ln, signer := startAuthTestSSHServer(t, serverCfg)
	dir := setupKnownHostsForTest(t, ln.Addr().String(), signer.PublicKey())

	emit := func(string, any) {}
	mgr := NewManager(&Dialer{Keys: NewKnownHosts(dir, emit)}, emit, "ws://127.0.0.1:0", "tok", func(sid, shid string, ts int64) model.ShellInfo {
		return model.ShellInfo{SessionID: sid, ShellID: shid, CreatedAt: ts}
	})
	defer mgr.Shutdown()

	cfg := model.HostConfig{
		ID:    "probe-redial-host",
		Name:  "ProbeRedial",
		Host:  "127.0.0.1",
		Port:  ln.Addr().(*net.TCPAddr).Port,
		Auth:  model.AuthConfig{Method: "password", Username: "root"},
		Prefs: model.HostPrefs{TimeoutMs: 3000},
	}

	var firstConn *Connection
	err := mgr.WithProbeHost(context.Background(), cfg, 3*time.Second, func(_ context.Context, c *Connection) error {
		firstConn = c
		_, _, reqErr := c.Client.SendRequest("keepalive@openssh.com", true, nil)
		return reqErr
	})
	if err != nil || firstConn == nil {
		t.Fatalf("initial pooled probe failed: %v", err)
	}

	// Simulate abrupt network drop on the idle pooled transport without notifying the pool yet.
	if firstConn.rootConn != nil {
		_ = firstConn.rootConn.Close()
	}

	var secondConn *Connection
	err = mgr.WithProbeHost(context.Background(), cfg, 3*time.Second, func(_ context.Context, c *Connection) error {
		secondConn = c
		_, _, reqErr := c.Client.SendRequest("keepalive@openssh.com", true, nil)
		return reqErr
	})
	if err != nil {
		t.Fatalf("expected transparent redial on stale pooled probe connection, got error: %v", err)
	}
	if secondConn == nil || secondConn == firstConn {
		t.Fatal("expected WithProbeHost to replace broken pooled transport with a fresh connection")
	}
}
