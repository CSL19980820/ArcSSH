package sync

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/argon2"
)

func TestPruneTombstones90DaysAndMerge(t *testing.T) {
	now := time.UnixMilli(1_750_000_000_000)
	oldTS := now.Add(-91 * 24 * time.Hour).UnixMilli()
	recentTS := now.Add(-89 * 24 * time.Hour).UnixMilli()

	snap := VaultSnapshot{
		UpdatedAt: now.UnixMilli(),
		Deleted: map[string]int64{
			"host:expired": oldTS,
			"host:recent":  recentTS,
			"host:zero":    0,
		},
	}
	pruned := snap.PruneTombstones(now.UnixMilli(), DefaultTombstoneRetention)
	if pruned != 2 {
		t.Fatalf("expected 2 pruned tombstones, got %d (%+v)", pruned, snap.Deleted)
	}
	if _, ok := snap.Deleted["host:recent"]; !ok {
		t.Fatalf("expected recent 89d tombstone to remain")
	}

	// MergeSnapshots applies expired tombstone deletions for this merge, then prunes expired tombstones.
	local := VaultSnapshot{
		UpdatedAt: now.UnixMilli(),
		Hosts:     []model.HostConfig{{ID: "h-live", Name: "live", UpdatedAt: now.UnixMilli()}},
		Deleted:   map[string]int64{"host:old-del": oldTS, "host:new-del": recentTS},
	}
	remote := VaultSnapshot{
		UpdatedAt: now.UnixMilli(),
		Hosts: []model.HostConfig{
			{ID: "h-live", Name: "live", UpdatedAt: now.UnixMilli()},
			{ID: "old-del", Name: "should-be-deleted", UpdatedAt: oldTS - 1000},
		},
	}
	merged := MergeSnapshots(local, remote, now.UnixMilli())
	if len(merged.Hosts) != 1 || merged.Hosts[0].ID != "h-live" {
		t.Fatalf("unexpected merged hosts: %+v", merged.Hosts)
	}
	if _, ok := merged.Deleted["host:old-del"]; ok {
		t.Fatalf("expected expired tombstone pruned after merge")
	}
	if _, ok := merged.Deleted["host:new-del"]; !ok {
		t.Fatalf("expected recent tombstone preserved after merge")
	}
}

