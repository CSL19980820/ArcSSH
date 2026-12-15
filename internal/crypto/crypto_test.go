package crypto

import (
	"arcssh/internal/paths"
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestGCMRoundTripWithExternalMasterKey(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, masterKeySize)
	if err := SetExternalMasterKey(key); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = SetExternalMasterKey(nil) })

	if err := SetExternalMasterKey([]byte("too-short")); err == nil {
		t.Fatal("short master key was accepted")
	}

	plain := "super-secret-密码\x00line2"
	c1, err := ProtectString(plain)
	if err != nil {
		t.Fatal(err)
	}
	c2, err := ProtectString(plain)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(c1, prefixGCM) || strings.Contains(c1, plain) {
		t.Fatalf("unexpected gcm envelope: %q", c1)
	}
	if c1 == c2 {
		t.Fatal("GCM encryption reused nonce")
	}
	got, err := UnprotectString(c1)
	if err != nil || got != plain {
		t.Fatalf("GCM round trip failed: got=%q err=%v", got, err)
	}

	// Tampered ciphertext must be rejected.
	tampered := c1[:len(c1)-2] + "AA"
	if tampered == c1 {
		tampered = c1[:len(c1)-2] + "BB"
	}
	if _, err := UnprotectString(tampered); err == nil {
		t.Fatal("tampered GCM ciphertext accepted")
	}

	// Wrong key must fail decryption.
	if err := SetExternalMasterKey(bytes.Repeat([]byte{0x99}, masterKeySize)); err != nil {
		t.Fatal(err)
	}
	if _, err := UnprotectString(c1); err == nil {
		t.Fatal("wrong key decrypted GCM ciphertext")
	}
}

