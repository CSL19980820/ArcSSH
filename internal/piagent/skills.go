package piagent

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"bytes"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

//go:embed assets/skills
var builtinSkillsFS embed.FS

const (
	maxSkillFileBytes      = 1 << 20  // 1 MiB per markdown file
	maxImportTotalBytes    = 10 << 20 // 10 MiB total when importing a skill folder
	maxImportExtraFiles    = 50
	maxSystemScanDepth     = 3
	maxDescriptionRunes    = 160
	builtinSkillSubdirName = "builtin"
	customSkillSubdirName  = "custom"
)

type skillRoot struct {
	origin string
	dir    string
}

var slugCleanRe = regexp.MustCompile(`[^a-z0-9_-]+`)

func (r *Runtime) skillsBaseDir() string {
	return filepath.Join(r.dir, "pi-skills")
}

func (r *Runtime) builtinSkillsDir() string {
	return filepath.Join(r.skillsBaseDir(), builtinSkillSubdirName)
}

func (r *Runtime) customSkillsDir() string {
	return filepath.Join(r.skillsBaseDir(), customSkillSubdirName)
}

func (r *Runtime) ensureBuiltinSkills() ([]model.PiSkillInfo, error) {
	entries, err := fs.ReadDir(builtinSkillsFS, "assets/skills")
	if err != nil {
		return nil, err
	}
	targetRoot := r.builtinSkillsDir()
	if err := os.MkdirAll(targetRoot, 0700); err != nil {
		return nil, err
	}

	out := make([]model.PiSkillInfo, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		slug := entry.Name()
		embedPath := "assets/skills/" + slug + "/SKILL.md"
		content, err := builtinSkillsFS.ReadFile(embedPath)
		if err != nil {
			continue
		}
		destDir := filepath.Join(targetRoot, slug)
		if err := os.MkdirAll(destDir, 0700); err != nil {
			return nil, err
		}
		destFile := filepath.Join(destDir, "SKILL.md")
		existing, readErr := os.ReadFile(destFile)
		if readErr != nil || !bytes.Equal(existing, content) {
			if err := store.WriteAtomic(destFile, content); err != nil {
				return nil, err
			}
		}
		name, desc := parseSkillMetadata(string(content), slug)
		out = append(out, model.PiSkillInfo{
			ID:          "builtin:" + slug,
			Name:        name,
			Description: desc,
			Source:      "builtin",
			Origin:      "arcssh",
			Path:        destFile,
			Enabled:     true,
			Editable:    false,
		})
	}
	slices.SortFunc(out, func(a, b model.PiSkillInfo) int {
		return strings.Compare(strings.ToLower(a.ID), strings.ToLower(b.ID))
	})
	return out, nil
}

func (r *Runtime) scanCustomSkills(disabled map[string]bool) []model.PiSkillInfo {
	root := r.customSkillsDir()
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	out := make([]model.PiSkillInfo, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		slug := entry.Name()
		skillDir := filepath.Join(root, slug)
		skillFile := findSkillMarkdownInDir(skillDir)
		if skillFile == "" {
			continue
		}
		raw, err := readSkillHead(skillFile)
		if err != nil {
			continue
		}
		id := "custom:" + slug
		name, desc := parseSkillMetadata(raw, slug)
		out = append(out, model.PiSkillInfo{
			ID:          id,
			Name:        name,
			Description: desc,
			Source:      "custom",
			Origin:      "custom",
			Path:        skillFile,
			Enabled:     !disabled[id],
			Editable:    true,
		})
	}
	slices.SortFunc(out, func(a, b model.PiSkillInfo) int {
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out
}

func defaultSystemSkillRoots() []skillRoot {
	var roots []skillRoot
	seen := make(map[string]struct{})
	add := func(origin, dir string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		clean := filepath.Clean(dir)
		key := clean
		if runtime.GOOS == "windows" {
			key = strings.ToLower(clean)
		}
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		roots = append(roots, skillRoot{origin: origin, dir: clean})
	}

	if piAgentDir := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_DIR")); piAgentDir != "" {
		add("pi", filepath.Join(piAgentDir, "skills"))
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		add("pi", filepath.Join(home, ".pi", "agent", "skills"))
		add("claude", filepath.Join(home, ".claude", "skills"))
		add("codex", filepath.Join(home, ".codex", "skills"))
		add("gemini", filepath.Join(home, ".gemini", "skills"))
		add("agy", filepath.Join(home, ".antigravity", "skills"))
		add("opencode", filepath.Join(home, ".config", "opencode", "skills"))
		add("agents", filepath.Join(home, ".agents", "skills"))
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
		add("pi", filepath.Join(xdg, "pi", "agent", "skills"))
		add("claude", filepath.Join(xdg, "claude", "skills"))
		add("codex", filepath.Join(xdg, "codex", "skills"))
		add("opencode", filepath.Join(xdg, "opencode", "skills"))
		add("agents", filepath.Join(xdg, "agents", "skills"))
	}
	if runtime.GOOS == "windows" {
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			add("pi", filepath.Join(appData, "pi", "agent", "skills"))
			add("claude", filepath.Join(appData, "claude", "skills"))
			add("codex", filepath.Join(appData, "codex", "skills"))
			add("agents", filepath.Join(appData, "agents", "skills"))
		}
	}
	return roots
}