func TestEnvelopeV2AADBindingDoSLimitsPasswordMinAndV1Compat(t *testing.T) {
	snap := VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     1700000000000,
		Hosts:         []model.HostConfig{{ID: "h1", Name: "prod", Host: "10.1.2.3", Port: 22}},
	}

	// 1. Short password (< 8) rejected on SealEnvelope.
	if _, err := SealEnvelope(snap, "short7"); !errors.Is(err, ErrPasswordTooShort) {
		t.Fatalf("expected ErrPasswordTooShort for 6-char password, got %v", err)
	}

	raw, err := SealEnvelope(snap, "strong-pass-123")
	if err != nil {
		t.Fatalf("SealEnvelope v2: %v", err)
	}
	var env EncryptedEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatal(err)
	}
	if env.Version != 2 || env.KDF != "argon2id" || !env.Compressed {
		t.Fatalf("unexpected v2 header: %+v", env)
	}

	// 2. Tampering any header field bound into v2 AAD must fail decryption.
	tamperCases := map[string]func(*EncryptedEnvelope){
		"kdf":        func(e *EncryptedEnvelope) { e.KDF = "scrypt" },
		"time":       func(e *EncryptedEnvelope) { e.Time = 1 },
		"memory":     func(e *EncryptedEnvelope) { e.MemoryKB = 32768 },
		"threads":    func(e *EncryptedEnvelope) { e.Threads = 1 },
		"compressed": func(e *EncryptedEnvelope) { e.Compressed = false },
		"salt": func(e *EncryptedEnvelope) {
			s, _ := base64.StdEncoding.DecodeString(e.SaltB64)
			s[0] ^= 0xff
			e.SaltB64 = base64.StdEncoding.EncodeToString(s)
		},
	}
	for name, mutate := range tamperCases {
		clone := env
		mutate(&clone)
		b, _ := json.Marshal(clone)
		if _, _, err := OpenEnvelope(b, "strong-pass-123"); err == nil {
			t.Errorf("tampered %s was accepted by OpenEnvelope", name)
		}
	}

	// 3. DoS KDF limits rejected before running Argon2id.
	dosCases := map[string]func(*EncryptedEnvelope){
		"time=0":         func(e *EncryptedEnvelope) { e.Time = 0 },
		"time=17":        func(e *EncryptedEnvelope) { e.Time = 17 },
		"mem=7":          func(e *EncryptedEnvelope) { e.MemoryKB = 7 },
		"mem>1GiB":       func(e *EncryptedEnvelope) { e.MemoryKB = (1 << 20) + 1 },
		"threads=0":      func(e *EncryptedEnvelope) { e.Threads = 0 },
		"threads=17":     func(e *EncryptedEnvelope) { e.Threads = 17 },
		"short_salt(<8)": func(e *EncryptedEnvelope) { e.SaltB64 = base64.StdEncoding.EncodeToString([]byte("1234567")) },
	}
	for name, mutate := range dosCases {
		clone := env
		mutate(&clone)
		b, _ := json.Marshal(clone)
		if _, _, err := OpenEnvelope(b, "strong-pass-123"); !errors.Is(err, ErrUnsupportedEnvelope) {
			t.Errorf("DoS limit case %s = %v, want ErrUnsupportedEnvelope", name, err)
		}
	}

	// 4. Backward-compatible decryption of legacy v1 envelope.
	v1Raw := buildTestV1Envelope(t, snap, "legacy-pass-123")
	openedV1, hdrV1, err := OpenEnvelope(v1Raw, "legacy-pass-123")
	if err != nil {
		t.Fatalf("OpenEnvelope v1 compat failed: %v", err)
	}
	if hdrV1.Version != 1 || len(openedV1.Hosts) != 1 || openedV1.Hosts[0].Host != "10.1.2.3" {
		t.Fatalf("unexpected v1 decrypted snapshot: %+v", openedV1)
	}
}

func buildTestV1Envelope(t *testing.T, snap VaultSnapshot, password string) []byte {
	t.Helper()
	plain, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	var gzBuf bytes.Buffer
	gz := gzip.NewWriter(&gzBuf)
	_, _ = gz.Write(plain)
	_ = gz.Close()

	salt := make([]byte, 16)
	_, _ = io.ReadFull(rand.Reader, salt)
	key := argon2.IDKey([]byte(password), salt, 2, 64, 1, 32)
	block, _ := aes.NewCipher(key)
	aead, _ := cipher.NewGCM(block)
	nonce := make([]byte, aead.NonceSize())
	_, _ = io.ReadFull(rand.Reader, nonce)
	ct := aead.Seal(nil, nonce, gzBuf.Bytes(), []byte(envelopeAADv1))
	env := EncryptedEnvelope{
		Version:    1,
		KDF:        "argon2id",
		Time:       2,
		MemoryKB:   64,
		Threads:    1,
		SaltB64:    base64.StdEncoding.EncodeToString(salt),
		NonceB64:   base64.StdEncoding.EncodeToString(nonce),
		CipherB64:  base64.StdEncoding.EncodeToString(ct),
		Compressed: true,
		UpdatedAt:  snap.UpdatedAt,
		HostCount:  len(snap.Hosts),
	}
	out, _ := json.Marshal(env)
	return out
}

