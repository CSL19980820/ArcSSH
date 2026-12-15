package main

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/paths"
	"arcssh/internal/service"
	files "arcssh/internal/sftp"
	"arcssh/internal/sshbridge"
	"arcssh/internal/sshclient"
	"arcssh/internal/store"
	"arcssh/internal/version"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/pkg/sftp"
)

type clientIdentity struct {
	name    string
	version string
}

func validateEndpoint(e mcpbridge.Endpoint) error {
	u, err := url.Parse(e.URL)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil || u.Path != "/mcp" || e.Token == "" {
		return errors.New("invalid desktop bridge credentials")
	}
	return nil
}

func explicitBridgeEndpoint() (mcpbridge.Endpoint, bool, error) {
	urlVal, urlSet := os.LookupEnv("ARCSSH_MCP_BRIDGE_URL")
	tokenVal, tokenSet := os.LookupEnv("ARCSSH_MCP_BRIDGE_TOKEN")
	if !urlSet && !tokenSet {
		return mcpbridge.Endpoint{}, false, nil
	}
	ep := mcpbridge.Endpoint{URL: urlVal, Token: tokenVal}
	if err := validateEndpoint(ep); err != nil {
		return ep, true, err
	}
	return ep, true, nil
}

func readBridgeFile(dir string) (mcpbridge.Endpoint, bool) {
	data, err := os.ReadFile(filepath.Join(dir, "mcp-bridge.json"))
	if err != nil {
		return mcpbridge.Endpoint{}, false
	}
	var ep mcpbridge.Endpoint
	if err := json.Unmarshal(data, &ep); err != nil {
		return mcpbridge.Endpoint{}, false
	}
	if err := validateEndpoint(ep); err != nil {
		return mcpbridge.Endpoint{}, false
	}
	return ep, true
}

