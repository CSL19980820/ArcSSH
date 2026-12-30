package piagent

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/model"
	"arcssh/internal/store"
	"arcssh/internal/version"
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	modelMemoryCacheTTL = 5 * time.Minute
	modelDiskCacheTTL   = 24 * time.Hour
	warmWorkerIdleTTL   = 10 * time.Minute
	deltaCoalesceWindow = 32 * time.Millisecond
	deltaCoalesceBytes  = 512
	modelsCacheFileName = "pi-models-cache.json"
)

// driverFullFingerprint hashes command, args, workDir, and resolved driver environment
// so caches and warm workers never leak across configuration or environment changes.
func driverFullFingerprint(d storedDriver, env map[string]string) string {
	h := sha256.New()
	_, _ = h.Write([]byte(strings.TrimSpace(d.Command)))
	_, _ = h.Write([]byte{0})
	for _, a := range d.Args {
		_, _ = h.Write([]byte(a))
		_, _ = h.Write([]byte{0})
	}
	_, _ = h.Write([]byte{1})
	_, _ = h.Write([]byte(strings.TrimSpace(d.WorkDir)))
	_, _ = h.Write([]byte{2})
	if len(env) > 0 {
		for _, k := range slices.Sorted(maps.Keys(env)) {
			_, _ = h.Write([]byte(k))
			_, _ = h.Write([]byte{'='})
			_, _ = h.Write([]byte(env[k]))
			_, _ = h.Write([]byte{0})
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

type persistedModelCacheEntry struct {
	Fingerprint string                     `json:"fingerprint"`
	FetchedAt   int64                      `json:"fetchedAt"`
	Result      model.AgentModelListResult `json:"result"`
}

func (r *Runtime) modelCacheFilePath() string {
	if strings.TrimSpace(r.dir) == "" {
		return ""
	}
	return filepath.Join(r.dir, modelsCacheFileName)
}

func (r *Runtime) loadModelDiskCacheLocked() {
	if r.modelDiskLoaded {
		return
	}
	r.modelDiskLoaded = true
	p := r.modelCacheFilePath()
	if p == "" {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return
	}
	var disk map[string]persistedModelCacheEntry
	if json.Unmarshal(raw, &disk) != nil {
		return
	}
	now := time.Now()
	for id, entry := range disk {
		if entry.Fingerprint == "" || entry.Result.Source != "acp-live" || len(entry.Result.Models) == 0 {
			continue
		}
		fetched := time.UnixMilli(entry.FetchedAt)
		if entry.FetchedAt <= 0 || now.Sub(fetched) > modelDiskCacheTTL {
			continue
		}
		if _, exists := r.modelCache[id]; !exists {
			r.modelCache[id] = cachedModelList{
				result:      entry.Result,
				fingerprint: entry.Fingerprint,
				fetchedAt:   fetched,
			}
		}
	}
}

func (r *Runtime) persistModelCacheSnapshot(snapshot map[string]persistedModelCacheEntry) {
	p := r.modelCacheFilePath()
	if p == "" {
		return
	}
	if len(snapshot) == 0 {
		_ = os.Remove(p)
		return
	}
	data, err := json.Marshal(snapshot)
	if err != nil {
		return
	}
	_ = store.WriteAtomic(p, data)
}

func (r *Runtime) storeLiveModelCache(driverID, fp string, res model.AgentModelListResult) {
	if driverID == "" || fp == "" || res.Source != "acp-live" || len(res.Models) == 0 {
		return
	}
	now := time.Now()
	r.modelCacheMu.Lock()
	r.loadModelDiskCacheLocked()
	r.modelCache[driverID] = cachedModelList{
		result:      res,
		fingerprint: fp,
		fetchedAt:   now,
	}
	snap := r.buildPersistedModelCacheLocked(now)
	r.modelCacheMu.Unlock()
	r.persistModelCacheSnapshot(snap)
}

func (r *Runtime) clearModelCacheForDriver(driverID string) {
	now := time.Now()
	r.modelCacheMu.Lock()
	r.loadModelDiskCacheLocked()
	if driverID == "" {
		clear(r.modelCache)
	} else {
		delete(r.modelCache, driverID)
	}
	snap := r.buildPersistedModelCacheLocked(now)
	r.modelCacheMu.Unlock()
	r.persistModelCacheSnapshot(snap)
}

func (r *Runtime) buildPersistedModelCacheLocked(now time.Time) map[string]persistedModelCacheEntry {
	out := make(map[string]persistedModelCacheEntry, len(r.modelCache))
	for id, item := range r.modelCache {
		if item.fingerprint == "" || item.result.Source != "acp-live" || len(item.result.Models) == 0 {
			continue
		}
		if now.Sub(item.fetchedAt) > modelDiskCacheTTL {
			continue
		}
		out[id] = persistedModelCacheEntry{
			Fingerprint: item.fingerprint,
			FetchedAt:   item.fetchedAt.UnixMilli(),
			Result:      item.result,
		}
	}
	return out
}

func (r *Runtime) lookupCachedModels(driver storedDriver, fp string) (res model.AgentModelListResult, hit bool, stale bool) {
	r.modelCacheMu.Lock()
	r.loadModelDiskCacheLocked()
	cached, ok := r.modelCache[driver.ID]
	r.modelCacheMu.Unlock()
	if !ok || cached.fingerprint != fp || cached.result.Source != "acp-live" || len(cached.result.Models) == 0 {
		return model.AgentModelListResult{}, false, false
	}
	age := time.Since(cached.fetchedAt)
	if age > modelDiskCacheTTL {
		return model.AgentModelListResult{}, false, false
	}
	out := cached.result
	out.Models = slices.Clone(cached.result.Models)
	out.ThinkingLevels = slices.Clone(cached.result.ThinkingLevels)
	out.Source = "cached"
	if driver.Model != "" {
		out.CurrentModel = driver.Model
	}
	return out, true, age >= modelMemoryCacheTTL
}

// ============================================================================
// Persistent warm ACP worker pool (process + native session reuse)
// ============================================================================

type warmACPWorker struct {
	driverID        string
	fingerprint     string
	client          *acpSessionClient
	procCancel      context.CancelFunc
	lease           *mcpbridge.PiTokenLease
	managedWorkDir  string
	workDir         string
	hasSession      bool
	meta            acpSessionMeta
	appSessionID    string
	writes          bool
	locale          string
	appliedModel    string
	appliedThinking string
	lastUsed        time.Time
}

func (w *warmACPWorker) alive() bool {
	return w != nil && w.client != nil && w.client.proc != nil && !w.client.proc.exited()
}

func (w *warmACPWorker) close() {
	if w == nil {
		return
	}
	if w.lease != nil {
		w.lease.Close()
		w.lease = nil
	}
	if w.procCancel != nil {
		w.procCancel()
		w.procCancel = nil
	}
	if w.client != nil && w.client.proc != nil {
		_ = w.client.proc.close()
	}
	w.client = nil
	if w.managedWorkDir != "" {
		_ = os.RemoveAll(w.managedWorkDir)
		w.managedWorkDir = ""
	}
}

type driverWorkerSlot struct {
	mu     sync.Mutex
	worker *warmACPWorker
}

type inflightModelProbe struct {
	done chan struct{}
	res  model.AgentModelListResult
}

func (r *Runtime) slotForDriver(driverID string) *driverWorkerSlot {
	r.poolMu.Lock()
	defer r.poolMu.Unlock()
	if r.warmSlots == nil {
		r.warmSlots = map[string]*driverWorkerSlot{}
	}
	s, ok := r.warmSlots[driverID]
	if !ok {
		s = &driverWorkerSlot{}
		r.warmSlots[driverID] = s
	}
	return s
}

func (r *Runtime) startPoolReaperLocked() {
	if r.reaperStarted || r.root == nil {
		return
	}
	r.reaperStarted = true
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-r.root.Done():
				r.closeAllWarmWorkers()
				return
			case <-ticker.C:
				r.reapIdleWarmWorkers()
			}
		}
	}()
}

