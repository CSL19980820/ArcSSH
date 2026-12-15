package diag

import (
	"arcssh/internal/crashlog"
	"arcssh/internal/model"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRingLog400LinesEviction(t *testing.T) {
	ring := NewDefaultLog()
	for i := range 450 {
		_, _ = fmt.Fprintf(ring, "line-%03d\n", i)
	}
	lines := ring.Lines()
	if len(lines) != DefaultMaxLines {
		t.Fatalf("got %d lines, want %d", len(lines), DefaultMaxLines)
	}
	if lines[0] != "line-050" || lines[len(lines)-1] != "line-449" {
		t.Fatalf("unexpected ring bounds: first=%q last=%q", lines[0], lines[len(lines)-1])
	}
}

func TestLongestFirstTwoStageRedaction(t *testing.T) {
	r := NewRedactor()
	r.Hide("corp.local", "<domain>")
	r.Hide("db.prod.corp.local", "<prod-db>")
	r.HideUser("deploybot")
	r.HideProxy("http://alice:supersecret@proxy.internal:8080")
	r.HideKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData")

	home, _ := os.UserHomeDir()
	input := strings.Join([]string{
		"connecting to db.prod.corp.local and mail.corp.local",
		"proxy=http://alice:supersecret@proxy.internal:8080",
		"auth deploybot@10.20.30.40 key=ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData",
		"password=TopSecret123 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9",
		"token sk-1234567890abcdefghij ghp_1234567890abcdefghij",
		"ipv6 2001:db8::1 email ops@example.org",
		"-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----",
		"home path " + filepath.Join(home, ".ssh", "config"),
	}, "\n")

	out := r.Apply(input)

	for _, leaked := range []string{
		"db.prod.corp.local",
		"corp.local",
		"deploybot",
		"supersecret",
		"proxy.internal",
		"10.20.30.40",
		"2001:db8::1",
		"TopSecret123",
		"eyJhbGciOiJIUzI1NiJ9",
		"sk-1234567890abcdefghij",
		"ghp_1234567890abcdefghij",
		"ops@example.org",
		"AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData",
		"-----BEGIN OPENSSH PRIVATE KEY-----",
	} {
		if strings.Contains(out, leaked) {
			t.Fatalf("redacted output leaked %q:\n%s", leaked, out)
		}
	}
	if !strings.Contains(out, "<prod-db>") || !strings.Contains(out, "<domain>") {
		t.Fatalf("expected longest-first host stand-ins in:\n%s", out)
	}
	if len(home) > 3 && strings.Contains(out, home) {
		t.Fatalf("expected user home dir masked to '~', got:\n%s", out)
	}
}

func TestExportReportCombinesLogsAndPreviousCrash(t *testing.T) {
	tmp := t.TempDir()
	logDir := crashlog.Dir(tmp)
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		t.Fatal(err)
	}
	crashFile := filepath.Join(logDir, "crash.log")
	if err := os.WriteFile(crashFile, []byte("fatal error: out of memory at 192.168.1.55\ngoroutine 1 [running]:\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sess, err := crashlog.Start(logDir)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()

	ring := NewDefaultLog()
	_, _ = ring.Write([]byte("connected root@10.0.0.8\n"))

	red := NewRedactor()
	res, err := ExportReport(ExportOptions{
		OutputDir:    filepath.Join(tmp, "exports"),
		Build:        model.BuildInfo{Version: "0.12.0", OS: "windows", Arch: "amd64", DataDirMode: "standard"},
		Log:          ring,
		Redactor:     red,
		CrashLogPath: sess.PreviousCrash,
	})
	if err != nil {
		t.Fatalf("ExportReport failed: %v", err)
	}
	if !res.Meta.Redacted || res.Meta.FilePath == "" {
		t.Fatalf("unexpected report meta: %+v", res.Meta)
	}
	if strings.Contains(res.Content, "10.0.0.8") || strings.Contains(res.Content, "192.168.1.55") || strings.Contains(res.Content, "root@") {
		t.Fatalf("report leaked raw IP/user:\n%s", res.Content)
	}
	if !strings.Contains(res.Content, "== Previous Crash ==") || !strings.Contains(res.Content, "fatal error: out of memory") {
		t.Fatalf("expected previous crash section in report:\n%s", res.Content)
	}
}
