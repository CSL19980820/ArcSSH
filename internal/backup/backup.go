// Package backup implements passphrase-encrypted single-file offline backups
// (.arcsshbak) that safely transfer hosts, groups, credentials, snippets,
// services, tunnels, and known_hosts across machines without machine-bound
// master keys or cloud sync tokens/secrets.
package backup

import (
	"bytes"
	"compress/gzip"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"

	"arcssh/internal/model"
	"arcssh/internal/paths"
	syncpkg "arcssh/internal/sync"
)

const (
	// FileExtension is the canonical offline backup file suffix.
	FileExtension = ".arcsshbak"
	// Format is the authenticated envelope type identifier.
	Format = "arcssh-backup"
	// EnvelopeVersion is the current outer envelope schema version.
	EnvelopeVersion = 2
	// CurrentFormat is the current inner backup document format version.
	CurrentFormat = 1

	// MaxSize bounds a backup file and its decompressed payload (64 MiB).
	MaxSize = 64 << 20
	// MinPasswordLength is the minimum passphrase length required for export.
	MinPasswordLength = 8

	kdfNameArgon2id = "argon2id"
	saltSize        = 16
	keySize         = 32

	minArgonTime    = 1
	maxArgonTime    = 16
	minArgonMemory  = 8
	maxArgonMemory  = 1 << 20 // 1 GiB
	minArgonThreads = 1
	maxArgonThreads = 16
	minSaltLen      = 8
	maxSaltLen      = 64

	knownHostsFileName = "known_hosts"
)

var (
	// ErrNotBackup indicates the input is not a valid ArcSSH offline backup.
	ErrNotBackup = errors.New("backup: not a valid ArcSSH offline backup")
	// ErrTooNew indicates the backup was created by a newer incompatible format.
	ErrTooNew = errors.New("backup: created by a newer version of ArcSSH")
	// ErrWrongPassword indicates an incorrect passphrase or tampered file/header.
	ErrWrongPassword = errors.New("backup: wrong password or corrupted/tampered file")
	// ErrWeakPassword indicates the passphrase does not meet MinPasswordLength.
	ErrWeakPassword = errors.New("backup: password must be at least 8 characters")
	// ErrTooLarge indicates the backup file or uncompressed payload exceeds MaxSize.
	ErrTooLarge = errors.New("backup: exceeds 64 MiB size limit")
	// ErrStoreUnavailable indicates no valid store was provided.
	ErrStoreUnavailable = errors.New("backup: store is required")
)

var defaultKDF = KDFParams{
	Name:      kdfNameArgon2id,
	Time:      3,
	MemoryKiB: 64 * 1024,
	Threads:   4,
}

// KDFParams records key-derivation parameters stored in the unencrypted header.
type KDFParams struct {
	Name      string `json:"name"`
	Time      uint32 `json:"time"`
	MemoryKiB uint32 `json:"memoryKiB"`
	Threads   uint8  `json:"threads"`
	Salt      []byte `json:"salt"`
}

// EnvelopeMeta exposes unencrypted header metadata for pre-decryption inspection.
type EnvelopeMeta struct {
	Format      string    `json:"format"`
	Version     int       `json:"version"`
	Compressed  bool      `json:"compressed"`
	KDF         KDFParams `json:"kdf"`
	PayloadSize int       `json:"payloadSize"`
}

type envelope struct {
	Format     string    `json:"format"`
	Version    int       `json:"version"`
	Compressed bool      `json:"compressed"`
	KDF        KDFParams `json:"kdf"`
	Nonce      []byte    `json:"nonce"`
	Data       []byte    `json:"data"`
}

// Document holds the decrypted cross-machine backup state.
// Cloud sync configurations, tokens, and secrets are intentionally absent.
type Document struct {
	Format        int                    `json:"format"`
	CreatedAt     int64                  `json:"createdAt"`
	Device        string                 `json:"device,omitempty"`
	Writer        string                 `json:"writer,omitempty"`
	Groups        []model.Group          `json:"groups"`
	Hosts         []model.HostConfig     `json:"hosts"`
	Keys          []model.CredentialKey  `json:"keys,omitempty"`
	Identities    []model.Identity       `json:"identities,omitempty"`
	ProxyProfiles []model.ProxyProfile   `json:"proxyProfiles,omitempty"`
	Snippets      []model.Snippet        `json:"snippets,omitempty"`
	Services      []model.MountedService `json:"services,omitempty"`
	Tunnels       []model.TunnelRule     `json:"tunnels,omitempty"`
	Deleted       map[string]int64       `json:"deleted,omitempty"`
	KnownHosts    string                 `json:"knownHosts,omitempty"`
}

