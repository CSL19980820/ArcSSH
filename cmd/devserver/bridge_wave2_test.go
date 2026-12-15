package main

import (
	"arcssh/internal/app"
	"arcssh/internal/model"
	"context"
	"net/http/httptest"
	"testing"
	"testing/fstest"
)

func TestDevServerBridgeWave2MethodsAndMultiReturn(t *testing.T) {
	dir := t.TempDir()
	events := newEventStream()
	defer events.close()
	a, err := app.New(dir, events, app.Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = app.Shutdown(context.Background(), a) }()

	server := httptest.NewServer(newBridge(a, events, fstest.MapFS{
		"index.html": {Data: []byte("<h1>ArcSSH</h1>")},
	}, "0"))
	defer server.Close()

	ctx := t.Context()

	// 1. Zero-arg methods
	known := bridgeCall[[]model.KnownHostEntry](t, server, ctx, "ListKnownHosts")
	if len(known) != 0 {
		t.Fatalf("expected empty known hosts, got %+v", known)
	}
	diagMeta := bridgeCall[model.DiagReportResult](t, server, ctx, "ExportDiagnosticReport")
	if !diagMeta.Redacted || diagMeta.FilePath == "" {
		t.Fatalf("unexpected diagnostic report meta via bridge: %+v", diagMeta)
	}
	capInfo := bridgeCall[model.UpdateInstallCapability](t, server, ctx, "GetUpdateCapability")
	if capInfo.Method == "" {
		t.Fatalf("unexpected GetUpdateCapability via bridge: %+v", capInfo)
	}
	devStatus := bridgeCall[app.DevReleaseImportStatus](t, server, ctx, "CheckDevReleaseImport")
	if !devStatus.CurrentEmpty {
		t.Fatalf("expected empty vault status via bridge: %+v", devStatus)
	}

	// 2. 3-value return method: GenerateTOTPCode(hostID) (string, int64, error) -> JSON [code, remaining]
	saved := bridgeCall[model.HostSummary](t, server, ctx, "SaveHost", model.HostConfig{
		Name:       "bridge-totp",
		Host:       "10.0.0.5",
		Port:       22,
		TOTPSecret: "JBSWY3DPEHPK3PXP",
		Auth:       model.AuthConfig{Method: "password", Username: "ops", Password: "pw"},
	})
	totpPair := bridgeCall[[]any](t, server, ctx, "GenerateTOTPCode", saved.ID)
	if len(totpPair) != 2 {
		t.Fatalf("expected 2 non-error return values for GenerateTOTPCode, got %+v", totpPair)
	}
	code, okCode := totpPair[0].(string)
	rem, okRem := totpPair[1].(float64)
	if !okCode || len(code) != 6 || !okRem || rem < 0 || rem > 30 {
		t.Fatalf("unexpected GenerateTOTPCode payload: %+v", totpPair)
	}

	// 3. WSL drop path conversion + command history + completion
	linuxPath := bridgeCall[string](t, server, ctx, "ConvertWslDropPath", `D:\work\repo`, "Ubuntu")
	if linuxPath != "/mnt/d/work/repo" {
		t.Fatalf("unexpected ConvertWslDropPath: %q", linuxPath)
	}
	bridgeCall[any](t, server, ctx, "RecordCommandHistory", saved.ID, "git status -s", "host")
	items := bridgeCall[[]model.CommandCompletionItem](t, server, ctx, "SuggestCompletions", "", saved.ID, "git ", "")
	if len(items) == 0 {
		t.Fatal("expected CLI completion candidates via bridge")
	}

	// 4. Zero-return method (StopStreamMonitor) should succeed cleanly instead of returning error/panic.
	bridgeCall[any](t, server, ctx, "StopStreamMonitor", "missing-session")
}
