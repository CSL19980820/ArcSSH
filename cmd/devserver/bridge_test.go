package main

import (
	"arcssh/internal/app"
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"
)

func TestDevserverAPIEventsAndPTY(t *testing.T) {
	d, err := demo.Start(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	events := newEventStream()
	a, err := app.New(t.TempDir(), events, app.Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := app.Shutdown(ctx, a); err != nil {
			t.Error(err)
		}
	}()
	if err := seed(a, d); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewUnstartedServer(nil)
	port := strconv.Itoa(server.Listener.Addr().(*net.TCPAddr).Port)
	server.Config.Handler = newBridge(a, events, fstest.MapFS{"index.html": {Data: []byte("<h1>ArcSSH</h1>")}}, port)
	server.Start()
	defer server.Close()
	defer events.close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", server.URL+"/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	eventResponse, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer eventResponse.Body.Close()
	if eventResponse.StatusCode != 200 || eventResponse.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatal("SSE is not available")
	}
	list := bridgeCall[model.HostListPayload](t, server, ctx, "ListHosts")
	if len(list.Groups) != 2 || len(list.Hosts) != 4 || list.Groups[0].Name != "生产集群" || list.Groups[1].Name != "演练环境" {
		t.Fatalf("unexpected demo seeds: %+v", list)
	}
	snippets := bridgeCall[[]model.Snippet](t, server, ctx, "ListSnippets")
	if len(snippets) == 0 {
		t.Fatal("missing snippet presets on bridge")
	}
	mounted := bridgeCall[model.MountedService](t, server, ctx, "SaveMountedService", model.MountedService{HostID: list.Hosts[0].ID, Name: "gateway", AppType: "java", MatchMode: "listen_port", MatchPattern: "10022"})
	result := bridgeCall[model.TestConnectResult](t, server, ctx, "TestConnection", d.Host("demo", ""))
	if result.HostKeyPending == nil {
		t.Fatal("missing pending host key")
	}
	scanner := bufio.NewScanner(eventResponse.Body)
	for scanner.Scan() && scanner.Text() != "event: hostkey:challenge" {
	}
	if !scanner.Scan() || !strings.HasPrefix(scanner.Text(), "data: ") {
		t.Fatal("missing SSE challenge data", scanner.Err())
	}
	var challenge model.HostKeyChallenge
	if err := json.Unmarshal([]byte(strings.TrimPrefix(scanner.Text(), "data: ")), &challenge); err != nil || challenge != *result.HostKeyPending {
		t.Fatalf("SSE challenge payload does not match API: %+v %v", challenge, err)
	}
	bridgeCall[any](t, server, ctx, "RespondHostKey", challenge.ChallengeID, true)
	session := bridgeCall[model.SessionInfo](t, server, ctx, "ConnectHost", list.Hosts[0].ID)
	if len(session.Shells) != 1 {
		t.Fatal("initial shell is missing")
	}
	sample := bridgeCall[[]model.ServiceProbeResult](t, server, ctx, "ProbeServicesOnce", []string{mounted.ID})
	if len(sample) != 1 || sample[0].ProcessStatus != "running" {
		t.Fatal("bridge probe", sample)
	}
	bridgeCall[any](t, server, ctx, "DeleteMountedService", mounted.ID)
	shell, err := url.Parse(session.Shells[0].WSUrl)
	if err != nil {
		t.Fatal(err)
	}
	shell.Host = strings.TrimPrefix(server.URL, "http://")
	ws, resp, err := websocket.DefaultDialer.DialContext(ctx, shell.String(), http.Header{"Origin": {server.URL}})
	if err != nil {
		if resp != nil {
			resp.Body.Close()
		}
		t.Fatal(err)
	}
	defer ws.Close()
	if err := ws.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	kind, payload, err := ws.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || len(payload) < 2 || payload[0] != 0 {
		t.Fatalf("bad proxied binary PTY frame: %d %v", kind, err)
	}
	bridgeCall[any](t, server, ctx, "CloseSession", session.SessionID)
	for _, test := range []struct {
		name, path, origin, body string
		code                     int
	}{
		{"wrong arity", "/api/ListHosts", "", "{\"args\":[0]}", 400},
		{"unknown method", "/api/Shutdown", "", "{\"args\":[]}", 400},
		{"remote origin", "/api/ListHosts", "https://other.invalid:5173", "{\"args\":[]}", 403},
		{"unrelated local port", "/api/ListHosts", "http://127.0.0.1:42", "{\"args\":[]}", 403},
		{"vite origin", "/api/ListHosts", "http://localhost:5173", "{\"args\":[]}", 200},
		{"actual port", "/api/ListHosts", server.URL, "{\"args\":[]}", 200},
	} {
		t.Run(test.name, func(t *testing.T) {
			req, err := http.NewRequestWithContext(ctx, "POST", server.URL+test.path, strings.NewReader(test.body))
			if err != nil {
				t.Fatal(err)
			}
			if test.origin != "" {
				req.Header.Set("Origin", test.origin)
			}
			resp, err := server.Client().Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != test.code {
				t.Fatalf("HTTP status = %d, want %d", resp.StatusCode, test.code)
			}
			if test.code == 400 {
				var payload apiError
				if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil || payload.Error == "" {
					t.Fatal("missing JSON error", err)
				}
			}
		})
	}
	asset, err := server.Client().Get(server.URL + "/hosts/detail")
	if err != nil {
		t.Fatal(err)
	}
	defer asset.Body.Close()
	if body, err := io.ReadAll(asset.Body); err != nil || asset.StatusCode != 200 || string(body) != "<h1>ArcSSH</h1>" {
		t.Fatal("SPA fallback failed", err)
	}
}

func bridgeCall[T any](t *testing.T, server *httptest.Server, ctx context.Context, method string, args ...any) T {
	t.Helper()
	body, err := json.Marshal(struct {
		Args []any `json:"args"`
	}{Args: append([]any{}, args...)})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", server.URL+"/api/"+method, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var result struct {
		Data  T      `json:"data"`
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	if result.Error != "" || resp.StatusCode != 200 {
		t.Fatalf("%s: HTTP %d %s", method, resp.StatusCode, result.Error)
	}
	return result.Data
}

func TestDemoFlagRequiredBeforeOpeningStore(t *testing.T) {
	dir := t.TempDir()
	if err := run("127.0.0.1:0", dir, false); err == nil || !strings.Contains(err.Error(), "--demo-sshd is required") {
		t.Fatalf("devserver without demo flag: %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("devserver accessed its data directory: %v %v", entries, err)
	}
}

func TestSSESkipsUnencodableEvents(t *testing.T) {
	events := newEventStream()
	sub := make(chan streamEvent, 1)
	events.subs[sub] = struct{}{}
	defer events.close()
	events.Emit("bad", make(chan struct{}))
	events.Emit("good", true)
	select {
	case value, ok := <-sub:
		if !ok || value.name != "good" || string(value.data) != "true" {
			t.Fatalf("unexpected event: %+v", value)
		}
	default:
		t.Fatal("expected the next event")
	}
}
