package e2e_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"

	"github.com/gorilla/websocket"
)

func findRepoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("Getwd error = %v", err)
	}
	dir := wd
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("unable to locate go.mod from %s", wd)
		}
		dir = parent
	}
}

func reserveLoopbackPort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen error = %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

func apiCall[T any](t *testing.T, baseURL, method string, args ...any) T {
	t.Helper()
	if args == nil {
		args = []any{}
	}
	bodyBytes, err := json.Marshal(map[string]any{"args": args})
	if err != nil {
		t.Fatalf("marshal %s args error = %v", method, err)
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/"+method, bytes.NewReader(bodyBytes))
	if err != nil {
		t.Fatalf("NewRequest(%s) error = %v", method, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", baseURL)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/%s error = %v", method, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/%s HTTP %d: %s", method, resp.StatusCode, raw)
	}
	var env struct {
		Data  T      `json:"data"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("decode /api/%s response error = %v (raw=%s)", method, err, raw)
	}
	if env.Error != "" {
		t.Fatalf("API /api/%s returned error: %s", method, env.Error)
	}
	return env.Data
}

// TestDevserverFullStackSmoke exercises cmd/devserver --demo-sshd end-to-end without requiring a browser.
func TestDevserverFullStackSmoke(t *testing.T) {
	t.Setenv("ARCSSH_KEYSTORE", "file")
	repoRoot := findRepoRoot(t)

	// Build cmd/devserver to a temporary binary so running this test needs no pre-built frontend/dist in git.
	binDir := t.TempDir()
	binName := "devserver"
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	binPath := filepath.Join(binDir, binName)
	buildCmd := exec.Command("go", "build", "-o", binPath, "./cmd/devserver")
	buildCmd.Dir = repoRoot
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build ./cmd/devserver failed: %v\n%s", err, out)
	}

	workDir := t.TempDir()
	distDir := filepath.Join(workDir, "frontend", "dist")
	if err := os.MkdirAll(distDir, 0o755); err != nil {
		t.Fatalf("MkdirAll error = %v", err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte("<!doctype html><html><body>ArcSSH Smoke</body></html>"), 0o644); err != nil {
		t.Fatalf("WriteFile index.html error = %v", err)
	}

	dataDir := t.TempDir()
	addr := reserveLoopbackPort(t)
	baseURL := "http://" + addr

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var srvLogs bytes.Buffer
	var logMu sync.Mutex
	cmd := exec.CommandContext(ctx, binPath, "--addr", addr, "--data-dir", dataDir, "--demo-sshd")
	cmd.Dir = workDir
	cmd.Env = append(os.Environ(), "ARCSSH_KEYSTORE=file")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe error = %v", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatalf("StderrPipe error = %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start devserver error = %v", err)
	}
	go func() {
		_, _ = io.Copy(&lockedWriter{mu: &logMu, w: &srvLogs}, io.MultiReader(stdout, stderr))
	}()
	t.Cleanup(func() {
		cancel()
		_ = cmd.Wait()
	})

	// 1. Wait for HTTP bridge readiness.
	ready := false
	for i := 0; i < 60; i++ {
		resp, err := http.Get(baseURL + "/")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !ready {
		logMu.Lock()
		defer logMu.Unlock()
		t.Fatalf("devserver did not become ready at %s; logs:\n%s", baseURL, srvLogs.String())
	}

	// 2. Verify cross-site Origin guard rejects untrusted origins.
	badReq, _ := http.NewRequest(http.MethodPost, baseURL+"/api/ListHosts", bytes.NewBufferString(`{"args":[]}`))
	badReq.Header.Set("Origin", "https://evil.example")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("cross-origin probe failed: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for untrusted Origin, got %d", badResp.StatusCode)
	}

	// 3. Attach SSE /events stream to capture hostkey:prompt and shell:cwd events.
	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/events", nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil || sseResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /events failed: resp=%v err=%v", sseResp, err)
	}
	defer sseResp.Body.Close()

	type sseEvent struct {
		name string
		data string
	}
	sseCh := make(chan sseEvent, 64)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		var curName, curData string
		for scanner.Scan() {
			line := scanner.Text()
			if line == "" {
				if curName != "" {
					sseCh <- sseEvent{name: curName, data: curData}
				}
				curName, curData = "", ""
				continue
			}
			if v, ok := strings.CutPrefix(line, "event:"); ok {
				curName = strings.TrimSpace(v)
			} else if v, ok := strings.CutPrefix(line, "data:"); ok {
				curData = strings.TrimSpace(v)
			}
		}
	}()

	// 4. List seeded hosts and find the embedded demo host ("本地演示环境").
	payload := apiCall[model.HostListPayload](t, baseURL, "ListHosts")
	var demoHostID string
	for _, h := range payload.Hosts {
		if h.Name == "本地演示环境" {
			demoHostID = h.ID
			break
		}
	}
	if demoHostID == "" {
		t.Fatalf("seeded demo host 本地演示环境 not found in ListHosts: %+v", payload.Hosts)
	}

	// 5. ConnectHost and automatically trust first-time host key challenge via SSE.
	var sessInfo model.SessionInfo
	var connErr error
	connDone := make(chan struct{})
	go func() {
		defer close(connDone)
		body, _ := json.Marshal(map[string]any{"args": []any{demoHostID}})
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/api/ConnectHost", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", baseURL)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			connErr = err
			return
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		var env struct {
			Data  model.SessionInfo `json:"data"`
			Error string            `json:"error"`
		}
		if err := json.Unmarshal(raw, &env); err != nil {
			connErr = err
			return
		}
		if env.Error != "" {
			connErr = fmt.Errorf("ConnectHost: %s", env.Error)
			return
		}
		sessInfo = env.Data
	}()

	connectDeadline := time.After(12 * time.Second)
	for {
		select {
		case <-connDone:
			goto connected
		case ev := <-sseCh:
			if ev.name == "hostkey:challenge" {
				var prompt struct {
					ChallengeID string `json:"challengeId"`
				}
				if json.Unmarshal([]byte(ev.data), &prompt) == nil && prompt.ChallengeID != "" {
					_ = apiCall[any](t, baseURL, "RespondHostKey", prompt.ChallengeID, true)
				}
			}
		case <-connectDeadline:
			t.Fatalf("timed out waiting for ConnectHost to complete")
		}
	}

connected:
	if connErr != nil || sessInfo.SessionID == "" {
		t.Fatalf("ConnectHost failed: err=%v session=%+v", connErr, sessInfo)
	}

	// 6. OpenShell & dial WebSocket /ws/pty, send `cd /home/ops/workspace/logs` + `pwd`, observe output.
	shellInfo := apiCall[model.ShellInfo](t, baseURL, "OpenShell", sessInfo.SessionID)
	wsURL := shellInfo.WSUrl
	if strings.HasPrefix(wsURL, "/") {
		wsURL = "ws://" + addr + wsURL
	}
	wsHeader := http.Header{"Origin": []string{baseURL}}
	wsConn, _, err := websocket.DefaultDialer.Dial(wsURL, wsHeader)
	if err != nil {
		t.Fatalf("WebSocket dial %s error = %v", wsURL, err)
	}
	defer wsConn.Close()

	inputFrame := append([]byte{0x00}, []byte("cd /home/ops/workspace/logs\npwd\n")...)
	if err := wsConn.WriteMessage(websocket.BinaryMessage, inputFrame); err != nil {
		t.Fatalf("ws WriteMessage error = %v", err)
	}

	wsOutCh := make(chan string, 32)
	go func() {
		for {
			mt, data, err := wsConn.ReadMessage()
			if err != nil {
				return
			}
			if mt == websocket.BinaryMessage && len(data) > 0 && data[0] == 0x00 {
				wsOutCh <- string(data[1:])
			}
		}
	}()

	var termBuf strings.Builder
	termDeadline := time.After(8 * time.Second)
	sawLogsPath := false
	for !sawLogsPath {
		select {
		case chunk := <-wsOutCh:
			termBuf.WriteString(chunk)
			if strings.Contains(termBuf.String(), "/home/ops/workspace/logs") {
				sawLogsPath = true
			}
		case <-termDeadline:
			t.Fatalf("timed out waiting for cd/pwd output over PTY WS; got %q", termBuf.String())
		}
	}

	// 7. SFTP List & SearchLargeFile on /home/ops/workspace/logs/app.log.
	entries := apiCall[[]model.SftpEntry](t, baseURL, "SftpList", sessInfo.SessionID, "/home/ops/workspace/logs", false)
	var hasAppLog bool
	for _, ent := range entries {
		if ent.Name == "app.log" {
			hasAppLog = true
			break
		}
	}
	if !hasAppLog {
		t.Fatalf("expected app.log in SftpList(/home/ops/workspace/logs), got %+v", entries)
	}

	preview, errRaw := callRawAPI(baseURL, "SftpReadText", sessInfo.SessionID, "/home/ops/workspace/logs/app.log")
	if errRaw != nil {
		t.Fatalf("SftpReadText(app.log) error = %v", errRaw)
	}
	var logText string
	_ = json.Unmarshal(preview, &logText)
	query := "INFO"
	if !strings.Contains(logText, query) {
		for _, tok := range strings.Fields(logText) {
			if len(tok) >= 4 {
				query = tok
				break
			}
		}
	}
	searchResp := apiCall[fileops.LargeFileSearchResponse](
		t,
		baseURL,
		"SftpSearchLargeFile",
		sessInfo.SessionID,
		"/home/ops/workspace/logs/app.log",
		fileops.LargeFileSearchRequest{Query: query, MaxHits: 50},
	)
	if len(searchResp.Hits) == 0 || searchResp.TotalHits == 0 {
		t.Fatalf("expected >=1 hit searching %q in logs/app.log, got %+v", query, searchResp)
	}

	// 8. Verify KnownHosts populated and MCP Policy get/save works.
	knownHosts := apiCall[[]model.KnownHostEntry](t, baseURL, "ListKnownHosts")
	if len(knownHosts) == 0 {
		t.Fatalf("expected known_hosts populated after connecting demo host")
	}

	policy := apiCall[model.McpPolicy](t, baseURL, "GetMcpPolicy")
	policy.CallConfirmation = "write_and_high_risk"
	savedPolicy := apiCall[model.McpPolicy](t, baseURL, "SaveMcpPolicy", policy)
	if savedPolicy.CallConfirmation != "write_and_high_risk" {
		t.Fatalf("expected CallConfirmation persisted as write_and_high_risk, got %q", savedPolicy.CallConfirmation)
	}
}

func callRawAPI(baseURL, method string, args ...any) (json.RawMessage, error) {
	bodyBytes, err := json.Marshal(map[string]any{"args": args})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/"+method, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", baseURL)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var env struct {
		Data  json.RawMessage `json:"data"`
		Error string          `json:"error"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, err
	}
	if env.Error != "" {
		return nil, fmt.Errorf("%s", env.Error)
	}
	return env.Data, nil
}

type lockedWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (lw *lockedWriter) Write(p []byte) (int, error) {
	lw.mu.Lock()
	defer lw.mu.Unlock()
	return lw.w.Write(p)
}
