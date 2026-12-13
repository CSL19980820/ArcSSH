package crypto

import (
	"arcssh/internal/paths"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

const (
	prefixDPAPI   = "dpapi:v1:"
	prefixGCM     = "gcm:v1:"
	gcmAAD        = "arcssh:secret:v1"
	masterKeySize = 32
)

var (
	keyMu       sync.Mutex
	externalKey []byte
	cachedKey   []byte
	customDir   string
)

// SetExternalMasterKey injects a 32-byte master key (e.g., unwrapped from
// AndroidKeyStore in memory). Passing nil or empty clears the override.
func SetExternalMasterKey(key []byte) error {
	keyMu.Lock()
	defer keyMu.Unlock()
	if len(key) == 0 {
		clear(externalKey)
		externalKey = nil
		return nil
	}
	if len(key) != masterKeySize {
		return fmt.Errorf("master key must be %d bytes, got %d", masterKeySize, len(key))
	}
	clear(externalKey)
	externalKey = append([]byte(nil), key...)
	return nil
}

// SetDataDir optionally overrides the directory used for file-backed key fallback.
func SetDataDir(dir string) {
	keyMu.Lock()
	customDir = strings.TrimSpace(dir)
	clear(cachedKey)
	cachedKey = nil
	keyMu.Unlock()
}

func resolveKeyDir() (string, error) {
	keyMu.Lock()
	dir := customDir
	keyMu.Unlock()
	if dir != "" {
		return dir, nil
	}
	res, err := paths.ResolveDataDir()
	if err != nil {
		return "", err
	}
	return res.Dir, nil
}

func activeMasterKey() ([]byte, bool, error) {
	keyMu.Lock()
	if len(externalKey) == masterKeySize {
		key := append([]byte(nil), externalKey...)
		keyMu.Unlock()
		return key, true, nil
	}
	keyMu.Unlock()

	if raw := strings.TrimSpace(os.Getenv("ARCSSH_SECRET_KEY")); raw != "" {
		decoded, err := decodeMasterKeyHex(raw)
		if err != nil {
			return nil, false, fmt.Errorf("invalid ARCSSH_SECRET_KEY: %w", err)
		}
		return decoded, true, nil
	}

	keyMu.Lock()
	if len(cachedKey) == masterKeySize {
		key := append([]byte(nil), cachedKey...)
		keyMu.Unlock()
		return key, false, nil
	}
	keyMu.Unlock()

	key, err := loadOrCreatePlatformKey()
	if err != nil {
		return nil, false, err
	}
	if len(key) != masterKeySize {
		clear(key)
		return nil, false, errors.New("platform master key has invalid length")
	}

	keyMu.Lock()
	clear(cachedKey)
	cachedKey = append([]byte(nil), key...)
	keyMu.Unlock()
	return key, false, nil
}

func ProtectString(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	keyMu.Lock()
	hasExternal := len(externalKey) == masterKeySize
	var extCopy []byte
	if hasExternal {
		extCopy = append([]byte(nil), externalKey...)
	}
	keyMu.Unlock()
	if hasExternal {
		defer clear(extCopy)
		return protectGCM(plain, extCopy)
	}
	if raw := strings.TrimSpace(os.Getenv("ARCSSH_SECRET_KEY")); raw != "" {
		key, err := decodeMasterKeyHex(raw)
		if err != nil {
			return "", fmt.Errorf("invalid ARCSSH_SECRET_KEY: %w", err)
		}
		defer clear(key)
		return protectGCM(plain, key)
	}
	return protectPlatform(plain)
}

func UnprotectString(ciphertext string) (string, error) {
	if ciphertext == "" {
		return "", nil
	}
	if encoded, ok := strings.CutPrefix(ciphertext, prefixDPAPI); ok {
		return unprotectDPAPI(encoded)
	}
	if encoded, ok := strings.CutPrefix(ciphertext, prefixGCM); ok {
		key, _, err := activeMasterKey()
		if err != nil {
			return "", err
		}
		defer clear(key)
		return unprotectGCM(encoded, key)
	}
	return "", errors.New("unsupported ciphertext format")
}

func protectGCM(plain string, key []byte) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	plainBytes := []byte(plain)
	defer clear(plainBytes)
	sealed := aead.Seal(nonce, nonce, plainBytes, []byte(gcmAAD))
	return prefixGCM + base64.StdEncoding.EncodeToString(sealed), nil
}

func unprotectGCM(encoded string, key []byte) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", errors.New("invalid GCM ciphertext")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(raw) < aead.NonceSize()+aead.Overhead() {
		return "", errors.New("invalid GCM ciphertext")
	}
	nonce := raw[:aead.NonceSize()]
	body := raw[aead.NonceSize():]
	plainBytes, err := aead.Open(nil, nonce, body, []byte(gcmAAD))
	if err != nil {
		return "", errors.New("decrypt GCM ciphertext failed")
	}
	defer clear(plainBytes)
	return string(plainBytes), nil
}

func generateMasterKey() ([]byte, error) {
	key := make([]byte, masterKeySize)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, err
	}
	return key, nil
}

func decodeMasterKeyHex(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	b, err := hex.DecodeString(trimmed)
	if err != nil || len(b) != masterKeySize {
		clear(b)
		return nil, errors.New("expected 64-character hex master key")
	}
	return b, nil
}

func loadOrCreateKeyFile(dir string) ([]byte, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	keyPath := filepath.Join(dir, ".master.key")
	if key, ok, err := readStrictKeyFile(keyPath); err != nil {
		return nil, err
	} else if ok {
		return key, nil
	}

	key, err := generateMasterKey()
	if err != nil {
		return nil, err
	}
	encoded := []byte(hex.EncodeToString(key) + "\n")
	defer clear(encoded)

	f, err := os.OpenFile(keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		clear(key)
		existing, ok, readErr := readStrictKeyFile(keyPath)
		if readErr != nil {
			return nil, readErr
		}
		if !ok {
			return nil, errors.New("master key file disappeared during creation")
		}
		return existing, nil
	}
	if err != nil {
		clear(key)
		return nil, err
	}
	_, writeErr := f.Write(encoded)
	if writeErr == nil {
		writeErr = f.Sync()
	}
	closeErr := f.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		clear(key)
		_ = os.Remove(keyPath)
		return nil, err
	}
	return key, nil
}

func readStrictKeyFile(path string) ([]byte, bool, error) {
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return nil, false, fmt.Errorf("insecure permissions %o on %s (expected 0600)", info.Mode().Perm(), path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, false, err
	}
	defer clear(data)
	key, err := decodeMasterKeyHex(string(data))
	if err != nil {
		return nil, false, fmt.Errorf("parse %s: %w", path, err)
	}
	return key, true, nil
}
