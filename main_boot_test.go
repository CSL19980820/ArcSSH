package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"arcssh/internal/model"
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
