package updatesign

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"testing"
	"time"
)

func TestEd25519SignAndVerifyAntiDowngradeAndSwap(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pkg := []byte("arcssh-release-archive-payload-v0.13.0")
	sig, err := Sign(priv, bytes.NewReader(pkg), "0.13.0", "arcssh-windows-amd64.zip", time.Unix(1750000000, 0))
	if err != nil {
		t.Fatalf("Sign failed: %v", err)
	}

	// Valid signature passes metadata and full stream verification.
	if err := VerifyMetadata(pub, "0.13.0", "arcssh-windows-amd64.zip", sig); err != nil {
		t.Fatalf("VerifyMetadata failed: %v", err)
	}
	if err := VerifyWithKey(pub, bytes.NewReader(pkg), "0.13.0", "arcssh-windows-amd64.zip", sig); err != nil {
		t.Fatalf("VerifyWithKey failed: %v", err)
	}

	// Downgrade attempt: old signature replayed under newer version tag must fail.
	if err := VerifyWithKey(pub, bytes.NewReader(pkg), "0.14.0", "arcssh-windows-amd64.zip", sig); !errors.Is(err, ErrVersionMismatch) {
		t.Fatalf("downgrade/replay attack got %v, want ErrVersionMismatch", err)
	}

	// Asset swap attempt: valid signature replayed for another filename must fail.
	if err := VerifyWithKey(pub, bytes.NewReader(pkg), "0.13.0", "arcssh-portable.zip", sig); !errors.Is(err, ErrFileMismatch) {
		t.Fatalf("filename swap got %v, want ErrFileMismatch", err)
	}

	// Tampered archive bytes must fail digest verification even with valid envelope.
	tampered := append([]byte(nil), pkg...)
	tampered[0] ^= 0xff
	if err := VerifyWithKey(pub, bytes.NewReader(tampered), "0.13.0", "arcssh-windows-amd64.zip", sig); !errors.Is(err, ErrDigestMismatch) {
		t.Fatalf("tampered payload got %v, want ErrDigestMismatch", err)
	}

	// Wrong public key or missing signature rejected.
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	if err := VerifyWithKey(otherPub, bytes.NewReader(pkg), "0.13.0", "arcssh-windows-amd64.zip", sig); !errors.Is(err, ErrSignature) {
		t.Fatalf("wrong key got %v, want ErrSignature", err)
	}
	if err := VerifyWithKey(pub, bytes.NewReader(pkg), "0.13.0", "arcssh-windows-amd64.zip", ""); !errors.Is(err, ErrUnsigned) {
		t.Fatalf("empty signature got %v, want ErrUnsigned", err)
	}
	if len(ReleasePublicKey()) != ed25519.PublicKeySize {
		t.Fatal("invalid ReleasePublicKey length")
	}
}
