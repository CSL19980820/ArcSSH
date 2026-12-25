package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"arcssh/internal/app"
	"arcssh/internal/buildinfo"
	"arcssh/internal/fidoaskpass"
	"arcssh/internal/model"
	"arcssh/internal/selfupdate"
	"arcssh/internal/store"
)

func TestResolveAppearanceWithSystem(t *testing.T) {
	t.Run("explicit dark mode uses darkTheme then fallback", func(t *testing.T) {
		ap := resolveAppearanceWithSystem(model.AppPrefs{
			ThemeMode: "dark",
			DarkTheme: "tokyo-night",
			Theme:     "paper-light",
		}, true, true)
		if ap.id != "tokyo-night" || ap.isLight || ap.eyeCare {
			t.Fatalf("unexpected dark resolution: %+v", ap)
		}
	})

	t.Run("explicit light mode ignores eye-care theme in prefs.Theme", func(t *testing.T) {
		ap := resolveAppearanceWithSystem(model.AppPrefs{
			ThemeMode: "light",
			Theme:     "eye-care-green",
		}, false, true)
		if ap.id != "paper-light" || !ap.isLight || ap.eyeCare {
			t.Fatalf("expected non-eyecare paper-light, got %+v", ap)
		}
	})

	t.Run("eye-care mode resolves eyeCareTheme and defaults to eye-care-green", func(t *testing.T) {
		warm := resolveAppearanceWithSystem(model.AppPrefs{
			ThemeMode:    "eye-care",
			EyeCareTheme: "eye-care-warm",
			Theme:        "paper-light",
		}, false, true)
		if warm.id != "eye-care-warm" || !warm.eyeCare || !warm.isLight {
			t.Fatalf("expected eye-care-warm, got %+v", warm)
		}

		fallback := resolveAppearanceWithSystem(model.AppPrefs{
			ThemeMode: "eye-care",
			Theme:     "obsidian",
		}, false, true)
		if fallback.id != "eye-care-green" || !fallback.eyeCare {
			t.Fatalf("expected eye-care-green fallback, got %+v", fallback)
		}
	})

	t.Run("system mode follows OS light/dark preference", func(t *testing.T) {
		lightPrefs := model.AppPrefs{
			ThemeMode:  "system",
			LightTheme: "github-light",
			DarkTheme:  "nord",
			Theme:      "obsidian",
		}
		apLight := resolveAppearanceWithSystem(lightPrefs, true, true)
		if apLight.id != "github-light" || !apLight.isLight {
			t.Fatalf("expected github-light on light OS, got %+v", apLight)
		}

		apDark := resolveAppearanceWithSystem(lightPrefs, false, true)
		if apDark.id != "nord" || apDark.isLight {
			t.Fatalf("expected nord on dark OS, got %+v", apDark)
		}
	})

	t.Run("unknown mode and theme falls back cleanly to obsidian", func(t *testing.T) {
		ap := resolveAppearanceWithSystem(model.AppPrefs{
			ThemeMode: "invalid-mode",
			Theme:     "missing-theme",
		}, false, false)
		if ap.id != "obsidian" || ap.isLight || ap.eyeCare {
			t.Fatalf("expected obsidian fallback, got %+v", ap)
		}
	})
}

