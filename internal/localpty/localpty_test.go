package localpty

import (
	"bytes"
	"os"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestDiscoverShells(t *testing.T) {
	profiles := DiscoverShells()
	if len(profiles) == 0 {
		t.Fatal("expected at least one local shell profile to be discovered")
	}
	defaultCount := 0
	for _, p := range profiles {
		if strings.TrimSpace(p.ID) == "" || strings.TrimSpace(p.Name) == "" || strings.TrimSpace(p.Path) == "" {
			t.Fatalf("discovered shell profile has empty required field: %+v", p)
		}
		if p.IsDefault {
			defaultCount++
		}
	}
	if defaultCount != 1 {
		t.Fatalf("expected exactly 1 default shell profile, got %d (%+v)", defaultCount, profiles)
	}
}

func TestOpenResizeEchoAndShutdown(t *testing.T) {
	mgr := NewManager()
	defer mgr.Shutdown()

	cwd := t.TempDir()
	profileID := ""
	if runtime.GOOS == "windows" {
		profileID = "cmd"
	}

	var outputMu sync.Mutex
	var observed bytes.Buffer

	sess, err := mgr.Open(OpenOptions{
		ProfileID: profileID,
		Cwd:       cwd,
		Cols:      100,
		Rows:      30,
		OnOutput: func(data []byte) {
			outputMu.Lock()
			observed.Write(data)
			outputMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("open local PTY failed: %v", err)
	}

	attached, release, err := mgr.Attach(sess.SessionID, sess.ShellID)
	if err != nil {
		t.Fatalf("attach local session failed: %v", err)
	}
	defer release()
	if attached != sess {
		t.Fatal("attached session mismatch")
	}
	if _, _, dupErr := mgr.Attach(sess.SessionID, sess.ShellID); dupErr == nil {
		t.Fatal("expected duplicate attach to fail")
	}

	if err := sess.Resize(120, 40); err != nil {
		t.Fatalf("resize local PTY failed: %v", err)
	}

	const marker = "ARCSSH_LOCALPTY_OK_9371"
	cmdText := "echo " + marker + "\r\n"
	if runtime.GOOS != "windows" {
		cmdText = "echo " + marker + "\n"
	}
	if _, err := sess.Input.Write([]byte(cmdText)); err != nil {
		t.Fatalf("write command to local PTY failed: %v", err)
	}

	var collected bytes.Buffer
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		buf := make([]byte, 4096)
		for {
			n, rerr := sess.Output.Read(buf)
			if n > 0 {
				collected.Write(buf[:n])
				if bytes.Contains(collected.Bytes(), []byte(marker)) {
					return
				}
			}
			if rerr != nil {
				return
			}
		}
	}()

	select {
	case <-readDone:
	case <-time.After(8 * time.Second):
		sess.Close()
		t.Fatalf("timed out waiting for local PTY echo; captured=%q", collected.String())
	}

	if !bytes.Contains(collected.Bytes(), []byte(marker)) {
		t.Fatalf("expected output to contain %q, got %q", marker, collected.String())
	}

	outputMu.Lock()
	hookBytes := observed.Len()
	outputMu.Unlock()
	if hookBytes == 0 {
		t.Fatal("expected OnOutput hook to receive PTY bytes")
	}

	_, _ = sess.Input.Write([]byte("exit\r\n"))
	sess.Close()
	sess.Close() // idempotent close

	if _, err := os.Stat(cwd); err != nil {
		t.Fatalf("expected temp working dir to remain intact: %v", err)
	}
}
