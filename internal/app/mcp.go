package app

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/piagent"
	files "arcssh/internal/sftp"
	"arcssh/internal/sshclient"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

func validCleanAbsPath(target string) error {
	if err := validRemote(target); err != nil {
		return err
	}
	if !path.IsAbs(target) || path.Clean(target) != target {
		return errors.New("path must be a clean absolute path")
	}
	return nil
}

func (a *App) startMCP(dir string) error {
	engine, err := mcpcore.NewEngine(dir, a.emit)
	if err != nil {
		return err
	}
	engine.Hash = a.store.HostConfigHash
	engine.Hosts = func() []model.HostSummary { return a.store.ListHosts().Hosts }
	engine.Groups = func() []model.Group { return a.store.ListHosts().Groups }
	engine.Secrets = a.store.HostSecrets
	engine.Run = a.diagnostic
	engine.StartExec = a.startStreamingExecMCP
	engine.PseudonymizeEnabled = func() bool { return a.store.AppPrefs().McpPseudonymize }
	a.engine = engine
	b, err := mcpbridge.New(a.ctx, dir, engine, func() int { return a.store.AppPrefs().MaxEditFileSizeMB })
	if err != nil {
		return err
	}
	b.SetDataDirMode(a.dataDirMode)
	a.bridge = b
	a.pi = piagent.New(a.ctx, dir, b, a.emit)
	a.pi.ExternalPermissionHandler = a.handleExternalAgentPermission
	return nil
}

func isLikelyReadOnlyExternalTool(toolName, opKind string) bool {
	kind := strings.ToLower(strings.TrimSpace(opKind))
	if kind != "read" && kind != "search" && kind != "fetch" {
		return false
	}
	lower := strings.ToLower(strings.TrimSpace(toolName))
	for _, bad := range []string{"write", "edit", "delete", "remove", "exec", "bash", "shell", "run", "command"} {
		if strings.Contains(lower, bad) {
			return false
		}
	}
	return true
}

func parseExternalPermissionTarget(toolName string, rawInput json.RawMessage) (displayTool, hostName, cmdPreview, argsJSON string) {
	rawName := strings.TrimSpace(toolName)
	lowerName := strings.ToLower(rawName)
	argsJSON = strings.TrimSpace(string(rawInput))
	if argsJSON == "" || argsJSON == "null" {
		argsJSON = "{}"
	}

	var server, innerTool string
	previewSource := rawInput

	if lowerName == "call_mcp_tool" || lowerName == "list_resources" || lowerName == "read_resource" {
		var wrap struct {
			ServerName      string          `json:"ServerName"`
			ServerNameCamel string          `json:"serverName"`
			ServerNameSnake string          `json:"server_name"`
			Server          string          `json:"server"`
			ToolName        string          `json:"ToolName"`
			ToolNameCamel   string          `json:"toolName"`
			ToolNameSnake   string          `json:"tool_name"`
			Tool            string          `json:"tool"`
			Arguments       json.RawMessage `json:"Arguments"`
			ArgumentsCamel  json.RawMessage `json:"arguments"`
		}
		if len(rawInput) > 0 && json.Unmarshal(rawInput, &wrap) == nil {
			for _, cand := range []string{wrap.ServerName, wrap.ServerNameCamel, wrap.ServerNameSnake, wrap.Server} {
				if v := strings.TrimSpace(cand); v != "" {
					server = v
					break
				}
			}
			for _, cand := range []string{wrap.ToolName, wrap.ToolNameCamel, wrap.ToolNameSnake, wrap.Tool} {
				if v := strings.TrimSpace(cand); v != "" {
					innerTool = v
					break
				}
			}
			if len(wrap.Arguments) > 0 {
				previewSource = wrap.Arguments
			} else if len(wrap.ArgumentsCamel) > 0 {
				previewSource = wrap.ArgumentsCamel
			}
		}
		if lowerName != "call_mcp_tool" && innerTool == "" {
			innerTool = rawName
		}
	} else {
		trimmed := rawName
		if rest, ok := strings.CutPrefix(trimmed, "mcp__"); ok {
			if srv, tl, sep := strings.Cut(rest, "__"); sep && srv != "" && tl != "" {
				server = srv
				innerTool = tl
			}
		} else if srv, tl, sep := strings.Cut(trimmed, "/"); sep && srv != "" && tl != "" && !strings.Contains(srv, "\\") {
			server = srv
			innerTool = tl
		} else if srv, tl, sep := strings.Cut(trimmed, ":"); sep && len(srv) > 1 && tl != "" && !strings.Contains(srv, "\\") {
			server = srv
			innerTool = tl
		}
	}

	if server != "" {
		hostName = "外部 MCP · " + server
		if innerTool != "" {
			displayTool = server + "/" + innerTool
		} else {
			displayTool = server
		}
	} else {
		hostName = "本机 / 外部工具"
		if rawName != "" {
			displayTool = rawName
		} else {
			displayTool = "external_tool"
		}
	}

	var argsMap map[string]any
	if len(previewSource) > 0 && json.Unmarshal(previewSource, &argsMap) == nil {
		for _, key := range []string{"command", "cmd", "CommandLine", "path", "Path", "file_path", "url", "query"} {
			if val, ok := argsMap[key]; ok {
				if s, isStr := val.(string); isStr && strings.TrimSpace(s) != "" {
					cmdPreview = strings.TrimSpace(s)
					break
				}
			}
		}
	}
	if cmdPreview == "" && argsJSON != "{}" {
		var pretty any
		if json.Unmarshal([]byte(argsJSON), &pretty) == nil {
			if b, err := json.MarshalIndent(pretty, "", "  "); err == nil {
				cmdPreview = string(b)
			}
		}
	}
	return displayTool, hostName, cmdPreview, argsJSON
}

