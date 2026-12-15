package piagent

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"arcssh/internal/store"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/google/uuid"
)

type storedDriver struct {
	ID            string            `json:"id"`
	Name          string            `json:"name"`
	Protocol      string            `json:"protocol"`
	Command       string            `json:"command"`
	Args          []string          `json:"args,omitempty"`
	Env           map[string]string `json:"env,omitempty"` // protected values via crypto.ProtectString
	WorkDir       string            `json:"workDir,omitempty"`
	Model         string            `json:"model,omitempty"`
	ThinkingLevel string            `json:"thinkingLevel,omitempty"`
	AdapterKind   string            `json:"adapterKind,omitempty"`
	Enabled       bool              `json:"enabled"`
	IsDefault     bool              `json:"isDefault,omitempty"`
	Builtin       bool              `json:"builtin,omitempty"`
}

type settings struct {
	CLIPath               string            `json:"cliPath"`
	Model                 string            `json:"model"`
	ThinkingLevel         string            `json:"thinkingLevel"`
	AllowWrites           bool              `json:"allowWrites"`
	Env                   map[string]string `json:"env"`
	ActiveDriverID        string            `json:"activeDriverId,omitempty"`
	Drivers               []storedDriver    `json:"drivers,omitempty"`
	DisabledBuiltinSkills []string          `json:"disabledBuiltinSkills,omitempty"`
	DisabledCustomSkills  []string          `json:"disabledCustomSkills,omitempty"`
	EnabledExternalSkills []string          `json:"enabledExternalSkills,omitempty"`
}

type Config struct {
	file string
	mu   sync.Mutex
}

func NewConfig(dir string) *Config { return &Config{file: filepath.Join(dir, "pi-config.json")} }

func normalizeDriversList(v *settings) {
	filtered := make([]storedDriver, 0, len(v.Drivers))
	seen := make(map[string]bool, len(v.Drivers))
	for _, d := range v.Drivers {
		id := strings.TrimSpace(d.ID)
		if id == "" {
			continue
		}
		// Migrate away from removed built-in Pi RPC driver.
		if id == "pi" && (d.Builtin || strings.EqualFold(strings.TrimSpace(d.Protocol), "pi-rpc")) {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(d.Protocol), "pi-rpc") {
			continue
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		d.ID = id
		d.Builtin = false
		d.Protocol = "acp-stdio"
		filtered = append(filtered, d)
	}
	v.Drivers = filtered

	if strings.TrimSpace(v.ActiveDriverID) == "pi" {
		v.ActiveDriverID = ""
	}
	activeFound := false
	for i := range v.Drivers {
		isAct := v.Drivers[i].ID == v.ActiveDriverID && v.Drivers[i].Enabled
		v.Drivers[i].IsDefault = isAct
		if isAct {
			activeFound = true
		}
	}
	if !activeFound {
		v.ActiveDriverID = ""
		for i := range v.Drivers {
			if v.Drivers[i].Enabled {
				v.ActiveDriverID = v.Drivers[i].ID
				v.Drivers[i].IsDefault = true
				activeFound = true
				break
			}
		}
		if !activeFound && len(v.Drivers) > 0 {
			v.ActiveDriverID = v.Drivers[0].ID
			v.Drivers[0].IsDefault = true
		}
	}
}

func (c *Config) read() (settings, error) {
	v := settings{
		Model:         "default",
		ThinkingLevel: "medium",
		Env:           map[string]string{},
	}
	b, err := os.ReadFile(c.file)
	if errors.Is(err, os.ErrNotExist) {
		normalizeDriversList(&v)
		return v, nil
	}
	if err != nil {
		return v, err
	}
	if err = json.Unmarshal(b, &v); err != nil {
		return v, err
	}
	if v.Env == nil {
		v.Env = map[string]string{}
	}
	normalizeDriversList(&v)
	return v, nil
}

func maskDriverEnv(env map[string]string) map[string]string {
	if len(env) == 0 {
		return nil
	}
	out := make(map[string]string, len(env))
	for k, val := range env {
		if val != "" {
			out[k] = "***"
		}
	}
	return out
}

func (v settings) view() model.PiConfigView {
	out := model.PiConfigView{
		CLIPath:        v.CLIPath,
		Model:          v.Model,
		ThinkingLevel:  v.ThinkingLevel,
		AllowWrites:    v.AllowWrites,
		Env:            []model.PiEnvItemView{},
		ActiveDriverID: v.ActiveDriverID,
		Drivers:        make([]model.AgentDriverConfig, 0, len(v.Drivers)),
	}
	for _, k := range slices.Sorted(maps.Keys(v.Env)) {
		out.Env = append(out.Env, model.PiEnvItemView{Key: k, HasValue: v.Env[k] != ""})
	}
	for _, d := range v.Drivers {
		out.Drivers = append(out.Drivers, model.AgentDriverConfig{
			ID:            d.ID,
			Name:          d.Name,
			Protocol:      d.Protocol,
			Command:       d.Command,
			Args:          slices.Clone(d.Args),
			Env:           maskDriverEnv(d.Env),
			WorkDir:       d.WorkDir,
			Model:         d.Model,
			ThinkingLevel: d.ThinkingLevel,
			AdapterKind:   d.AdapterKind,
			Enabled:       d.Enabled,
			IsDefault:     d.IsDefault,
			Builtin:       false,
		})
	}
	return out
}

func (c *Config) Get() (model.PiConfigView, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	return v.view(), err
}

var envKey = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)

