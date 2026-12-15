package app

import (
	"archive/zip"
	"arcssh/internal/backup"
	"arcssh/internal/model"
	"arcssh/internal/selfupdate"
	"arcssh/internal/store"
	"arcssh/internal/updatesign"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/text/encoding/simplifiedchinese"
)

func TestExtendedOpenSSHConfigParsing(t *testing.T) {
	home := t.TempDir()
	sshDir := filepath.Join(home, ".ssh")
	if err := os.MkdirAll(sshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	rawCfg := `
Host edge-gw
  HostName 198.51.100.10
  Port 2202
  User gateway
  ProxyCommand ssh -W %h:%p bastion-edge
  IdentitiesOnly yes
  IdentityFile ~/.ssh/edge_ed25519
  IdentityFile ~/.ssh/edge_rsa
  IdentityFile ~/.ssh/edge_ed25519
  CertificateFile ~/.ssh/edge_ed25519-cert.pub
  ForwardAgent yes
  ServerAliveInterval 15
  ServerAliveCountMax 4
  ProxyJump jump-1
`
	cfgPath := filepath.Join(sshDir, "config")
	if err := os.WriteFile(cfgPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}
	list, err := parseOpenSSHConfigRich(cfgPath, home, "root", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 {
		t.Fatalf("expected 1 candidate, got %d", len(list))
	}
	c := list[0]
	wantKey1 := filepath.Join(home, ".ssh", "edge_ed25519")
	wantKey2 := filepath.Join(home, ".ssh", "edge_rsa")
	wantCert := filepath.Join(home, ".ssh", "edge_ed25519-cert.pub")
	if c.ProxyCommand != "ssh -W %h:%p bastion-edge" || !c.IdentitiesOnly || !c.ForwardAgent ||
		c.ServerAliveInterval != 15 || c.ServerAliveCountMax != 4 || c.ProxyJump != "jump-1" ||
		c.IdentityFile != wantKey1 || c.CertificateFile != wantCert ||
		len(c.IdentityFiles) != 2 || c.IdentityFiles[0] != wantKey1 || c.IdentityFiles[1] != wantKey2 {
		t.Fatalf("extended ssh config mismatch: %+v", c)
	}
}

func TestWave2ImportersXshellTabbyWindTermWinSCPAndCaps(t *testing.T) {
	// 1. Xshell (.xsh) UTF-16LE + GB18030 + .xts archive + folder
	xshBody := "[SessionInfo]\r\nVersion=7.0\r\n[CONNECTION]\r\nHost=10.20.1.5\r\nPort=2222\r\nProtocol=SSH\r\n[CONNECTION:AUTHENTICATION]\r\nUserName=ops\r\nUserKey=fake_rsa\r\n"
	bXsh, err := parseXshellContent(xshBody, "prod-box.xsh")
	if err != nil || len(bXsh.Hosts) != 1 || bXsh.Hosts[0].Host != "10.20.1.5" || bXsh.Hosts[0].Port != 2222 || bXsh.Hosts[0].Username != "ops" {
		t.Fatalf("xshell .xsh parse failed: err=%v res=%+v", err, bXsh)
	}

	// UTF-16LE with BOM
	var utf16Buf bytes.Buffer
	utf16Buf.Write([]byte{0xff, 0xfe})
	for _, r := range xshBody {
		utf16Buf.WriteByte(byte(r))
		utf16Buf.WriteByte(byte(r >> 8))
	}
	if decoded := decodeImportBytes(utf16Buf.Bytes()); !strings.Contains(decoded, "Host=10.20.1.5") {
		t.Fatalf("UTF-16LE decode failed: %q", decoded)
	}

	// GB18030 round-trip
	gbRaw, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte("[CONNECTION]\nHost=10.20.1.9\nDescription=中文节点\n"))
	if err != nil {
		t.Fatal(err)
	}
	if decGB := decodeImportBytes(gbRaw); !strings.Contains(decGB, "中文节点") {
		t.Fatalf("GB18030 decode failed: %q", decGB)
	}

	// .xts zip archive
	tmpDir := t.TempDir()
	xtsPath := filepath.Join(tmpDir, "export.xts")
	zf, err := os.Create(xtsPath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(zf)
	w, err := zw.Create("Prod/Cluster/web-01.xsh")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte(xshBody))
	_ = zw.Close()
	_ = zf.Close()

	appInst, err := New(t.TempDir(), EmitterFunc(func(string, any) {}), Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = Shutdown(context.Background(), appInst) }()

	prevXts, err := appInst.PreviewThirdPartyImportFile("auto", xtsPath)
	if err != nil || prevXts.Format != "xshell" || len(prevXts.Items) != 1 || prevXts.Items[0].GroupPath != "Prod/Cluster" {
		t.Fatalf("PreviewThirdPartyImportFile .xts failed: err=%v prev=%+v", err, prevXts)
	}

	// 2. Tabby YAML (without external YAML library): profileDefaults + group defaults + explicit null + vault warning
	keyFile := filepath.Join(tmpDir, "tabby_key")
	tabbyYAML := fmt.Sprintf(`
version: 3
encrypted: false
vault:
  iv: abc
groups:
  - id: grp-prod
    name: Production
    defaults:
      ssh:
        options:
          user: deploy
profileDefaults:
  ssh:
    options:
      port: 2200
      user: globaluser
profiles:
  - type: ssh
    name: api-server
    group: grp-prod
    options:
      host: 10.30.1.10
      auth: publicKey
      privateKeys: ["file://%s"]
      jumpHost: bastion-1
      socksProxyHost: 127.0.0.1:1080
  - type: ssh
    name: explicit-null-user
    group: grp-prod
    options:
      host: 10.30.1.11
      user: null
`, filepath.ToSlash(keyFile))
	bTabby, err := parseTabbyContent(tabbyYAML, "config.yaml")
	if err != nil || len(bTabby.Hosts) != 1 || bTabby.Skipped != 1 {
		t.Fatalf("Tabby YAML parse mismatch: err=%v batch=%+v", err, bTabby)
	}
	th := bTabby.Hosts[0]
	if th.Name != "api-server" || th.Port != 2200 || th.Username != "deploy" || th.GroupPath != "Production" ||
		th.ProxyJump != "bastion-1" || th.Proxy == nil || th.Proxy.Type != "socks5" || th.Proxy.Port != 1080 ||
		th.KeyPath != filepath.Clean(keyFile) || len(bTabby.Warnings) == 0 {
		t.Fatalf("Tabby host fields mismatch: %+v warnings=%v", th, bTabby.Warnings)
	}

	// Encrypted Tabby must reject
	if _, err := parseTabbyContent("encrypted: true\nprofiles: []\n", "config.yaml"); err == nil {
		t.Fatal("expected encrypted Tabby YAML to fail")
	}

	// 3. WindTerm user.sessions
	windJSON := `[
  {"session.label":"wt-app","session.group":"Cloud>App","session.target":"ops@10.40.1.8","session.port":2222,"session.protocol":"SSH","session.autoExecution":"cd /srv && ls"},
  {"session.label":"wt-serial","session.protocol":"Serial","session.target":"COM1"}
]`
	bWind, err := parseWindTermContent(windJSON, "user.sessions")
	if err != nil || len(bWind.Hosts) != 1 || bWind.Skipped != 1 || bWind.Hosts[0].Username != "ops" ||
		bWind.Hosts[0].GroupPath != "Cloud/App" || len(bWind.Hosts[0].InitCommands) != 1 || bWind.Hosts[0].InitCommands[0] != "cd /srv && ls" {
		t.Fatalf("WindTerm parse mismatch: err=%v batch=%+v", err, bWind)
	}

	// 4. WinSCP.ini
	winscpINI := `
[Sessions\Default%20Settings]
HostName=ignored
[Sessions\Infra/Core%20Node]
HostName=10.50.1.7
UserName=admin
PortNumber=2222
FSProtocol=2
ProxyMethod=2
ProxyHost=127.0.0.1
ProxyPort=1080
ProxyUsername=puser
Tunnel=1
TunnelHostName=jump@203.0.113.9
TunnelPortNumber=2202
`
	bWinSCP, err := parseWinSCPContent(winscpINI, "WinSCP.ini")
	if err != nil || len(bWinSCP.Hosts) != 1 {
		t.Fatalf("WinSCP parse mismatch: err=%v batch=%+v", err, bWinSCP)
	}
	wh := bWinSCP.Hosts[0]
	if wh.Name != "Core Node" || wh.GroupPath != "Infra" || wh.Proxy == nil || wh.Proxy.Type != "socks5" ||
		wh.Proxy.Port != 1080 || wh.Proxy.Username != "puser" || wh.ProxyJump != "jump@203.0.113.9:2202" {
		t.Fatalf("WinSCP host mismatch: %+v", wh)
	}

	// 5. Hard caps: 16 MiB file cap, 5000 entries cap, 32 depth cap
	oversized := strings.Repeat("a", importMaxFileSize+10)
	if _, _, err := parseThirdPartyContent("csv", oversized, "big.csv"); err == nil {
		t.Fatal("expected >16 MiB import content to be rejected")
	}

	var manyCSV strings.Builder
	manyCSV.WriteString("name,host,port,username,group\n")
	deepGroup := strings.Repeat("d/", 40) + "leaf"
	for i := 0; i < importMaxEntries+100; i++ {
		if i == 0 {
			manyCSV.WriteString(fmt.Sprintf("h-%d,10.0.0.%d,22,root,%s\n", i, (i%250)+1, deepGroup))
		} else {
			manyCSV.WriteString(fmt.Sprintf("h-%d,10.1.%d.%d,22,root,grp\n", i, (i/250)%250, (i%250)+1))
		}
	}
	capBatch, _, err := parseThirdPartyContent("csv", manyCSV.String(), "many.csv")
	if err != nil {
		t.Fatal(err)
	}
	if len(capBatch.Hosts) != importMaxEntries {
		t.Fatalf("expected capped entries=%d, got %d", importMaxEntries, len(capBatch.Hosts))
	}
	segs := strings.Split(capBatch.Hosts[0].GroupPath, "/")
	if len(segs) != importMaxGroupDepth {
		t.Fatalf("expected depth capped to %d, got %d (%q)", importMaxGroupDepth, len(segs), capBatch.Hosts[0].GroupPath)
	}
	if len(capBatch.Warnings) < 2 {
		t.Fatalf("expected truncation warnings for entries and depth, got %v", capBatch.Warnings)
	}
}

func TestSftpDirCache32MiBLRUEviction(t *testing.T) {
	cache := newSftpDirCache()
	if cache.maxBytes != 32<<20 {
		t.Fatalf("expected 32 MiB default cache cap, got %d", cache.maxBytes)
	}
	// Construct ~3.6 MiB directory payloads so 10 entries exceed 32 MiB and force LRU eviction.
	makeBigEntries := func(tag string, count int) []model.SftpEntry {
		pad := strings.Repeat(tag, 512)
		out := make([]model.SftpEntry, count)
		for i := range out {
			out[i] = model.SftpEntry{
				Name:    fmt.Sprintf("%s-%d", pad, i),
				Path:    fmt.Sprintf("/dir/%s-%d", pad, i),
				RawPath: fmt.Sprintf("/dir/%s-%d", pad, i),
			}
		}
		return out
	}

	for i := 0; i < 12; i++ {
		dir := fmt.Sprintf("/big-%02d", i)
		entries := makeBigEntries(fmt.Sprintf("X%02d", i), 700)
		cache.storeEntry("sess-1", makeCacheKey("utf-8", dir), dir, entries)
		// Touch /big-00 right after adding /big-04 so /big-00 stays hot while /big-01 becomes oldest.
		if i == 5 {
			if _, ok := cache.lookupFresh("sess-1", "utf-8", "/big-00", time.Minute); !ok {
				t.Fatal("expected /big-00 to still be cached when touched")
			}
		}
	}
	if gotBytes := cache.TotalBytes(); gotBytes > sftpDirCacheMaxBytes {
		t.Fatalf("cache TotalBytes = %d exceeds 32 MiB limit %d", gotBytes, sftpDirCacheMaxBytes)
	}
	if _, stillHasOldest := cache.lookupFresh("sess-1", "utf-8", "/big-01", time.Minute); stillHasOldest {
		t.Fatal("expected cold /big-01 to be evicted by 32 MiB LRU")
	}
	if _, stillHasNewest := cache.lookupFresh("sess-1", "utf-8", "/big-11", time.Minute); !stillHasNewest {
		t.Fatal("expected hot newest /big-11 to remain in cache")
	}
	cache.clearAll()
	if cache.TotalBytes() != 0 || cache.Len() != 0 {
		t.Fatalf("expected empty cache after clearAll, got bytes=%d len=%d", cache.TotalBytes(), cache.Len())
	}
}

func TestDevImportOnlyInDevAndStripsCloudSecrets(t *testing.T) {
	relDir := t.TempDir()
	devDir := t.TempDir()

	// Seed release vault with host + key + cloud sync token/secret (must NOT leak to dev)
	relStore, err := store.Open(relDir)
	if err != nil {
		t.Fatal(err)
	}
	_, err = relStore.SaveGroup(model.Group{Name: "Prod"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = relStore.SaveHost(model.HostConfig{
		Name: "rel-host",
		Host: "10.88.1.2",
		Port: 22,
		Auth: model.AuthConfig{Method: "password", Username: "ops", Password: "rel-password"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = relStore.SaveSyncConfig(model.SyncConfig{
		Provider: "gist",
		GistID:   "secret-gist-id",
		TokenRef: "ghp_super_secret_cloud_token",
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = relStore.Close()

	devApp, err := New(devDir, EmitterFunc(func(string, any) {}), Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = Shutdown(context.Background(), devApp) }()

	// 1. Non-dev mode refuses import.
	fBool := false
	devModeOverrideForTest = &fBool
	t.Cleanup(func() { devModeOverrideForTest = nil })

	stNonDev, err := devApp.CheckDevReleaseImportFromDir(relDir)
	if err != nil || stNonDev.Eligible {
		t.Fatalf("non-dev build should not be eligible: err=%v st=%+v", err, stNonDev)
	}
	if _, err := devApp.ImportFromReleaseData(relDir); err == nil {
		t.Fatal("expected non-dev ImportFromReleaseData to fail")
	}

	// 2. Dev mode detects empty vault + release dir and re-encrypts cleanly.
	tBool := true
	devModeOverrideForTest = &tBool

	stDev, err := devApp.CheckDevReleaseImportFromDir(relDir)
	if err != nil || !stDev.Eligible || !stDev.HasReleaseData || stDev.HostCount != 1 {
		t.Fatalf("expected dev import eligible, got err=%v st=%+v", err, stDev)
	}
	res, err := devApp.ImportFromReleaseData(relDir)
	if err != nil || !res.Imported || res.HostCount != 1 || res.GroupCount != 1 {
		t.Fatalf("ImportFromReleaseData failed: err=%v res=%+v", err, res)
	}

	hosts := devApp.store.ListHosts().Hosts
	if len(hosts) != 1 || hosts[0].Name != "rel-host" {
		t.Fatalf("unexpected imported hosts: %+v", hosts)
	}
	full, err := devApp.store.GetHostForEdit(hosts[0].ID)
	if err != nil || full.Auth.Password != "rel-password" {
		t.Fatalf("expected host password decrypted & re-encrypted cleanly, got err=%v pw=%q", err, full.Auth.Password)
	}
	if syncCfg, tok, _ := devApp.store.SyncConfigDecrypted(); tok != "" || (syncCfg.Provider != "" && syncCfg.Provider != "none") || syncCfg.GistID != "" {
		t.Fatalf("cloud sync token/config must be excluded on dev import: %+v tok=%q", syncCfg, tok)
	}

	// Second attempt after marker must report already imported and refuse overwrite.
	stAgain, err := devApp.CheckDevReleaseImportFromDir(relDir)
	if err != nil || stAgain.Eligible || !stAgain.AlreadyImported {
		t.Fatalf("expected second dev import ineligible: err=%v st=%+v", err, stAgain)
	}
}

func TestSignedSelfUpdateVerification(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	otherPub, otherPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_ = otherPub

	// Build a fake zip archive containing the updated binary.
	exeName := "arcssh"
	if runtime.GOOS == "windows" {
		exeName = "arcssh.exe"
	}
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	fw, err := zw.Create(exeName)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write([]byte("new-arcssh-binary-payload"))
	_ = zw.Close()
	pkgBytes := zipBuf.Bytes()
	pkgSum := sha256.Sum256(pkgBytes)
	pkgSHA := hex.EncodeToString(pkgSum[:])

	assetFilename := "arcssh-99.0.0.zip"
	validSig, err := updatesign.Sign(priv, bytes.NewReader(pkgBytes), "99.0.0", assetFilename, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	wrongKeySig, err := updatesign.Sign(otherPriv, bytes.NewReader(pkgBytes), "99.0.0", assetFilename, time.Now())
	if err != nil {
		t.Fatal(err)
	}

	var muMode string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".zip") {
			if muMode == "tampered-body" {
				_, _ = w.Write([]byte("tampered-zip-payload"))
				return
			}
			_, _ = w.Write(pkgBytes)
			return
		}
		sigToUse := validSig
		switch muMode {
		case "unsigned":
			sigToUse = ""
		case "wrong-key":
			sigToUse = wrongKeySig
		}
		platKey := runtime.GOOS + "-" + runtime.GOARCH
		if runtime.GOOS == "linux" {
			platKey = "linux-" + runtime.GOARCH + "-appimage"
		}
		manifest := updateManifest{
			Version: "99.0.0",
			Platforms: map[string]updatePlatformAsset{
				platKey: {
					Filename:  assetFilename,
					URL:       "http://" + r.Host + "/" + assetFilename,
					SHA256:    pkgSHA,
					Size:      int64(len(pkgBytes)),
					Signature: sigToUse,
				},
			},
		}
		_ = json.NewEncoder(w).Encode(manifest)
	}))
	defer srv.Close()

	dataDir := t.TempDir()
	installDir := t.TempDir()
	fakeExe := filepath.Join(installDir, exeName)
	if err := os.WriteFile(fakeExe, []byte("current-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	var inst selfupdate.Install
	if runtime.GOOS == "windows" {
		inst = selfupdate.Install{Kind: selfupdate.KindWindowsPortable, Exe: fakeExe, Root: installDir}
	} else {
		inst = selfupdate.Install{Kind: selfupdate.KindLinuxPrefix, Exe: fakeExe, Root: installDir}
	}

	a, err := New(dataDir, EmitterFunc(func(string, any) {}), Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = Shutdown(context.Background(), a) }()

	// 1. Unsigned must fail BEFORE downloading.
	muMode = "unsigned"
	if _, err := a.downloadAndApplyUpdateWithOptions(context.Background(), "1.0.0", runtime.GOOS, runtime.GOARCH, srv.URL+"/latest.json", inst, selfupdate.ReasonNone, pub); err == nil {
		t.Fatal("expected unsigned manifest to be rejected")
	}

	// 2. Wrong Ed25519 key signature must fail.
	muMode = "wrong-key"
	if _, err := a.downloadAndApplyUpdateWithOptions(context.Background(), "1.0.0", runtime.GOOS, runtime.GOARCH, srv.URL+"/latest.json", inst, selfupdate.ReasonNone, pub); err == nil {
		t.Fatal("expected wrong-key signature to be rejected")
	}

	// 3. Tampered archive body with valid metadata sig must fail SHA-256 verification.
	muMode = "tampered-body"
	if _, err := a.downloadAndApplyUpdateWithOptions(context.Background(), "1.0.0", runtime.GOOS, runtime.GOARCH, srv.URL+"/latest.json", inst, selfupdate.ReasonNone, pub); err == nil {
		t.Fatal("expected tampered package to fail digest/signature verification")
	}

	// 4. Valid signed package downloads, verifies, extracts, stages helper, and marks ready.
	muMode = "valid"
	st, err := a.downloadAndApplyUpdateWithOptions(context.Background(), "1.0.0", runtime.GOOS, runtime.GOARCH, srv.URL+"/latest.json", inst, selfupdate.ReasonNone, pub)
	if err != nil || st.State != "ready" || !st.RestartRequired {
		t.Fatalf("expected signed self-update ready, got err=%v st=%+v", err, st)
	}
	if st.InstallerPath == "" {
		t.Fatal("expected staged binary installer path")
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "updates", "pending_job.json")); statErr != nil {
		t.Fatalf("expected pending_job.json to be written: %v", statErr)
	}

	_ = backup.UseCheapKDFForTests
}
