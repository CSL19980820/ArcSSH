package app_test

import (
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func noLeaks(t *testing.T, test func(*testing.T)) {
	t.Helper()
	base := runtime.NumGoroutine()
	t.Run("lifecycle", test)
	until := time.Now().Add(4 * time.Second)
	for runtime.NumGoroutine() > base && time.Now().Before(until) {
		time.Sleep(10 * time.Millisecond)
	}
	if runtime.NumGoroutine() > base {
		b := make([]byte, 1<<18)
		t.Fatalf("workers still running\n%s", b[:runtime.Stack(b, true)])
	}
}
func trusted(t *testing.T, h *harness) string {
	t.Helper()
	cfg := h.demo.Host("relay fixture", "")
	key := must(h.app.TestConnection(cfg))(t).HostKeyPending
	check(t, h.app.RespondHostKey(key.ChallengeID, true))
	return must(h.app.SaveHost(cfg))(t).ID
}
func TestRelayNoGoroutineLeak(t *testing.T) {
	noLeaks(t, func(t *testing.T) {
		dst := demo.Home + "/apps-sibling"
		var h *harness
		var cancelOnce, conflictOnce sync.Once
		h = setupWithProgress(t, func(p model.TransferProgress) {
			if p.Direction != "relay" || p.Status != "running" || p.BytesDone == 0 {
				return
			}
			switch p.RemotePath {
			case dst + "2":
				cancelOnce.Do(func() {
					if e := h.app.SftpCancelTransfer(p.TransferID); e != nil {
						t.Error(e)
					}
				})
			case dst + "3":
				conflictOnce.Do(func() {
					if e := h.app.SftpWriteText(p.DstSessionID, p.RemotePath, "other writer"); e != nil {
						t.Error(e)
					}
				})
			}
		})
		id := trusted(t, h)
		s := must(h.app.ConnectHost(id))(t).SessionID
		d := must(h.app.ConnectHost(id))(t).SessionID
		src := demo.Home + "/apps"
		for _, pair := range [][2]string{{src, src}, {src, src + "/nested"}, {src, demo.Home + "/logs"}, {demo.Bin, demo.Home + "/usr/bin/child"}} {
			if _, e := h.app.SftpRelayTransfer(s, pair[0], d, pair[1]); e == nil {
				t.Fatalf("accepted conflicting/unsupported paths %v", pair)
			}
		}
		check(t, h.app.SftpChmod(s, src+"/app.yml", "0600"))
		id = must(h.app.SftpRelayTransfer(s, src, d, dst))(t)
		for {
			p := receive(t, h.progress)
			if p.TransferID != id || p.Status == "running" {
				continue
			}
			if p.Status != "done" || p.DstSessionID != d || p.SrcSessionID != s || p.BytesDone != p.BytesTotal {
				t.Fatal(p)
			}
			break
		}
		if must(h.app.GetTransfer(id))(t).Status != "done" {
			t.Fatal("missing terminal receipt")
		}
		if must(h.app.SftpReadText(d, dst+"/app.yml"))(t) != must(h.app.SftpReadText(s, src+"/app.yml"))(t) {
			t.Fatal("copy differs")
		}
		entries := must(h.app.SftpList(d, dst, false))(t)
		if !slices.ContainsFunc(entries, func(e model.SftpEntry) bool { return e.Name == "app.yml" && e.PermOctal == "0600" }) {
			t.Fatal("lost source file permissions", entries)
		}
		local := filepath.Join(t.TempDir(), "large")
		f, e := os.Create(local)
		check(t, e)
		check(t, f.Truncate(8<<20))
		check(t, f.Close())
		must(h.app.SftpUploadPaths(s, src, []string{local}))(t)
		id = must(h.app.SftpRelayTransfer(s, src+"/large", d, dst+"2"))(t)
		for {
			p := receive(t, h.progress)
			if p.TransferID == id && p.Status != "running" {
				if p.Status != "cancelled" {
					t.Fatal(p)
				}
				break
			}
		}
		id = must(h.app.SftpRelayTransfer(s, src+"/app.yml", d, dst+"3"))(t)
		for {
			p := receive(t, h.progress)
			if p.TransferID == id && p.Status != "running" {
				if p.Status != "error" || !strings.Contains(p.Error, "exists") {
					t.Fatal(p)
				}
				break
			}
		}
		if must(h.app.SftpReadText(d, dst+"3"))(t) != "other writer" {
			t.Fatal("overwrote concurrent destination")
		}
		for _, v := range must(h.app.SftpList(d, demo.Home, true))(t) {
			if v.Path == dst+"2" || strings.HasPrefix(v.Name, ".arcssh-") {
				t.Fatalf("relay residue %s", v.Path)
			}
		}
	})
}
func TestServiceProbeNoGoroutineLeak(t *testing.T) {
	noLeaks(t, func(t *testing.T) {
		h := setup(t)
		cfg := h.demo.Host("discovery", "")
		host := must(h.app.SaveHost(cfg))(t)
		save := func(mode, pattern, url string) string {
			return must(h.app.SaveMountedService(model.MountedService{HostID: host.ID, Name: pattern, MatchMode: mode, MatchPattern: pattern, HealthURL: url}))(t).ID
		}
		base := fmt.Sprintf("http://127.0.0.1:%d", h.demo.HealthPort())
		ids := []string{save("listen_port", "10022", base+"/actuator/health"), save("exe_exact", "/usr/bin/java", base+"/missing"), save("listen_port", "9100", base+"/redirect"), save("listen_port", "18080", base+"/timeout")}
		if p := must(h.app.ProbeServicesOnce(ids[:1]))(t)[0]; p.ProcessStatus != "unreachable" || p.Error == "" {
			t.Fatal(p)
		}
		select {
		case <-h.keys:
			t.Fatal("background TOFU prompt")
		default:
		}
		result := make(chan error, 1)
		go func() { _, err := h.app.DiscoverHostServices(host.ID); result <- err }()
		check(t, h.app.RespondHostKey(receive(t, h.keys).ChallengeID, true))
		check(t, receive(t, result))
		scan := must(h.app.DiscoverHostServices(host.ID))(t)
		for _, kind := range []string{"java", "nacos", "redis", "dameng", "nginx", "node"} {
			if !slices.ContainsFunc(scan.Services, func(p model.DiscoveredService) bool { return p.AppType == kind }) {
				t.Fatal("missing", kind)
			}
		}
		for _, p := range scan.Services {
			if strings.Contains(p.Cmdline, "=secret") {
				t.Fatal("credential displayed")
			}
			if p.JavaAppName == "qiz-ai-gateway-2.0" && (p.CPUPercent == nil || p.JavaXmx != "2g") {
				t.Fatal(p)
			}
		}
		localOnly := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { t.Error("health escaped SSH"); w.WriteHeader(200) }))
		defer localOnly.Close()
		ids = append(ids, save("listen_port", "10022", localOnly.URL))
		before := h.demo.ServiceSamples()
		rows := must(h.app.ProbeServicesOnce(ids))(t)
		if h.demo.ServiceSamples() != before+1 || rows[4].HealthStatus != "unhealthy" {
			t.Fatal("expected one remote inspection and SSH-only health checks", rows[4])
		}
		if rows[0].ProcessStatus != "running" || rows[0].HealthStatus != "healthy" || rows[1].ProcessStatus != "ambiguous" || rows[1].HealthStatus != "unhealthy" || rows[2].ProcessStatus != "unknown" || rows[2].HealthStatus != "healthy" || rows[3].HealthStatus != "unhealthy" {
			t.Fatal(rows)
		}
		check(t, h.app.StartServiceProbing(ids[:1], 50))
		check(t, h.app.StopServiceProbing())
		if len(must(h.app.ListSessions())(t)) != 0 {
			t.Fatal("probe opened interactive terminal")
		}
	})
}

