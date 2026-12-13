package app

import (
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

func TestParseRemoteShellHistory(t *testing.T) {
	raw := strings.Join([]string{
		"#1700000001",
		"ls -la",
		"   ",
		"systemctl status nginx",
		": 1700000010:0;df -h",
		": 1700000020:0;ls -la",
		": 1700000030:0;echo line1 \\",
		"  && echo line2",
		": 1700000040:0;tail -n 50 /var/log/nginx/error.log",
		": 1700000050:0;df -h",
		"",
	}, "\r\n")

	got := parseRemoteShellHistory(raw, 300)
	want := []string{
		"df -h",
		"tail -n 50 /var/log/nginx/error.log",
		"echo line1 \n  && echo line2",
		"ls -la",
		"systemctl status nginx",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("parseRemoteShellHistory mismatch:\n got: %#v\nwant: %#v", got, want)
	}

	limited := parseRemoteShellHistory(raw, 2)
	if len(limited) != 2 || limited[0] != "df -h" || limited[1] != "tail -n 50 /var/log/nginx/error.log" {
		t.Fatalf("limit truncation failed: %#v", limited)
	}

	if empty := parseRemoteShellHistory("  \n\n#1700000001\n", 10); len(empty) != 0 {
		t.Fatalf("expected empty history, got %#v", empty)
	}
}

func TestSftpUploadDirectoryDialogAndRemoteHistory(t *testing.T) {
	demoRoot := t.TempDir()
	srv, err := demo.Start(demoRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	localDir := filepath.Join(t.TempDir(), "deploy-bundle")
	subDir := filepath.Join(localDir, "conf", "sites")
	emptySubDir := filepath.Join(localDir, "empty-dir")
	if err := os.MkdirAll(subDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(emptySubDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(localDir, "README.md"), []byte("hello bundle\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "app.conf"), []byte("server { listen 80; }\n"), 0600); err != nil {
		t.Fatal(err)
	}

	var (
		mu       sync.Mutex
		progress []model.TransferProgress
		appRef   *App
	)
	a, err := New(t.TempDir(), EmitterFunc(func(name string, value any) {
		switch name {
		case "hostkey:challenge":
			if ch, ok := value.(model.HostKeyChallenge); ok {
				go func() {
					if appRef != nil {
						_ = appRef.RespondHostKey(ch.ChallengeID, true)
					}
				}()
			}
		case "sftp:progress":
			if p, ok := value.(model.TransferProgress); ok {
				mu.Lock()
				progress = append(progress, p)
				mu.Unlock()
			}
		}
	}), Dialogs{
		SelectDirectory: func() (string, error) {
			return localDir, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	appRef = a
	defer func() {
		if err := Shutdown(t.Context(), a); err != nil {
			t.Error(err)
		}
	}()

	saved, err := a.SaveHost(srv.Host("demo-node", ""))
	if err != nil {
		t.Fatal(err)
	}
	sess, err := a.ConnectHost(saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer a.CloseSession(sess.SessionID)

	// Remote history against demo sshd must not fail or hang (returns empty slice cleanly).
	hist, err := a.GetRemoteShellHistory(sess.SessionID, 100)
	if err != nil || hist == nil {
		t.Fatalf("GetRemoteShellHistory failed: err=%v hist=%#v", err, hist)
	}

	// Upload entire directory via dialog.
	uploaded, err := a.SftpUploadDirectoryDialog(sess.SessionID, demo.Home)
	if err != nil {
		t.Fatal(err)
	}
	if len(uploaded) != 2 {
		t.Fatalf("expected 2 uploaded files, got %d: %v", len(uploaded), uploaded)
	}

	// Verify remote files and empty subdirectory were created accurately.
	readme, err := a.SftpReadText(sess.SessionID, demo.Home+"/deploy-bundle/README.md")
	if err != nil || readme != "hello bundle\n" {
		t.Fatalf("unexpected remote README.md: err=%v content=%q", err, readme)
	}
	conf, err := a.SftpReadText(sess.SessionID, demo.Home+"/deploy-bundle/conf/sites/app.conf")
	if err != nil || conf != "server { listen 80; }\n" {
		t.Fatalf("unexpected remote app.conf: err=%v content=%q", err, conf)
	}
	emptyEntry, err := a.SftpStat(sess.SessionID, demo.Home+"/deploy-bundle/empty-dir")
	if err != nil || !emptyEntry.IsDir {
		t.Fatalf("empty subdir missing on remote: err=%v entry=%+v", err, emptyEntry)
	}

	// Verify all emitted transfer events share a single aggregated TransferID with timestamps and done status.
	mu.Lock()
	defer mu.Unlock()
	if len(progress) < 2 {
		t.Fatalf("expected aggregated progress events, got %d", len(progress))
	}
	transferID := progress[0].TransferID
	if transferID == "" || progress[0].StartedAt == 0 {
		t.Fatalf("missing transferId or startedAt in first event: %+v", progress[0])
	}
	for _, ev := range progress {
		if ev.TransferID != transferID {
			t.Fatalf("expected single aggregated transfer task, saw multiple IDs: %s vs %s", transferID, ev.TransferID)
		}
	}
	last := progress[len(progress)-1]
	if last.Status != "done" || last.UpdatedAt == 0 || !strings.Contains(last.FileName, "2/2") {
		t.Fatalf("unexpected final folder progress event: %+v", last)
	}
	fetched, err := a.GetTransfer(transferID)
	if err != nil || fetched.Status != "done" || fetched.TransferID != transferID {
		t.Fatalf("GetTransfer failed for folder upload: err=%v fetched=%+v", err, fetched)
	}

	// Single-RTT editable file read + checked save + conflict detection via App API.
	editTarget := demo.Home + "/deploy-bundle/README.md"
	opened, err := a.SftpReadEditableFileWithEncoding(sess.SessionID, editTarget, false, "utf-8")
	if err != nil {
		t.Fatal(err)
	}
	if opened.ModTime == 0 || opened.PermOctal == "" {
		t.Fatalf("expected editable stat fields from read, got %+v", opened)
	}
	savedRes, err := a.SftpSaveEditableFile(sess.SessionID, editTarget, "updated v1\n", "utf-8", opened.ModTime, opened.Size)
	if err != nil || !savedRes.Saved || savedRes.Conflict || savedRes.Size != int64(len("updated v1\n")) {
		t.Fatalf("SftpSaveEditableFile failed: res=%+v err=%v", savedRes, err)
	}
	if err := a.SftpWriteText(sess.SessionID, editTarget, "external change longer content\n"); err != nil {
		t.Fatal(err)
	}
	conflictRes, err := a.SftpSaveEditableFile(sess.SessionID, editTarget, "stale client edit\n", "utf-8", savedRes.ModTime, savedRes.Size)
	if err != nil || conflictRes.Saved || !conflictRes.Conflict {
		t.Fatalf("expected conflict on stale baseline: res=%+v err=%v", conflictRes, err)
	}
	forcedRes, err := a.SftpSaveEditableFile(sess.SessionID, editTarget, "forced save\n", "utf-8", 0, -1)
	if err != nil || !forcedRes.Saved || forcedRes.Conflict {
		t.Fatalf("expected forced save to succeed: res=%+v err=%v", forcedRes, err)
	}
}

func TestAppPiSkillsLifecycle(t *testing.T) {
	skillPath := filepath.Join(t.TempDir(), "quick-k8s.md")
	if err := os.WriteFile(skillPath, []byte("---\nname: quick-k8s\ndescription: K8s 只读检查\n---\n\n使用 kubectl get pods。\n"), 0600); err != nil {
		t.Fatal(err)
	}

	a, err := New(t.TempDir(), EmitterFunc(func(string, any) {}), Dialogs{
		SelectSkill: func() (string, error) {
			return skillPath, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := Shutdown(t.Context(), a); err != nil {
			t.Error(err)
		}
	}()

	initial, err := a.ListPiSkills()
	if err != nil {
		t.Fatal(err)
	}
	hasHandbook := false
	for _, s := range initial {
		if s.ID == "builtin:arcssh-terminal-handbook" && s.Enabled {
			hasHandbook = true
		}
		if s.Source == "system" && s.Enabled {
			t.Fatalf("system skill should be disabled by default: %+v", s)
		}
	}
	if !hasHandbook {
		t.Fatalf("builtin handbook not enabled: %+v", initial)
	}

	afterImport, err := a.ImportPiSkillDialog()
	if err != nil {
		t.Fatal(err)
	}
	var importedID string
	for _, s := range afterImport {
		if s.Source == "custom" && s.Name == "quick-k8s" {
			importedID = s.ID
		}
	}
	if importedID == "" {
		t.Fatalf("imported custom skill missing: %+v", afterImport)
	}

	text, err := a.ReadPiSkillContent(importedID)
	if err != nil || !strings.Contains(text, "kubectl get pods") {
		t.Fatalf("ReadPiSkillContent failed: err=%v text=%q", err, text)
	}

	toggled, err := a.SetPiSkillEnabled(importedID, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range toggled {
		if s.ID == importedID && s.Enabled {
			t.Fatal("expected custom skill to be disabled after toggle")
		}
	}

	afterDel, err := a.DeleteCustomPiSkill(importedID)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range afterDel {
		if s.ID == importedID {
			t.Fatal("deleted custom skill still present")
		}
	}
}
