package backup

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"arcssh/internal/paths"
	"arcssh/internal/store"
	syncpkg "arcssh/internal/sync"
)

func setupPortableStoreForBackupTest(t *testing.T, dir string) *store.Store {
	t.Helper()
	t.Setenv("ARCSSH_KEYSTORE", "file")
	crypto.SetDataDir(dir)
	crypto.SetDataDirMode(paths.ModePortable)
	t.Cleanup(func() {
		crypto.SetDataDir("")
		crypto.SetDataDirMode("")
	})
	s, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open(%s): %v", dir, err)
	}
	return s
}

func TestSealInspectOpenAndTamperRejection(t *testing.T) {
	restoreKDF := UseCheapKDFForTests()
	defer restoreKDF()

	doc := Document{
		Device: "dev-box",
		Writer: "arcssh-test",
		Groups: []model.Group{{ID: "g1", Name: "Prod", SortOrder: 1}},
		Hosts: []model.HostConfig{{
			ID:      "h1",
			GroupID: "g1",
			Name:    "edge-1",
			Host:    "10.1.1.10",
			Port:    22,
			Auth: model.AuthConfig{
				Method:   "password",
				Username: "ops",
				Password: "host-pass-123",
			},
			TOTPSecret: "JBSWY3DPEHPK3PXP",
			AutoFillRules: []model.AutoFillRule{{
				ID:        "af1",
				Name:      "sudo",
				Pattern:   `\[sudo\]`,
				SecretRef: "sudo-secret-val",
			}},
		}},
		Keys:          []model.CredentialKey{{ID: "k1", Name: "deploy", KeyType: "ed25519", PrivateKeyRef: "PEM-DATA", PassphraseRef: "KEY-PASS"}},
		Identities:    []model.Identity{{ID: "id1", Name: "root", Username: "root", AuthType: "password", PasswordRef: "ID-PASS"}},
		ProxyProfiles: []model.ProxyProfile{{ID: "px1", Name: "socks", Type: "socks5", Host: "127.0.0.1", Port: 1080, PasswordRef: "PX-PASS"}},
		Snippets:      []model.Snippet{{ID: "sn1", Name: "uptime", Shell: "linux", Body: "uptime"}},
		Services:      []model.MountedService{{ID: "sv1", Name: "systemd", HostID: "h1", AppType: "systemd"}},
		Tunnels:       []model.TunnelRule{{ID: "tn1", Name: "db", HostID: "h1", Type: "local", LocalHost: "127.0.0.1", LocalPort: 15432, RemoteHost: "127.0.0.1", RemotePort: 5432}},
		Deleted:       map[string]int64{"host:old": time.Now().UnixMilli()},
		KnownHosts:    "10.1.1.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyLine\n",
	}

	if _, err := SealDocument(doc, "short"); !errors.Is(err, ErrWeakPassword) {
		t.Fatalf("expected ErrWeakPassword, got %v", err)
	}

	sealed, err := SealDocument(doc, "strong-passphrase-123")
	if err != nil {
		t.Fatalf("SealDocument: %v", err)
	}

	meta, err := InspectHeader(sealed)
	if err != nil {
		t.Fatalf("InspectHeader: %v", err)
	}
	if meta.Format != Format || meta.Version != EnvelopeVersion {
		t.Fatalf("unexpected header meta: %+v", meta)
	}

	if _, err := OpenDocument(sealed, "wrong-passphrase-999"); !errors.Is(err, ErrWrongPassword) {
		t.Fatalf("expected ErrWrongPassword, got %v", err)
	}

	opened, err := OpenDocument(sealed, "strong-passphrase-123")
	if err != nil {
		t.Fatalf("OpenDocument: %v", err)
	}
	if len(opened.Hosts) != 1 || opened.Hosts[0].Auth.Password != "host-pass-123" ||
		opened.Hosts[0].TOTPSecret != "JBSWY3DPEHPK3PXP" ||
		opened.Hosts[0].AutoFillRules[0].SecretRef != "sudo-secret-val" ||
		opened.KnownHosts != doc.KnownHosts {
		t.Fatalf("round-trip document mismatch: %+v", opened)
	}

	// Tampering with AAD-bound header fields within valid bounds must fail GCM auth.
	var env envelope
	if err := json.Unmarshal(sealed, &env); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	tamperTime := env
	tamperTime.KDF.Time++
	rawTampered, _ := json.Marshal(tamperTime)
	if _, err := OpenDocument(rawTampered, "strong-passphrase-123"); !errors.Is(err, ErrWrongPassword) {
		t.Fatalf("expected ErrWrongPassword when KDF.Time tampered, got %v", err)
	}

	tamperComp := env
	tamperComp.Compressed = !tamperComp.Compressed
	rawTamperedComp, _ := json.Marshal(tamperComp)
	if _, err := OpenDocument(rawTamperedComp, "strong-passphrase-123"); !errors.Is(err, ErrWrongPassword) {
		t.Fatalf("expected ErrWrongPassword when Compressed flag tampered, got %v", err)
	}

	// Crafted KDF DoS bounds and future version rejection.
	dosKDF := env
	dosKDF.KDF.MemoryKiB = maxArgonMemory + 1
	rawDos, _ := json.Marshal(dosKDF)
	if _, err := OpenDocument(rawDos, "strong-passphrase-123"); !errors.Is(err, ErrNotBackup) {
		t.Fatalf("expected ErrNotBackup for excessive MemoryKiB, got %v", err)
	}

	tooNew := env
	tooNew.Version = EnvelopeVersion + 1
	rawTooNew, _ := json.Marshal(tooNew)
	if _, err := OpenDocument(rawTooNew, "strong-passphrase-123"); !errors.Is(err, ErrTooNew) {
		t.Fatalf("expected ErrTooNew for future envelope version, got %v", err)
	}

	if _, err := OpenDocument([]byte("not json"), "strong-passphrase-123"); !errors.Is(err, ErrNotBackup) {
		t.Fatalf("expected ErrNotBackup for non-JSON data, got %v", err)
	}
}