func validKey(k string) bool {
	return envKey.MatchString(k) && !strings.HasPrefix(k, "ARCSSH_") && k != "NODE_OPTIONS" && k != "NODE_EXTRA_CA_CERTS" && k != "ELECTRON_RUN_AS_NODE"
}

func normalizeDriverProtocol(p string) (string, error) {
	p = strings.ToLower(strings.TrimSpace(p))
	if p == "" || p == "acp-stdio" {
		return "acp-stdio", nil
	}
	if p == "pi-rpc" {
		return "", errors.New("内置 Pi RPC 已移除，请统一使用标准 ACP (acp-stdio) 驱动")
	}
	return "", fmt.Errorf("unsupported agent driver protocol %q (expected acp-stdio)", p)
}

func protectDriverEnv(incoming map[string]string, existing map[string]string) (map[string]string, error) {
	if len(incoming) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(incoming))
	for rawKey, val := range incoming {
		k := strings.ToUpper(strings.TrimSpace(rawKey))
		if !validKey(k) {
			return nil, fmt.Errorf("reserved or invalid agent driver env key %q", k)
		}
		if strings.ContainsRune(val, 0) {
			return nil, errors.New("invalid env value")
		}
		if val == "***" && existing != nil && existing[k] != "" {
			out[k] = existing[k]
			continue
		}
		if val == "" {
			continue
		}
		protected, err := crypto.ProtectString(val)
		if err != nil {
			return nil, err
		}
		out[k] = protected
	}
	return out, nil
}

func unprotectEnvMap(stored map[string]string) (map[string]string, error) {
	out := make(map[string]string, len(stored))
	for k, b := range stored {
		if !validKey(k) {
			return nil, errors.New("invalid stored environment key")
		}
		value, err := crypto.UnprotectString(b)
		if err != nil {
			return nil, err
		}
		out[k] = value
	}
	return out, nil
}