func (r *Runtime) scanSystemSkills(enabledExternal map[string]bool) []model.PiSkillInfo {
	roots := r.systemSkillRoots
	if roots == nil {
		roots = defaultSystemSkillRoots()
	}

	out := make([]model.PiSkillInfo, 0, 16)
	seenIDs := make(map[string]struct{})
	seenFiles := make(map[string]struct{})

	for _, sr := range roots {
		info, err := os.Stat(sr.dir)
		if err != nil || !info.IsDir() {
			continue
		}
		var walk func(currentDir string, depth int)
		walk = func(currentDir string, depth int) {
			if depth > maxSystemScanDepth {
				return
			}
			entries, err := os.ReadDir(currentDir)
			if err != nil {
				return
			}
			for _, entry := range entries {
				name := entry.Name()
				if strings.HasPrefix(name, ".") || name == "node_modules" || name == "__pycache__" {
					continue
				}
				full := filepath.Join(currentDir, name)
				// Follow symlinks carefully only one hop when checking if it is a skill directory.
				fi, statErr := os.Stat(full)
				if statErr != nil || !fi.IsDir() {
					continue
				}
				skillFile := findSkillMarkdownInDir(full)
				if skillFile != "" {
					canonical := skillFile
					if eval, evalErr := filepath.EvalSymlinks(skillFile); evalErr == nil {
						canonical = eval
					}
					fileKey := canonical
					if runtime.GOOS == "windows" {
						fileKey = strings.ToLower(canonical)
					}
					if _, dup := seenFiles[fileKey]; dup {
						continue
					}
					raw, readErr := readSkillHead(skillFile)
					if readErr != nil {
						continue
					}
					rel, relErr := filepath.Rel(sr.dir, full)
					if relErr != nil || rel == "." || strings.HasPrefix(rel, "..") {
						continue
					}
					id := "system:" + sr.origin + ":" + filepath.ToSlash(rel)
					if _, dup := seenIDs[id]; dup {
						continue
					}
					seenIDs[id] = struct{}{}
					seenFiles[fileKey] = struct{}{}
					skillName, desc := parseSkillMetadata(raw, filepath.Base(full))
					out = append(out, model.PiSkillInfo{
						ID:          id,
						Name:        skillName,
						Description: desc,
						Source:      "system",
						Origin:      sr.origin,
						Path:        skillFile,
						// External system skills are strictly isolated (disabled) unless explicitly opted in.
						Enabled:  enabledExternal[id],
						Editable: false,
					})
					continue
				}
				if entry.Type()&os.ModeSymlink == 0 {
					walk(full, depth+1)
				}
			}
		}
		walk(sr.dir, 1)
	}

	slices.SortFunc(out, func(a, b model.PiSkillInfo) int {
		if a.Origin != b.Origin {
			return strings.Compare(a.Origin, b.Origin)
		}
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out
}

func findSkillMarkdownInDir(dir string) string {
	for _, candidate := range []string{"SKILL.md", "skill.md", "Skill.md"} {
		p := filepath.Join(dir, candidate)
		if info, err := os.Stat(p); err == nil && info.Mode().IsRegular() {
			return p
		}
	}
	return ""
}

func readSkillHead(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	buf := make([]byte, 32<<10)
	n, _ := f.Read(buf)
	return string(buf[:n]), nil
}

func parseSkillMetadata(raw, fallbackName string) (name, description string) {
	cleaned := strings.TrimPrefix(raw, "\xef\xbb\xbf")
	cleaned = strings.ReplaceAll(cleaned, "\r\n", "\n")
	cleaned = strings.ReplaceAll(cleaned, "\r", "\n")
	lines := strings.Split(cleaned, "\n")

	bodyStart := 0
	if len(lines) > 0 && strings.TrimSpace(lines[0]) == "---" {
		endIdx := -1
		for i := 1; i < len(lines); i++ {
			if strings.TrimSpace(lines[i]) == "---" {
				endIdx = i
				break
			}
		}
		if endIdx > 0 {
			bodyStart = endIdx + 1
			for i := 1; i < endIdx; i++ {
				line := lines[i]
				key, val, ok := strings.Cut(line, ":")
				if !ok {
					continue
				}
				k := strings.ToLower(strings.TrimSpace(key))
				v := strings.TrimSpace(val)
				if v == "|" || v == ">" || v == "|-" || v == ">-" {
					var multi []string
					for i+1 < endIdx && (strings.HasPrefix(lines[i+1], " ") || strings.HasPrefix(lines[i+1], "\t")) {
						i++
						multi = append(multi, strings.TrimSpace(lines[i]))
					}
					v = strings.Join(multi, " ")
				}
				v = strings.Trim(v, `"'`)
				switch k {
				case "name":
					if name == "" {
						name = v
					}
				case "description":
					if description == "" {
						description = v
					}
				}
			}
		}
	}

	if name == "" {
		name = strings.TrimSpace(fallbackName)
	}
	if description == "" {
		for i := bodyStart; i < len(lines); i++ {
			t := strings.TrimSpace(lines[i])
			if t == "" || strings.HasPrefix(t, "#") || strings.HasPrefix(t, "```") || t == "---" {
				continue
			}
			description = t
			break
		}
	}
	description = truncateRunes(strings.TrimSpace(description), maxDescriptionRunes)
	return name, description
}

func truncateRunes(s string, maxLen int) string {
	if maxLen <= 0 || utf8.RuneCountInString(s) <= maxLen {
		return s
	}
	runes := []rune(s)
	return strings.TrimSpace(string(runes[:maxLen-1])) + "…"
}

func sanitizeSkillSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, " ", "-")
	s = slugCleanRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-_")
	if len(s) > 48 {
		s = strings.Trim(s[:48], "-_")
	}
	if s == "" || s == "." || s == ".." {
		return "skill-" + uuid.NewString()[:8]
	}
	return s
}

