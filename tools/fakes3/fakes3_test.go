package main

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"arcssh/internal/crypto"
	"arcssh/internal/model"
	arcsync "arcssh/internal/sync"
)

type memSnapshotSource struct {
	mu   sync.Mutex
	snap arcsync.VaultSnapshot
}

func (m *memSnapshotSource) ExportSyncSnapshot() (arcsync.VaultSnapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.snap, nil
}

func (m *memSnapshotSource) ApplySyncSnapshot(s arcsync.VaultSnapshot) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.snap = s
	return nil
}

func testSigV4Header(accessKey string) string {
	return "AWS4-HMAC-SHA256 Credential=" + accessKey + "/20261215/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=" + strings.Repeat("a", 64)
}

func doS3Req(t *testing.T, method, urlStr, hostOverride, auth string, body []byte, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if body != nil {
		bodyReader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, urlStr, bodyReader)
	if err != nil {
		t.Fatalf("NewRequest(%s %s) error = %v", method, urlStr, err)
	}
	if hostOverride != "" {
		req.Host = hostOverride
	}
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do(%s %s) error = %v", method, urlStr, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll error = %v", err)
	}
	return resp, raw
}

func TestValidateLoopbackAddr(t *testing.T) {
	allowed := []string{"", "127.0.0.1:0", "127.0.0.1:19000", "localhost:19000", "[::1]:0"}
	for _, addr := range allowed {
		if _, err := ValidateLoopbackAddr(addr); err != nil {
			t.Fatalf("expected loopback addr %q allowed, got error: %v", addr, err)
		}
	}

	rejected := []string{"0.0.0.0:19000", ":19000", "[::]:19000", "192.168.1.20:19000", "example.com:19000"}
	for _, addr := range rejected {
		if _, err := ValidateLoopbackAddr(addr); err == nil {
			t.Fatalf("expected non-loopback addr %q to be rejected", addr)
		}
	}
}