func (c *Config) Save(req model.PiConfigSaveRequest) (model.PiConfigView, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return model.PiConfigView{}, err
	}
	if v.Env == nil {
		v.Env = map[string]string{}
	}
	v.CLIPath, v.Model, v.ThinkingLevel, v.AllowWrites = req.CLIPath, req.Model, req.ThinkingLevel, req.AllowWrites
	for _, m := range req.Env {
		k := strings.ToUpper(m.Key)
		if !validKey(k) {
			return model.PiConfigView{}, fmt.Errorf("reserved or invalid environment key %q", k)
		}
		switch m.Action {
		case "keep":
		case "clear":
			delete(v.Env, k)
		case "set":
			if strings.ContainsRune(m.Value, 0) {
				return model.PiConfigView{}, errors.New("invalid env value")
			}
			v.Env[k], err = crypto.ProtectString(m.Value)
			if err != nil {
				return model.PiConfigView{}, err
			}
		default:
			return model.PiConfigView{}, errors.New("unknown environment mutation")
		}
	}
	if req.ActiveDriverID != "" {
		v.ActiveDriverID = strings.TrimSpace(req.ActiveDriverID)
	}
	if req.Drivers != nil {
		prevByID := make(map[string]storedDriver, len(v.Drivers))
		for _, prev := range v.Drivers {
			prevByID[prev.ID] = prev
		}
		nextDrivers := make([]storedDriver, 0, len(req.Drivers))
		seen := map[string]bool{}
		for _, item := range req.Drivers {
			id := strings.TrimSpace(item.ID)
			if id == "" {
				id = "drv-" + uuid.NewString()[:8]
			}
			if seen[id] {
				continue
			}
			seen[id] = true
			proto, pErr := normalizeDriverProtocol(item.Protocol)
			if pErr != nil {
				return model.PiConfigView{}, pErr
			}
			cmd := strings.TrimSpace(item.Command)
			if cmd == "" {
				return model.PiConfigView{}, fmt.Errorf("driver %q command required", item.Name)
			}
			name := strings.TrimSpace(item.Name)
			if name == "" {
				name = id
			}
			encEnv, eErr := protectDriverEnv(item.Env, prevByID[id].Env)
			if eErr != nil {
				return model.PiConfigView{}, eErr
			}
			nextDrivers = append(nextDrivers, storedDriver{
				ID:            id,
				Name:          name,
				Protocol:      proto,
				Command:       cmd,
				Args:          slices.Clone(item.Args),
				Env:           encEnv,
				WorkDir:       strings.TrimSpace(item.WorkDir),
				Model:         strings.TrimSpace(item.Model),
				ThinkingLevel: strings.TrimSpace(item.ThinkingLevel),
				AdapterKind:   strings.TrimSpace(item.AdapterKind),
				Enabled:       item.Enabled,
				IsDefault:     item.IsDefault,
			})
		}
		v.Drivers = nextDrivers
	}
	normalizeDriversList(&v)
	data, err := json.Marshal(v)
	if err == nil {
		err = store.WriteAtomic(c.file, data)
	}
	return v.view(), err
}

func (c *Config) SaveDriver(driver model.AgentDriverConfig) (model.PiConfigView, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return model.PiConfigView{}, err
	}
	id := strings.TrimSpace(driver.ID)
	if id == "" {
		id = "drv-" + uuid.NewString()[:8]
	}
	proto, err := normalizeDriverProtocol(driver.Protocol)
	if err != nil {
		return model.PiConfigView{}, err
	}
	cmd := strings.TrimSpace(driver.Command)
	if cmd == "" {
		return model.PiConfigView{}, errors.New("agent driver command is required")
	}
	name := strings.TrimSpace(driver.Name)
	if name == "" {
		name = id
	}
	var existingEnv map[string]string
	existingIdx := -1
	for i, d := range v.Drivers {
		if d.ID == id {
			existingIdx = i
			existingEnv = d.Env
			break
		}
	}
	encEnv, err := protectDriverEnv(driver.Env, existingEnv)
	if err != nil {
		return model.PiConfigView{}, err
	}
	next := storedDriver{
		ID:            id,
		Name:          name,
		Protocol:      proto,
		Command:       cmd,
		Args:          slices.Clone(driver.Args),
		Env:           encEnv,
		WorkDir:       strings.TrimSpace(driver.WorkDir),
		Model:         strings.TrimSpace(driver.Model),
		ThinkingLevel: strings.TrimSpace(driver.ThinkingLevel),
		AdapterKind:   strings.TrimSpace(driver.AdapterKind),
		Enabled:       driver.Enabled,
		IsDefault:     driver.IsDefault,
	}
	if existingIdx >= 0 {
		if next.Model == "" {
			next.Model = v.Drivers[existingIdx].Model
		}
		if next.ThinkingLevel == "" {
			next.ThinkingLevel = v.Drivers[existingIdx].ThinkingLevel
		}
		if next.AdapterKind == "" {
			next.AdapterKind = v.Drivers[existingIdx].AdapterKind
		}
		v.Drivers[existingIdx] = next
	} else {
		v.Drivers = append(v.Drivers, next)
	}
	if driver.IsDefault {
		v.ActiveDriverID = id
	}
	normalizeDriversList(&v)
	data, err := json.Marshal(v)
	if err == nil {
		err = store.WriteAtomic(c.file, data)
	}
	return v.view(), err
}

