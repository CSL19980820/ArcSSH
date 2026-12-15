//go:build windows

package crypto

import (
	"arcssh/internal/paths"
	"strings"
	"testing"
)

func TestDPAPIRoundTrip(t *testing.T) {
	plain := "密钥\u0000字符\n密文"
	protected, err := ProtectString(plain)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(protected, "dpapi:v1:") || strings.Contains(protected, plain) {
		t.Fatal("invalid DPAPI envelope")
	}
	got, err := UnprotectString(protected)
	if err != nil || got != plain {
		t.Fatal("DPAPI round trip failed", err)
	}
	for _, fn := range []func(string) (string, error){ProtectString, UnprotectString} {
		if value, err := fn(""); err != nil || value != "" {
			t.Fatal("empty string was not preserved", err)
		}
	}
	for _, value := range []string{"raw", "dpapi:v2:YWJj", "dpapi:v1:", "dpapi:v1:YWJj", "dpapi:v1:***"} {
		if _, err := UnprotectString(value); err == nil {
			t.Fatal("invalid ciphertext accepted", value)
		}
	}
}

func TestWindowsPortableModeUsesGCMAndStillDecryptsLegacyDPAPI(t *testing.T) {
	// Seal a legacy dpapi:v1 secret in standard mode first.
	SetDataDirMode(paths.ModeStandard)
	legacyCipher, err := ProtectString("legacy-win-dpapi-secret")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(legacyCipher, prefixDPAPI) {
		t.Fatalf("expected dpapi:v1 prefix in standard Windows mode, got %q", legacyCipher)
	}

	// Switch to portable mode -> new encryptions use .master.key + gcm:v1,
	// while existing dpapi:v1 ciphertexts still decrypt seamlessly.
	dir := t.TempDir()
	SetDataDir(dir)
	SetDataDirMode(paths.ModePortable)
	t.Cleanup(func() {
		SetDataDir("")
		SetDataDirMode("")
	})

	portableCipher, err := ProtectString("portable-win-gcm-secret")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(portableCipher, prefixGCM) {
		t.Fatalf("expected gcm:v1 prefix in portable Windows mode, got %q", portableCipher)
	}
	if got, err := UnprotectString(portableCipher); err != nil || got != "portable-win-gcm-secret" {
		t.Fatalf("portable decrypt failed: %q %v", got, err)
	}
	if gotLegacy, err := UnprotectString(legacyCipher); err != nil || gotLegacy != "legacy-win-dpapi-secret" {
		t.Fatalf("portable mode failed to decrypt legacy dpapi:v1: %q %v", gotLegacy, err)
	}
}
