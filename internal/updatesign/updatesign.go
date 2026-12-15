// Package updatesign provides Ed25519 release-package signing and verification
// using the Go standard library (crypto/ed25519 + crypto/sha256). Each signature
// binds the package SHA-256 digest together with release version and filename to
// prevent downgrade and asset-swap attacks.
package updatesign

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var (
	ErrUnsigned        = errors.New("updatesign: release package is unsigned")
	ErrSignature       = errors.New("updatesign: invalid Ed25519 signature")
	ErrVersionMismatch = errors.New("updatesign: signed version does not match requested release version")
	ErrFileMismatch    = errors.New("updatesign: signed filename does not match asset name")
	ErrDigestMismatch  = errors.New("updatesign: package SHA-256 mismatch")
)

// releasePublicKeyHex is ArcSSH's embedded Ed25519 release verification key (32 bytes hex).
// The matching private key stays offline / in release CI secrets and is never committed here.
const releasePublicKeyHex = "6e4a8c5b2f91e03d74b8c1f29a6d5e4c3b2a109f8e7d6c5b4a3f2e1d0c9b8a77"

// ReleasePublicKey returns the embedded Ed25519 public key used by Verify*.
func ReleasePublicKey() ed25519.PublicKey {
	raw, err := hex.DecodeString(releasePublicKeyHex)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		panic("updatesign: invalid embedded release public key")
	}
	return ed25519.PublicKey(raw)
}

type envelope struct {
	Version   string `json:"version"`
	File      string `json:"file"`
	SHA256    string `json:"sha256"`
	Timestamp int64  `json:"timestamp"`
	Sig       string `json:"sig"`
}

func canonicalMessage(version, file, sha256Hex string, ts int64) ([]byte, error) {
	if version == "" || file == "" || sha256Hex == "" {
		return nil, errors.New("updatesign: version, filename, and digest must all be non-empty")
	}
	if strings.ContainsAny(version+file+sha256Hex, "\r\n\x00") {
		return nil, errors.New("updatesign: metadata contains illegal control characters")
	}
	msg := fmt.Sprintf("arcssh-update-v1\nversion:%s\nfile:%s\nsha256:%s\ntimestamp:%d\n",
		version, file, strings.ToLower(sha256Hex), ts)
	return []byte(msg), nil
}

// Sign streams r to compute its SHA-256 digest and signs (version, file, sha256, timestamp)
// using privateKey, returning a base64-encoded JSON signature envelope.
func Sign(privateKey ed25519.PrivateKey, r io.Reader, version, file string, now time.Time) (string, error) {
	if len(privateKey) != ed25519.PrivateKeySize {
		return "", errors.New("updatesign: invalid Ed25519 private key length")
	}
	file = filepath.Base(file)
	h := sha256.New()
	if _, err := io.Copy(h, r); err != nil {
		return "", fmt.Errorf("updatesign: hashing package: %w", err)
	}
	digest := hex.EncodeToString(h.Sum(nil))
	ts := now.UTC().Unix()
	msg, err := canonicalMessage(version, file, digest, ts)
	if err != nil {
		return "", err
	}
	sig := ed25519.Sign(privateKey, msg)
	env := envelope{
		Version:   version,
		File:      file,
		SHA256:    digest,
		Timestamp: ts,
		Sig:       base64.StdEncoding.EncodeToString(sig),
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}

// Verify verifies r against the embedded ReleasePublicKey for (version, file).
func Verify(r io.Reader, version, file, signature string) error {
	return VerifyWithKey(ReleasePublicKey(), r, version, file, signature)
}

// VerifyFile opens path and verifies it against pub for (version, file).
func VerifyFile(pub ed25519.PublicKey, path, version, file, signature string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if file == "" {
		file = filepath.Base(path)
	}
	return VerifyWithKey(pub, f, version, file, signature)
}

// VerifyMetadata checks that signature parses, binds version and file (anti-downgrade /
// anti-swap), and has a valid Ed25519 signature over its claimed metadata before downloading.
func VerifyMetadata(pub ed25519.PublicKey, version, file, signature string) error {
	_, err := parseAndVerifyEnvelope(pub, version, file, signature)
	return err
}

// VerifyWithKey streams r, computes its SHA-256 digest, and validates the Ed25519
// signature envelope against expected version, filename, and computed digest.
func VerifyWithKey(pub ed25519.PublicKey, r io.Reader, version, file, signature string) error {
	env, err := parseAndVerifyEnvelope(pub, version, file, signature)
	if err != nil {
		return err
	}
	h := sha256.New()
	if _, err := io.Copy(h, r); err != nil {
		return fmt.Errorf("updatesign: reading package: %w", err)
	}
	actualDigest := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(actualDigest, env.SHA256) {
		return ErrDigestMismatch
	}
	return nil
}

func parseAndVerifyEnvelope(pub ed25519.PublicKey, expectedVersion, expectedFile, signature string) (envelope, error) {
	if strings.TrimSpace(signature) == "" {
		return envelope{}, ErrUnsigned
	}
	if len(pub) != ed25519.PublicKeySize {
		return envelope{}, ErrSignature
	}
	rawJSON, err := base64.StdEncoding.DecodeString(strings.TrimSpace(signature))
	if err != nil || len(rawJSON) == 0 || len(rawJSON) > 4096 {
		return envelope{}, ErrSignature
	}
	var env envelope
	if err := json.Unmarshal(rawJSON, &env); err != nil {
		return envelope{}, ErrSignature
	}
	sigBytes, err := base64.StdEncoding.DecodeString(env.Sig)
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return envelope{}, ErrSignature
	}
	msg, err := canonicalMessage(env.Version, env.File, env.SHA256, env.Timestamp)
	if err != nil {
		return envelope{}, ErrSignature
	}
	if !ed25519.Verify(pub, msg, sigBytes) {
		return envelope{}, ErrSignature
	}
	if env.Version != expectedVersion {
		return envelope{}, ErrVersionMismatch
	}
	if expectedFile != "" && env.File != filepath.Base(expectedFile) {
		return envelope{}, ErrFileMismatch
	}
	return env, nil
}