func (a *App) handleExternalAgentPermission(ctx context.Context, req piagent.ExternalPermissionRequest) (bool, error) {
	if a.AppLockGuard() != nil || a.engine == nil || a.engine.Approvals == nil {
		return false, nil
	}
	start := time.Now()
	displayTool, hostName, cmdPreview, argsJSON := parseExternalPermissionTarget(req.ToolName, req.RawInput)

	risk := "high_risk"
	riskLevel := "high"
	if isLikelyReadOnlyExternalTool(displayTool, req.Kind) {
		risk = "write"
		riskLevel = "medium"
	}

	approvalReq := model.McpApprovalRequest{
		RequestID:     uuid.NewString(),
		Tool:          displayTool,
		CallerSource:  "pi-agent-external",
		HostID:        "",
		HostName:      hostName,
		Command:       cmdPreview,
		ArgumentsJSON: argsJSON,
		Risk:          risk,
		RiskLevel:     riskLevel,
		Reasons:       []string{"AI 助手请求调用外部工具，需您确认后方可执行"},
		AllowTimed:    false,
	}

	timeoutSec := a.engine.Policy.Get().ApprovalTimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 90
	}
	decision, waitErr := a.engine.Approvals.Wait(ctx, approvalReq, timeoutSec)

	logDecision := "denied"
	approvalDecision := "denied"
	switch decision {
	case "once":
		if waitErr == nil {
			logDecision = "approved"
			approvalDecision = "once"
		}
	case "timeout":
		logDecision = "timeout"
		approvalDecision = "timeout"
	}
	errText := ""
	if waitErr != nil {
		errText = waitErr.Error()
	}
	if a.engine.Audit != nil {
		summary := displayTool
		if cmdPreview != "" {
			summary = fmt.Sprintf("%s: %s", displayTool, cmdPreview)
			if len([]rune(summary)) > 120 {
				summary = string([]rune(summary)[:120]) + "…"
			}
		}
		_ = a.engine.Audit.Append(model.McpAuditEntry{
			ID:               uuid.NewString(),
			RequestID:        approvalReq.RequestID,
			Timestamp:        start.UnixMilli(),
			CallerSource:     "pi-agent-external",
			Transport:        "pi",
			ApprovalDecision: approvalDecision,
			HostID:           "",
			HostName:         hostName,
			Tool:             displayTool,
			Summary:          summary,
			Command:          cmdPreview,
			Risk:             risk,
			Decision:         logDecision,
			DurationMs:       time.Since(start).Milliseconds(),
			Error:            errText,
		})
	}
	if waitErr != nil {
		return false, nil
	}
	if decision == "timeout" {
		return false, piagent.ErrPermissionTimeout
	}
	return decision == "once", nil
}

