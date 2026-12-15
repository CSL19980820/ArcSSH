package zmodem

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestZmodemMatchTriggerAcrossPacketBoundaries(t *testing.T) {
	prefix := "sz: starting transfer\r\n"
	zrqinit := appendHexHeader(nil, zRQINIT, [4]byte{})
	banner := append([]byte("rz\r"), zrqinit...)
	trailing := "ignored-extra"
	full := append(append([]byte(prefix), banner...), trailing...)

	// Header body completes after "rz\r" + "**\x18B" + 14 hex chars (18 bytes).
	// Every split inside that 21-byte trigger header must report ok=false, more=true.
	headerCoreEnd := len(prefix) + len("rz\r") + 18
	for split := len(prefix) + 1; split < headerCoreEnd; split++ {
		_, _, _, ok, more := MatchTrigger(full[:split])
		if ok || !more {
			t.Fatalf("at split %d: expected incomplete more=true, got ok=%v more=%v", split, ok, more)
		}
		joined := append(append([]byte{}, full[:split]...), full[split:]...)
		start, end, trig, ok, more := MatchTrigger(joined)
		if !ok || more {
			t.Fatalf("at split %d reassembled: expected complete trigger, got ok=%v more=%v", split, ok, more)
		}
		if trig.Direction != TriggerDownload {
			t.Fatalf("expected TriggerDownload, got %v", trig.Direction)
		}
		if start != len(prefix) || string(joined[end:]) != trailing {
			t.Fatalf("slice bounds wrong: start=%d end=%d tail=%q", start, end, joined[end:])
		}
	}

	zrinit := appendHexHeader(nil, zRINIT, [4]byte{0, 0, 0, canFDX | canFC32})
	_, _, trigUp, ok, _ := MatchTrigger(zrinit)
	if !ok || trigUp.Direction != TriggerUpload {
		t.Fatalf("expected TriggerUpload from ZRINIT, got ok=%v dir=%v", ok, trigUp.Direction)
	}
}

func drivePair(t *testing.T, tx, rx Engine, postRxTail, postTxTail []byte) {
	t.Helper()
	for step := 0; step < 500 && (!tx.Finished() || !rx.Finished()); step++ {
		outTx := tx.TakeOutput(nil)
		if len(outTx) > 0 {
			rx.Feed(outTx)
		}
		outRx := rx.TakeOutput(nil)
		if len(outRx) > 0 {
			tx.Feed(outRx)
		}
		if len(outTx) == 0 && len(outRx) == 0 {
			break
		}
	}
	// Drain any final ZFIN / "OO" exchange.
	for range 4 {
		if out := tx.TakeOutput(nil); len(out) > 0 {
			rx.Feed(out)
		}
		if out := rx.TakeOutput(nil); len(out) > 0 {
			tx.Feed(out)
		}
	}
	if len(postRxTail) > 0 {
		rx.Feed(postRxTail)
	}
	if len(postTxTail) > 0 {
		tx.Feed(postTxTail)
	}
}