func (r *Runtime) reapIdleWarmWorkers() {
	r.poolMu.Lock()
	slots := make([]*driverWorkerSlot, 0, len(r.warmSlots))
	for _, s := range r.warmSlots {
		slots = append(slots, s)
	}
	r.poolMu.Unlock()

	now := time.Now()
	for _, s := range slots {
		if !s.mu.TryLock() {
			continue
		}
		if s.worker != nil && (!s.worker.alive() || now.Sub(s.worker.lastUsed) >= warmWorkerIdleTTL) {
			s.worker.close()
			s.worker = nil
		}
		s.mu.Unlock()
	}
}

func (r *Runtime) invalidateWarmWorker(driverID string) {
	r.poolMu.Lock()
	var targets []*driverWorkerSlot
	if driverID == "" {
		for _, s := range r.warmSlots {
			targets = append(targets, s)
		}
	} else if s, ok := r.warmSlots[driverID]; ok {
		targets = []*driverWorkerSlot{s}
	}
	r.poolMu.Unlock()

	for _, s := range targets {
		s.mu.Lock()
		if s.worker != nil {
			s.worker.close()
			s.worker = nil
		}
		s.mu.Unlock()
	}
}

// resetWarmAppSession drops the native session binding when the app-level session is deleted
// or rewound (undo), while keeping the expensive underlying ACP process warm for instant reuse.
func (r *Runtime) resetWarmAppSession(appSessionID string) {
	if strings.TrimSpace(appSessionID) == "" {
		return
	}
	r.poolMu.Lock()
	slots := make([]*driverWorkerSlot, 0, len(r.warmSlots))
	for _, s := range r.warmSlots {
		slots = append(slots, s)
	}
	r.poolMu.Unlock()

	for _, s := range slots {
		if !s.mu.TryLock() {
			continue
		}
		if s.worker != nil && s.worker.appSessionID == appSessionID {
			s.worker.appSessionID = ""
			s.worker.hasSession = false
		}
		s.mu.Unlock()
	}
}