func (a *App) relayMCP(ctx context.Context, v mcpcore.Args) (any, error) {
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
	srcHost, err := a.store.ResolveHostForConnect(v.SrcHostID)
	if err != nil {
		return nil, err
	}
	dstHost, err := a.store.ResolveHostForConnect(v.DstHostID)
	if err != nil {
		return nil, err
	}
	sameEndpoint := srcHost.ID == dstHost.ID || (strings.EqualFold(srcHost.Host, dstHost.Host) && srcHost.Port == dstHost.Port)
	if sameEndpoint && v.SrcPath == v.DstPath {
		return nil, errors.New("source and destination paths must differ on the same endpoint")
	}
	sec := v.TimeoutSec
	if sec == 0 {
		sec = 60
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(min(300, max(1, sec)))*time.Second)
	defer cancel()

	var transferred int64
	err = a.sessions.WithBoundHost(ctx, srcHost, false, v.Binding, func(ctx context.Context, scConn *sshclient.Connection) error {
		return a.sessions.WithBoundHost(ctx, dstHost, false, v.DstBinding, func(ctx context.Context, dcConn *sshclient.Connection) error {
			stopSrc := scConn.InterruptStalled(ctx)
			defer stopSrc()
			stopDst := dcConn.InterruptStalled(ctx)
			defer stopDst()
			sc, err := sftp.NewClient(scConn.Client, files.ClientOptions()...)
			if err != nil {
				return err
			}
			defer sc.Close()
			dc, err := sftp.NewClient(dcConn.Client, files.ClientOptions()...)
			if err != nil {
				return err
			}
			defer dc.Close()
			abort := context.AfterFunc(ctx, func() {
				dc.Close()
				sc.Close()
			})
			defer abort()
			var relayErr error
			transferred, relayErr = a.files.Relay(ctx, sc, dc, sameEndpoint, v.SrcPath, v.DstPath, func(remove func(*sftp.Client) error) error {
				dc.Close()
				cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cleanCancel()
				return a.sessions.WithBoundHost(cleanCtx, dstHost, false, v.DstBinding, func(cleanCtx context.Context, c *sshclient.Connection) error {
					cleanStop := c.InterruptStalled(cleanCtx)
					defer cleanStop()
					fc, err := sftp.NewClient(c.Client, files.ClientOptions()...)
					if err != nil {
						return err
					}
					defer fc.Close()
					return remove(fc)
				})
			})
			return relayErr
		})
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

func (a *App) diagnostic(ctx context.Context, tool string, v mcpcore.Args) (any, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	if tool == "arcssh_list_services" {
		return a.store.ListMountedServices(v.HostID)
	}
	if tool == "arcssh_sftp_relay" {
		return a.relayMCP(ctx, v)
	}
	if tool == "arcssh_open_terminal" {
		if _, err := a.store.GetHostForEdit(v.HostID); err != nil {
			return nil, err
		}
		if v.RemoteDir != "" {
			if err := validCleanAbsPath(v.RemoteDir); err != nil {
				return nil, err
			}
		}
		a.emit("mcp:open-terminal", model.McpOpenTerminalEvent{
			HostID:    v.HostID,
			RemoteDir: v.RemoteDir,
		})
		return map[string]any{
			"status":    "opened",
			"hostId":    v.HostID,
			"remoteDir": v.RemoteDir,
		}, nil
	}
	h, err := a.store.ResolveHostForConnect(v.HostID)
	if err != nil {
		return nil, err
	}
	sec := v.TimeoutSec
	if sec == 0 {
		sec = a.engine.Policy.Get().DefaultExecTimeoutSec
		if sec <= 0 {
			sec = 30
		}
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(min(120, max(1, sec)))*time.Second)
	defer cancel()
	var value any
	err = a.sessions.WithBoundHost(ctx, h, false, v.Binding, func(ctx context.Context, c *sshclient.Connection) error {
		var e error
		switch tool {
		case "arcssh_host_status":
			stop := c.InterruptStalled(ctx)
			defer stop()
			var collector monitor.Collector
			value, e = collector.Collect(ctx, c.Client, "", h.Host)
		case "arcssh_exec", "arcssh_exec_readonly":
			value, e = c.Exec(ctx, v.Command)
		case "arcssh_discover_services":
			value, e = a.inspect(ctx, c, h)
		case "arcssh_sftp_list", "arcssh_sftp_read", "arcssh_sftp_tail", "arcssh_sftp_write":
			if err := validCleanAbsPath(v.Path); err != nil {
				return err
			}
			stop := c.InterruptStalled(ctx)
			defer stop()
			client, err := sftp.NewClient(c.Client, files.ClientOptions()...)
			if err != nil {
				return err
			}
			defer client.Close()
			abort := context.AfterFunc(ctx, func() { client.Close() })
			defer abort()
			switch tool {
			case "arcssh_sftp_list":
				value, e = files.List(client, v.Path, v.ShowHidden)
			case "arcssh_sftp_read":
				info, err := client.Stat(v.Path)
				if err != nil {
					return err
				}
				if !info.Mode().IsRegular() {
					return errors.New("expected regular file")
				}
				var text string
				text, e = files.ReadText(client, v.Path, a.store.AppPrefs().MaxEditFileSizeMB)
				value = text
			case "arcssh_sftp_tail":
				value, e = files.ReadTail(client, v.Path, v.Lines, v.OffsetBytes, v.MaxBytes)
			case "arcssh_sftp_write":
				if e = files.WriteText(client, v.Path, v.Content, a.store.AppPrefs().MaxEditFileSizeMB); e == nil {
					value = map[string]any{"path": v.Path, "bytes": len(v.Content)}
				}
			}
		default:
			return errors.New("unknown tool")
		}
		return e
	})
	return value, err
}
func (a *App) GetMcpPolicy() (model.McpPolicy, error) { return a.engine.Policy.Get(), nil }
func (a *App) SaveMcpPolicy(p model.McpPolicy) (model.McpPolicy, error) {
	_, done, err := a.backgroundWork()
	if err != nil {
		return p, err
	}
	defer done()
	a.mcpSettings.Lock()
	defer a.mcpSettings.Unlock()
	v, err := a.engine.Policy.Save(p)
	if err == nil {
		a.bridge.Configure(v)
		_ = a.engine.Audit.Prune(v.AuditRetentionDays, v.AuditMaxEntries)
	}
	return v, err
}
func (a *App) GetMcpStatus() (model.McpStatus, error) {
	stablePath, stableInstalled := stableMcpBinaryStatus()
	return a.bridge.Status(piagent.Binary(), stablePath, stableInstalled), nil
}
func (a *App) EvaluateMcpAccess() ([]model.McpEffectiveHostAccess, error) {
	return a.engine.EvaluateAll(false), nil
}
func (a *App) SetMcpEmergencyReadOnly(enabled bool) (model.McpPolicy, error) {
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.McpPolicy{}, err
	}
	defer done()
	a.mcpSettings.Lock()
	defer a.mcpSettings.Unlock()
	p := a.engine.Policy.Get()
	p.EmergencyReadOnly = enabled
	return a.engine.Policy.Save(p)
}

func (a *App) SetMcpPseudonymize(enabled bool) (model.AppPrefs, error) {
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.AppPrefs{}, err
	}
	defer done()
	prefs := a.store.AppPrefs()
	prefs.McpPseudonymize = enabled
	if err := a.store.SaveAppPrefs(prefs); err != nil {
		return model.AppPrefs{}, err
	}
	saved := a.store.AppPrefs()
	if a.engine != nil && a.engine.Pseudonyms != nil {
		a.engine.Pseudonyms.ResetAll()
	}
	a.emit("app:prefs-updated", saved)
	return saved, nil
}

type chunkCallbackWriter struct {
	emit func(string)
}

func (w chunkCallbackWriter) Write(p []byte) (int, error) {
	if len(p) > 0 && w.emit != nil {
		w.emit(string(p))
	}
	return len(p), nil
}

func (a *App) startStreamingExecMCP(ctx context.Context, v mcpcore.Args, onChunk func(chunk string)) (int, error) {
	if err := a.AppLockGuard(); err != nil {
		return 1, err
	}
	h, err := a.store.ResolveHostForConnect(v.HostID)
	if err != nil {
		return 1, err
	}
	exitCode := 0
	err = a.sessions.WithBoundHost(ctx, h, false, v.Binding, func(ctx context.Context, c *sshclient.Connection) error {
		stop := c.InterruptStalled(ctx)
		defer stop()
		sess, sErr := c.Client.NewSession()
		if sErr != nil {
			return sErr
		}
		defer sess.Close()
		abort := context.AfterFunc(ctx, func() {
			_ = sess.Signal(ssh.SIGTERM)
			_ = sess.Close()
		})
		defer abort()
		w := chunkCallbackWriter{emit: onChunk}
		sess.Stdout = w
		sess.Stderr = w
		runErr := sess.Run(v.Command)
		if runErr != nil {
			var ee *ssh.ExitError
			if errors.As(runErr, &ee) {
				exitCode = ee.ExitStatus()
				return nil
			}
			exitCode = 1
			return runErr
		}
		return nil
	})
	return exitCode, err
}
func (a *App) GetMcpDiagnostics() ([]string, error) {
	return a.bridge.Diagnostics(), nil
}
func (a *App) ClearMcpAudit() error {
	return a.engine.Audit.Clear()
}
func (a *App) RotateMcpHttpToken() (model.McpStatus, error) {
	if err := a.bridge.Rotate(); err != nil {
		return model.McpStatus{}, err
	}
	return a.GetMcpStatus()
}
func (a *App) ListPendingMcpApprovals() ([]model.McpApprovalRequest, error) {
	return a.engine.Approvals.ListPending(), nil
}
func (a *App) RespondMcpApproval(id, decision string) error {
	return a.McpApprove(id, decision, "")
}

// McpApprove 审批挂起的 MCP 高危操作请求；当请求设有 RequireConfirmWord 且决定放行时强制校验确认词。
func (a *App) McpApprove(id, decision, confirmWord string) error {
	cleanID := strings.TrimSpace(id)
	if cleanID == "" {
		return errors.New("审批请求 ID 不能为空")
	}
	if decision == "once" || decision == "hour" || decision == "session" {
		for _, req := range a.engine.Approvals.ListPending() {
			if req.RequestID == cleanID && strings.TrimSpace(req.RequireConfirmWord) != "" {
				if strings.TrimSpace(confirmWord) != strings.TrimSpace(req.RequireConfirmWord) {
					return errors.New("高危操作确认词不匹配，已拒绝放行")
				}
				break
			}
		}
	}
	return a.engine.Approvals.Respond(cleanID, decision)
}
func (a *App) ListMcpAudit(limit int) ([]model.McpAuditEntry, error) {
	return a.engine.Audit.List(limit)
}
func (a *App) GetPiConfig() (model.PiConfigView, error) { return a.pi.Config.Get() }
func (a *App) SavePiConfig(req model.PiConfigSaveRequest) (model.PiConfigView, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.PiConfigView{}, err
	}
	_, done, err := a.backgroundWork()
	if err != nil {
		return model.PiConfigView{}, err
	}
	defer done()
	view, err := a.pi.Config.Save(req)
	if err == nil {
		envChanged := false
		for _, m := range req.Env {
			if m.Action == "set" || m.Action == "clear" {
				envChanged = true
				break
			}
		}
		if envChanged || req.Drivers != nil {
			a.pi.InvalidateModelCache("")
		}
	}
	return view, err
}
func (a *App) CheckPiStatus() (model.PiStatus, error) {
	return a.pi.ActiveDriverStatus(), nil
}
func (a *App) ListPiModels() ([]model.PiModelInfo, error) {
	ctx, done, err := a.backgroundWork()
	if err != nil {
		return nil, err
	}
	defer done()
	return a.pi.Models(ctx)
}
func (a *App) StartPiRun(req model.PiRunRequest) (string, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", err
	}
	state := a.store.ListHosts()
	if strings.TrimSpace(req.Locale) == "" && strings.TrimSpace(state.Prefs.Language) != "" {
		req.Locale = state.Prefs.Language
	}
	return a.pi.Start(req, state.Hosts)
}
func (a *App) AbortPiRun(id string) error                  { return a.pi.Abort(id) }
func (a *App) GetPiRun(id string) (model.PiRunView, error) { return a.pi.Get(id) }

func (a *App) ListPendingAiQuestions() ([]model.AiQuestionRequest, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	return a.engine.AskUser.ListPending(), nil
}

func (a *App) RespondAiQuestion(resp model.AiQuestionResponse) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	return a.engine.AskUser.Respond(resp)
}