func TestEndToEndSendReceiveDirTargetAtomicCommitAndLeftover(t *testing.T) {
	destDir := t.TempDir()
	// Include control chars, ZDLE, DEL, 0xff, '@\r' sequences to exercise full ZDLE escaping.
	payload := make([]byte, 32*1024+123)
	if _, err := rand.Read(payload); err != nil {
		t.Fatal(err)
	}
	copy(payload[100:], []byte{'@', '\r', zdle, xon, xoff, 0x7f, 0xff, 0x00, 0x8d})

	tx := NewSender([]SendFile{{
		Name:    "../../../etc/cron.d/report.bin",
		Size:    int64(len(payload)),
		ModTime: time.Unix(1700000000, 0),
		Mode:    0o644,
		Source:  bytes.NewReader(payload),
	}}, SendOptions{BlockSize: 1024, Window: 8192})

	rx := NewReceiver(DirTarget{Dir: destDir})
	// Kick off transfer with initial ZRINIT from receiver (as after ZRQINIT).
	rx.Feed(appendHexHeader(nil, zRQINIT, [4]byte{}))
	rxPrompt := []byte("user@host:~$ ")
	txPrompt := []byte("upload done$ ")
	drivePair(t, tx, rx, rxPrompt, txPrompt)

	if !tx.Finished() || tx.Err() != nil {
		t.Fatalf("sender failed: fin=%v err=%v trace=%v", tx.Finished(), tx.Err(), tx.Trace())
	}
	if !rx.Finished() || rx.Err() != nil {
		t.Fatalf("receiver failed: fin=%v err=%v trace=%v", rx.Finished(), rx.Err(), rx.Trace())
	}

	// Verify traversal stripped to safe basename only and placed inside destDir.
	savedPath := filepath.Join(destDir, "report.bin")
	got, err := os.ReadFile(savedPath)
	if err != nil {
		t.Fatalf("expected sanitized report.bin in destDir: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("transferred payload mismatch (got %d bytes, want %d)", len(got), len(payload))
	}

	// Ensure no leftover temp files remain.
	entries, err := os.ReadDir(destDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "report.bin" {
		t.Fatalf("unexpected files remaining in destDir: %+v", entries)
	}

	if string(rx.Leftover()) != string(rxPrompt) {
		t.Fatalf("receiver Leftover = %q, want %q", rx.Leftover(), rxPrompt)
	}
	if string(tx.Leftover()) != string(txPrompt) {
		t.Fatalf("sender Leftover = %q, want %q", tx.Leftover(), txPrompt)
	}
}

func TestZmodemResumeFromPartialAndCRCVerification(t *testing.T) {
	destDir := t.TempDir()
	full := []byte("0123456789ABCDEF" + strings.Repeat("ZMODEM-RESUME-DATA-", 500))
	splitAt := 4096

	// Pre-create partial staging file as if an earlier transfer failed at offset 4096.
	partPath := filepath.Join(destDir, ".arcssh-zmodem-resume.bin.part")
	if err := os.WriteFile(partPath, full[:splitAt], 0o600); err != nil {
		t.Fatal(err)
	}

	tx := NewSender([]SendFile{{
		Name:   "resume.bin",
		Size:   int64(len(full)),
		Source: bytes.NewReader(full),
	}}, SendOptions{BlockSize: 1024, Window: 4096})
	rx := NewReceiver(DirTarget{Dir: destDir, Resume: true})

	rx.Feed(appendHexHeader(nil, zRQINIT, [4]byte{}))
	// Step until ZFILE -> ZRPOS(4096) and verify tx only sends remaining bytes after splitAt.
	tx.Feed(rx.TakeOutput(nil)) // ZRINIT
	zfilePkt := tx.TakeOutput(nil)
	rx.Feed(zfilePkt)
	zrposPkt := rx.TakeOutput(nil)

	// Verify ZRPOS requested offset 4096.
	var probe parser
	for _, b := range zrposPkt {
		if probe.step(b) == evHeader {
			if probe.hdr.kind != zRPOS || probe.hdr.position != uint32(splitAt) {
				t.Fatalf("expected ZRPOS(%d), got kind=%s pos=%d", splitAt, frameName(probe.hdr.kind), probe.hdr.position)
			}
		}
	}

	tx.Feed(zrposPkt)
	drivePair(t, tx, rx, nil, nil)
	if tx.Err() != nil || rx.Err() != nil {
		t.Fatalf("resume transfer failed: tx=%v rx=%v", tx.Err(), rx.Err())
	}
	got, err := os.ReadFile(filepath.Join(destDir, "resume.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, full) {
		t.Fatalf("resumed file content corrupted")
	}

	// Also verify Sender ZCRC calculation and CRC-16/CRC-32 damage rejection.
	crcTx := NewSender([]SendFile{{Name: "a.bin", Size: int64(len(full)), Source: bytes.NewReader(full)}}, SendOptions{})
	crcTx.Feed(appendHexHeader(nil, zRINIT, [4]byte{}))
	_ = crcTx.TakeOutput(nil)
	crcTx.Feed(appendHexHeader(nil, zCRC, positionBytes(16)))
	resp := crcTx.TakeOutput(nil)
	var crcParser parser
	var gotCRC uint32
	for _, b := range resp {
		if crcParser.step(b) == evHeader && crcParser.hdr.kind == zCRC {
			gotCRC = crcParser.hdr.position
		}
	}
	wantCRC := crc32Update(0, full[:16])
	if gotCRC != wantCRC {
		t.Fatalf("ZCRC mismatch: got %x want %x", gotCRC, wantCRC)
	}

	// Corrupt a subpacket byte -> parser must emit evBadData -> Receiver triggers ZRPOS resync.
	pkt := appendSubpacket(nil, []byte("hello"), zcrcw, false, false)
	pkt[2] ^= 0xff
	var badP parser
	badP.wantData(false)
	var sawBad bool
	for _, b := range pkt {
		if badP.step(b) == evBadData {
			sawBad = true
		}
	}
	if !sawBad {
		t.Fatal("corrupted CRC-16 subpacket was not rejected")
	}
}

func TestReceiverSafelyRejectsZCommand(t *testing.T) {
	rx := NewReceiver(DirTarget{Dir: t.TempDir()})
	// Simulate peer sending ZCOMMAND followed by command subpacket "rm -rf /"
	pkt := appendBinaryHeader(nil, zCOMMAND, [4]byte{}, false, false)
	pkt = appendSubpacket(pkt, []byte("rm -rf /\x00"), zcrcw, false, false)
	rx.Feed(pkt)

	if rx.RejectedCommands() != 1 {
		t.Fatalf("expected RejectedCommands == 1, got %d", rx.RejectedCommands())
	}
	if rx.Err() != nil {
		t.Fatalf("receiver should reject ZCOMMAND gracefully without crashing: %v", rx.Err())
	}
	reply := rx.TakeOutput(nil)
	var p parser
	var sawCompl bool
	for _, b := range reply {
		if p.step(b) == evHeader && p.hdr.kind == zCOMPL && p.hdr.flags[0] == 1 {
			sawCompl = true
		}
	}
	if !sawCompl {
		t.Fatalf("expected ZCOMPL(1) failure response to ZCOMMAND, got %s", hex.EncodeToString(reply))
	}
}

func TestDirTargetGuardsAndCommitSemantics(t *testing.T) {
	root := t.TempDir()
	// Plain file cannot act as target directory.
	fileTarget := filepath.Join(root, "not-a-dir")
	if err := os.WriteFile(fileTarget, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := (DirTarget{Dir: fileTarget}).Open(FileInfo{Name: "a.txt", Size: 1}); err == nil {
		t.Fatal("DirTarget must reject non-directory path")
	}

	// Optional symlink check where host allows os.Symlink.
	realDir := filepath.Join(root, "real")
	_ = os.Mkdir(realDir, 0o755)
	symDir := filepath.Join(root, "sym")
	if err := os.Symlink(realDir, symDir); err == nil {
		if _, err := (DirTarget{Dir: symDir}).Open(FileInfo{Name: "a.txt", Size: 1}); err == nil {
			t.Fatal("DirTarget must refuse symlink root via Lstat")
		}
	}

	// Receiver aborts mid-transfer -> staging temp file cleaned up on Close (never committed).
	dlDir := filepath.Join(root, "dl")
	if err := os.Mkdir(dlDir, 0o755); err != nil {
		t.Fatal(err)
	}
	rx := NewReceiver(DirTarget{Dir: dlDir})
	rx.Feed(appendHexHeader(nil, zRQINIT, [4]byte{}))
	_ = rx.TakeOutput(nil)
	zfile := appendBinaryHeader(nil, zFILE, [4]byte{0, 0, 0, 1}, true, false)
	zfile = appendSubpacket(zfile, []byte("secret.txt\x00100\x00"), zcrcw, true, false)
	rx.Feed(zfile)
	rx.Cancel()
	if !errors.Is(rx.Err(), ErrCancelled) {
		t.Fatalf("expected ErrCancelled, got %v", rx.Err())
	}
	entries, err := os.ReadDir(dlDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("cancelled non-resumable transfer leaked temp or target files: %+v", entries)
	}
}