func TestCheckAddressAndRedirectPolicy(t *testing.T) {
	// Non-loopback HTTP denied by default, allowed for WebDAV/S3 only with AllowInsecureHTTP, NEVER for Gist.
	if _, err := NewBackend(model.SyncConfig{Provider: "webdav", Endpoint: "http://dav.example.com/dav"}, "sec", nil); !errors.Is(err, ErrInsecure) {
		t.Fatalf("expected ErrInsecure for plain WebDAV, got %v", err)
	}
	if _, err := NewBackend(model.SyncConfig{Provider: "webdav", Endpoint: "http://dav.example.com/dav", AllowInsecureHTTP: true}, "sec", nil); err != nil {
		t.Fatalf("expected AllowInsecureHTTP to allow WebDAV, got %v", err)
	}
	if _, err := NewBackend(model.SyncConfig{Provider: "s3", Endpoint: "http://s3.example.com", Bucket: "b", Username: "ak", AllowInsecureHTTP: true}, "sk", nil); err != nil {
		t.Fatalf("expected AllowInsecureHTTP to allow S3, got %v", err)
	}
	for _, gistProv := range []string{"github-gist", "gitee-gist"} {
		if _, err := NewBackend(model.SyncConfig{
			Provider:          gistProv,
			Endpoint:          "http://gist.example.com/gists",
			AllowInsecureHTTP: true,
		}, "tok", nil); !errors.Is(err, ErrInsecure) {
			t.Fatalf("%s must forbid plain http:// even with AllowInsecureHTTP=true, got %v", gistProv, err)
		}
	}

	// Loopback HTTP allowed by default.
	for _, raw := range []string{"http://localhost:8080/dav", "http://127.0.0.1:9000/s3", "http://[::1]:8080/dav", "https://dav.example.com/dav"} {
		u, _ := url.Parse(raw)
		if err := CheckAddress(u, false); err != nil {
			t.Errorf("CheckAddress(%q, false) = %v", raw, err)
		}
	}

	// Default redirect check refuses cross-host and >5 hops.
	first, _ := http.NewRequest(http.MethodGet, "https://a.example.com/1", nil)
	other, _ := http.NewRequest(http.MethodGet, "https://b.example.com/2", nil)
	cr := CheckRedirect(false)
	if err := cr(other, []*http.Request{first}); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("cross-host redirect = %v, want ErrUseLastResponse", err)
	}
	same, _ := http.NewRequest(http.MethodGet, "https://a.example.com/2", nil)
	if err := cr(same, []*http.Request{first, first, first, first, first, first}); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf(">5 hops redirect = %v, want ErrUseLastResponse", err)
	}
}

