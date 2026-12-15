package app_test

import (
	"arcssh/internal/app"
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestQuickConnectReconnectMonitorProcsAndBatchProbe(t *testing.T) {
	noLeaks(t, func(t *testing.T) {
		dir := t.TempDir()
		fixture := must(demo.Start(t.TempDir()))(t)
		defer func() { check(t, fixture.Close()) }()

		keys := make(chan model.HostKeyChallenge, 8)
		monitors := make(chan model.MonitorSnapshot, 32)
		probeBatches := make(chan []model.HostProbeResult, 16)
		cwdEvents := make(chan model.ShellCwdEvent, 16)

		a := must(app.New(dir, app.EmitterFunc(func(name string, value any) {
			switch name {
			case "hostkey:challenge":
				keys <- value.(model.HostKeyChallenge)
			case "monitor:update":
				select {
				case monitors <- value.(model.MonitorSnapshot):
				default:
				}
			case "host:probe:batch":
				select {
				case probeBatches <- value.([]model.HostProbeResult):
				default:
				}
			case "shell:cwd":
				select {
				case cwdEvents <- value.(model.ShellCwdEvent):
				default:
				}
			}
		}), app.Dialogs{}))(t)
		defer func() {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			check(t, app.Shutdown(ctx, a))
		}()

		// Trust host key once.
		pending := must(a.TestConnection(fixture.Host("seed", "")))(t).HostKeyPending
		check(t, a.RespondHostKey(pending.ChallengeID, true))

		// QuickConnect without saving host, then ReconnectSession in-place preserving sessionId.
		quick := must(a.QuickConnect(model.QuickConnectRequest{
			Host:       "127.0.0.1",
			Port:       fixture.Port,
			Username:   demo.User,
			AuthMethod: "password",
			Password:   demo.Password,
			SaveHost:   false,
			Cols:       132,
			Rows:       40,
		}))(t)
		if quick.Status != "connected" || len(quick.Shells) != 1 {
			t.Fatalf("unexpected quick connect info: %+v", quick)
		}
		if len(must(a.ListHosts())(t).Hosts) != 0 {
			t.Fatal("unsaved QuickConnect persisted a host")
		}

		// Open extra shell with explicit size.
		extra := must(a.OpenShellWithSize(quick.SessionID, 120, 32))(t)
		if extra.SessionID != quick.SessionID || extra.WSUrl == "" {
			t.Fatalf("unexpected OpenShellWithSize: %+v", extra)
		}

		// Enable monitor with TopProcs and verify Load + TopProcs.
		check(t, a.SetMonitorMode(quick.SessionID, 40, true))
		var snap model.MonitorSnapshot
		deadline := time.After(5 * time.Second)
		for {
			select {
			case snap = <-monitors:
				if snap.SessionID == quick.SessionID && len(snap.TopProcs) > 0 && snap.Load1 > 0 {
					goto gotMonitor
				}
			case <-deadline:
				t.Fatalf("timed out waiting for monitor snapshot with topProcs and loadavg; last=%+v", snap)
			}
		}
	gotMonitor:
		if snap.SwapTotalBytes == 0 || len(snap.TopProcs) != 10 {
			t.Fatalf("expected swap and 10 topProcs, got swap=%d procs=%d", snap.SwapTotalBytes, len(snap.TopProcs))
		}
		check(t, a.StopMonitor(quick.SessionID))

		// ReconnectSession preserves sessionId for ephemeral quick connect.
		reconnected := must(a.ReconnectSession(quick.SessionID, 140, 42))(t)
		if reconnected.SessionID != quick.SessionID || reconnected.Status != "connected" || len(reconnected.Shells) != 1 {
			t.Fatalf("unexpected reconnected session: %+v", reconnected)
		}
		check(t, a.CloseSession(quick.SessionID))

		// QuickConnect with SaveHost=true persists host and emits host:probe:batch.
		savedSess := must(a.QuickConnect(model.QuickConnectRequest{
			Host:       "127.0.0.1",
			Port:       fixture.Port,
			Username:   demo.User,
			AuthMethod: "password",
			Password:   demo.Password,
			SaveHost:   true,
			Name:       "ops-web-01",
			Color:      "red",
		}))(t)
		check(t, a.CloseSession(savedSess.SessionID))

		list := must(a.ListHosts())(t)
		if len(list.Hosts) != 1 || list.Hosts[0].Color != "red" || !list.Hosts[0].FollowCwd || list.Hosts[0].OpenMonitorByDefault {
			t.Fatalf("unexpected saved quick host summary: %+v", list.Hosts)
		}
		hostID := list.Hosts[0].ID

		// Verify host:probe:batch event and single-script metric probe.
		results := must(a.ProbeHostsOnce([]string{hostID}, true))(t)
		if len(results) != 1 || !results[0].Reachable || results[0].Metrics == nil || results[0].Metrics.CPUPercent <= 0 {
			t.Fatalf("unexpected probe result: %+v", results)
		}
		select {
		case batch := <-probeBatches:
			if len(batch) != 1 || batch[0].HostID != hostID {
				t.Fatalf("unexpected probe batch: %+v", batch)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("host:probe:batch event not received")
		}

		// StopHostProbing must return immediately (non-blocking).
		check(t, a.StartHostProbing([]string{hostID}, true))
		stopStart := time.Now()
		check(t, a.StopHostProbing())
		if time.Since(stopStart) > 200*time.Millisecond {
			t.Fatalf("StopHostProbing blocked for %v", time.Since(stopStart))
		}
	})
}

func TestDemoStressCommandsSftpBatchAndConfigImportExport(t *testing.T) {
	noLeaks(t, func(t *testing.T) {
		h := setup(t)
		hostID := trusted(t, h)

		// Bookmarks + Export/Import JSON roundtrip.
		bm := must(h.app.UpdateHostBookmarks(hostID, []string{"/etc/nginx", "/var/log", "/etc/nginx"}))(t)
		if len(bm.Bookmarks) != 2 {
			t.Fatalf("unexpected bookmarks: %+v", bm.Bookmarks)
		}
		redactedJSON := must(h.app.ExportHostsJSON(false))(t)
		if strings.Contains(redactedJSON, demo.Password) {
			t.Fatal("redacted export leaked password")
		}
		secretJSON := must(h.app.ExportHostsJSON(true))(t)
		if !strings.Contains(secretJSON, demo.Password) {
			t.Fatal("secret export missing password")
		}
		// Importing existing endpoint should deduplicate (0 new).
		if n := must(h.app.ImportHostsJSON(secretJSON))(t); n != 0 {
			t.Fatalf("expected 0 duplicate imports, got %d", n)
		}
		// Importing a distinct host JSON should succeed.
		importedCount := must(h.app.ImportHostsJSON(`[{"name":"imported-db","host":"10.10.0.5","port":2222,"auth":{"method":"password","username":"dba","password":"pw"}}]`))(t)
		if importedCount != 1 {
			t.Fatalf("expected 1 imported host, got %d", importedCount)
		}
		// ImportOpenSSHConfigs batch import.
		importedSSH := must(h.app.ImportOpenSSHConfigs([]model.SshConfigCandidate{
			{Alias: "edge-01", Host: "10.20.0.1", Port: 22, Username: "ops", IdentityFile: "C:/keys/id_ed25519"},
		}, ""))(t)
		if len(importedSSH) != 1 || importedSSH[0].AuthMethod != "key" || !importedSSH[0].HasPrivateKey {
			t.Fatalf("unexpected OpenSSH import: %+v", importedSSH)
		}

		// Connect and exercise demo flood (Ctrl+C abort), sleep (Ctrl+C abort), mkbigdir, drop.
		sess := must(h.app.ConnectHostWithSize(hostID, 120, 36))(t)
		ws := terminal(t, sess.Shells[0].WSUrl)
		readPTY(t, ws, "Welcome to Rocky Linux")

		// 1) flood + Ctrl+C immediate abort
		check(t, ws.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("flood 200000\r")...)))
		readPTY(t, ws, "arcssh-stream-benchmark")
		check(t, ws.WriteMessage(websocket.BinaryMessage, []byte{0, 3})) // Ctrl+C
		readPTY(t, ws, "^C\r\n")

		// 2) sleep + Ctrl+C immediate abort
		sleepStart := time.Now()
		check(t, ws.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("sleep 5000\r")...)))
		time.Sleep(40 * time.Millisecond)
		check(t, ws.WriteMessage(websocket.BinaryMessage, []byte{0, 3}))
		readPTY(t, ws, "^C\r\n")
		if time.Since(sleepStart) > 2*time.Second {
			t.Fatalf("sleep was not aborted quickly by Ctrl+C: %v", time.Since(sleepStart))
		}

		// 3) mkbigdir 2000 -> SftpList (fast, skips eager >64 symlinks) + SftpStat on demand
		check(t, ws.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("mkbigdir 2000 bigtest\r")...)))
		readPTY(t, ws, "2000 entries")

		listStart := time.Now()
		entries := must(h.app.SftpList(sess.SessionID, demo.Home+"/bigtest", true))(t)
		listElapsed := time.Since(listStart)
		if len(entries) != 2000 {
			t.Fatalf("expected 2000 entries from mkbigdir, got %d", len(entries))
		}
		t.Logf("SftpList(2000 entries w/ 300 symlinks) elapsed: %v", listElapsed)
		statEntry := must(h.app.SftpStat(sess.SessionID, demo.Home+"/bigtest/link-00000"))(t)
		if !statEntry.IsSymlink || statEntry.LinkTarget != "item-00000.log" {
			t.Fatalf("SftpStat failed to resolve demo symlink: %+v", statEntry)
		}

		// 4) SftpChmodRecursive + SftpCompress/SftpExtract + SftpDownloadPaths + SftpDeletePaths
		check(t, h.app.SftpChmodRecursive(sess.SessionID, demo.Home+"/apps", "0640", true))
		archivePath := must(h.app.SftpCompress(sess.SessionID, []string{demo.Home + "/apps"}, "apps-backup"))(t)
		if archivePath != demo.Home+"/apps-backup.tar.gz" {
			t.Fatalf("unexpected archivePath: %q", archivePath)
		}
		check(t, h.app.SftpDelete(sess.SessionID, demo.Home+"/apps"))
		check(t, h.app.SftpExtract(sess.SessionID, archivePath))
		if restoredYml := must(h.app.SftpReadText(sess.SessionID, demo.Home+"/apps/app.yml"))(t); !strings.Contains(restoredYml, "api-gateway") {
			t.Fatalf("extracted apps/app.yml mismatch: %q", restoredYml)
		}
		check(t, h.app.SftpDelete(sess.SessionID, archivePath))

		// Verify GetHostForEdit never returns nil AuthOrder.
		edited := must(h.app.GetHostForEdit(hostID))(t)
		if len(edited.Auth.AuthOrder) == 0 {
			t.Fatalf("AuthOrder must never be empty/nil: %+v", edited.Auth)
		}

		dlDir := t.TempDir()
		check(t, h.app.SftpDownloadPaths(sess.SessionID, []string{demo.Home + "/apps", demo.Home + "/README.md"}, dlDir))
		if data := must(os.ReadFile(filepath.Join(dlDir, "apps", "app.yml")))(t); !bytes.Contains(data, []byte("api-gateway")) {
			t.Fatalf("downloaded directory file mismatch: %q", string(data))
		}
		if data := must(os.ReadFile(filepath.Join(dlDir, "README.md")))(t); !bytes.Contains(data, []byte("ArcSSH")) {
			t.Fatalf("downloaded file mismatch: %q", string(data))
		}
		check(t, h.app.SftpDeletePaths(sess.SessionID, []string{demo.Home + "/bigtest"}))

		// 5) drop closes underlying TCP connection cleanly, then ReconnectSession restores the same sessionId in place.
		check(t, ws.SetReadDeadline(time.Now().Add(15*time.Second)))
		check(t, ws.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("drop\r")...)))
		readPTY(t, ws, "Simulating network drop")
		ws.Close()
		// Wait briefly for transport watch to observe the dropped TCP connection.
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if len(must(h.app.ListSessions())(t)) == 0 {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		restored := must(h.app.ReconnectSession(sess.SessionID, 120, 36))(t)
		if restored.SessionID != sess.SessionID || restored.Status != "connected" || len(restored.Shells) != 1 {
			t.Fatalf("failed to reconnect dropped session in place: %+v", restored)
		}
		ws2 := terminal(t, restored.Shells[0].WSUrl)
		readPTY(t, ws2, "Welcome to Rocky Linux")
		ws2.Close()
		check(t, h.app.CloseSession(sess.SessionID))
	})
}
