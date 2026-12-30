package app

import (
	"arcssh/internal/crypto"
	"arcssh/internal/lock"
	"arcssh/internal/model"
	"context"
	"errors"
	"strings"
	"testing"
)

func TestAppKeychainLockTunnelAndBackupBindings(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	defer crypto.SetDataDir("")

	a, err := New(dir, EmitterFunc(func(string, any) {}), Dialogs{})
	if err != nil {
		t.Fatalf("New app: %v", err)
	}
	defer func() {
		a.ShutdownVaultOps()
		_ = Shutdown(context.Background(), a)
	}()
	a.InitVaultOps()

	// 1. Pure-Go SSH key generation (ed25519 + ecdsa-256)
	k1, err := a.GenerateCredentialKey(KeyGenerateRequest{
		Name:       "ops-ed25519",
		KeyType:    "ed25519",
		Passphrase: "key-pass-123",
	})
	if err != nil {
		t.Fatalf("GenerateCredentialKey ed25519: %v", err)
	}
	if !strings.HasPrefix(k1.PublicKey, "ssh-ed25519 ") || !strings.HasPrefix(k1.Fingerprint, "SHA256:") || k1.PrivateKeyRef != "[sealed]" {
		t.Fatalf("unexpected generated key: %+v", k1)
	}

	k2, err := a.GenerateCredentialKey(KeyGenerateRequest{
		Name:    "ops-ecdsa",
		KeyType: "ecdsa-256",
	})
	if err != nil {
		t.Fatalf("GenerateCredentialKey ecdsa: %v", err)
	}
	if !strings.HasPrefix(k2.PublicKey, "ecdsa-sha2-nistp256 ") {
		t.Fatalf("unexpected ecdsa pubkey: %q", k2.PublicKey)
	}

	// 2. Tunnel rule CRUD validation
	savedRule, err := a.SaveTunnelRule(model.TunnelRule{
		Name:       "redis-fwd",
		HostID:     "h1",
		Type:       "local",
		LocalHost:  "127.0.0.1",
		LocalPort:  16379,
		RemoteHost: "127.0.0.1",
		RemotePort: 6379,
		Enabled:    true,
	})
	if err != nil || savedRule.ID == "" {
		t.Fatalf("SaveTunnelRule: err=%v rule=%+v", err, savedRule)
	}
	rules, err := a.ListTunnelRules()
	if err != nil || len(rules) != 1 {
		t.Fatalf("ListTunnelRules: err=%v len=%d", err, len(rules))
	}

	// 3. Local encrypted backup + mobile QR payload
	_, err = a.SaveSyncConfig(model.SyncConfig{
		Provider: "webdav",
		Endpoint: "https://dav.example.com",
		Username: "alice",
		TokenRef: "dav-secret",
	}, "")
	if err != nil {
		t.Fatalf("SaveSyncConfig: %v", err)
	}
	qr, err := a.ExportSyncMobileQRPayload("2468")
	if err != nil || strings.Contains(qr, "dav-secret") {
		t.Fatalf("ExportSyncMobileQRPayload: err=%v qr=%q", err, qr)
	}
	bak, err := a.CreateLocalBackup("unit-test")
	if err != nil || bak.ID == "" {
		t.Fatalf("CreateLocalBackup: err=%v bak=%+v", err, bak)
	}

	// 4. AppLock blocks sensitive endpoints when locked and restores access on unlock
	if _, err := a.SetupAppLock("", "master-999", 10); err != nil {
		t.Fatalf("SetupAppLock: %v", err)
	}
	if _, err := a.LockApp(); err != nil {
		t.Fatalf("LockApp: %v", err)
	}
	if _, err := a.ListCredentialKeys(); err == nil {
		t.Fatalf("expected ListCredentialKeys blocked while locked")
	}
	if _, err := a.ListTunnelRules(); err == nil {
		t.Fatalf("expected ListTunnelRules blocked while locked")
	}
	if _, err := a.GetSyncConfig(); err == nil {
		t.Fatalf("expected GetSyncConfig blocked while locked")
	}
	if _, err := a.UnlockApp("master-999"); err != nil {
		t.Fatalf("UnlockApp: %v", err)
	}
	if keys, err := a.ListCredentialKeys(); err != nil || len(keys) != 2 {
		t.Fatalf("expected 2 keys after unlock: err=%v len=%d", err, len(keys))
	}
}