func TestWebDAVRedirectPROPFINDAndWeakETag(t *testing.T) {
	// 1. Cross-origin 302 (AList/OpenList) without ETag on redirect -> PROPFIND before & after, strips credentials.
	var propCount, dlCount atomic.Int32
	var etagVer atomic.Int32
	etagVer.Store(1)

	cdn := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dlCount.Add(1)
		for _, hdr := range []string{"Authorization", "Proxy-Authorization", "Cookie", "Referer"} {
			if v := r.Header.Get(hdr); v != "" {
				t.Errorf("CDN received sensitive header %s=%q", hdr, v)
			}
		}
		w.Header().Set("ETag", `"cdn-etag-ignored"`)
		_, _ = io.WriteString(w, "vault-data")
	}))
	defer cdn.Close()

	var davURL string
	dav := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "PROPFIND":
			propCount.Add(1)
			w.WriteHeader(http.StatusMultiStatus)
			fmt.Fprintf(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/vault.enc.json</d:href><d:propstat><d:prop><d:getetag>"v%d"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, etagVer.Load())
		case http.MethodGet:
			http.Redirect(w, r, cdn.URL+"/blob?sig=1", http.StatusFound)
		case "MKCOL":
			w.WriteHeader(http.StatusMethodNotAllowed)
		case http.MethodPut:
			if r.Header.Get("Expect") != "100-continue" {
				t.Errorf("expected Expect: 100-continue on WebDAV PUT")
			}
			// Verify weak ETag maps to WebDAV If header instead of strong If-Match.
			if r.Header.Get("If-Match") != "" {
				t.Errorf("weak ETag must not use strong If-Match, got %q", r.Header.Get("If-Match"))
			}
			if r.Header.Get("If") != `([W/"weak-1"])` {
				t.Errorf("expected WebDAV If header for weak ETag, got %q", r.Header.Get("If"))
			}
			w.Header().Set("ETag", `"v2"`)
			w.WriteHeader(http.StatusCreated)
		}
	}))
	defer dav.Close()
	davURL = dav.URL

	// Trust TLS certs of both httptest servers by combining or sharing a single client Transport.
	jar, _ := cookiejar.New(nil)
	uParsed, _ := url.Parse(davURL)
	jar.SetCookies(uParsed, []*http.Cookie{{Name: "sid", Value: "secret-cookie"}})

	baseClient := dav.Client()
	// Allow CDN cert as well by hooking Transport Dial/TLS? Simpler: create HTTP servers via same TLS client CA or test plain loopback HTTP for cross-origin,
	// AND separately test HTTPS->HTTP downgrade refusal. Let's test cross-origin using loopback HTTP for CDN + DAV so both use same http.Client with CookieJar.
	_ = baseClient

	cdnHTTP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dlCount.Add(1)
		for _, hdr := range []string{"Authorization", "Proxy-Authorization", "Cookie", "Referer"} {
			if v := r.Header.Get(hdr); v != "" {
				t.Errorf("CDN received sensitive header %s=%q", hdr, v)
			}
		}
		w.Header().Set("ETag", `"cdn-etag-ignored"`)
		_, _ = io.WriteString(w, "vault-data")
	}))
	defer cdnHTTP.Close()

	davHTTP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "PROPFIND":
			propCount.Add(1)
			w.WriteHeader(http.StatusMultiStatus)
			fmt.Fprintf(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/vault.enc.json</d:href><d:propstat><d:prop><d:getetag>"v%d"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, etagVer.Load())
		case http.MethodGet:
			if r.Header.Get("Authorization") == "" {
				t.Errorf("missing Authorization on origin WebDAV")
			}
			http.Redirect(w, r, cdnHTTP.URL+"/file?token=signed", http.StatusFound)
		case "MKCOL":
			w.WriteHeader(http.StatusMethodNotAllowed)
		case http.MethodPut:
			if r.Header.Get("Expect") != "100-continue" {
				t.Errorf("expected Expect: 100-continue")
			}
			if r.Header.Get("If") != `([W/"weak-1"])` || r.Header.Get("If-Match") != "" {
				t.Errorf("weak ETag header mismatch: If=%q If-Match=%q", r.Header.Get("If"), r.Header.Get("If-Match"))
			}
			w.Header().Set("ETag", `"v2"`)
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer davHTTP.Close()

	propCount.Store(0)
	dlCount.Store(0)
	jar2, _ := cookiejar.New(nil)
	u2, _ := url.Parse(davHTTP.URL)
	jar2.SetCookies(u2, []*http.Cookie{{Name: "sid", Value: "secret-cookie"}})
	cli := &http.Client{Jar: jar2}

	b, err := NewBackend(model.SyncConfig{
		Provider: "webdav",
		Endpoint: davHTTP.URL + "/dav",
		Path:     "vault.enc.json",
		Username: "alice",
	}, "pass", cli)
	if err != nil {
		t.Fatal(err)
	}
	vb := b.(VersionedBackend)
	data, tag, err := vb.PullWithTag(context.Background())
	if err != nil || string(data) != "vault-data" || tag != `"v1"` {
		t.Fatalf("PullWithTag = %q, %q, %v", data, tag, err)
	}
	if propCount.Load() != 2 || dlCount.Load() != 1 {
		t.Fatalf("expected 2 PROPFIND checks and 1 download, got prop=%d dl=%d", propCount.Load(), dlCount.Load())
	}

	// Weak ETag upload translates to WebDAV If header.
	newTag, _, err := vb.PushWithTag(context.Background(), []byte("{}"), `W/"weak-1"`)
	if err != nil || newTag != `"v2"` {
		t.Fatalf("weak ETag PushWithTag = %q, %v", newTag, err)
	}

	// 2. HTTPS -> HTTP downgrade must be refused even when AllowInsecureHTTP=true.
	downgradeDav := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"v1"`)
		http.Redirect(w, r, cdnHTTP.URL+"/plain", http.StatusFound)
	}))
	defer downgradeDav.Close()
	db, err := NewBackend(model.SyncConfig{
		Provider:          "webdav",
		Endpoint:          downgradeDav.URL,
		Path:              "vault.enc.json",
		AllowInsecureHTTP: true,
	}, "tok", downgradeDav.Client())
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := db.(VersionedBackend).PullWithTag(context.Background()); !errors.Is(err, ErrInsecure) {
		t.Fatalf("expected ErrInsecure on HTTPS->HTTP redirect downgrade, got %v", err)
	}
}

func TestS3VirtualHostAndFallbackToHeadPut(t *testing.T) {
	// Verify VirtualHost addressing + SigV4 signature + Aliyun OSS 400 NotImplemented fallback.
	var sawMethods []string
	objects := map[string][]byte{}
	etagFor := func(data []byte) string {
		sum := md5.Sum(data)
		return `"` + hex.EncodeToString(sum[:]) + `"`
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawMethods = append(sawMethods, r.Method)
		// Verify SigV4 authorization format
		auth := r.Header.Get("Authorization")
		if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 Credential=AKTEST/") {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		// Recompute SigV4 signature to verify all signed headers (including If-Match / If-None-Match)
		body, _ := io.ReadAll(r.Body)
		if !verifyTestS3SigV4(r, body, "SKTEST") {
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `<Error><Code>SignatureDoesNotMatch</Code><Message>bad sig</Message></Error>`)
			return
		}

		key := strings.TrimPrefix(r.URL.Path, "/")
		switch r.Method {
		case http.MethodPut:
			if r.Header.Get("If-None-Match") == "*" || r.Header.Get("If-Match") != "" {
				// Simulate Aliyun OSS 400 NotImplemented for conditional PUT.
				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `<Error><Code>NotImplemented</Code><Message>conditional write unsupported</Message></Error>`)
				return
			}
			objects[key] = body
			w.Header().Set("ETag", etagFor(body))
			w.WriteHeader(http.StatusOK)
		case http.MethodHead:
			val, ok := objects[key]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", etagFor(val))
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			val, ok := objects[key]
			if !ok {
				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>`)
				return
			}
			w.Header().Set("ETag", etagFor(val))
			_, _ = w.Write(val)
		}
	}))
	defer srv.Close()

	// Test VirtualHost URL generation.
	vhBackend, err := newS3Backend(model.SyncConfig{
		Provider:      "s3",
		Endpoint:      "https://oss-cn-hangzhou.aliyuncs.com",
		Bucket:        "mybucket",
		Path:          "dir/vault.enc.json",
		Username:      "AKTEST",
		S3VirtualHost: true,
	}, "SKTEST", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := vhBackend.objectURL().String(); got != "https://mybucket.oss-cn-hangzhou.aliyuncs.com/dir/vault.enc.json" {
		t.Fatalf("unexpected VirtualHost URL: %q", got)
	}

	// Test 400 NotImplemented fallback to HEAD + PUT against test server.
	b, err := NewBackend(model.SyncConfig{
		Provider: "s3",
		Endpoint: srv.URL,
		Bucket:   "mybucket",
		Path:     "vault.enc.json",
		Username: "AKTEST",
	}, "SKTEST", nil)
	if err != nil {
		t.Fatal(err)
	}
	vb := b.(VersionedBackend)
	tag1, _, err := vb.PushWithTag(context.Background(), []byte("v1-data"), "")
	if err != nil || tag1 == "" {
		t.Fatalf("first PushWithTag with 400 fallback failed: tag=%q err=%v", tag1, err)
	}
	if _, _, err := vb.PushWithTag(context.Background(), []byte("v2-data"), `"stale-etag"`); !errors.Is(err, ErrChanged) {
		t.Fatalf("expected ErrChanged via HEAD fallback on stale ETag, got %v", err)
	}
	tag2, _, err := vb.PushWithTag(context.Background(), []byte("v2-data"), tag1)
	if err != nil || tag2 == tag1 {
		t.Fatalf("second PushWithTag failed: tag=%q err=%v", tag2, err)
	}
	hasHead := false
	for _, m := range sawMethods {
		if m == http.MethodHead {
			hasHead = true
			break
		}
	}
	if !hasHead {
		t.Fatalf("expected HEAD fallback requests, saw %v", sawMethods)
	}
}