func isUnsafeParentForFolderCopy(dir string) bool {
	clean := filepath.Clean(dir)
	if clean == filepath.Dir(clean) {
		return true
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates := []string{
			home,
			filepath.Join(home, "Desktop"),
			filepath.Join(home, "Downloads"),
			filepath.Join(home, "Documents"),
		}
		for _, c := range candidates {
			if strings.EqualFold(clean, filepath.Clean(c)) {
				return true
			}
		}
	}
	return false
}

const skillsCacheTTL = 30 * time.Second

func (r *Runtime) invalidateSkillsCache() {
	r.skillsCacheMu.Lock()
	r.skillsCache = nil
	r.skillsCacheAt = time.Time{}
	r.skillsCacheMu.Unlock()
}

// ListSkills returns all builtin, custom, and discovered local environment skills (cached for 30s).
func (r *Runtime) ListSkills() ([]model.PiSkillInfo, error) {
	r.skillsCacheMu.Lock()
	if r.skillsCache != nil && time.Since(r.skillsCacheAt) < skillsCacheTTL {
		out := slices.Clone(r.skillsCache)
		r.skillsCacheMu.Unlock()
		return out, nil
	}
	r.skillsCacheMu.Unlock()
	return r.ListSkillsFresh()
}

// ListSkillsFresh rescans builtin, custom, and system skill directories and refreshes the cache.
func (r *Runtime) ListSkillsFresh() ([]model.PiSkillInfo, error) {
	builtins, err := r.ensureBuiltinSkills()
	if err != nil {
		return nil, err
	}
	prefs, err := r.Config.readSkillPrefs()
	if err != nil {
		return nil, err
	}
	for i := range builtins {
		builtins[i].Enabled = !prefs.disabledBuiltin[builtins[i].ID]
	}
	customs := r.scanCustomSkills(prefs.disabledCustom)
	systems := r.scanSystemSkills(prefs.enabledExternal)

	all := make([]model.PiSkillInfo, 0, len(builtins)+len(customs)+len(systems))
	all = append(all, builtins...)
	all = append(all, customs...)
	all = append(all, systems...)

	r.skillsCacheMu.Lock()
	r.skillsCache = slices.Clone(all)
	r.skillsCacheAt = time.Now()
	r.skillsCacheMu.Unlock()
	return all, nil
}