// ExportOptions customizes backup metadata and local file lookup.
type ExportOptions struct {
	Device         string
	Writer         string
	KnownHostsPath string
}

// RestoreSummary describes what was restored and the pre-restore safety snapshot.
type RestoreSummary struct {
	GroupCount         int               `json:"groupCount"`
	HostCount          int               `json:"hostCount"`
	KeyCount           int               `json:"keyCount"`
	IdentityCount      int               `json:"identityCount"`
	ProxyCount         int               `json:"proxyCount"`
	SnippetCount       int               `json:"snippetCount"`
	ServiceCount       int               `json:"serviceCount"`
	TunnelCount        int               `json:"tunnelCount"`
	KnownHostsRestored bool              `json:"knownHostsRestored"`
	SafetySnapshot     model.BackupEntry `json:"safetySnapshot"`
}

// SnapshotExporter exports a decrypted workspace snapshot from a Store.
type SnapshotExporter interface {
	ExportSyncSnapshot() (syncpkg.VaultSnapshot, error)
}

// SnapshotRestorer applies a decrypted workspace snapshot into a Store.
type SnapshotRestorer interface {
	ApplySyncSnapshot(snap syncpkg.VaultSnapshot) error
}

// SnapshotStore combines export and restore capabilities of a Store.
type SnapshotStore interface {
	SnapshotExporter
	SnapshotRestorer
}

type dataDirProvider interface {
	DataDir() string
}

// UseCheapKDFForTests lowers Argon2id costs for fast unit test execution and
// returns a restore function that reverts to production defaults.
func UseCheapKDFForTests() func() {
	prev := defaultKDF
	defaultKDF = KDFParams{
		Name:      kdfNameArgon2id,
		Time:      1,
		MemoryKiB: 64,
		Threads:   1,
	}
	return func() {
		defaultKDF = prev
	}
}

func (p KDFParams) validate() error {
	if p.Name != kdfNameArgon2id {
		return ErrNotBackup
	}
	if p.Time < minArgonTime || p.Time > maxArgonTime {
		return ErrNotBackup
	}
	if p.MemoryKiB < minArgonMemory || p.MemoryKiB > maxArgonMemory {
		return ErrNotBackup
	}
	if p.Threads < minArgonThreads || p.Threads > maxArgonThreads {
		return ErrNotBackup
	}
	if len(p.Salt) < minSaltLen || len(p.Salt) > maxSaltLen {
		return ErrNotBackup
	}
	return nil
}

func (p KDFParams) deriveKey(password string) []byte {
	return argon2.IDKey([]byte(password), p.Salt, p.Time, p.MemoryKiB, p.Threads, keySize)
}