func TestDecompressionSizeLimitEnforcement(t *testing.T) {
	restoreKDF := UseCheapKDFForTests()
	defer restoreKDF()

	// Compress (MaxSize + 1 MiB) zeros with gzip -> tiny compressed bytes, exceeds MaxSize on decompress.
	var gzBuf bytes.Buffer
	zw := gzip.NewWriter(&gzBuf)
	chunk := make([]byte, 1<<20)
	for range 65 {
		if _, err := zw.Write(chunk); err != nil {
			t.Fatalf("gzip write: %v", err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}

	if _, err := decompressPayload(gzBuf.Bytes()); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge for zip bomb payload, got %v", err)
	}

	oversized := make([]byte, MaxSize+1)
	if _, err := OpenDocument(oversized, "strong-passphrase-123"); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge for >MaxSize envelope, got %v", err)
	}
}

func TestCrossMachineExportVerifyRestoreAndExcludesSyncSecrets(t *testing.T) {
	restoreKDF := UseCheapKDFForTests()
	defer restoreKDF()

	dirA := t.TempDir()
	storeA := setupPortableStoreForBackupTest(t, dirA)
	storeAClosed := false
	defer func() {
		if !storeAClosed {
			_ = storeA.Close()
		}
	}()

	grpA, err := storeA.SaveGroup(model.Group{Name: "Core", SortOrder: 1})
	if err != nil {
		t.Fatalf("SaveGroup: %v", err)
	}
	hostSumA, err := storeA.SaveHost(model.HostConfig{
		GroupID: grpA.ID,
		Name:    "gateway",
		Host:    "192.168.10.20",
		Port:    22,
		Auth: model.AuthConfig{
			Method:   "password",
			Username: "admin",
			Password: "machine-a-host-secret",
		},
		TOTPSecret: "TOTP-SECRET-ABCD",
		AutoFillRules: []model.AutoFillRule{{
			ID:        "af-a",
			Name:      "enable",
			Pattern:   "Password:",
			SecretRef: "autofill-secret-xyz",
		}},
	})
	if err != nil {
		t.Fatalf("SaveHost: %v", err)
	}
	keyA, err := storeA.SaveCredentialKey(model.CredentialKey{
		Name:          "prod-ed25519",
		KeyType:       "ed25519",
		PublicKey:     "ssh-ed25519 AAAA",
		PrivateKeyRef: "PRIVATE-PEM-CONTENT",
		PassphraseRef: "KEY-PASSPHRASE-999",
	})
	if err != nil {
		t.Fatalf("SaveCredentialKey: %v", err)
	}
	idA, err := storeA.SaveIdentity(model.Identity{
		Name:        "ops-id",
		Username:    "ops",
		AuthType:    "password",
		PasswordRef: "IDENTITY-SECRET-888",
	})
	if err != nil {
		t.Fatalf("SaveIdentity: %v", err)
	}
	pxA, err := storeA.SaveProxyProfile(model.ProxyProfile{
		Name:        "corp-proxy",
		Type:        "socks5",
		Host:        "127.0.0.1",
		Port:        1088,
		PasswordRef: "PROXY-SECRET-777",
	})
	if err != nil {
		t.Fatalf("SaveProxyProfile: %v", err)
	}
	snipA, err := storeA.SaveSnippet(model.Snippet{Name: "df", Shell: "linux", Body: "df -h"})
	if err != nil {
		t.Fatalf("SaveSnippet: %v", err)
	}
	svcA, err := storeA.SaveMountedService(model.MountedService{Name: "nginx", HostID: hostSumA.ID, AppType: "systemd"})
	if err != nil {
		t.Fatalf("SaveMountedService: %v", err)
	}
	tunA, err := storeA.SaveTunnelRule(model.TunnelRule{Name: "redis", HostID: hostSumA.ID, Type: "local", LocalHost: "127.0.0.1", LocalPort: 6379, RemoteHost: "127.0.0.1", RemotePort: 6379})
	if err != nil {
		t.Fatalf("SaveTunnelRule: %v", err)
	}

	// Configure cloud sync secret token on machine A; it MUST NEVER leak into .arcsshbak.
	syncSecret := "ghp_SUPER_SECRET_CLOUD_SYNC_TOKEN_DO_NOT_EXPORT"
	syncEndpoint := "https://sync-secret-endpoint.example.invalid/dav"
	if _, err := storeA.SaveSyncConfig(model.SyncConfig{
		Provider: "webdav",
		Endpoint: syncEndpoint,
		Username: "sync-user",
		TokenRef: syncSecret,
	}); err != nil {
		t.Fatalf("SaveSyncConfig: %v", err)
	}

	khContent := "192.168.10.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMachineAKey\n"
	if err := os.WriteFile(filepath.Join(dirA, "known_hosts"), []byte(khContent), 0600); err != nil {
		t.Fatalf("write known_hosts: %v", err)
	}

	outFile := filepath.Join(t.TempDir(), "portable-migration"+FileExtension)
	res, err := ExportToFile(storeA, dirA, outFile, "CrossMachine#2026", ExportOptions{Device: "machine-a", Writer: "test"})
	if err != nil {
		t.Fatalf("ExportToFile: %v", err)
	}
	if !res.Success || !res.Encrypted || res.HostCount != 1 || res.GroupCount != 1 || res.KeyCount != 1 || res.Checksum == "" {
		t.Fatalf("unexpected export result: %+v", res)
	}

	if err := storeA.Close(); err != nil {
		t.Fatalf("close storeA: %v", err)
	}
	storeAClosed = true
	masterKeyA, err := os.ReadFile(filepath.Join(dirA, ".master.key"))
	if err != nil {
		t.Fatalf("read machine A master key: %v", err)
	}

	verifiedDoc, err := VerifyFile(outFile, "CrossMachine#2026")
	if err != nil {
		t.Fatalf("VerifyFile: %v", err)
	}
	plainJSON, err := json.Marshal(verifiedDoc)
	if err != nil {
		t.Fatalf("marshal verifiedDoc: %v", err)
	}
	if strings.Contains(string(plainJSON), syncSecret) || strings.Contains(string(plainJSON), syncEndpoint) {
		t.Fatalf("offline backup leaked cloud sync config/token: %s", string(plainJSON))
	}

	// Machine B uses a completely different DataDir and master key.
	dirB := t.TempDir()
	storeB := setupPortableStoreForBackupTest(t, dirB)
	defer func() { _ = storeB.Close() }()

	if _, err := storeB.SaveHost(model.HostConfig{
		Name: "old-machine-b-host",
		Host: "10.9.9.9",
		Port: 22,
		Auth: model.AuthConfig{Method: "password", Username: "bob", Password: "existing-b-pass"},
	}); err != nil {
		t.Fatalf("save pre-restore host on B: %v", err)
	}
	if _, err := storeB.SaveSyncConfig(model.SyncConfig{
		Provider: "github-gist",
		GistID:   "local-b-gist",
		TokenRef: "local-b-gist-token",
	}); err != nil {
		t.Fatalf("save sync config on B: %v", err)
	}
	masterKeyB, err := os.ReadFile(filepath.Join(dirB, ".master.key"))
	if err != nil {
		t.Fatalf("read machine B master key: %v", err)
	}
	if bytes.Equal(masterKeyA, masterKeyB) {
		t.Fatal("expected distinct master keys between machine A and machine B")
	}

	// Wrong password must fail before creating any destructive changes or safety backups.
	if _, err := RestoreFromFile(storeB, dirB, outFile, "wrong-password-123"); !errors.Is(err, ErrWrongPassword) {
		t.Fatalf("expected ErrWrongPassword on wrong restore password, got %v", err)
	}

	summary, err := RestoreFromFile(storeB, dirB, outFile, "CrossMachine#2026")
	if err != nil {
		t.Fatalf("RestoreFromFile: %v", err)
	}
	if summary.HostCount != 1 || !summary.KnownHostsRestored || summary.SafetySnapshot.Path == "" {
		t.Fatalf("unexpected restore summary: %+v", summary)
	}
	if summary.SafetySnapshot.Reason != "before-restore" {
		t.Fatalf("expected before-restore safety snapshot reason, got %q", summary.SafetySnapshot.Reason)
	}

	// Verify machine B's BackupStore recorded the pre-restore snapshot containing existing-b.
	bsB, err := syncpkg.NewBackupStore(dirB)
	if err != nil {
		t.Fatalf("NewBackupStore: %v", err)
	}
	snapB, err := bsB.Load(summary.SafetySnapshot.Path)
	if err != nil {
		t.Fatalf("load before-restore snapshot: %v", err)
	}
	if len(snapB.Hosts) != 1 || snapB.Hosts[0].Name != "old-machine-b-host" {
		t.Fatalf("pre-restore snapshot did not capture existing host on machine B: %+v", snapB.Hosts)
	}

	// Verify restored secrets are readable under machine B's own master key.
	restoredHost, err := storeB.GetHostForEdit(hostSumA.ID)
	if err != nil {
		t.Fatalf("GetHostForEdit(%s) on B: %v", hostSumA.ID, err)
	}
	if restoredHost.Auth.Password != "machine-a-host-secret" ||
		restoredHost.TOTPSecret != "TOTP-SECRET-ABCD" ||
		len(restoredHost.AutoFillRules) != 1 ||
		restoredHost.AutoFillRules[0].SecretRef != "autofill-secret-xyz" {
		t.Fatalf("restored host secrets mismatch on B: %+v", restoredHost)
	}
	gotKey, err := storeB.GetCredentialKeyDecrypted(keyA.ID)
	if err != nil || gotKey.PrivateKeyRef != "PRIVATE-PEM-CONTENT" || gotKey.PassphraseRef != "KEY-PASSPHRASE-999" {
		t.Fatalf("restored key mismatch: err=%v key=%+v", err, gotKey)
	}
	if gotIDs := storeB.ListIdentities(); len(gotIDs) != 1 || gotIDs[0].ID != idA.ID {
		t.Fatalf("restored identities mismatch: %+v", gotIDs)
	}
	if gotProxies := storeB.ListProxyProfiles(); len(gotProxies) != 1 || gotProxies[0].ID != pxA.ID {
		t.Fatalf("restored proxy profiles mismatch: %+v", gotProxies)
	}
	gotSnips, err := storeB.ListSnippets()
	if err != nil {
		t.Fatalf("ListSnippets: %v", err)
	}
	foundSnip := false
	for _, s := range gotSnips {
		if s.ID == snipA.ID && s.Body == "df -h" {
			foundSnip = true
			break
		}
	}
	if !foundSnip {
		t.Fatalf("restored snippets missing %s: %+v", snipA.ID, gotSnips)
	}
	if gotSvcs, err := storeB.ListMountedServices(""); err != nil || len(gotSvcs) != 1 || gotSvcs[0].ID != svcA.ID {
		t.Fatalf("restored services mismatch: err=%v svcs=%+v", err, gotSvcs)
	}
	if gotTuns := storeB.ListTunnelRules(); len(gotTuns) != 1 || gotTuns[0].ID != tunA.ID {
		t.Fatalf("restored tunnels mismatch: %+v", gotTuns)
	}

	gotKH, err := os.ReadFile(filepath.Join(dirB, "known_hosts"))
	if err != nil || string(gotKH) != khContent {
		t.Fatalf("restored known_hosts mismatch: err=%v got=%q", err, string(gotKH))
	}

	// Machine B's own sync token remains untouched and never overwritten by machine A's token.
	cfgB, tokB, err := storeB.SyncConfigDecrypted()
	if err != nil {
		t.Fatalf("SyncConfigDecrypted on B: %v", err)
	}
	if cfgB.GistID != "local-b-gist" || tokB != "local-b-gist-token" {
		t.Fatalf("machine B sync config was polluted/overwritten: cfg=%+v tok=%q", cfgB, tokB)
	}
}
