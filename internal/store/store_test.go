package store

import (
	"arcssh/internal/model"
	"encoding/json"
	"os"
	"path/filepath"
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
	if strings.Count(string(raw), "dpapi:v1:") != 8 || original.Auth.Password != copy.Auth.Password || original.Proxy.Password != copy.Proxy.Password {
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
	for _, secret := range []string{"dpapi:v1:", "unique-", `"privateKeyPath"`, `"auth"`} {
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
	if !strings.HasSuffix(text, "ssh 'name with space '' ; $(@host' -p 22") {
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
	if p.Scrollback != 7400 || p.UIFontSize != 11 || p.TerminalLineHeight != 1.8 || p.MaxEditFileSizeMB != 100 {
		t.Fatal(p)
	}
	p.UIFontSize = 22
	p.TerminalLineHeight = 0.5
	p.MaxEditFileSizeMB = -2
	p.UIDensity = "invalid"
	p.TerminalCursorStyle = "invalid"
	if err := s.SaveAppPrefs(p); err != nil {
		t.Fatal(err)
	}
	p = s.AppPrefs()
	if p.UIFontSize != 18 || p.TerminalLineHeight != 1 || p.MaxEditFileSizeMB != 1 || p.TerminalCursorStyle != "block" || p.UIDensity != "compact" {
		t.Fatal(p)
	}
}