func TestInjectBootHTMLWithSystem(t *testing.T) {
	rawHTML := []byte(`<!doctype html>
<html lang="zh-CN" class="dark">
  <head>
    <meta charset="UTF-8" />
    <title>ArcSSH</title>
  </head>
  <body><div id="root"></div></body>
</html>`)

	prefs := model.AppPrefs{
		ThemeMode:    "eye-care",
		EyeCareTheme: "eye-care-warm",
		Theme:        "eye-care-warm",
		UIDensity:    "comfortable",
		FontFamily:   `</script><script>alert(1)`,
		AccentColor:  "#2f745c",
	}
	out := string(injectBootHTMLWithSystem(rawHTML, prefs, true, true))

	if strings.Contains(out, `class="dark"`) {
		t.Fatalf("expected hardcoded dark class removed, got:\n%s", out)
	}
	for _, want := range []string{
		`class="light"`,
		`data-theme="eye-care-warm"`,
		`data-density="comfortable"`,
		`data-eye-care="true"`,
		`background-color:#efe8d5`,
		`--surface-1:#efe8d5`,
		`window.__ARCSSH_BOOT__=`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in injected HTML:\n%s", want, out)
		}
	}
	if !strings.Contains(out, `<\/script>`) && !strings.Contains(out, `\u003c/script\u003e`) {
		t.Fatalf("expected escaped script closing sequence in injected HTML:\n%s", out)
	}
	if strings.Contains(out, `</script><script>alert(1)`) {
		t.Fatalf("unescaped script close sequence leaked into boot payload:\n%s", out)
	}

	const prefix = `<script>window.__ARCSSH_BOOT__=`
	start := strings.Index(out, prefix)
	if start < 0 {
		t.Fatalf("missing boot script tag")
	}
	rest := out[start+len(prefix):]
	end := strings.Index(rest, `;</script>`)
	if end < 0 {
		t.Fatalf("unterminated boot script tag")
	}
	rawPayload := strings.ReplaceAll(rest[:end], `<\/`, `</`)
	var payload bootClientPayload
	if err := json.Unmarshal([]byte(rawPayload), &payload); err != nil {
		t.Fatalf("invalid boot JSON payload: %v\nraw=%s", err, rawPayload)
	}
	if payload.ThemeId != "eye-care-warm" || payload.Mode != "light" || !payload.EyeCare {
		t.Fatalf("unexpected boot payload metadata: %+v", payload)
	}
	if payload.CssVars["--surface-1"] != "#efe8d5" || payload.Prefs.EyeCareTheme != "eye-care-warm" {
		t.Fatalf("unexpected boot payload vars/prefs: %+v", payload)
	}
}

func TestBootHTMLMiddleware(t *testing.T) {
	baseHTML := `<!doctype html><html lang="zh-CN"><head><title>ArcSSH</title></head><body>ok</body></html>`
	assetJS := `console.log("unchanged");`

	mw := bootHTMLMiddleware(func() model.AppPrefs {
		return model.AppPrefs{
			ThemeMode:  "light",
			LightTheme: "paper-light",
		}
	})

	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/", "/index.html":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Content-Length", strconv.Itoa(len(baseHTML)))
			_, _ = w.Write([]byte(baseHTML))
		case "/assets/app.js":
			w.Header().Set("Content-Type", "application/javascript")
			w.Header().Set("Content-Length", strconv.Itoa(len(assetJS)))
			_, _ = w.Write([]byte(assetJS))
		default:
			http.NotFound(w, r)
		}
	}))

	t.Run("rewrites index HTML and updates Content-Length", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("unexpected status: %d", rec.Code)
		}
		body := rec.Body.String()
		if !strings.Contains(body, `data-theme="paper-light"`) {
			t.Fatalf("expected rewritten paper-light html, got %s", body)
		}
		if gotLen := rec.Header().Get("Content-Length"); gotLen != strconv.Itoa(len(body)) {
			t.Fatalf("Content-Length mismatch: header=%s actual=%d", gotLen, len(body))
		}
	})

	t.Run("passes non-HTML asset paths untouched", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("unexpected status: %d", rec.Code)
		}
		if rec.Body.String() != assetJS {
			t.Fatalf("expected unmodified asset body, got %q", rec.Body.String())
		}
		if gotLen := rec.Header().Get("Content-Length"); gotLen != strconv.Itoa(len(assetJS)) {
			t.Fatalf("unexpected asset Content-Length: %s", gotLen)
		}
	})
}

