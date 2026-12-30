package piagent

import (
	"arcssh/internal/model"
	"arcssh/internal/version"
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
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
	CurrentThinking  string
	ThinkingLevels   []string
}

type acpOptionVisibilityMeta struct {
	Disabled        *bool `json:"disabled"`
	Hidden          *bool `json:"hidden"`
	Deprecated      *bool `json:"deprecated"`
	Available       *bool `json:"available"`
	RequiresUpgrade *bool `json:"requiresUpgrade"`
}

func isACPItemVisible(disabled, hidden, deprecated, available, requiresUpgrade *bool, metaA, metaB *acpOptionVisibilityMeta) bool {
	check := func(d, h, dep, av, up *bool) bool {
		if h != nil && *h {
			return false
		}
		if d != nil && *d {
			return false
		}
		if dep != nil && *dep {
			return false
		}
		if up != nil && *up {
			return false
		}
		if av != nil && !*av {
			return false
		}
		return true
	}
	if !check(disabled, hidden, deprecated, available, requiresUpgrade) {
		return false
	}
	if metaA != nil && !check(metaA.Disabled, metaA.Hidden, metaA.Deprecated, metaA.Available, metaA.RequiresUpgrade) {
		return false
	}
	if metaB != nil && !check(metaB.Disabled, metaB.Hidden, metaB.Deprecated, metaB.Available, metaB.RequiresUpgrade) {
		return false
	}
	return true
}