// EnabledSkillPaths returns the explicit --skill paths to pass to Pi CLI.
func (r *Runtime) EnabledSkillPaths() ([]string, error) {
	items, err := r.ListSkills()
	if err != nil {
		return nil, err
	}
	paths := make([]string, 0, len(items))
	seen := make(map[string]struct{}, len(items))
	for _, item := range items {
		if !item.Enabled || item.Path == "" {
			continue
		}
		if !file(item.Path) {
			continue
		}
		key := item.Path
		if runtime.GOOS == "windows" {
			key = strings.ToLower(key)
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		paths = append(paths, item.Path)
	}
	return paths, nil
}

// SetSkillEnabled toggles a skill's enabled state and returns the refreshed list.
func (r *Runtime) SetSkillEnabled(id string, enabled bool) ([]model.PiSkillInfo, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, errors.New("skill id is required")
	}
	items, err := r.ListSkills()
	if err != nil {
		return nil, err
	}
	idx := slices.IndexFunc(items, func(s model.PiSkillInfo) bool { return s.ID == id })
	if idx < 0 {
		return nil, fmt.Errorf("skill %q not found", id)
	}
	if err := r.Config.setSkillEnabled(items[idx].Source, id, enabled); err != nil {
		return nil, err
	}
	r.invalidateSkillsCache()
	return r.ListSkillsFresh()
}

// ImportCustomSkill imports a skill directory (containing SKILL.md or a single .md file)
// or a standalone .md file into dataDir/pi-skills/custom/<slug>/SKILL.md and enables it.
func (r *Runtime) ImportCustomSkill(sourcePath string) ([]model.PiSkillInfo, error) {
	clean := filepath.Clean(strings.TrimSpace(sourcePath))
	if clean == "" || clean == "." {
		return nil, errors.New("skill path is required")
	}
	info, err := os.Stat(clean)
	if err != nil {
		return nil, err
	}

	var (
		skillFile   string
		copyDirFrom string
		fallback    string
	)
	if info.IsDir() {
		skillFile = findSkillMarkdownInDir(clean)
		if skillFile == "" {
			entries, readErr := os.ReadDir(clean)
			if readErr != nil {
				return nil, readErr
			}
			var mdFiles []string
			for _, e := range entries {
				if !e.IsDir() && strings.EqualFold(filepath.Ext(e.Name()), ".md") {
					mdFiles = append(mdFiles, filepath.Join(clean, e.Name()))
				}
			}
			if len(mdFiles) == 1 {
				skillFile = mdFiles[0]
			}
		}
		if skillFile == "" {
			return nil, errors.New("所选目录中未找到 SKILL.md 文件")
		}
		copyDirFrom = clean
		fallback = filepath.Base(clean)
	} else {
		if !info.Mode().IsRegular() {
			return nil, errors.New("请选择有效的 Markdown 技能文件")
		}
		if !strings.EqualFold(filepath.Ext(clean), ".md") {
			return nil, errors.New("仅支持导入 SKILL.md 或 .md 技能文件")
		}
		skillFile = clean
		base := filepath.Base(clean)
		if strings.EqualFold(base, "SKILL.md") {
			parent := filepath.Dir(clean)
			if !isUnsafeParentForFolderCopy(parent) {
				fallback = filepath.Base(parent)
				copyDirFrom = parent
			} else {
				fallback = "custom-skill"
			}
		} else {
			fallback = strings.TrimSuffix(base, filepath.Ext(base))
		}
	}

	fi, err := os.Stat(skillFile)
	if err != nil {
		return nil, err
	}
	if fi.Size() == 0 {
		return nil, errors.New("技能文件内容为空")
	}
	if fi.Size() > maxSkillFileBytes {
		return nil, errors.New("技能文件超过 1MB 上限")
	}
	content, err := os.ReadFile(skillFile)
	if err != nil {
		return nil, err
	}
	if !utf8.Valid(content) {
		return nil, errors.New("技能文件必须为 UTF-8 编码")
	}

	parsedName, _ := parseSkillMetadata(string(content), fallback)
	baseSlug := sanitizeSkillSlug(parsedName)
	customRoot := r.customSkillsDir()
	if err := os.MkdirAll(customRoot, 0700); err != nil {
		return nil, err
	}

	slug := baseSlug
	for n := 2; ; n++ {
		if _, statErr := os.Stat(filepath.Join(customRoot, slug)); errors.Is(statErr, os.ErrNotExist) {
			break
		}
		slug = fmt.Sprintf("%s-%d", baseSlug, n)
	}

	destDir := filepath.Join(customRoot, slug)
	if err := os.MkdirAll(destDir, 0700); err != nil {
		return nil, err
	}

	if copyDirFrom != "" {
		_ = copySkillAuxFiles(copyDirFrom, skillFile, destDir)
	}
	if err := store.WriteAtomic(filepath.Join(destDir, "SKILL.md"), content); err != nil {
		_ = os.RemoveAll(destDir)
		return nil, err
	}
	if err := r.Config.removeCustomSkillPref("custom:" + slug); err != nil {
		return nil, err
	}
	r.invalidateSkillsCache()
	return r.ListSkillsFresh()
}

