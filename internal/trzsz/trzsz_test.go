package trzsz

import (
	"bytes"
	"crypto/md5"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMatchTriggerAcrossPacketBoundaries(t *testing.T) {
	prefix := "echo starting...\r\n"
	banner := "\x1b7\x07::TRZSZ:TRANSFER:S:1.1.8:123456\r\n"
	trailing := "prompt$ "
	stream := []byte(prefix + banner + trailing)

	for split := len(prefix) + len("\x1b7\x07::TRZSZ:TRANSFER:"); split < len(prefix)+len(banner); split++ {
		part1 := stream[:split]
		_, _, _, ok, more := MatchTrigger(part1)
		if ok || !more {
			t.Fatalf("at split %d: expected ok=false, more=true; got ok=%v more=%v", split, ok, more)
		}
		combined := append(append([]byte{}, part1...), stream[split:]...)
		start, end, trig, ok, more := MatchTrigger(combined)
		if !ok || more {
			t.Fatalf("at split %d reassembled: expected complete match, got ok=%v more=%v", split, ok, more)
		}
		if string(combined[start:end]) != banner {
			t.Fatalf("banner slice = %q, want %q", combined[start:end], banner)
		}
		if trig.Mode != 'S' || trig.Sending() || trig.Version != [3]int{1, 1, 8} {
			t.Fatalf("unexpected parsed trigger: %+v", trig)
		}
		if string(combined[end:]) != trailing {
			t.Fatalf("trailing terminal bytes altered: %q", combined[end:])
		}
	}

	if _, _, _, ok, _ := MatchTrigger([]byte("::TRZSZ:TRANSFER:S:1.1.8\n")); ok {
		t.Fatal("trigger without cursor-save introducer should be ignored")
	}
	if s, e, trig, ok, _ := MatchTrigger([]byte("\x1b[s::TRZSZ:TRANSFER:D:1.2.0\n")); !ok || !trig.Sending() || !trig.Directory() || s != 0 || e == 0 {
		t.Fatalf("expected valid directory upload trigger, got s=%d e=%d ok=%v trig=%+v", s, e, ok, trig)
	}
}

func driveServerToTerminalDownload(t *testing.T, rx *Transfer, num int, fileName string, payload []byte, digestOverride []byte, postTerminal string) {
	t.Helper()
	actOut := string(rx.TakeOutput(nil))
	if !strings.HasPrefix(actOut, "#ACT:") {
		t.Fatalf("expected #ACT output, got %q", actOut)
	}

	feedCmd := func(kind string, val []byte) {
		rx.Feed([]byte("#" + kind + ":" + EncodeText(val) + "\n"))
	}
	feedInt := func(kind string, v int) {
		b, _ := json.Marshal(v)
		rx.Feed([]byte("#" + kind + ":" + string(b) + "\n"))
	}

	cfg, _ := json.Marshal(config{Binary: false, Dir: false, Protocol: 1})
	feedCmd("CFG", cfg)
	feedInt("NUM", num)
	_ = rx.TakeOutput(nil)
	if num == 0 {
		return
	}
	feedCmd("NAME", []byte(fileName))
	_ = rx.TakeOutput(nil)
	feedInt("SIZE", len(payload))
	_ = rx.TakeOutput(nil)
	if len(payload) > 0 {
		feedCmd("DATA", payload)
		_ = rx.TakeOutput(nil)
	}
	sum := md5.Sum(payload)
	digest := sum[:]
	if digestOverride != nil {
		digest = digestOverride
	}
	feedCmd("MD5", digest)
	if postTerminal != "" {
		rx.Feed([]byte(postTerminal))
	}
}

func TestDownloadAtomicCommitAndLeftoverPreservation(t *testing.T) {
	destDir := t.TempDir()
	rx, err := NewReceive(destDir, Trigger{Mode: 'S', Version: [3]int{1, 1, 8}})
	if err != nil {
		t.Fatal(err)
	}

	payload := bytes.Repeat([]byte("trzsz-atomic-content-"), 200)
	trailing := "Saved 1 files\r\nuser@prod:~$ "
	driveServerToTerminalDownload(t, rx, 1, "report.log", payload, nil, trailing)

	if !rx.Finished() || rx.Err() != nil {
		t.Fatalf("download failed: finished=%v err=%v", rx.Finished(), rx.Err())
	}
	got, err := os.ReadFile(filepath.Join(destDir, "report.log"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("downloaded file content mismatch")
	}
	if left := string(rx.Leftover()); left != trailing {
		t.Fatalf("Leftover() = %q, want %q", left, trailing)
	}
	if leftAgain := rx.Leftover(); len(leftAgain) != 0 {
		t.Fatalf("second Leftover() must be empty, got %q", leftAgain)
	}

	entries, err := os.ReadDir(destDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "report.log" {
		t.Fatalf("unexpected files left in destDir: %+v", entries)
	}
}

func TestDownloadMD5MismatchCleansUpTempAndDestination(t *testing.T) {
	destDir := t.TempDir()
	rx, err := NewReceive(destDir, Trigger{Mode: 'S'})
	if err != nil {
		t.Fatal(err)
	}
	badSum := make([]byte, md5.Size)
	driveServerToTerminalDownload(t, rx, 1, "corrupt.bin", []byte("good-data"), badSum, "")

	if !rx.Finished() || rx.Err() == nil {
		t.Fatalf("expected checksum mismatch error, got err=%v", rx.Err())
	}
	entries, err := os.ReadDir(destDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected temp and corrupt target removed, found %+v", entries)
	}
}

func TestPathTraversalAndNonDirectoryGuards(t *testing.T) {
	root := t.TempDir()
	// Refuse regular file as download root (verified via Lstat).
	notDir := filepath.Join(root, "plain-file")
	if err := os.WriteFile(notDir, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := NewReceive(notDir, Trigger{Mode: 'S'}); err == nil {
		t.Fatal("NewReceive must reject non-directory download root")
	}

	// Refuse directory traversal components ("..", "/", control characters) in directory mode.
	dest := filepath.Join(root, "dl")
	if err := os.Mkdir(dest, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, badComp := range [][]string{
		{"pkg", "..", "evil.txt"},
		{"pkg", "sub/evil.txt"},
		{"pkg", "bad\x01name"},
	} {
		rx, err := NewReceive(dest, Trigger{Mode: 'S'})
		if err != nil {
			t.Fatal(err)
		}
		_ = rx.TakeOutput(nil)
		cfg, _ := json.Marshal(config{Binary: false, Dir: true, Protocol: 1})
		rx.Feed([]byte("#CFG:" + EncodeText(cfg) + "\n#NUM:2\n"))
		_ = rx.TakeOutput(nil)
		badEntry, _ := json.Marshal(sourceFile{PathID: 1, PathName: badComp, Size: 3})
		rx.Feed([]byte("#NAME:" + EncodeText(badEntry) + "\n"))
		if rx.Err() == nil {
			t.Fatalf("expected unsafe path component %v to be rejected", badComp)
		}
	}

	// Verify makeParents blocks writing through an existing regular file masquerading as parent dir.
	if err := os.MkdirAll(filepath.Join(dest, "parent"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dest, "parent", "blocker"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := makeParents(dest, filepath.Join(dest, "parent", "blocker", "child.txt")); err == nil {
		t.Fatal("makeParents must fail when an intermediate path component is not a directory")
	}

	// Optional symlink check when host permits os.Symlink without elevation.
	outside := filepath.Join(root, "outside")
	_ = os.Mkdir(outside, 0o755)
	symPath := filepath.Join(dest, "sym_escape")
	if err := os.Symlink(outside, symPath); err == nil {
		if _, err := NewReceive(symPath, Trigger{Mode: 'S'}); err == nil {
			t.Fatal("NewReceive must reject symlink root")
		}
		srcDir := filepath.Join(root, "src")
		_ = os.Mkdir(srcDir, 0o755)
		_ = os.Symlink(outside, filepath.Join(srcDir, "link"))
		if _, err := ListDirectory(srcDir); err == nil {
			t.Fatal("ListDirectory must reject symlink entries")
		}
	}
}

func TestSendStateMachineAndCancelLeftover(t *testing.T) {
	srcDir := t.TempDir()
	fPath := filepath.Join(srcDir, "hello.txt")
	content := []byte("trzsz-send-payload")
	if err := os.WriteFile(fPath, content, 0o644); err != nil {
		t.Fatal(err)
	}
	tx, err := NewSend([]SendFile{{Path: fPath, Rel: []string{"hello.txt"}, Size: int64(len(content))}}, Trigger{Mode: 'R'})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(tx.TakeOutput(nil)), "#ACT:") {
		t.Fatal("expected initial #ACT")
	}

	cfg, _ := json.Marshal(config{Binary: false, Dir: false, Protocol: 1})
	tx.Feed([]byte("#CFG:" + EncodeText(cfg) + "\n"))
	if !strings.Contains(string(tx.TakeOutput(nil)), "#NUM:1") {
		t.Fatal("expected #NUM:1")
	}
	tx.Feed([]byte("#SUCC:1\n"))
	if !strings.Contains(string(tx.TakeOutput(nil)), "#NAME:") {
		t.Fatal("expected #NAME")
	}
	tx.Feed([]byte("#SUCC:" + EncodeText([]byte("hello.txt")) + "\n"))
	if !strings.Contains(string(tx.TakeOutput(nil)), "#SIZE:") {
		t.Fatal("expected #SIZE")
	}
	tx.Feed([]byte("#SUCC:18\n"))
	if !strings.Contains(string(tx.TakeOutput(nil)), "#DATA:") {
		t.Fatal("expected #DATA")
	}
	tx.Feed([]byte("#SUCC:18\n"))
	if !strings.Contains(string(tx.TakeOutput(nil)), "#MD5:") {
		t.Fatal("expected #MD5")
	}
	sum := md5.Sum(content)
	tx.Feed([]byte("#SUCC:" + EncodeText(sum[:]) + "\n"))
	if !strings.Contains(string(tx.TakeOutput(nil)), "#EXIT:") || !tx.Finished() || tx.Err() != nil {
		t.Fatalf("expected clean send completion, err=%v", tx.Err())
	}
	tx.Feed([]byte("user@host:~$ "))
	if string(tx.Leftover()) != "user@host:~$ " {
		t.Fatalf("post-send leftover = %q", tx.Leftover())
	}

	// Also verify Cancel + Leftover
	tx2, err := NewSend([]SendFile{{Path: fPath, Rel: []string{"hello.txt"}, Size: int64(len(content))}}, Trigger{Mode: 'R'})
	if err != nil {
		t.Fatal(err)
	}
	tx2.Cancel()
	if !errors.Is(tx2.Err(), ErrCancelled) || !tx2.Finished() {
		t.Fatalf("unexpected cancel state: err=%v fin=%v", tx2.Err(), tx2.Finished())
	}
	tx2.Feed([]byte("cancelled-prompt# "))
	if string(tx2.Leftover()) != "cancelled-prompt# " {
		t.Fatalf("post-cancel leftover lost: %q", tx2.Leftover())
	}
}
