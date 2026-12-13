package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestShellQuoteAndArchiveCommandSafety(t *testing.T) {
	if got := shellQuote("plain.txt"); got != "'plain.txt'" {
		t.Fatalf("unexpected quote: %q", got)
	}
	malicious := "a'; rm -rf /; $(whoami) `id` $HOME"
	quoted := shellQuote(malicious)
	if !strings.HasPrefix(quoted, "'") || !strings.HasSuffix(quoted, "'") {
		t.Fatalf("not single-quoted: %q", quoted)
	}
	if got := shellQuote("it's"); got != `'it'\''s'` {
		t.Fatalf("single quote escape failed: %q", got)
	}

	archivePath, cmd, err := buildCompressCommand(
		[]string{"/home/ops/workspace/apps", "/home/ops/workspace/-evil;rm -rf ~"},
		"backup",
	)
	if err != nil {
		t.Fatal(err)
	}
	if archivePath != "/home/ops/workspace/backup.tar.gz" {
		t.Fatalf("unexpected archivePath: %q", archivePath)
	}
	want := "tar -czf '/home/ops/workspace/backup.tar.gz' -C '/home/ops/workspace' -- 'apps' '-evil;rm -rf ~'"
	if cmd != want {
		t.Fatalf("compress cmd mismatch:\n got: %s\nwant: %s", cmd, want)
	}

	for _, badName := range []string{"../escape.tar.gz", "sub/a.tar.gz", `sub\a.tar.gz`, "..", ".", "a\nb.tar.gz"} {
		if _, _, err := buildCompressCommand([]string{"/home/ops/workspace/apps"}, badName); err == nil {
			t.Fatalf("accepted unsafe archiveName %q", badName)
		}
	}

	for _, relPath := range []string{"relative/dir", "a:b/file", "host:a.tar.gz", "-evil.txt"} {
		if _, _, err := buildCompressCommand([]string{relPath}, "ok.tar.gz"); err == nil {
			t.Fatalf("compress accepted non-absolute remote path %q", relPath)
		}
	}

	extractCases := map[string]string{
		"/tmp/a.tar.gz":   "tar -xzf '/tmp/a.tar.gz' -C '/tmp'",
		"/tmp/a.tgz":      "tar -xzf '/tmp/a.tgz' -C '/tmp'",
		"/tmp/a.tar":      "tar -xf '/tmp/a.tar' -C '/tmp'",
		"/tmp/a.tar.bz2":  "tar -xjf '/tmp/a.tar.bz2' -C '/tmp'",
		"/tmp/a.tar.xz":   "tar -xJf '/tmp/a.tar.xz' -C '/tmp'",
		"/tmp/a.zip":      "unzip -o '/tmp/a.zip' -d '/tmp'",
		"/tmp/o'k.tar.gz": `tar -xzf '/tmp/o'\''k.tar.gz' -C '/tmp'`,
	}
	for input, expect := range extractCases {
		got, err := buildExtractCommand(input)
		if err != nil || got != expect {
			t.Fatalf("extract(%q) = %q, %v; want %q", input, got, err, expect)
		}
	}
	if _, err := buildExtractCommand("/tmp/not-an-archive.sh"); err == nil {
		t.Fatal("accepted unsupported archive extension")
	}
	for _, relArchive := range []string{"-q.zip", "-x.zip", "host:a.tar.gz", "relative/a.tar.gz"} {
		if _, err := buildExtractCommand(relArchive); err == nil {
			t.Fatalf("extract accepted non-absolute remote path %q", relArchive)
		}
	}
}

func TestScanSSHKeyDirFilteringAndPriority(t *testing.T) {
	dir := t.TempDir()
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	pemBody := "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----\n"
	rsaBody := "-----BEGIN RSA PRIVATE KEY-----\nxyz789\n-----END RSA PRIVATE KEY-----\n"
	write("id_rsa", rsaBody)
	write("id_ed25519", pemBody)
	write("deploy_key", pemBody)
	write("id_ed25519.pub", "ssh-ed25519 AAAA...")
	write("known_hosts", "127.0.0.1 ssh-ed25519 AAAA...")
	write("known_hosts.old", "127.0.0.1 ssh-ed25519 AAAA...")
	write("config", "Host prod\n  HostName 10.0.0.1\n")
	write("authorized_keys", "ssh-ed25519 AAAA...")
	write("random_notes", "not a private key at all")
	write("huge_key", pemBody+strings.Repeat("A", 70<<10))
	if err := os.Mkdir(filepath.Join(dir, "subdir"), 0700); err != nil {
		t.Fatal(err)
	}

	got := scanSSHKeyDir(dir)
	if len(got) != 3 {
		t.Fatalf("expected 3 private keys, got %d: %v", len(got), got)
	}
	if filepath.Base(got[0]) != "id_ed25519" || filepath.Base(got[1]) != "id_rsa" || filepath.Base(got[2]) != "deploy_key" {
		t.Fatalf("unexpected key priority order: %v", got)
	}
}

func TestSaveTextFileDialogAndForceQuit(t *testing.T) {
	dir := t.TempDir()
	outPath := filepath.Join(dir, "session.log")
	forced := false
	a, err := New(t.TempDir(), EmitterFunc(func(string, any) {}), Dialogs{
		SaveTextFile: func(defaultName string) (string, error) {
			if defaultName != "prod-api.log" {
				t.Errorf("unexpected defaultName: %q", defaultName)
			}
			return outPath, nil
		},
		ForceQuit: func() { forced = true },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := Shutdown(t.Context(), a); err != nil {
			t.Error(err)
		}
	}()

	saved, err := a.SaveTextFileDialog("../prod-api.log", "line1\n中文日志\n")
	if err != nil || saved != outPath {
		t.Fatalf("SaveTextFileDialog = %q, %v", saved, err)
	}
	data, err := os.ReadFile(outPath)
	if err != nil || string(data) != "line1\n中文日志\n" {
		t.Fatalf("saved text mismatch: %q %v", string(data), err)
	}
	if err := a.ForceQuit(); err != nil || !forced {
		t.Fatalf("ForceQuit failed: forced=%v err=%v", forced, err)
	}
}