func TestFakeS3_SigV4ConditionalETagAndAddressing(t *testing.T) {
	srv, err := NewServer(Config{
		Addr:      "127.0.0.1:0",
		AccessKey: "AKIAUNITTEST",
		BaseHost:  "s3.internal",
	})
	if err != nil {
		t.Fatalf("NewServer error = %v", err)
	}
	defer func() { _ = srv.Close() }()

	objURL := srv.Endpoint() + "/test-bucket/sub/vault.enc"

	// 1. Missing or malformed SigV4 Authorization returns 403.
	resp, raw := doS3Req(t, http.MethodGet, objURL, "", "", nil, nil)
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(raw), "AccessDenied") {
		t.Fatalf("expected 403 AccessDenied for missing auth, got %d %q", resp.StatusCode, raw)
	}
	badAuths := []string{
		"Bearer abc",
		"AWS4-HMAC-SHA256 Credential=AKIAUNITTEST/20261215/us-east-1/ec2/aws4_request, SignedHeaders=host, Signature=" + strings.Repeat("b", 64),
		"AWS4-HMAC-SHA256 Credential=WRONGKEY/20261215/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=" + strings.Repeat("b", 64),
		"AWS4-HMAC-SHA256 Credential=AKIAUNITTEST/20261215/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=short",
	}
	for _, auth := range badAuths {
		resp, _ = doS3Req(t, http.MethodGet, objURL, "", auth, nil, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for bad auth %q, got %d", auth, resp.StatusCode)
		}
	}

	validAuth := testSigV4Header("AKIAUNITTEST")

	// 2. Non-existent key returns 404 NoSuchKey when properly signed.
	resp, raw = doS3Req(t, http.MethodGet, objURL, "", validAuth, nil, map[string]string{"Range": "bytes=0-0"})
	if resp.StatusCode != http.StatusNotFound || !strings.Contains(string(raw), "NoSuchKey") {
		t.Fatalf("expected 404 NoSuchKey, got %d %q", resp.StatusCode, raw)
	}

	// 3. Initial PUT with If-None-Match: * succeeds.
	v1 := []byte("payload-version-1")
	sum1 := md5.Sum(v1)
	wantETag1 := `"` + hex.EncodeToString(sum1[:]) + `"`
	resp, _ = doS3Req(t, http.MethodPut, objURL, "", validAuth, v1, map[string]string{"If-None-Match": "*"})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("ETag") != wantETag1 {
		t.Fatalf("initial PUT failed: status=%d etag=%q want=%q", resp.StatusCode, resp.Header.Get("ETag"), wantETag1)
	}

	// 4. Duplicate If-None-Match: * must fail with 412 PreconditionFailed.
	resp, raw = doS3Req(t, http.MethodPut, objURL, "", validAuth, []byte("dup"), map[string]string{"If-None-Match": "*"})
	if resp.StatusCode != http.StatusPreconditionFailed || !strings.Contains(string(raw), "PreconditionFailed") {
		t.Fatalf("expected 412 PreconditionFailed for If-None-Match: *, got %d %q", resp.StatusCode, raw)
	}

	// 5. Stale If-Match must fail with 412.
	resp, _ = doS3Req(t, http.MethodPut, objURL, "", validAuth, []byte("stale"), map[string]string{"If-Match": `"00000000000000000000000000000000"`})
	if resp.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 for stale If-Match, got %d", resp.StatusCode)
	}

	// 6. Range GET returns 206 Partial Content and VirtualHost reads the same object.
	vhostURL := srv.Endpoint() + "/sub/vault.enc"
	resp, raw = doS3Req(t, http.MethodGet, vhostURL, "test-bucket.s3.internal:19000", validAuth, nil, map[string]string{"Range": "bytes=0-6"})
	if resp.StatusCode != http.StatusPartialContent || string(raw) != "payload" {
		t.Fatalf("VirtualHost Range GET failed: status=%d body=%q", resp.StatusCode, raw)
	}

	// 7. Conditional update via VirtualHost with matching If-Match succeeds.
	v2 := []byte("payload-version-2")
	resp, _ = doS3Req(t, http.MethodPut, vhostURL, "test-bucket.127.0.0.1:19000", validAuth, v2, map[string]string{"If-Match": wantETag1})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("VirtualHost conditional PUT failed: status=%d", resp.StatusCode)
	}
	etag2 := resp.Header.Get("ETag")
	if etag2 == "" || etag2 == wantETag1 {
		t.Fatalf("expected updated ETag, got %q (old %q)", etag2, wantETag1)
	}

	// 8. HEAD & GET return v2, DELETE removes it.
	resp, _ = doS3Req(t, http.MethodHead, objURL, "", validAuth, nil, nil)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("ETag") != etag2 {
		t.Fatalf("HEAD mismatch: status=%d etag=%q", resp.StatusCode, resp.Header.Get("ETag"))
	}
	resp, raw = doS3Req(t, http.MethodGet, objURL, "", validAuth, nil, nil)
	if resp.StatusCode != http.StatusOK || !bytes.Equal(raw, v2) {
		t.Fatalf("GET mismatch: status=%d body=%q", resp.StatusCode, raw)
	}
	resp, _ = doS3Req(t, http.MethodDelete, objURL, "", validAuth, nil, map[string]string{"If-Match": etag2})
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE mismatch: status=%d", resp.StatusCode)
	}
}

