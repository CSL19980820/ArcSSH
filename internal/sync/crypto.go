package sync

import (
	"bytes"
	"compress/gzip"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"golang.org/x/crypto/argon2"
)

const (
	envelopeVersion  = 1
	envelopeAAD      = "arcssh:cloudsync:v1"
	qrPayloadAAD     = "arcssh:mobile-qr:v1"
	syncArgonTime    = uint32(3)
	syncArgonMemKB   = uint32(64 * 1024)
	syncArgonThreads = uint8(4)
	syncKeyLen       = uint32(32)
	syncSaltLen      = 32
)

var (
	ErrEmptyMasterPassword = errors.New("sync master password is required")
	ErrDecryptFailed       = errors.New("failed to decrypt sync payload (wrong master password or corrupted data)")
)

// EncryptedEnvelope is the zero-knowledge ciphertext stored on WebDAV/S3/Gist.
type EncryptedEnvelope struct {
	Version    int    `json:"version"`
	KDF        string `json:"kdf"`
	Time       uint32 `json:"time"`
	MemoryKB   uint32 `json:"memoryKB"`
	Threads    uint8  `json:"threads"`
	SaltB64    string `json:"salt"`
	NonceB64   string `json:"nonce"`
	CipherB64  string `json:"ciphertext"`
	Compressed bool   `json:"compressed"`
	UpdatedAt  int64  `json:"updatedAt"`
	HostCount  int    `json:"hostCount"`
}

// MobilePairingConfig holds the sensitive sync connection config encrypted into
// a desktop-to-Android QR payload protected by a one-time pairing PIN.
type MobilePairingConfig struct {
	Provider string `json:"provider"`
	Endpoint string `json:"endpoint,omitempty"`
	Bucket   string `json:"bucket,omitempty"`
	Region   string `json:"region,omitempty"`
	Path     string `json:"path,omitempty"`
	Username string `json:"username,omitempty"`
	Token    string `json:"token,omitempty"`
	GistID   string `json:"gistId,omitempty"`
}

// MobilePairingQR is the outer JSON serialized into a QR code on desktop.
type MobilePairingQR struct {
	Schema    string `json:"schema"`
	SaltB64   string `json:"salt"`
	NonceB64  string `json:"nonce"`
	CipherB64 string `json:"ciphertext"`
	CreatedAt int64  `json:"createdAt"`
}

func encryptWithPassword(plaintext []byte, password, aad string, compress bool) (saltB64, nonceB64, cipherB64 string, err error) {
	if password == "" {
		return "", "", "", ErrEmptyMasterPassword
	}
	payload := plaintext
	if compress {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		if _, err := gz.Write(plaintext); err != nil {
			_ = gz.Close()
			return "", "", "", err
		}
		if err := gz.Close(); err != nil {
			return "", "", "", err
		}
		payload = buf.Bytes()
	}

	salt := make([]byte, syncSaltLen)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return "", "", "", err
	}
	key := argon2.IDKey([]byte(password), salt, syncArgonTime, syncArgonMemKB, syncArgonThreads, syncKeyLen)
	defer clear(key)

	block, err := aes.NewCipher(key)
	if err != nil {
		return "", "", "", err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return "", "", "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", "", "", err
	}
	sealed := aead.Seal(nil, nonce, payload, []byte(aad))
	return base64.StdEncoding.EncodeToString(salt),
		base64.StdEncoding.EncodeToString(nonce),
		base64.StdEncoding.EncodeToString(sealed),
		nil
}

func decryptWithPassword(saltB64, nonceB64, cipherB64, password, aad string, t, mem uint32, threads uint8, compressed bool) ([]byte, error) {
	if password == "" {
		return nil, ErrEmptyMasterPassword
	}
	salt, err := base64.StdEncoding.DecodeString(saltB64)
	if err != nil || len(salt) < 16 {
		return nil, ErrDecryptFailed
	}
	nonce, err := base64.StdEncoding.DecodeString(nonceB64)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	ct, err := base64.StdEncoding.DecodeString(cipherB64)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	if t == 0 {
		t = syncArgonTime
	}
	if mem == 0 {
		mem = syncArgonMemKB
	}
	if threads == 0 {
		threads = syncArgonThreads
	}
	key := argon2.IDKey([]byte(password), salt, t, mem, threads, syncKeyLen)
	defer clear(key)

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(nonce) != aead.NonceSize() {
		return nil, ErrDecryptFailed
	}
	plain, err := aead.Open(nil, nonce, ct, []byte(aad))
	if err != nil {
		return nil, ErrDecryptFailed
	}
	if !compressed {
		return plain, nil
	}
	gz, err := gzip.NewReader(bytes.NewReader(plain))
	if err != nil {
		return nil, ErrDecryptFailed
	}
	defer gz.Close()
	// Cap decompressed size at 64 MiB to protect against zip bombs.
	out, err := io.ReadAll(io.LimitReader(gz, 64<<20))
	if err != nil {
		return nil, ErrDecryptFailed
	}
	return out, nil
}

