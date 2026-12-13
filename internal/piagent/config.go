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
)

type settings struct {
	CLIPath               string            `json:"cliPath"`
	Model                 string            `json:"model"`
	ThinkingLevel         string            `json:"thinkingLevel"`
	AllowWrites           bool              `json:"allowWrites"`
	Env                   map[string]string `json:"env"`
	DisabledBuiltinSkills []string          `json:"disabledBuiltinSkills,omitempty"`
	DisabledCustomSkills  []string          `json:"disabledCustomSkills,omitempty"`
	EnabledExternalSkills []string          `json:"enabledExternalSkills,omitempty"`
}
type Config struct {
	file string
	mu   sync.Mutex
}

func NewConfig(dir string) *Config { return &Config{file: filepath.Join(dir, "pi-config.json")} }
func (c *Config) read() (settings, error) {
	v := settings{Model: "default", ThinkingLevel: "medium", Env: map[string]string{}}
	b, err := os.ReadFile(c.file)
	if errors.Is(err, os.ErrNotExist) {
		return v, nil
	}
	if err != nil {
		return v, err
	}
	err = json.Unmarshal(b, &v)
	return v, err
}
func (v settings) view() model.PiConfigView {
	out := model.PiConfigView{CLIPath: v.CLIPath, Model: v.Model, ThinkingLevel: v.ThinkingLevel, AllowWrites: v.AllowWrites, Env: []model.PiEnvItemView{}}
	for _, k := range slices.Sorted(maps.Keys(v.Env)) {
		out.Env = append(out.Env, model.PiEnvItemView{Key: k, HasValue: v.Env[k] != ""})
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
			return model.PiConfigView{}, fmt.Errorf("reserved or invalid Pi environment key %q", k)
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
			return model.PiConfigView{}, errors.New("unknown Pi environment mutation")
		}
	}
	data, err := json.Marshal(v)
	if err == nil {
		err = store.WriteAtomic(c.file, data)
	}
	return v.view(), err
}
func (c *Config) load() (settings, map[string]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, err := c.read()
	if err != nil {
		return v, nil, err
	}
	env := map[string]string{}
	for k, b := range v.Env {
		if !validKey(k) {
			return v, nil, errors.New("invalid stored environment key")
		}
		value, err := crypto.UnprotectString(b)
		if err != nil {
			return v, nil, err
		}
		env[k] = value
	}
	return v, env, nil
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