func TestSubcommandFidoAskpassAndApplyUpdate(t *testing.T) {
	t.Run("fido-askpass flag handles IPC roundtrip without GUI", func(t *testing.T) {
		ln, addr, err := fidoaskpass.Listen(t.TempDir())
		if err != nil {
			t.Fatalf("fidoaskpass.Listen failed: %v", err)
		}
		defer ln.Close()

		const tok = "subcmd-fido-tok"
		done := make(chan struct{})
		go func() {
			defer close(done)
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
			var req fidoaskpass.Request
			_ = json.NewDecoder(c).Decode(&req)
			if req.Token == tok && req.Prompt == "Enter PIN for key" {
				_ = json.NewEncoder(c).Encode(fidoaskpass.Response{OK: true, Response: "pin-4321"})
			} else {
				_ = json.NewEncoder(c).Encode(fidoaskpass.Response{OK: false})
			}
		}()

		t.Setenv("SSH_ASKPASS_PROMPT", "")
		t.Setenv(fidoaskpass.EnvSocket, addr)
		t.Setenv(fidoaskpass.EnvToken, tok)

		var out, errOut bytes.Buffer
		handled, code := runSubcommandWithIO(
			[]string{"--fido-askpass", "Enter", "PIN", "for", "key"},
			false,
			&out,
			&errOut,
			func(context.Context, selfupdate.HelperJob) error { return nil },
		)
		<-done
		if !handled || code != 0 || out.String() != "pin-4321\n" {
			t.Fatalf("unexpected fido-askpass subcommand result: handled=%v code=%d out=%q", handled, code, out.String())
		}
	})

	t.Run("ARCSSH_FIDO_ASKPASS=1 env flag intercepts early", func(t *testing.T) {
		t.Setenv("SSH_ASKPASS_PROMPT", "none")
		var out, errOut bytes.Buffer
		handled, code := runSubcommandWithIO(
			[]string{"Confirm user presence"},
			true,
			&out,
			&errOut,
			func(context.Context, selfupdate.HelperJob) error { return nil },
		)
		if !handled || code != 0 {
			t.Fatalf("expected handled=true code=0 for env askpass, got handled=%v code=%d", handled, code)
		}
	})

	t.Run("apply-update parses HelperJob flags and dispatches", func(t *testing.T) {
		var captured selfupdate.HelperJob
		var out, errOut bytes.Buffer
		handled, code := runSubcommandWithIO(
			[]string{
				"--apply-update",
				"--parent-pid=1234",
				"--exe", `C:\Apps\ArcSSH\ArcSSH.exe`,
				"--staged", `C:\Temp\ArcSSH-new.exe`,
				"--relaunch",
				"--",
				"--background",
			},
			false,
			&out,
			&errOut,
			func(_ context.Context, job selfupdate.HelperJob) error {
				captured = job
				return nil
			},
		)
		if !handled || code != 0 {
			t.Fatalf("apply-update failed: handled=%v code=%d stderr=%q", handled, code, errOut.String())
		}
		if captured.ParentPID != 1234 ||
			captured.Install.Exe != `C:\Apps\ArcSSH\ArcSSH.exe` ||
			captured.Install.Root != `C:\Apps\ArcSSH` ||
			captured.StagedExe != `C:\Temp\ArcSSH-new.exe` ||
			!captured.Relaunch ||
			!slices.Equal(captured.Args, []string{"--background"}) {
			t.Fatalf("unexpected HelperJob: %+v", captured)
		}
	})

	t.Run("apply-update parses pending_job.json file path", func(t *testing.T) {
		jobFile := filepath.Join(t.TempDir(), "pending_job.json")
		payload := map[string]any{
			"version": "0.14.1",
			"job": map[string]any{
				"ParentPID": 5678,
				"Install": map[string]any{
					"Exe": `C:\Apps\ArcSSH\ArcSSH.exe`,
				},
				"StagedExe": `C:\Temp\ArcSSH-new.exe`,
				"Relaunch":  true,
				"Args":      []string{"--background"},
			},
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(jobFile, raw, 0o600); err != nil {
			t.Fatal(err)
		}

		var captured selfupdate.HelperJob
		var out, errOut bytes.Buffer
		handled, code := runSubcommandWithIO(
			[]string{"--apply-update", jobFile},
			false,
			&out,
			&errOut,
			func(_ context.Context, job selfupdate.HelperJob) error {
				captured = job
				return nil
			},
		)
		if !handled || code != 0 {
			t.Fatalf("apply-update job file failed: handled=%v code=%d stderr=%q", handled, code, errOut.String())
		}
		if captured.ParentPID != 5678 ||
			captured.Install.Exe != `C:\Apps\ArcSSH\ArcSSH.exe` ||
			captured.Install.Root != `C:\Apps\ArcSSH` ||
			captured.StagedExe != `C:\Temp\ArcSSH-new.exe` ||
			!captured.Relaunch ||
			!slices.Equal(captured.Args, []string{"--background"}) {
			t.Fatalf("unexpected HelperJob from JSON file: %+v", captured)
		}
	})

	t.Run("apply-update rejects incomplete arguments", func(t *testing.T) {
		var out, errOut bytes.Buffer
		handled, code := runSubcommandWithIO(
			[]string{"--apply-update", "--pid=9"},
			false,
			&out,
			&errOut,
			func(context.Context, selfupdate.HelperJob) error { return nil },
		)
		if !handled || code != 2 {
			t.Fatalf("expected handled=true code=2 for invalid apply-update, got handled=%v code=%d", handled, code)
		}
	})

	t.Run("normal GUI args are not intercepted", func(t *testing.T) {
		var out, errOut bytes.Buffer
		handled, code := runSubcommandWithIO(
			[]string{"--local-shell=pwsh"},
			false,
			&out,
			&errOut,
			func(context.Context, selfupdate.HelperJob) error { return nil },
		)
		if handled || code != 0 {
			t.Fatalf("expected normal args to pass through, got handled=%v code=%d", handled, code)
		}
	})
}

func TestResolveSingleInstanceIDIsolation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	std := resolveSingleInstanceID(dir, false)
	elevated := resolveSingleInstanceID(dir, true)

	if buildinfo.Development {
		if buildinfo.ProductName != "ArcSSH Dev" {
			t.Fatalf("dev build expected ProductName=ArcSSH Dev, got %q", buildinfo.ProductName)
		}
		if !strings.HasPrefix(std, buildinfo.Namespace+".") {
			t.Fatalf("dev single instance ID should use %q prefix, got %q", buildinfo.Namespace, std)
		}
	} else {
		if buildinfo.ProductName != "ArcSSH" {
			t.Fatalf("release build expected ProductName=ArcSSH, got %q", buildinfo.ProductName)
		}
		if !strings.HasPrefix(std, "com.arcssh.desktop.") || strings.HasPrefix(std, "com.arcssh.desktop.dev.") {
			t.Fatalf("release single instance ID mismatch: %q", std)
		}
	}
	if elevated == std || !strings.HasSuffix(elevated, ".elevated") {
		t.Fatalf("expected elevated ID isolation suffix, std=%q elevated=%q", std, elevated)
	}
}

