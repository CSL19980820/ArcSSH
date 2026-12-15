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
	ErrKeystoreNotFound    = errors.New("keystore: master key not found")
	ErrKeystoreDenied      = errors.New("keystore: access denied, locked, cancelled, or timed out")
	ErrKeystoreUnavailable = errors.New("keystore: secret store is unavailable")
	ErrKeystoreFull        = errors.New("keystore: secret store is full")
	ErrKeyLost             = errors.New("keystore: master key is missing while historical encrypted records exist")
)

type keystoreBackend interface {
	load() ([]byte, error)
	store(key []byte) error
	delete() error
}

var (
	keyMu        sync.Mutex
	externalKey  []byte
	cachedKey    []byte
	customDir    string
	customMode   string
	customModeOn bool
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

// SetDataDirMode optionally overrides the active data directory mode (e.g.,
// paths.ModePortable or paths.ModeStandard). Passing "" restores automatic
// resolution via paths.ResolveDataDir().
func SetDataDirMode(mode string) {
	keyMu.Lock()
	trimmed := strings.TrimSpace(mode)
	customMode = trimmed
	customModeOn = trimmed != ""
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

func isPortableMode() bool {
	keyMu.Lock()
	hasExplicit := customModeOn
	mode := customMode
	dir := customDir
	keyMu.Unlock()
	if hasExplicit {
		return mode == paths.ModePortable
	}
	res, err := paths.ResolveDataDir()
	if err != nil {
		return false
	}
	if dir == "" {
		return res.Mode == paths.ModePortable
	}
	return res.Mode == paths.ModePortable && filepath.Clean(res.Dir) == filepath.Clean(dir)
}

func activeMasterKey() ([]byte, bool, error) {
	return acquireMasterKey(true)
}

func acquireMasterKey(allowCreate bool) ([]byte, bool, error) {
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

	var (
		key []byte
		err error
	)
	if isPortableMode() {
		dir, dirErr := resolveKeyDir()
		if dirErr != nil {
			return nil, false, dirErr
		}
		key, err = resolveKeyWithBackend(dir, allowCreate, false, fileKeyBackend{dir: dir})
	} else {
		key, err = resolvePlatformMasterKey(allowCreate)
	}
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

// resolveKeyWithBackend implements safe master key acquisition:
//   - Existing key is returned untouched.
//   - ErrKeystoreDenied / ErrKeystoreFull are returned directly without fallback or overwrite.
//   - ErrKeystoreUnavailable falls back to <DataDir>/.master.key only when allowFileFallback is true.
//   - ErrKeystoreNotFound returns ErrKeyLost if !allowCreate or historical gcm:v1 records exist.
func resolveKeyWithBackend(dir string, allowCreate, allowFileFallback bool, backend keystoreBackend) ([]byte, error) {
	key, err := backend.load()
	if err == nil {
		if len(key) != masterKeySize {
			clear(key)
			return nil, errors.New("stored master key has invalid length")
		}
		return key, nil
	}

	if errors.Is(err, ErrKeystoreDenied) || errors.Is(err, ErrKeystoreFull) {
		return nil, err
	}

	if errors.Is(err, ErrKeystoreUnavailable) {
		if !allowFileFallback {
			return nil, err
		}
		return resolveKeyWithBackend(dir, allowCreate, false, fileKeyBackend{dir: dir})
	}

	if !errors.Is(err, ErrKeystoreNotFound) {
		return nil, err
	}

	// Key does not exist in the store. Refuse to create a new key if decrypting
	// an existing ciphertext or if historical encrypted records exist on disk.
	if !allowCreate || hasHistoricalGCMRecords(dir) {
		return nil, ErrKeyLost
	}

	newKey, genErr := generateMasterKey()
	if genErr != nil {
		return nil, genErr
	}
	if storeErr := backend.store(newKey); storeErr != nil {
		clear(newKey)
		if errors.Is(storeErr, ErrKeystoreUnavailable) && allowFileFallback {
			return resolveKeyWithBackend(dir, true, false, fileKeyBackend{dir: dir})
		}
		return nil, storeErr
	}
	return newKey, nil
}

type fileKeyBackend struct {
	dir string
}

func (f fileKeyBackend) keyPath() string {
	return filepath.Join(f.dir, ".master.key")
}

func (f fileKeyBackend) load() ([]byte, error) {
	key, ok, err := readStrictKeyFile(f.keyPath())
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrKeystoreNotFound
	}
	return key, nil
}

func (f fileKeyBackend) store(key []byte) error {
	if err := os.MkdirAll(f.dir, 0700); err != nil {
		return err
	}
	encoded := []byte(hex.EncodeToString(key) + "\n")
	defer clear(encoded)

	keyPath := f.keyPath()
	file, err := os.OpenFile(keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		return errors.New("master key file already exists")
	}
	if err != nil {
		return err
	}
	_, writeErr := file.Write(encoded)
	if writeErr == nil {
		writeErr = file.Sync()
	}
	closeErr := file.Close()
	if joinErr := errors.Join(writeErr, closeErr); joinErr != nil {
		_ = os.Remove(keyPath)
		return joinErr
	}
	return nil
}

func (f fileKeyBackend) delete() error {
	if err := os.Remove(f.keyPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func hasHistoricalGCMRecords(dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	const maxInspectSize = 32 << 20
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasSuffix(strings.ToLower(name), ".json") || strings.Contains(name, ".corrupt") {
			continue
		}
		info, err := entry.Info()
		if err != nil || info.Size() == 0 || info.Size() > maxInspectSize {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		if looksLikeHistoricalGCM(data) {
			return true
		}
	}
	return false
}

// HasHistoricalCiphertext reports whether the active data directory contains
// any historical gcm:v1 encrypted configuration entries.
func HasHistoricalCiphertext() (bool, error) {
	dir, err := resolveKeyDir()
	if err != nil {
		return false, err
	}
	return hasHistoricalGCMRecords(dir), nil
}

// ResetMasterKey explicitly removes the persisted master key and clears the
// in-memory cache so a user who acknowledged ErrKeyLost can start fresh.
// It never runs implicitly on read/write failures.
func ResetMasterKey() error {
	keyMu.Lock()
	clear(cachedKey)
	cachedKey = nil
	keyMu.Unlock()

	if isPortableMode() {
		dir, err := resolveKeyDir()
		if err != nil {
			return err
		}
		return fileKeyBackend{dir: dir}.delete()
	}
	return resetPlatformMasterKey()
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
	if isPortableMode() {
		key, _, err := acquireMasterKey(true)
		if err != nil {
			return "", err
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
		key, _, err := acquireMasterKey(false)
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
