package app

import (
	"arcssh/internal/selfupdate"
	"arcssh/internal/systemproxy"
	"arcssh/internal/updatesign"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestFormatUpdateRequestErrorSanitizesPresignedURL(t *testing.T) {
	const presigned = "https://release-assets.githubusercontent.com/github-production-release-asset/1495079223/ead2b177?sp=r&sv=2018-11-09&sig=SecretSigValue123%3D&jwt=eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.secret"

	cases := []struct {
		name string
		err  error
		want string
	}{
		{
			name: "eof",
			err:  &url.Error{Op: "Get", URL: presigned, Err: io.EOF},
			want: "连接被中断",
		},
		{
			name: "timeout",
			err:  &url.Error{Op: "Get", URL: presigned, Err: context.DeadlineExceeded},
			want: "超时",
		},
		{
			name: "dns",
			err:  &url.Error{Op: "Get", URL: presigned, Err: &net.DNSError{Name: "release-assets.githubusercontent.com", Err: "no such host"}},
			want: "无法解析",
		},
		{
			name: "proxy",
			err:  &url.Error{Op: "Get", URL: presigned, Err: errors.New("proxyconnect tcp: dial tcp 127.0.0.1:7890: connectex: refused")},
			want: "系统代理",
		},
		{
			name: "tls",
			err:  &url.Error{Op: "Get", URL: presigned, Err: errors.New("tls: failed to verify certificate: x509: certificate expired")},
			want: "HTTPS 安全连接失败",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := formatUpdateRequestError("检查更新失败", tc.err).Error()
			if !strings.Contains(got, tc.want) {
				t.Fatalf("expected %q to contain %q", got, tc.want)
			}
			for _, leaked := range []string{"sig=", "jwt=", "SecretSigValue", "eyJ0eXAi", "ead2b177", "?sp="} {
				if strings.Contains(got, leaked) {
					t.Fatalf("sensitive presigned token %q leaked in %q", leaked, got)
				}
			}
		})
	}
}

func TestResolveUpdateProxyRespectsEnvSystemAndLoopback(t *testing.T) {
	noEnv := func(*http.Request) (*url.URL, error) { return nil, nil }
	envHit := func(*http.Request) (*url.URL, error) { return url.Parse("http://10.0.0.9:8080") }
	sysCfg := func() systemproxy.Settings {
		return systemproxy.Settings{
			HTTP:   "http://127.0.0.1:7890",
			HTTPS:  "http://127.0.0.1:7891",
			All:    "socks5://127.0.0.1:7892",
			Bypass: "localhost;127.0.0.1;*.internal.local",
		}
	}

	reqHTTPS, _ := http.NewRequest(http.MethodGet, "https://github.com/CSL19980820/ArcSSH/releases/latest/download/latest.json", nil)
	if pu, err := resolveUpdateProxy(reqHTTPS, envHit, sysCfg); err != nil || pu == nil || pu.String() != "http://10.0.0.9:8080" {
		t.Fatalf("expected env proxy precedence, got %v err=%v", pu, err)
	}
	if pu, err := resolveUpdateProxy(reqHTTPS, noEnv, sysCfg); err != nil || pu == nil || pu.String() != "http://127.0.0.1:7891" {
		t.Fatalf("expected system HTTPS proxy, got %v err=%v", pu, err)
	}

	reqHTTP, _ := http.NewRequest(http.MethodGet, "http://example.com/latest.json", nil)
	if pu, err := resolveUpdateProxy(reqHTTP, noEnv, sysCfg); err != nil || pu == nil || pu.String() != "http://127.0.0.1:7890" {
		t.Fatalf("expected system HTTP proxy, got %v err=%v", pu, err)
	}

	socksOnly := func() systemproxy.Settings {
		return systemproxy.Settings{All: "127.0.0.1:1080"}
	}
	if pu, err := resolveUpdateProxy(reqHTTPS, noEnv, socksOnly); err != nil || pu == nil || pu.String() != "socks5://127.0.0.1:1080" {
		t.Fatalf("expected socks5 fallback proxy, got %v err=%v", pu, err)
	}

	reqBypass, _ := http.NewRequest(http.MethodGet, "https://mirror.internal.local/latest.json", nil)
	if pu, err := resolveUpdateProxy(reqBypass, noEnv, sysCfg); err != nil || pu != nil {
		t.Fatalf("expected bypassed host to skip proxy, got %v err=%v", pu, err)
	}

	for _, loopbackURL := range []string{"http://127.0.0.1:12345/latest.json", "http://localhost:12345/latest.json", "http://[::1]:12345/latest.json"} {
		reqLoop, _ := http.NewRequest(http.MethodGet, loopbackURL, nil)
		called := false
		pu, err := resolveUpdateProxy(reqLoop, noEnv, func() systemproxy.Settings {
			called = true
			return sysCfg()
		})
		if err != nil || pu != nil || called {
			t.Fatalf("loopback %s must bypass system proxy without lookup (pu=%v err=%v called=%v)", loopbackURL, pu, err, called)
		}
	}
}

