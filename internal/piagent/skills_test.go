package piagent

import (
	"arcssh/internal/model"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestSkillsIsolationImportAndArgs(t *testing.T) {
	dataDir := t.TempDir()
	fakeHome := t.TempDir()

	writeSkill := func(dir, name, desc, body string) string {
		t.Helper()
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		p := filepath.Join(dir, "SKILL.md")
		text := "---\nname: " + name + "\ndescription: " + desc + "\n---\n\n" + body + "\n"
		if err := os.WriteFile(p, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	piExt := writeSkill(filepath.Join(fakeHome, ".pi", "agent", "skills", "sys-pi"), "sys-pi", "System Pi skill", "# sys-pi")
	claudeExt := writeSkill(filepath.Join(fakeHome, ".claude", "skills", "sys-claude"), "sys-claude", "System Claude skill", "# sys-claude")
	codexExt := writeSkill(filepath.Join(fakeHome, ".codex", "skills", "sys-codex"), "sys-codex", "System Codex skill", "# sys-codex")
	agentsExt := writeSkill(filepath.Join(fakeHome, ".agents", "skills", "sys-agents"), "sys-agents", "System Agents skill", "# sys-agents")

	rt := New(context.Background(), dataDir, nil, func(string, any) {})
	rt.systemSkillRoots = []skillRoot{
		{origin: "pi", dir: filepath.Join(fakeHome, ".pi", "agent", "skills")},
		{origin: "claude", dir: filepath.Join(fakeHome, ".claude", "skills")},
		{origin: "codex", dir: filepath.Join(fakeHome, ".codex", "skills")},
		{origin: "agents", dir: filepath.Join(fakeHome, ".agents", "skills")},
	}

	// 1. Builtin skills extracted & enabled by default; all system skills discovered & strictly disabled by default.
	items, err := rt.ListSkills()
	if err != nil {
		t.Fatal(err)
	}
	byID := make(map[string]model.PiSkillInfo, len(items))
	for _, it := range items {
		byID[it.ID] = it
	}

	for _, id := range []string{"builtin:arcssh-terminal-handbook", "builtin:arcssh-ops-diagnostics"} {
		info, ok := byID[id]
		if !ok {
			t.Fatalf("missing builtin skill %s", id)
		}
		if !info.Enabled || info.Editable || info.Source != "builtin" {
			t.Fatalf("unexpected builtin skill metadata: %+v", info)
		}
		if _, err := os.Stat(info.Path); err != nil {
			t.Fatalf("builtin skill file not materialized at %s: %v", info.Path, err)
		}
	}

	for _, id := range []string{"system:pi:sys-pi", "system:claude:sys-claude", "system:codex:sys-codex", "system:agents:sys-agents"} {
		info, ok := byID[id]
		if !ok {
			t.Fatalf("missing discovered system skill %s", id)
		}
		if info.Enabled {
			t.Fatalf("system skill %s must default to disabled, got enabled", id)
		}
		if info.Editable || info.Source != "system" {
			t.Fatalf("unexpected system skill metadata: %+v", info)
		}
	}

	// 2. Verify CLI args keep full isolation flags and mount ONLY enabled builtin skills (zero system skills).
	enabledPaths, err := rt.EnabledSkillPaths()
	if err != nil {
		t.Fatal(err)
	}
	args := rt.buildSessionArgs([]string{"cli.js"}, "/tmp/ext.mjs", "default", "medium", enabledPaths)
	for _, flag := range []string{"--no-skills", "--no-extensions", "--no-mcp", "--no-prompt-templates", "--no-context-files", "--no-builtin-tools"} {
		if !slices.Contains(args, flag) {
			t.Fatalf("missing required isolation flag %s in args: %v", flag, args)
		}
	}
	for _, extPath := range []string{piExt, claudeExt, codexExt, agentsExt} {
		if slices.Contains(args, extPath) {
			t.Fatalf("unapproved external skill %s leaked into args: %v", extPath, args)
		}
	}
	if len(enabledPaths) != 2 {
		t.Fatalf("expected exactly 2 enabled builtin skills, got %d: %v", len(enabledPaths), enabledPaths)
	}

	// 3. Opt-in one external system skill and disable one builtin skill; verify persistence and Config.Save preservation.
	if _, err := rt.SetSkillEnabled("system:claude:sys-claude", true); err != nil {
		t.Fatal(err)
	}
	if _, err := rt.SetSkillEnabled("builtin:arcssh-ops-diagnostics", false); err != nil {
		t.Fatal(err)
	}
	// Saving regular Pi config must NOT wipe skill toggles.
	if _, err := rt.Config.Save(model.PiConfigSaveRequest{Model: "default", ThinkingLevel: "high", AllowWrites: false}); err != nil {
		t.Fatal(err)
	}

	rawCfg, err := os.ReadFile(filepath.Join(dataDir, "pi-config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var savedCfg settings
	if err := json.Unmarshal(rawCfg, &savedCfg); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(savedCfg.EnabledExternalSkills, "system:claude:sys-claude") {
		t.Fatalf("enabledExternalSkills not persisted: %+v", savedCfg)
	}
	if !slices.Contains(savedCfg.DisabledBuiltinSkills, "builtin:arcssh-ops-diagnostics") {
		t.Fatalf("disabledBuiltinSkills not persisted: %+v", savedCfg)
	}

	enabledPaths, err = rt.EnabledSkillPaths()
	if err != nil {
		t.Fatal(err)
	}
	if len(enabledPaths) != 2 || !slices.Contains(enabledPaths, claudeExt) {
		t.Fatalf("expected 1 builtin + 1 opted-in system skill, got: %v", enabledPaths)
	}
	if slices.Contains(enabledPaths, piExt) || slices.Contains(enabledPaths, codexExt) || slices.Contains(enabledPaths, agentsExt) {
		t.Fatalf("other system skills must stay disabled: %v", enabledPaths)
	}

	// 4. Import a custom skill directory AND a standalone .md file; preview and delete custom skills.
	importDir := filepath.Join(t.TempDir(), "redis-audit")
	writeSkill(importDir, "redis-audit", "Redis 只读体检", "检查 Redis 内存碎片与慢日志")
	if err := os.WriteFile(filepath.Join(importDir, "notes.txt"), []byte("extra-ref"), 0600); err != nil {
		t.Fatal(err)
	}
	items, err = rt.ImportCustomSkill(importDir)
	if err != nil {
		t.Fatal(err)
	}
	var customDirID string
	for _, it := range items {
		if it.Source == "custom" && it.Name == "redis-audit" {
			customDirID = it.ID
			if !it.Enabled || !it.Editable {
				t.Fatalf("imported custom skill should be enabled & editable: %+v", it)
			}
		}
	}
	if customDirID == "" {
		t.Fatalf("imported custom dir skill not found in %+v", items)
	}

	singleMd := filepath.Join(t.TempDir(), "my-nginx-tips.md")
	if err := os.WriteFile(singleMd, []byte("# Nginx 排障要点\n\n先运行 nginx -t 检查配置语法。\n"), 0600); err != nil {
		t.Fatal(err)
	}
	items, err = rt.ImportCustomSkill(singleMd)
	if err != nil {
		t.Fatal(err)
	}
	var customFileID string
	for _, it := range items {
		if it.Source == "custom" && it.ID != customDirID {
			customFileID = it.ID
		}
	}
	if customFileID == "" {
		t.Fatalf("imported standalone md skill not found")
	}

	content, err := rt.ReadSkillContent(customDirID)
	if err != nil || !strings.Contains(content, "检查 Redis 内存碎片与慢日志") {
		t.Fatalf("ReadSkillContent failed: err=%v content=%q", err, content)
	}

	// Deleting builtin or system skill must be rejected.
	if _, err := rt.DeleteCustomSkill("builtin:arcssh-terminal-handbook"); err == nil {
		t.Fatal("builtin skill deletion should fail")
	}
	if _, err := rt.DeleteCustomSkill("system:claude:sys-claude"); err == nil {
		t.Fatal("system skill deletion should fail")
	}

	// Deleting custom skill succeeds and removes it from disk & listing.
	items, err = rt.DeleteCustomSkill(customDirID)
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		if it.ID == customDirID {
			t.Fatalf("deleted custom skill still listed: %+v", it)
		}
	}
}
