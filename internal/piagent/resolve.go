package piagent

import (
	"arcssh/internal/model"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func roots() []string {
	exe, _ := os.Executable()
	cwd, _ := os.Getwd()
	return []string{filepath.Dir(exe), cwd, filepath.Dir(cwd), filepath.Dir(filepath.Dir(cwd))}
}
func file(p string) bool { v, err := os.Stat(p); return err == nil && v.Mode().IsRegular() }
func Binary() string {
	for _, base := range roots() {
		p := filepath.Join(base, "arcssh-mcp.exe")
		if file(p) {
			return p
		}
	}
	return filepath.Join(roots()[0], "arcssh-mcp.exe")
}
func node(dir string) string {
	p := filepath.Join(dir, "node.exe")
	if file(p) {
		return p
	}
	if p, err := exec.LookPath("node.exe"); err == nil {
		return p
	}
	found, _ := filepath.Glob("E:/work_compent/nvm/*/node.exe")
	if len(found) > 0 {
		return found[len(found)-1]
	}
	p = filepath.Join(os.Getenv("ProgramFiles"), "nodejs/node.exe")
	if file(p) {
		return p
	}
	return ""
}
func packageCLI(dir, source string) (model.PiStatus, bool) {
	for _, scope := range []string{"@earendil-works", "@mariozechner"} {
		modules := filepath.Join(dir, "node_modules")
		if filepath.Base(dir) == ".bin" {
			modules = filepath.Dir(dir)
		}
		base := filepath.Join(modules, scope, "pi-coding-agent")
		data, err := os.ReadFile(filepath.Join(base, "package.json"))
		if err != nil {
			continue
		}
		var pkg struct {
			Version string
			Bin     json.RawMessage
		}
		if json.Unmarshal(data, &pkg) != nil {
			continue
		}
		var entry string
		if len(pkg.Bin) > 0 {
			if pkg.Bin[0] == '"' {
				if json.Unmarshal(pkg.Bin, &entry) != nil {
					continue
				}
			} else {
				var bins map[string]string
				if json.Unmarshal(pkg.Bin, &bins) != nil {
					continue
				}
				entry = bins["pi"]
			}
		}
		if entry == "" {
			entry = "dist/cli.js"
		}
		p := filepath.Join(base, entry)
		if !file(p) {
			continue
		}
		n := node(dir)
		v := model.PiStatus{Source: source, ResolvedPath: p, Version: pkg.Version, NodePath: n, Available: n != ""}
		if !v.Available {
			v.Error = "node.exe not found"
		}
		return v, true
	}
	return model.PiStatus{}, false
}
func resolvePath(p, source string) (model.PiStatus, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return model.PiStatus{}, err
	}
	if file(abs) {
		switch strings.ToLower(filepath.Ext(abs)) {
		case ".cmd", ".bat":
			if v, ok := packageCLI(filepath.Dir(abs), source); ok {
				return v, nil
			}
		case ".exe":
			return model.PiStatus{Available: true, ResolvedPath: abs, Source: source}, nil
		case ".js", ".mjs":
			n := node(filepath.Dir(abs))
			if n != "" {
				v := model.PiStatus{Available: true, ResolvedPath: abs, NodePath: n, Source: source}
				for d := filepath.Dir(abs); ; d = filepath.Dir(d) {
					if b, e := os.ReadFile(filepath.Join(d, "package.json")); e == nil {
						var pkg struct{ Version string }
						if json.Unmarshal(b, &pkg) == nil {
							v.Version = pkg.Version
						}
						break
					}
					if d == filepath.Dir(d) {
						break
					}
				}
				return v, nil
			}
		}
	}
	return model.PiStatus{}, fmt.Errorf("invalid Pi CLI path %q", p)
}
func Resolve(custom string) (model.PiStatus, error) {
	if custom != "" {
		return resolvePath(custom, "custom")
	}
	for _, base := range roots() {
		if v, ok := packageCLI(filepath.Join(base, "runtime/pi"), "bundled"); ok {
			return v, nil
		}
	}
	for _, name := range []string{"pi", "pi.cmd"} {
		if p, err := exec.LookPath(name); err == nil {
			return resolvePath(p, "path")
		}
	}
	return model.PiStatus{Source: "missing", Error: "Pi CLI not found"}, nil
}
func (v settings) program() (string, []string, error) {
	r, err := Resolve(v.CLIPath)
	if err != nil {
		return "", nil, err
	}
	if !r.Available {
		return "", nil, errors.New(r.Error)
	}
	if r.NodePath != "" {
		return r.NodePath, []string{r.ResolvedPath}, nil
	}
	return r.ResolvedPath, nil, nil
}