func useFastRetrySleep(t *testing.T) {
	t.Helper()
	prev := updateRetrySleep
	updateRetrySleep = func(context.Context, time.Duration) error { return nil }
	t.Cleanup(func() { updateRetrySleep = prev })
}

func TestCheckForUpdatesRetriesTransientEOF(t *testing.T) {
	useFastRetrySleep(t)
	var mu sync.Mutex
	attempts := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		attempts++
		cur := attempts
		mu.Unlock()
		if cur <= 2 {
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, err := hj.Hijack(); err == nil {
					_ = conn.Close()
					return
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":     "9.8.7",
			"release_url": "https://example.invalid/releases/tag/v9.8.7",
			"platforms":   map[string]any{},
		})
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res, err := checkForUpdatesFromURL(ctx, "0.14.1", runtime.GOOS, runtime.GOARCH, srv.URL+"/latest.json")
	if err != nil {
		t.Fatalf("expected retry to recover from transient EOF, got %v", err)
	}
	if !res.HasUpdate || res.LatestVersion != "9.8.7" || attempts != 3 {
		t.Fatalf("unexpected retry result: res=%+v attempts=%d", res, attempts)
	}
}

func TestCheckForUpdatesFallsBackToGitHubAPI(t *testing.T) {
	useFastRetrySleep(t)
	platSuffix := platformReleaseAssetSuffixes(runtime.GOOS, runtime.GOARCH)[0]
	wantSHA := strings.Repeat("a", 64)

	eofSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_ = conn.Close()
				return
			}
		}
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer eofSrv.Close()

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name":     "v0.15.0",
			"html_url":     "https://github.com/CSL19980820/ArcSSH/releases/tag/v0.15.0",
			"published_at": "2026-12-25T07:00:00Z",
			"body":         "fallback notes",
			"assets": []map[string]any{
				{
					"name":                 "ArcSSH-0.15.0" + platSuffix,
					"browser_download_url": "https://github.com/CSL19980820/ArcSSH/releases/download/v0.15.0/ArcSSH-0.15.0" + platSuffix,
					"digest":               "sha256:" + wantSHA,
				},
			},
		})
	}))
	defer apiSrv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Fallback API succeeds when configured.
	res, err := checkForUpdatesWithFallback(ctx, "0.14.1", runtime.GOOS, runtime.GOARCH, eofSrv.URL+"/latest.json", apiSrv.URL)
	if err != nil {
		t.Fatalf("expected GitHub API fallback to succeed, got %v", err)
	}
	if !res.HasUpdate || res.LatestVersion != "0.15.0" || res.SHA256 != wantSHA || !strings.HasSuffix(res.DownloadURL, platSuffix) {
		t.Fatalf("unexpected fallback result: %+v", res)
	}

	// Custom manifest URL without fallback must NOT silently fall back.
	_, err = checkForUpdatesFromURL(ctx, "0.14.1", runtime.GOOS, runtime.GOARCH, eofSrv.URL+"/latest.json")
	if err == nil || !strings.Contains(err.Error(), "连接被中断") {
		t.Fatalf("expected sanitized EOF error without fallback, got %v", err)
	}
}