// SealEnvelope compresses and encrypts a VaultSnapshot with Argon2id + AES-256-GCM.
func SealEnvelope(snap VaultSnapshot, masterPassword string) ([]byte, error) {
	raw, err := json.Marshal(snap)
	if err != nil {
		return nil, err
	}
	defer clear(raw)

	salt, nonce, ct, err := encryptWithPassword(raw, masterPassword, envelopeAAD, true)
	if err != nil {
		return nil, err
	}
	env := EncryptedEnvelope{
		Version:    envelopeVersion,
		KDF:        "argon2id",
		Time:       syncArgonTime,
		MemoryKB:   syncArgonMemKB,
		Threads:    syncArgonThreads,
		SaltB64:    salt,
		NonceB64:   nonce,
		CipherB64:  ct,
		Compressed: true,
		UpdatedAt:  snap.UpdatedAt,
		HostCount:  len(snap.Hosts),
	}
	return json.MarshalIndent(env, "", "  ")
}

// OpenEnvelope decrypts and parses a remote EncryptedEnvelope.
func OpenEnvelope(data []byte, masterPassword string) (VaultSnapshot, EncryptedEnvelope, error) {
	var env EncryptedEnvelope
	if err := json.Unmarshal(data, &env); err != nil {
		return VaultSnapshot{}, env, fmt.Errorf("parse sync envelope: %w", err)
	}
	if env.Version != envelopeVersion || env.CipherB64 == "" {
		return VaultSnapshot{}, env, errors.New("unsupported or empty sync envelope")
	}
	plain, err := decryptWithPassword(
		env.SaltB64, env.NonceB64, env.CipherB64,
		masterPassword, envelopeAAD,
		env.Time, env.MemoryKB, env.Threads, env.Compressed,
	)
	if err != nil {
		return VaultSnapshot{}, env, err
	}
	defer clear(plain)

	var snap VaultSnapshot
	if err := json.Unmarshal(plain, &snap); err != nil {
		return VaultSnapshot{}, env, fmt.Errorf("decode sync snapshot: %w", err)
	}
	return snap, env, nil
}

// EncodeMobilePairingQR produces an encrypted one-time JSON payload suitable for
// rendering as a QR code on desktop and scanning on ArcSSH Android.
func EncodeMobilePairingQR(cfg MobilePairingConfig, pin string, createdAt int64) (string, error) {
	if len(pin) < 4 {
		return "", errors.New("pairing PIN must be at least 4 characters")
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return "", err
	}
	defer clear(raw)

	salt, nonce, ct, err := encryptWithPassword(raw, pin, qrPayloadAAD, false)
	if err != nil {
		return "", err
	}
	qr := MobilePairingQR{
		Schema:    "arcssh-sync-qr/v1",
		SaltB64:   salt,
		NonceB64:  nonce,
		CipherB64: ct,
		CreatedAt: createdAt,
	}
	out, err := json.Marshal(qr)
	if err != nil {
		return "", err
	}
	return string(out), nil
}

// DecodeMobilePairingQR decrypts a scanned pairing QR payload using the PIN.
func DecodeMobilePairingQR(qrJSON, pin string) (MobilePairingConfig, error) {
	var qr MobilePairingQR
	if err := json.Unmarshal([]byte(qrJSON), &qr); err != nil {
		return MobilePairingConfig{}, fmt.Errorf("parse pairing QR: %w", err)
	}
	if qr.Schema != "arcssh-sync-qr/v1" {
		return MobilePairingConfig{}, errors.New("unsupported pairing QR schema")
	}
	plain, err := decryptWithPassword(
		qr.SaltB64, qr.NonceB64, qr.CipherB64,
		pin, qrPayloadAAD,
		syncArgonTime, syncArgonMemKB, syncArgonThreads, false,
	)
	if err != nil {
		return MobilePairingConfig{}, err
	}
	defer clear(plain)

	var cfg MobilePairingConfig
	if err := json.Unmarshal(plain, &cfg); err != nil {
		return MobilePairingConfig{}, err
	}
	return cfg, nil
}
