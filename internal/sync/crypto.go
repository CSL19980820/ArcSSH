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
	envelopeVersionV1   = 1
	envelopeVersion     = 2
	envelopeAADv1       = "arcssh:cloudsync:v1"
	qrPayloadAAD        = "arcssh:mobile-qr:v1"
	syncArgonTime       = uint32(3)
	syncArgonMemKB      = uint32(64 * 1024)
	syncArgonThreads    = uint8(4)
	syncKeyLen          = uint32(32)
	syncSaltLen         = 32
	minMasterPassLen    = 8
	minArgonTime        = uint32(1)
	maxArgonTime        = uint32(16)
	minArgonMemKB       = uint32(8)
	maxArgonMemKB       = uint32(1 << 20)
	minArgonThreads     = uint8(1)
	maxArgonThreads     = uint8(16)
	minSaltBytes        = 8
	maxDecompressedSize = 64 << 20
)

var (
	ErrEmptyMasterPassword = errors.New("sync master password is required")
	ErrPasswordTooShort    = fmt.Errorf("sync master password must be at least %d characters", minMasterPassLen)
	ErrDecryptFailed       = errors.New("failed to decrypt sync payload (wrong master password or corrupted data)")
	ErrUnsupportedEnvelope = errors.New("unsupported or invalid sync envelope")
)

