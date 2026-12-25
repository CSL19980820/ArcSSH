package store

import (
	"arcssh/internal/model"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestVaultSecretsAndGroupDeletion(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	group, err := s.SaveGroup(model.Group{Name: "研发"})
	if err != nil {
		t.Fatal(err)
	}
	cfg := model.HostConfig{
		Name: "主机", Host: "test.local", Port: 2222, GroupID: group.ID,
		Auth:  model.AuthConfig{Method: "password", Username: "root", Password: "unique-password", PrivateKeyPem: "unique-pem", Passphrase: "unique-passphrase", PrivateKeyPath: "C:/key"},
		Proxy: model.ProxyConfig{Type: "http", Password: "unique-proxy"},
	}
	saved, err := s.SaveHost(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RecordUsage(saved.ID); err != nil {
		t.Fatal(err)
	}
	duplicate, err := s.DuplicateHost(saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if duplicate.Name != "主机 (副本)" || duplicate.UseCount != 0 || duplicate.LastConnectedAt != 0 {
		t.Fatalf("duplicate usage or name is wrong: %+v", duplicate)
	}
	if err := s.DeleteGroup(group.ID); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "vault.json"))
	if err != nil {
		t.Fatal(err)
	}
	var persisted vault
	if err := json.Unmarshal(raw, &persisted); err != nil {
		t.Fatal(err)
	}
	if len(persisted.Hosts) != 2 {
		t.Fatal("group deletion removed hosts")
	}
	original, copy := persisted.Hosts[0], persisted.Hosts[1]
	if original.GroupID != "" || copy.GroupID != "" || original.UseCount != 1 || original.LastConnectedAt == 0 {
		t.Fatal("group or usage metadata did not persist")
	}
	for _, secret := range []string{cfg.Auth.Password, cfg.Auth.PrivateKeyPem, cfg.Auth.Passphrase, cfg.Proxy.Password} {
		if strings.Contains(string(raw), secret) {
			t.Fatal("plaintext credential persisted")
		}
	}
	wantPrefix := "gcm:v1:"
	if runtime.GOOS == "windows" {
		wantPrefix = "dpapi:v1:"
	}
	if strings.Count(string(raw), wantPrefix) != 8 || original.Auth.Password != copy.Auth.Password || original.Proxy.Password != copy.Proxy.Password {
		t.Fatal("duplicate did not preserve encrypted credentials")
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	view, err := s.GetHostForEdit(duplicate.ID)
	if err != nil || view.Auth.Password != cfg.Auth.Password || view.Auth.PrivateKeyPem != cfg.Auth.PrivateKeyPem ||
		view.Auth.Passphrase != cfg.Auth.Passphrase || view.Proxy.Password != cfg.Proxy.Password {
		t.Fatal("credential restoration failed", err)
	}
	data, err := json.Marshal(s.ListHosts())
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"dpapi:v1:", "gcm:v1:", "unique-", `"privateKeyPath"`, `"auth"`} {
		if strings.Contains(string(data), secret) {
			t.Fatal("secret field in host list")
		}
	}
	public, err := s.CopyConnectionInfo(saved.ID, false)
	if err != nil || strings.Contains(public, cfg.Auth.Password) || !strings.Contains(public, "ssh root@test.local -p 2222") {
		t.Fatal("invalid public connection info", err)
	}
	private, err := s.CopyConnectionInfo(saved.ID, true)
	if err != nil || !strings.Contains(private, "密码："+cfg.Auth.Password) || !strings.Contains(private, "私钥路径："+cfg.Auth.PrivateKeyPath) {
		t.Fatal("invalid secret connection info", err)
	}
}

func TestCopyConnectionQuotesPowerShellArgument(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	h, err := s.SaveHost(model.HostConfig{Host: "host", Port: 22, Auth: model.AuthConfig{Username: "name with space ' ; $("}})
	if err != nil {
		t.Fatal(err)
	}
	text, err := s.CopyConnectionInfo(h.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	wantSuffix := "ssh 'name with space '\\'' ; $(@host' -p 22"
	if runtime.GOOS == "windows" {
		wantSuffix = "ssh 'name with space '' ; $(@host' -p 22"
	}
	if !strings.HasSuffix(text, wantSuffix) {
		t.Fatalf("unexpected command: %q", text)
	}
}

func TestAppearanceDefaultsAndLegacyPrefs(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	p := s.AppPrefs()
	if p.Scrollback != 3000 || p.MaxEditFileSizeMB != 5 || p.Theme != "obsidian" || p.TerminalLineHeight != 1.25 || p.UIFontSize != 13 || p.UIDensity != "compact" || p.TerminalCursorStyle != "block" {
		t.Fatal(p)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "prefs.json"), []byte(`{"scrollback":7400,"uiFontSize":-2,"terminalLineHeight":4,"maxEditFileSizeMB":999}`), 0600); err != nil {
		t.Fatal(err)
	}
	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p = s.AppPrefs()
	if p.Scrollback != 7400 || p.UIFontSize != 11 || p.TerminalLineHeight != 2.0 || p.MaxEditFileSizeMB != 100 {
		t.Fatal(p)
	}
	p.UIFontSize = 22
	p.TerminalLineHeight = 0.5
	p.MaxEditFileSizeMB = -2
	p.UIDensity = "invalid"
	p.TerminalCursorStyle = "invalid"
	p.TerminalFontWeight = "invalid"
	p.TerminalFontWeightBold = "999"
	p.TerminalLetterSpacing = 12
	p.EditorOpenMode = "invalid"
	p.EditorSplitLayout = "invalid"
	p.EditorTabSize = 3
	p.EditorFontSize = 30
	p.SftpSidebarWidth = 900
	p.DefaultHostTimeoutMs = 500
	p.DefaultHostKeepaliveMs = -10
	p.DefaultHostKeepaliveMaxCount = 99
	if err := s.SaveAppPrefs(p); err != nil {
		t.Fatal(err)
	}
	p = s.AppPrefs()
	if p.UIFontSize != 18 || p.TerminalLineHeight != 1 || p.MaxEditFileSizeMB != 1 || p.TerminalCursorStyle != "block" || p.UIDensity != "compact" ||
		p.TerminalFontWeight != "400" || p.TerminalFontWeightBold != "600" || p.TerminalLetterSpacing != 6 ||
		p.EditorOpenMode != "split" || p.EditorSplitLayout != "top" || p.EditorTabSize != 2 || p.EditorFontSize != 20 ||
		p.SftpSidebarWidth != 720 || p.DefaultHostTimeoutMs != 1000 || p.DefaultHostKeepaliveMs != 0 || p.DefaultHostKeepaliveMaxCount != 30 {
		t.Fatal(p)
	}
	p.TerminalLetterSpacing = -8
	p.EditorFontSize = 6
	p.EditorTabSize = 4
	p.SftpSidebarWidth = 100
	p.SftpShowHidden = false
	if err := s.SaveAppPrefs(p); err != nil {
		t.Fatal(err)
	}
	p = s.AppPrefs()
	if p.TerminalLetterSpacing != -2 || p.EditorFontSize != 11 || p.EditorTabSize != 4 || p.SftpSidebarWidth != 180 || p.SftpShowHidden {
		t.Fatal(p)
	}
}

func TestNewDefaultsLegacyUpgradeAndDebouncedUsageFlush(t *testing.T) {
	dir := t.TempDir()
	// Simulate a legacy prefs.json missing all newly added fields.
	if err := os.WriteFile(filepath.Join(dir, "prefs.json"), []byte(`{"theme":"obsidian","fontSize":15}`), 0600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	p := s.AppPrefs()
	if p.PrivacyMask != false || !p.CopyOnSelect || p.RightClickAction != "menu" || !p.ConfirmMultiLinePaste ||
		!p.AutoReconnect || p.SftpDockMode != "left" || !p.TerminalCursorBlink || !p.ShowExtensions || p.ShowSnippetBar ||
		!p.SftpShowHidden || p.TerminalFontWeight != "400" || p.TerminalFontWeightBold != "600" || p.TerminalLetterSpacing != 0 ||
		!p.TerminalInlineGhost || p.EditorOpenMode != "split" || p.EditorSplitLayout != "top" || !p.EditorWordWrap ||
		p.EditorTabSize != 2 || p.EditorFontSize != 13 || p.EditorBackupBeforeSave || p.SftpSidebarWidth != 260 ||
		p.DefaultHostTimeoutMs != 10000 || p.DefaultHostKeepaliveMs != 10000 || p.DefaultHostKeepaliveMaxCount != 5 ||
		p.DefaultHostTermType != "xterm-256color" || p.DefaultHostEncoding != "utf-8" || p.DefaultHostCompression ||
		!p.DefaultHostFollowCwd || !p.DefaultHostOpenFiles || p.DefaultHostOpenMonitor {
		t.Fatalf("unexpected upgraded prefs: %+v", p)
	}

	h, err := s.SaveHost(model.HostConfig{
		Name: "web-01", Host: "10.0.0.10", Port: 22, Color: "red", Tags: []string{"prod"},
		Bookmarks: []string{"/etc/nginx"},
		Auth:      model.AuthConfig{Method: "password", Username: "ops", Password: "secret"},
		Prefs:     model.HostPrefs{OpenFilesByDefault: true, OpenMonitorByDefault: false, FollowCwd: true, MonitorIntervalMs: 2000},
	})
	if err != nil {
		t.Fatal(err)
	}
	if h.Color != "red" || len(h.Tags) != 1 || !h.OpenFilesByDefault || h.OpenMonitorByDefault || !h.FollowCwd || h.MonitorIntervalMs != 2000 {
		t.Fatalf("HostSummary missing non-sensitive prefs: %+v", h)
	}

	updated, err := s.UpdateHostBookmarks(h.ID, []string{"/var/log", " /var/log ", "/etc/nginx", ""})
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Bookmarks) != 2 || updated.Bookmarks[0] != "/var/log" || updated.Bookmarks[1] != "/etc/nginx" {
		t.Fatalf("unexpected bookmarks: %+v", updated.Bookmarks)
	}

	// RecordUsage updates memory immediately and must flush cleanly on Close without losing updates.
	for range 3 {
		if err := s.RecordUsage(h.ID); err != nil {
			t.Fatal(err)
		}
	}
	inMem, err := s.GetHostForEdit(h.ID)
	if err != nil || inMem.UseCount != 3 || inMem.LastConnectedAt == 0 {
		t.Fatalf("in-memory usage not updated: %+v %v", inMem, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	persisted, err := reopened.GetHostForEdit(h.ID)
	if err != nil || persisted.UseCount != 3 || persisted.LastConnectedAt == 0 {
		t.Fatalf("debounced usage lost on Close: %+v %v", persisted, err)
	}

	// Verify presets are pure Linux Chinese ops snippets with no Windows E:\ scripts.
	snippets, err := reopened.ListSnippets()
	if err != nil || len(snippets) < 8 {
		t.Fatalf("snippets: %v %+v", err, snippets)
	}
	hasPinned, hasDangerous := false, false
	for _, sn := range snippets {
		if sn.Shell != "linux" || strings.Contains(sn.Body, `E:\`) {
			t.Fatalf("unexpected non-linux or windows preset: %+v", sn)
		}
		if sn.Pinned {
			hasPinned = true
		}
		if sn.Dangerous {
			hasDangerous = true
		}
	}
	if !hasPinned || !hasDangerous {
		t.Fatalf("expected pinned and dangerous preset flags")
	}
}

func TestLayoutPrefsNormalization(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	p := s.AppPrefs()
	if p.VaultSidebarWidth != 212 || p.SftpSidebarWidth != 260 || p.SftpBottomHeight != 240 ||
		p.MonitorSidebarWidth != 280 || p.AiDrawerWidth != 420 || p.FocusSidebarWidth != 208 ||
		p.EditorRightWidth != 480 || p.EditorBottomTerminalHeight != 260 || p.TerminalMinHeight != 160 {
		t.Fatalf("unexpected default layout prefs: %+v", p)
	}

	// Below-minimum and above-maximum values must clamp safely.
	extreme := p
	extreme.VaultSidebarWidth = 20
	extreme.SftpSidebarWidth = 9999
	extreme.SftpBottomHeight = 10
	extreme.MonitorSidebarWidth = 10
	extreme.AiDrawerWidth = 9999
	extreme.FocusSidebarWidth = 10
	extreme.EditorRightWidth = 9999
	extreme.EditorBottomTerminalHeight = 10
	extreme.TerminalMinHeight = 9999
	if err := s.SaveAppPrefs(extreme); err != nil {
		t.Fatal(err)
	}
	clamped := s.AppPrefs()
	if clamped.VaultSidebarWidth != 180 || clamped.SftpSidebarWidth != 720 || clamped.SftpBottomHeight != 140 ||
		clamped.MonitorSidebarWidth != 220 || clamped.AiDrawerWidth != 900 || clamped.FocusSidebarWidth != 160 ||
		clamped.EditorRightWidth != 900 || clamped.EditorBottomTerminalHeight != 140 || clamped.TerminalMinHeight != 360 {
		t.Fatalf("unexpected clamped layout prefs: %+v", clamped)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if got := reopened.AppPrefs(); got.SftpSidebarWidth != 720 || got.AiDrawerWidth != 900 || got.TerminalMinHeight != 360 {
		t.Fatalf("layout prefs did not persist cleanly: %+v", got)
	}
}

func TestOpenLockedDirReturnsErrLocked(t *testing.T) {
	dir := t.TempDir()
	first, err := Open(dir)
	if err != nil {
		t.Fatalf("first Open failed: %v", err)
	}
	if _, err := Open(dir); !errors.Is(err, ErrLocked) {
		_ = first.Close()
		t.Fatalf("expected ErrLocked while dir is locked, got %v", err)
	}
	if err := first.Close(); err != nil {
		t.Fatalf("close first store failed: %v", err)
	}
	second, err := Open(dir)
	if err != nil {
		t.Fatalf("Open after Close failed: %v", err)
	}
	if err := second.Close(); err != nil {
		t.Fatalf("close second store failed: %v", err)
	}
}
