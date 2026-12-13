package crypto

import (
	"bytes"
	"encoding/hex"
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