var (
	defaultSyncTime    = syncArgonTime
	defaultSyncMemKB   = syncArgonMemKB
	defaultSyncThreads = syncArgonThreads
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

func envelopeV2AAD(version int, kdf string, t, memKB uint32, threads uint8, salt []byte, compressed bool) string {
	return fmt.Sprintf("arcssh:cloudsync:v2|%d|%s|%d|%d|%d|%s|%t",
		version, kdf, t, memKB, threads, base64.StdEncoding.EncodeToString(salt), compressed)
}

func validateEnvelopeKDF(version int, kdf string, t, memKB uint32, threads uint8, salt []byte) error {
	if version == envelopeVersion {
		if kdf != "argon2id" {
			return fmt.Errorf("%w: unsupported kdf %q", ErrUnsupportedEnvelope, kdf)
		}
	} else if kdf != "" && kdf != "argon2id" {
		return fmt.Errorf("%w: unsupported kdf %q", ErrUnsupportedEnvelope, kdf)
	}
	if t < minArgonTime || t > maxArgonTime {
		return fmt.Errorf("%w: argon2 time %d out of bounds [%d,%d]", ErrUnsupportedEnvelope, t, minArgonTime, maxArgonTime)
	}
	if memKB < minArgonMemKB || memKB > maxArgonMemKB {
		return fmt.Errorf("%w: argon2 memory %d out of bounds [%d,%d]", ErrUnsupportedEnvelope, memKB, minArgonMemKB, maxArgonMemKB)
	}
	if threads < minArgonThreads || threads > maxArgonThreads {
		return fmt.Errorf("%w: argon2 threads %d out of bounds [%d,%d]", ErrUnsupportedEnvelope, threads, minArgonThreads, maxArgonThreads)
	}
	if len(salt) < minSaltBytes {
		return fmt.Errorf("%w: salt too short", ErrUnsupportedEnvelope)
	}
	return nil
}

func sealPayloadWithKDF(plaintext []byte, password string, t, memKB uint32, threads uint8, compress bool, buildAAD func(salt []byte) string) (saltB64, nonceB64, cipherB64 string, err error) {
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
	key := argon2.IDKey([]byte(password), salt, t, memKB, threads, syncKeyLen)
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
	aad := buildAAD(salt)
	sealed := aead.Seal(nil, nonce, payload, []byte(aad))
	return base64.StdEncoding.EncodeToString(salt),
		base64.StdEncoding.EncodeToString(nonce),
		base64.StdEncoding.EncodeToString(sealed),
		nil
}

func openPayloadWithKDF(salt []byte, nonceB64, cipherB64, password, aad string, t, memKB uint32, threads uint8, compressed bool) ([]byte, error) {
	nonce, err := base64.StdEncoding.DecodeString(nonceB64)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	ct, err := base64.StdEncoding.DecodeString(cipherB64)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	key := argon2.IDKey([]byte(password), salt, t, memKB, threads, syncKeyLen)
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
	out, err := io.ReadAll(io.LimitReader(gz, maxDecompressedSize+1))
	if err != nil {
		return nil, ErrDecryptFailed
	}
	if int64(len(out)) > maxDecompressedSize {
		return nil, ErrTooLarge
	}
	return out, nil
}

// SealEnvelope compresses and encrypts a VaultSnapshot using v2 envelope format
// (Argon2id + AES-256-GCM) binding Version|KDF|Time|MemoryKB|Threads|Salt|Compressed into AAD.
func SealEnvelope(snap VaultSnapshot, masterPassword string) ([]byte, error) {
	if masterPassword == "" {
		return nil, ErrEmptyMasterPassword
	}
	if len(masterPassword) < minMasterPassLen {
		return nil, ErrPasswordTooShort
	}
	raw, err := json.Marshal(snap)
	if err != nil {
		return nil, err
	}
	defer clear(raw)

	t := defaultSyncTime
	mem := defaultSyncMemKB
	threads := defaultSyncThreads
	kdf := "argon2id"
	compressed := true

	saltB64, nonceB64, ctB64, err := sealPayloadWithKDF(raw, masterPassword, t, mem, threads, compressed, func(salt []byte) string {
		return envelopeV2AAD(envelopeVersion, kdf, t, mem, threads, salt, compressed)
	})
	if err != nil {
		return nil, err
	}
	env := EncryptedEnvelope{
		Version:    envelopeVersion,
		KDF:        kdf,
		Time:       t,
		MemoryKB:   mem,
		Threads:    threads,
		SaltB64:    saltB64,
		NonceB64:   nonceB64,
		CipherB64:  ctB64,
		Compressed: compressed,
		UpdatedAt:  snap.UpdatedAt,
		HostCount:  len(snap.Hosts),
	}
	return json.MarshalIndent(env, "", "  ")
}

// OpenEnvelope decrypts and parses a remote EncryptedEnvelope (supports v2 and legacy v1).
func OpenEnvelope(data []byte, masterPassword string) (VaultSnapshot, EncryptedEnvelope, error) {
	if masterPassword == "" {
		return VaultSnapshot{}, EncryptedEnvelope{}, ErrEmptyMasterPassword
	}
	var env EncryptedEnvelope
	if err := json.Unmarshal(data, &env); err != nil {
		return VaultSnapshot{}, env, fmt.Errorf("parse sync envelope: %w", err)
	}
	if (env.Version != envelopeVersionV1 && env.Version != envelopeVersion) || env.CipherB64 == "" {
		return VaultSnapshot{}, env, ErrUnsupportedEnvelope
	}
	salt, err := base64.StdEncoding.DecodeString(env.SaltB64)
	if err != nil {
		return VaultSnapshot{}, env, fmt.Errorf("%w: invalid salt", ErrUnsupportedEnvelope)
	}
	if err := validateEnvelopeKDF(env.Version, env.KDF, env.Time, env.MemoryKB, env.Threads, salt); err != nil {
		return VaultSnapshot{}, env, err
	}

	aad := envelopeAADv1
	if env.Version == envelopeVersion {
		aad = envelopeV2AAD(env.Version, env.KDF, env.Time, env.MemoryKB, env.Threads, salt, env.Compressed)
	}

	plain, err := openPayloadWithKDF(
		salt, env.NonceB64, env.CipherB64,
		masterPassword, aad,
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

	salt, nonce, ct, err := sealPayloadWithKDF(raw, pin, defaultSyncTime, defaultSyncMemKB, defaultSyncThreads, false, func([]byte) string {
		return qrPayloadAAD
	})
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
	if pin == "" {
		return MobilePairingConfig{}, ErrEmptyMasterPassword
	}
	var qr MobilePairingQR
	if err := json.Unmarshal([]byte(qrJSON), &qr); err != nil {
		return MobilePairingConfig{}, fmt.Errorf("parse pairing QR: %w", err)
	}
	if qr.Schema != "arcssh-sync-qr/v1" {
		return MobilePairingConfig{}, errors.New("unsupported pairing QR schema")
	}
	salt, err := base64.StdEncoding.DecodeString(qr.SaltB64)
	if err != nil || len(salt) < minSaltBytes {
		return MobilePairingConfig{}, ErrDecryptFailed
	}
	plain, err := openPayloadWithKDF(
		salt, qr.NonceB64, qr.CipherB64,
		pin, qrPayloadAAD,
		defaultSyncTime, defaultSyncMemKB, defaultSyncThreads, false,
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
