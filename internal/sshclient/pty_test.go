package sshclient

import (
	"bytes"
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"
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