func TestParseDesktopLaunchArgsCompatibility(t *testing.T) {
	t.Run("preserves existing app.ParseLaunchArgs compatibility", func(t *testing.T) {
		args := []string{`--open-dir=C:\.`, "ssh://admin@prod.internal:2222"}
		legacyDir, legacyReq := app.ParseLaunchArgs(args)
		got := parseDesktopLaunchArgs(args)
		if got.OpenDir != legacyDir || got.SSHReq == nil || legacyReq == nil ||
			got.SSHReq.Host != legacyReq.Host || got.SSHReq.Username != legacyReq.Username || got.SSHReq.Port != legacyReq.Port {
			t.Fatalf("compatibility drift: legacy=(%q,%+v) got=%+v", legacyDir, legacyReq, got)
		}
	})

	t.Run("local-shell profile and reuse-window", func(t *testing.T) {
		got := parseDesktopLaunchArgs([]string{"--reuse-window", "--local-shell=pwsh", "--open-dir", `D:\Workspace\.`})
		if !got.ReuseWindow || got.LocalShell == nil {
			t.Fatalf("expected ReuseWindow and LocalShell, got %+v", got)
		}
		if got.LocalShell.Profile != "pwsh" || got.LocalShell.Directory != filepath.Clean(`D:\Workspace`) || !got.LocalShell.ReuseWindow {
			t.Fatalf("unexpected LocalShell intent: %+v", got.LocalShell)
		}
	})

	t.Run("background suppresses implicit local-shell and dir launch", func(t *testing.T) {
		got := parseDesktopLaunchArgs([]string{"--background", "--local-shell=bash", "--dir", "/tmp"})
		if !got.Background || got.LocalShell != nil || got.OpenDir != "" || got.SSHReq != nil {
			t.Fatalf("background launch should suppress implicit opens, got %+v", got)
		}
	})

	t.Run("resolves relative directory against caller workDir", func(t *testing.T) {
		callerDir := t.TempDir()
		subDir := filepath.Join(callerDir, "project-a")
		if err := os.MkdirAll(subDir, 0o755); err != nil {
			t.Fatal(err)
		}
		got := parseDesktopLaunchArgsWithWorkDir([]string{"project-a"}, callerDir)
		if got.OpenDir != subDir {
			t.Fatalf("expected workDir-resolved OpenDir=%q, got %q", subDir, got.OpenDir)
		}
	})

	t.Run("PuTTY CLI arguments", func(t *testing.T) {
		got := parseDesktopLaunchArgs([]string{"-ssh", "-l", "ops", "-P", "2222", "-pw", "secret123", "10.10.2.8"})
		if got.SSHReq == nil || got.SSHReq.Host != "10.10.2.8" || got.SSHReq.Port != 2222 || got.SSHReq.Username != "ops" || got.SSHReq.Password != "secret123" {
			t.Fatalf("unexpected PuTTY parse result: %+v", got.SSHReq)
		}
	})

	t.Run("Xshell -url and -newtab and custom schemes", func(t *testing.T) {
		got := parseDesktopLaunchArgs([]string{"-url", "xshell://ssh://deploy:p%40ss@db.internal:2202", "-newtab", "主库"})
		if got.SSHReq == nil || got.SSHReq.Host != "db.internal" || got.SSHReq.Port != 2202 ||
			got.SSHReq.Username != "deploy" || got.SSHReq.Password != "p@ss" || got.SSHReq.Name != "主库" {
			t.Fatalf("unexpected Xshell parse result: %+v", got.SSHReq)
		}
	})

	t.Run("SecureCRT /SSH2 /N /TITLEBAR /P /L /PASSWORD and 4A bastion", func(t *testing.T) {
		got := parseDesktopLaunchArgs([]string{"/TITLEBAR", "网关标题", "/N", "生产节点1", "/T", "/SSH2", "203.0.113.9", "/P", "2200", "/L", "bastion_user", "/PASSWORD", "oneTimePwd"})
		if got.SSHReq == nil || got.SSHReq.Host != "203.0.113.9" || got.SSHReq.Port != 2200 ||
			got.SSHReq.Username != "bastion_user" || got.SSHReq.Password != "oneTimePwd" || got.SSHReq.Name != "生产节点1" {
			t.Fatalf("unexpected SecureCRT parse result: %+v", got.SSHReq)
		}

		rejected := parseDesktopLaunchArgs([]string{"/SERIAL", "COM1"})
		if rejected.SSHReq != nil {
			t.Fatalf("unsupported SecureCRT /SERIAL should not parse as SSH: %+v", rejected.SSHReq)
		}
	})

	t.Run("JumpServer jms:// deep link", func(t *testing.T) {
		rawJSON := `{"protocol":"ssh","host":"172.16.8.12","port":2222,"username":"jms-tok","password":"otp","asset":"核心交换机"}`
		link := "jms://" + base64.StdEncoding.EncodeToString([]byte(rawJSON))
		got := parseDesktopLaunchArgs([]string{link})
		if got.SSHReq == nil || got.SSHReq.Host != "172.16.8.12" || got.SSHReq.Port != 2222 ||
			got.SSHReq.Username != "jms-tok" || got.SSHReq.Password != "otp" || got.SSHReq.Name != "核心交换机" {
			t.Fatalf("unexpected jms:// parse result: %+v", got.SSHReq)
		}
	})

	t.Run("redacts passwords in logs", func(t *testing.T) {
		redacted := redactLaunchArgsForLog([]string{
			"-ssh", "-pw", "mySecret", "ssh://ops:tokPass@10.0.0.1:22", "/PASSWORD", "crtPass", "jms://eyJhIjoxfQ==",
		})
		for _, leaked := range []string{"mySecret", "tokPass", "crtPass", "eyJhIjoxfQ"} {
			if strings.Contains(redacted, leaked) {
				t.Fatalf("credential %q leaked in redacted args: %s", leaked, redacted)
			}
		}
	})
}

