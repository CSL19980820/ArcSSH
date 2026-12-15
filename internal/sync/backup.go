package sync

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"arcssh/internal/paths"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

const (
	backupSubDir      = "backups"
	defaultMaxBackups = 20
)

type localBackupFile struct {
	Version    int    `json:"version"`
	ID         string `json:"id"`
	Reason     string `json:"reason"`
	CreatedAt  int64  `json:"createdAt"`
	HostCount  int    `json:"hostCount"`
	Digest     string `json:"digest"`
	Ciphertext string `json:"ciphertext"`
}

// BackupStore manages encrypted local snapshots inside <DataDir>/backups/.
type BackupStore struct {
	dir        string
	maxBackups int
}

// NewBackupStore resolves <DataDir>/backups/ via paths.ResolveDataDir() when dataDir is empty.
func NewBackupStore(dataDir string) (*BackupStore, error) {
	dir := strings.TrimSpace(dataDir)
	if dir == "" {
		res, err := paths.ResolveDataDir()
		if err != nil {
			return nil, fmt.Errorf("resolve data dir for backups: %w", err)
		}
		dir = res.Dir
	} else {
		dir = filepath.Clean(dir)
	}
	bdir := filepath.Join(dir, backupSubDir)
	if err := os.MkdirAll(bdir, 0700); err != nil {
		return nil, err
	}
	return &BackupStore{dir: bdir, maxBackups: defaultMaxBackups}, nil
}

// Create seals the snapshot using ArcSSH's native keystore/AES-256-GCM encryption
// (never plaintext) and writes it atomically to <DataDir>/backups/.
func (b *BackupStore) Create(snap VaultSnapshot, reason string) (model.BackupEntry, error) {
	if err := os.MkdirAll(b.dir, 0700); err != nil {
		return model.BackupEntry{}, err
	}
	raw, err := json.Marshal(snap)
	if err != nil {
		return model.BackupEntry{}, err
	}
	defer clear(raw)

	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])

	// Deduplicate identical consecutive snapshots with same reason prefix
	if existing, err := b.List(); err == nil && len(existing) > 0 {
		if prev, err := b.readHeader(existing[0].Path); err == nil && prev.Digest == digest {
			return existing[0], nil
		}
	}

	cipherText, err := crypto.ProtectString(string(raw))
	if err != nil {
		return model.BackupEntry{}, fmt.Errorf("encrypt local backup: %w", err)
	}

	now := time.Now()
	safeReason := sanitizeFileToken(reason)
	if safeReason == "" {
		safeReason = "manual"
	}
	id := fmt.Sprintf("%s-%s", now.UTC().Format("20060102-150405.000"), safeReason)
	name := fmt.Sprintf("arcssh-backup-%s.enc.json", id)
	fullPath := filepath.Join(b.dir, name)

	doc := localBackupFile{
		Version:    1,
		ID:         id,
		Reason:     reason,
		CreatedAt:  now.UnixMilli(),
		HostCount:  len(snap.Hosts),
		Digest:     digest,
		Ciphertext: cipherText,
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return model.BackupEntry{}, err
	}

	if err := writeFileAtomic(fullPath, encoded); err != nil {
		return model.BackupEntry{}, err
	}
	b.pruneOld()

	return model.BackupEntry{
		ID:        id,
		Name:      name,
		Path:      fullPath,
		Size:      int64(len(encoded)),
		CreatedAt: doc.CreatedAt,
		Reason:    reason,
		HostCount: doc.HostCount,
	}, nil
}

// List returns encrypted local backup snapshots sorted newest-first.
func (b *BackupStore) List() ([]model.BackupEntry, error) {
	entries, err := os.ReadDir(b.dir)
	if errors.Is(err, os.ErrNotExist) {
		return []model.BackupEntry{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := make([]model.BackupEntry, 0, len(entries))
	for _, de := range entries {
		if de.IsDir() || !strings.HasSuffix(de.Name(), ".enc.json") {
			continue
		}
		p := filepath.Join(b.dir, de.Name())
		info, err := de.Info()
		if err != nil {
			continue
		}
		hdr, err := b.readHeader(p)
		if err != nil {
			continue
		}
		out = append(out, model.BackupEntry{
			ID:        hdr.ID,
			Name:      de.Name(),
			Path:      p,
			Size:      info.Size(),
			CreatedAt: hdr.CreatedAt,
			Reason:    hdr.Reason,
			HostCount: hdr.HostCount,
		})
	}
	slices.SortFunc(out, func(a, c model.BackupEntry) int {
		if a.CreatedAt > c.CreatedAt {
			return -1
		}
		if a.CreatedAt < c.CreatedAt {
			return 1
		}
		return strings.Compare(c.Name, a.Name)
	})
	return out, nil
}

// Load decrypts and restores a specific backup snapshot by ID or path.
func (b *BackupStore) Load(idOrPath string) (VaultSnapshot, error) {
	target := ""
	list, err := b.List()
	if err != nil {
		return VaultSnapshot{}, err
	}
	for _, item := range list {
		if item.ID == idOrPath || item.Name == idOrPath || item.Path == idOrPath {
			target = item.Path
			break
		}
	}
	if target == "" {
		return VaultSnapshot{}, fmt.Errorf("backup %q not found", idOrPath)
	}
	hdr, err := b.readHeader(target)
	if err != nil {
		return VaultSnapshot{}, err
	}
	plain, err := crypto.UnprotectString(hdr.Ciphertext)
	if err != nil {
		return VaultSnapshot{}, fmt.Errorf("decrypt backup: %w", err)
	}
	var snap VaultSnapshot
	if err := json.Unmarshal([]byte(plain), &snap); err != nil {
		return VaultSnapshot{}, fmt.Errorf("parse backup snapshot: %w", err)
	}
	return snap, nil
}

func (b *BackupStore) readHeader(path string) (localBackupFile, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return localBackupFile{}, err
	}
	var doc localBackupFile
	if err := json.Unmarshal(data, &doc); err != nil {
		return localBackupFile{}, err
	}
	return doc, nil
}

func (b *BackupStore) pruneOld() {
	if b.maxBackups <= 0 {
		return
	}
	list, err := b.List()
	if err != nil || len(list) <= b.maxBackups {
		return
	}
	for _, old := range list[b.maxBackups:] {
		_ = os.Remove(old.Path)
	}
}

func sanitizeFileToken(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' {
			b.WriteByte('-')
		}
		if b.Len() >= 24 {
			break
		}
	}
	return strings.Trim(b.String(), "-_")
}

func writeFileAtomic(dst string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".arcssh-bak-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if runtime.GOOS != "windows" {
		_ = tmp.Chmod(0600)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		_ = os.Remove(dst)
		if err2 := os.Rename(tmpName, dst); err2 != nil {
			return err
		}
	}
	cleanup = false
	return nil
}
