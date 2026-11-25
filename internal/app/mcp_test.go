package app_test

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/model"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"golang.org/x/sys/windows"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func buildMCP(t *testing.T, dir string) string {
	t.Helper()
	exe := filepath.Join(dir, "arcssh-mcp.exe")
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
		cmd.Env = []string{"SYSTEMROOT=" + os.Getenv("SYSTEMROOT"), "ARCSSH_DATA_DIR=" + h.dir}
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
		p.HTTPEnabled = true
		p.HTTPPort = port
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
			sd, err := windows.GetNamedSecurityInfo(filepath.Join(h.dir, name), windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
			check(t, err)
			acl, _, err := sd.DACL()
			check(t, err)
			if acl == nil || acl.AceCount != 1 || !strings.Contains(sd.String(), "D:P") {
				t.Fatal("unprotected descriptor", sd.String())
			}
		}
		old := s.HTTPToken
		s = must(h.app.RotateMcpHttpToken())(t)
		if do(s.HTTPEndpoint, old, "", "") != 401 || do(s.HTTPEndpoint, s.HTTPToken, "", "") != 200 {
			t.Fatal("rotation failed")
		}
		p.HTTPEnabled = false
		must(h.app.SaveMcpPolicy(p))(t)
	})
}

func TestPiRunRPCAndAbort(t *testing.T) {
	dir := t.TempDir()
	buildMCP(t, dir)
	node, err := exec.LookPath("node.exe")
	if err != nil {
		t.Skip("Node unavailable")
	}
	t.Setenv("PATH", filepath.Dir(node)+";"+os.Getenv("PATH"))
	t.Chdir(dir)
	h := setup(t)
	mock := filepath.Join(dir, "mock.mjs")
	marker := filepath.Join(dir, "pids")
	script := `import fs from 'node:fs';import { spawn } from 'node:child_process';
 if(process.env.ARCSSH_PI_BRIDGE_READY_FILE)fs.writeFileSync(process.env.ARCSSH_PI_BRIDGE_READY_FILE,'ready');
 process.stdin.once('data',data=>{let req=JSON.parse(data.toString());
 const say=v=>process.stdout.write(JSON.stringify(v)+'\n');
 if(req.type==='get_available_models'){say({type:'response',command:req.type,success:true,data:{models:[{id:'fixture',provider:'demo',name:'Fixture'}]}});return}
 if(req.message.endsWith('abort')){let c=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);fs.writeFileSync(process.env.PIDFILE,process.pid+' '+c.pid);return}
 if(req.message.endsWith('handled')){say({type:'response',command:'prompt',success:true,data:{disposition:'handled'}});return}
 say({type:'response',command:'prompt',success:true,data:{disposition:'started'}});
 say({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'one\u2028two\u2029three'}});say({type:'agent_end'});say({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'!'}});say({type:'message_update',assistantMessageEvent:{type:'text_end',contentIndex:0,content:'!'}});say({type:'message_update',assistantMessageEvent:{type:'text_end',contentIndex:1,content:' END'}});say({type:'agent_settled'})});
 `
	check(t, os.WriteFile(mock, []byte(script), 0600))
	must(h.app.SavePiConfig(model.PiConfigSaveRequest{CLIPath: mock, Env: []model.PiEnvMutation{{Key: "PIDFILE", Action: "set", Value: marker}}}))(t)
	models := must(h.app.ListPiModels())(t)
	if len(models) != 1 || models[0].ID != "demo/fixture" {
		t.Fatal(models)
	}
	for _, prompt := range []string{"normal", "handled", "abort"} {
		id := must(h.app.StartPiRun(model.PiRunRequest{Prompt: prompt}))(t)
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
			var hs []windows.Handle
			for _, pid := range []int{pid1, pid2} {
				handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
				check(t, err)
				hs = append(hs, handle)
				defer windows.CloseHandle(handle)
			}
			check(t, h.app.AbortPiRun(id))
			for _, handle := range hs {
				v, err := windows.WaitForSingleObject(handle, 3000)
				check(t, err)
				if v != windows.WAIT_OBJECT_0 {
					t.Fatal("orphan after abort")
				}
			}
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
		check(t, h.app.RespondMcpApproval(pending[0].RequestID, "once"))
		v := <-received
		cancel()
		check(t, v.err)
		if change == "none" {
			if !bytes.Contains(v.data, []byte("/home/qizhi/workdir")) {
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
	policy.ConfirmPolicy = "off"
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

	writeOut := call("arcssh_sftp_write", map[string]any{"hostId": id, "path": "/home/qizhi/workdir/apps/mcp-test.yml", "content": "port: 10022\n"})
	if !strings.Contains(writeOut, `bytes\":12`) || strings.Contains(writeOut, `"isError":true`) {
		t.Fatal("unexpected write output:", writeOut)
	}
	readOut := call("arcssh_sftp_read", map[string]any{"hostId": id, "path": "/home/qizhi/workdir/apps/mcp-test.yml"})
	if !strings.Contains(readOut, "port: 10022") || strings.Contains(readOut, `"isError":true`) {
		t.Fatal("unexpected read output:", readOut)
	}
	prefs := must(h.app.ListHosts())(t).Prefs
	prefs.MaxEditFileSizeMB = 6
	check(t, h.app.SaveAppPrefs(prefs))
	large := strings.Repeat("x", (5<<20)+1)
	file := "/home/qizhi/workdir/apps/large.txt"
	if out := call("arcssh_sftp_write", map[string]any{"hostId": id, "path": file, "content": large}); !strings.Contains(out, "5242881") {
		t.Fatalf("configured MCP write failed: %.180s", out)
	}
	if out := call("arcssh_sftp_read", map[string]any{"hostId": id, "path": file}); !strings.Contains(out, large) {
		t.Fatalf("configured MCP read failed: %.180s", out)
	}
	prefs.MaxEditFileSizeMB = 1
	check(t, h.app.SaveAppPrefs(prefs))
	if out := call("arcssh_sftp_read", map[string]any{"hostId": id, "path": file}); !strings.Contains(out, "configured limit is 1 MiB") {
		t.Fatalf("MCP ignored updated limit: %.180s", out)
	}
	relayOut := call("arcssh_sftp_relay", map[string]any{
		"srcHostId": id, "srcPath": "/home/qizhi/workdir/apps/mcp-test.yml",
		"dstHostId": id, "dstPath": "/home/qizhi/workdir/logs/mcp-relayed.yml",
	})
	if !strings.Contains(relayOut, `status\":\"done`) || strings.Contains(relayOut, `"isError":true`) {
		t.Fatal("unexpected relay output:", relayOut)
	}
	execOK := call("arcssh_exec", map[string]any{"hostId": id, "command": "pwd"})
	if !strings.Contains(execOK, "/home/qizhi/workdir") || !strings.Contains(execOK, `exitCode\":0`) {
		t.Fatal("unexpected exec ok output:", execOK)
	}
	execExit := call("arcssh_exec", map[string]any{"hostId": id, "command": "custom-exit-check"})
	if !strings.Contains(execExit, `exitCode\":127`) || !strings.Contains(execExit, "unsupported command") {
		t.Fatal("unexpected non-zero exec output:", execExit)
	}
}