func TestRelaySamePathDifferentEndpoints(t *testing.T) {
	h := setup(t)
	other := must(demo.Start(t.TempDir()))(t)
	defer func() { check(t, other.Close()) }()
	cfg := other.Host("second endpoint", "")
	pending := must(h.app.TestConnection(cfg))(t).HostKeyPending
	check(t, h.app.RespondHostKey(pending.ChallengeID, true))
	dst := must(h.app.ConnectHost(must(h.app.SaveHost(cfg))(t).ID))(t)
	src := must(h.app.ConnectHost(trusted(t, h)))(t)
	name := demo.Home + "/unique"
	check(t, h.app.SftpWriteText(src.SessionID, name, "cross-host"))
	id := must(h.app.SftpRelayTransfer(src.SessionID, name, dst.SessionID, name))(t)
	for {
		p := receive(t, h.progress)
		if p.TransferID == id && p.Status != "running" {
			if p.Status != "done" {
				t.Fatal(p)
			}
			break
		}
	}
	if must(h.app.SftpReadText(dst.SessionID, name))(t) != "cross-host" {
		t.Fatal("content mismatch")
	}
}

func TestDesktopRelayLinksOverwriteAndGrowingFile(t *testing.T) {
	noLeaks(t, func(t *testing.T) {
		var h *harness
		var once sync.Once
		target := demo.Home + "/overwrite"
		h = setupWithProgress(t, func(p model.TransferProgress) {
			if p.Direction == "relay" && p.RemotePath == target && p.Status == "running" && p.BytesDone == 0 {
				once.Do(func() {
					if err := h.app.SftpWriteText(p.SrcSessionID, p.SrcPath, "content after planning"); err != nil {
						t.Error(err)
					}
				})
			}
		})
		id := trusted(t, h)
		s := must(h.app.ConnectHost(id))(t).SessionID
		d := must(h.app.ConnectHost(id))(t).SessionID
		wait := func(id string) model.TransferProgress {
			t.Helper()
			for {
				p := receive(t, h.progress)
				if p.TransferID == id && p.Status != "running" {
					if p.Status != "done" {
						t.Fatal(p)
					}
					return p
				}
			}
		}
		check(t, h.app.SftpWriteText(s, demo.Bin+"/asset", "original"))
		wait(must(h.app.SftpRelayTransfer(s, demo.Bin, d, demo.Home+"/linked-copy"))(t))
		if must(h.app.SftpReadText(d, demo.Home+"/linked-copy/asset"))(t) != "original" {
			t.Fatal("top-level link was not followed")
		}
		check(t, h.app.SftpWriteText(d, target, "previous target"))
		if _, err := h.app.SftpRelayTransfer(s, demo.Bin+"/asset", d, target); err == nil {
			t.Fatal("implicit overwrite succeeded")
		}
		p := wait(must(h.app.SftpRelayTransferOverwrite(s, demo.Bin+"/asset", d, target, true))(t))
		if got := must(h.app.SftpReadText(d, target))(t); got != "content after planning" || p.BytesDone != int64(len(got)) || p.BytesPerSec <= 0 {
			t.Fatal(p, got)
		}
		side := demo.Home + "-sibling"
		wait(must(h.app.SftpRelayTransfer(s, demo.Home, d, side))(t))
		rows := must(h.app.SftpList(d, side, true))(t)
		if slices.ContainsFunc(rows, func(v model.SftpEntry) bool { return v.Name == "bin" }) {
			t.Fatal("followed nested link")
		}
		if _, err := h.app.SftpRelayTransferOverwrite(s, demo.Bin, d, target, true); err == nil {
			t.Fatal("accepted directory over regular file")
		}
	})
}