func copySkillAuxFiles(srcDir, mainSkillFile, destDir string) error {
	var (
		totalBytes int64
		fileCount  int
	)
	mainClean := filepath.Clean(mainSkillFile)
	return filepath.WalkDir(srcDir, func(current string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if current == srcDir {
			return nil
		}
		name := entry.Name()
		if strings.HasPrefix(name, ".") || name == "node_modules" || entry.Type()&os.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.EqualFold(filepath.Clean(current), mainClean) {
			return nil
		}
		rel, err := filepath.Rel(srcDir, current)
		if err != nil || strings.HasPrefix(rel, "..") {
			return nil
		}
		target := filepath.Join(destDir, rel)
		if entry.IsDir() {
			return os.MkdirAll(target, 0700)
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		fi, err := entry.Info()
		if err != nil || fi.Size() > maxSkillFileBytes {
			return nil
		}
		if fileCount >= maxImportExtraFiles || totalBytes+fi.Size() > maxImportTotalBytes {
			return nil
		}
		data, err := os.ReadFile(current)
		if err != nil {
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return nil
		}
		if err := store.WriteAtomic(target, data); err != nil {
			return nil
		}
		fileCount++
		totalBytes += fi.Size()
		return nil
	})
}

// DeleteCustomSkill deletes a user-imported custom skill directory and returns the updated list.
func (r *Runtime) DeleteCustomSkill(id string) ([]model.PiSkillInfo, error) {
	id = strings.TrimSpace(id)
	if !strings.HasPrefix(id, "custom:") {
		return nil, errors.New("仅允许删除用户自定义导入的技能")
	}
	items, err := r.ListSkills()
	if err != nil {
		return nil, err
	}
	idx := slices.IndexFunc(items, func(s model.PiSkillInfo) bool { return s.ID == id })
	if idx < 0 {
		return nil, fmt.Errorf("skill %q not found", id)
	}
	target := items[idx]
	if target.Source != "custom" || !target.Editable {
		return nil, errors.New("内置技能与本机环境技能不可删除")
	}

	customRoot := filepath.Clean(r.customSkillsDir())
	skillDir := filepath.Clean(filepath.Dir(target.Path))
	rel, err := filepath.Rel(customRoot, skillDir)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || strings.ContainsAny(rel, `/\`) {
		return nil, errors.New("invalid custom skill directory")
	}
	if err := os.RemoveAll(skillDir); err != nil {
		return nil, err
	}
	if err := r.Config.removeCustomSkillPref(id); err != nil {
		return nil, err
	}
	r.invalidateSkillsCache()
	return r.ListSkillsFresh()
}

// ReadSkillContent returns the UTF-8 markdown content of any known skill for read-only preview.
func (r *Runtime) ReadSkillContent(id string) (string, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return "", errors.New("skill id is required")
	}
	items, err := r.ListSkills()
	if err != nil {
		return "", err
	}
	idx := slices.IndexFunc(items, func(s model.PiSkillInfo) bool { return s.ID == id })
	if idx < 0 {
		return "", fmt.Errorf("skill %q not found", id)
	}
	fi, err := os.Stat(items[idx].Path)
	if err != nil {
		return "", err
	}
	if fi.Size() > maxSkillFileBytes {
		return "", errors.New("技能文件体积过大，无法预览")
	}
	data, err := os.ReadFile(items[idx].Path)
	if err != nil {
		return "", err
	}
	return string(data), nil
}