func TestApplyWinHotkeyStatePreservesExistingOnFailure(t *testing.T) {
	active := make(map[int]string)
	var unregCalls []int

	ops := winHotkeyOps{
		register: func(id int, mods, vk uint32) error {
			if mods == (modControl|modAlt) && vk == 'X' {
				return errors.New("hotkey occupied by another app")
			}
			active[id] = strconv.Itoa(int(mods)) + ":" + strconv.Itoa(int(vk))
			return nil
		},
		unregister: func(id int) {
			unregCalls = append(unregCalls, id)
			delete(active, id)
		},
	}

	var st winHotkeyState
	if err := applyWinHotkeyState(&st, "Ctrl+Alt+T", ops); err != nil {
		t.Fatalf("initial hotkey registration failed: %v", err)
	}
	origID := st.id
	if !st.active || origID == 0 || len(active) != 1 {
		t.Fatalf("unexpected initial hotkey state: %+v active=%v", st, active)
	}

	// 1. Malformed hotkey spec must fail without unregistering the existing hotkey.
	if err := applyWinHotkeyState(&st, "InvalidKeyOnly", ops); err == nil {
		t.Fatal("expected error for hotkey without modifier")
	}
	if !st.active || st.spec != "Ctrl+Alt+T" || st.id != origID || len(unregCalls) != 0 || len(active) != 1 {
		t.Fatalf("malformed hotkey dropped existing registration: %+v unreg=%v active=%v", st, unregCalls, active)
	}

	// 2. Conflicting hotkey must fail and preserve the existing working hotkey intact.
	if err := applyWinHotkeyState(&st, "Ctrl+Alt+X", ops); err == nil {
		t.Fatal("expected occupied hotkey to fail")
	}
	if !st.active || st.spec != "Ctrl+Alt+T" || st.id != origID || len(unregCalls) != 0 || active[origID] == "" {
		t.Fatalf("conflicting hotkey lost old registration: %+v unreg=%v active=%v", st, unregCalls, active)
	}

	// 3. Equivalent key combo updates formatting without re-registering or dropping.
	if err := applyWinHotkeyState(&st, "ctrl+alt+t", ops); err != nil {
		t.Fatalf("equivalent hotkey update failed: %v", err)
	}
	if st.spec != "ctrl+alt+t" || st.id != origID || len(unregCalls) != 0 {
		t.Fatalf("unexpected state after equivalent hotkey update: %+v unreg=%v", st, unregCalls)
	}

	// 4. Valid new hotkey registers on alternate ID first, then unregisters old ID.
	if err := applyWinHotkeyState(&st, "Ctrl+Shift+K", ops); err != nil {
		t.Fatalf("valid replacement failed: %v", err)
	}
	if !st.active || st.id == origID || st.spec != "Ctrl+Shift+K" || !slices.Equal(unregCalls, []int{origID}) || len(active) != 1 || active[st.id] == "" {
		t.Fatalf("unexpected replacement state: %+v unreg=%v active=%v", st, unregCalls, active)
	}

	// 5. Empty spec cleanly unregisters active hotkey.
	prevID := st.id
	if err := applyWinHotkeyState(&st, "", ops); err != nil {
		t.Fatalf("clear hotkey failed: %v", err)
	}
	if st.active || st.id != 0 || len(active) != 0 || !slices.Equal(unregCalls, []int{origID, prevID}) {
		t.Fatalf("clear hotkey left stale state: %+v unreg=%v active=%v", st, unregCalls, active)
	}
}

