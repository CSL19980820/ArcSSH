package app_test

import (
	"arcssh/internal/app"
	"arcssh/internal/demo"
	"arcssh/internal/mcpbridge"
	"arcssh/internal/model"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func buildMCP(t *testing.T, dir string) string {
	t.Helper()
	name := "arcssh-mcp"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	exe := filepath.Join(dir, name)
	build := exec.Command("go", "build", "-o", exe, "../../cmd/arcssh-mcp")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v %s", err, out)
	}
	return exe
}
func TestMCPTransportsNoGoroutineLeak(t *testing.T) {
	noLeaks(t, func(t *testing.T) {
		h := setup(t)
		b, err := os.ReadFile(filepath.Join(h.dir, "mcp-bridge.json"))
		check(t, err)
		var ep mcpbridge.Endpoint
		check(t, json.Unmarshal(b, &ep))
		exe := buildMCP(t, t.TempDir())
		cmd := exec.Command(exe)
		env := []string{"ARCSSH_DATA_DIR=" + h.dir}
		for _, key := range []string{"SYSTEMROOT", "HOME", "PATH"} {
			if val := os.Getenv(key); val != "" {
				env = append(env, key+"="+val)
			}
		}
		cmd.Env = env
		cmd.Stdin = strings.NewReader("{\"jsonrpc\":\"2.0\",\"method\":\"initialize\",\"id\":1}\n{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n{\"jsonrpc\":\"2.0\",\"method\":\"tools/list\",\"id\":2}\n")
		out, err := cmd.Output()
		check(t, err)
		lines := bytes.Split(bytes.TrimSpace(out), []byte("\n"))
		if len(lines) != 2 || !json.Valid(lines[0]) || !bytes.Contains(lines[0], []byte("2025-03-26")) || !bytes.Contains(lines[1], []byte("arcssh_host_status")) {
			t.Fatal("invalid protocol stdout")
		}
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		check(t, err)
		port := ln.Addr().(*net.TCPAddr).Port
		check(t, ln.Close())
		p := must(h.app.GetMcpPolicy())(t)
		p.HTTP.Enabled = true
		p.HTTP.Port = port
		must(h.app.SaveMcpPolicy(p))(t)
		s := must(h.app.GetMcpStatus())(t)
		if !s.HTTPRunning {
			t.Fatal(s.HTTPError)
		}
		do := func(endpoint, key, origin, host string) int {
			t.Helper()
			req, err := http.NewRequest("POST", endpoint, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
			check(t, err)
			req.Close = true
			req.Header.Set("Authorization", "Bearer "+key)
			if origin != "" {
				req.Header.Set("Origin", origin)
			}
			if host != "" {
				req.Host = host
			}
			resp, err := http.DefaultClient.Do(req)
			check(t, err)
			_, err = io.Copy(io.Discard, resp.Body)
			check(t, err)
			check(t, resp.Body.Close())
			return resp.StatusCode
		}
		if do(s.HTTPEndpoint, s.HTTPToken, "", "") != 200 || do(s.HTTPEndpoint, s.HTTPToken, "https://foreign.invalid", "") != 403 || do(s.HTTPEndpoint, s.HTTPToken, "", "foreign.invalid") != 403 || do(s.HTTPEndpoint, ep.Token, "", "") != 401 || do(ep.URL, s.HTTPToken, "", "") != 401 {
			t.Fatal("transport isolation")
		}
		for _, name := range []string{"mcp-http-token", "mcp-bridge.json"} {
			assertPrivateFileACL(t, filepath.Join(h.dir, name))
		}
		old := s.HTTPToken
		s = must(h.app.RotateMcpHttpToken())(t)
		if do(s.HTTPEndpoint, old, "", "") != 401 || do(s.HTTPEndpoint, s.HTTPToken, "", "") != 200 {
			t.Fatal("rotation failed")
		}
		p.HTTP.Enabled = false
		must(h.app.SaveMcpPolicy(p))(t)
	})
}

func TestPiRunRPCAndAbort(t *testing.T) {
	dir := t.TempDir()
	buildMCP(t, dir)
	node, err := exec.LookPath("node")
	if err != nil && runtime.GOOS == "windows" {
		node, err = exec.LookPath("node.exe")
	}
	if err != nil {
		t.Skip("Node unavailable")
	}
	t.Setenv("PATH", filepath.Dir(node)+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Chdir(dir)
	h := setup(t)
	mock := filepath.Join(dir, "mock-acp.mjs")
	marker := filepath.Join(dir, "pids")
	script := `import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const say = (v) => process.stdout.write(JSON.stringify(v) + '\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    say({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'mock-acp' } } });
    return;
  }
  if (req.method === 'session/new') {
    say({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        sessionId: 'acp-sess-1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'demo/fixture',
            options: [{ value: 'demo/fixture', name: 'Fixture' }]
          }
        ]
      }
    });
    return;
  }
  if (req.method === 'session/set_config_option') {
    say({ jsonrpc: '2.0', id: req.id, result: {} });
    return;
  }
  if (req.method === 'session/prompt') {
    const blocks = req.params?.prompt || [];
    const text = blocks.map((b) => b.text || '').join('\n');
    if (text.endsWith('abort')) {
      const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
      fs.writeFileSync(process.env.PIDFILE, process.pid + ' ' + c.pid);
      return;
    }
    say({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one\u2028two\u2029three' } } }
    });
    say({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '! END' } } }
    });
    say({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
});
`
	check(t, os.WriteFile(mock, []byte(script), 0600))
	must(h.app.SaveAgentDriver(model.AgentDriverConfig{
		ID:       "mock-acp-driver",
		Name:     "Mock ACP",
		Protocol: "acp-stdio",
		Command:  node,
		Args:     []string{mock},
		Env:      map[string]string{"PIDFILE": marker},
		Enabled:  true,
	}))(t)
	must(h.app.SetActiveAgentDriver("mock-acp-driver"))(t)

	models := must(h.app.ListPiModels())(t)
	if len(models) != 1 || models[0].ID != "demo/fixture" {
		t.Fatal(models)
	}
	for _, prompt := range []string{"normal", "abort"} {
		id := must(h.app.StartPiRun(model.PiRunRequest{Prompt: prompt, DriverID: "mock-acp-driver"}))(t)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if prompt == "abort" {
			var pid1, pid2 int
			for ctx.Err() == nil {
				data, err := os.ReadFile(marker)
				if err == nil {
					if n, _ := fmt.Sscan(string(data), &pid1, &pid2); n == 2 {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			check(t, h.app.AbortPiRun(id))
			assertProcessesExited(t, pid1, pid2)
		}
		for {
			v := must(h.app.GetPiRun(id))(t)
			if v.Status != "running" {
				if prompt == "abort" && v.Status != "aborted" || prompt != "abort" && v.Status != "completed" || prompt == "normal" && v.Text != "one\u2028two\u2029three! END" {
					t.Fatal(v)
				}
				break
			}
			if ctx.Err() != nil {
				t.Fatal(ctx.Err())
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

func TestDesktopApprovalPinsSavedHost(t *testing.T) {
	h := setup(t)
	id := trusted(t, h)
	policy := must(h.app.GetMcpPolicy())(t)
	policy.CustomRules = []model.McpCustomRule{{Name: "interactive", Enabled: true, Pattern: "pwd", Action: "require_approval"}}
	must(h.app.SaveMcpPolicy(policy))(t)
	var ep mcpbridge.Endpoint
	b, err := os.ReadFile(filepath.Join(h.dir, "mcp-bridge.json"))
	check(t, err)
	check(t, json.Unmarshal(b, &ep))
	for _, change := range []string{"none", "host", "policy"} {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		req, err := http.NewRequestWithContext(ctx, "POST", ep.URL, strings.NewReader(fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"arcssh_exec","arguments":{"hostId":%q,"command":"pwd"}}}`, id)))
		check(t, err)
		req.Close = true
		req.Header.Set("Authorization", "Bearer "+ep.Token)
		type answer struct {
			data []byte
			err  error
		}
		received := make(chan answer, 1)
		go func() {
			resp, e := http.DefaultClient.Do(req)
			if e != nil {
				received <- answer{err: e}
				return
			}
			defer resp.Body.Close()
			out, e := io.ReadAll(resp.Body)
			received <- answer{out, e}
		}()
		var pending []model.McpApprovalRequest
		for len(pending) == 0 && ctx.Err() == nil {
			pending = must(h.app.ListPendingMcpApprovals())(t)
			if len(pending) == 0 {
				time.Sleep(5 * time.Millisecond)
			}
		}
		if len(pending) != 1 {
			cancel()
			t.Fatal("missing approval", change)
		}
		switch change {
		case "host":
			cfg := must(h.app.GetHostForEdit(id))(t)
			cfg.Auth.Password = "changed-demo-secret"
			must(h.app.SaveHost(cfg))(t)
		case "policy":
			policy.DefaultAccess = "none"
			must(h.app.SaveMcpPolicy(policy))(t)
		}
		if change == "none" {
			check(t, h.app.RespondMcpApproval(pending[0].RequestID, "once"))
		} else {
			if err := h.app.RespondMcpApproval(pending[0].RequestID, "once"); err == nil {
				t.Fatal("expected invalidated approval to reject late response", change)
			}
		}
		v := <-received
		cancel()
		check(t, v.err)
		if change == "none" {
			if !bytes.Contains(v.data, []byte(demo.Home)) {
				t.Fatal(string(v.data))
			}
		} else if !bytes.Contains(v.data, []byte("drift")) {
			t.Fatal("approval did not reject drift", string(v.data))
		}
	}
}

func TestMCPWriteRelayAndExecIntegration(t *testing.T) {
	h := setup(t)
	id := trusted(t, h)
	policy := must(h.app.GetMcpPolicy())(t)
	policy.DefaultAccess = "full"
	policy.CallConfirmation = "off"
	must(h.app.SaveMcpPolicy(policy))(t)

	var ep mcpbridge.Endpoint
	b, err := os.ReadFile(filepath.Join(h.dir, "mcp-bridge.json"))
	check(t, err)
	check(t, json.Unmarshal(b, &ep))

	call := func(tool string, args any) string {
		t.Helper()
		payload, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/call",
			"params":  map[string]any{"name": tool, "arguments": args},
		})
		check(t, err)
		req, err := http.NewRequest("POST", ep.URL, bytes.NewReader(payload))
		check(t, err)
		req.Close = true
		req.Header.Set("Authorization", "Bearer "+ep.Token)
		resp, err := http.DefaultClient.Do(req)
		check(t, err)
		defer resp.Body.Close()
		out, err := io.ReadAll(resp.Body)
		check(t, err)
		return string(out)
	}

	writeOut := call("arcssh_sftp_write", map[string]any{"hostId": id, "path": demo.Home + "/apps/mcp-test.yml", "content": "port: 10022\n"})
	if !strings.Contains(writeOut, `bytes\":12`) || strings.Contains(writeOut, `"isError":true`) {
		t.Fatal("unexpected write output:", writeOut)
	}
	readOut := call("arcssh_sftp_read", map[string]any{"hostId": id, "path": demo.Home + "/apps/mcp-test.yml"})
	if !strings.Contains(readOut, "port: 10022") || strings.Contains(readOut, `"isError":true`) {
		t.Fatal("unexpected read output:", readOut)
	}
	prefs := must(h.app.ListHosts())(t).Prefs
	prefs.MaxEditFileSizeMB = 6
	check(t, h.app.SaveAppPrefs(prefs))
	large := strings.Repeat("x", (5<<20)+1)
	file := demo.Home + "/apps/large.txt"
	if out := call("arcssh_sftp_write", map[string]any{"hostId": id, "path": file, "content": large}); !strings.Contains(out, "5242881") {
		t.Fatalf("configured MCP write failed: %.180s", out)
	}
	if out := call("arcssh_sftp_read", map[string]any{"hostId": id, "path": file}); strings.Contains(out, `"isError":true`) || !strings.Contains(out, `truncated\":true`) || !strings.Contains(out, `5242881`) {
		t.Fatalf("configured MCP read failed: %.240s", out)
	}
	prefs.MaxEditFileSizeMB = 1
	check(t, h.app.SaveAppPrefs(prefs))
	if out := call("arcssh_sftp_read", map[string]any{"hostId": id, "path": file}); !strings.Contains(out, "configured limit is 1 MiB") {
		t.Fatalf("MCP ignored updated limit: %.180s", out)
	}
	relayOut := call("arcssh_sftp_relay", map[string]any{
		"srcHostId": id, "srcPath": demo.Home + "/apps/mcp-test.yml",
		"dstHostId": id, "dstPath": demo.Home + "/logs/mcp-relayed.yml",
	})
	if !strings.Contains(relayOut, `status\":\"done`) || strings.Contains(relayOut, `"isError":true`) {
		t.Fatal("unexpected relay output:", relayOut)
	}
	execOK := call("arcssh_exec", map[string]any{"hostId": id, "command": "pwd"})
	if !strings.Contains(execOK, demo.Home) || !strings.Contains(execOK, `exitCode\":0`) {
		t.Fatal("unexpected exec ok output:", execOK)
	}
	execExit := call("arcssh_exec", map[string]any{"hostId": id, "command": "custom-exit-check"})
	if !strings.Contains(execExit, `exitCode\":127`) || !strings.Contains(execExit, "unsupported command") {
		t.Fatal("unexpected non-zero exec output:", execExit)
	}
}

func TestMCPNewToolsGuardsAndEmergencyLock(t *testing.T) {
	h := setup(t)
	id := trusted(t, h)
	cfg := must(h.app.GetHostForEdit(id))(t)
	cfg.Name = "ops-prod-node"
	cfg.IsProduction = true
	must(h.app.SaveHost(cfg))(t)

	policy := must(h.app.GetMcpPolicy())(t)
	policy.DefaultAccess = "full"
	policy.CallConfirmation = "off"
	must(h.app.SaveMcpPolicy(policy))(t)

	var ep mcpbridge.Endpoint
	b, err := os.ReadFile(filepath.Join(h.dir, "mcp-bridge.json"))
	check(t, err)
	check(t, json.Unmarshal(b, &ep))

	call := func(tool string, args any) string {
		t.Helper()
		payload, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/call",
			"params":  map[string]any{"name": tool, "arguments": args},
		})
		check(t, err)
		req, err := http.NewRequest("POST", ep.URL, bytes.NewReader(payload))
		check(t, err)
		req.Close = true
		req.Header.Set("Authorization", "Bearer "+ep.Token)
		resp, err := http.DefaultClient.Do(req)
		check(t, err)
		defer resp.Body.Close()
		out, err := io.ReadAll(resp.Body)
		check(t, err)
		return string(out)
	}

	// Write a multi-line log file, then read tail by lines and by byte range via hostName resolution.
	var sb strings.Builder
	for i := 1; i <= 20; i++ {
		fmt.Fprintf(&sb, "line-%02d: ok\n", i)
	}
	logPath := demo.Home + "/logs/tail-test.log"
	if out := call("arcssh_sftp_write", map[string]any{"hostName": "ops-prod-node", "path": logPath, "content": sb.String()}); strings.Contains(out, `"isError":true`) {
		t.Fatal("write log failed:", out)
	}
	tailOut := call("arcssh_sftp_tail", map[string]any{"hostName": "OPS-PROD-NODE", "path": logPath, "lines": 3})
	if strings.Contains(tailOut, `"isError":true`) || !strings.Contains(tailOut, "line-20") || strings.Contains(tailOut, "line-01") {
		t.Fatal("unexpected tail output:", tailOut)
	}
	rangeOut := call("arcssh_sftp_tail", map[string]any{"hostId": id, "path": logPath, "offsetBytes": 0, "maxBytes": 24})
	if strings.Contains(rangeOut, `"isError":true`) || !strings.Contains(rangeOut, "line-01") {
		t.Fatal("unexpected ranged read output:", rangeOut)
	}

	// arcssh_exec_readonly allows safe diagnostics and rejects mutations.
	roOK := call("arcssh_exec_readonly", map[string]any{"hostName": "ops-prod-node", "command": "pwd"})
	if strings.Contains(roOK, `"isError":true`) || !strings.Contains(roOK, demo.Home) {
		t.Fatal("readonly exec failed:", roOK)
	}
	roDeny := call("arcssh_exec_readonly", map[string]any{"hostName": "ops-prod-node", "command": "rm -rf /tmp/x"})
	if !strings.Contains(roDeny, `"isError":true`) {
		t.Fatal("readonly exec should reject destructive command:", roDeny)
	}

	// arcssh_open_terminal emits mcp:open-terminal event with hostId and remoteDir.
	openCh := make(chan model.McpOpenTerminalEvent, 4)
	evDir := t.TempDir()
	evApp := must(app.New(evDir, app.EmitterFunc(func(name string, value any) {
		if name == "mcp:open-terminal" {
			openCh <- value.(model.McpOpenTerminalEvent)
		}
	}), app.Dialogs{}))(t)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		check(t, app.Shutdown(ctx, evApp))
	})
	savedHost := must(evApp.SaveHost(model.HostConfig{
		Name: "term-target",
		Host: "127.0.0.1",
		Port: 2222,
		Auth: model.AuthConfig{Method: "password", Username: "ops"},
	}))(t)
	var evEP mcpbridge.Endpoint
	evBridgeBytes, err := os.ReadFile(filepath.Join(evDir, "mcp-bridge.json"))
	check(t, err)
	check(t, json.Unmarshal(evBridgeBytes, &evEP))
	openPayload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "arcssh_open_terminal",
			"arguments": map[string]any{"hostName": "term-target", "remoteDir": demo.Home + "/logs"},
		},
	})
	check(t, err)
	openReq, err := http.NewRequest("POST", evEP.URL, bytes.NewReader(openPayload))
	check(t, err)
	openReq.Header.Set("Authorization", "Bearer "+evEP.Token)
	openResp, err := http.DefaultClient.Do(openReq)
	check(t, err)
	openBody, err := io.ReadAll(openResp.Body)
	check(t, err)
	check(t, openResp.Body.Close())
	if strings.Contains(string(openBody), `"isError":true`) || !strings.Contains(string(openBody), "opened") {
		t.Fatal("open terminal failed:", string(openBody))
	}
	select {
	case ev := <-openCh:
		if ev.HostID != savedHost.ID || ev.RemoteDir != demo.Home+"/logs" {
			t.Fatalf("unexpected open-terminal event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("missing mcp:open-terminal event")
	}

	// EvaluateMcpAccess + SetMcpEmergencyReadOnly immediately cap all hosts to read.
	eff := must(h.app.EvaluateMcpAccess())(t)
	if len(eff) == 0 || eff[0].Effective != "full" || !eff[0].IsProduction {
		t.Fatalf("unexpected initial effective access: %+v", eff)
	}
	locked := must(h.app.SetMcpEmergencyReadOnly(true))(t)
	if !locked.EmergencyReadOnly {
		t.Fatal("emergency read-only did not persist")
	}
	effLocked := must(h.app.EvaluateMcpAccess())(t)
	if len(effLocked) == 0 || effLocked[0].Effective != "read" || effLocked[0].Source != "emergency_readonly" {
		t.Fatalf("expected emergency_readonly cap, got: %+v", effLocked)
	}
	if out := call("arcssh_sftp_write", map[string]any{"hostId": id, "path": logPath, "content": "blocked"}); !strings.Contains(out, `"isError":true`) {
		t.Fatal("write should be blocked under emergency read-only:", out)
	}
	must(h.app.SetMcpEmergencyReadOnly(false))(t)

	// Diagnostics and ClearMcpAudit.
	diags := must(h.app.GetMcpDiagnostics())(t)
	if len(diags) == 0 {
		t.Fatal("expected non-empty bridge diagnostics")
	}
	check(t, h.app.ClearMcpAudit())
	if entries := must(h.app.ListMcpAudit(10))(t); len(entries) != 0 {
		t.Fatalf("expected cleared audit log, got %d entries", len(entries))
	}
}

func TestBuildInfoAndUpdateCheck(t *testing.T) {
	h := setup(t)
	info := must(h.app.GetAppBuildInfo())(t)
	if info.Version == "" || info.OS != runtime.GOOS || info.Arch != runtime.GOARCH || info.DataDir != h.dir {
		t.Fatalf("unexpected build info: %+v", info)
	}

	platformKey := runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "darwin" {
		platformKey = "darwin-universal"
	} else if runtime.GOOS == "linux" {
		platformKey = "linux-" + runtime.GOARCH + "-appimage"
	}
	validHash := strings.Repeat("a", 64)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":     "9.9.9",
			"tag":         "v9.9.9",
			"pub_date":    "2026-12-13T00:00:00Z",
			"release_url": "https://example.invalid/releases/tag/v9.9.9",
			"notes":       "Cross-platform MCP upgrade",
			"platforms": map[string]any{
				platformKey: map[string]any{
					"filename": "ArcSSH-9.9.9-setup",
					"url":      "https://example.invalid/dl/ArcSSH-9.9.9",
					"sha256":   validHash,
				},
			},
		})
	}))
	defer srv.Close()

	t.Setenv("ARCSSH_UPDATE_URL", srv.URL)
	res := must(h.app.CheckForUpdates())(t)
	if !res.HasUpdate || res.LatestVersion != "9.9.9" || res.DownloadURL != "https://example.invalid/dl/ArcSSH-9.9.9" || res.SHA256 != validHash {
		t.Fatalf("unexpected update check result: %+v", res)
	}

	// Security hardening: non-HTTPS remote update endpoint rejected; malicious javascript:/http: links & invalid sha256 stripped.
	t.Setenv("ARCSSH_UPDATE_URL", "http://evil.example/latest.json")
	if _, err := h.app.CheckForUpdates(); err == nil {
		t.Fatal("expected non-HTTPS remote update endpoint to be rejected")
	}

	evilManifestSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"version":     "9.9.9",
			"release_url": "javascript:alert(1)",
			"platforms": map[string]any{
				platformKey: map[string]any{
					"url":    "http://evil.example/payload.exe",
					"sha256": "not-a-valid-sha256",
				},
			},
		})
	}))
	defer evilManifestSrv.Close()
	t.Setenv("ARCSSH_UPDATE_URL", evilManifestSrv.URL)
	sanitized := must(h.app.CheckForUpdates())(t)
	if sanitized.ReleaseURL != "" || sanitized.DownloadURL != "" || sanitized.SHA256 != "" {
		t.Fatalf("expected unsafe manifest URLs and bad SHA256 to be stripped, got %+v", sanitized)
	}
}