// additionalData builds an unambiguous length-prefixed AAD binding every header
// field to the AES-GCM tag so tampering with format, version, compression, KDF
// costs, or salt causes authentication failure.
func (e envelope) additionalData() []byte {
	var buf bytes.Buffer
	writeLenBytes := func(b []byte) {
		var tmp [4]byte
		binary.BigEndian.PutUint32(tmp[:], uint32(len(b)))
		buf.Write(tmp[:])
		buf.Write(b)
	}
	writeLenBytes([]byte(e.Format))
	var v [4]byte
	binary.BigEndian.PutUint32(v[:], uint32(e.Version))
	buf.Write(v[:])
	if e.Compressed {
		buf.WriteByte(1)
	} else {
		buf.WriteByte(0)
	}
	writeLenBytes([]byte(e.KDF.Name))
	binary.BigEndian.PutUint32(v[:], e.KDF.Time)
	buf.Write(v[:])
	binary.BigEndian.PutUint32(v[:], e.KDF.MemoryKiB)
	buf.Write(v[:])
	buf.WriteByte(e.KDF.Threads)
	writeLenBytes(e.KDF.Salt)
	return buf.Bytes()
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func compressPayload(plain []byte) ([]byte, error) {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(plain); err != nil {
		_ = zw.Close()
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func decompressPayload(compressed []byte) ([]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return nil, ErrNotBackup
	}
	defer func() { _ = zr.Close() }()

	limited := io.LimitReader(zr, MaxSize+1)
	out, err := io.ReadAll(limited)
	if err != nil {
		return nil, ErrNotBackup
	}
	if len(out) > MaxSize {
		clear(out)
		return nil, ErrTooLarge
	}
	return out, nil
}

// SealDocument encrypts doc with an independent passphrase using Argon2id + AES-256-GCM.
func SealDocument(doc Document, password string) ([]byte, error) {
	if len(password) < MinPasswordLength {
		return nil, ErrWeakPassword
	}
	normalized := normalizeDocument(doc)
	plain, err := json.Marshal(normalized)
	if err != nil {
		return nil, err
	}
	defer clear(plain)

	if len(plain) > MaxSize {
		return nil, ErrTooLarge
	}

	payload, err := compressPayload(plain)
	if err != nil {
		return nil, err
	}
	defer clear(payload)

	compressed := true
	if len(payload) >= len(plain) {
		compressed = false
		payload = plain
	}
	if len(payload) > MaxSize {
		return nil, ErrTooLarge
	}

	kdf := defaultKDF
	kdf.Salt = make([]byte, saltSize)
	if _, err := rand.Read(kdf.Salt); err != nil {
		return nil, err
	}

	key := kdf.deriveKey(password)
	defer clear(key)

	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}

	env := envelope{
		Format:     Format,
		Version:    EnvelopeVersion,
		Compressed: compressed,
		KDF:        kdf,
		Nonce:      nonce,
	}
	env.Data = gcm.Seal(nil, env.Nonce, payload, env.additionalData())

	encoded, err := json.Marshal(env)
	if err != nil {
		return nil, err
	}
	if len(encoded) > MaxSize {
		return nil, ErrTooLarge
	}
	return encoded, nil
}

// InspectHeader validates the unencrypted envelope header without deriving a key.
func InspectHeader(data []byte) (EnvelopeMeta, error) {
	if len(data) == 0 {
		return EnvelopeMeta{}, ErrNotBackup
	}
	if len(data) > MaxSize {
		return EnvelopeMeta{}, ErrTooLarge
	}
	var env envelope
	if err := json.Unmarshal(data, &env); err != nil {
		return EnvelopeMeta{}, ErrNotBackup
	}
	if env.Format != Format || env.Version < 1 {
		return EnvelopeMeta{}, ErrNotBackup
	}
	if env.Version > EnvelopeVersion {
		return EnvelopeMeta{}, ErrTooNew
	}
	if err := env.KDF.validate(); err != nil {
		return EnvelopeMeta{}, err
	}
	if len(env.Nonce) != 12 || len(env.Data) == 0 {
		return EnvelopeMeta{}, ErrNotBackup
	}
	return EnvelopeMeta{
		Format:      env.Format,
		Version:     env.Version,
		Compressed:  env.Compressed,
		KDF:         env.KDF,
		PayloadSize: len(env.Data),
	}, nil
}

// OpenDocument verifies and decrypts an offline backup envelope using password.
func OpenDocument(data []byte, password string) (Document, error) {
	if len(data) == 0 {
		return Document{}, ErrNotBackup
	}
	if len(data) > MaxSize {
		return Document{}, ErrTooLarge
	}
	var env envelope
	if err := json.Unmarshal(data, &env); err != nil {
		return Document{}, ErrNotBackup
	}
	if env.Format != Format || env.Version < 1 {
		return Document{}, ErrNotBackup
	}
	if env.Version > EnvelopeVersion {
		return Document{}, ErrTooNew
	}
	if err := env.KDF.validate(); err != nil {
		return Document{}, err
	}

	key := env.KDF.deriveKey(password)
	defer clear(key)

	gcm, err := newGCM(key)
	if err != nil || len(env.Nonce) != gcm.NonceSize() || len(env.Data) == 0 {
		return Document{}, ErrNotBackup
	}

	payload, err := gcm.Open(nil, env.Nonce, env.Data, env.additionalData())
	if err != nil {
		return Document{}, ErrWrongPassword
	}
	defer clear(payload)

	plain := payload
	if env.Compressed {
		plain, err = decompressPayload(payload)
		if err != nil {
			return Document{}, err
		}
		defer clear(plain)
	} else if len(plain) > MaxSize {
		return Document{}, ErrTooLarge
	}

	var doc Document
	if err := json.Unmarshal(plain, &doc); err != nil {
		return Document{}, ErrNotBackup
	}
	if doc.Format > CurrentFormat {
		return Document{}, ErrTooNew
	}
	return normalizeDocument(doc), nil
}

// BuildDocument collects the workspace state from store and known_hosts into a
// cross-machine backup Document, explicitly excluding cloud sync secrets/tokens.
func BuildDocument(store SnapshotExporter, dataDir string, opts ExportOptions) (Document, error) {
	if store == nil {
		return Document{}, ErrStoreUnavailable
	}
	snap, err := store.ExportSyncSnapshot()
	if err != nil {
		return Document{}, err
	}

	resolvedDir := resolveDataDir(store, dataDir)
	khPath := strings.TrimSpace(opts.KnownHostsPath)
	if khPath == "" && resolvedDir != "" {
		khPath = filepath.Join(resolvedDir, knownHostsFileName)
	}

	var knownHosts string
	if khPath != "" {
		raw, err := os.ReadFile(khPath)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return Document{}, fmt.Errorf("read known_hosts: %w", err)
		}
		knownHosts = string(raw)
	}

	device := strings.TrimSpace(opts.Device)
	if device == "" {
		if hn, err := os.Hostname(); err == nil {
			device = hn
		}
	}

	nowMs := time.Now().UnixMilli()
	deleted := cloneDeleted(snap.Deleted)
	syncpkg.PruneTombstoneMap(deleted, nowMs, syncpkg.DefaultTombstoneRetention)

	return normalizeDocument(Document{
		Format:        CurrentFormat,
		CreatedAt:     nowMs,
		Device:        device,
		Writer:        strings.TrimSpace(opts.Writer),
		Groups:        slices.Clone(snap.Groups),
		Hosts:         slices.Clone(snap.Hosts),
		Keys:          slices.Clone(snap.Keys),
		Identities:    slices.Clone(snap.Identities),
		ProxyProfiles: slices.Clone(snap.ProxyProfiles),
		Snippets:      slices.Clone(snap.Snippets),
		Services:      slices.Clone(snap.Services),
		Tunnels:       slices.Clone(snap.Tunnels),
		Deleted:       deleted,
		KnownHosts:    knownHosts,
	}), nil
}