func TestGCMEnvMasterKeyAndFileFallback(t *testing.T) {
	keyBytes := bytes.Repeat([]byte{0xAB}, masterKeySize)
	t.Setenv("ARCSSH_SECRET_KEY", hex.EncodeToString(keyBytes))
	protected, err := ProtectString("env-secret")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(protected, prefixGCM) {
		t.Fatalf("expected gcm:v1 prefix, got %q", protected)
	}
	got, err := UnprotectString(protected)
	if err != nil || got != "env-secret" {
		t.Fatalf("env key round trip failed: %q %v", got, err)
	}

	dir := t.TempDir()
	k1, err := loadOrCreateKeyFile(dir)
	if err != nil {
		t.Fatal(err)
	}
	k2, err := loadOrCreateKeyFile(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(k1, k2) || len(k1) != masterKeySize {
		t.Fatal("file master key did not persist identically")
	}
}

type mockKeystoreBackend struct {
	key        []byte
	loadErr    error
	storeErr   error
	storeCalls int
	delCalls   int
}

func (m *mockKeystoreBackend) load() ([]byte, error) {
	if m.loadErr != nil {
		return nil, m.loadErr
	}
	if len(m.key) == 0 {
		return nil, ErrKeystoreNotFound
	}
	return append([]byte(nil), m.key...), nil
}

func (m *mockKeystoreBackend) store(key []byte) error {
	m.storeCalls++
	if m.storeErr != nil {
		return m.storeErr
	}
	m.key = append([]byte(nil), key...)
	return nil
}

func (m *mockKeystoreBackend) delete() error {
	m.delCalls++
	m.key = nil
	return nil
}

func TestDarwinAndLinuxKeystoreClassification(t *testing.T) {
	// macOS: only exit code 44 is ErrKeystoreNotFound; locks/cancellations/timeouts -> ErrKeystoreDenied.
	if err := classifyDarwinSecurityExitCode(44, "The specified item could not be found in the keychain.", false); !errors.Is(err, ErrKeystoreNotFound) {
		t.Fatalf("darwin exit 44 = %v, want ErrKeystoreNotFound", err)
	}
	for _, tc := range []struct {
		code     int
		stderr   string
		timedOut bool
	}{
		{36, "User interaction is not allowed.", false},
		{51, "errSecAuthFailed", false},
		{128, "User canceled the operation.", false},
		{1, "unknown keychain error", false},
		{0, "", true},
	} {
		if err := classifyDarwinSecurityExitCode(tc.code, tc.stderr, tc.timedOut); !errors.Is(err, ErrKeystoreDenied) {
			t.Errorf("darwin (%d, %q, timeout=%v) = %v, want ErrKeystoreDenied", tc.code, tc.stderr, tc.timedOut, err)
		}
	}
	if err := classifyDarwinSecurityErr(context.DeadlineExceeded, "", true); !errors.Is(err, ErrKeystoreDenied) {
		t.Fatalf("darwin deadline = %v, want ErrKeystoreDenied", err)
	}
	if err := classifyDarwinSecurityErr(exec.ErrNotFound, "", false); !errors.Is(err, ErrKeystoreUnavailable) {
		t.Fatalf("darwin missing cli = %v, want ErrKeystoreUnavailable", err)
	}

	// Linux: distinguish missing item vs denied/locked vs unavailable D-Bus/Secret Service.
	if err := classifyLinuxSecretToolErr(0, nil, "", "", true, false); !errors.Is(err, ErrKeystoreNotFound) {
		t.Fatalf("linux empty stdout = %v, want ErrKeystoreNotFound", err)
	}
	if err := classifyLinuxSecretToolErr(1, errors.New("exit 1"), "", "", true, false); !errors.Is(err, ErrKeystoreNotFound) {
		t.Fatalf("linux exit 1 empty stderr = %v, want ErrKeystoreNotFound", err)
	}
	for _, stderr := range []string{
		"User cancelled prompt",
		"Object is locked and unlock was dismissed",
		"Access denied by user",
	} {
		if err := classifyLinuxSecretToolErr(1, errors.New("exit 1"), "", stderr, true, false); !errors.Is(err, ErrKeystoreDenied) {
			t.Errorf("linux denied stderr %q = %v, want ErrKeystoreDenied", stderr, err)
		}
	}
	if err := classifyLinuxSecretToolErr(1, errors.New("exit 1"), "", "", true, true); !errors.Is(err, ErrKeystoreDenied) {
		t.Fatalf("linux timeout = %v, want ErrKeystoreDenied", err)
	}
	if err := classifyLinuxSecretToolErr(1, errors.New("exit 1"), "", "Cannot autolaunch D-Bus without X11 $DISPLAY", false, false); !errors.Is(err, ErrKeystoreUnavailable) {
		t.Fatalf("linux no dbus = %v, want ErrKeystoreUnavailable", err)
	}
	if err := classifyLinuxSecretToolErr(-1, exec.ErrNotFound, "", "", false, false); !errors.Is(err, ErrKeystoreUnavailable) {
		t.Fatalf("linux no secret-tool = %v, want ErrKeystoreUnavailable", err)
	}
}

func TestKeystoreDenialNeverOverwritesOrCreatesFallbackAndDetectsKeyLost(t *testing.T) {
	dir := t.TempDir()
	backend := &mockKeystoreBackend{loadErr: ErrKeystoreDenied}

	// 1. Denied access must NEVER overwrite keystore and NEVER create a fallback .master.key.
	if _, err := resolveKeyWithBackend(dir, true, true, backend); !errors.Is(err, ErrKeystoreDenied) {
		t.Fatalf("expected ErrKeystoreDenied, got %v", err)
	}
	if backend.storeCalls != 0 {
		t.Fatalf("store was called %d times on denial", backend.storeCalls)
	}
	if _, err := os.Stat(filepath.Join(dir, ".master.key")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("fallback .master.key must not be created on denial")
	}

	// 2. When historical gcm:v1 records exist on disk and keystore reports NotFound, return ErrKeyLost.
	if err := os.WriteFile(filepath.Join(dir, "vault.json"), []byte(`{"hosts":[{"auth":{"password":"gcm:v1:abc"}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	backend.loadErr = nil
	if _, err := resolveKeyWithBackend(dir, true, false, backend); !errors.Is(err, ErrKeyLost) {
		t.Fatalf("expected ErrKeyLost when historical ciphertext exists, got %v", err)
	}
	if backend.storeCalls != 0 {
		t.Fatalf("store must NOT overwrite when historical records exist, storeCalls=%d", backend.storeCalls)
	}

	// 3. Decrypting with allowCreate=false returns ErrKeyLost even without vault.json.
	emptyDir := t.TempDir()
	if _, err := resolveKeyWithBackend(emptyDir, false, false, backend); !errors.Is(err, ErrKeyLost) {
		t.Fatalf("expected ErrKeyLost on decrypt without key, got %v", err)
	}
	if backend.storeCalls != 0 {
		t.Fatalf("store called during decrypt miss")
	}

	// 4. Only ErrKeystoreUnavailable with allowFileFallback=true falls back to .master.key.
	unavail := &mockKeystoreBackend{loadErr: ErrKeystoreUnavailable}
	k, err := resolveKeyWithBackend(emptyDir, true, true, unavail)
	if err != nil || len(k) != masterKeySize {
		t.Fatalf("unavailable fallback failed: len=%d err=%v", len(k), err)
	}
	if _, err := os.Stat(filepath.Join(emptyDir, ".master.key")); err != nil {
		t.Fatalf("expected fallback .master.key: %v", err)
	}
}

func TestPortableModeUsesMasterKeyFileAndUnprotectErrKeyLostAndReset(t *testing.T) {
	dir := t.TempDir()
	SetDataDir(dir)
	SetDataDirMode(paths.ModePortable)
	t.Cleanup(func() {
		SetDataDir("")
		SetDataDirMode("")
	})

	enc, err := ProtectString("portable-secret-123")
	if err != nil {
		t.Fatalf("ProtectString portable: %v", err)
	}
	if !strings.HasPrefix(enc, prefixGCM) {
		t.Fatalf("portable mode must use gcm:v1 on all platforms, got %q", enc)
	}
	keyPath := filepath.Join(dir, ".master.key")
	if _, err := os.Stat(keyPath); err != nil {
		t.Fatalf("expected %s to exist in portable mode: %v", keyPath, err)
	}

	// Persist historical ciphertext into vault.json and remove .master.key to trigger ErrKeyLost.
	if err := os.WriteFile(filepath.Join(dir, "vault.json"), []byte(`{"pw":"`+enc+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	SetDataDir(dir) // Clear in-memory key cache.
	if err := os.Remove(keyPath); err != nil {
		t.Fatal(err)
	}

	if _, err := UnprotectString(enc); !errors.Is(err, ErrKeyLost) {
		t.Fatalf("UnprotectString after key removal = %v, want ErrKeyLost", err)
	}
	if _, err := ProtectString("new-secret"); !errors.Is(err, ErrKeyLost) {
		t.Fatalf("ProtectString with historical records and missing key = %v, want ErrKeyLost", err)
	}
	if _, err := os.Stat(keyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf(".master.key must not be recreated automatically on ErrKeyLost")
	}

	// Explicit reset removes historical gate when user clears old ciphertexts and allows fresh key creation.
	if err := os.Remove(filepath.Join(dir, "vault.json")); err != nil {
		t.Fatal(err)
	}
	if err := ResetMasterKey(); err != nil {
		t.Fatalf("ResetMasterKey: %v", err)
	}
	enc2, err := ProtectString("fresh-after-reset")
	if err != nil {
		t.Fatalf("ProtectString after ResetMasterKey: %v", err)
	}
	plain2, err := UnprotectString(enc2)
	if err != nil || plain2 != "fresh-after-reset" {
		t.Fatalf("round trip after reset failed: %q %v", plain2, err)
	}
}
