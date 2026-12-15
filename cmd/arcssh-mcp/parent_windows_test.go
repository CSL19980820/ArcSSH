//go:build windows

package main

import (
	"context"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"
)

const watchHelperEnv = "ARCSSH_TEST_WATCH_PARENT"

func TestHelperSleep(t *testing.T) {
	if os.Getenv(watchHelperEnv) != "sleep" {
		return
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func startSleepHelper(t *testing.T) *exec.Cmd {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(self, "-test.run=^TestHelperSleep$")
	cmd.Env = append(os.Environ(), watchHelperEnv+"=sleep")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = stdin.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	return cmd
}

func TestWatchProcessCancelsWhenParentEnds(t *testing.T) {
	helper := startSleepHelper(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := watchProcess(helper.Process.Pid, cancel)
	defer stop()
	if watchCancelled(ctx) {
		t.Fatal("watch cancelled while watched process was still alive")
	}
	if err := helper.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	waitWatchCancelled(t, ctx)
}

func TestWatchProcessCancelsWhenAlreadyExited(t *testing.T) {
	helper := startSleepHelper(t)
	pid := helper.Process.Pid
	if err := helper.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = helper.Wait()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	defer watchProcess(pid, cancel)()
	waitWatchCancelled(t, ctx)
}

func TestWatchOlderProcessDetectsPIDReuse(t *testing.T) {
	helper := startSleepHelper(t) // younger than test process -> simulated PID reuse
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	defer watchOlderProcess(helper.Process.Pid, cancel)()
	waitWatchCancelled(t, ctx)
}

func TestWatchProcessStopDoesNotCancelContext(t *testing.T) {
	helper := startSleepHelper(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := watchProcess(helper.Process.Pid, cancel)
	stopped := make(chan struct{})
	go func() {
		stop()
		close(stopped)
	}()
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("stop did not return")
	}
	if watchCancelled(ctx) {
		t.Fatal("stop unexpectedly cancelled context")
	}
}

func watchCancelled(ctx context.Context) bool {
	select {
	case <-ctx.Done():
		return true
	case <-time.After(200 * time.Millisecond):
		return false
	}
}

func waitWatchCancelled(t *testing.T, ctx context.Context) {
	t.Helper()
	select {
	case <-ctx.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("context was not cancelled within 10s")
	}
}