func flattenACPChoices(raw json.RawMessage, groupName string) []acpSelectChoice {
	if len(raw) == 0 {
		return nil
	}
	var entries []struct {
		Value           string                   `json:"value"`
		Name            string                   `json:"name"`
		Description     string                   `json:"description"`
		Group           string                   `json:"group"`
		Options         json.RawMessage          `json:"options"`
		Disabled        *bool                    `json:"disabled"`
		Hidden          *bool                    `json:"hidden"`
		Deprecated      *bool                    `json:"deprecated"`
		Available       *bool                    `json:"available"`
		RequiresUpgrade *bool                    `json:"requiresUpgrade"`
		Meta            *acpOptionVisibilityMeta `json:"meta"`
		UnderscoreMeta  *acpOptionVisibilityMeta `json:"_meta"`
	}
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil
	}
	var out []acpSelectChoice
	for _, item := range entries {
		if !isACPItemVisible(item.Disabled, item.Hidden, item.Deprecated, item.Available, item.RequiresUpgrade, item.Meta, item.UnderscoreMeta) {
			continue
		}
		if len(item.Options) > 0 {
			g := strings.TrimSpace(item.Group)
			if g == "" {
				g = strings.TrimSpace(item.Name)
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

type acpRawConfigOption struct {
	ID           string          `json:"id"`
	ConfigID     string          `json:"configId"`
	Category     string          `json:"category"`
	Name         string          `json:"name"`
	Type         string          `json:"type"`
	CurrentValue string          `json:"currentValue"`
	Options      json.RawMessage `json:"options"`
}

func parseACPConfigOptionsList(raw json.RawMessage) ([]model.PiModelInfo, string, string, []string, string, string) {
	var rawOpts []acpRawConfigOption
	if len(raw) == 0 || json.Unmarshal(raw, &rawOpts) != nil {
		return nil, "", "", nil, "", ""
	}

	var models []model.PiModelInfo
	var modelConfigID, currentModel string
	var thinkingLevels []string
	var thinkingConfigID, currentThinking string
	seenModels := map[string]bool{}
	seenThinking := map[string]bool{}

	for _, rawOpt := range rawOpts {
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
			modelConfigID = opt.keyID()
			if currentModel == "" && opt.CurrentValue != "" {
				currentModel = opt.CurrentValue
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
				models = append(models, model.PiModelInfo{
					ID:          ch.Value,
					DisplayName: ch.Name,
					Provider:    provider,
					Description: ch.Description,
					Group:       ch.Group,
				})
			}
		} else if opt.Category == "thought_level" || key == "thought_level" || key == "reasoning_effort" || key == "thinking" || key == "thinking_level" || key == "effort" {
			thinkingConfigID = opt.keyID()
			if currentThinking == "" && opt.CurrentValue != "" {
				currentThinking = opt.CurrentValue
			}
			for _, ch := range opt.Options {
				if !seenThinking[ch.Value] {
					seenThinking[ch.Value] = true
					thinkingLevels = append(thinkingLevels, ch.Value)
				}
			}
		}
	}

	if len(thinkingLevels) > 0 {
		for i := range models {
			if len(models[i].ThinkingLevels) == 0 {
				models[i].ThinkingLevels = slices.Clone(thinkingLevels)
			}
		}
	}
	return models, modelConfigID, currentModel, thinkingLevels, thinkingConfigID, currentThinking
}

func parseACPSessionNewResult(raw json.RawMessage) acpSessionMeta {
	meta := acpSessionMeta{}
	var payload struct {
		SessionID     string          `json:"sessionId"`
		ConfigOptions json.RawMessage `json:"configOptions"`
		Models        *struct {
			CurrentModelID  string `json:"currentModelId"`
			AvailableModels []struct {
				ModelID         string                   `json:"modelId"`
				ID              string                   `json:"id"`
				Name            string                   `json:"name"`
				Description     string                   `json:"description"`
				Disabled        *bool                    `json:"disabled"`
				Hidden          *bool                    `json:"hidden"`
				Deprecated      *bool                    `json:"deprecated"`
				Available       *bool                    `json:"available"`
				RequiresUpgrade *bool                    `json:"requiresUpgrade"`
				Meta            *acpOptionVisibilityMeta `json:"meta"`
				UnderscoreMeta  *acpOptionVisibilityMeta `json:"_meta"`
			} `json:"availableModels"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return meta
	}
	meta.SessionID = strings.TrimSpace(payload.SessionID)

	models, modelCfgID, curModel, thinkLevels, thinkCfgID, curThink := parseACPConfigOptionsList(payload.ConfigOptions)
	meta.Models = models
	meta.ModelConfigID = modelCfgID
	meta.CurrentModel = curModel
	meta.ThinkingLevels = thinkLevels
	meta.ThinkingConfigID = thinkCfgID
	meta.CurrentThinking = curThink

	// Only fall back to legacy `models.availableModels` when `configOptions` yielded zero models.
	if payload.Models != nil {
		meta.HasLegacyModels = true
		if meta.CurrentModel == "" {
			meta.CurrentModel = strings.TrimSpace(payload.Models.CurrentModelID)
		}
		if len(meta.Models) == 0 {
			seenModels := map[string]bool{}
			for _, m := range payload.Models.AvailableModels {
				if !isACPItemVisible(m.Disabled, m.Hidden, m.Deprecated, m.Available, m.RequiresUpgrade, m.Meta, m.UnderscoreMeta) {
					continue
				}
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
					Description: strings.TrimSpace(m.Description),
				})
			}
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
	proc    *process
	reader  *bufio.Reader
	driver  storedDriver
	nextID  int
	writeMu sync.Mutex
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
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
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
			"clientInfo":         map[string]any{"name": "ArcSSH", "version": version.Version},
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
	fp := driverFullFingerprint(driver, env)
	if !forceRefresh {
		if cached, hit, stale := r.lookupCachedModels(driver, fp); hit {
			if stale {
				go func(d storedDriver, e map[string]string) {
					bgCtx := r.root
					if bgCtx == nil {
						bgCtx = context.Background()
					}
					_ = r.probeDriverModelsLive(bgCtx, d, e, fp, spec, hasSpec)
				}(driver, mapsClone(env))
			}
			return cached
		}
	}
	return r.probeDriverModelsLive(ctx, driver, env, fp, spec, hasSpec)
}

func mapsClone(src map[string]string) map[string]string {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]string, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

func (r *Runtime) probeDriverModelsLive(
	ctx context.Context,
	driver storedDriver,
	env map[string]string,
	fp string,
	spec knownAgentSpec,
	hasSpec bool,
) model.AgentModelListResult {
	flightKey := driver.ID + "\x00" + fp
	r.poolMu.Lock()
	if r.probeInflight == nil {
		r.probeInflight = map[string]*inflightModelProbe{}
	}
	if existing, ok := r.probeInflight[flightKey]; ok {
		r.poolMu.Unlock()
		select {
		case <-existing.done:
			out := existing.res
			out.Models = slices.Clone(existing.res.Models)
			out.ThinkingLevels = slices.Clone(existing.res.ThinkingLevels)
			if driver.Model != "" {
				out.CurrentModel = driver.Model
			}
			return out
		case <-ctx.Done():
			res := model.AgentModelListResult{
				DriverID:     driver.ID,
				Models:       []model.PiModelInfo{},
				CurrentModel: driver.Model,
				Source:       "error",
				Warning:      ctx.Err().Error(),
			}
			if hasSpec {
				res.LoginCmd = spec.loginCmd
			}
			return res
		}
	}
	flight := &inflightModelProbe{done: make(chan struct{})}
	r.probeInflight[flightKey] = flight
	r.poolMu.Unlock()

	defer func() {
		r.poolMu.Lock()
		delete(r.probeInflight, flightKey)
		r.poolMu.Unlock()
		close(flight.done)
	}()

	timeout := 18 * time.Second
	argsLower := strings.ToLower(strings.Join(driver.Args, " "))
	if driver.AdapterKind == "npx" || strings.Contains(argsLower, "codex-acp") || strings.Contains(argsLower, "claude-code-acp") || strings.Contains(argsLower, "claude-agent-acp") {
		timeout = 30 * time.Second
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	res := model.AgentModelListResult{
		DriverID:     driver.ID,
		Models:       []model.PiModelInfo{},
		CurrentModel: driver.Model,
		Source:       "empty",
	}
	if hasSpec {
		res.LoginCmd = spec.loginCmd
	}

	slot := r.slotForDriver(driver.ID)
	slot.mu.Lock()
	defer slot.mu.Unlock()

	w := slot.worker
	if w != nil && (w.fingerprint != fp || !w.alive()) {
		w.close()
		slot.worker = nil
		w = nil
	}

	var err error
	if w == nil {
		w, err = r.spawnWarmWorker(probeCtx, driver, env, fp, "")
		if err != nil {
			errText := err.Error()
			if isAuthRequiredMessage(0, errText) {
				res.AuthRequired = true
				res.Source = "auth-required"
				r.clearModelCacheForDriver(driver.ID)
			} else {
				res.Source = "error"
			}
			res.Warning = errText
			flight.res = res
			return res
		}
	}

	stopAbort := context.AfterFunc(probeCtx, w.procCancel)
	probeMcp := []acpMcpServer{}
	canPrewarmSession := !w.hasSession && w.lease != nil
	var allowWrites bool
	if canPrewarmSession {
		if cfgView, cfgErr := r.Config.Get(); cfgErr == nil {
			allowWrites = cfgView.AllowWrites
		}
		probeMcp = r.buildMcpServersForLease(w.lease.Endpoint(), allowWrites)
	}
	meta, sessErr := w.client.openSession(probeCtx, w.workDir, probeMcp)
	aborted := !stopAbort()
	if aborted && sessErr == nil {
		sessErr = probeCtx.Err()
		if sessErr == nil {
			sessErr = context.Canceled
		}
	}

	if sessErr != nil {
		w.close()
		slot.worker = nil
		errText := sessErr.Error()
		if isAuthRequiredMessage(0, errText) {
			res.AuthRequired = true
			res.Source = "auth-required"
			r.clearModelCacheForDriver(driver.ID)
		} else {
			res.Source = "error"
		}
		res.Warning = errText
		flight.res = res
		return res
	}

	// Keep the warm process alive for instant follow-up runs instead of killing it immediately.
	w.lastUsed = time.Now()
	if canPrewarmSession {
		w.meta = meta
		w.hasSession = true
		w.writes = allowWrites
		w.appSessionID = ""
		w.appliedModel = meta.CurrentModel
		w.appliedThinking = meta.CurrentThinking
	}
	if w.alive() {
		slot.worker = w
	} else {
		w.close()
		slot.worker = nil
	}

	if len(meta.Models) > 0 {
		res.Models = meta.Models
		if res.CurrentModel == "" {
			res.CurrentModel = meta.CurrentModel
		}
		res.ThinkingLevels = meta.ThinkingLevels
		res.Source = "acp-live"
		r.storeLiveModelCache(driver.ID, fp, res)
		flight.res = res
		return res
	}
	res.Source = "empty"
	res.ThinkingLevels = meta.ThinkingLevels
	res.Warning = "该 CLI 未通过 ACP 上报模型列表，将跟随 CLI 默认（也可手动输入模型 ID）"
	flight.res = res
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
	r.clearModelCacheForDriver(driverID)
	r.invalidateWarmWorker(driverID)
	r.invalidateDriverStatusCache()
}

func seedTempWorkspaceLocaleRules(workDir, locale string) {
	if strings.TrimSpace(workDir) == "" {
		return
	}
	content := []byte(buildWorkspaceLocaleRule(locale))
	for _, name := range []string{"AGENTS.md", "CLAUDE.md"} {
		_ = os.WriteFile(filepath.Join(workDir, name), content, 0o600)
	}
}

func (r *Runtime) runACPSession(
	ctx context.Context,
	driver storedDriver,
	env map[string]string,
	hostIDs []string,
	appSessionID string,
	priorCount int,
	modelName string,
	thinking string,
	fullPrompt string,
	continuationPrompt string,
	runID string,
	writes bool,
	locale string,
) (externalSessionID string, err error) {
	fp := driverFullFingerprint(driver, env)
	slot := r.slotForDriver(driver.ID)
	slot.mu.Lock()
	defer slot.mu.Unlock()

	w := slot.worker
	if w != nil && (w.fingerprint != fp || !w.alive()) {
		w.close()
		slot.worker = nil
		w = nil
	}

	var stopAbort func() bool
	var endRun func()
	reusedNativeHistory := false
	for {
		fromPool := w != nil
		if w == nil {
			w, err = r.spawnWarmWorker(ctx, driver, env, fp, locale)
			if err != nil {
				return "", err
			}
		}

		// Determine whether we can reuse the already-open native ACP session (zero cold start,
		// zero MCP respawn, and preserved server-side prompt prefix cache).
		sameAppSession := w.appSessionID != "" && w.appSessionID == appSessionID
		canClaimPrewarmed := w.appSessionID == "" && priorCount == 0 && w.locale == locale
		canReuseNative := w.hasSession &&
			w.writes == writes &&
			w.locale == locale &&
			(r.bridge == nil || w.lease != nil) &&
			(sameAppSession || canClaimPrewarmed)

		// Activate dynamic per-run MCP bridge scope BEFORE opening or reusing the session so that
		// any initial MCP server handshake launched by session/new sees the live authorized run scope.
		endRun = func() {}
		if w.lease != nil {
			endRun = w.lease.BeginRun(ctx, hostIDs, writes, sameAppSession && canReuseNative)
		}
		stopAbort = context.AfterFunc(ctx, w.procCancel)

		if !canReuseNative {
			if w.managedWorkDir != "" && w.locale != locale {
				seedTempWorkspaceLocaleRules(w.managedWorkDir, locale)
			}
			var mcpServers []acpMcpServer
			if w.lease != nil {
				mcpServers = r.buildMcpServersForLease(w.lease.Endpoint(), writes)
			}
			meta, sessErr := w.client.openSession(ctx, w.workDir, mcpServers)
			if sessErr != nil {
				stopAbort()
				endRun()
				w.close()
				slot.worker = nil
				// 旧进程可能在存活检查后退出。仅在未发出本轮提示且未收到业务拒绝时重建一次。
				var transport *sessionOpenTransportError
				if fromPool && ctx.Err() == nil && errors.As(sessErr, &transport) {
					w = nil
					continue
				}
				return "", sessErr
			}
			w.meta = meta
			w.hasSession = true
			w.writes = writes
			w.locale = locale
			w.appSessionID = appSessionID
			w.appliedModel = meta.CurrentModel
			w.appliedThinking = meta.CurrentThinking
		} else {
			w.appSessionID = appSessionID
			reusedNativeHistory = sameAppSession && priorCount > 0
		}
		break
	}
	defer endRun()

	meta := w.meta
	externalSessionID = meta.SessionID
	if len(meta.Models) > 0 {
		spec, hasSpec := lookupSpecByDriver(driver)
		liveRes := model.AgentModelListResult{
			DriverID:       driver.ID,
			Models:         meta.Models,
			CurrentModel:   meta.CurrentModel,
			ThinkingLevels: meta.ThinkingLevels,
			Source:         "acp-live",
		}
		if hasSpec {
			liveRes.LoginCmd = spec.loginCmd
		}
		r.storeLiveModelCache(driver.ID, fp, liveRes)
	}

	// Step 2.5: Apply model / thinking level only when changed or not yet applied.
	cleanModel := strings.TrimSpace(modelName)
	needModel := cleanModel != "" && cleanModel != "default" && cleanModel != w.appliedModel
	cleanThinking := strings.TrimSpace(thinking)
	needThinking := cleanThinking != "" && meta.ThinkingConfigID != "" && cleanThinking != w.appliedThinking
	if needModel || needThinking {
		applyM := ""
		if needModel {
			applyM = cleanModel
		}
		applyT := ""
		if needThinking {
			applyT = cleanThinking
		}
		w.client.applySessionModelAndThinking(ctx, meta, applyM, applyT)
		if needModel {
			w.appliedModel = cleanModel
		}
		if needThinking {
			w.appliedThinking = cleanThinking
		}
	}

	promptText := fullPrompt
	if reusedNativeHistory && strings.TrimSpace(continuationPrompt) != "" {
		promptText = continuationPrompt
	}

	// Step 3: ACP session/prompt
	promptID := w.client.allocID()
	if sendErr := w.client.sendJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      promptID,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": externalSessionID,
			"prompt": []map[string]any{
				{"type": "text", "text": promptText},
			},
		},
	}); sendErr != nil {
		stopAbort()
		w.close()
		slot.worker = nil
		return externalSessionID, fmt.Errorf("ACP session/prompt 发送失败: %w", sendErr)
	}

	// Step 4: Stream session/update notifications & handle reverse requests until promptID settles.
	tracker := r.trackerForRun(runID)
	coalescer := newDeltaCoalescer(runID, r.emit)
	defer coalescer.Close()

	permCtx, cancelPerms := context.WithCancel(ctx)
	var permWG sync.WaitGroup
	defer func() {
		cancelPerms()
		permWG.Wait()
	}()
	didAutoRecover := false

	for {
		msg, rErr := w.client.readNext(ctx)
		if rErr != nil {
			coalescer.Flush()
			cancelPerms()
			permWG.Wait()
			stopAbort()
			w.close()
			slot.worker = nil
			return externalSessionID, rErr
		}
		if jsonIDEquals(msg.ID, promptID) {
			coalescer.Flush()
			if msg.Error != nil {
				cancelPerms()
				permWG.Wait()
				stopAbort()
				w.close()
				slot.worker = nil
				return externalSessionID, fmt.Errorf("ACP prompt 错误: %s", msg.Error.Message)
			}
			if u, inc := extractACPUsage(msg.Result); u != nil && tracker != nil {
				tracker.recordUsage(u, inc)
			}
			// Some agents return final text in result.text when not streamed via chunks.
			var res struct {
				Text            string `json:"text"`
				StopReason      string `json:"stopReason"`
				StopReasonSnake string `json:"stop_reason"`
			}
			stopReason := ""
			if json.Unmarshal(msg.Result, &res) == nil {
				stopReason = strings.TrimSpace(res.StopReason)
				if stopReason == "" {
					stopReason = strings.TrimSpace(res.StopReasonSnake)
				}
				if stopReason != "" {
					r.recordRunStopReason(runID, stopReason)
				}
				if res.Text != "" {
					r.mu.Lock()
					hasText := r.runs[runID] != nil && r.runs[runID].text.Len() > 0
					r.mu.Unlock()
					if !hasText {
						if tracker != nil {
							tracker.onText()
						}
						r.recordRunText(runID, res.Text)
						coalescer.Push("text_delta", res.Text)
						coalescer.Flush()
					}
				}
			}

			cancelPerms()
			permWG.Wait()

			// 单次自动收尾补救：若已完成排查步骤但因审批超时/拒绝或提前中断而零正文输出，自动补发一次收尾提示。
			if !didAutoRecover && w.alive() && ctx.Err() == nil {
				textLen, _, toolCount, lastToolName, lastToolRes, deniedTool, deniedKind, _ := r.snapshotRunOutcome(runID)
				lastNorm, _ := normalizeArcSSHToolName(lastToolName)
				userSkippedAsk := lastNorm == "arcssh_ask_user" && strings.Contains(strings.ToLower(lastToolRes), "cancelled")
				shouldRecover := textLen == 0 && toolCount > 0 && !userSkippedAsk && (deniedKind == "timeout" ||
					deniedKind == "denied" ||
					strings.EqualFold(stopReason, "cancelled") ||
					strings.EqualFold(stopReason, "canceled") ||
					strings.EqualFold(stopReason, "end_turn"))
				if shouldRecover {
					didAutoRecover = true
					permCtx, cancelPerms = context.WithCancel(ctx)
					var recoverPrompt string
					if resolvePromptLocale(locale, "") == "zh-CN" {
						reasonText := "上一轮在工具执行后未输出最终正文即提前结束。"
						if deniedKind == "timeout" {
							reasonText = fmt.Sprintf("外部工具「%s」审批超时，导致上一轮提前中断。", deniedTool)
						} else if deniedKind == "denied" {
							reasonText = fmt.Sprintf("外部工具「%s」未被批准，导致上一轮提前中断。", deniedTool)
						}
						recoverPrompt = reasonText + "不要再调用刚才被拒绝或超时的本机/外部命令（严禁调用本机 run_command / PowerShell）。请直接基于本轮已获取的排查结果，用简体中文输出清晰的结论、关键证据和下一步建议；如仍需补充远端筛选数据，请仅使用 arcssh_exec_readonly 配合安全只读管道（如 | grep、| head、| awk），或调用 arcssh_ask_user 向用户确认。"
					} else {
						reasonText := "The previous turn ended after tool execution without producing a final reply."
						if deniedKind == "timeout" {
							reasonText = fmt.Sprintf("Approval for external tool \"%s\" timed out and interrupted the turn.", deniedTool)
						} else if deniedKind == "denied" {
							reasonText = fmt.Sprintf("External tool \"%s\" was denied and interrupted the turn.", deniedTool)
						}
						recoverPrompt = reasonText + " Do NOT call the denied or timed-out local/external command again (avoid local run_command / PowerShell). Summarize your findings, key evidence, and next steps directly based on data already collected; if additional remote filtering is needed, use arcssh_exec_readonly with safe read-only filter pipes (| grep, | head, | awk) or call arcssh_ask_user."
					}
					promptID = w.client.allocID()
					if sendErr := w.client.sendJSON(map[string]any{
						"jsonrpc": "2.0",
						"id":      promptID,
						"method":  "session/prompt",
						"params": map[string]any{
							"sessionId": externalSessionID,
							"prompt": []map[string]any{
								{"type": "text", "text": recoverPrompt},
							},
						},
					}); sendErr == nil {
						if tracker != nil {
							tracker.transition(RunStatusWaitingModel, "", "", true)
						}
						continue
					}
					cancelPerms()
				}
			}

			aborted := !stopAbort()
			endRun()
			if !aborted && w.alive() {
				w.lastUsed = time.Now()
				slot.worker = w
			} else {
				w.close()
				slot.worker = nil
			}
			return externalSessionID, nil
		}

		// Handle ACP reverse permission requests strictly: never bypass the 7-layer SSH MCP gateway
		// for external non-arcssh_* tools even when AllowWrites=true.
		if msg.Method == "session/request_permission" && len(msg.ID) > 0 {
			coalescer.Flush()
			r.handleACPPermissionRequest(permCtx, &permWG, w.client, runID, tracker, writes, w.workDir, msg.ID, msg.Params)
			continue
		}

		if msg.Method == "session/update" {
			r.handleACPUpdate(runID, driver, fp, coalescer, msg.Params)
		}
	}
}

func isArcSSHServerName(raw string) bool {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "arcssh" {
		return true
	}
	var suffix string
	switch {
	case strings.HasPrefix(s, "arcssh_"):
		suffix = strings.TrimPrefix(s, "arcssh_")
	case strings.HasPrefix(s, "arcssh-"):
		suffix = strings.TrimPrefix(s, "arcssh-")
	default:
		return false
	}
	if len(suffix) < 4 || len(suffix) > 16 {
		return false
	}
	for i := 0; i < len(suffix); i++ {
		c := suffix[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func isKnownArcSSHTool(normalized string) bool {
	if isReadOnlyArcSSHTool(normalized) {
		return true
	}
	switch normalized {
	case "arcssh_exec",
		"arcssh_exec_start",
		"arcssh_sftp_write",
		"arcssh_sftp_relay":
		return true
	default:
		return false
	}
}

func stripArcSSHToolWrapper(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	for {
		prev := s
		s = strings.TrimSpace(s)
		if rest, ok := strings.CutPrefix(s, "mcp tool "); ok {
			s = strings.TrimSpace(rest)
			continue
		}
		if strings.HasPrefix(s, "mcp(") && strings.HasSuffix(s, ")") {
			s = strings.TrimSpace(s[4 : len(s)-1])
			continue
		}
		if strings.HasPrefix(s, "mcp \"") && strings.HasSuffix(s, "\"") && len(s) >= 6 {
			s = strings.TrimSpace(s[5 : len(s)-1])
			continue
		}
		if strings.HasPrefix(s, "mcp '") && strings.HasSuffix(s, "'") && len(s) >= 6 {
			s = strings.TrimSpace(s[5 : len(s)-1])
			continue
		}
		if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
			s = strings.TrimSpace(s[1 : len(s)-1])
			continue
		}
		if s == prev {
			break
		}
	}
	return s
}

func normalizeArcSSHToolName(rawName string) (string, bool) {
	name := stripArcSSHToolWrapper(rawName)
	if name == "" {
		return "", false
	}
	// 1. mcp__<server>__<tool>
	if rest, ok := strings.CutPrefix(name, "mcp__"); ok {
		if server, tool, hasSep := strings.Cut(rest, "__"); hasSep && isArcSSHServerName(server) && isKnownArcSSHTool(tool) {
			return tool, true
		}
	}
	// 2. <server>/<tool>
	if server, tool, hasSep := strings.Cut(name, "/"); hasSep && isArcSSHServerName(server) && isKnownArcSSHTool(tool) {
		return tool, true
	}
	// 3. <server>:<tool>
	if server, tool, hasSep := strings.Cut(name, ":"); hasSep && isArcSSHServerName(server) && isKnownArcSSHTool(tool) {
		return tool, true
	}
	// 4. <server>__<tool>
	if server, tool, hasSep := strings.Cut(name, "__"); hasSep && isArcSSHServerName(server) && isKnownArcSSHTool(tool) {
		return tool, true
	}
	// 5. mcp_<server>_<tool> (single-underscore style)
	if rest, ok := strings.CutPrefix(name, "mcp_"); ok {
		if server, tail, hasSep := strings.Cut(rest, "_arcssh_"); hasSep {
			tool := "arcssh_" + tail
			if isArcSSHServerName(server) && isKnownArcSSHTool(tool) {
				return tool, true
			}
		}
	}
	// 6. Direct <tool>
	if isKnownArcSSHTool(name) {
		return name, true
	}
	return "", false
}

func isControlledArcSSHTool(rawName string) bool {
	_, ok := normalizeArcSSHToolName(rawName)
	return ok
}

func isReadOnlyArcSSHTool(normalizedName string) bool {
	switch normalizedName {
	case "arcssh_list_hosts",
		"arcssh_host_status",
		"arcssh_list_services",
		"arcssh_discover_services",
		"arcssh_sftp_list",
		"arcssh_sftp_read",
		"arcssh_sftp_tail",
		"arcssh_open_terminal",
		"arcssh_exec_readonly",
		"arcssh_exec_batch_readonly",
		"arcssh_exec_poll",
		"arcssh_exec_stop",
		"arcssh_ask_user":
		return true
	default:
		return false
	}
}

// resolveControlledArcSSHTool detects direct arcssh_* tools as well as lazy-loaded
// MCP dispatch wrappers (e.g. call_mcp_tool / read_resource / list_resources targeting server "arcssh" or "arcssh_<hex>").
func resolveControlledArcSSHTool(toolName string, rawInput json.RawMessage) (normalized string, isReadOnly bool, ok bool) {
	if norm, direct := normalizeArcSSHToolName(toolName); direct {
		return norm, isReadOnlyArcSSHTool(norm), true
	}
	lower := strings.ToLower(strings.TrimSpace(toolName))
	if lower != "call_mcp_tool" && lower != "list_resources" && lower != "read_resource" {
		return "", false, false
	}
	var args struct {
		ServerName      string `json:"ServerName"`
		ServerNameCamel string `json:"serverName"`
		ServerNameSnake string `json:"server_name"`
		Server          string `json:"server"`
		ToolName        string `json:"ToolName"`
		ToolNameCamel   string `json:"toolName"`
		ToolNameSnake   string `json:"tool_name"`
		Tool            string `json:"tool"`
	}
	if len(rawInput) == 0 || json.Unmarshal(rawInput, &args) != nil {
		return "", false, false
	}
	server := ""
	for _, cand := range []string{args.ServerName, args.ServerNameCamel, args.ServerNameSnake, args.Server} {
		if trimmed := strings.ToLower(strings.TrimSpace(cand)); trimmed != "" {
			server = trimmed
			break
		}
	}
	if !isArcSSHServerName(server) {
		return "", false, false
	}
	if lower == "list_resources" || lower == "read_resource" {
		return lower, true, true
	}
	innerTool := ""
	for _, cand := range []string{args.ToolName, args.ToolNameCamel, args.ToolNameSnake, args.Tool} {
		if trimmed := strings.TrimSpace(cand); trimmed != "" {
			innerTool = trimmed
			break
		}
	}
	if norm, valid := normalizeArcSSHToolName(innerTool); valid {
		return norm, isReadOnlyArcSSHTool(norm), true
	}
	return "", false, false
}

func isPathWithinDir(targetPath, baseDir string) bool {
	if targetPath == "" || baseDir == "" {
		return false
	}
	cleanTarget := filepath.Clean(targetPath)
	cleanBase := filepath.Clean(baseDir)
	if runtime.GOOS == "windows" {
		cleanTarget = strings.ToLower(cleanTarget)
		cleanBase = strings.ToLower(cleanBase)
	}
	rel, err := filepath.Rel(cleanBase, cleanTarget)
	if err != nil {
		return false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return true
}

func sameCleanPath(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func extractFilePathFromInput(rawInput json.RawMessage) string {
	if len(rawInput) == 0 {
		return ""
	}
	var p struct {
		Path         string `json:"Path"`
		PathLower    string `json:"path"`
		FilePath     string `json:"file_path"`
		FilePathCap  string `json:"filePath"`
		TargetFile   string `json:"target_file"`
		TargetCap    string `json:"TargetFile"`
		AbsolutePath string `json:"AbsolutePath"`
	}
	if json.Unmarshal(rawInput, &p) != nil {
		return ""
	}
	for _, cand := range []string{p.Path, p.PathLower, p.FilePath, p.FilePathCap, p.TargetFile, p.TargetCap, p.AbsolutePath} {
		cand = strings.TrimSpace(cand)
		if cand != "" {
			return cand
		}
	}
	return ""
}

func (r *Runtime) isTrustedInternalReadRequest(toolName, opKind string, rawInput json.RawMessage, workDir string) bool {
	lowerTool := strings.ToLower(strings.TrimSpace(toolName))
	lowerKind := strings.ToLower(strings.TrimSpace(opKind))
	isReadTool := lowerTool == "read_file" || lowerTool == "view_file" || lowerTool == "read"
	if !isReadTool {
		if lowerKind != "read" || lowerTool == "" {
			return false
		}
		for _, bad := range []string{"write", "edit", "delete", "remove", "exec", "bash", "shell", "command", "run"} {
			if strings.Contains(lowerTool, bad) {
				return false
			}
		}
	}

	rawPath := extractFilePathFromInput(rawInput)
	if rawPath == "" || strings.ContainsRune(rawPath, 0) {
		return false
	}
	target := rawPath
	if !filepath.IsAbs(target) {
		if workDir == "" {
			return false
		}
		target = filepath.Join(workDir, target)
	}
	target = filepath.Clean(target)

	// 1. ArcSSH managed skills directory (builtin & custom SKILL.md).
	if r != nil && isPathWithinDir(target, r.skillsBaseDir()) {
		return true
	}

	// 2. Explicitly enabled external SKILL.md paths.
	if r != nil {
		if enabledPaths, err := r.EnabledSkillPaths(); err == nil {
			for _, sp := range enabledPaths {
				if sameCleanPath(target, sp) {
					return true
				}
			}
		}
	}

	// 3. Per-run temporary/configured working directory.
	if workDir != "" && isPathWithinDir(target, workDir) {
		return true
	}

	// 4. Read-only MCP tool schema cache and agent step output spills under ~/.gemini, ~/.antigravity, ~/.t3, or ~/.config.
	ext := strings.ToLower(filepath.Ext(target))
	if ext == ".json" || ext == ".md" || ext == ".txt" || ext == ".log" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			for _, root := range []string{
				filepath.Join(home, ".gemini"),
				filepath.Join(home, ".antigravity"),
				filepath.Join(home, ".t3"),
				filepath.Join(home, ".config"),
			} {
				if isPathWithinDir(target, root) {
					norm := strings.ToLower(filepath.ToSlash(target))
					if (ext == ".txt" || ext == ".json" || ext == ".log") && strings.Contains(norm, "/.system_generated/steps/") {
						return true
					}
					if ext == ".json" || ext == ".md" {
						search := norm
						for {
							idx := strings.Index(search, "/mcp/")
							if idx < 0 {
								break
							}
							rest := search[idx+len("/mcp/"):]
							dir, _, hasSlash := strings.Cut(rest, "/")
							if hasSlash && isArcSSHServerName(dir) {
								return true
							}
							search = rest
						}
					}
				}
			}
		}
	}

	return false
}

func (r *Runtime) handleACPPermissionRequest(
	permCtx context.Context,
	permWG *sync.WaitGroup,
	client *acpSessionClient,
	runID string,
	tracker *runStatusTracker,
	writes bool,
	workDir string,
	msgID json.RawMessage,
	params json.RawMessage,
) {
	var req struct {
		SessionID string `json:"sessionId"`
		ToolCall  struct {
			ToolCallID string          `json:"toolCallId"`
			Title      string          `json:"title"`
			Name       string          `json:"name"`
			Kind       string          `json:"kind"`
			RawInput   json.RawMessage `json:"rawInput"`
			Meta       struct {
				ToolName string `json:"toolName"`
			} `json:"meta"`
			UnderscoreMeta struct {
				ToolName string `json:"toolName"`
			} `json:"_meta"`
		} `json:"toolCall"`
		ToolName string          `json:"toolName"`
		Name     string          `json:"name"`
		Title    string          `json:"title"`
		Kind     string          `json:"kind"`
		RawInput json.RawMessage `json:"rawInput"`
		Options  []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
			Name     string `json:"name"`
		} `json:"options"`
	}
	_ = json.Unmarshal(params, &req)

	opKind := strings.TrimSpace(req.ToolCall.Kind)
	if opKind == "" {
		opKind = strings.TrimSpace(req.Kind)
	}
	rawInput := req.ToolCall.RawInput
	if len(rawInput) == 0 {
		rawInput = req.RawInput
	}

	candidates := []string{
		strings.TrimSpace(req.ToolCall.Name),
		strings.TrimSpace(req.ToolCall.UnderscoreMeta.ToolName),
		strings.TrimSpace(req.ToolCall.Meta.ToolName),
		strings.TrimSpace(req.ToolName),
		strings.TrimSpace(req.Name),
		strings.TrimSpace(req.ToolCall.Title),
		strings.TrimSpace(req.Title),
	}
	toolName := ""
	readOnlyArcTool := false
	controlled := false
	for _, cand := range candidates {
		if cand == "" {
			continue
		}
		if toolName == "" {
			toolName = cand
		}
		if _, ro, ok := resolveControlledArcSSHTool(cand, rawInput); ok {
			toolName = cand
			readOnlyArcTool = ro
			controlled = true
			break
		}
	}

	if tracker != nil {
		tracker.onNeedsApproval(toolName, "")
	}

	isAskQuestion := strings.EqualFold(strings.TrimSpace(toolName), "ask_question")
	settleAndReply := func(allowed bool, deniedKind string, denyMsg string) {
		chosen := ""
		if allowed {
			for _, opt := range req.Options {
				if opt.Kind == "allow_once" {
					chosen = opt.OptionID
					break
				}
			}
			if chosen == "" {
				for _, opt := range req.Options {
					if strings.HasPrefix(opt.Kind, "allow") && opt.Kind != "allow_always" {
						chosen = opt.OptionID
						break
					}
				}
			}
			if chosen == "" && controlled && readOnlyArcTool {
				for _, opt := range req.Options {
					if strings.HasPrefix(opt.Kind, "allow") {
						chosen = opt.OptionID
						break
					}
				}
			}
		}

		var outcome map[string]any
		if chosen != "" {
			outcome = map[string]any{"outcome": "selected", "optionId": chosen}
		} else {
			rejectOpt := ""
			for _, opt := range req.Options {
				if opt.Kind == "reject_once" || opt.Kind == "reject" || opt.Kind == "deny" {
					rejectOpt = opt.OptionID
					break
				}
			}
			if rejectOpt != "" {
				outcome = map[string]any{"outcome": "selected", "optionId": rejectOpt}
			} else {
				outcome = map[string]any{"outcome": "cancelled"}
			}
			allowed = false
		}

		if !allowed && deniedKind != "" {
			r.recordRunPermissionDenied(runID, toolName, deniedKind)
		}
		if !allowed && req.ToolCall.ToolCallID != "" {
			durMs := r.recordRunToolEnd(runID, req.ToolCall.ToolCallID, toolName, strings.TrimSpace(req.ToolCall.Title), opKind, denyMsg, true)
			r.emit("pi:event", model.PiRunEvent{
				RunID:      runID,
				Type:       "tool_call_end",
				ToolCallID: req.ToolCall.ToolCallID,
				ToolName:   toolName,
				Title:      strings.TrimSpace(req.ToolCall.Title),
				Kind:       opKind,
				ResultText: denyMsg,
				IsError:    true,
				DurationMs: durMs,
			})
		}

		if tracker != nil {
			tracker.onApprovalSettled(allowed, toolName)
		}
		_ = client.sendJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      msgID,
			"result":  map[string]any{"outcome": outcome},
		})
	}

	switch {
	case controlled && readOnlyArcTool:
		// Read-only arcssh_* tools and arcssh_ask_user are safe to invoke and still pass through mcpcore ACL & redaction.
		settleAndReply(true, "", "")
	case controlled:
		// Write arcssh_* tools require AllowWrites=true and are still gated by 7-layer ACLs & desktop approvals.
		if writes {
			settleAndReply(true, "", "")
		} else {
			settleAndReply(false, "readonly", "当前处于只读模式，未启用写入操作；如需执行变更命令请在 AI 助手底部切换为「允许写入」，或改用 arcssh_exec_readonly")
		}
	case isAskQuestion:
		// Always guide the agent to use arcssh_ask_user instead of headless built-in ask_question.
		settleAndReply(false, "policy", "请改用 arcssh MCP 提供的 arcssh_ask_user 工具向用户发起桌面交互问答卡片")
	case r.isTrustedInternalReadRequest(toolName, opKind, rawInput, workDir):
		settleAndReply(true, "", "")
	case r.ExternalPermissionHandler != nil:
		// Async path: never block the main session/update & permission reader loop while awaiting user click.
		handler := r.ExternalPermissionHandler
		extReq := ExternalPermissionRequest{
			RunID:      runID,
			SessionID:  req.SessionID,
			ToolCallID: req.ToolCall.ToolCallID,
			ToolName:   toolName,
			Kind:       opKind,
			RawInput:   rawInput,
		}
		runAsync := func() {
			ok, err := handler(permCtx, extReq)
			if permCtx.Err() != nil && !errors.Is(err, ErrPermissionTimeout) {
				return
			}
			if err == nil && ok {
				settleAndReply(true, "", "")
				return
			}
			if errors.Is(err, ErrPermissionTimeout) {
				settleAndReply(false, "timeout", "外部工具审批超时，未执行该调用")
				return
			}
			settleAndReply(false, "denied", "用户未批准该外部工具调用")
		}
		if permWG != nil {
			permWG.Add(1)
			go func() {
				defer permWG.Done()
				runAsync()
			}()
		} else {
			runAsync()
		}
	default:
		settleAndReply(false, "policy", "已按安全策略拦截该外部工具调用")
	}
}

func extractACPRawValueText(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var obj struct {
		Text    string `json:"text"`
		Delta   string `json:"delta"`
		Output  string `json:"output"`
		Stdout  string `json:"stdout"`
		Stderr  string `json:"stderr"`
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		var parts []string
		for _, cand := range []string{obj.Text, obj.Delta, obj.Output, obj.Stdout, obj.Stderr, obj.Error, obj.Message} {
			if cand != "" {
				parts = append(parts, cand)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, "\n")
		}
	}
	var arr []json.RawMessage
	if json.Unmarshal(raw, &arr) == nil && len(arr) > 0 {
		var parts []string
		for _, elem := range arr {
			if itemText := extractACPToolContentBlock(elem); itemText != "" {
				parts = append(parts, itemText)
			} else if itemText := extractACPRawValueText(elem); itemText != "" {
				parts = append(parts, itemText)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, "\n")
		}
	}
	var pretty any
	if json.Unmarshal(raw, &pretty) == nil {
		if formatted, err := json.MarshalIndent(pretty, "", "  "); err == nil {
			return string(formatted)
		}
	}
	return trimmed
}

func extractACPToolContentBlock(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var block struct {
		Type       string          `json:"type"`
		Text       string          `json:"text"`
		Content    json.RawMessage `json:"content"`
		Path       string          `json:"path"`
		OldText    string          `json:"oldText"`
		NewText    string          `json:"newText"`
		TerminalID string          `json:"terminalId"`
	}
	if json.Unmarshal(raw, &block) != nil {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(block.Type)) {
	case "content":
		if inner := extractACPText(block.Content); inner != "" {
			return inner
		}
		return extractACPRawValueText(block.Content)
	case "text":
		return block.Text
	case "diff":
		var b strings.Builder
		if block.Path != "" {
			b.WriteString("文件: " + block.Path + "\n")
		}
		if block.OldText != "" {
			b.WriteString("- " + strings.ReplaceAll(strings.TrimSpace(block.OldText), "\n", "\n- ") + "\n")
		}
		if block.NewText != "" {
			b.WriteString("+ " + strings.ReplaceAll(strings.TrimSpace(block.NewText), "\n", "\n+ "))
		}
		return strings.TrimSpace(b.String())
	case "terminal":
		if block.TerminalID != "" {
			return fmt.Sprintf("[终端输出: %s]", block.TerminalID)
		}
		return ""
	default:
		if block.Text != "" {
			return block.Text
		}
		return extractACPText(block.Content)
	}
}

func extractACPToolOutput(rawOutput, content json.RawMessage) string {
	outA := strings.TrimSpace(extractACPRawValueText(rawOutput))
	var outB string
	trimmedContent := strings.TrimSpace(string(content))
	if trimmedContent != "" && trimmedContent != "null" {
		if strings.HasPrefix(trimmedContent, "[") {
			var list []json.RawMessage
			if json.Unmarshal(content, &list) == nil {
				var parts []string
				for _, item := range list {
					if part := strings.TrimSpace(extractACPToolContentBlock(item)); part != "" {
						parts = append(parts, part)
					}
				}
				outB = strings.Join(parts, "\n")
			}
		} else {
			outB = strings.TrimSpace(extractACPToolContentBlock(content))
		}
		if outB == "" {
			outB = strings.TrimSpace(extractACPText(content))
		}
	}
	if outA == "" {
		return outB
	}
	if outB == "" || outA == outB || strings.Contains(outA, outB) {
		return outA
	}
	if strings.Contains(outB, outA) {
		return outB
	}
	return outA + "\n" + outB
}

type acpUpdateLocation struct {
	Path string `json:"path"`
	Line int    `json:"line,omitempty"`
}

func buildArgsJSON(rawInput json.RawMessage, locations []acpUpdateLocation) string {
	trimmed := strings.TrimSpace(string(rawInput))
	if trimmed != "" && trimmed != "null" && trimmed != "{}" {
		return trimmed
	}
	if len(locations) > 0 && strings.TrimSpace(locations[0].Path) != "" {
		locPayload := map[string]any{"path": strings.TrimSpace(locations[0].Path)}
		if locations[0].Line > 0 {
			locPayload["line"] = locations[0].Line
		}
		if b, err := json.Marshal(locPayload); err == nil {
			return string(b)
		}
	}
	return "{}"
}

func (r *Runtime) handleACPUpdate(runID string, driver storedDriver, driverFP string, coalescer *deltaCoalescer, params json.RawMessage) {
	var envelope struct {
		Update struct {
			SessionUpdate string              `json:"sessionUpdate"`
			Type          string              `json:"type"`
			Content       json.RawMessage     `json:"content"`
			Text          string              `json:"text"`
			Delta         string              `json:"delta"`
			ToolCallID    string              `json:"toolCallId"`
			Title         string              `json:"title"`
			Name          string              `json:"name"`
			Kind          string              `json:"kind"`
			Status        string              `json:"status"`
			RawInput      json.RawMessage     `json:"rawInput"`
			RawOutput     json.RawMessage     `json:"rawOutput"`
			Locations     []acpUpdateLocation `json:"locations"`
			Entries       []model.AiPlanEntry `json:"entries"`
			ConfigOptions json.RawMessage     `json:"configOptions"`
			Meta          struct {
				ToolName string `json:"toolName"`
			} `json:"meta"`
			UnderscoreMeta struct {
				ToolName string `json:"toolName"`
			} `json:"_meta"`
		} `json:"update"`
		// Also accept flat update payloads used by some ACP adapters.
		SessionUpdate string              `json:"sessionUpdate"`
		Type          string              `json:"type"`
		Content       json.RawMessage     `json:"content"`
		Text          string              `json:"text"`
		Delta         string              `json:"delta"`
		Entries       []model.AiPlanEntry `json:"entries"`
		ConfigOptions json.RawMessage     `json:"configOptions"`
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

	tracker := r.trackerForRun(runID)
	if uUsage, inc := extractACPUsage(params); uUsage != nil && tracker != nil {
		tracker.recordUsage(uUsage, inc)
	}

	resolveToolMeta := func() (toolName, title, opKind string) {
		title = strings.TrimSpace(u.Title)
		opKind = strings.ToLower(strings.TrimSpace(u.Kind))
		toolName = strings.TrimSpace(u.Name)
		if toolName == "" {
			toolName = strings.TrimSpace(u.UnderscoreMeta.ToolName)
		}
		if toolName == "" {
			toolName = strings.TrimSpace(u.Meta.ToolName)
		}
		if toolName == "" {
			toolName = title
		}
		if toolName == "" {
			toolName = "tool"
		}
		return toolName, title, opKind
	}

	switch kind {
	case "agent_message_chunk", "text_delta", "message":
		if text == "" {
			return
		}
		if tracker != nil {
			tracker.onText()
		}
		r.recordRunText(runID, text)
		if coalescer != nil {
			coalescer.Push("text_delta", text)
		} else {
			r.emit("pi:event", model.PiRunEvent{RunID: runID, Type: "text_delta", Text: text})
		}
	case "agent_thought_chunk", "thinking_delta", "thought":
		if text == "" {
			return
		}
		if tracker != nil {
			tracker.onThinking()
		}
		r.recordRunThinking(runID, text)
		if coalescer != nil {
			coalescer.Push("thinking_delta", text)
		} else {
			r.emit("pi:event", model.PiRunEvent{RunID: runID, Type: "thinking_delta", Text: text})
		}
	case "tool_call":
		if coalescer != nil {
			coalescer.Flush()
		}
		toolName, title, opKind := resolveToolMeta()
		argsJSON := buildArgsJSON(u.RawInput, u.Locations)
		if tracker != nil {
			tracker.onToolStart(toolName)
		}
		r.recordRunToolStart(runID, u.ToolCallID, toolName, title, opKind, argsJSON)
		r.emit("pi:event", model.PiRunEvent{
			RunID:      runID,
			Type:       "tool_call_start",
			ToolCallID: u.ToolCallID,
			ToolName:   toolName,
			Title:      title,
			Kind:       opKind,
			ArgsJSON:   argsJSON,
		})
		status := strings.ToLower(strings.TrimSpace(u.Status))
		if status == "completed" || status == "done" || status == "succeeded" || status == "failed" || status == "error" {
			isErr := status == "failed" || status == "error"
			resText := extractACPToolOutput(u.RawOutput, u.Content)
			durMs := r.recordRunToolEnd(runID, u.ToolCallID, toolName, title, opKind, resText, isErr)
			if tracker != nil {
				tracker.onToolEnd()
			}
			r.emit("pi:event", model.PiRunEvent{
				RunID:      runID,
				Type:       "tool_call_end",
				ToolCallID: u.ToolCallID,
				ToolName:   toolName,
				Title:      title,
				Kind:       opKind,
				ResultText: resText,
				IsError:    isErr,
				DurationMs: durMs,
			})
		}
	case "tool_call_update":
		if coalescer != nil {
			coalescer.Flush()
		}
		toolName, title, opKind := resolveToolMeta()
		argsJSON := buildArgsJSON(u.RawInput, u.Locations)
		status := strings.ToLower(strings.TrimSpace(u.Status))
		resText := extractACPToolOutput(u.RawOutput, u.Content)

		isTerminalSuccess := status == "completed" || status == "done" || status == "succeeded" || status == "success" ||
			(status == "" && len(strings.TrimSpace(string(u.RawOutput))) > 0)
		isTerminalErr := status == "failed" || status == "error" || status == "denied" || status == "rejected" || status == "cancelled" || status == "canceled"

		if isTerminalSuccess || isTerminalErr {
			if argsJSON != "{}" {
				r.recordRunToolUpdate(runID, u.ToolCallID, toolName, title, opKind, argsJSON, "", "")
			}
			if isTerminalErr && resText == "" {
				resText = "Tool execution failed (" + status + ")"
			}
			durMs := r.recordRunToolEnd(runID, u.ToolCallID, toolName, title, opKind, resText, isTerminalErr)
			if tracker != nil {
				tracker.onToolEnd()
			}
			r.emit("pi:event", model.PiRunEvent{
				RunID:      runID,
				Type:       "tool_call_end",
				ToolCallID: u.ToolCallID,
				ToolName:   toolName,
				Title:      title,
				Kind:       opKind,
				ArgsJSON:   argsJSON,
				ResultText: resText,
				IsError:    isTerminalErr,
				DurationMs: durMs,
			})
			return
		}

		r.recordRunToolUpdate(runID, u.ToolCallID, toolName, title, opKind, argsJSON, resText, status)
		r.emit("pi:event", model.PiRunEvent{
			RunID:      runID,
			Type:       "tool_call_update",
			ToolCallID: u.ToolCallID,
			ToolName:   toolName,
			Title:      title,
			Kind:       opKind,
			Status:     status,
			ArgsJSON:   argsJSON,
			ResultText: resText,
		})
	case "plan", "plan_update":
		if coalescer != nil {
			coalescer.Flush()
		}
		entries := u.Entries
		if len(entries) == 0 {
			entries = envelope.Entries
		}
		if len(entries) > 0 {
			r.recordRunPlan(runID, entries)
			r.emit("pi:event", model.PiRunEvent{
				RunID: runID,
				Type:  "plan_update",
				Plan:  slices.Clone(entries),
			})
		}
	case "usage_update", "token_usage", "usage":
		if uUsage, inc := extractACPUsage(params); uUsage != nil && tracker != nil {
			tracker.recordUsage(uUsage, inc)
		}
	case "config_option_update", "config_options_update":
		rawCfg := u.ConfigOptions
		if len(rawCfg) == 0 {
			rawCfg = envelope.ConfigOptions
		}
		if len(rawCfg) > 0 && driver.ID != "" {
			models, _, curModel, thinkLevels, _, _ := parseACPConfigOptionsList(rawCfg)
			if len(models) > 0 {
				spec, hasSpec := lookupSpecByDriver(driver)
				liveRes := model.AgentModelListResult{
					DriverID:       driver.ID,
					Models:         models,
					CurrentModel:   curModel,
					ThinkingLevels: thinkLevels,
					Source:         "acp-live",
				}
				if hasSpec {
					liveRes.LoginCmd = spec.loginCmd
				}
				r.storeLiveModelCache(driver.ID, driverFP, liveRes)
			}
		}
	}
}
