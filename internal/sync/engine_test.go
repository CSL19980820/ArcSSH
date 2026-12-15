package sync

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type memSource struct {
	mu   sync.Mutex
	snap VaultSnapshot
}

func (m *memSource) ExportSyncSnapshot() (VaultSnapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.snap, nil
}

func (m *memSource) ApplySyncSnapshot(s VaultSnapshot) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.snap = s
	return nil
}

func TestSealOpenAndMobilePairingQR(t *testing.T) {
	snap := VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     1700000000000,
		Hosts: []model.HostConfig{
			{ID: "h1", Name: "prod-1", Host: "10.0.0.1", Port: 22, UseCount: 99},
		},
	}
	raw, err := SealEnvelope(StripRuntimeStats(snap), "master-pass-123")
	if err != nil {
		t.Fatalf("SealEnvelope: %v", err)
	}
	if strings.Contains(string(raw), "10.0.0.1") {
		t.Fatalf("plaintext host leaked in encrypted envelope")
	}

	if _, _, err := OpenEnvelope(raw, "wrong-pass"); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed with wrong password, got %v", err)
	}

	opened, env, err := OpenEnvelope(raw, "master-pass-123")
	if err != nil {
		t.Fatalf("OpenEnvelope: %v", err)
	}
	if env.HostCount != 1 || len(opened.Hosts) != 1 || opened.Hosts[0].Host != "10.0.0.1" {
		t.Fatalf("unexpected decrypted snapshot: %+v", opened)
	}
	if opened.Hosts[0].UseCount != 0 {
		t.Fatalf("expected UseCount stripped, got %d", opened.Hosts[0].UseCount)
	}

	qrStr, err := EncodeMobilePairingQR(MobilePairingConfig{
		Provider: "webdav",
		Endpoint: "https://dav.example.com/arcssh",
		Username: "ops",
		Token:    "app-secret-token",
	}, "9527", 1700000000000)
	if err != nil {
		t.Fatalf("EncodeMobilePairingQR: %v", err)
	}
	if strings.Contains(qrStr, "app-secret-token") {
		t.Fatalf("token leaked in QR payload")
	}
	decoded, err := DecodeMobilePairingQR(qrStr, "9527")
	if err != nil {
		t.Fatalf("DecodeMobilePairingQR: %v", err)
	}
	if decoded.Provider != "webdav" || decoded.Token != "app-secret-token" {
		t.Fatalf("unexpected decoded QR config: %+v", decoded)
	}
}

func TestMergeShrinkGuardAndEncryptedBackups(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	defer crypto.SetDataDir("")

	// 1. Merge by UpdatedAt + tombstones
	local := VaultSnapshot{
		UpdatedAt: 200,
		Hosts: []model.HostConfig{
			{ID: "h1", Name: "local-newer", UpdatedAt: 200},
			{ID: "h2", Name: "local-older", UpdatedAt: 100},
			{ID: "h3", Name: "local-only", UpdatedAt: 150},
		},
		Deleted: map[string]int64{"host:h4": 250},
	}
	remote := VaultSnapshot{
		UpdatedAt: 210,
		Hosts: []model.HostConfig{
			{ID: "h1", Name: "remote-older", UpdatedAt: 150},
			{ID: "h2", Name: "remote-newer", UpdatedAt: 210},
			{ID: "h4", Name: "deleted-on-local", UpdatedAt: 100},
		},
	}
	merged := MergeSnapshots(local, remote, 300)
	if len(merged.Hosts) != 3 {
		t.Fatalf("expected 3 merged hosts (h4 deleted by tombstone), got %d: %+v", len(merged.Hosts), merged.Hosts)
	}
	byID := map[string]string{}
	for _, h := range merged.Hosts {
		byID[h.ID] = h.Name
	}
	if byID["h1"] != "local-newer" || byID["h2"] != "remote-newer" || byID["h3"] != "local-only" {
		t.Fatalf("unexpected merge winners: %+v", byID)
	}

	// 2. Shrink guard check (>50% drop blocked)
	if err := CheckShrinkGuard(1, 5); err == nil {
		t.Fatalf("expected shrink guard error for 5 -> 1 drop")
	}
	if err := CheckShrinkGuard(0, 1); err == nil {
		t.Fatalf("expected shrink guard error for 1 -> 0 drop")
	}
	if err := CheckShrinkGuard(4, 5); err != nil {
		t.Fatalf("unexpected shrink guard error for 5 -> 4: %v", err)
	}

	// 3. Encrypted local backups + restore
	bs, err := NewBackupStore(dir)
	if err != nil {
		t.Fatalf("NewBackupStore: %v", err)
	}
	entry, err := bs.Create(local, "pre-sync")
	if err != nil {
		t.Fatalf("Create backup: %v", err)
	}
	if entry.HostCount != 3 {
		t.Fatalf("expected HostCount=3, got %+v", entry)
	}
	restored, err := bs.Load(entry.ID)
	if err != nil || len(restored.Hosts) != 3 {
		t.Fatalf("Load backup failed: err=%v len=%d", err, len(restored.Hosts))
	}
}