func (c *Config) DeleteDriver(id string) (model.PiConfigView, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return model.PiConfigView{}, errors.New("driver id is required")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return model.PiConfigView{}, err
	}
	filtered := make([]storedDriver, 0, len(v.Drivers))
	for _, d := range v.Drivers {
		if d.ID != id {
			filtered = append(filtered, d)
		}
	}
	v.Drivers = filtered
	if v.ActiveDriverID == id {
		v.ActiveDriverID = ""
	}
	normalizeDriversList(&v)
	data, err := json.Marshal(v)
	if err == nil {
		err = store.WriteAtomic(c.file, data)
	}
	return v.view(), err
}

func (c *Config) SetActiveDriver(id string) (model.PiConfigView, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return model.PiConfigView{}, errors.New("driver id is required")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return model.PiConfigView{}, err
	}
	found := false
	for _, d := range v.Drivers {
		if d.ID == id {
			found = true
			break
		}
	}
	if !found {
		return model.PiConfigView{}, fmt.Errorf("unknown agent driver %q", id)
	}
	v.ActiveDriverID = id
	normalizeDriversList(&v)
	data, err := json.Marshal(v)
	if err == nil {
		err = store.WriteAtomic(c.file, data)
	}
	return v.view(), err
}

func (c *Config) SetDriverModel(driverID, modelName, thinking string) (model.PiConfigView, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return model.PiConfigView{}, err
	}
	targetID := strings.TrimSpace(driverID)
	if targetID == "" {
		targetID = v.ActiveDriverID
	}
	idx := slices.IndexFunc(v.Drivers, func(d storedDriver) bool { return d.ID == targetID })
	if idx < 0 {
		return model.PiConfigView{}, fmt.Errorf("unknown agent driver %q", targetID)
	}
	if modelName != "" {
		if strings.TrimSpace(modelName) == "default" {
			v.Drivers[idx].Model = ""
		} else {
			v.Drivers[idx].Model = strings.TrimSpace(modelName)
		}
	}
	if thinking != "" {
		v.Drivers[idx].ThinkingLevel = strings.TrimSpace(thinking)
	}
	normalizeDriversList(&v)
	data, err := json.Marshal(v)
	if err == nil {
		err = store.WriteAtomic(c.file, data)
	}
	return v.view(), err
}

func isBrokenKnownDriver(d storedDriver, tool model.AgentDetectedTool) bool {
	if !tool.Installed || !tool.AcpReady || tool.AcpCommand == "" {
		return false
	}
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(strings.TrimSpace(d.Command)), filepath.Ext(strings.TrimSpace(d.Command))))
	spec, ok := lookupSpecByDriver(d)
	if !ok {
		return false
	}
	if len(d.Args) == 0 {
		// Native CLI requires ACP flag/subcommand, or adapter CLI requires npx bridge.
		if len(spec.nativeArgs) > 0 && (base == spec.command || slices.Contains(spec.altCommands, base)) {
			return true
		}
		if spec.npxPackage != "" && base == spec.command {
			return true
		}
	}
	// Command missing/unresolvable while freshly detected AcpCommand is valid.
	if _, err := ResolveExecutable(d.Command); err != nil {
		return true
	}
	return false
}

