package piagent

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/model"
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"time"
)

type acpEnvEntry struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type acpMcpServer struct {
	Name    string        `json:"name"`
	Command string        `json:"command"`
	Args    []string      `json:"args"`
	Env     []acpEnvEntry `json:"env,omitempty"`
}

type acpWireMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

func jsonIDEquals(raw json.RawMessage, target int) bool {
	if len(raw) == 0 {
		return false
	}
	var n int
	if err := json.Unmarshal(raw, &n); err == nil {
		return n == target
	}
	return false
}

func extractACPText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var obj struct {
		Text  string `json:"text"`
		Delta string `json:"delta"`
	}
	if err := json.Unmarshal(raw, &obj); err == nil {
		if obj.Text != "" {
			return obj.Text
		}
		if obj.Delta != "" {
			return obj.Delta
		}
	}
	var arr []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &arr); err == nil && len(arr) > 0 {
		var b strings.Builder
		for _, item := range arr {
			if item.Text != "" {
				b.WriteString(item.Text)
			}
		}
		return b.String()
	}
	return ""
}

type acpSelectChoice struct {
	Value       string
	Name        string
	Description string
	Group       string
}

type acpConfigOption struct {
	ID           string
	ConfigID     string
	Category     string
	Name         string
	CurrentValue string
	Options      []acpSelectChoice
}

func (o acpConfigOption) keyID() string {
	if o.ConfigID != "" {
		return o.ConfigID
	}
	return o.ID
}

type acpSessionMeta struct {
	SessionID        string
	ModelConfigID    string
	CurrentModel     string
	Models           []model.PiModelInfo
	HasLegacyModels  bool
	ThinkingConfigID string
	ThinkingLevels   []string
}

func flattenACPChoices(raw json.RawMessage, groupName string) []acpSelectChoice {
	if len(raw) == 0 {
		return nil
	}
	var entries []struct {
		Value       string          `json:"value"`
		Name        string          `json:"name"`
		Description string          `json:"description"`
		Group       string          `json:"group"`
		Options     json.RawMessage `json:"options"`
	}
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil
	}
	var out []acpSelectChoice
	for _, item := range entries {
		if len(item.Options) > 0 {
			g := item.Group
			if g == "" {
				g = item.Name
			}
			out = append(out, flattenACPChoices(item.Options, g)...)
			continue
		}
		val := strings.TrimSpace(item.Value)
		if val == "" {
			continue
		}
		name := strings.TrimSpace(item.Name)
		if name == "" {
			name = val
		}
		out = append(out, acpSelectChoice{
			Value:       val,
			Name:        name,
			Description: strings.TrimSpace(item.Description),
			Group:       groupName,
		})
	}
	return out
}