func (r *Runtime) closeAllWarmWorkers() {
	r.invalidateWarmWorker("")
}

func (r *Runtime) buildMcpServersForLease(ep mcpbridge.Endpoint, writes bool) []acpMcpServer {
	if ep.URL == "" || ep.Token == "" || !file(r.binary) {
		return []acpMcpServer{}
	}
	return []acpMcpServer{
		{
			Name:    "arcssh",
			Command: r.binary,
			Args:    []string{},
			Env: []acpEnvEntry{
				{Name: "ARCSSH_DATA_DIR", Value: r.dir},
				{Name: "ARCSSH_MCP_BRIDGE_URL", Value: ep.URL},
				{Name: "ARCSSH_MCP_BRIDGE_TOKEN", Value: ep.Token},
				{Name: "ARCSSH_MCP_ALLOW_WRITES", Value: fmt.Sprint(writes)},
			},
		},
	}
}

func (r *Runtime) spawnWarmWorker(
	callCtx context.Context,
	driver storedDriver,
	env map[string]string,
	fp string,
	locale string,
) (*warmACPWorker, error) {
	exe, err := ResolveExecutable(driver.Command)
	if err != nil {
		return nil, err
	}

	workDir := strings.TrimSpace(driver.WorkDir)
	managedDir := ""
	if workDir == "" {
		tmp, tmpErr := os.MkdirTemp("", "arcssh-acp-*")
		if tmpErr != nil {
			return nil, tmpErr
		}
		workDir = tmp
		managedDir = tmp
		if locale != "" {
			seedTempWorkspaceLocaleRules(workDir, locale)
		}
	}

	var lease *mcpbridge.PiTokenLease
	if r.bridge != nil {
		var lErr error
		lease, lErr = r.bridge.RegisterManagedPiToken()
		if lErr != nil {
			if managedDir != "" {
				_ = os.RemoveAll(managedDir)
			}
			return nil, lErr
		}
	}

	runEnv := make(map[string]string, len(env)+5)
	for k, v := range env {
		runEnv[k] = v
	}
	runEnv["ARCSSH_DATA_DIR"] = r.dir
	runEnv["ARCSSH_MCP_PROGRAM"] = r.binary
	if lease != nil {
		ep := lease.Endpoint()
		runEnv["ARCSSH_MCP_BRIDGE_URL"] = ep.URL
		runEnv["ARCSSH_MCP_BRIDGE_TOKEN"] = ep.Token
	}

	mergedEnv := inheritSafeBaseEnv(runEnv)
	block := make([]string, 0, len(mergedEnv))
	for k, v := range mergedEnv {
		block = append(block, k+"="+v)
	}

	rootCtx := r.root
	if rootCtx == nil {
		rootCtx = context.Background()
	}
	procCtx, procCancel := context.WithCancel(rootCtx)
	p, err := startProcess(procCtx, exe, slices.Clone(driver.Args), block, workDir)
	if err != nil {
		procCancel()
		if lease != nil {
			lease.Close()
		}
		if managedDir != "" {
			_ = os.RemoveAll(managedDir)
		}
		return nil, err
	}

	client := &acpSessionClient{
		proc:   p,
		reader: bufio.NewReaderSize(p.out, 64*1024),
		driver: driver,
	}

	w := &warmACPWorker{
		driverID:       driver.ID,
		fingerprint:    fp,
		client:         client,
		procCancel:     procCancel,
		lease:          lease,
		managedWorkDir: managedDir,
		workDir:        workDir,
		locale:         locale,
		lastUsed:       time.Now(),
	}

	stopAbort := context.AfterFunc(callCtx, procCancel)
	initID := client.allocID()
	sendErr := client.sendJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      initID,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion":    1,
			"clientInfo":         map[string]any{"name": "ArcSSH", "version": version.Version},
			"clientCapabilities": map[string]any{},
		},
	})
	if sendErr != nil {
		stopAbort()
		w.close()
		return nil, fmt.Errorf("ACP initialize 发送失败: %w", sendErr)
	}

	for {
		msg, rErr := client.readNext(callCtx)
		if rErr != nil {
			stopAbort()
			w.close()
			return nil, rErr
		}
		if jsonIDEquals(msg.ID, initID) {
			if msg.Error != nil {
				stopAbort()
				w.close()
				return nil, fmt.Errorf("ACP initialize 被拒绝: %s", msg.Error.Message)
			}
			break
		}
	}
	if !stopAbort() {
		w.close()
		if callCtx.Err() != nil {
			return nil, callCtx.Err()
		}
		return nil, context.Canceled
	}

	r.poolMu.Lock()
	r.startPoolReaperLocked()
	r.poolMu.Unlock()

	return w, nil
}