// SyncDetectedDrivers adds newly detected ACP-ready tools and repairs broken known driver configs.
func (c *Config) SyncDetectedDrivers(env model.AgentEnvironmentCheck) (model.PiConfigView, []string, []string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return model.PiConfigView{}, nil, nil, err
	}
	var added, updated []string
	changed := false

	for _, tool := range env.DetectedTools {
		if !tool.Installed || !tool.AcpReady || strings.TrimSpace(tool.AcpCommand) == "" {
			continue
		}
		idx := slices.IndexFunc(v.Drivers, func(d storedDriver) bool { return d.ID == tool.ID })
		if idx < 0 {
			v.Drivers = append(v.Drivers, storedDriver{
				ID:          tool.ID,
				Name:        tool.Name,
				Protocol:    "acp-stdio",
				Command:     tool.AcpCommand,
				Args:        slices.Clone(tool.AcpArgs),
				AdapterKind: tool.AdapterKind,
				Enabled:     true,
			})
			added = append(added, tool.Name)
			changed = true
			continue
		}
		cur := v.Drivers[idx]
		if isBrokenKnownDriver(cur, tool) {
			v.Drivers[idx].Command = tool.AcpCommand
			v.Drivers[idx].Args = slices.Clone(tool.AcpArgs)
			v.Drivers[idx].AdapterKind = tool.AdapterKind
			if !v.Drivers[idx].Enabled {
				v.Drivers[idx].Enabled = true
			}
			updated = append(updated, tool.Name)
			changed = true
		}
	}

	normalizeDriversList(&v)
	if changed || len(added) > 0 || len(updated) > 0 {
		data, mErr := json.Marshal(v)
		if mErr != nil {
			return model.PiConfigView{}, nil, nil, mErr
		}
		if wErr := store.WriteAtomic(c.file, data); wErr != nil {
			return model.PiConfigView{}, nil, nil, wErr
		}
	}
	return v.view(), added, updated, nil
}

func (c *Config) load() (settings, map[string]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return v, nil, err
	}
	env, err := unprotectEnvMap(v.Env)
	if err != nil {
		return v, nil, err
	}
	return v, env, nil
}

func (c *Config) resolveDriver(requestedID string) (settings, storedDriver, map[string]string, error) {
	v, baseEnv, err := c.load()
	if err != nil {
		return v, storedDriver{}, nil, err
	}
	targetID := strings.TrimSpace(requestedID)
	if targetID == "" {
		targetID = v.ActiveDriverID
	}
	if targetID == "" {
		return v, storedDriver{}, nil, errors.New("未配置任何可用 ACP 驱动，请先点击「一键识别 CLI」或手动添加驱动")
	}
	for _, d := range v.Drivers {
		if d.ID == targetID {
			merged := maps.Clone(baseEnv)
			if merged == nil {
				merged = map[string]string{}
			}
			drvEnv, eErr := unprotectEnvMap(d.Env)
			if eErr != nil {
				return v, storedDriver{}, nil, eErr
			}
			for k, val := range drvEnv {
				merged[k] = val
			}
			return v, d, merged, nil
		}
	}
	return v, storedDriver{}, nil, fmt.Errorf("unknown agent driver %q", targetID)
}

type skillPrefs struct {
	disabledBuiltin map[string]bool
	disabledCustom  map[string]bool
	enabledExternal map[string]bool
}

func toBoolSet(items []string) map[string]bool {
	out := make(map[string]bool, len(items))
	for _, item := range items {
		item = strings.TrimSpace(item)
		if item != "" {
			out[item] = true
		}
	}
	return out
}

func updateStringSet(items []string, id string, present bool) []string {
	set := toBoolSet(items)
	if present {
		set[id] = true
	} else {
		delete(set, id)
	}
	if len(set) == 0 {
		return nil
	}
	return slices.Sorted(maps.Keys(set))
}

func (c *Config) readSkillPrefs() (skillPrefs, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return skillPrefs{}, err
	}
	return skillPrefs{
		disabledBuiltin: toBoolSet(v.DisabledBuiltinSkills),
		disabledCustom:  toBoolSet(v.DisabledCustomSkills),
		enabledExternal: toBoolSet(v.EnabledExternalSkills),
	}, nil
}

func (c *Config) setSkillEnabled(source, id string, enabled bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return err
	}
	switch source {
	case "builtin":
		v.DisabledBuiltinSkills = updateStringSet(v.DisabledBuiltinSkills, id, !enabled)
	case "custom":
		v.DisabledCustomSkills = updateStringSet(v.DisabledCustomSkills, id, !enabled)
	case "system":
		v.EnabledExternalSkills = updateStringSet(v.EnabledExternalSkills, id, enabled)
	default:
		return fmt.Errorf("unknown skill source %q", source)
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return store.WriteAtomic(c.file, data)
}

func (c *Config) removeCustomSkillPref(id string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return err
	}
	next := updateStringSet(v.DisabledCustomSkills, id, false)
	if slices.Equal(v.DisabledCustomSkills, next) {
		return nil
	}
	v.DisabledCustomSkills = next
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return store.WriteAtomic(c.file, data)
}