func TestLiveSessionProbeReuseAndEditablePrefs(t *testing.T) {
	h := setup(t)
	host := trusted(t, h)
	config := must(h.app.GetHostForEdit(host))(t)
	config.Prefs.Compression = true
	must(h.app.SaveHost(config))(t)
	id := must(h.app.ConnectHost(host))(t).SessionID
	// A new authentication would fail. Dashboard and service probes must borrow the live channel.
	config.Auth.Password = "updated-test-credential"
	must(h.app.SaveHost(config))(t)
	probes := must(h.app.ProbeHostsOnce([]string{host}, true))(t)
	if len(probes) != 1 || probes[0].Metrics == nil || probes[0].Error != "" {
		t.Fatal(probes)
	}
	discovery := must(h.app.DiscoverHostServices(host))(t)
	if len(discovery.Services) == 0 {
		t.Fatal("service discovery returned no services")
	}
	name := demo.Home + "/edit.data"
	prefs := must(h.app.ListHosts())(t).Prefs
	prefs.MaxEditFileSizeMB = 1
	check(t, h.app.SaveAppPrefs(prefs))
	check(t, h.app.SftpWriteEditableFile(id, name, "数据库𠀀", "gbk"))
	view := must(h.app.SftpReadEditableFile(id, name, false))(t)
	if view.Content != "数据库𠀀" || view.Encoding != "gbk" || view.MaxSizeMB != 1 {
		t.Fatal(view)
	}
	if err := h.app.SftpWriteText(id, name, strings.Repeat("a", (1<<20)+1)); err == nil {
		t.Fatal("old text API ignored new limit")
	}
	check(t, h.app.CloseSession(id))
	probes = must(h.app.ProbeHostsOnce([]string{host}, true))(t)
	if probes[0].Error == "" || probes[0].Metrics != nil {
		t.Fatal("closed transport reused", probes)
	}
}