// Only transport failures during session setup can be retried on a fresh worker.
type sessionOpenTransportError struct{ error }

func (e *sessionOpenTransportError) Unwrap() error { return e.error }

func (c *acpSessionClient) openSession(
	ctx context.Context,
	workDir string,
	mcpServers []acpMcpServer,
) (acpSessionMeta, error) {
	if mcpServers == nil {
		mcpServers = []acpMcpServer{}
	}
	newSessID := c.allocID()
	if err := c.sendJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      newSessID,
		"method":  "session/new",
		"params": map[string]any{
			"cwd":        workDir,
			"mcpServers": mcpServers,
		},
	}); err != nil {
		return acpSessionMeta{}, &sessionOpenTransportError{fmt.Errorf("ACP session/new 发送失败: %w", err)}
	}

	for {
		msg, rErr := c.readNext(ctx)
		if rErr != nil {
			return acpSessionMeta{}, &sessionOpenTransportError{rErr}
		}
		if jsonIDEquals(msg.ID, newSessID) {
			if msg.Error != nil {
				if isAuthRequiredMessage(msg.Error.Code, msg.Error.Message) {
					loginHint := ""
					if spec, ok := lookupSpecByDriver(c.driver); ok && spec.loginCmd != "" {
						loginHint = fmt.Sprintf("（请在终端执行 `%s` 登录）", spec.loginCmd)
					}
					return acpSessionMeta{}, fmt.Errorf("ACP session/new 失败 [%d]: %s%s", msg.Error.Code, msg.Error.Message, loginHint)
				}
				return acpSessionMeta{}, fmt.Errorf("ACP session/new 失败: %s", msg.Error.Message)
			}
			meta := parseACPSessionNewResult(msg.Result)
			if meta.SessionID == "" {
				meta.SessionID = "acp-session"
			}
			return meta, nil
		}
	}
}