func TestResolveToggleWindowAction(t *testing.T) {
	tests := []struct {
		name       string
		locked     bool
		hidden     bool
		minimised  bool
		foreground bool
		want       toggleWindowAction
	}{
		{name: "locked blocks hidden reveal", locked: true, hidden: true, want: toggleActionIgnore},
		{name: "locked blocks foreground hide", locked: true, foreground: true, want: toggleActionIgnore},
		{name: "hidden window shows and focuses", hidden: true, want: toggleActionShowAndFocus},
		{name: "minimised window unminimises and focuses", minimised: true, want: toggleActionShowAndFocus},
		{name: "occluded background window raises instead of hiding", hidden: false, minimised: false, foreground: false, want: toggleActionShowAndFocus},
		{name: "visible foreground window hides to tray", hidden: false, minimised: false, foreground: true, want: toggleActionHide},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := resolveToggleWindowAction(tc.locked, tc.hidden, tc.minimised, tc.foreground); got != tc.want {
				t.Fatalf("resolveToggleWindowAction(%v,%v,%v,%v) = %v, want %v", tc.locked, tc.hidden, tc.minimised, tc.foreground, got, tc.want)
			}
		})
	}
}

func TestCountActiveTransfersAndFatalFormat(t *testing.T) {
	records := []model.TransferRecord{
		{TransferID: "1", Status: "running"},
		{TransferID: "2", Status: "transferring", Paused: true},
		{TransferID: "3", Status: "done"},
		{TransferID: "4", Status: "planning"},
		{TransferID: "5", Status: "error"},
	}
	if got := countActiveTransfers(records); got != 2 {
		t.Fatalf("countActiveTransfers = %d, want 2", got)
	}

	title, body := formatFatalStartupMessage("ArcSSH Dev", errors.New("boom"), `C:\Users\me\AppData\Roaming\ArcSSH\logs`)
	if title != "ArcSSH Dev 无法启动" || !strings.Contains(body, "boom") || !strings.Contains(body, "C:/Users/me/AppData/Roaming/ArcSSH/logs") || !strings.Contains(body, "arcssh.log") {
		t.Fatalf("unexpected fatal format: title=%q body=%q", title, body)
	}
}

