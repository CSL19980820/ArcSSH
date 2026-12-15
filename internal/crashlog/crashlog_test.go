package crashlog

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCleanExitDeletesZeroByteCrashLog(t *testing.T) {
	logDir := Dir(t.TempDir())
	sess, err := Start(logDir)
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if sess.PreviousCrash != "" {
		t.Fatalf("expected empty PreviousCrash, got %q", sess.PreviousCrash)
	}
	if _, err := sess.Write([]byte("hello arcssh\n")); err != nil {
		t.Fatal(err)
	}
	sess.Close()

	if _, err := os.Stat(filepath.Join(logDir, crashName)); !os.IsNotExist(err) {
		t.Fatalf("0-byte crash.log should be deleted on clean exit, got err=%v", err)
	}
	data, err := os.ReadFile(filepath.Join(logDir, logName))
	if err != nil || string(data) != "hello arcssh\n" {
		t.Fatalf("unexpected arcssh.log content: %q err=%v", data, err)
	}
}

func TestArchivePreviousCrashKeepsLatestFive(t *testing.T) {
	logDir := Dir(t.TempDir())
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		t.Fatal(err)
	}
	baseTime := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	// Simulate 7 sequential runs each leaving a non-empty crash.log before next Start.
	var prevPaths []string
	for i := range 7 {
		crashPath := filepath.Join(logDir, crashName)
		if err := os.WriteFile(crashPath, fmt.Appendf(nil, "panic: crash #%d\ngoroutine 1\n", i), 0o600); err != nil {
			t.Fatal(err)
		}
		mt := baseTime.Add(time.Duration(i) * time.Minute)
		_ = os.Chtimes(crashPath, mt, mt)

		sess, err := Start(logDir)
		if err != nil {
			t.Fatalf("Start #%d failed: %v", i, err)
		}
		if sess.PreviousCrash == "" {
			t.Fatalf("run #%d expected PreviousCrash to be set", i)
		}
		prevPaths = append(prevPaths, sess.PreviousCrash)
		sess.Close()
	}

	summaries, err := ListSummaries(logDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(summaries) != keptCrashes {
		t.Fatalf("expected %d retained crash archives, got %d: %+v", keptCrashes, len(summaries), summaries)
	}
	// Oldest two archives (#0, #1) should have been pruned; newest (#6) must exist.
	if _, err := os.Stat(prevPaths[0]); !os.IsNotExist(err) {
		t.Fatalf("oldest archive %s should be pruned", prevPaths[0])
	}
	body, err := ReadReport(prevPaths[6])
	if err != nil || !strings.Contains(body, "crash #6") {
		t.Fatalf("latest crash report missing or unreadable: %q err=%v", body, err)
	}
}

func TestArcSSHLog1MiBRotation(t *testing.T) {
	logDir := Dir(t.TempDir())
	sess, err := Start(logDir)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()

	chunk := bytes.Repeat([]byte("A"), 600*1024)
	if _, err := sess.Write(chunk); err != nil {
		t.Fatal(err)
	}
	if _, err := sess.Write(chunk); err != nil {
		t.Fatal(err)
	}
	sess.Close()

	infoOld, err := os.Stat(filepath.Join(logDir, logName+".1"))
	if err != nil {
		t.Fatalf("expected rotated arcssh.log.1: %v", err)
	}
	infoCur, err := os.Stat(filepath.Join(logDir, logName))
	if err != nil {
		t.Fatalf("expected current arcssh.log: %v", err)
	}
	if infoOld.Size() != int64(len(chunk)) || infoCur.Size() != int64(len(chunk)) {
		t.Fatalf("rotation size mismatch: old=%d cur=%d", infoOld.Size(), infoCur.Size())
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("invalid stderr handle") }

func TestSafeMultiWriterToleratesFailingSink(t *testing.T) {
	var healthy bytes.Buffer
	mw := NewSafeMultiWriter(failingWriter{}, &healthy, nil)
	n, err := mw.Write([]byte("critical diagnostic line\n"))
	if err != nil || n != len("critical diagnostic line\n") {
		t.Fatalf("SafeMultiWriter failed on broken sink: n=%d err=%v", n, err)
	}
	if healthy.String() != "critical diagnostic line\n" {
		t.Fatalf("healthy sink lost bytes: %q", healthy.String())
	}
}