// ExportToFile creates an encrypted .arcsshbak archive at outputPath atomically.
func ExportToFile(store SnapshotExporter, dataDir, outputPath, password string, opts ExportOptions) (model.OfflineBackupResult, error) {
	doc, err := BuildDocument(store, dataDir, opts)
	if err != nil {
		return model.OfflineBackupResult{}, err
	}
	encoded, err := SealDocument(doc, password)
	if err != nil {
		return model.OfflineBackupResult{}, err
	}

	target := strings.TrimSpace(outputPath)
	if target == "" {
		return model.OfflineBackupResult{}, errors.New("backup: output path is required")
	}
	target = filepath.Clean(target)
	if err := writeAtomic(target, encoded, 0600); err != nil {
		return model.OfflineBackupResult{}, err
	}

	sum := sha256.Sum256(encoded)
	return model.OfflineBackupResult{
		Success:    true,
		FilePath:   target,
		FileName:   filepath.Base(target),
		Size:       int64(len(encoded)),
		Checksum:   hex.EncodeToString(sum[:]),
		Encrypted:  true,
		HostCount:  len(doc.Hosts),
		GroupCount: len(doc.Groups),
		KeyCount:   len(doc.Keys),
		CreatedAt:  doc.CreatedAt,
	}, nil
}

// VerifyFile checks file size limits, reads path, and authenticates/decrypts it with password.
func VerifyFile(path, password string) (Document, error) {
	target := strings.TrimSpace(path)
	if target == "" {
		return Document{}, ErrNotBackup
	}
	info, err := os.Stat(target)
	if err != nil {
		return Document{}, err
	}
	if info.Size() > MaxSize {
		return Document{}, ErrTooLarge
	}
	data, err := os.ReadFile(target)
	if err != nil {
		return Document{}, err
	}
	return OpenDocument(data, password)
}

// RestoreFromFile verifies/decrypts inputPath, writes a pre-restore safety snapshot
// ("before-restore"), and restores the workspace and known_hosts into store/dataDir.
func RestoreFromFile(store SnapshotRestorer, dataDir, inputPath, password string) (RestoreSummary, error) {
	doc, err := VerifyFile(inputPath, password)
	if err != nil {
		return RestoreSummary{}, err
	}
	return RestoreFromDocument(store, dataDir, doc)
}

