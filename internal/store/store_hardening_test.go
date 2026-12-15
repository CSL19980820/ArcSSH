package store

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"arcssh/internal/paths"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestTombstonesRecordedForGroupHostServiceSnippetAndPrunedOnOpen(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	crypto.SetDataDirMode(paths.ModePortable)
	t.Cleanup(func() {
		crypto.SetDataDir("")
		crypto.SetDataDirMode("")
	})

	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}

	grp, err := s.SaveGroup(model.Group{Name: "grp-1"})
	if err != nil {
		t.Fatal(err)
	}
	host, err := s.SaveHost(model.HostConfig{
		Name: "host-1", Host: "10.0.0.1", Port: 22, GroupID: grp.ID,
		Auth: model.AuthConfig{Method: "password", Username: "ops", Password: "pw"},
	})
	if err != nil {
		t.Fatal(err)
	}
	svc, err := s.SaveMountedService(model.MountedService{HostID: host.ID, Name: "svc-1"})
	if err != nil {
		t.Fatal(err)
	}
	snip, err := s.SaveSnippet(model.Snippet{Name: "snip-1", Shell: "linux", Body: "ls"})
	if err != nil {
		t.Fatal(err)
	}

	if err := s.DeleteMountedService(svc.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteSnippet(snip.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteHost(host.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteGroup(grp.ID); err != nil {
		t.Fatal(err)
	}

	snap, err := s.ExportSyncSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"group:" + grp.ID,
		"host:" + host.ID,
		"service:" + svc.ID,
		"snippet:" + snip.ID,
	} {
		if ts, ok := snap.Deleted[key]; !ok || ts <= 0 {
			t.Fatalf("missing tombstone %q in snapshot: %+v", key, snap.Deleted)
		}
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	// Inject an expired (95d old) and a recent (10d old) tombstone and reopen.
	now := time.Now()
	tombPath := filepath.Join(dir, tombstonesFileName)
	rawMap := map[string]int64{}
	b, _ := os.ReadFile(tombPath)
	_ = json.Unmarshal(b, &rawMap)
	rawMap["host:expired-95d"] = now.Add(-95 * 24 * time.Hour).UnixMilli()
	rawMap["host:recent-10d"] = now.Add(-10 * 24 * time.Hour).UnixMilli()
	if err := writeJSON(tombPath, rawMap); err != nil {
		t.Fatal(err)
	}

	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	snap2, err := s2.ExportSyncSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := snap2.Deleted["host:expired-95d"]; ok {
		t.Fatalf("expected 95d old tombstone to be pruned on Open")
	}
	if _, ok := snap2.Deleted["host:recent-10d"]; !ok {
		t.Fatalf("expected 10d recent tombstone to survive Open")
	}
}

func TestTOTPSecretAndAutoFillRuleSecretRefSealing(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	crypto.SetDataDirMode(paths.ModePortable)
	t.Cleanup(func() {
		crypto.SetDataDir("")
		crypto.SetDataDirMode("")
	})

	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	saved, err := s.SaveHost(model.HostConfig{
		Name:            "mfa-node",
		Host:            "10.1.1.1",
		Port:            22,
		TOTPSecret:      "JBSWY3DPEHPK3PXP",
		AutoFillEnabled: true,
		AutoFillRules: []model.AutoFillRule{
			{ID: "r1", Name: "sudo-pw", Pattern: "password for", SecretRef: "super-sudo-secret", Kind: "password"},
		},
		Auth: model.AuthConfig{Method: "password", Username: "ops", Password: "login-secret"},
	})
	if err != nil {
		t.Fatal(err)
	}

	if !saved.HasTOTP || !saved.AutoFillEnabled || len(saved.AutoFillRules) != 1 || saved.AutoFillRules[0].SecretRef != "[sealed]" {
		t.Fatalf("unexpected HostSummary sanitization: %+v", saved)
	}

	rawVault, err := os.ReadFile(filepath.Join(dir, "vault.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{"JBSWY3DPEHPK3PXP", "super-sudo-secret", "login-secret"} {
		if strings.Contains(string(rawVault), leak) {
			t.Fatalf("plaintext secret %q leaked into vault.json", leak)
		}
	}

	edited, err := s.GetHostForEdit(saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if edited.TOTPSecret != "JBSWY3DPEHPK3PXP" || len(edited.AutoFillRules) != 1 || edited.AutoFillRules[0].SecretRef != "super-sudo-secret" {
		t.Fatalf("GetHostForEdit failed to decrypt TOTP/AutoFill: %+v", edited)
	}

	// HostSecrets includes decrypted TOTPSecret and AutoFill SecretRef for MCP redaction.
	secrets := s.HostSecrets(saved.ID)
	if !slices.Contains(secrets, "JBSWY3DPEHPK3PXP") || !slices.Contains(secrets, "super-sudo-secret") {
		t.Fatalf("HostSecrets missing TOTP or AutoFill secret: %+v", secrets)
	}

	// ExportVault(false) strips TOTPSecret and AutoFill SecretRef.
	_, pubHosts, err := s.ExportVault(false)
	if err != nil {
		t.Fatal(err)
	}
	if pubHosts[0].TOTPSecret != "" || pubHosts[0].AutoFillRules[0].SecretRef != "" {
		t.Fatalf("ExportVault(false) leaked secrets: %+v", pubHosts[0])
	}

	// Passing "[sealed]" on SaveHost preserves existing encrypted AutoFill SecretRef.
	edited.Name = "mfa-node-renamed"
	edited.AutoFillRules[0].SecretRef = "[sealed]"
	if _, err := s.SaveHost(edited); err != nil {
		t.Fatal(err)
	}
	reloaded, err := s.GetHostForEdit(saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.AutoFillRules[0].SecretRef != "super-sudo-secret" {
		t.Fatalf("expected [sealed] placeholder to preserve encrypted SecretRef, got %q", reloaded.AutoFillRules[0].SecretRef)
	}
}

func TestUnknownFieldsPreservedAndMinFormatReadOnlyLock(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	crypto.SetDataDirMode(paths.ModePortable)
	t.Cleanup(func() {
		crypto.SetDataDir("")
		crypto.SetDataDirMode("")
	})

	// 1. Compatible newer schemaVersion (minFormat <= CurrentFormat) preserves unknown fields across edits.
	vaultRaw := `{
  "schemaVersion": 3,
  "minFormat": 1,
  "futureTopMeta": {"tag": "v3"},
  "groups": [],
  "hosts": [
    {
      "id": "h1",
      "name": "before",
      "host": "10.0.0.9",
      "port": 22,
      "futureHostFlag": "keep-me",
      "auth": {"method": "password", "username": "root", "password": "", "privateKeyPath": "", "privateKeyPem": "", "passphrase": "", "authOrder": ["key"]},
      "jump": {"enabled": false, "hostId": ""},
      "proxy": {"type": "none", "host": "", "port": 0, "username": "", "password": ""},
      "prefs": {"timeoutMs": 10000, "keepaliveMs": 10000, "keepaliveMaxCount": 5, "termType": "xterm-256color", "encoding": "utf-8", "compression": false, "defaultRemoteDir": "", "followCwd": true, "monitorIntervalMs": 2000, "openFilesByDefault": true, "openMonitorByDefault": false, "initCommands": []},
      "useCount": 0,
      "lastConnectedAt": 0,
      "createdAt": 1,
      "updatedAt": 1
    }
  ]
}`
	prefsRaw := `{"schemaVersion": 2, "minFormat": 1, "theme": "obsidian", "futurePrefValue": {"nested": 42}}`
	snippetsRaw := `[{"id": "s1", "name": "n1", "body": "id", "shell": "linux", "tags": [], "futureSnippetField": "preserve-snip", "createdAt": 1, "updatedAt": 1}]`

	if err := os.WriteFile(filepath.Join(dir, "vault.json"), []byte(vaultRaw), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "prefs.json"), []byte(prefsRaw), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "snippets.json"), []byte(snippetsRaw), 0600); err != nil {
		t.Fatal(err)
	}

	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if s.IsFormatReadOnly() {
		t.Fatalf("minFormat=1 should not trigger read-only lock")
	}

	h, err := s.GetHostForEdit("h1")
	if err != nil {
		t.Fatal(err)
	}
	h.Name = "after"
	if _, err := s.SaveHost(h); err != nil {
		t.Fatal(err)
	}
	p := s.AppPrefs()
	p.FontSize = 17
	if err := s.SaveAppPrefs(p); err != nil {
		t.Fatal(err)
	}
	snips, _ := s.ListSnippets()
	snips[0].Body = "whoami"
	if _, err := s.SaveSnippet(snips[0]); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	afterVault, _ := os.ReadFile(filepath.Join(dir, "vault.json"))
	for _, needle := range []string{`"futureTopMeta"`, `"futureHostFlag"`, `"keep-me"`, `"after"`, `"schemaVersion": 3`} {
		if !strings.Contains(string(afterVault), needle) {
			t.Fatalf("vault.json lost %s after save:\n%s", needle, afterVault)
		}
	}
	afterPrefs, _ := os.ReadFile(filepath.Join(dir, "prefs.json"))
	if !strings.Contains(string(afterPrefs), `"futurePrefValue"`) {
		t.Fatalf("prefs.json lost futurePrefValue:\n%s", afterPrefs)
	}
	afterSnip, _ := os.ReadFile(filepath.Join(dir, "snippets.json"))
	if !strings.Contains(string(afterSnip), `"futureSnippetField"`) || !strings.Contains(string(afterSnip), `"preserve-snip"`) {
		t.Fatalf("snippets.json lost futureSnippetField:\n%s", afterSnip)
	}

	// 2. minFormat > CurrentFormat locks the entire store read-only and refuses overwrites.
	tooNewDir := t.TempDir()
	tooNewVault := `{"schemaVersion": 9, "minFormat": 2, "futureData": "untouched", "groups": [], "hosts": [{"id":"h1","name":"future-host","host":"1.2.3.4","port":22}]}`
	vaultPath := filepath.Join(tooNewDir, "vault.json")
	if err := os.WriteFile(vaultPath, []byte(tooNewVault), 0600); err != nil {
		t.Fatal(err)
	}
	sNew, err := Open(tooNewDir)
	if err != nil {
		t.Fatalf("Open on minFormat>CurrentFormat should open read-only, got %v", err)
	}
	if !sNew.IsFormatReadOnly() || !errors.Is(sNew.FormatReadOnlyError(), ErrFormatTooNew) {
		t.Fatalf("expected formatReadOnly with ErrFormatTooNew, got ro=%v err=%v", sNew.IsFormatReadOnly(), sNew.FormatReadOnlyError())
	}
	if hosts := sNew.ListHosts().Hosts; len(hosts) != 1 || hosts[0].Name != "future-host" {
		t.Fatalf("read-only view failed: %+v", hosts)
	}

	if _, err := sNew.SaveHost(model.HostConfig{Name: "overwrite", Host: "9.9.9.9", Port: 22}); !errors.Is(err, ErrFormatTooNew) {
		t.Fatalf("SaveHost must be rejected in read-only mode, got %v", err)
	}
	if err := sNew.DeleteHost("h1"); !errors.Is(err, ErrFormatTooNew) {
		t.Fatalf("DeleteHost must be rejected in read-only mode, got %v", err)
	}
	if err := sNew.SaveAppPrefs(sNew.AppPrefs()); !errors.Is(err, ErrFormatTooNew) {
		t.Fatalf("SaveAppPrefs must be rejected in read-only mode, got %v", err)
	}
	if err := sNew.RecordUsage("h1"); !errors.Is(err, ErrFormatTooNew) {
		t.Fatalf("RecordUsage must be rejected in read-only mode, got %v", err)
	}
	_ = sNew.Close()

	afterBytes, err := os.ReadFile(vaultPath)
	if err != nil || string(afterBytes) != tooNewVault {
		t.Fatalf("minFormat>CurrentFormat file was mutated!\nwant: %s\ngot:  %s", tooNewVault, afterBytes)
	}
}

func TestCorruptJSONQuarantinePreservesHistory(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	crypto.SetDataDirMode(paths.ModePortable)
	t.Cleanup(func() {
		crypto.SetDataDir("")
		crypto.SetDataDirMode("")
	})

	prefsPath := filepath.Join(dir, "prefs.json")
	if err := os.WriteFile(prefsPath, []byte("{corrupt-1"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(dir); err == nil {
		t.Fatalf("expected parse error for first corrupt prefs.json")
	}
	b1, err := os.ReadFile(prefsPath + ".corrupt")
	if err != nil || string(b1) != "{corrupt-1" {
		t.Fatalf("first corrupt file not quarantined to .corrupt: %q %v", b1, err)
	}

	// Second corrupt file must NOT overwrite .corrupt, instead saved to .corrupt.2.
	if err := os.WriteFile(prefsPath, []byte("{corrupt-2"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(dir); err == nil {
		t.Fatalf("expected parse error for second corrupt prefs.json")
	}
	b1Again, _ := os.ReadFile(prefsPath + ".corrupt")
	b2, err := os.ReadFile(prefsPath + ".corrupt.2")
	if string(b1Again) != "{corrupt-1" || err != nil || string(b2) != "{corrupt-2" {
		t.Fatalf("corrupt history clobbered: .corrupt=%q .corrupt.2=%q err=%v", b1Again, b2, err)
	}

	// Next Open succeeds cleanly because corrupt file was moved aside.
	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open after quarantining corrupt files failed: %v", err)
	}
	_ = s.Close()
}

func TestResetLostMasterKeyAndSecretsRecoversCleanly(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	crypto.SetDataDirMode(paths.ModePortable)
	t.Cleanup(func() {
		crypto.SetDataDir("")
		crypto.SetDataDirMode("")
	})

	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	h, err := s.SaveHost(model.HostConfig{
		Name: "secret-box", Host: "10.0.0.5", Port: 22,
		Auth: model.AuthConfig{Method: "password", Username: "u", Password: "pw1"},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Remove .master.key and clear cache -> ErrKeyLost.
	crypto.SetDataDir(dir)
	if err := os.Remove(filepath.Join(dir, ".master.key")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetHostForEdit(h.ID); !errors.Is(err, crypto.ErrKeyLost) {
		t.Fatalf("expected crypto.ErrKeyLost, got %v", err)
	}

	// Controlled explicit reset archives old vault, clears orphaned secrets, and recovers.
	if err := s.ResetLostMasterKeyAndSecrets(); err != nil {
		t.Fatalf("ResetLostMasterKeyAndSecrets: %v", err)
	}
	archives, _ := filepath.Glob(filepath.Join(dir, "backups", "lost-key-archive-*.json"))
	if len(archives) == 0 {
		t.Fatalf("expected raw encrypted files archived before reset")
	}
	if _, err := s.SaveHost(model.HostConfig{
		Name: "fresh-box", Host: "10.0.0.6", Port: 22,
		Auth: model.AuthConfig{Method: "password", Username: "u", Password: "pw2"},
	}); err != nil {
		t.Fatalf("SaveHost after explicit reset failed: %v", err)
	}
	_ = s.Close()
}
