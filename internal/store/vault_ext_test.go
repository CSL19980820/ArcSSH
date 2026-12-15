package store

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestKeychainEncryptionGroupInheritanceAndSyncSnapshot(t *testing.T) {
	dir := t.TempDir()
	crypto.SetDataDir(dir)
	defer crypto.SetDataDir("")

	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	// Default ShowExtensions must now be true so Service Monitor is visible immediately.
	if !st.AppPrefs().ShowExtensions {
		t.Fatalf("expected default ShowExtensions=true")
	}

	// 1. Keychain key + identity + proxy profile (verify zero plaintext on disk)
	savedKey, err := st.SaveCredentialKey(model.CredentialKey{
		Name:          "prod-ed25519",
		KeyType:       "ed25519",
		PublicKey:     "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest",
		PrivateKeyRef: "-----BEGIN OPENSSH PRIVATE KEY-----\nSUPER_SECRET_PEM\n-----END OPENSSH PRIVATE KEY-----",
		PassphraseRef: "my-key-passphrase",
	})
	if err != nil {
		t.Fatalf("SaveCredentialKey: %v", err)
	}
	if savedKey.PrivateKeyRef != "[sealed]" || savedKey.PassphraseRef != "[sealed]" {
		t.Fatalf("expected sealed markers in view, got %+v", savedKey)
	}

	savedIdent, err := st.SaveIdentity(model.Identity{
		Name:        "ops-admin",
		Username:    "deploy",
		AuthType:    "key",
		KeyID:       savedKey.ID,
		PasswordRef: "fallback-secret-pw",
	})
	if err != nil {
		t.Fatalf("SaveIdentity: %v", err)
	}

	savedProxy, err := st.SaveProxyProfile(model.ProxyProfile{
		Name:        "corp-socks",
		Type:        "socks5",
		Host:        "127.0.0.1",
		Port:        10808,
		Username:    "puser",
		PasswordRef: "proxy-secret-pw",
	})
	if err != nil {
		t.Fatalf("SaveProxyProfile: %v", err)
	}

	// Verify no plaintext secret on disk
	rawKC, err := os.ReadFile(filepath.Join(dir, keychainFileName))
	if err != nil {
		t.Fatalf("read keychain.json: %v", err)
	}
	for _, secret := range []string{"SUPER_SECRET_PEM", "my-key-passphrase", "fallback-secret-pw", "proxy-secret-pw"} {
		if strings.Contains(string(rawKC), secret) {
			t.Fatalf("plaintext secret %q leaked into keychain.json", secret)
		}
	}

	// 2. Multi-level Group.Defaults inheritance
	parentGrp, err := st.SaveGroup(model.Group{
		Name: "Production",
		Defaults: &model.GroupDefaults{
			Username:       "ops",
			Port:           2222,
			IdentityID:     savedIdent.ID,
			ProxyProfileID: savedProxy.ID,
		},
	})
	if err != nil {
		t.Fatalf("SaveGroup parent: %v", err)
	}
	childGrp, err := st.SaveGroup(model.Group{
		Name:     "Payments",
		ParentID: parentGrp.ID,
		Defaults: &model.GroupDefaults{
			Port: 2200, // overrides parent port while inheriting identity & proxy
		},
	})
	if err != nil {
		t.Fatalf("SaveGroup child: %v", err)
	}

	hostSum, err := st.SaveHost(model.HostConfig{
		Name:    "pay-node-1",
		GroupID: childGrp.ID,
		Host:    "10.8.0.11",
		Port:    0, // inherits 2200 from child group
		Auth:    model.AuthConfig{Method: "key"},
	})
	if err != nil {
		t.Fatalf("SaveHost: %v", err)
	}

	resolved, err := st.ResolveHostForConnect(hostSum.ID)
	if err != nil {
		t.Fatalf("ResolveHostForConnect: %v", err)
	}
	if resolved.Port != 2200 || resolved.Auth.Username != "deploy" || !strings.Contains(resolved.Auth.PrivateKeyPem, "SUPER_SECRET_PEM") || resolved.Auth.Passphrase != "my-key-passphrase" {
		t.Fatalf("unexpected resolved host: port=%d user=%q keyLen=%d pass=%q", resolved.Port, resolved.Auth.Username, len(resolved.Auth.PrivateKeyPem), resolved.Auth.Passphrase)
	}
	if resolved.Proxy.Type != "socks5" || resolved.Proxy.Port != 10808 || resolved.Proxy.Password != "proxy-secret-pw" {
		t.Fatalf("unexpected resolved proxy: %+v", resolved.Proxy)
	}

	// 3. TunnelRule & SyncConfig persistence (encrypted token)
	_, err = st.SaveTunnelRule(model.TunnelRule{
		Name:       "nacos",
		HostID:     hostSum.ID,
		Type:       "local",
		LocalHost:  "127.0.0.1",
		LocalPort:  8848,
		RemoteHost: "127.0.0.1",
		RemotePort: 8848,
		Enabled:    true,
	})
	if err != nil {
		t.Fatalf("SaveTunnelRule: %v", err)
	}
	syncView, err := st.SaveSyncConfig(model.SyncConfig{
		Provider: "webdav",
		Endpoint: "https://dav.example.com",
		Username: "u1",
		TokenRef: "super-secret-dav-token",
	})
	if err != nil {
		t.Fatalf("SaveSyncConfig: %v", err)
	}
	if syncView.TokenRef != "[sealed]" {
		t.Fatalf("expected sealed token view, got %q", syncView.TokenRef)
	}
	rawSync, _ := os.ReadFile(filepath.Join(dir, syncConfigFileName))
	if strings.Contains(string(rawSync), "super-secret-dav-token") {
		t.Fatalf("sync token leaked in plaintext")
	}

	// 4. Sync snapshot export -> apply into a clean store
	snap, err := st.ExportSyncSnapshot()
	if err != nil {
		t.Fatalf("ExportSyncSnapshot: %v", err)
	}
	dir2 := t.TempDir()
	st2, err := Open(dir2)
	if err != nil {
		t.Fatalf("Open second store: %v", err)
	}
	defer st2.Close()
	if err := st2.ApplySyncSnapshot(snap); err != nil {
		t.Fatalf("ApplySyncSnapshot: %v", err)
	}
	if len(st2.ListHosts().Hosts) != 1 || len(st2.ListCredentialKeys()) != 1 || len(st2.ListTunnelRules()) != 1 {
		t.Fatalf("snapshot restore mismatch: hosts=%d keys=%d tunnels=%d",
			len(st2.ListHosts().Hosts), len(st2.ListCredentialKeys()), len(st2.ListTunnelRules()))
	}
}
