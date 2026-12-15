package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"arcssh/internal/updatesign"
)

func TestGenerateKeyPairAndRefuseOverwrite(t *testing.T) {
	dir := t.TempDir()
	privPath := filepath.Join(dir, "release.key")
	pubPath := filepath.Join(dir, "release.pub")

	var stdout, stderr bytes.Buffer
	if err := run([]string{"generate", "-out", privPath, "-pub-out", pubPath}, &stdout, &stderr); err != nil {
		t.Fatalf("generate failed: %v", err)
	}
	privRaw, err := os.ReadFile(privPath)
	if err != nil {
		t.Fatal(err)
	}
	pubRaw, err := os.ReadFile(pubPath)
	if err != nil {
		t.Fatal(err)
	}
	priv, err := parsePrivateKeyText(string(privRaw))
	if err != nil {
		t.Fatalf("parsePrivateKeyText failed: %v", err)
	}
	pub, err := parsePublicKeyText(string(pubRaw))
	if err != nil {
		t.Fatalf("parsePublicKeyText failed: %v", err)
	}
	if !pub.Equal(priv.Public()) {
		t.Fatal("generated public key does not match private key")
	}
	if stdout.String() != string(pubRaw) {
		t.Fatalf("stdout pub mismatch: %q vs %q", stdout.String(), string(pubRaw))
	}

	// Refuses to overwrite existing key file.
	if err := run([]string{"generate", "-out", privPath}, &stdout, &stderr); err == nil {
		t.Fatal("expected generate to refuse overwriting existing private key")
	}
}

func TestKeyFormatVariantsAndRejection(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	// Private key variants: formatted, raw hex (64B), raw hex seed (32B), raw base64.
	for name, raw := range map[string]string{
		"formatted":  formatPrivateKey(priv, pub),
		"hex-full":   hex.EncodeToString(priv),
		"hex-seed":   hex.EncodeToString(priv.Seed()),
		"b64-full":   base64.StdEncoding.EncodeToString(priv),
		"b64-seed":   base64.StdEncoding.EncodeToString(priv.Seed()),
		"prefix-hex": privKeyPrefix + hex.EncodeToString(priv),
	} {
		parsed, err := parsePrivateKeyText(raw)
		if err != nil {
			t.Fatalf("%s parsePrivateKeyText failed: %v", name, err)
		}
		if !parsed.Equal(priv) {
			t.Fatalf("%s parsed private key mismatch", name)
		}
	}

	// Public key variants: formatted, raw 64-char hex (same as internal/updatesign.releasePublicKeyHex), base64.
	for name, raw := range map[string]string{
		"formatted": formatPublicKey(pub),
		"hex":       hex.EncodeToString(pub),
		"base64":    base64.StdEncoding.EncodeToString(pub),
	} {
		parsed, err := parsePublicKeyText(raw)
		if err != nil {
			t.Fatalf("%s parsePublicKeyText failed: %v", name, err)
		}
		if !parsed.Equal(pub) {
			t.Fatalf("%s parsed public key mismatch", name)
		}
	}

	for _, bad := range []string{"", "# only comments\n", "not-a-key", "deadbeef"} {
		if _, err := parsePrivateKeyText(bad); err == nil {
			t.Fatalf("accepted invalid private key %q", bad)
		}
		if _, err := parsePublicKeyText(bad); err == nil {
			t.Fatalf("accepted invalid public key %q", bad)
		}
	}
}