func TestEndToEndWebDAVS3AndGistSync(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	defer crypto.SetDataDir("")

	// Shared mock server emulating WebDAV, S3 SigV4, and Gist endpoints
	var mu sync.Mutex
	var webdavBlob []byte
	var s3Blob []byte
	var s3SawAuth string
	var gistBlob string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case strings.HasPrefix(r.URL.Path, "/dav/"):
			switch r.Method {
			case "MKCOL":
				w.WriteHeader(http.StatusCreated)
			case http.MethodGet:
				if len(webdavBlob) == 0 {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				_, _ = w.Write(webdavBlob)
			case http.MethodPut:
				webdavBlob, _ = io.ReadAll(r.Body)
				w.WriteHeader(http.StatusCreated)
			}
		case strings.HasPrefix(r.URL.Path, "/s3/"):
			s3SawAuth = r.Header.Get("Authorization")
			switch r.Method {
			case http.MethodGet:
				if len(s3Blob) == 0 {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				_, _ = w.Write(s3Blob)
			case http.MethodPut:
				s3Blob, _ = io.ReadAll(r.Body)
				w.WriteHeader(http.StatusOK)
			}
		case strings.HasPrefix(r.URL.Path, "/gists"):
			switch r.Method {
			case http.MethodGet:
				if gistBlob == "" {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				_ = json.NewEncoder(w).Encode(gistPayload{
					ID:    "gist-42",
					Files: map[string]gistFileContent{defaultSyncFileName: {Content: gistBlob}},
				})
			case http.MethodPost, http.MethodPatch:
				var gp gistPayload
				_ = json.NewDecoder(r.Body).Decode(&gp)
				gistBlob = gp.Files[defaultSyncFileName].Content
				_ = json.NewEncoder(w).Encode(map[string]string{"id": "gist-42"})
			}
		}
	}))
	defer srv.Close()

	// Device A pushes 4 hosts to WebDAV
	srcA := &memSource{snap: VaultSnapshot{
		UpdatedAt: time.Now().UnixMilli(),
		Hosts: []model.HostConfig{
			{ID: "h1", Name: "db-1", Host: "10.1.0.1", Port: 22, UpdatedAt: 100},
			{ID: "h2", Name: "db-2", Host: "10.1.0.2", Port: 22, UpdatedAt: 100},
			{ID: "h3", Name: "app-1", Host: "10.1.0.3", Port: 22, UpdatedAt: 100},
			{ID: "h4", Name: "app-2", Host: "10.1.0.4", Port: 22, UpdatedAt: 100},
		},
	}}
	engA, err := NewEngine(dir, srcA, nil)
	if err != nil {
		t.Fatalf("NewEngine A: %v", err)
	}
	davCfg := model.SyncConfig{
		Provider: "webdav",
		Endpoint: srv.URL + "/dav",
		Path:     "vault/arcssh.enc.json",
		Username: "admin",
	}
	st, _, err := engA.SyncNow(context.Background(), davCfg, "dav-pass", SyncOptions{MasterPassword: "e2e-master"})
	if err != nil || st.State != "idle" || st.RemoteCount != 4 {
		t.Fatalf("Device A push failed: err=%v st=%+v", err, st)
	}

	// Device B starts empty (0 hosts) -> normal push MUST be blocked by shrink guard!
	srcB := &memSource{snap: VaultSnapshot{Hosts: []model.HostConfig{}}}
	engB, err := NewEngine(t.TempDir(), srcB, nil)
	if err != nil {
		t.Fatalf("NewEngine B: %v", err)
	}
	stB, _, errB := engB.SyncNow(context.Background(), davCfg, "dav-pass", SyncOptions{MasterPassword: "e2e-master"})
	if errB == nil || !stB.ShrinkBlocked {
		t.Fatalf("expected empty device push to trigger shrink guard, got err=%v st=%+v", errB, stB)
	}
	// PullOnly recovers all 4 hosts cleanly on Device B
	stB2, _, errB2 := engB.SyncNow(context.Background(), davCfg, "dav-pass", SyncOptions{
		MasterPassword: "e2e-master",
		PullOnly:       true,
	})
	if errB2 != nil || len(srcB.snap.Hosts) != 4 || stB2.LocalCount != 4 {
		t.Fatalf("Device B pull failed: err=%v hosts=%d st=%+v", errB2, len(srcB.snap.Hosts), stB2)
	}

	// S3 backend with SigV4 signing verification
	s3Cfg := model.SyncConfig{
		Provider: "s3",
		Endpoint: srv.URL + "/s3",
		Bucket:   "ops-backup",
		Region:   "ap-east-1",
		Path:     "vault.enc.json",
		Username: "AKIAEXAMPLE",
	}
	if _, _, err := engA.SyncNow(context.Background(), s3Cfg, "SECRETKEYEXAMPLE", SyncOptions{MasterPassword: "e2e-master"}); err != nil {
		t.Fatalf("S3 sync failed: %v", err)
	}
	if !strings.HasPrefix(s3SawAuth, "AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/") {
		t.Fatalf("expected valid AWS SigV4 Authorization header, got %q", s3SawAuth)
	}

	// Gist backend returns created GistID
	gistCfg := model.SyncConfig{
		Provider: "github-gist",
		Endpoint: srv.URL + "/gists",
	}
	_, gistID, err := engA.SyncNow(context.Background(), gistCfg, "ghp_token", SyncOptions{MasterPassword: "e2e-master"})
	if err != nil || gistID != "gist-42" {
		t.Fatalf("Gist sync failed: err=%v gistID=%q", err, gistID)
	}
}
