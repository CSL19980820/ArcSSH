package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStagedCompressCommandSupportsZipAndOverwriteGuard(t *testing.T) {
	arcPath, cmd, err := buildStagedCompressCommand([]string{"/opt/app"}, "release.zip", false)
	if err != nil {
		t.Fatal(err)
	}
	if arcPath != "/opt/app/../release.zip" && arcPath != "/opt/release.zip" {
		t.Fatalf("unexpected zip archive path: %q", arcPath)
	}
	if !strings.Contains(cmd, "zip -qr") || !strings.Contains(cmd, "mktemp -d") || !strings.Contains(cmd, "ARCHIVE_EXISTS:") {
		t.Fatalf("unexpected staged zip command: %s", cmd)
	}

	_, overwriteCmd, err := buildStagedCompressCommand([]string{"/opt/app"}, "release.tar.gz", true)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(overwriteCmd, "ARCHIVE_EXISTS:") || !strings.Contains(overwriteCmd, "mv -f") {
		t.Fatalf("unexpected overwrite staged command: %s", overwriteCmd)
	}
}

func TestBuildConfigValidationCommand(t *testing.T) {
	cases := map[string]string{
		"/etc/nginx/nginx.conf":           "nginx -t",
		"/etc/nginx/conf.d/site.conf":     "nginx -t",
		"/etc/systemd/system/app.service": "systemd-analyze verify",
		"/opt/stack/docker-compose.yml":   "docker compose -f",
		"/etc/caddy/Caddyfile":            "caddy validate",
		"/etc/haproxy/haproxy.cfg":        "haproxy -c -f",
		"/etc/ssh/sshd_config":            "sshd -t -f",
	}
	for remote, wantSubstr := range cases {
		tool, cmd, ok := buildConfigValidationCommand(remote)
		if !ok || tool == "" || !strings.Contains(cmd, wantSubstr) {
			t.Fatalf("buildConfigValidationCommand(%q) = (%q, %q, %v), want substr %q", remote, tool, cmd, ok, wantSubstr)
		}
	}
	if _, _, ok := buildConfigValidationCommand("/tmp/notes.txt"); ok {
		t.Fatal("plain text file should not match config validator")
	}
}

func TestLocalFsOperationsAndBridgeLifecycle(t *testing.T) {
	a, err := New(t.TempDir(), EmitterFunc(func(string, any) {}), Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		a.CloseSftpEnhancements()
		_ = Shutdown(t.Context(), a)
	}()

	workDir := t.TempDir()
	subDir := filepath.Join(workDir, "alpha")
	if err := a.LocalFsMkdir(subDir); err != nil {
		t.Fatal(err)
	}
	fileA := filepath.Join(workDir, "hello.txt")
	if err := os.WriteFile(fileA, []byte("world"), 0644); err != nil {
		t.Fatal(err)
	}
	hiddenFile := filepath.Join(workDir, ".secret")
	if err := os.WriteFile(hiddenFile, []byte("hidden"), 0644); err != nil {
		t.Fatal(err)
	}

	entries, err := a.LocalFsList(workDir, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || !entries[0].IsDir || entries[0].Name != "alpha" || entries[1].Name != "hello.txt" {
		t.Fatalf("unexpected visible local entries: %+v", entries)
	}

	entriesAll, err := a.LocalFsList(workDir, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(entriesAll) != 3 {
		t.Fatalf("expected 3 entries with hidden shown, got %d", len(entriesAll))
	}

	renamed := filepath.Join(workDir, "hello-renamed.txt")
	if err := a.LocalFsRename(fileA, renamed); err != nil {
		t.Fatal(err)
	}
	if err := a.LocalFsDelete(renamed); err != nil {
		t.Fatal(err)
	}

	roots, err := a.LocalFsRoots()
	if err != nil || len(roots) == 0 {
		t.Fatalf("expected local filesystem roots, got %v err=%v", roots, err)
	}

	a.InitSftpEnhancements()
	status, err := a.SftpGetBridgeStatus()
	if err != nil || !status.Running {
		t.Fatalf("expected SSH bridge running, got %+v err=%v", status, err)
	}
	if err := a.SftpSetBridgeReadOnly(true); err != nil {
		t.Fatal(err)
	}
	status2, err := a.SftpGetBridgeStatus()
	if err != nil || !status2.ReadOnly {
		t.Fatalf("expected SSH bridge readOnly=true, got %+v err=%v", status2, err)
	}
}