func parseACPSessionNewResult(raw json.RawMessage) acpSessionMeta {
	meta := acpSessionMeta{}
	var payload struct {
		SessionID     string `json:"sessionId"`
		ConfigOptions []struct {
			ID           string          `json:"id"`
			ConfigID     string          `json:"configId"`
			Category     string          `json:"category"`
			Name         string          `json:"name"`
			Type         string          `json:"type"`
			CurrentValue string          `json:"currentValue"`
			Options      json.RawMessage `json:"options"`
		} `json:"configOptions"`
		Models *struct {
			CurrentModelID  string `json:"currentModelId"`
			AvailableModels []struct {
				ModelID     string `json:"modelId"`
				ID          string `json:"id"`
				Name        string `json:"name"`
				Description string `json:"description"`
			} `json:"availableModels"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return meta
	}
	meta.SessionID = strings.TrimSpace(payload.SessionID)
	seenModels := map[string]bool{}

	for _, rawOpt := range payload.ConfigOptions {
		opt := acpConfigOption{
			ID:           strings.TrimSpace(rawOpt.ID),
			ConfigID:     strings.TrimSpace(rawOpt.ConfigID),
			Category:     strings.ToLower(strings.TrimSpace(rawOpt.Category)),
			Name:         strings.TrimSpace(rawOpt.Name),
			CurrentValue: strings.TrimSpace(rawOpt.CurrentValue),
			Options:      flattenACPChoices(rawOpt.Options, ""),
		}
		key := strings.ToLower(opt.keyID())
		if opt.Category == "model" || key == "model" {
			meta.ModelConfigID = opt.keyID()
			if meta.CurrentModel == "" && opt.CurrentValue != "" {
				meta.CurrentModel = opt.CurrentValue
			}
			for _, ch := range opt.Options {
				if seenModels[ch.Value] {
					continue
				}
				seenModels[ch.Value] = true
				provider := ch.Group
				if provider == "" {
					if p, _, ok := strings.Cut(ch.Value, "/"); ok {
						provider = p
					}
				}
				meta.Models = append(meta.Models, model.PiModelInfo{
					ID:          ch.Value,
					DisplayName: ch.Name,
					Provider:    provider,
				})
			}
		} else if opt.Category == "thought_level" || key == "thought_level" || key == "reasoning_effort" || key == "thinking" {
			meta.ThinkingConfigID = opt.keyID()
			for _, ch := range opt.Options {
				meta.ThinkingLevels = append(meta.ThinkingLevels, ch.Value)
			}
		}
	}

	if payload.Models != nil {
		meta.HasLegacyModels = true
		if meta.CurrentModel == "" {
			meta.CurrentModel = strings.TrimSpace(payload.Models.CurrentModelID)
		}
		for _, m := range payload.Models.AvailableModels {
			id := strings.TrimSpace(m.ModelID)
			if id == "" {
				id = strings.TrimSpace(m.ID)
			}
			if id == "" || seenModels[id] {
				continue
			}
			seenModels[id] = true
			display := strings.TrimSpace(m.Name)
			if display == "" {
				display = id
			}
			provider := ""
			if p, _, ok := strings.Cut(id, "/"); ok {
				provider = p
			}
			meta.Models = append(meta.Models, model.PiModelInfo{
				ID:          id,
				DisplayName: display,
				Provider:    provider,
			})
		}
	}

	if len(meta.ThinkingLevels) > 0 {
		for i := range meta.Models {
			if len(meta.Models[i].ThinkingLevels) == 0 {
				meta.Models[i].ThinkingLevels = slices.Clone(meta.ThinkingLevels)
			}
		}
	}

	return meta
}

func isAuthRequiredMessage(code int, msg string) bool {
	if code == -32000 {
		return true
	}
	lower := strings.ToLower(msg)
	return strings.Contains(lower, "authentication required") ||
		strings.Contains(lower, "not authenticated") ||
		strings.Contains(lower, "unauthorized") ||
		strings.Contains(lower, "please login") ||
		strings.Contains(lower, "please sign in")
}

func formatACPExitError(p *process, fallback string, driver storedDriver) error {
	exitErr := p.waitExitError()
	stderr := p.stderrSummary()
	parts := []string{fallback}
	if exitErr != nil {
		parts = append(parts, exitErr.Error())
	}
	if stderr != "" {
		parts = append(parts, stderr)
	}
	if spec, ok := lookupSpecByDriver(driver); ok && isAuthRequiredMessage(0, stderr) && spec.loginCmd != "" {
		parts = append(parts, fmt.Sprintf("请先在本地终端执行 `%s` 完成登录", spec.loginCmd))
	}
	return errors.New(strings.Join(parts, " — "))
}

type acpSessionClient struct {
	proc   *process
	reader *bufio.Reader
	driver storedDriver
	nextID int
}

func (c *acpSessionClient) allocID() int {
	c.nextID++
	return c.nextID
}

func (c *acpSessionClient) sendJSON(payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	_, err = c.proc.in.Write(b)
	return err
}

func (c *acpSessionClient) readNext(ctx context.Context) (acpWireMessage, error) {
	for {
		line, readErr := c.reader.ReadBytes('\n')
		trimmed := strings.TrimSpace(string(line))
		if trimmed != "" {
			var msg acpWireMessage
			if uErr := json.Unmarshal([]byte(trimmed), &msg); uErr == nil {
				return msg, nil
			}
		}
		if readErr != nil {
			if ctx.Err() != nil {
				return acpWireMessage{}, ctx.Err()
			}
			if errors.Is(readErr, io.EOF) {
				return acpWireMessage{}, formatACPExitError(c.proc, "ACP 代理进程意外退出", c.driver)
			}
			return acpWireMessage{}, readErr
		}
	}
}

func openACPClient(
	ctx context.Context,
	driver storedDriver,
	env map[string]string,
	workDir string,
	mcpServers []acpMcpServer,
) (*acpSessionClient, acpSessionMeta, error) {
	exe, err := ResolveExecutable(driver.Command)
	if err != nil {
		return nil, acpSessionMeta{}, err
	}
	mergedEnv := inheritSafeBaseEnv(env)
	block := make([]string, 0, len(mergedEnv))
	for k, v := range mergedEnv {
		block = append(block, k+"="+v)
	}
	p, err := startProcess(ctx, exe, slices.Clone(driver.Args), block, workDir)
	if err != nil {
		return nil, acpSessionMeta{}, err
	}
	client := &acpSessionClient{
		proc:   p,
		reader: bufio.NewReader(p.out),
		driver: driver,
	}

	initID := client.allocID()
	if err := client.sendJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      initID,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion":    1,
			"clientInfo":         map[string]any{"name": "ArcSSH", "version": "0.12.0"},
			"clientCapabilities": map[string]any{},
		},
	}); err != nil {
		_ = p.close()
		return nil, acpSessionMeta{}, fmt.Errorf("ACP initialize 发送失败: %w", err)
	}

	for {
		msg, rErr := client.readNext(ctx)
		if rErr != nil {
			_ = p.close()
			return nil, acpSessionMeta{}, rErr
		}
		if jsonIDEquals(msg.ID, initID) {
			if msg.Error != nil {
				_ = p.close()
				return nil, acpSessionMeta{}, fmt.Errorf("ACP initialize 被拒绝: %s", msg.Error.Message)
			}
			break
		}
	}

	if mcpServers == nil {
		mcpServers = []acpMcpServer{}
	}
	newSessID := client.allocID()
	if err := client.sendJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      newSessID,
		"method":  "session/new",
		"params": map[string]any{
			"cwd":        workDir,
			"mcpServers": mcpServers,
		},
	}); err != nil {
		_ = p.close()
		return nil, acpSessionMeta{}, fmt.Errorf("ACP session/new 发送失败: %w", err)
	}

	var meta acpSessionMeta
	for {
		msg, rErr := client.readNext(ctx)
		if rErr != nil {
			_ = p.close()
			return nil, acpSessionMeta{}, rErr
		}
		if jsonIDEquals(msg.ID, newSessID) {
			if msg.Error != nil {
				_ = p.close()
				if isAuthRequiredMessage(msg.Error.Code, msg.Error.Message) {
					loginHint := ""
					if spec, ok := lookupSpecByDriver(driver); ok && spec.loginCmd != "" {
						loginHint = fmt.Sprintf("（请在终端执行 `%s` 登录）", spec.loginCmd)
					}
					return nil, acpSessionMeta{}, fmt.Errorf("ACP session/new 失败 [%d]: %s%s", msg.Error.Code, msg.Error.Message, loginHint)
				}
				return nil, acpSessionMeta{}, fmt.Errorf("ACP session/new 失败: %s", msg.Error.Message)
			}
			meta = parseACPSessionNewResult(msg.Result)
			if meta.SessionID == "" {
				meta.SessionID = "acp-session"
			}
			break
		}
	}

	return client, meta, nil
}

func (c *acpSessionClient) waitRPCResult(ctx context.Context, reqID int) (int, string, error) {
	for {
		msg, err := c.readNext(ctx)
		if err != nil {
			return 0, "", err
		}
		if jsonIDEquals(msg.ID, reqID) {
			if msg.Error != nil {
				return msg.Error.Code, msg.Error.Message, fmt.Errorf("ACP request %d rejected: %s", reqID, msg.Error.Message)
			}
			return 0, "", nil
		}
	}
}

func (c *acpSessionClient) applySessionModelAndThinking(ctx context.Context, meta acpSessionMeta, modelName, thinking string) {
	cleanModel := strings.TrimSpace(modelName)
	if cleanModel != "" && cleanModel != "default" {
		cfgID := meta.ModelConfigID
		if cfgID == "" {
			cfgID = "model"
		}
		reqID := c.allocID()
		if err := c.sendJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      reqID,
			"method":  "session/set_config_option",
			"params": map[string]any{
				"sessionId": meta.SessionID,
				"configId":  cfgID,
				"value":     cleanModel,
			},
		}); err == nil {
			code, _, waitErr := c.waitRPCResult(ctx, reqID)
			if waitErr != nil && code == -32601 && meta.HasLegacyModels {
				legacyID := c.allocID()
				if sErr := c.sendJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      legacyID,
					"method":  "session/set_model",
					"params": map[string]any{
						"sessionId": meta.SessionID,
						"modelId":   cleanModel,
					},
				}); sErr == nil {
					_, _, _ = c.waitRPCResult(ctx, legacyID)
				}
			}
		}
	}

	cleanThinking := strings.TrimSpace(thinking)
	if cleanThinking != "" && meta.ThinkingConfigID != "" {
		if len(meta.ThinkingLevels) == 0 || slices.Contains(meta.ThinkingLevels, cleanThinking) {
			reqID := c.allocID()
			if err := c.sendJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      reqID,
				"method":  "session/set_config_option",
				"params": map[string]any{
					"sessionId": meta.SessionID,
					"configId":  meta.ThinkingConfigID,
					"value":     cleanThinking,
				},
			}); err == nil {
				_, _, _ = c.waitRPCResult(ctx, reqID)
			}
		}
	}
}

func (r *Runtime) ProbeDriverModels(ctx context.Context, driver storedDriver, env map[string]string, forceRefresh bool) model.AgentModelListResult {
	spec, hasSpec := lookupSpecByDriver(driver)
	if !forceRefresh {
		r.modelCacheMu.Lock()
		cached, ok := r.modelCache[driver.ID]
		r.modelCacheMu.Unlock()
		if ok && len(cached.Models) > 0 {
			cached.Source = "cached"
			if driver.Model != "" {
				cached.CurrentModel = driver.Model
			}
			return cached
		}
	}

	timeout := 12 * time.Second
	if driver.AdapterKind == "npx" || strings.Contains(strings.ToLower(strings.Join(driver.Args, " ")), "codex-acp") || strings.Contains(strings.ToLower(strings.Join(driver.Args, " ")), "claude-code-acp") {
		timeout = 25 * time.Second
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	workDir := strings.TrimSpace(driver.WorkDir)
	if workDir == "" {
		tmp, tmpErr := os.MkdirTemp("", "arcssh-acp-probe-*")
		if tmpErr == nil {
			workDir = tmp
			defer func() { _ = os.RemoveAll(tmp) }()
		}
	}

	res := model.AgentModelListResult{
		DriverID:     driver.ID,
		CurrentModel: driver.Model,
		Source:       "preset",
	}
	if hasSpec {
		res.LoginCmd = spec.loginCmd
	}

	client, meta, err := openACPClient(probeCtx, driver, env, workDir, []acpMcpServer{})
	if err == nil {
		_ = client.proc.close()
		if len(meta.Models) > 0 {
			res.Models = meta.Models
			if res.CurrentModel == "" {
				res.CurrentModel = meta.CurrentModel
			}
			res.ThinkingLevels = meta.ThinkingLevels
			res.Source = "acp-live"
			r.modelCacheMu.Lock()
			r.modelCache[driver.ID] = res
			r.modelCacheMu.Unlock()
			return res
		}
		if hasSpec && len(spec.recommendedModels) > 0 {
			res.Models = slices.Clone(spec.recommendedModels)
			res.Warning = "该 CLI 未通过 ACP 返回模型列表，已提供常用推荐模型（也可手动输入模型 ID）"
		}
		return res
	}

	errText := err.Error()
	if isAuthRequiredMessage(0, errText) {
		res.AuthRequired = true
	}
	if hasSpec && len(spec.recommendedModels) > 0 {
		res.Models = slices.Clone(spec.recommendedModels)
	}
	res.Warning = errText
	return res
}

func (r *Runtime) ListDriverModels(ctx context.Context, driverID string, forceRefresh bool) (model.AgentModelListResult, error) {
	_, driver, env, err := r.Config.resolveDriver(driverID)
	if err != nil {
		return model.AgentModelListResult{}, err
	}
	return r.ProbeDriverModels(ctx, driver, env, forceRefresh), nil
}

func (r *Runtime) InvalidateModelCache(driverID string) {
	r.modelCacheMu.Lock()
	if driverID == "" {
		clear(r.modelCache)
	} else {
		delete(r.modelCache, driverID)
	}
	r.modelCacheMu.Unlock()
}

func (r *Runtime) runACPSession(
	ctx context.Context,
	driver storedDriver,
	env map[string]string,
	ep mcpbridge.Endpoint,
	modelName string,
	thinking string,
	prompt string,
	runID string,
	writes bool,
) (externalSessionID string, err error) {
	workDir := strings.TrimSpace(driver.WorkDir)
	if workDir == "" {
		var tmpErr error
		workDir, tmpErr = os.MkdirTemp("", "arcssh-acp-*")
		if tmpErr != nil {
			return "", tmpErr
		}
		defer func() { err = errors.Join(err, os.RemoveAll(workDir)) }()
	}

	runEnv := make(map[string]string, len(env)+5)
	for k, v := range env {
		runEnv[k] = v
	}
	runEnv["ARCSSH_DATA_DIR"] = r.dir
	runEnv["ARCSSH_MCP_BRIDGE_URL"] = ep.URL
	runEnv["ARCSSH_MCP_BRIDGE_TOKEN"] = ep.Token
	runEnv["ARCSSH_MCP_ALLOW_WRITES"] = fmt.Sprint(writes)
	runEnv["ARCSSH_MCP_PROGRAM"] = r.binary

	mcpEnv := []acpEnvEntry{
		{Name: "ARCSSH_DATA_DIR", Value: r.dir},
		{Name: "ARCSSH_MCP_BRIDGE_URL", Value: ep.URL},
		{Name: "ARCSSH_MCP_BRIDGE_TOKEN", Value: ep.Token},
		{Name: "ARCSSH_MCP_ALLOW_WRITES", Value: fmt.Sprint(writes)},
	}
	mcpServers := []acpMcpServer{}
	if file(r.binary) {
		mcpServers = append(mcpServers, acpMcpServer{
			Name:    "arcssh",
			Command: r.binary,
			Args:    []string{},
			Env:     mcpEnv,
		})
	}

	client, meta, err := openACPClient(ctx, driver, runEnv, workDir, mcpServers)
	if err != nil {
		return "", err
	}
	defer client.proc.close()

	externalSessionID = meta.SessionID
	if len(meta.Models) > 0 {
		r.modelCacheMu.Lock()
		r.modelCache[driver.ID] = model.AgentModelListResult{
			DriverID:       driver.ID,
			Models:         meta.Models,
			CurrentModel:   meta.CurrentModel,
			ThinkingLevels: meta.ThinkingLevels,
			Source:         "acp-live",
		}
		r.modelCacheMu.Unlock()
	}

	// Step 2.5: Apply selected model / thinking level if supported by the agent.
	client.applySessionModelAndThinking(ctx, meta, modelName, thinking)

	// Step 3: ACP session/prompt
	promptID := client.allocID()
	if err := client.sendJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      promptID,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": externalSessionID,
			"prompt": []map[string]any{
				{"type": "text", "text": prompt},
			},
		},
	}); err != nil {
		return externalSessionID, fmt.Errorf("ACP session/prompt 发送失败: %w", err)
	}

	// Step 4: Stream session/update notifications & handle reverse requests until promptID settles.
	for {
		msg, rErr := client.readNext(ctx)
		if rErr != nil {
			return externalSessionID, rErr
		}
		if jsonIDEquals(msg.ID, promptID) {
			if msg.Error != nil {
				return externalSessionID, fmt.Errorf("ACP prompt 错误: %s", msg.Error.Message)
			}
			// Some agents return final text in result.text when not streamed via chunks.
			var res struct {
				Text string `json:"text"`
			}
			if json.Unmarshal(msg.Result, &res) == nil && res.Text != "" {
				r.mu.Lock()
				hasText := r.runs[runID] != nil && r.runs[runID].text.Len() > 0
				r.mu.Unlock()
				if !hasText {
					r.recordRunText(runID, res.Text)
					r.emit("pi:event", model.PiRunEvent{RunID: runID, Type: "text_delta", Text: res.Text})
				}
			}
			return externalSessionID, nil
		}

		// Handle ACP reverse permission requests safely (fail-closed in read-only mode).
		if msg.Method == "session/request_permission" && len(msg.ID) > 0 {
			var req struct {
				Options []struct {
					OptionID string `json:"optionId"`
					Kind     string `json:"kind"`
				} `json:"options"`
			}
			_ = json.Unmarshal(msg.Params, &req)
			chosen := ""
			if writes {
				for _, opt := range req.Options {
					if opt.Kind == "allow_once" || strings.HasPrefix(opt.Kind, "allow") {
						chosen = opt.OptionID
						break
					}
				}
			}
			var outcome map[string]any
			if chosen != "" {
				outcome = map[string]any{"outcome": "selected", "optionId": chosen}
			} else {
				outcome = map[string]any{"outcome": "cancelled"}
			}
			_ = client.sendJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result":  map[string]any{"outcome": outcome},
			})
			continue
		}

		if msg.Method == "session/update" {
			r.handleACPUpdate(runID, msg.Params)
		}
	}
}

func (r *Runtime) handleACPUpdate(runID string, params json.RawMessage) {
	var envelope struct {
		Update struct {
			SessionUpdate string          `json:"sessionUpdate"`
			Type          string          `json:"type"`
			Content       json.RawMessage `json:"content"`
			Text          string          `json:"text"`
			Delta         string          `json:"delta"`
			ToolCallID    string          `json:"toolCallId"`
			Title         string          `json:"title"`
			Name          string          `json:"name"`
			Status        string          `json:"status"`
			RawInput      json.RawMessage `json:"rawInput"`
			RawOutput     json.RawMessage `json:"rawOutput"`
		} `json:"update"`
		// Also accept flat update payloads used by some ACP adapters.
		SessionUpdate string          `json:"sessionUpdate"`
		Type          string          `json:"type"`
		Content       json.RawMessage `json:"content"`
		Text          string          `json:"text"`
		Delta         string          `json:"delta"`
	}
	if err := json.Unmarshal(params, &envelope); err != nil {
		return
	}
	u := envelope.Update
	kind := u.SessionUpdate
	if kind == "" {
		kind = u.Type
	}
	if kind == "" {
		kind = envelope.SessionUpdate
	}
	if kind == "" {
		kind = envelope.Type
	}
	text := u.Text
	if text == "" {
		text = u.Delta
	}
	if text == "" {
		text = extractACPText(u.Content)
	}
	if text == "" {
		text = envelope.Text
	}
	if text == "" {
		text = envelope.Delta
	}
	if text == "" {
		text = extractACPText(envelope.Content)
	}

	switch kind {
	case "agent_message_chunk", "text_delta", "message":
		if text == "" {
			return
		}
		r.recordRunText(runID, text)
		r.emit("pi:event", model.PiRunEvent{RunID: runID, Type: "text_delta", Text: text})
	case "agent_thought_chunk", "thinking_delta", "thought":
		if text == "" {
			return
		}
		r.recordRunThinking(runID, text)
		r.emit("pi:event", model.PiRunEvent{RunID: runID, Type: "thinking_delta", Text: text})
	case "tool_call":
		toolName := u.Name
		if toolName == "" {
			toolName = u.Title
		}
		if toolName == "" {
			toolName = "tool"
		}
		argsJSON := "{}"
		if len(u.RawInput) > 0 {
			argsJSON = string(u.RawInput)
		}
		r.recordRunToolStart(runID, u.ToolCallID, toolName, argsJSON)
		r.emit("pi:event", model.PiRunEvent{
			RunID:      runID,
			Type:       "tool_call_start",
			ToolCallID: u.ToolCallID,
			ToolName:   toolName,
			ArgsJSON:   argsJSON,
		})
	case "tool_call_update":
		status := strings.ToLower(strings.TrimSpace(u.Status))
		if status == "completed" || status == "failed" || status == "error" || len(u.RawOutput) > 0 {
			isErr := status == "failed" || status == "error"
			resText := extractACPText(u.RawOutput)
			if resText == "" && len(u.RawOutput) > 0 {
				resText = string(u.RawOutput)
			}
			toolName := u.Name
			if toolName == "" {
				toolName = u.Title
			}
			r.recordRunToolEnd(runID, u.ToolCallID, toolName, resText, isErr)
			r.emit("pi:event", model.PiRunEvent{
				RunID:      runID,
				Type:       "tool_call_end",
				ToolCallID: u.ToolCallID,
				ToolName:   toolName,
				ResultText: resText,
				IsError:    isErr,
			})
		}
	}
}
