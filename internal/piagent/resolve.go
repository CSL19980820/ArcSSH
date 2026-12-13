package piagent

import (
	"arcssh/internal/model"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

func roots() []string {
	exe, _ := os.Executable()
	cwd, _ := os.Getwd()
	return []string{filepath.Dir(exe), cwd, filepath.Dir(cwd), filepath.Dir(filepath.Dir(cwd))}
}

func file(p string) bool {
	v, err := os.Stat(p)
	return err == nil && v.Mode().IsRegular()
}

func isExecutableFile(p string) bool {
	v, err := os.Stat(p)
	if err != nil || !v.Mode().IsRegular() {
		return false
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Ext(p), ".exe")
	}
	return v.Mode().Perm()&0111 != 0
}

func mcpBinaryName() string {
	if runtime.GOOS == "windows" {
		return "arcssh-mcp.exe"
	}
	return "arcssh-mcp"
}

func nodeBinaryName() string {
	if runtime.GOOS == "windows" {
		return "node.exe"
	}
	return "node"
}

func Binary() string {
	name := mcpBinaryName()
	for _, base := range roots() {
		p := filepath.Join(base, name)
		if file(p) {
			return p
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		stable := filepath.Join(home, ".arcssh", "bin", name)
		if file(stable) {
			return stable
		}
	}
	return filepath.Join(roots()[0], name)
}

func node(dir string) string {
	bin := nodeBinaryName()
	if dir != "" {
		p := filepath.Join(dir, bin)
		if file(p) {
			return p
		}
	}
	if p, err := exec.LookPath(bin); err == nil {
		return p
	}
	if runtime.GOOS == "windows" {
		if nvm := strings.TrimSpace(os.Getenv("NVM_SYMLINK")); nvm != "" {
			p := filepath.Join(nvm, bin)
			if file(p) {
				return p
			}
		}
		if pf := strings.TrimSpace(os.Getenv("ProgramFiles")); pf != "" {
			p := filepath.Join(pf, "nodejs", bin)
			if file(p) {
				return p
			}
		}
		return ""
	}
	for _, candidate := range []string{"/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"} {
		if file(candidate) {
			return candidate
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		found, _ := filepath.Glob(filepath.Join(home, ".nvm", "versions", "node", "*", "bin", "node"))
		if len(found) > 0 {
			sort.Strings(found)
			return found[len(found)-1]
		}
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
			v.Error = nodeBinaryName() + " not found"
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
	if resolved, linkErr := filepath.EvalSymlinks(abs); linkErr == nil {
		abs = resolved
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
		default:
			if runtime.GOOS != "windows" && isExecutableFile(abs) {
				return model.PiStatus{Available: true, ResolvedPath: abs, Source: source}, nil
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
		if v, ok := packageCLI(filepath.Join(base, "runtime", "pi"), "bundled"); ok {
			return v, nil
		}
	}
	names := []string{"pi"}
	if runtime.GOOS == "windows" {
		names = append(names, "pi.cmd")
	}
	for _, name := range names {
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