func peekClientIdentity(raw []byte, cur *clientIdentity) {
	var envelope struct {
		Method string `json:"method"`
		Params struct {
			ClientInfo struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"clientInfo"`
		} `json:"params"`
	}
	if json.Unmarshal(raw, &envelope) == nil && envelope.Method == "initialize" && strings.TrimSpace(envelope.Params.ClientInfo.Name) != "" {
		cur.name = strings.TrimSpace(envelope.Params.ClientInfo.Name)
		cur.version = strings.TrimSpace(envelope.Params.ClientInfo.Version)
	}
}

func writeJSONLine(out io.Writer, data []byte) error {
	var buf bytes.Buffer
	if err := json.Compact(&buf, data); err != nil {
		return err
	}
	buf.WriteByte('\n')
	_, err := buf.WriteTo(out)
	return err
}

func writeResponseValue(out io.Writer, v any) error {
	if v == nil {
		return nil
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return writeJSONLine(out, data)
}

func forwardHTTP(client *http.Client, ep mcpbridge.Endpoint, raw []byte, id clientIdentity) (statusCode int, body []byte, transportErr error) {
	req, err := http.NewRequest("POST", ep.URL, bytes.NewReader(raw))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+ep.Token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if v, ok := os.LookupEnv("ARCSSH_MCP_ALLOW_WRITES"); ok {
		req.Header.Set("X-Arcssh-Allow-Writes", v)
	}
	if id.name != "" {
		req.Header.Set("X-Arcssh-Client-Name", id.name)
		if id.version != "" {
			req.Header.Set("X-Arcssh-Client-Version", id.version)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	data, readErr := io.ReadAll(resp.Body)
	if err := errors.Join(readErr, resp.Body.Close()); err != nil {
		return resp.StatusCode, nil, err
	}
	return resp.StatusCode, data, nil
}

// standaloneEngine runs MCP tools directly against the local ArcSSH data directory
// when the desktop app is not running. Any operation requiring desktop approval or
// UI coordination fails closed with an actionable guidance message.
type standaloneEngine struct {
	dir       string
	store     *store.Store
	engine    *mcpcore.Engine
	dialer    *sshclient.Dialer
	files     *files.Service
	collector service.Collector
}

func newStandaloneEngine(dir string) (*standaloneEngine, error) {
	ro, err := store.OpenReadOnly(dir)
	if err != nil {
		return nil, err
	}
	eng, err := mcpcore.NewReadOnlyEngine(dir)
	if err != nil {
		return nil, err
	}
	noopEmit := func(string, any) {}
	keys := sshclient.NewKnownHosts(dir, noopEmit)
	se := &standaloneEngine{
		dir:    dir,
		store:  ro,
		engine: eng,
		dialer: &sshclient.Dialer{Store: ro, Keys: keys},
		files:  files.New(noopEmit),
	}
	eng.Hash = ro.HostConfigHash
	eng.Hosts = func() []model.HostSummary { return ro.ListHosts().Hosts }
	eng.Groups = func() []model.Group { return ro.ListHosts().Groups }
	eng.Secrets = ro.HostSecrets
	eng.ApprovalHandler = func(ctx context.Context, req model.McpApprovalRequest, timeoutSec int) (string, error) {
		return "", errors.New("APPROVAL_DESKTOP_REQUIRED: 该操作需要人工确认，请先启动 ArcSSH 桌面端后重试")
	}
	eng.Run = se.runTool
	return se, nil
}

func (s *standaloneEngine) handle(ctx context.Context, raw []byte, id clientIdentity) any {
	if err := s.store.ReloadReadOnly(); err != nil {
		return unavailableBackend{dir: s.dir, reason: fmt.Sprintf("重新加载主机配置失败: %v", err)}.handle(raw)
	}
	if err := s.engine.Policy.Reload(); err != nil {
		return unavailableBackend{dir: s.dir, reason: fmt.Sprintf("重新加载 MCP 策略失败: %v", err)}.handle(raw)
	}
	caller := mcpcore.Caller{
		Source:        "external-mcp",
		Transport:     "stdio",
		ClientName:    id.name,
		ClientVersion: id.version,
	}
	if v, ok := os.LookupEnv("ARCSSH_MCP_ALLOW_WRITES"); ok && !mcpcore.AllowsWrites(v) {
		caller.ReadOnly = true
	}
	return s.engine.Handle(ctx, caller, raw)
}

func validCleanAbsPath(target string) error {
	if target == "" || strings.ContainsRune(target, 0) || !path.IsAbs(target) || path.Clean(target) != target {
		return errors.New("path must be a clean absolute path")
	}
	return nil
}

func (s *standaloneEngine) connectVerified(ctx context.Context, hostID, expectedBinding string) (*sshclient.Connection, model.HostConfig, error) {
	if expectedBinding != "" {
		cur, err := s.store.HostConfigHash(hostID)
		if err != nil {
			return nil, model.HostConfig{}, err
		}
		if cur != expectedBinding {
			return nil, model.HostConfig{}, errors.New("approval drift: host configuration changed")
		}
	}
	h, err := s.store.GetHostForEdit(hostID)
	if err != nil {
		return nil, model.HostConfig{}, err
	}
	conn, err := s.dialer.Connect(ctx, h, false, false)
	if err != nil {
		return nil, model.HostConfig{}, err
	}
	return conn, h, nil
}

func (s *standaloneEngine) runTool(ctx context.Context, tool string, v mcpcore.Args) (any, error) {
	switch tool {
	case "arcssh_list_services":
		return s.store.ListMountedServices(v.HostID)
	case "arcssh_open_terminal":
		return nil, errors.New("DESKTOP_REQUIRED: 打开桌面终端需要运行中的 ArcSSH 桌面端，请先启动 ArcSSH 后重试")
	case "arcssh_sftp_relay":
		return s.relay(ctx, v)
	}

	sec := v.TimeoutSec
	if sec == 0 {
		sec = s.engine.Policy.Get().DefaultExecTimeoutSec
		if sec <= 0 {
			sec = 30
		}
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(min(120, max(1, sec)))*time.Second)
	defer cancel()

	conn, h, err := s.connectVerified(ctx, v.HostID, v.Binding)
	if err != nil {
		return nil, err
	}
	defer conn.Close()

	switch tool {
	case "arcssh_host_status":
		stop := conn.InterruptStalled(ctx)
		defer stop()
		var collector monitor.Collector
		return collector.Collect(ctx, conn.Client, "", h.Host)
	case "arcssh_exec", "arcssh_exec_readonly":
		return conn.Exec(ctx, v.Command)
	case "arcssh_discover_services":
		discoverCtx, discoverCancel := context.WithTimeout(ctx, time.Duration(max(1000, h.Prefs.TimeoutMs))*time.Millisecond)
		defer discoverCancel()
		data, err := conn.Output(discoverCtx, service.Command)
		if err != nil {
			return nil, err
		}
		return s.collector.Parse(h.ID, h.Name, string(data))
	case "arcssh_sftp_list", "arcssh_sftp_read", "arcssh_sftp_tail", "arcssh_sftp_write":
		if err := validCleanAbsPath(v.Path); err != nil {
			return nil, err
		}
		stop := conn.InterruptStalled(ctx)
		defer stop()
		client, err := sftp.NewClient(conn.Client, files.ClientOptions()...)
		if err != nil {
			return nil, err
		}
		defer client.Close()
		abort := context.AfterFunc(ctx, func() { client.Close() })
		defer abort()
		switch tool {
		case "arcssh_sftp_list":
			return files.List(client, v.Path, v.ShowHidden)
		case "arcssh_sftp_read":
			info, err := client.Stat(v.Path)
			if err != nil {
				return nil, err
			}
			if !info.Mode().IsRegular() {
				return nil, errors.New("expected regular file")
			}
			return files.ReadText(client, v.Path, s.store.AppPrefs().MaxEditFileSizeMB)
		case "arcssh_sftp_tail":
			return files.ReadTail(client, v.Path, v.Lines, v.OffsetBytes, v.MaxBytes)
		case "arcssh_sftp_write":
			if err := files.WriteText(client, v.Path, v.Content, s.store.AppPrefs().MaxEditFileSizeMB); err != nil {
				return nil, err
			}
			return map[string]any{"path": v.Path, "bytes": len(v.Content)}, nil
		}
	}
	return nil, errors.New("unknown tool")
}

func (s *standaloneEngine) relay(ctx context.Context, v mcpcore.Args) (any, error) {
	if err := validCleanAbsPath(v.SrcPath); err != nil {
		return nil, err
	}
	if err := validCleanAbsPath(v.DstPath); err != nil {
		return nil, err
	}
	base := path.Base(v.DstPath)
	if base == "." || base == ".." || base == "/" {
		return nil, errors.New("destination must name a file or directory")
	}
	sec := v.TimeoutSec
	if sec == 0 {
		sec = 60
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(min(300, max(1, sec)))*time.Second)
	defer cancel()

	srcConn, srcHost, err := s.connectVerified(ctx, v.SrcHostID, v.Binding)
	if err != nil {
		return nil, err
	}
	defer srcConn.Close()
	dstConn, dstHost, err := s.connectVerified(ctx, v.DstHostID, v.DstBinding)
	if err != nil {
		return nil, err
	}
	defer dstConn.Close()

	sameEndpoint := srcHost.ID == dstHost.ID || (strings.EqualFold(srcHost.Host, dstHost.Host) && srcHost.Port == dstHost.Port)
	if sameEndpoint && v.SrcPath == v.DstPath {
		return nil, errors.New("source and destination paths must differ on the same endpoint")
	}
	stopSrc := srcConn.InterruptStalled(ctx)
	defer stopSrc()
	stopDst := dstConn.InterruptStalled(ctx)
	defer stopDst()

	sc, err := sftp.NewClient(srcConn.Client, files.ClientOptions()...)
	if err != nil {
		return nil, err
	}
	defer sc.Close()
	dc, err := sftp.NewClient(dstConn.Client, files.ClientOptions()...)
	if err != nil {
		return nil, err
	}
	defer dc.Close()
	abort := context.AfterFunc(ctx, func() {
		dc.Close()
		sc.Close()
	})
	defer abort()

	transferred, err := s.files.Relay(ctx, sc, dc, sameEndpoint, v.SrcPath, v.DstPath, func(remove func(*sftp.Client) error) error {
		dc.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cleanCancel()
		c, _, err := s.connectVerified(cleanCtx, v.DstHostID, v.DstBinding)
		if err != nil {
			return err
		}
		defer c.Close()
		cleanStop := c.InterruptStalled(cleanCtx)
		defer cleanStop()
		fc, err := sftp.NewClient(c.Client, files.ClientOptions()...)
		if err != nil {
			return err
		}
		defer fc.Close()
		return remove(fc)
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"srcHostId": v.SrcHostID,
		"srcPath":   v.SrcPath,
		"dstHostId": v.DstHostID,
		"dstPath":   v.DstPath,
		"bytes":     transferred,
		"status":    "done",
	}, nil
}

// unavailableBackend keeps the JSON-RPC stdio transport alive when initialization
// fails, returning actionable diagnostics on tools/call instead of crashing with EOF.
type unavailableBackend struct {
	dir    string
	reason string
}

func (u unavailableBackend) handle(raw []byte) any {
	raw = bytes.TrimSpace(raw)
	if !json.Valid(raw) {
		return map[string]any{"jsonrpc": "2.0", "id": nil, "error": map[string]any{"code": -32700, "message": "Parse error"}}
	}
	if raw[0] == '[' {
		var batch []json.RawMessage
		_ = json.Unmarshal(raw, &batch)
		if len(batch) == 0 {
			return map[string]any{"jsonrpc": "2.0", "id": nil, "error": map[string]any{"code": -32600, "message": "Empty batch"}}
		}
		var out []any
		for _, item := range batch {
			if v := u.one(item); v != nil {
				out = append(out, v)
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	}
	return u.one(raw)
}

func (u unavailableBackend) diagnosticText() string {
	dirInfo := u.dir
	if dirInfo == "" {
		dirInfo = "<未解析>"
	}
	return fmt.Sprintf(
		"ARCSSH_MCP_UNAVAILABLE: ArcSSH MCP 后端暂时不可用。\n原因: %s\n数据目录: %s\n修复建议: 请确认 ArcSSH 数据目录与配置文件可读、系统凭据库已解锁，或启动 ArcSSH 桌面端后重试。",
		u.reason, dirInfo,
	)
}

func (u unavailableBackend) one(raw []byte) any {
	var req struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(raw, &req); err != nil || req.JSONRPC != "2.0" || req.Method == "" {
		return map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32600, "message": "Invalid Request"}}
	}
	if len(req.ID) == 0 {
		return nil
	}
	ok := func(result any) any {
		return map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result}
	}
	switch req.Method {
	case "initialize":
		proto := "2025-03-26"
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		if json.Unmarshal(req.Params, &p) == nil && p.ProtocolVersion == "2025-11-25" {
			proto = "2025-11-25"
		}
		return ok(map[string]any{
			"protocolVersion": proto,
			"capabilities": map[string]any{
				"tools":     map[string]any{"listChanged": false},
				"resources": map[string]any{"listChanged": false, "subscribe": false},
			},
			"serverInfo": map[string]any{"name": "arcssh", "version": version.Version},
		})
	case "ping":
		return ok(map[string]any{})
	case "tools/list":
		tools := make([]map[string]any, 0, len(mcpcore.Tools))
		for _, name := range mcpcore.Tools {
			tools = append(tools, map[string]any{
				"name":        name,
				"description": name + " (ArcSSH MCP backend currently unavailable; invoke for diagnostics)",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			})
		}
		return ok(map[string]any{"tools": tools})
	case "resources/list":
		return ok(map[string]any{"resources": []any{}})
	case "resources/templates/list":
		return ok(map[string]any{"resourceTemplates": []any{}})
	case "tools/call":
		return ok(map[string]any{
			"isError": true,
			"content": []map[string]any{{"type": "text", "text": u.diagnosticText()}},
		})
	case "resources/read":
		return map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32000, "message": u.diagnosticText()}}
	default:
		return map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32601, "message": "Method not found"}}
	}
}

func runExplicitBridge(ep mcpbridge.Endpoint, in io.Reader, out io.Writer) error {
	tr := &http.Transport{
		DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Transport:     tr,
		Timeout:       12 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	scan := bufio.NewScanner(in)
	scan.Buffer(make([]byte, 8192), model.EditRequestBytes(model.MaxEditFileSizeMB))
	var id clientIdentity
	for scan.Scan() {
		line := bytes.TrimSpace(scan.Bytes())
		if len(line) == 0 {
			continue
		}
		peekClientIdentity(line, &id)
		status, data, err := forwardHTTP(client, ep, line, id)
		if err != nil {
			return err
		}
		switch status {
		case 202:
			continue
		case 200:
			if err := writeJSONLine(out, data); err != nil {
				return err
			}
		default:
			return fmt.Errorf("desktop MCP bridge returned HTTP %d", status)
		}
	}
	return scan.Err()
}

func runDualMode(in io.Reader, out io.Writer) error {
	var (
		dataDir   string
		initErr   error
		stand     *standaloneEngine
		standInit bool
	)
	res, err := paths.ResolveDataDir()
	if err != nil {
		initErr = err
	} else {
		dataDir = res.Dir
	}

	tr := &http.Transport{
		DialContext: (&net.Dialer{Timeout: 800 * time.Millisecond}).DialContext,
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Transport:     tr,
		Timeout:       12 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}

	ensureStandalone := func() (*standaloneEngine, error) {
		if initErr != nil {
			return nil, initErr
		}
		if standInit {
			return stand, initErr
		}
		standInit = true
		stand, initErr = newStandaloneEngine(dataDir)
		return stand, initErr
	}

	scan := bufio.NewScanner(in)
	scan.Buffer(make([]byte, 8192), model.EditRequestBytes(model.MaxEditFileSizeMB))
	var id clientIdentity
	for scan.Scan() {
		line := bytes.TrimSpace(scan.Bytes())
		if len(line) == 0 {
			continue
		}
		peekClientIdentity(line, &id)

		// Online-first: if the desktop app bridge is running, forward to share live
		// session pools, interactive approval popups, and desktop UI tools.
		if dataDir != "" {
			if ep, ok := readBridgeFile(dataDir); ok {
				status, data, err := forwardHTTP(client, ep, line, id)
				if err == nil {
					switch status {
					case 202:
						continue
					case 200:
						if err := writeJSONLine(out, data); err != nil {
							return err
						}
						continue
					default:
						// Non-connection HTTP status from a live bridge: surface as JSON-RPC error instead of crashing.
						resp := unavailableBackend{
							dir:    dataDir,
							reason: fmt.Sprintf("桌面端 MCP 桥返回异常状态 HTTP %d", status),
						}.handle(line)
						if err := writeResponseValue(out, resp); err != nil {
							return err
						}
						continue
					}
				}
				// Connection failed (e.g. desktop exited leaving stale bridge file): fall through to offline standalone engine.
			}
		}

		// Offline standalone mode: read vault/policy directly without desktop app running.
		eng, err := ensureStandalone()
		var resp any
		if err != nil {
			resp = unavailableBackend{dir: dataDir, reason: err.Error()}.handle(line)
		} else {
			resp = eng.handle(context.Background(), line, id)
		}
		if err := writeResponseValue(out, resp); err != nil {
			return err
		}
	}
	return scan.Err()
}

func run(in io.Reader, out io.Writer) error {
	if ep, explicit, err := explicitBridgeEndpoint(); explicit {
		if err != nil {
			return err
		}
		return runExplicitBridge(ep, in, out)
	}
	return runDualMode(in, out)
}

func runProxySubcommand(args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 || strings.TrimSpace(args[0]) == "" {
		return errors.New("usage: arcssh-mcp proxy <alias>.arcssh")
	}
	res, err := paths.ResolveDataDir()
	if err != nil {
		return err
	}
	return sshbridge.RunProxy(res.Dir, args[0], in, out)
}

func main() {
	// Ultra-fast (<8ms) OpenSSH ProxyCommand fast-path: skip vault/MCP initialization completely.
	if len(os.Args) >= 2 && os.Args[1] == "proxy" {
		if err := runProxySubcommand(os.Args[2:], os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