func TestSignVerifyInteroperabilityWithInternalUpdatesign(t *testing.T) {
	dir := t.TempDir()
	privPath := filepath.Join(dir, "release.key")
	pubPath := filepath.Join(dir, "release.pub")
	var out, errBuf bytes.Buffer
	if err := run([]string{"generate", "-out", privPath, "-pub-out", pubPath}, &out, &errBuf); err != nil {
		t.Fatal(err)
	}
	pubBytes, err := os.ReadFile(pubPath)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := parsePublicKeyText(string(pubBytes))
	if err != nil {
		t.Fatal(err)
	}

	pkgDir := filepath.Join(dir, "assets")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{
		"ArcSSH-0.12.0-windows-amd64.zip":     []byte("win-zip-bytes"),
		"ArcSSH-0.12.0-macos-universal.zip":   []byte("mac-zip-bytes"),
		"ArcSSH-0.12.0-linux-amd64.AppImage":  []byte("linux-appimage-bytes"),
		"ArcSSH-0.12.0-android-universal.apk": []byte("android-apk-bytes"),
		"SHA256SUMS.txt":                      []byte("0000  ArcSSH-0.12.0-windows-amd64.zip\n"),
		"latest.json":                         []byte(`{"version":"0.12.0"}`),
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(pkgDir, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// 1. tools/updatesign sign (with -include-manifests) -> SIGNATURES
	out.Reset()
	if err := run([]string{"sign", "-key", privPath, "-version", "v0.12.0", "-dir", pkgDir, "-include-manifests"}, &out, &errBuf); err != nil {
		t.Fatalf("sign failed: %v", err)
	}

	// 2. Verify with tools/updatesign verify using public key file and raw hex string.
	for _, pubArg := range []string{pubPath, hex.EncodeToString(pub)} {
		out.Reset()
		if err := run([]string{"verify", "-version", "0.12.0", "-dir", pkgDir, "-pubkey", pubArg}, &out, &errBuf); err != nil {
			t.Fatalf("verify (%s) failed: %v", pubArg, err)
		}
		if !strings.Contains(out.String(), "verified 6 files") {
			t.Fatalf("unexpected verify output: %s", out.String())
		}
	}

	// 3. Parse SIGNATURES produced by tools/updatesign and verify directly via internal/updatesign.
	sigsRaw, err := os.ReadFile(filepath.Join(pkgDir, "SIGNATURES"))
	if err != nil {
		t.Fatal(err)
	}
	sigs := make(map[string]string)
	for _, line := range strings.Split(strings.TrimSpace(string(sigsRaw)), "\n") {
		name, sig, ok := strings.Cut(line, "\t")
		if !ok {
			t.Fatalf("invalid SIGNATURES line: %q", line)
		}
		sigs[name] = sig
		if err := updatesign.VerifyMetadata(pub, "0.12.0", name, sig); err != nil {
			t.Fatalf("internal/updatesign.VerifyMetadata(%s) failed: %v", name, err)
		}
		if err := updatesign.VerifyFile(pub, filepath.Join(pkgDir, name), "0.12.0", name, sig); err != nil {
			t.Fatalf("internal/updatesign.VerifyFile(%s) failed: %v", name, err)
		}
	}
	if len(sigs) != len(files) {
		t.Fatalf("signed %d files, want %d", len(sigs), len(files))
	}

	// Anti-downgrade & anti-swap checks via internal/updatesign on CLI-generated envelope.
	winName := "ArcSSH-0.12.0-windows-amd64.zip"
	winSig := sigs[winName]
	if err := updatesign.VerifyWithKey(pub, bytes.NewReader(files[winName]), "0.13.0", winName, winSig); !errors.Is(err, updatesign.ErrVersionMismatch) {
		t.Fatalf("downgrade check got %v, want ErrVersionMismatch", err)
	}
	if err := updatesign.VerifyWithKey(pub, bytes.NewReader(files[winName]), "0.12.0", "ArcSSH-0.12.0-windows-arm64.zip", winSig); !errors.Is(err, updatesign.ErrFileMismatch) {
		t.Fatalf("swap check got %v, want ErrFileMismatch", err)
	}

	// 4. Reverse interoperability: sign directly with internal/updatesign.Sign and verify via tools/updatesign.
	privRaw, _ := os.ReadFile(privPath)
	priv, _ := parsePrivateKeyText(string(privRaw))
	directSig, err := updatesign.Sign(priv, bytes.NewReader(files[winName]), "0.12.0", winName, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	revSigsPath := filepath.Join(dir, "REV_SIGNATURES")
	if err := os.WriteFile(revSigsPath, []byte(winName+"\t"+directSig+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := run([]string{"verify", "-version", "0.12.0", "-dir", pkgDir, "-signatures", revSigsPath, "-pubkey", pubPath}, &out, &errBuf); err != nil {
		t.Fatalf("reverse verify failed: %v", err)
	}

	// 5. Tampered payload must be rejected by verify.
	if err := os.WriteFile(filepath.Join(pkgDir, winName), []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"verify", "-version", "0.12.0", "-dir", pkgDir, "-pubkey", pubPath}, &out, &errBuf); !errors.Is(err, updatesign.ErrDigestMismatch) {
		t.Fatalf("expected ErrDigestMismatch for tampered file, got %v", err)
	}
}

func TestSignSingleFile(t *testing.T) {
	dir := t.TempDir()
	privPath := filepath.Join(dir, "k.key")
	pubPath := filepath.Join(dir, "k.pub")
	var out, errBuf bytes.Buffer
	if err := run([]string{"generate", "-out", privPath, "-pub-out", pubPath}, &out, &errBuf); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "SHA256SUMS.txt")
	payload := []byte("abc  ArcSSH-0.12.0-windows-amd64.zip\n")
	if err := os.WriteFile(target, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := run([]string{"sign", "-key", privPath, "-version", "0.12.0", "-file", target}, &out, &errBuf); err != nil {
		t.Fatal(err)
	}
	pubRaw, _ := os.ReadFile(pubPath)
	pub, _ := parsePublicKeyText(string(pubRaw))
	if err := updatesign.VerifyWithKey(pub, bytes.NewReader(payload), "0.12.0", "SHA256SUMS.txt", strings.TrimSpace(out.String())); err != nil {
		t.Fatalf("single-file signature rejected by internal/updatesign: %v", err)
	}
}