func verifyTestS3SigV4(r *http.Request, body []byte, secret string) bool {
	auth := r.Header.Get("Authorization")
	rest, ok := strings.CutPrefix(auth, "AWS4-HMAC-SHA256 ")
	if !ok {
		return false
	}
	fields := map[string]string{}
	for _, part := range strings.Split(rest, ", ") {
		k, v, _ := strings.Cut(part, "=")
		fields[k] = v
	}
	scope := strings.Split(fields["Credential"], "/")
	if len(scope) != 5 {
		return false
	}
	payloadHash := sha256.Sum256(body)
	if r.Header.Get("X-Amz-Content-Sha256") != hex.EncodeToString(payloadHash[:]) {
		return false
	}
	names := strings.Split(fields["SignedHeaders"], ";")
	sort.Strings(names)
	var hdrs strings.Builder
	for _, name := range names {
		val := r.Header.Get(name)
		if name == "host" {
			val = r.Host
		}
		hdrs.WriteString(name + ":" + strings.Join(strings.Fields(val), " ") + "\n")
	}
	rawPath, rawQuery, _ := strings.Cut(r.RequestURI, "?")
	canonical := r.Method + "\n" + rawPath + "\n" + rawQuery + "\n" +
		hdrs.String() + "\n" + fields["SignedHeaders"] + "\n" + r.Header.Get("X-Amz-Content-Sha256")
	cHash := sha256.Sum256([]byte(canonical))
	toSign := "AWS4-HMAC-SHA256\n" + r.Header.Get("X-Amz-Date") + "\n" + strings.Join(scope[1:], "/") + "\n" + hex.EncodeToString(cHash[:])
	key := []byte("AWS4" + secret)
	for _, step := range scope[1:] {
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(step))
		key = mac.Sum(nil)
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(toSign))
	return hmac.Equal([]byte(hex.EncodeToString(mac.Sum(nil))), []byte(fields["Signature"]))
}

