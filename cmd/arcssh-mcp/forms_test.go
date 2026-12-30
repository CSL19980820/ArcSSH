package main

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"arcssh/internal/store"
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestStdioClientApproval(t *testing.T) {
	for _, online := range []bool{true, false} {
		t.Run(fmt.Sprintf("desktop=%t", online), func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("ARCSSH_DATA_DIR", dir)
			t.Setenv("ARCSSH_MCP_ALLOW_WRITES", "true")
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			var runs atomic.Int32
			if online {
				e, err := mcpcore.NewEngine(dir, nil)
				if err != nil {
					t.Fatal(err)
				}
				p := e.Policy.Get()
				p.DefaultAccess = "write"
				if _, err = e.Policy.Save(p); err != nil {
					t.Fatal(err)
				}
				e.Hosts = func() []model.HostSummary { return []model.HostSummary{{ID: "h", Name: "demo"}} }
				e.Run = func(context.Context, string, mcpcore.Args) (any, error) { runs.Add(1); return "ran-once", nil }
				bridge, err := mcpbridge.New(ctx, dir, e, func() int { return 5 })
				if err != nil {
					t.Fatal(err)
				}
				defer bridge.Close()
			} else {
				st, err := store.Open(dir)
				if err != nil {
					t.Fatal(err)
				}
				_, err = st.SaveHost(model.HostConfig{Name: "demo", Host: "127.0.0.1", Port: 2222, Auth: model.AuthConfig{Username: "demo", Method: "password"}})
				if err != nil {
					t.Fatal(err)
				}
				if err = st.Close(); err != nil {
					t.Fatal(err)
				}
				if err = os.WriteFile(filepath.Join(dir, "mcp-policy.json"), []byte(`{"version":3,"defaultAccess":"write","visibility":"all","callConfirmation":"high_risk"}`), 0600); err != nil {
					t.Fatal(err)
				}
			}
			input, writer := io.Pipe()
			output, sink := io.Pipe()
			defer writer.Close()
			defer output.Close()
			done := make(chan error, 1)
			go func() { err := runDualMode(ctx, input, sink); _ = sink.CloseWithError(err); done <- err }()
			reader := bufio.NewReader(output)
			exchange := func(line string) string {
				t.Helper()
				if _, err := io.WriteString(writer, line+"\n"); err != nil {
					t.Fatal(err)
				}
				text, err := reader.ReadString('\n')
				if err != nil {
					t.Fatal(err)
				}
				return text
			}
			init := exchange(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"elicitation":{"form":{}}}}}`)
			if !strings.Contains(init, "protocolVersion") {
				t.Fatal(init)
			}
			for i := 0; i < 2; i++ {
				req := fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":"arcssh_exec","arguments":{"hostName":"demo","command":"/opt/nacos/bin/nacosctl.sh start -m standalone"}}}`, 2+i)
				text := exchange(req)
				var form struct{ ID, Method string }
				if err := json.Unmarshal([]byte(text), &form); err != nil || form.Method != "elicitation/create" || !strings.Contains(text, "nacosctl.sh") || !strings.Contains(text, "本次会话放行同类命令") {
					t.Fatal(text)
				}
				answer := `{"action":"decline"}`
				if i == 1 {
					answer = `{"action":"accept","content":{"approval":"放行本次"}}`
					if !online {
						answer = `{"action":"accept","content":{"approval":"本次会话放行同类命令"}}`
						if err := os.WriteFile(filepath.Join(dir, "mcp-policy.json"), []byte(`{"version":3,"defaultAccess":"read","visibility":"all","callConfirmation":"high_risk"}`), 0600); err != nil {
							t.Fatal(err)
						}
					}
				}
				result := exchange(fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"result":%s}`, form.ID, answer))
				if i == 0 && !strings.Contains(result, "approval deny") || i == 1 && online && (!strings.Contains(result, "ran-once") || runs.Load() != 1) || i == 1 && !online && !strings.Contains(result, "approval drift") {
					t.Fatal(result)
				}
			}
			if online {
				const call = `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"arcssh_exec","arguments":{"hostName":"demo","command":"/opt/nacos/bin/nacosctl.sh start -m standalone"}}}`
				var form struct{ ID, Method string }
				if err := json.Unmarshal([]byte(exchange(call)), &form); err != nil || form.Method != "elicitation/create" {
					t.Fatal("one-time choice was reused")
				}
				result := exchange(fmt.Sprintf(`{"jsonrpc":"2.0","id":%q,"result":{"action":"accept","content":{"approval":"本次会话放行同类命令"}}}`, form.ID))
				if !strings.Contains(result, "ran-once") || runs.Load() != 2 {
					t.Fatal(result)
				}
				next := exchange(strings.Replace(call, " start", "  start", 1))
				if !strings.Contains(next, "ran-once") || runs.Load() != 3 {
					t.Fatal(next)
				}
			}
			_ = writer.Close()
			if err := <-done; err != nil {
				t.Fatal(err)
			}
		})
	}
}