func TestAppLockBlocksAllSensitiveEndpointsAndRestoresOnUnlock(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	defer crypto.SetDataDir("")

	a, err := New(dir, EmitterFunc(func(string, any) {}), Dialogs{})
	if err != nil {
		t.Fatalf("New app: %v", err)
	}
	defer func() {
		_ = Shutdown(context.Background(), a)
	}()

	// Seed a host with a password so ExportHostsJSON(true) would expose secrets if unguarded.
	_, err = a.SaveHost(model.HostConfig{
		Name: "prod-vault-test",
		Host: "10.0.0.88",
		Port: 22,
		Auth: model.AuthConfig{
			Method:   "password",
			Username: "ops",
			Password: "super-secret-password",
		},
	})
	if err != nil {
		t.Fatalf("SaveHost: %v", err)
	}

	if _, err := a.SetupAppLock("", "vault-lock-pass", 15); err != nil {
		t.Fatalf("SetupAppLock: %v", err)
	}
	if _, err := a.LockApp(); err != nil {
		t.Fatalf("LockApp: %v", err)
	}

	if hosts, available := DesktopTrayHosts(a); available || len(hosts) != 0 {
		t.Fatal("locked tray must not show hosts")
	}
	assertLocked := func(name string, gotErr error) {
		t.Helper()
		if !errors.Is(gotErr, lock.ErrLocked) {
			t.Fatalf("%s while locked: want lock.ErrLocked, got %v", name, gotErr)
		}
	}

	// Config / secrets export & third-party imports
	if raw, err := a.ExportHostsJSON(true); err == nil || strings.Contains(raw, "super-secret-password") {
		t.Fatalf("ExportHostsJSON(true) must be blocked while locked: err=%v len=%d", err, len(raw))
	} else {
		assertLocked("ExportHostsJSON(true)", err)
	}
	_, err = a.ImportHostsJSON("[]")
	assertLocked("ImportHostsJSON", err)
	_, err = a.ImportOpenSSHConfigs([]model.SshConfigCandidate{{Alias: "a", Host: "10.0.0.1"}}, "")
	assertLocked("ImportOpenSSHConfigs", err)
	_, err = a.PreviewThirdPartyImport("csv", "name,host\na,10.0.0.1\n", "a.csv")
	assertLocked("PreviewThirdPartyImport", err)
	_, err = a.ImportThirdPartyHosts("csv", "name,host\na,10.0.0.1\n", "a.csv", "")
	assertLocked("ImportThirdPartyHosts", err)

	// Local terminal & session logs
	_, err = a.OpenLocalTerminal("", "", 80, 24)
	assertLocked("OpenLocalTerminal", err)
	_, err = a.ListSessionLogs("", 20)
	assertLocked("ListSessionLogs", err)
	_, err = a.ReadSessionLog("nonexistent", 0, 1024, 0)
	assertLocked("ReadSessionLog", err)
	_, err = a.SearchSessionLogs("root", "", 10)
	assertLocked("SearchSessionLogs", err)
	assertLocked("DeleteSessionLog", a.DeleteSessionLog("nonexistent"))
	_, err = a.ClearSessionLogs("")
	assertLocked("ClearSessionLogs", err)
	assertLocked("OpenSessionLogsDir", a.OpenSessionLogsDir())

	// SFTP / SSH Bridge / external open
	assertLocked("withSession", a.withSession("missing", nil))
	assertLocked("withFiles", a.withFiles("missing", nil))
	_, err = a.SftpOpenInLocalIDE("missing", "/tmp", "vscode", true)
	assertLocked("SftpOpenInLocalIDE", err)
	_, err = a.SftpHandleOsc7337("missing", "open;vscode;/tmp")
	assertLocked("SftpHandleOsc7337", err)
	_, err = a.SftpOpenExternal("missing", "/tmp/a.txt", "")
	assertLocked("SftpOpenExternal", err)

	// AI / Pi / ACP
	_, err = a.SavePiConfig(model.PiConfigSaveRequest{Model: "default"})
	assertLocked("SavePiConfig", err)
	_, err = a.StartPiRun(model.PiRunRequest{Prompt: "whoami"})
	assertLocked("StartPiRun", err)
	_, err = a.SaveAgentDriver(model.AgentDriverConfig{ID: "x", Name: "x", Protocol: "acp-stdio", Command: "echo"})
	assertLocked("SaveAgentDriver", err)
	_, err = a.DeleteAgentDriver("x")
	assertLocked("DeleteAgentDriver", err)
	_, err = a.GetAiSessionMessages("missing")
	assertLocked("GetAiSessionMessages", err)

	// Unlock restores full access
	if _, err := a.UnlockApp("vault-lock-pass"); err != nil {
		t.Fatalf("UnlockApp: %v", err)
	}
	if hosts, available := DesktopTrayHosts(a); !available || len(hosts) != 1 || hosts[0].Name != "prod-vault-test" {
		t.Fatal("unlocked tray must restore saved hosts")
	}
	exported, err := a.ExportHostsJSON(true)
	if err != nil || !strings.Contains(exported, "super-secret-password") {
		t.Fatalf("ExportHostsJSON(true) after unlock failed: err=%v", err)
	}
	if _, err := a.ListSessionLogs("", 20); err != nil {
		t.Fatalf("ListSessionLogs after unlock failed: %v", err)
	}
	if _, err := a.SavePiConfig(model.PiConfigSaveRequest{Model: "default", ThinkingLevel: "medium"}); err != nil {
		t.Fatalf("SavePiConfig after unlock failed: %v", err)
	}
	if sess, err := a.OpenLocalTerminal("", "", 80, 24); err != nil {
		t.Fatalf("OpenLocalTerminal after unlock failed: %v", err)
	} else {
		_ = a.CloseLocalTerminal(sess.SessionID)
	}
}