func TestMcpClientConfigPreviewAndSafeApply(t *testing.T) {
	fakeHome := t.TempDir()
	fakeAppData := filepath.Join(fakeHome, "AppData", "Roaming")
	fakeXDG := filepath.Join(fakeHome, ".config")
	t.Setenv("USERPROFILE", fakeHome)
	t.Setenv("HOME", fakeHome)
	t.Setenv("APPDATA", fakeAppData)
	t.Setenv("XDG_CONFIG_HOME", fakeXDG)

	h := setup(t)

	// Pre-populate Cursor JSON with another MCP server to verify non-destructive merge.
	cursorPath := filepath.Join(fakeHome, ".cursor", "mcp.json")
	check(t, os.MkdirAll(filepath.Dir(cursorPath), 0755))
	check(t, os.WriteFile(cursorPath, []byte(`{"mcpServers":{"existing":{"command":"demo"}}}`), 0600))

	// Pre-populate Codex TOML with comments and existing settings.
	codexPath := filepath.Join(fakeHome, ".codex", "config.toml")
	check(t, os.MkdirAll(filepath.Dir(codexPath), 0755))
	check(t, os.WriteFile(codexPath, []byte("# user comment\nmodel = \"o3\"\n"), 0600))

	targets := must(h.app.ListMcpClientTargets())(t)
	if len(targets) != 8 {
		t.Fatalf("expected 8 client targets, got %d", len(targets))
	}

	// Preview & apply Cursor stdio merge.
	preview := must(h.app.PreviewClientMcpConfig("cursor", "stdio"))(t)
	if !preview.Exists || !strings.Contains(preview.After, `"existing"`) || !strings.Contains(preview.After, `"arcssh"`) {
		t.Fatalf("cursor merge preview invalid: %+v", preview)
	}
	res := must(h.app.ApplyClientMcpConfig("cursor", "stdio"))(t)
	if !res.Updated || res.BackupPath == "" {
		t.Fatalf("cursor apply failed: %+v", res)
	}
	if _, err := os.Stat(res.BackupPath); err != nil {
		t.Fatalf("missing backup file %s: %v", res.BackupPath, err)
	}

	// Preview & apply VS Code HTTP (adds inputs promptString).
	vsPreview := must(h.app.PreviewClientMcpConfig("vscode", "http"))(t)
	if !strings.Contains(vsPreview.After, `"servers"`) || !strings.Contains(vsPreview.After, `arcssh-mcp-token`) {
		t.Fatalf("vscode http preview invalid: %+v", vsPreview)
	}
	must(h.app.ApplyClientMcpConfig("vscode", "http"))(t)

	// Preview & apply Codex TOML twice (preserves comments and updates idempotently).
	must(h.app.ApplyClientMcpConfig("codex", "stdio"))(t)
	must(h.app.ApplyClientMcpConfig("codex", "stdio"))(t)
	codexBytes, err := os.ReadFile(codexPath)
	check(t, err)
	codexText := string(codexBytes)
	if !strings.Contains(codexText, "# user comment") || strings.Count(codexText, "[mcp_servers.arcssh]") != 1 {
		t.Fatalf("codex TOML merge corrupt: %s", codexText)
	}

	// Corrupt JSON must fail safely without overwriting.
	claudePath := filepath.Join(fakeHome, ".claude.json")
	check(t, os.WriteFile(claudePath, []byte("{corrupt"), 0600))
	if _, err := h.app.ApplyClientMcpConfig("claude-code", "stdio"); err == nil {
		t.Fatal("expected corrupt JSON to abort safely")
	}
	stillRaw, err := os.ReadFile(claudePath)
	check(t, err)
	if string(stillRaw) != "{corrupt" {
		t.Fatal("corrupt JSON was unexpectedly overwritten")
	}
}
