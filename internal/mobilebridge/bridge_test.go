package mobilebridge

import (
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"runtime"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func TestMobileBridgeAuthCookieAPIAndDownload(t *testing.T) {
	baseline := runtime.NumGoroutine()
	t.Run("bridge-flow", func(t *testing.T) {
		assets := fstest.MapFS{
			"index.html": {Data: []byte("<!doctype html><title>ArcSSH</title>")},
		}
		srv, err := Start(Options{
			DataDir: t.TempDir(),
			Assets:  assets,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := srv.Close(ctx); err != nil {
				t.Fatalf("bridge close failed: %v", err)
			}
		}()

		base := "http://127.0.0.1:" + srv.portStr
		rawClient := &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
		defer rawClient.CloseIdleConnections()

		// 1. Unauthenticated requests must be rejected with 403.
		for _, reqSpec := range []struct {
			method string
			path   string
			body   string
		}{
			{"GET", "/", ""},
			{"POST", "/api/ListHosts", `{"args":[]}`},
			{"GET", "/events", ""},
			{"GET", "/api/sftp/download?sessionId=x&path=/etc/hosts", ""},
		} {
			req, _ := http.NewRequest(reqSpec.method, base+reqSpec.path, strings.NewReader(reqSpec.body))
			resp, err := rawClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("unauthenticated %s %s returned %d, want 403", reqSpec.method, reqSpec.path, resp.StatusCode)
			}
		}

		// 2. Evil Origin rejected even with valid token header.
		evilReq, _ := http.NewRequest("POST", base+"/api/ListHosts", strings.NewReader(`{"args":[]}`))
		evilReq.Header.Set("X-ArcSSH-Token", srv.Token())
		evilReq.Header.Set("Origin", "https://evil.example")
		evilResp, err := rawClient.Do(evilReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = evilResp.Body.Close()
		if evilResp.StatusCode != http.StatusForbidden {
			t.Fatalf("evil origin returned %d, want 403", evilResp.StatusCode)
		}

		// 3. BootURL sets HttpOnly SameSite=Strict cookie and redirects to clean "/".
		bootResp, err := rawClient.Get(srv.BootURL())
		if err != nil {
			t.Fatal(err)
		}
		_ = bootResp.Body.Close()
		if bootResp.StatusCode != http.StatusFound || bootResp.Header.Get("Location") != "/" {
			t.Fatalf("unexpected boot redirect: status=%d loc=%q", bootResp.StatusCode, bootResp.Header.Get("Location"))
		}
		for _, bad := range []string{"", "//evil.example", "//evil.example/path", `/\evil.example`, "https://evil.example"} {
			if got := safeRedirectTarget(bad); got != "/" {
				t.Fatalf("unsafe redirect target %q was not normalized to /, got %q", bad, got)
			}
		}
		if got := safeRedirectTarget("/sessions"); got != "/sessions" {
			t.Fatalf("valid in-site path /sessions altered to %q", got)
		}
		var sessionCookie *http.Cookie
		for _, c := range bootResp.Cookies() {
			if c.Name == sessionCookieName {
				sessionCookie = c
			}
		}
		if sessionCookie == nil || !sessionCookie.HttpOnly || sessionCookie.SameSite != http.SameSiteStrictMode {
			t.Fatalf("missing or weak session cookie: %+v", sessionCookie)
		}

		// Authenticated client with cookie jar.
		jar, _ := cookiejar.New(nil)
		client := &http.Client{Jar: jar}
		defer client.CloseIdleConnections()
		indexResp, err := client.Get(srv.BootURL())
		if err != nil {
			t.Fatal(err)
		}
		indexBody, _ := io.ReadAll(indexResp.Body)
		_ = indexResp.Body.Close()
		if indexResp.StatusCode != http.StatusOK || !strings.Contains(string(indexBody), "ArcSSH") {
			t.Fatalf("unexpected index response: %d %q", indexResp.StatusCode, indexBody)
		}
		if indexResp.Header.Get("X-Frame-Options") != "DENY" || !strings.Contains(indexResp.Header.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
			t.Fatalf("missing hardened CSP/frame headers on mobile HTML: %+v", indexResp.Header)
		}

		// 3b. Repeated invalid bootstrap tokens trigger 429 rate limiting.
		var locked bool
		for i := 0; i < 15; i++ {
			badBoot, err := rawClient.Get(base + "/?token=wrong-token")
			if err != nil {
				t.Fatal(err)
			}
			_ = badBoot.Body.Close()
			if badBoot.StatusCode == http.StatusTooManyRequests {
				locked = true
				break
			}
		}
		if !locked {
			t.Fatal("expected 429 rate limit after repeated invalid bootstrap tokens")
		}

		// 4. SSE stream emits initial connected comment.
		sseCtx, sseCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer sseCancel()
		sseReq, _ := http.NewRequestWithContext(sseCtx, "GET", base+"/events", nil)
		sseResp, err := client.Do(sseReq)
		if err != nil {
			t.Fatal(err)
		}
		line, err := bufio.NewReader(sseResp.Body).ReadString('\n')
		sseCancel()
		_ = sseResp.Body.Close()
		if err != nil || !strings.Contains(line, ": connected") {
			t.Fatalf("unexpected SSE handshake: %q %v", line, err)
		}

		// 5. Authenticated POST /api/ListHosts returns valid JSON payload.
		req, _ := http.NewRequest("POST", base+"/api/ListHosts", strings.NewReader(`{"args":[]}`))
		req.Header.Set("Content-Type", "application/json")
		apiResp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		apiRaw, _ := io.ReadAll(apiResp.Body)
		_ = apiResp.Body.Close()
		if apiResp.StatusCode != http.StatusOK || !strings.Contains(string(apiRaw), `"hosts"`) {
			t.Fatalf("unexpected ListHosts response: %d %s", apiResp.StatusCode, apiRaw)
		}
	})

	deadline := time.Now().Add(3 * time.Second)
	for runtime.NumGoroutine() > baseline && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > baseline {
		buf := make([]byte, 1<<18)
		t.Fatalf("goroutine leak after bridge auth test: baseline=%d after=%d\n%s", baseline, n, buf[:runtime.Stack(buf, true)])
	}
}

func TestMobileBridgeDemoDownloadAndZeroLeak(t *testing.T) {
	baseline := runtime.NumGoroutine()
	t.Run("download-and-leak", func(t *testing.T) {
		srv, err := Start(Options{
			DataDir: t.TempDir(),
			Assets:  fstest.MapFS{"index.html": {Data: []byte("<html></html>")}},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := srv.Close(ctx); err != nil {
				t.Fatalf("close failed: %v", err)
			}
		}()

		demoSrv, err := demo.Start(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		defer demoSrv.Close()

		jar, _ := cookiejar.New(nil)
		client := &http.Client{Jar: jar}
		defer client.CloseIdleConnections()
		resp, err := client.Get(srv.BootURL())
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()

		base := "http://127.0.0.1:" + srv.portStr
		callAPI := func(method string, args ...any) json.RawMessage {
			t.Helper()
			body, _ := json.Marshal(map[string]any{"args": args})
			req, _ := http.NewRequest("POST", base+"/api/"+method, bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			r, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusOK {
				t.Fatalf("API %s failed (%d): %s", method, r.StatusCode, raw)
			}
			var env struct {
				Data json.RawMessage `json:"data"`
			}
			if err := json.Unmarshal(raw, &env); err != nil {
				t.Fatal(err)
			}
			return env.Data
		}

		cfg := demoSrv.Host("Mobile-Target", "")
		var saved model.HostSummary
		if err := json.Unmarshal(callAPI("SaveHost", cfg), &saved); err != nil {
			t.Fatal(err)
		}
		// Trigger TOFU challenge via TestConnection and approve it.
		var testRes model.TestConnectResult
		if err := json.Unmarshal(callAPI("TestConnection", cfg), &testRes); err != nil {
			t.Fatal(err)
		}
		if testRes.HostKeyPending == nil {
			t.Fatal("expected TOFU host key challenge")
		}
		callAPI("RespondHostKey", testRes.HostKeyPending.ChallengeID, true)

		var session model.SessionInfo
		if err := json.Unmarshal(callAPI("ConnectHost", saved.ID), &session); err != nil {
			t.Fatal(err)
		}
		if got := srv.ActiveSessionCount(); got != 1 {
			t.Fatalf("ActiveSessionCount = %d, want 1", got)
		}

		// Write a remote file and stream-download it over GET /api/sftp/download.
		remoteFile := demo.Home + "/mobile-check.txt"
		callAPI("SftpWriteText", session.SessionID, remoteFile, "hello-from-mobile-bridge\n")
		dlResp, err := client.Get(base + "/api/sftp/download?sessionId=" + session.SessionID + "&path=" + remoteFile)
		if err != nil {
			t.Fatal(err)
		}
		dlBody, _ := io.ReadAll(dlResp.Body)
		_ = dlResp.Body.Close()
		if dlResp.StatusCode != http.StatusOK {
			t.Fatalf("download status = %d, body = %s", dlResp.StatusCode, dlBody)
		}
		if string(dlBody) != "hello-from-mobile-bridge\n" {
			t.Fatalf("unexpected download content: %q", dlBody)
		}
		if cd := dlResp.Header.Get("Content-Disposition"); !strings.Contains(cd, "attachment") || !strings.Contains(cd, "mobile-check.txt") {
			t.Fatalf("unexpected Content-Disposition: %q", cd)
		}

		// Directory download must be rejected with 400.
		dirResp, err := client.Get(base + "/api/sftp/download?sessionId=" + session.SessionID + "&path=" + demo.Home)
		if err != nil {
			t.Fatal(err)
		}
		_ = dirResp.Body.Close()
		if dirResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("directory download returned %d, want 400", dirResp.StatusCode)
		}

		callAPI("CloseSession", session.SessionID)
		if got := srv.ActiveSessionCount(); got != 0 {
			t.Fatalf("ActiveSessionCount after close = %d, want 0", got)
		}
	})

	deadline := time.Now().Add(3 * time.Second)
	for runtime.NumGoroutine() > baseline && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > baseline {
		buf := make([]byte, 1<<18)
		t.Fatalf("goroutine leak in mobilebridge: baseline=%d after=%d\n%s", baseline, n, buf[:runtime.Stack(buf, true)])
	}
}