func TestFakeS3_SyncEngine_PutGetAndConflictRetry(t *testing.T) {
	t.Setenv("ARCSSH_KEYSTORE", "file")
	cryptoDir := t.TempDir()
	crypto.SetDataDir(cryptoDir)
	defer crypto.SetDataDir("")

	var conflictInjected atomic.Bool
	var conflicts412 atomic.Int32
	var totalPuts atomic.Int32
	var srv *Server

	masterPass := "sync-e2e-pass-9876"
	accessKey := "AKIASYNCTEST"
	secretKey := "secret-key-for-fakes3-e2e"

	baseCfg := model.SyncConfig{
		Provider:          "s3",
		Bucket:            "vault-sync",
		Region:            "us-east-1",
		Path:              "team/vault.enc",
		Username:          accessKey,
		AllowInsecureHTTP: true,
	}

	var err error
	srv, err = NewServer(Config{
		Addr:      "127.0.0.1:0",
		AccessKey: accessKey,
	})
	if err != nil {
		t.Fatalf("NewServer error = %v", err)
	}
	defer func() { _ = srv.Close() }()

	// Wrap handler in httptest-style status recorder only for deterministic conflict injection & assertion.
	// Wait: we use srv's OnRequest + response status observer via a lightweight loopback proxy or wrapping.
	var proxyEndpoint string
	conflictProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			totalPuts.Add(1)
		}
		if r.Method == http.MethodPut && r.Header.Get("If-Match") != "" && conflictInjected.CompareAndSwap(true, false) {
			// Another client beats Engine A by writing a newer version with h-raced before A's PUT executes.
			racedCfg := baseCfg
			racedCfg.Endpoint = srv.Endpoint()
			racedSrc := &memSnapshotSource{
				snap: arcsync.VaultSnapshot{
					SchemaVersion: 1,
					UpdatedAt:     3000,
					Hosts: []model.HostConfig{
						{ID: "h1", Name: "gateway-1", Host: "10.0.0.1", Port: 22, UpdatedAt: 1000},
						{ID: "h-raced", Name: "raced-node", Host: "10.0.0.99", Port: 22, UpdatedAt: 3000},
					},
				},
			}
			racedEng, eerr := arcsync.NewEngine(t.TempDir(), racedSrc, nil)
			if eerr != nil {
				t.Fatalf("NewEngine(raced) error = %v", eerr)
			}
			if _, _, serr := racedEng.SyncNow(context.Background(), racedCfg, secretKey, arcsync.SyncOptions{MasterPassword: masterPass}); serr != nil {
				t.Fatalf("raced client SyncNow error = %v", serr)
			}
		}

		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, r)
		if rec.Code == http.StatusPreconditionFailed {
			conflicts412.Add(1)
		}
		for k, vals := range rec.Header() {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(rec.Code)
		_, _ = w.Write(rec.Body.Bytes())
	}))
	defer conflictProxy.Close()
	proxyEndpoint = conflictProxy.URL

	cfg := baseCfg
	cfg.Endpoint = proxyEndpoint

	// 1. Device A pushes initial snapshot (h1).
	srcA := &memSnapshotSource{
		snap: arcsync.VaultSnapshot{
			SchemaVersion: 1,
			UpdatedAt:     1000,
			Hosts: []model.HostConfig{
				{ID: "h1", Name: "gateway-1", Host: "10.0.0.1", Port: 22, UpdatedAt: 1000},
			},
		},
	}
	engA, err := arcsync.NewEngine(t.TempDir(), srcA, nil)
	if err != nil {
		t.Fatalf("NewEngine(A) error = %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	statusA, _, err := engA.SyncNow(ctx, cfg, secretKey, arcsync.SyncOptions{MasterPassword: masterPass})
	if err != nil {
		t.Fatalf("Device A initial SyncNow error = %v (status=%+v)", err, statusA)
	}
	tag1 := engA.LastRemoteTag()
	if tag1 == "" {
		t.Fatalf("expected non-empty LastRemoteTag after initial push")
	}
	cfg.LastRemoteTag = tag1

	// Ensure stored S3 blob is encrypted (no plaintext host IP).
	srv.mu.RLock()
	stored, ok := srv.getLocked("vault-sync", "team/vault.enc")
	srv.mu.RUnlock()
	if !ok || len(stored.data) == 0 {
		t.Fatalf("expected encrypted object stored in fake S3")
	}
	if bytes.Contains(stored.data, []byte("10.0.0.1")) {
		t.Fatalf("vault payload leaked plaintext host IP to S3")
	}

	// 2. Device B pulls initial snapshot from fake S3 and decrypts h1.
	srcB := &memSnapshotSource{}
	engB, err := arcsync.NewEngine(t.TempDir(), srcB, nil)
	if err != nil {
		t.Fatalf("NewEngine(B) error = %v", err)
	}
	if _, _, err := engB.SyncNow(ctx, baseCfgWithEndpoint(proxyEndpoint, baseCfg), secretKey, arcsync.SyncOptions{
		MasterPassword: masterPass,
		PullOnly:       true,
	}); err != nil {
		t.Fatalf("Device B PullOnly SyncNow error = %v", err)
	}
	snapB, _ := srcB.ExportSyncSnapshot()
	if len(snapB.Hosts) != 1 || snapB.Hosts[0].ID != "h1" {
		t.Fatalf("Device B expected h1 after pull, got %+v", snapB.Hosts)
	}

	// 3. Device A modifies locally (adds h-local) and triggers optimistic-lock 412 conflict + retry convergence.
	srcA.mu.Lock()
	srcA.snap.UpdatedAt = 2500
	srcA.snap.Hosts = append(srcA.snap.Hosts, model.HostConfig{
		ID: "h-local", Name: "local-node", Host: "10.0.0.2", Port: 22, UpdatedAt: 2500,
	})
	srcA.mu.Unlock()

	totalPuts.Store(0)
	conflicts412.Store(0)
	conflictInjected.Store(true)

	statusA2, _, err := engA.SyncNow(ctx, cfg, secretKey, arcsync.SyncOptions{MasterPassword: masterPass})
	if err != nil {
		t.Fatalf("Device A SyncNow conflict-retry failed: %v (status=%+v)", err, statusA2)
	}
	tag2 := engA.LastRemoteTag()
	if conflicts412.Load() == 0 {
		t.Fatalf("expected at least one 412 PreconditionFailed conflict during optimistic retry test")
	}
	if totalPuts.Load() < 2 {
		t.Fatalf("expected >=2 PUT attempts on conflict retry, got %d", totalPuts.Load())
	}
	if tag2 == "" || tag2 == tag1 {
		t.Fatalf("expected new ETag after conflict resolution, got %q (was %q)", tag2, tag1)
	}

	// Converged local snapshot on A must retain h1, h-raced, and h-local.
	finalA, _ := srcA.ExportSyncSnapshot()
	gotIDs := make(map[string]bool)
	for _, h := range finalA.Hosts {
		gotIDs[h.ID] = true
	}
	for _, wantID := range []string{"h1", "h-raced", "h-local"} {
		if !gotIDs[wantID] {
			t.Fatalf("missing converged host %q after 412 retry merge; hosts=%+v", wantID, finalA.Hosts)
		}
	}
}

func baseCfgWithEndpoint(endpoint string, cfg model.SyncConfig) model.SyncConfig {
	cfg.Endpoint = endpoint
	return cfg
}

func TestFakeS3_SyncBackend_VirtualHost(t *testing.T) {
	srv, err := NewServer(Config{
		Addr:      "127.0.0.1:0",
		AccessKey: "AKIAVHOST",
	})
	if err != nil {
		t.Fatalf("NewServer error = %v", err)
	}
	defer func() { _ = srv.Close() }()

	srvAddr := srv.Addr()
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	customClient := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				// Route <bucket>.127.0.0.1:<port> straight to the loopback fake S3 listener.
				return dialer.DialContext(ctx, network, srvAddr)
			},
		},
	}

	cfg := model.SyncConfig{
		Provider:          "s3",
		Endpoint:          srv.Endpoint(),
		Bucket:            "vhostbucket",
		Region:            "cn-north-1",
		Path:              "sync/vault.enc",
		Username:          "AKIAVHOST",
		AllowInsecureHTTP: true,
		S3VirtualHost:     true,
	}
	rawBackend, err := arcsync.NewBackend(cfg, "vhost-secret", customClient)
	if err != nil {
		t.Fatalf("NewBackend error = %v", err)
	}
	vb, ok := rawBackend.(arcsync.VersionedBackend)
	if !ok {
		t.Fatalf("expected S3 backend to implement VersionedBackend")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := vb.Test(ctx); err != nil {
		t.Fatalf("VirtualHost backend.Test() error = %v", err)
	}

	tag1, _, err := vb.PushWithTag(ctx, []byte("cipher-1"), arcsync.NoVersion)
	if err != nil || tag1 == "" {
		t.Fatalf("initial PushWithTag failed: tag=%q err=%v", tag1, err)
	}

	// Wrong tag triggers 412 conflict error.
	if _, _, err := vb.PushWithTag(ctx, []byte("cipher-stale"), `"wrong-etag"`); err == nil {
		t.Fatalf("expected stale tag PushWithTag to return conflict error")
	}

	tag2, _, err := vb.PushWithTag(ctx, []byte("cipher-2"), tag1)
	if err != nil || tag2 == "" || tag2 == tag1 {
		t.Fatalf("conditional PushWithTag failed: tag2=%q err=%v", tag2, err)
	}

	data, gotTag, err := vb.PullWithTag(ctx)
	if err != nil {
		t.Fatalf("PullWithTag error = %v", err)
	}
	if string(data) != "cipher-2" || gotTag != tag2 {
		t.Fatalf("PullWithTag mismatch: data=%q tag=%q wantTag=%q", data, gotTag, tag2)
	}
}
