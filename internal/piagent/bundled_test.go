package piagent

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"bufio"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestBundledPiRegistersMCP(t *testing.T) {
	status, err := Resolve("")
	if err != nil {
		t.Fatal(err)
	}
	if !status.Available || status.Source != "bundled" {
		t.Skip("bundled Pi not installed")
	}
	dir := t.TempDir()
	exe := filepath.Join(dir, mcpBinaryName())
	build := exec.Command("go", "build", "-o", exe, "../../cmd/arcssh-mcp")
	if data, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, data)
	}
	epEngine, err := mcpcore.NewEngine(dir, func(string, any) {})
	if err != nil {
		t.Fatal(err)
	}
	epEngine.Hosts = func() []model.HostSummary { return nil }
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	bridge, err := mcpbridge.New(ctx, dir, epEngine, func() int { return 5 })
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()
	ep, revoke, err := bridge.RegisterPiRunToken(nil, false)
	if err != nil {
		t.Fatal(err)
	}
	defer revoke()
	ext := filepath.Join(dir, "extension.mjs")
	if err = os.WriteFile(ext, extension, 0600); err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(dir, "ready")
	env := []string{
		"SYSTEMROOT=" + os.Getenv("SYSTEMROOT"),
		"COMSPEC=" + os.Getenv("COMSPEC"),
		"PATH=" + os.Getenv("PATH"),
		"TEMP=" + dir,
		"TMP=" + dir,
		"TMPDIR=" + dir,
		"HOME=" + dir,
		"USERPROFILE=" + dir,
		"PI_OFFLINE=1",
		"PI_CODING_AGENT_DIR=" + filepath.Join(dir, "agent"),
		"ARCSSH_PI_ENABLED_TOOLS=[\"arcssh_list_hosts\"]",
		"ARCSSH_PI_BRIDGE_READY_FILE=" + ready,
		"ARCSSH_PI_MCP_PROGRAM=" + exe,
		"ARCSSH_MCP_BRIDGE_URL=" + ep.URL,
		"ARCSSH_MCP_BRIDGE_TOKEN=" + ep.Token,
	}
	p, err := startProcess(ctx, status.NodePath, []string{status.ResolvedPath, "--mode", "rpc", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-builtin-tools", "--no-approve", "-e", ext}, env, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	for !file(ready) {
		select {
		case <-p.done:
			t.Fatalf("bundled CLI exited before extension registration: %v", p.err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(25 * time.Millisecond):
		}
	}
	if _, err = p.in.Write([]byte("{\"type\":\"get_state\"}\n")); err != nil {
		t.Fatal(err)
	}
	rd := bufio.NewReader(p.out)
	for {
		b, err := rd.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var rec wire
		if err = json.Unmarshal(b, &rec); err != nil {
			t.Fatal(err)
		}
		if rec.Command == "get_state" {
			if !rec.Success {
				t.Fatal("get_state rejected")
			}
			break
		}
	}
}