func TestGistGitHubCLITruncatedRawAndGiteeCompat(t *testing.T) {
	// 1. GitHub CLI dynamic token (empty secret) + Truncated RawURL fetch & size check.
	restoreCLI := UseGitHubCLIForTests(func(host string) (string, error) {
		if host != "127.0.0.1" && host != "github.com" {
			t.Fatalf("unexpected CLI host %q", host)
		}
		return "gho_dynamic_cli_token", nil
	})
	defer restoreCLI()

	fullContent := strings.Repeat("A", 1200)
	var rawSrv *httptest.Server
	var returnBadSize atomic.Bool
	rawSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Errorf("Authorization header must not leak to raw_url host")
		}
		if returnBadSize.Load() {
			_, _ = io.WriteString(w, "short")
			return
		}
		_, _ = io.WriteString(w, fullContent)
	}))
	defer rawSrv.Close()

	ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer gho_dynamic_cli_token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "g1",
			"history": []map[string]string{{"version": "commit-sha-1"}},
			"files": map[string]any{
				defaultSyncFileName: map[string]any{
					"content":   fullContent[:100],
					"truncated": true,
					"size":      len(fullContent),
					"raw_url":   rawSrv.URL + "/raw",
				},
			},
		})
	}))
	defer ghSrv.Close()

	gh, err := NewBackend(model.SyncConfig{
		Provider: "github-gist",
		Endpoint: ghSrv.URL,
		GistID:   "g1",
	}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	gotData, tag, err := gh.(VersionedBackend).PullWithTag(context.Background())
	if err != nil || string(gotData) != fullContent || tag != "commit-sha-1" {
		t.Fatalf("truncated raw pull failed: len=%d tag=%q err=%v", len(gotData), tag, err)
	}

	returnBadSize.Store(true)
	if _, _, err := gh.(VersionedBackend).PullWithTag(context.Background()); err == nil {
		t.Fatalf("expected error on raw_url byte size mismatch")
	}

	// 2. Gitee quirks: array wrapper, JSON-stringified files, string history, SHA-256 optimistic lock.
	var storedPayload = `{"hello":"gitee"}`
	giteeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("access_token") != "gitee_tok" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		filesJSON, _ := json.Marshal(map[string]any{
			defaultSyncFileName: map[string]any{"content": storedPayload, "truncated": false},
		})
		if r.Method == http.MethodPatch {
			var body struct {
				Files map[string]gistFileContent `json:"files"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			storedPayload = body.Files[defaultSyncFileName].Content
			filesJSON, _ = json.Marshal(map[string]any{
				defaultSyncFileName: map[string]any{"content": storedPayload, "truncated": false},
			})
		}
		_ = json.NewEncoder(w).Encode([]map[string]any{{
			"id":      "gt1",
			"history": "opaque-gitee-history-string",
			"files":   string(filesJSON),
		}})
	}))
	defer giteeSrv.Close()

	gt, err := NewBackend(model.SyncConfig{
		Provider: "gitee-gist",
		Endpoint: giteeSrv.URL,
		GistID:   "gt1",
	}, "gitee_tok", nil)
	if err != nil {
		t.Fatal(err)
	}
	gtVB := gt.(VersionedBackend)
	gData, gTag, err := gtVB.PullWithTag(context.Background())
	if err != nil || string(gData) != storedPayload || !strings.HasPrefix(gTag, "sha256:") {
		t.Fatalf("gitee pull failed: data=%q tag=%q err=%v", gData, gTag, err)
	}
	if _, _, err := gtVB.PushWithTag(context.Background(), []byte(`{"hello":"v2"}`), "sha256:stale"); !errors.Is(err, ErrChanged) {
		t.Fatalf("expected ErrChanged on stale Gitee SHA-256 tag, got %v", err)
	}
	newGTag, _, err := gtVB.PushWithTag(context.Background(), []byte(`{"hello":"v2"}`), gTag)
	if err != nil || newGTag == gTag {
		t.Fatalf("gitee push failed: tag=%q err=%v", newGTag, err)
	}
}

func TestEngineScopesSkipUnchangedAndConflictRetries(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	defer crypto.SetDataDir("")

	// 1. SyncScopes disabled category preserves cloud data and skips no-op upload.
	var puts atomic.Int32
	var remoteBlob []byte
	var remoteTag = `"etag-1"`
	var conflictMode atomic.Int32 // 0=normal, 1=always-412-same-etag, 2=always-412-changing-etag

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "PROPFIND":
			w.WriteHeader(http.StatusMultiStatus)
		case "MKCOL":
			w.WriteHeader(http.StatusMethodNotAllowed)
		case http.MethodGet:
			if len(remoteBlob) == 0 {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", remoteTag)
			_, _ = w.Write(remoteBlob)
		case http.MethodPut:
			puts.Add(1)
			switch conflictMode.Load() {
			case 1:
				// Reject conditional write with same ETag, accept unconditional PUT.
				if r.Header.Get("If-Match") != "" || r.Header.Get("If-None-Match") != "" {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
			case 2:
				// Simulate concurrent writers changing ETag every time.
				remoteTag = fmt.Sprintf(`"etag-concurrent-%d"`, puts.Load()+10)
				w.WriteHeader(http.StatusPreconditionFailed)
				return
			}
			remoteBlob, _ = io.ReadAll(r.Body)
			remoteTag = fmt.Sprintf(`"etag-%d"`, puts.Load()+1)
			w.Header().Set("ETag", remoteTag)
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	// Seed cloud with host h1 and snippet s-cloud.
	seedEnv, err := SealEnvelope(VaultSnapshot{
		SchemaVersion: 1,
		UpdatedAt:     1000,
		Hosts:         []model.HostConfig{{ID: "h1", Name: "cloud-host", UpdatedAt: 100}},
		Snippets:      []model.Snippet{{ID: "s-cloud", Name: "cloud-snippet", UpdatedAt: 100}},
	}, "sync-master-pw")
	if err != nil {
		t.Fatal(err)
	}
	remoteBlob = seedEnv

	src := &memSource{snap: VaultSnapshot{
		UpdatedAt: 2000,
		Hosts:     []model.HostConfig{{ID: "h2", Name: "local-host", UpdatedAt: 200}},
		Snippets:  []model.Snippet{{ID: "s-local", Name: "local-only", UpdatedAt: 200}},
	}}
	eng, err := NewEngine(dir, src, nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := model.SyncConfig{
		Provider:   "webdav",
		Endpoint:   srv.URL,
		Path:       "vault.enc.json",
		SyncScopes: map[string]bool{"hosts": true, "snippets": false},
	}

	if _, _, err := eng.SyncNow(context.Background(), cfg, "tok", SyncOptions{MasterPassword: "sync-master-pw"}); err != nil {
		t.Fatalf("scoped SyncNow failed: %v", err)
	}
	// Local kept s-local (snippets disabled) and absorbed h1.
	if len(src.snap.Hosts) != 2 || len(src.snap.Snippets) != 1 || src.snap.Snippets[0].ID != "s-local" {
		t.Fatalf("scoped local mismatch: hosts=%+v snippets=%+v", src.snap.Hosts, src.snap.Snippets)
	}
	// Cloud preserved s-cloud (did NOT delete it) and absorbed h2.
	cloudAfter, _, err := OpenEnvelope(remoteBlob, "sync-master-pw")
	if err != nil {
		t.Fatal(err)
	}
	if len(cloudAfter.Hosts) != 2 || len(cloudAfter.Snippets) != 1 || cloudAfter.Snippets[0].ID != "s-cloud" {
		t.Fatalf("scoped cloud mismatch: hosts=%+v snippets=%+v", cloudAfter.Hosts, cloudAfter.Snippets)
	}

	// Running SyncNow again with no changes MUST skip PUT upload.
	putsBefore := puts.Load()
	if _, _, err := eng.SyncNow(context.Background(), cfg, "tok", SyncOptions{MasterPassword: "sync-master-pw"}); err != nil {
		t.Fatalf("no-op SyncNow failed: %v", err)
	}
	if puts.Load() != putsBefore {
		t.Fatalf("expected no-op sync to skip upload, PUT count increased from %d to %d", putsBefore, puts.Load())
	}

	// 2. Identical ETag rejected twice downgrades to unconditional overwrite on retry.
	src.snap.Hosts = append(src.snap.Hosts, model.HostConfig{ID: "h3", Name: "new-host", UpdatedAt: 300})
	conflictMode.Store(1)
	putsBefore = puts.Load()
	if _, _, err := eng.SyncNow(context.Background(), cfg, "tok", SyncOptions{MasterPassword: "sync-master-pw"}); err != nil {
		t.Fatalf("expected unconditional downgrade to succeed, got %v", err)
	}
	if puts.Load()-putsBefore != 2 {
		t.Fatalf("expected 1 conditional rejection + 1 unconditional PUT (2 total), got %d", puts.Load()-putsBefore)
	}

	// 3. Changing ETag conflict stops after syncMaxAttempts (4 rounds) with ErrChanged.
	src.snap.Hosts = append(src.snap.Hosts, model.HostConfig{ID: "h4", Name: "conflict-host", UpdatedAt: 400})
	conflictMode.Store(2)
	putsBefore = puts.Load()
	if _, _, err := eng.SyncNow(context.Background(), cfg, "tok", SyncOptions{MasterPassword: "sync-master-pw"}); !errors.Is(err, ErrChanged) {
		t.Fatalf("expected ErrChanged after 4 rounds, got %v", err)
	}
	if puts.Load()-putsBefore != syncMaxAttempts {
		t.Fatalf("expected %d PUT attempts, got %d", syncMaxAttempts, puts.Load()-putsBefore)
	}
}