// RestoreFromDocument creates a mandatory pre-restore safety snapshot ("before-restore")
// when store supports export and a data directory is available, then applies doc into store.
func RestoreFromDocument(store SnapshotRestorer, dataDir string, doc Document) (RestoreSummary, error) {
	if store == nil {
		return RestoreSummary{}, ErrStoreUnavailable
	}
	normalized := normalizeDocument(doc)
	if normalized.Format > CurrentFormat {
		return RestoreSummary{}, ErrTooNew
	}

	resolvedDir := resolveDataDir(store, dataDir)
	var safetyEntry model.BackupEntry
	if exporter, ok := store.(SnapshotExporter); ok && resolvedDir != "" {
		currentSnap, err := exporter.ExportSyncSnapshot()
		if err != nil {
			return RestoreSummary{}, fmt.Errorf("export pre-restore snapshot: %w", err)
		}
		bs, err := syncpkg.NewBackupStore(resolvedDir)
		if err != nil {
			return RestoreSummary{}, fmt.Errorf("open safety backup store: %w", err)
		}
		entry, err := bs.Create(currentSnap, "before-restore")
		if err != nil {
			return RestoreSummary{}, fmt.Errorf("create before-restore snapshot: %w", err)
		}
		safetyEntry = entry
	}

	nowMs := time.Now().UnixMilli()
	deleted := cloneDeleted(normalized.Deleted)
	syncpkg.PruneTombstoneMap(deleted, nowMs, syncpkg.DefaultTombstoneRetention)

	snap := syncpkg.VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     nowMs,
		Groups:        slices.Clone(normalized.Groups),
		Hosts:         slices.Clone(normalized.Hosts),
		Keys:          slices.Clone(normalized.Keys),
		Identities:    slices.Clone(normalized.Identities),
		ProxyProfiles: slices.Clone(normalized.ProxyProfiles),
		Snippets:      slices.Clone(normalized.Snippets),
		Services:      slices.Clone(normalized.Services),
		Tunnels:       slices.Clone(normalized.Tunnels),
		Deleted:       deleted,
	}
	if err := store.ApplySyncSnapshot(snap); err != nil {
		return RestoreSummary{}, err
	}

	khRestored := false
	if resolvedDir != "" && normalized.KnownHosts != "" {
		khPath := filepath.Join(resolvedDir, knownHostsFileName)
		if err := writeAtomic(khPath, []byte(normalized.KnownHosts), 0600); err != nil {
			return RestoreSummary{}, fmt.Errorf("restore known_hosts: %w", err)
		}
		khRestored = true
	}

	return RestoreSummary{
		GroupCount:         len(normalized.Groups),
		HostCount:          len(normalized.Hosts),
		KeyCount:           len(normalized.Keys),
		IdentityCount:      len(normalized.Identities),
		ProxyCount:         len(normalized.ProxyProfiles),
		SnippetCount:       len(normalized.Snippets),
		ServiceCount:       len(normalized.Services),
		TunnelCount:        len(normalized.Tunnels),
		KnownHostsRestored: khRestored,
		SafetySnapshot:     safetyEntry,
	}, nil
}

func resolveDataDir(store any, explicit string) string {
	dir := strings.TrimSpace(explicit)
	if dir == "" && store != nil {
		if provider, ok := store.(dataDirProvider); ok {
			dir = strings.TrimSpace(provider.DataDir())
		}
	}
	if dir != "" {
		return filepath.Clean(dir)
	}
	if res, err := paths.ResolveDataDir(); err == nil && res.Dir != "" {
		return res.Dir
	}
	return ""
}

func normalizeDocument(doc Document) Document {
	if doc.Format <= 0 {
		doc.Format = CurrentFormat
	}
	if doc.Groups == nil {
		doc.Groups = []model.Group{}
	}
	if doc.Hosts == nil {
		doc.Hosts = []model.HostConfig{}
	}
	if doc.Keys == nil {
		doc.Keys = []model.CredentialKey{}
	}
	if doc.Identities == nil {
		doc.Identities = []model.Identity{}
	}
	if doc.ProxyProfiles == nil {
		doc.ProxyProfiles = []model.ProxyProfile{}
	}
	if doc.Snippets == nil {
		doc.Snippets = []model.Snippet{}
	}
	if doc.Services == nil {
		doc.Services = []model.MountedService{}
	}
	if doc.Tunnels == nil {
		doc.Tunnels = []model.TunnelRule{}
	}
	return doc
}

func cloneDeleted(in map[string]int64) map[string]int64 {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]int64, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func writeAtomic(target string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-arcsshbak-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmp.Close()
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}
