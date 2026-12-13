package app

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParseOpenSSHConfigFile(t *testing.T) {
	home := t.TempDir()
	sshDir := filepath.Join(home, ".ssh")
	confD := filepath.Join(sshDir, "conf.d")
	if err := os.MkdirAll(confD, 0700); err != nil {
		t.Fatal(err)
	}
	subCfg := `
Host prod-db
  HostName 10.0.1.20
  Port=5432
  User dba
  IdentityFile ~/.ssh/db_ed25519
`
	if err := os.WriteFile(filepath.Join(confD, "db.conf"), []byte(subCfg), 0600); err != nil {
		t.Fatal(err)
	}
	mainCfg := `
# Global comment
Include conf.d/*.conf

Host web-01 web-02
  HostName 10.0.2.10
  ProxyJump bastion

Host *.internal
  User ignored-wildcard

Host bastion
  HostName 203.0.113.5
  Port 2222

Host *
  User ops
  IdentityFile ~/.ssh/id_ed25519
`
	cfgPath := filepath.Join(sshDir, "config")
	if err := os.WriteFile(cfgPath, []byte(mainCfg), 0600); err != nil {
		t.Fatal(err)
	}

	got, err := parseOpenSSHConfigFile(cfgPath, home, "fallback", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 4 {
		t.Fatalf("expected 4 candidates, got %d: %+v", len(got), got)
	}
	if got[0].Alias != "prod-db" || got[0].Host != "10.0.1.20" || got[0].Port != 5432 || got[0].Username != "dba" ||
		got[0].IdentityFile != filepath.Join(home, ".ssh", "db_ed25519") {
		t.Fatalf("unexpected included candidate: %+v", got[0])
	}
	if got[1].Alias != "web-01" || got[1].Host != "10.0.2.10" || got[1].Port != 22 || got[1].Username != "ops" ||
		got[1].ProxyJump != "bastion" || got[1].IdentityFile != filepath.Join(home, ".ssh", "id_ed25519") {
		t.Fatalf("unexpected web-01 candidate: %+v", got[1])
	}
	if got[3].Alias != "bastion" || got[3].Host != "203.0.113.5" || got[3].Port != 2222 || got[3].Username != "ops" {
		t.Fatalf("unexpected bastion candidate: %+v", got[3])
	}
}