func TestAcquireSingleInstanceBackend(t *testing.T) {
	newClock := func() (func() time.Time, func(time.Duration)) {
		cur := time.Date(2026, 12, 25, 14, 10, 0, 0, time.UTC)
		return func() time.Time { return cur }, func(d time.Duration) { cur = cur.Add(d) }
	}
	lockedErr := fmt.Errorf("lock dir: %w", store.ErrLocked)
	fakeApp := &app.App{}

	t.Run("forwards immediately without opening backend", func(t *testing.T) {
		openCalls := 0
		res := acquireSingleInstanceBackend(startupAcquireOps{
			tryForward: func() bool { return true },
			openBackend: func() (*app.App, error) {
				openCalls++
				return fakeApp, nil
			},
		})
		if !res.forwarded || res.backend != nil || res.err != nil || res.locked || openCalls != 0 {
			t.Fatalf("unexpected result: %+v openCalls=%d", res, openCalls)
		}
	})

	t.Run("opens backend on first attempt when free", func(t *testing.T) {
		openCalls := 0
		res := acquireSingleInstanceBackend(startupAcquireOps{
			tryForward: func() bool { return false },
			openBackend: func() (*app.App, error) {
				openCalls++
				return fakeApp, nil
			},
		})
		if res.forwarded || res.backend != fakeApp || res.err != nil || res.locked || openCalls != 1 {
			t.Fatalf("unexpected result: %+v openCalls=%d", res, openCalls)
		}
	})

	t.Run("concurrent dual launch waits then forwards once primary registers window", func(t *testing.T) {
		nowFn, sleepFn := newClock()
		forwardCalls, openCalls := 0, 0
		res := acquireSingleInstanceBackend(startupAcquireOps{
			tryForward: func() bool {
				forwardCalls++
				return forwardCalls >= 4
			},
			openBackend: func() (*app.App, error) {
				openCalls++
				return nil, lockedErr
			},
			maxWait:      500 * time.Millisecond,
			pollInterval: 50 * time.Millisecond,
			now:          nowFn,
			sleep:        sleepFn,
		})
		if !res.forwarded || res.err != nil || res.locked || openCalls < 1 {
			t.Fatalf("unexpected result: %+v forwardCalls=%d openCalls=%d", res, forwardCalls, openCalls)
		}
	})

	t.Run("exit handoff waits then acquires released lock", func(t *testing.T) {
		nowFn, sleepFn := newClock()
		openCalls := 0
		res := acquireSingleInstanceBackend(startupAcquireOps{
			tryForward: func() bool { return false },
			openBackend: func() (*app.App, error) {
				openCalls++
				if openCalls <= 2 {
					return nil, lockedErr
				}
				return fakeApp, nil
			},
			maxWait:      500 * time.Millisecond,
			pollInterval: 50 * time.Millisecond,
			now:          nowFn,
			sleep:        sleepFn,
		})
		if res.forwarded || res.backend != fakeApp || res.err != nil || res.locked || openCalls != 3 {
			t.Fatalf("unexpected result: %+v openCalls=%d", res, openCalls)
		}
	})

	t.Run("non-lock initialization error fails immediately without retry", func(t *testing.T) {
		nowFn, sleepFn := newClock()
		openCalls, sleepCalls := 0, 0
		boom := errors.New("corrupt vault")
		res := acquireSingleInstanceBackend(startupAcquireOps{
			tryForward: func() bool { return false },
			openBackend: func() (*app.App, error) {
				openCalls++
				return nil, boom
			},
			maxWait:      500 * time.Millisecond,
			pollInterval: 50 * time.Millisecond,
			now:          nowFn,
			sleep: func(d time.Duration) {
				sleepCalls++
				sleepFn(d)
			},
		})
		if res.forwarded || res.locked || !errors.Is(res.err, boom) || openCalls != 1 || sleepCalls != 0 {
			t.Fatalf("unexpected result: %+v openCalls=%d sleepCalls=%d", res, openCalls, sleepCalls)
		}
	})

	t.Run("lock timeout with opposite privilege alive reports privilege guidance", func(t *testing.T) {
		nowFn, sleepFn := newClock()
		res := acquireSingleInstanceBackend(startupAcquireOps{
			tryForward:      func() bool { return false },
			openBackend:     func() (*app.App, error) { return nil, lockedErr },
			isOppositeAlive: func() bool { return true },
			maxWait:         120 * time.Millisecond,
			pollInterval:    60 * time.Millisecond,
			now:             nowFn,
			sleep:           sleepFn,
		})
		if res.forwarded || !res.locked || res.err == nil || !strings.Contains(res.err.Error(), "不同权限") {
			t.Fatalf("unexpected result: %+v", res)
		}
		if !errors.Is(res.err, store.ErrLocked) {
			t.Fatalf("expected wrapped store.ErrLocked, got %v", res.err)
		}
	})

	t.Run("lock timeout without opposite privilege reports running or hung guidance", func(t *testing.T) {
		nowFn, sleepFn := newClock()
		res := acquireSingleInstanceBackend(startupAcquireOps{
			tryForward:      func() bool { return false },
			openBackend:     func() (*app.App, error) { return nil, lockedErr },
			isOppositeAlive: func() bool { return false },
			maxWait:         120 * time.Millisecond,
			pollInterval:    60 * time.Millisecond,
			now:             nowFn,
			sleep:           sleepFn,
		})
		if res.forwarded || !res.locked || res.err == nil || !strings.Contains(res.err.Error(), "已在运行并锁定当前数据目录") {
			t.Fatalf("unexpected result: %+v", res)
		}
		if !errors.Is(res.err, store.ErrLocked) {
			t.Fatalf("expected wrapped store.ErrLocked, got %v", res.err)
		}
	})
}