func TestDownloadAndApplyUpdateRetriesAndSanitizesErrors(t *testing.T) {
	useFastRetrySleep(t)
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pkgBytes := []byte("plain-installer-payload-for-retry-test")
	sum := sha256.Sum256(pkgBytes)
	pkgSHA := hex.EncodeToString(sum[:])
	assetName := "ArcSSH-99.0.0-retry.bin"
	sig, err := updatesign.Sign(priv, bytes.NewReader(pkgBytes), "99.0.0", assetName, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}

	platKey := runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "linux" {
		platKey = "linux-" + runtime.GOARCH + "-appimage"
	}

	var (
		mu       sync.Mutex
		dlMode   = "retry-eof"
		dlHits   = 0
		lastStat string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/dl" {
			mu.Lock()
			dlHits++
			cur := dlHits
			mode := dlMode
			mu.Unlock()
			if mode == "always-eof" || (mode == "retry-eof" && cur <= 2) {
				if hj, ok := w.(http.Hijacker); ok {
					if conn, _, err := hj.Hijack(); err == nil {
						_ = conn.Close()
						return
					}
				}
			}
			_, _ = w.Write(pkgBytes)
			return
		}
		if r.URL.Path == "/latest.json" {
			manifest := updateManifest{
				Version: "99.0.0",
				Platforms: map[string]updatePlatformAsset{
					platKey: {
						Filename:  assetName,
						URL:       "http://" + r.Host + "/dl?sig=HiddenSig&jwt=HiddenJWT",
						SHA256:    pkgSHA,
						Size:      int64(len(pkgBytes)),
						Signature: sig,
					},
				},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(manifest)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	dataDir := t.TempDir()
	installDir := t.TempDir()
	exeName := "arcssh"
	if runtime.GOOS == "windows" {
		exeName = "ArcSSH.exe"
	}
	fakeExe := filepath.Join(installDir, exeName)
	if err := os.WriteFile(fakeExe, []byte("current"), 0o755); err != nil {
		t.Fatal(err)
	}
	var inst selfupdate.Install
	if runtime.GOOS == "windows" {
		inst = selfupdate.Install{Kind: selfupdate.KindWindowsPortable, Exe: fakeExe, Root: installDir}
	} else {
		inst = selfupdate.Install{Kind: selfupdate.KindLinuxPrefix, Exe: fakeExe, Root: installDir}
	}

	a, err := New(dataDir, EmitterFunc(func(name string, v any) {
		if name == "update:status" {
			if raw, jErr := json.Marshal(v); jErr == nil {
				mu.Lock()
				lastStat = string(raw)
				mu.Unlock()
			}
		}
	}), Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = Shutdown(context.Background(), a) }()

	st, err := a.downloadAndApplyUpdateWithOptions(context.Background(), "0.14.1", runtime.GOOS, runtime.GOARCH, srv.URL+"/latest.json", inst, selfupdate.ReasonNone, pub)
	if err != nil || st.State != "ready" {
		t.Fatalf("expected download retry to succeed, got err=%v st=%+v", err, st)
	}
	if dlHits != 3 {
		t.Fatalf("expected 3 download attempts (2 EOF + 1 success), got %d", dlHits)
	}

	mu.Lock()
	dlMode = "always-eof"
	dlHits = 0
	mu.Unlock()
	_, err = a.downloadAndApplyUpdateWithOptions(context.Background(), "0.14.1", runtime.GOOS, runtime.GOARCH, srv.URL+"/latest.json", inst, selfupdate.ReasonNone, pub)
	if err == nil {
		t.Fatal("expected persistent EOF to fail")
	}
	mu.Lock()
	statCopy := lastStat
	mu.Unlock()
	for _, leaked := range []string{"HiddenSig", "HiddenJWT", "sig=", "jwt="} {
		if strings.Contains(err.Error(), leaked) || strings.Contains(statCopy, leaked) {
			t.Fatalf("presigned query parameter %q leaked (err=%q status=%s)", leaked, err.Error(), statCopy)
		}
	}
	if !strings.Contains(err.Error(), "连接被中断") {
		t.Fatalf("expected friendly Chinese EOF error, got %q", err.Error())
	}
}