// WarmupDriver pre-spawns the active driver's ACP process and warms its initial session in
// the background so the first user prompt starts with near-zero startup latency.
func (r *Runtime) WarmupDriver(ctx context.Context, driverID, locale string) {
	cfg, driver, env, err := r.Config.resolveDriver(driverID)
	if err != nil || !driver.Enabled {
		return
	}
	fp := driverFullFingerprint(driver, env)
	slot := r.slotForDriver(driver.ID)
	if !slot.mu.TryLock() {
		// Driver is already busy running a prompt or probe; skip duplicate warmup.
		return
	}
	defer slot.mu.Unlock()

	normLocale := resolvePromptLocale(locale, "")
	var w *warmACPWorker
	if slot.worker != nil && slot.worker.fingerprint == fp && slot.worker.alive() {
		if slot.worker.hasSession && (slot.worker.appSessionID != "" || slot.worker.locale == normLocale) {
			slot.worker.lastUsed = time.Now()
			return
		}
		// Reuse the already-warm process, refresh locale workspace rules and open a matching prewarmed session.
		w = slot.worker
		if w.managedWorkDir != "" && w.locale != normLocale {
			seedTempWorkspaceLocaleRules(w.managedWorkDir, normLocale)
		}
	} else if slot.worker != nil {
		slot.worker.close()
		slot.worker = nil
	}

	timeout := 20 * time.Second
	argsLower := strings.ToLower(strings.Join(driver.Args, " "))
	if driver.AdapterKind == "npx" || strings.Contains(argsLower, "codex-acp") || strings.Contains(argsLower, "claude-code-acp") || strings.Contains(argsLower, "claude-agent-acp") {
		timeout = 30 * time.Second
	}
	warmCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if w == nil {
		w, err = r.spawnWarmWorker(warmCtx, driver, env, fp, normLocale)
		if err != nil {
			return
		}
	}

	stopAbort := context.AfterFunc(warmCtx, w.procCancel)
	var mcpServers []acpMcpServer
	if w.lease != nil {
		mcpServers = r.buildMcpServersForLease(w.lease.Endpoint(), cfg.AllowWrites)
	}
	meta, err := w.client.openSession(warmCtx, w.workDir, mcpServers)
	if !stopAbort() || err != nil {
		if err != nil && isAuthRequiredMessage(0, err.Error()) {
			r.clearModelCacheForDriver(driver.ID)
		}
		w.close()
		if slot.worker == w {
			slot.worker = nil
		}
		return
	}

	w.meta = meta
	w.hasSession = true
	w.writes = cfg.AllowWrites
	w.locale = normLocale
	w.appSessionID = ""
	w.appliedModel = meta.CurrentModel
	w.appliedThinking = meta.CurrentThinking
	w.lastUsed = time.Now()

	if len(meta.Models) > 0 {
		spec, hasSpec := lookupSpecByDriver(driver)
		res := model.AgentModelListResult{
			DriverID:       driver.ID,
			Models:         meta.Models,
			CurrentModel:   driver.Model,
			ThinkingLevels: meta.ThinkingLevels,
			Source:         "acp-live",
		}
		if res.CurrentModel == "" {
			res.CurrentModel = meta.CurrentModel
		}
		if hasSpec {
			res.LoginCmd = spec.loginCmd
		}
		r.storeLiveModelCache(driver.ID, fp, res)
	}

	if w.alive() {
		slot.worker = w
	} else {
		w.close()
		if slot.worker == w {
			slot.worker = nil
		}
	}
}

// ============================================================================
// Streaming delta micro-batcher (reduces Wails IPC bridge pressure by 10x-30x)
// ============================================================================

type deltaCoalescer struct {
	mu          sync.Mutex
	runID       string
	emit        func(string, any)
	pendingType string
	buf         strings.Builder
	timer       *time.Timer
	closed      bool
}

func newDeltaCoalescer(runID string, emit func(string, any)) *deltaCoalescer {
	return &deltaCoalescer{runID: runID, emit: emit}
}

func (d *deltaCoalescer) Push(evType, text string) {
	if d == nil || text == "" {
		return
	}
	var flushEv *model.PiRunEvent
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return
	}
	if d.pendingType != "" && d.pendingType != evType {
		flushEv = d.takePendingLocked()
	}
	d.pendingType = evType
	d.buf.WriteString(text)
	if d.buf.Len() >= deltaCoalesceBytes {
		ev := d.takePendingLocked()
		d.mu.Unlock()
		if flushEv != nil && d.emit != nil {
			d.emit("pi:event", *flushEv)
		}
		if ev != nil && d.emit != nil {
			d.emit("pi:event", *ev)
		}
		return
	}
	if d.timer == nil {
		d.timer = time.AfterFunc(deltaCoalesceWindow, d.Flush)
	}
	d.mu.Unlock()

	if flushEv != nil && d.emit != nil {
		d.emit("pi:event", *flushEv)
	}
}

func (d *deltaCoalescer) takePendingLocked() *model.PiRunEvent {
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
	if d.pendingType == "" || d.buf.Len() == 0 {
		d.pendingType = ""
		d.buf.Reset()
		return nil
	}
	ev := &model.PiRunEvent{
		RunID: d.runID,
		Type:  d.pendingType,
		Text:  d.buf.String(),
	}
	d.pendingType = ""
	d.buf.Reset()
	return ev
}

func (d *deltaCoalescer) Flush() {
	if d == nil {
		return
	}
	d.mu.Lock()
	ev := d.takePendingLocked()
	d.mu.Unlock()
	if ev != nil && d.emit != nil {
		d.emit("pi:event", *ev)
	}
}

func (d *deltaCoalescer) Close() {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.closed = true
	ev := d.takePendingLocked()
	d.mu.Unlock()
	if ev != nil && d.emit != nil {
		d.emit("pi:event", *ev)
	}
}
