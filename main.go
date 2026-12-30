package main

import (
	"arcssh/internal/app"
	"arcssh/internal/buildinfo"
	"arcssh/internal/crashlog"
	"arcssh/internal/memlimit"
	"arcssh/internal/model"
	"arcssh/internal/paths"
	"arcssh/internal/store"
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/logger"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

//go:embed all:frontend/dist
var assets embed.FS

//go:embed build/appicon.png
var appIcon []byte

//go:embed build/windows/icon.ico
var trayIconICO []byte

type bootAppearance struct {
	id               string
	bg               *options.RGBA
	isLight          bool
	eyeCare          bool
	surface0         string
	surface1         string
	surface2         string
	surface3         string
	foreground       string
	mutedForeground  string
	subtleForeground string
	terminalBg       string
	brand            string
	brandForeground  string
}

var bootThemes = map[string]bootAppearance{
	"obsidian": {
		id: "obsidian", bg: options.NewRGB(23, 25, 30), isLight: false,
		surface0: "#111317", surface1: "#17191e", surface2: "#1d2026", surface3: "#252932",
		foreground: "#eceef2", mutedForeground: "#adb3bf", subtleForeground: "#7f8694",
		terminalBg: "#15171c", brand: "#3b82f6", brandForeground: "#ffffff",
	},
	"tokyo-night": {
		id: "tokyo-night", bg: options.NewRGB(22, 22, 30), isLight: false,
		surface0: "#121319", surface1: "#16161e", surface2: "#1a1b26", surface3: "#222435",
		foreground: "#c0caf5", mutedForeground: "#9aa5ce", subtleForeground: "#626a92",
		terminalBg: "#14151e", brand: "#7aa2f7", brandForeground: "#11131c",
	},
	"catppuccin-mocha": {
		id: "catppuccin-mocha", bg: options.NewRGB(24, 24, 37), isLight: false,
		surface0: "#11111b", surface1: "#181825", surface2: "#1e1e2e", surface3: "#27273a",
		foreground: "#cdd6f4", mutedForeground: "#a6adc8", subtleForeground: "#7f849c",
		terminalBg: "#161622", brand: "#89b4fa", brandForeground: "#11111b",
	},
	"nord": {
		id: "nord", bg: options.NewRGB(32, 36, 45), isLight: false,
		surface0: "#1b1f27", surface1: "#20242d", surface2: "#242933", surface3: "#2e3440",
		foreground: "#eceff4", mutedForeground: "#b4bccb", subtleForeground: "#7b8496",
		terminalBg: "#1b2029", brand: "#88c0d0", brandForeground: "#1b2029",
	},
	"rose-pine": {
		id: "rose-pine", bg: options.NewRGB(21, 19, 31), isLight: false,
		surface0: "#110f1a", surface1: "#15131f", surface2: "#191724", surface3: "#211f30",
		foreground: "#e0def4", mutedForeground: "#a8a4c4", subtleForeground: "#6e6a86",
		terminalBg: "#14121f", brand: "#ebbcba", brandForeground: "#191724",
	},
	"gruvbox": {
		id: "gruvbox", bg: options.NewRGB(24, 25, 26), isLight: false,
		surface0: "#141617", surface1: "#18191a", surface2: "#1d2021", surface3: "#282828",
		foreground: "#ebdbb2", mutedForeground: "#bdae93", subtleForeground: "#7c6f64",
		terminalBg: "#181a1b", brand: "#fabd2f", brandForeground: "#1d2021",
	},
	"one-dark": {
		id: "one-dark", bg: options.NewRGB(26, 29, 35), isLight: false,
		surface0: "#15181e", surface1: "#1a1d23", surface2: "#1e222a", surface3: "#272c35",
		foreground: "#dce0e8", mutedForeground: "#9ba2b2", subtleForeground: "#636b7b",
		terminalBg: "#171a21", brand: "#61afef", brandForeground: "#0e141c",
	},
	"graphite": {
		id: "graphite", bg: options.NewRGB(13, 13, 16), isLight: false,
		surface0: "#09090b", surface1: "#0d0d10", surface2: "#111114", surface3: "#19191d",
		foreground: "#f4f4f5", mutedForeground: "#a1a1aa", subtleForeground: "#6b6b75",
		terminalBg: "#0b0b0e", brand: "#38bdf8", brandForeground: "#082f49",
	},
	"catppuccin-latte": {
		id: "catppuccin-latte", bg: options.NewRGB(230, 233, 239), isLight: true,
		surface0: "#dce0e8", surface1: "#e6e9ef", surface2: "#eff1f5", surface3: "#fbfcfd",
		foreground: "#3c3f57", mutedForeground: "#5c5f77", subtleForeground: "#8c8fa1",
		terminalBg: "#f6f7fb", brand: "#1e66f5", brandForeground: "#ffffff",
	},
	"paper-light": {
		id: "paper-light", bg: options.NewRGB(244, 245, 247), isLight: true,
		surface0: "#ebedf0", surface1: "#f4f5f7", surface2: "#fafafa", surface3: "#ffffff",
		foreground: "#18191c", mutedForeground: "#555963", subtleForeground: "#808490",
		terminalBg: "#fcfcfd", brand: "#2f66e8", brandForeground: "#ffffff",
	},
	"github-light": {
		id: "github-light", bg: options.NewRGB(243, 244, 246), isLight: true,
		surface0: "#eaecef", surface1: "#f3f4f6", surface2: "#f9fafb", surface3: "#ffffff",
		foreground: "#1f2328", mutedForeground: "#59636e", subtleForeground: "#656d76",
		terminalBg: "#ffffff", brand: "#0969da", brandForeground: "#ffffff",
	},
	"mist-slate": {
		id: "mist-slate", bg: options.NewRGB(233, 241, 243), isLight: true,
		surface0: "#dfe9ec", surface1: "#e9f1f3", surface2: "#f3f8f9", surface3: "#ffffff",
		foreground: "#1b2b30", mutedForeground: "#4c6268", subtleForeground: "#748b91",
		terminalBg: "#f6fafb", brand: "#0f766e", brandForeground: "#ffffff",
	},
	"warm-linen": {
		id: "warm-linen", bg: options.NewRGB(241, 237, 229), isLight: true,
		surface0: "#e8e3da", surface1: "#f1ede5", surface2: "#f8f5ef", surface3: "#fffefb",
		foreground: "#26231f", mutedForeground: "#5c554c", subtleForeground: "#857c70",
		terminalBg: "#fbf9f4", brand: "#3b5bdb", brandForeground: "#ffffff",
	},
	"eye-care-green": {
		id: "eye-care-green", bg: options.NewRGB(227, 238, 229), isLight: true, eyeCare: true,
		surface0: "#dce8de", surface1: "#e3eee5", surface2: "#eaf3ec", surface3: "#f3f8f4",
		foreground: "#1f2e24", mutedForeground: "#485c4f", subtleForeground: "#6c8073",
		terminalBg: "#eff6f0", brand: "#2a7d5f", brandForeground: "#f7fbf8",
	},
	"eye-care-warm": {
		id: "eye-care-warm", bg: options.NewRGB(239, 232, 213), isLight: true, eyeCare: true,
		surface0: "#e7dfc9", surface1: "#efe8d5", surface2: "#f5f0e1", surface3: "#faf6ec",
		foreground: "#2e2820", mutedForeground: "#5e5446", subtleForeground: "#857867",
		terminalBg: "#f7f2e5", brand: "#2f745c", brandForeground: "#fcfaf4",
	},
}

func resolveLightAppearance(prefs model.AppPrefs) bootAppearance {
	if ap, ok := bootThemes[strings.TrimSpace(prefs.LightTheme)]; ok && ap.isLight && !ap.eyeCare {
		return ap
	}
	if ap, ok := bootThemes[strings.TrimSpace(prefs.Theme)]; ok && ap.isLight && !ap.eyeCare {
		return ap
	}
	return bootThemes["paper-light"]
}

func resolveDarkAppearance(prefs model.AppPrefs) bootAppearance {
	if ap, ok := bootThemes[strings.TrimSpace(prefs.DarkTheme)]; ok && !ap.isLight {
		return ap
	}
	if ap, ok := bootThemes[strings.TrimSpace(prefs.Theme)]; ok && !ap.isLight {
		return ap
	}
	return bootThemes["obsidian"]
}

func resolveEyeCareAppearance(prefs model.AppPrefs) bootAppearance {
	if ap, ok := bootThemes[strings.TrimSpace(prefs.EyeCareTheme)]; ok && ap.eyeCare {
		return ap
	}
	if ap, ok := bootThemes[strings.TrimSpace(prefs.Theme)]; ok && ap.eyeCare {
		return ap
	}
	return bootThemes["eye-care-green"]
}

func resolveAppearanceWithSystem(prefs model.AppPrefs, sysLight, hasSys bool) bootAppearance {
	switch strings.TrimSpace(prefs.ThemeMode) {
	case "eye-care":
		return resolveEyeCareAppearance(prefs)
	case "light":
		return resolveLightAppearance(prefs)
	case "dark":
		return resolveDarkAppearance(prefs)
	case "system":
		if hasSys {
			if sysLight {
				return resolveLightAppearance(prefs)
			}
			return resolveDarkAppearance(prefs)
		}
	}
	if ap, ok := bootThemes[strings.TrimSpace(prefs.Theme)]; ok {
		return ap
	}
	return bootThemes["obsidian"]
}

func resolveAppearanceFromPrefs(prefs model.AppPrefs) bootAppearance {
	sysLight, hasSys := isSystemLightTheme()
	return resolveAppearanceWithSystem(prefs, sysLight, hasSys)
}

func resolveBootAppearance(dataDir string) bootAppearance {
	if dataDir == "" {
		return resolveAppearanceFromPrefs(model.AppPrefs{})
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, "prefs.json"))
	if err != nil {
		return resolveAppearanceFromPrefs(model.AppPrefs{})
	}
	var saved model.AppPrefs
	if err := json.Unmarshal(raw, &saved); err != nil {
		return resolveAppearanceFromPrefs(model.AppPrefs{})
	}
	return resolveAppearanceFromPrefs(saved)
}

func parseBootHexRGB(raw string) ([3]uint8, bool) {
	clean := strings.TrimPrefix(strings.TrimSpace(raw), "#")
	if len(clean) != 6 {
		return [3]uint8{}, false
	}
	v, err := strconv.ParseUint(clean, 16, 24)
	if err != nil {
		return [3]uint8{}, false
	}
	return [3]uint8{uint8(v >> 16), uint8((v >> 8) & 0xff), uint8(v & 0xff)}, true
}

func contrastingHexForeground(hexColor string) string {
	rgb, ok := parseBootHexRGB(hexColor)
	if !ok {
		return "#ffffff"
	}
	toLinear := func(c uint8) float64 {
		s := float64(c) / 255.0
		if s <= 0.03928 {
			return s / 12.92
		}
		return math.Pow((s+0.055)/1.055, 2.4)
	}
	l := 0.2126*toLinear(rgb[0]) + 0.7152*toLinear(rgb[1]) + 0.0722*toLinear(rgb[2])
	if 1.05/(l+0.05) >= (l+0.05)/0.053 {
		return "#ffffff"
	}
	return "#09090b"
}

func (ap bootAppearance) cssVarsMap(accentColor string) map[string]string {
	brand := ap.brand
	brandFg := ap.brandForeground
	if cleanAccent := strings.TrimSpace(accentColor); cleanAccent != "" {
		if _, ok := parseBootHexRGB(cleanAccent); ok {
			brand = cleanAccent
			brandFg = contrastingHexForeground(cleanAccent)
		}
	}
	return map[string]string{
		"--surface-0":          ap.surface0,
		"--surface-1":          ap.surface1,
		"--surface-2":          ap.surface2,
		"--surface-3":          ap.surface3,
		"--foreground":         ap.foreground,
		"--muted-foreground":   ap.mutedForeground,
		"--subtle-foreground":  ap.subtleForeground,
		"--primary":            brand,
		"--primary-foreground": brandFg,
		"--brand":              brand,
		"--brand-foreground":   brandFg,
		"--terminal-bg":        ap.terminalBg,
	}
}

type bootClientPrefs struct {
	Theme           string `json:"theme"`
	ThemeMode       string `json:"themeMode,omitempty"`
	DarkTheme       string `json:"darkTheme,omitempty"`
	LightTheme      string `json:"lightTheme,omitempty"`
	EyeCareTheme    string `json:"eyeCareTheme,omitempty"`
	AccentColor     string `json:"accentColor"`
	TerminalThemeId string `json:"terminalThemeId,omitempty"`
	UIFontFamily    string `json:"uiFontFamily,omitempty"`
	UIFontSize      int    `json:"uiFontSize,omitempty"`
	UIDensity       string `json:"uiDensity,omitempty"`
	HostViewMode    string `json:"hostViewMode,omitempty"`
	FontFamily      string `json:"fontFamily,omitempty"`
}

type bootClientPayload struct {
	ThemeId string            `json:"themeId"`
	Mode    string            `json:"mode"`
	EyeCare bool              `json:"eyeCare"`
	BgRgb   [3]uint8          `json:"bgRgb"`
	CssVars map[string]string `json:"cssVars"`
	Prefs   bootClientPrefs   `json:"prefs"`
}

func normalizeBootDensity(density string) string {
	switch strings.TrimSpace(density) {
	case "default", "comfortable":
		return strings.TrimSpace(density)
	default:
		return "compact"
	}
}

func injectBootHTMLWithSystem(rawHTML []byte, prefs model.AppPrefs, sysLight, hasSys bool) []byte {
	ap := resolveAppearanceWithSystem(prefs, sysLight, hasSys)
	modeStr := "dark"
	if ap.isLight {
		modeStr = "light"
	}
	density := normalizeBootDensity(prefs.UIDensity)
	vars := ap.cssVarsMap(prefs.AccentColor)

	var styleBuf strings.Builder
	styleBuf.WriteString("background-color:")
	styleBuf.WriteString(ap.surface1)
	for _, k := range []string{
		"--surface-0", "--surface-1", "--surface-2", "--surface-3",
		"--foreground", "--muted-foreground", "--subtle-foreground",
		"--primary", "--primary-foreground", "--brand", "--brand-foreground",
		"--terminal-bg",
	} {
		styleBuf.WriteByte(';')
		styleBuf.WriteString(k)
		styleBuf.WriteByte(':')
		styleBuf.WriteString(vars[k])
	}

	var openTag strings.Builder
	openTag.WriteString(`<html lang="zh-CN" class="`)
	openTag.WriteString(modeStr)
	openTag.WriteString(`" data-theme="`)
	openTag.WriteString(ap.id)
	openTag.WriteString(`" data-density="`)
	openTag.WriteString(density)
	openTag.WriteByte('"')
	if ap.eyeCare {
		openTag.WriteString(` data-eye-care="true"`)
	}
	openTag.WriteString(` style="`)
	openTag.WriteString(styleBuf.String())
	openTag.WriteString(`">`)

	htmlStr := string(rawHTML)
	if start := strings.Index(strings.ToLower(htmlStr), "<html"); start >= 0 {
		if relEnd := strings.IndexByte(htmlStr[start:], '>'); relEnd >= 0 {
			end := start + relEnd + 1
			htmlStr = htmlStr[:start] + openTag.String() + htmlStr[end:]
		}
	}

	payload := bootClientPayload{
		ThemeId: ap.id,
		Mode:    modeStr,
		EyeCare: ap.eyeCare,
		BgRgb:   [3]uint8{ap.bg.R, ap.bg.G, ap.bg.B},
		CssVars: vars,
		Prefs: bootClientPrefs{
			Theme:           prefs.Theme,
			ThemeMode:       prefs.ThemeMode,
			DarkTheme:       prefs.DarkTheme,
			LightTheme:      prefs.LightTheme,
			EyeCareTheme:    prefs.EyeCareTheme,
			AccentColor:     prefs.AccentColor,
			TerminalThemeId: prefs.TerminalThemeID,
			UIFontFamily:    prefs.UIFontFamily,
			UIFontSize:      prefs.UIFontSize,
			UIDensity:       density,
			HostViewMode:    prefs.HostViewMode,
			FontFamily:      prefs.FontFamily,
		},
	}
	if rawJSON, err := json.Marshal(payload); err == nil {
		safeJSON := strings.NewReplacer(
			"</", `<\/`,
			"\u2028", `\u2028`,
			"\u2029", `\u2029`,
		).Replace(string(rawJSON))
		bootScript := `<script>window.__ARCSSH_BOOT__=` + safeJSON + `;</script>`
		lower := strings.ToLower(htmlStr)
		if idx := strings.Index(lower, "</title>"); idx >= 0 {
			pos := idx + len("</title>")
			htmlStr = htmlStr[:pos] + bootScript + htmlStr[pos:]
		} else if idx := strings.Index(lower, "</head>"); idx >= 0 {
			htmlStr = htmlStr[:idx] + bootScript + htmlStr[idx:]
		}
	}
	return []byte(htmlStr)
}

func bootHTMLMiddleware(getPrefs func() model.AppPrefs) assetserver.Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if next == nil {
				http.NotFound(w, r)
				return
			}
			if (r.Method != http.MethodGet && r.Method != http.MethodHead) || (r.URL.Path != "/" && r.URL.Path != "/index.html") {
				next.ServeHTTP(w, r)
				return
			}
			rec := httptest.NewRecorder()
			next.ServeHTTP(rec, r)
			body := rec.Body.Bytes()
			if rec.Code == http.StatusOK && r.Method == http.MethodGet && bytes.Contains(bytes.ToLower(body), []byte("<html")) {
				sysLight, hasSys := isSystemLightTheme()
				body = injectBootHTMLWithSystem(body, getPrefs(), sysLight, hasSys)
			}
			for k, vals := range rec.Header() {
				if strings.EqualFold(k, "Content-Length") {
					continue
				}
				for _, v := range vals {
					w.Header().Add(k, v)
				}
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			w.WriteHeader(rec.Code)
			if r.Method != http.MethodHead {
				_, _ = w.Write(body)
			}
		})
	}
}

const windowStateFileName = "window-state.json"

func loadWindowState(dataDir string) (model.WindowState, bool) {
	if dataDir == "" {
		return model.WindowState{}, false
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, windowStateFileName))
	if err != nil {
		return model.WindowState{}, false
	}
	var st model.WindowState
	if err := json.Unmarshal(raw, &st); err != nil {
		return model.WindowState{}, false
	}
	if st.Width < 800 || st.Width > 7680 || st.Height < 550 || st.Height > 4320 {
		return model.WindowState{}, false
	}
	return st, true
}

func saveWindowState(dataDir string, ctx context.Context) {
	if dataDir == "" || ctx == nil {
		return
	}
	if runtime.WindowIsMinimised(ctx) {
		return
	}
	maximized := runtime.WindowIsMaximised(ctx)
	w, h := runtime.WindowGetSize(ctx)
	x, y := runtime.WindowGetPosition(ctx)
	if w < 800 || h < 550 {
		return
	}
	// Preserve previous non-maximized geometry when closing while maximized.
	st := model.WindowState{
		X:         x,
		Y:         y,
		Width:     w,
		Height:    h,
		Maximized: maximized,
	}
	if maximized {
		if prev, ok := loadWindowState(dataDir); ok && prev.Width >= 800 && prev.Height >= 550 {
			st.X = prev.X
			st.Y = prev.Y
			st.Width = prev.Width
			st.Height = prev.Height
		}
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return
	}
	_ = store.WriteAtomic(filepath.Join(dataDir, windowStateFileName), data)
}

func main() {
	if handled, code := maybeRunSubcommand(os.Args[1:]); handled {
		os.Exit(code)
	}
	if checkAsyncPreemptHooks() {
		return
	}
	if logDir, err := run(); err != nil {
		reportFatalStartupError(err, logDir)
		os.Exit(1)
	}
}

func formatFatalStartupMessage(productName string, err error, logDir string) (title, body string) {
	if strings.TrimSpace(productName) == "" {
		productName = "ArcSSH"
	}
	title = productName + " 无法启动"
	body = fmt.Sprintf("%v", err)
	if cleanDir := strings.TrimSpace(logDir); cleanDir != "" {
		body += "\n\n日志目录：\n" + filepath.ToSlash(cleanDir) + "\n反馈问题时请附上其中的 arcssh.log（如存在 crash.log 请一并附上）。"
	}
	return title, body
}

func reportFatalStartupError(err error, logDir string) {
	if err == nil {
		return
	}
	log.Print(err)
	title, body := formatFatalStartupMessage(buildinfo.ProductName, err, logDir)
	showNativeErrorDialog(title, body)
}

type trayHostItem struct {
	ID    string
	Label string
}

type traySnapshot struct {
	WindowHidden     bool
	ActiveCount      int
	CloseToTray      bool
	QuickHosts       []trayHostItem
	HostsUnavailable bool
	Tooltip          string
}

type trayCallbacks struct {
	Snapshot        func() traySnapshot
	ShowWindow      func()
	HideWindow      func()
	QuickConnect    func()
	CommandPalette  func()
	NewHost         func()
	ConnectHost     func(hostID string)
	DisconnectAll   func()
	OpenSettings    func()
	OpenDataDir     func()
	ToggleCloseTray func()
	OnGlobalHotkey  func()
	Quit            func()
}

func buildQuickTrayHosts(hosts []model.HostSummary, mask bool) []trayHostItem {
	items := make([]trayHostItem, 0, len(hosts))
	for _, h := range hosts {
		label := strings.TrimSpace(h.Name)
		if mask {
			if label == "" || label == h.Host || label == fmt.Sprintf("%s:%d", h.Host, h.Port) {
				label = fmt.Sprintf("主机 %d", len(items)+1)
			}
		} else {
			if label == "" {
				label = h.Host
			}
			label = fmt.Sprintf("%s  (%s:%d)", label, h.Host, h.Port)
		}
		if h.Favorite {
			label = "★ " + label
		}
		items = append(items, trayHostItem{ID: h.ID, Label: strings.ReplaceAll(label, "&", "&&")})
	}
	return items
}

func countActiveSessions(sessions []model.SessionInfo) int {
	n := 0
	for _, s := range sessions {
		if s.Status == "connected" || s.Status == "connecting" {
			n++
		}
	}
	return n
}

func countActiveTransfers(records []model.TransferRecord) int {
	n := 0
	for _, r := range records {
		if r.Paused {
			continue
		}
		switch r.Status {
		case "running", "transferring", "planning", "pending", "connecting":
			n++
		}
	}
	return n
}

type toggleWindowAction uint8

const (
	toggleActionIgnore toggleWindowAction = iota
	toggleActionShowAndFocus
	toggleActionHide
)

func resolveToggleWindowAction(locked, windowHidden, minimised, foreground bool) toggleWindowAction {
	if locked {
		return toggleActionIgnore
	}
	if windowHidden || minimised || !foreground {
		return toggleActionShowAndFocus
	}
	return toggleActionHide
}

const (
	hotkeyIDMain = 1
	hotkeyIDAlt  = 2

	modAlt     = 0x0001
	modControl = 0x0002
	modShift   = 0x0004
	modWin     = 0x0008
)

type winHotkeyState struct {
	active bool
	id     int
	spec   string
	mods   uint32
	vk     uint32
}

type winHotkeyOps struct {
	register   func(id int, mods, vk uint32) error
	unregister func(id int)
}

// applyWinHotkeyState updates the registered global hotkey atomically:
//  1. Validates and parses the new spec before touching any existing registration.
//  2. If the new spec maps to the same (mods, vk) already registered, preserves it in place.
//  3. Registers the new spec under an alternate hotkey ID first; only if that succeeds is
//     the previous hotkey unregistered, ensuring a conflicting hotkey never drops the old one.
func applyWinHotkeyState(st *winHotkeyState, spec string, ops winHotkeyOps) error {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		if st.active && st.id != 0 && ops.unregister != nil {
			ops.unregister(st.id)
		}
		*st = winHotkeyState{}
		return nil
	}

	mods, vk, err := parseWinHotkey(spec)
	if err != nil {
		return err
	}
	if st.active && st.mods == mods && st.vk == vk {
		st.spec = spec
		return nil
	}

	nextID := hotkeyIDMain
	if st.active && st.id == hotkeyIDMain {
		nextID = hotkeyIDAlt
	}
	if err := ops.register(nextID, mods, vk); err != nil {
		return err
	}

	oldActive, oldID := st.active, st.id
	*st = winHotkeyState{
		active: true,
		id:     nextID,
		spec:   spec,
		mods:   mods,
		vk:     vk,
	}
	if oldActive && oldID != 0 && oldID != nextID && ops.unregister != nil {
		ops.unregister(oldID)
	}
	return nil
}

func parseWinHotkey(spec string) (uint32, uint32, error) {
	parts := strings.Split(strings.TrimSpace(spec), "+")
	var mods uint32
	var keyPart string
	for _, raw := range parts {
		tok := strings.TrimSpace(raw)
		if tok == "" {
			continue
		}
		switch strings.ToLower(tok) {
		case "ctrl", "control", "cmdorctrl", "mod":
			mods |= modControl
		case "alt", "option":
			mods |= modAlt
		case "shift":
			mods |= modShift
		case "win", "meta", "super", "cmd":
			mods |= modWin
		default:
			if keyPart != "" {
				return 0, 0, fmt.Errorf("全局热键 %q 包含多个主键", spec)
			}
			keyPart = tok
		}
	}
	if mods == 0 || keyPart == "" {
		return 0, 0, fmt.Errorf("全局热键 %q 需要至少一个修饰键（Ctrl/Alt/Shift/Win）和一个主键", spec)
	}
	vk, ok := lookupWinVK(keyPart)
	if !ok {
		return 0, 0, fmt.Errorf("不支持的全局热键主键 %q", keyPart)
	}
	return mods, vk, nil
}

func lookupWinVK(key string) (uint32, bool) {
	upper := strings.ToUpper(strings.TrimSpace(key))
	if len(upper) == 1 {
		ch := upper[0]
		if (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') {
			return uint32(ch), true
		}
		switch ch {
		case '`', '~':
			return 0xC0, true
		case '-':
			return 0xBD, true
		case '=':
			return 0xBB, true
		case '[':
			return 0xDB, true
		case ']':
			return 0xDD, true
		case '\\':
			return 0xDC, true
		case ';':
			return 0xBA, true
		case '\'':
			return 0xDE, true
		case ',':
			return 0xBC, true
		case '.':
			return 0xBE, true
		case '/':
			return 0xBF, true
		}
	}
	switch upper {
	case "SPACE", "SPACEBAR":
		return 0x20, true
	case "BACKQUOTE", "GRAVE", "TILDE":
		return 0xC0, true
	case "TAB":
		return 0x09, true
	case "ENTER", "RETURN":
		return 0x0D, true
	case "ESC", "ESCAPE":
		return 0x1B, true
	case "UP", "ARROWUP":
		return 0x26, true
	case "DOWN", "ARROWDOWN":
		return 0x28, true
	case "LEFT", "ARROWLEFT":
		return 0x25, true
	case "RIGHT", "ARROWRIGHT":
		return 0x27, true
	case "HOME":
		return 0x24, true
	case "END":
		return 0x23, true
	case "PAGEUP":
		return 0x21, true
	case "PAGEDOWN":
		return 0x22, true
	case "INSERT":
		return 0x2D, true
	case "DELETE":
		return 0x2E, true
	}
	if strings.HasPrefix(upper, "F") && len(upper) >= 2 {
		var fn int
		if _, err := fmt.Sscanf(upper[1:], "%d", &fn); err == nil && fn >= 1 && fn <= 24 {
			return uint32(0x70 + fn - 1), true
		}
	}
	return 0, false
}

const (
	defaultStartupLockWait     = 4 * time.Second
	defaultStartupPollInterval = 60 * time.Millisecond
)

type startupAcquireOps struct {
	tryForward      func() bool
	openBackend     func() (*app.App, error)
	isOppositeAlive func() bool
	maxWait         time.Duration
	pollInterval    time.Duration
	now             func() time.Time
	sleep           func(time.Duration)
}

type startupAcquireResult struct {
	backend   *app.App
	forwarded bool
	locked    bool
	err       error
}

// acquireSingleInstanceBackend coordinates single-instance startup before crashlog or WebView2 starts.
func acquireSingleInstanceBackend(ops startupAcquireOps) startupAcquireResult {
	nowFn := ops.now
	if nowFn == nil {
		nowFn = time.Now
	}
	sleepFn := ops.sleep
	if sleepFn == nil {
		sleepFn = time.Sleep
	}
	tryForward := ops.tryForward
	if tryForward == nil {
		tryForward = func() bool { return false }
	}

	if tryForward() {
		return startupAcquireResult{forwarded: true}
	}

	backend, err := ops.openBackend()
	if err == nil {
		return startupAcquireResult{backend: backend}
	}
	if !errors.Is(err, store.ErrLocked) {
		return startupAcquireResult{err: fmt.Errorf("initialize ArcSSH: %w", err)}
	}

	lastErr := err
	deadline := nowFn().Add(ops.maxWait)
	for !nowFn().After(deadline) {
		if tryForward() {
			return startupAcquireResult{forwarded: true}
		}
		if ops.pollInterval > 0 {
			sleepFn(ops.pollInterval)
		}
		if tryForward() {
			return startupAcquireResult{forwarded: true}
		}
		backend, retryErr := ops.openBackend()
		if retryErr == nil {
			return startupAcquireResult{backend: backend}
		}
		if !errors.Is(retryErr, store.ErrLocked) {
			return startupAcquireResult{err: fmt.Errorf("initialize ArcSSH: %w", retryErr)}
		}
		lastErr = retryErr
	}

	if tryForward() {
		return startupAcquireResult{forwarded: true}
	}
	if ops.isOppositeAlive != nil && ops.isOppositeAlive() {
		return startupAcquireResult{
			locked: true,
			err:    fmt.Errorf("检测到另一个不同权限（管理员或普通权限）的 ArcSSH 实例正在使用当前数据目录，无法同时打开。请先切换到已打开的窗口，或完全退出后再试。（%w）", lastErr),
		}
	}
	return startupAcquireResult{
		locked: true,
		err:    fmt.Errorf("ArcSSH 已在运行并锁定当前数据目录（可能正在启动、退出或无响应）。请先切换到已打开的窗口，或在任务管理器中结束残留进程后重试。（%w）", lastErr),
	}
}

func run() (string, error) {
	resolved, err := paths.ResolveDataDir()
	if err != nil {
		return "", fmt.Errorf("resolve ArcSSH data directory: %w", err)
	}

	elevated := isProcessElevated()
	instanceID := resolveSingleInstanceID(resolved.Dir, elevated)
	logDir := crashlog.Dir(resolved.Dir)
	if elevated {
		logDir = filepath.Join(logDir, "elevated")
	}

	var crashSessMu sync.Mutex
	var crashSess *crashlog.Session
	activeLogDir := ""
	startCrashLog := func() {
		crashSessMu.Lock()
		defer crashSessMu.Unlock()
		if crashSess != nil {
			return
		}
		sess, cerr := crashlog.Start(logDir)
		if cerr != nil {
			log.SetOutput(crashlog.NewSafeMultiWriter(os.Stderr))
			log.Printf("arcssh: initialize crashlog: %v", cerr)
			return
		}
		crashSess = sess
		activeLogDir = logDir
		log.SetOutput(crashlog.NewSafeMultiWriter(os.Stderr, sess))
		if sess.PreviousCrash != "" {
			log.Printf("arcssh: previous run ended unexpectedly; archived crash report: %s", sess.PreviousCrash)
		}
	}
	stopCrashLog := func() {
		crashSessMu.Lock()
		sess := crashSess
		crashSess = nil
		crashSessMu.Unlock()
		if sess != nil {
			sess.Close()
		}
	}

	defer stopCrashLog()

	initIntent := parseDesktopLaunchArgs(os.Args[1:])

	var runtimeCtx atomic.Pointer[context.Context]
	var forceQuit atomic.Bool
	var windowHidden atomic.Bool
	var lastNativeQuitReqNano atomic.Int64
	var lastMemLimitRefreshNano atomic.Int64
	var trayPtr atomic.Pointer[systemTray]
	var pendingLocalShell atomic.Pointer[localShellIntent]
	var started, stopped, quitOnce, initialRevealOnce sync.Once
	ready, shutdown := make(chan struct{}), make(chan struct{})

	if initIntent.Background {
		windowHidden.Store(true)
	}
	if initIntent.LocalShell != nil && initIntent.OpenDir == "" {
		pendingLocalShell.Store(initIntent.LocalShell)
	}

	var backend *app.App

	isAppLocked := func() bool {
		if backend == nil {
			return false
		}
		st, lerr := backend.GetAppLockStatus()
		return lerr == nil && st.Enabled && st.Locked
	}

	flushPendingLocalShell := func() {
		ls := pendingLocalShell.Swap(nil)
		if ls == nil || isAppLocked() {
			return
		}
		if ctx := runtimeCtx.Load(); ctx != nil {
			runtime.EventsEmit(*ctx, "os:open-local-shell", ls)
		}
	}

	revealInitialWindow := func() {
		initialRevealOnce.Do(func() {
			if forceQuit.Load() || windowHidden.Load() {
				return
			}
			if ctx := runtimeCtx.Load(); ctx != nil {
				runtime.WindowShow(*ctx)
				focusMainWindowNative(*ctx)
			}
		})
	}

	stopTray := func() {
		if t := trayPtr.Swap(nil); t != nil {
			t.Close()
		}
	}

	refreshMemoryLimit := func(force bool) {
		if backend == nil {
			return
		}
		now := time.Now().UnixNano()
		if !force {
			prev := lastMemLimitRefreshNano.Load()
			if now-prev < int64(2*time.Second) {
				return
			}
		}
		lastMemLimitRefreshNano.Store(now)

		activeSessions := 0
		if sessions, serr := backend.ListSessions(); serr == nil {
			activeSessions = countActiveSessions(sessions)
		}
		activeTransfers := 0
		if transfers, terr := backend.SftpListTransfers(); terr == nil {
			activeTransfers = countActiveTransfers(transfers)
		}
		memlimit.ApplyCounts(activeSessions, activeTransfers, 0)
	}

	refreshTrayTooltip := func() {
		t := trayPtr.Load()
		if t == nil || backend == nil {
			return
		}
		sessions, serr := backend.ListSessions()
		if serr != nil {
			return
		}
		active := countActiveSessions(sessions)
		if active > 0 {
			t.UpdateTooltip(fmt.Sprintf("%s — %d 个活跃会话", buildinfo.ProductName, active))
		} else {
			t.UpdateTooltip(buildinfo.ProductName)
		}
	}

	showMainWindow := func() {
		windowHidden.Store(false)
		if ctx := runtimeCtx.Load(); ctx != nil {
			runtime.WindowUnminimise(*ctx)
			runtime.WindowShow(*ctx)
			focusMainWindowNative(*ctx)
		}
	}

	hideMainWindow := func() {
		if ctx := runtimeCtx.Load(); ctx != nil {
			windowHidden.Store(true)
			hideWindowNonBlocking(*ctx)
		}
	}

	toggleMainWindow := func() {
		ctx := runtimeCtx.Load()
		if ctx == nil {
			return
		}
		switch resolveToggleWindowAction(
			isAppLocked(),
			windowHidden.Load(),
			runtime.WindowIsMinimised(*ctx),
			isMainWindowForeground(*ctx),
		) {
		case toggleActionShowAndFocus:
			showMainWindow()
		case toggleActionHide:
			hideMainWindow()
		case toggleActionIgnore:
		}
	}

	deliverLaunchIntent := func(intent desktopLaunchIntent) {
		if intent.OpenDir == "" && intent.SSHReq == nil && intent.LocalShell == nil {
			return
		}
		if ctx := runtimeCtx.Load(); ctx != nil {
			if isAppLocked() {
				return
			}
			if intent.LocalShell != nil && intent.LocalShell.Profile != "" {
				runtime.EventsEmit(*ctx, "os:open-local-shell", intent.LocalShell)
			} else if intent.OpenDir != "" {
				runtime.EventsEmit(*ctx, "os:open-dir", intent.OpenDir)
			} else if intent.LocalShell != nil {
				runtime.EventsEmit(*ctx, "os:open-local-shell", intent.LocalShell)
			}
			if intent.SSHReq != nil {
				runtime.EventsEmit(*ctx, "os:ssh-deeplink", intent.SSHReq)
			}
			return
		}
		if backend != nil {
			backend.SetPendingLaunchIntent(intent.OpenDir, intent.SSHReq)
			if intent.LocalShell != nil && intent.OpenDir == "" {
				pendingLocalShell.Store(intent.LocalShell)
			}
		}
	}

	forwardLaunchArgs := func(args []string, workDir string) {
		intent := parseDesktopLaunchArgsWithWorkDir(args, workDir)
		if !intent.Background {
			showMainWindow()
		}
		deliverLaunchIntent(intent)
	}

	var shutdownErr error
	closeApp := func() {
		stopped.Do(func() {
			stopTray()
			close(shutdown)
			runtimeCtx.Store(nil)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			shutdownErr = app.Shutdown(ctx, backend)
		})
	}

	// Hide the native window asynchronously without blocking the Win32 UI thread,
	// trigger runtime.Quit off-thread, and enforce an unconditional hard exit watchdog.
	initiateQuit := func() {
		quitOnce.Do(func() {
			forceQuit.Store(true)
			windowHidden.Store(true)
			closeOwnSingleInstanceWindow(instanceID)
			if ctx := runtimeCtx.Load(); ctx != nil {
				hideWindowNonBlocking(*ctx)
			}
			go stopTray()
			go func() {
				if ctx := runtimeCtx.Load(); ctx != nil {
					runtime.Quit(*ctx)
				}
			}()
			go func() {
				select {
				case <-shutdown:
					time.Sleep(800 * time.Millisecond)
					os.Exit(0)
				case <-time.After(2500 * time.Millisecond):
					done := make(chan struct{})
					go func() {
						defer close(done)
						closeApp()
					}()
					select {
					case <-done:
					case <-time.After(1200 * time.Millisecond):
					}
					os.Exit(0)
				}
			}()
		})
	}

	dialogContext := func() (context.Context, error) {
		select {
		case <-ready:
		case <-shutdown:
			return nil, errors.New("ArcSSH is shutting down")
		}
		select {
		case <-shutdown:
			return nil, errors.New("ArcSSH is shutting down")
		default:
			if ctx := runtimeCtx.Load(); ctx != nil {
				return *ctx, nil
			}
			return nil, errors.New("ArcSSH is shutting down")
		}
	}

	workDir, _ := os.Getwd()
	emitter := app.EmitterFunc(func(name string, value any) {
		if ctx := runtimeCtx.Load(); ctx != nil {
			runtime.EventsEmit(*ctx, name, value)
		}
		switch name {
		case "session:status", "session:closed":
			go refreshTrayTooltip()
			go refreshMemoryLimit(false)
		case "transfer:progress":
			go refreshMemoryLimit(false)
		}
	})
	dialogs := app.Dialogs{
		SelectPrivateKey: func() (string, error) {
			ctx, err := dialogContext()
			if err != nil {
				return "", err
			}
			return runtime.OpenFileDialog(ctx, runtime.OpenDialogOptions{Title: "选择 SSH 私钥"})
		},
		SelectUploads: func() ([]string, error) {
			ctx, err := dialogContext()
			if err != nil {
				return nil, err
			}
			return runtime.OpenMultipleFilesDialog(ctx, runtime.OpenDialogOptions{Title: "选择上传文件"})
		},
		SelectDownload: func(name string) (string, error) {
			ctx, err := dialogContext()
			if err != nil {
				return "", err
			}
			return runtime.SaveFileDialog(ctx, runtime.SaveDialogOptions{Title: "保存文件", DefaultFilename: name})
		},
		SelectDirectory: func() (string, error) {
			ctx, err := dialogContext()
			if err != nil {
				return "", err
			}
			return runtime.OpenDirectoryDialog(ctx, runtime.OpenDialogOptions{Title: "选择下载目录"})
		},
		SaveTextFile: func(defaultName string) (string, error) {
			ctx, err := dialogContext()
			if err != nil {
				return "", err
			}
			return runtime.SaveFileDialog(ctx, runtime.SaveDialogOptions{
				Title:           "导出终端日志",
				DefaultFilename: defaultName,
				Filters: []runtime.FileFilter{
					{DisplayName: "日志文件 (*.log;*.txt)", Pattern: "*.log;*.txt"},
					{DisplayName: "所有文件 (*.*)", Pattern: "*.*"},
				},
			})
		},
		ForceQuit:  initiateQuit,
		HideToTray: hideMainWindow,
	}

	oppositeInstanceID := resolveSingleInstanceID(resolved.Dir, !elevated)
	acq := acquireSingleInstanceBackend(startupAcquireOps{
		tryForward: func() bool {
			return tryForwardToExistingInstance(instanceID, os.Args[1:], workDir)
		},
		openBackend: func() (*app.App, error) {
			return app.NewResolved(resolved, emitter, dialogs)
		},
		isOppositeAlive: func() bool {
			return hasExistingSingleInstance(oppositeInstanceID)
		},
		maxWait:      defaultStartupLockWait,
		pollInterval: defaultStartupPollInterval,
	})
	if acq.forwarded {
		return "", nil
	}
	if acq.err != nil {
		if !acq.locked {
			startCrashLog()
			log.Printf("arcssh: %v", acq.err)
			return activeLogDir, acq.err
		}
		return "", acq.err
	}
	backend = acq.backend
	startCrashLog()
	if initIntent.OpenDir != "" || initIntent.SSHReq != nil {
		backend.SetPendingLaunchIntent(initIntent.OpenDir, initIntent.SSHReq)
	}
	backend.SetGlobalHotkeyHook(func(spec string) error {
		if t := trayPtr.Load(); t != nil {
			return t.SetGlobalHotkey(spec)
		}
		return nil
	})
	registerPlatformAttention(&runtimeCtx)

	emitTrayAction := func(action string) {
		showMainWindow()
		if isAppLocked() {
			return
		}
		if ctx := runtimeCtx.Load(); ctx != nil {
			runtime.EventsEmit(*ctx, "tray:action", action)
		}
	}

	appearance := resolveAppearanceFromPrefs(backend.GetAppPrefs())
	savedWin, hasSavedWin := loadWindowState(resolved.Dir)
	initWidth, initHeight := 1280, 800
	windowStartState := options.Normal
	if hasSavedWin {
		initWidth = savedWin.Width
		initHeight = savedWin.Height
		if savedWin.Maximized {
			windowStartState = options.Maximised
		}
	}
	appOpts := &options.App{
		Title:            buildinfo.ProductName,
		Width:            initWidth,
		Height:           initHeight,
		MinWidth:         800,
		MinHeight:        550,
		StartHidden:      true,
		WindowStartState: windowStartState,
		CSSDragProperty:  "--wails-draggable",
		CSSDragValue:     "drag",
		DragAndDrop:      &options.DragAndDrop{EnableFileDrop: true, DisableWebViewDrop: false, CSSDropProperty: "--wails-drop-target", CSSDropValue: "drop"},
		BackgroundColour: appearance.bg,
		AssetServer: &assetserver.Options{
			Assets:     assets,
			Middleware: bootHTMLMiddleware(backend.GetAppPrefs),
		},
		Logger:             privateLogger{},
		LogLevel:           logger.WARNING,
		LogLevelProduction: logger.WARNING,
		SingleInstanceLock: &options.SingleInstanceLock{
			UniqueId: instanceID,
			OnSecondInstanceLaunch: func(data options.SecondInstanceData) {
				forwardLaunchArgs(data.Args, data.WorkingDirectory)
			},
		},
		OnStartup: func(ctx context.Context) {
			started.Do(func() {
				startCrashLog()
				runtimeCtx.Store(&ctx)
				close(ready)
				refreshMemoryLimit(true)
				go func() {
					ticker := time.NewTicker(30 * time.Second)
					defer ticker.Stop()
					for {
						select {
						case <-ticker.C:
							refreshMemoryLimit(true)
						case <-shutdown:
							return
						}
					}
				}()
				if hasSavedWin {
					if isWindowRectVisible(savedWin.X, savedWin.Y, savedWin.Width, savedWin.Height) {
						runtime.WindowSetPosition(ctx, savedWin.X, savedWin.Y)
					} else {
						runtime.WindowCenter(ctx)
					}
				}
				tray := startSystemTray(trayIconICO, trayCallbacks{
					Snapshot: func() traySnapshot {
						hosts, available := app.DesktopTrayHosts(backend)
						prefs := backend.GetAppPrefs()
						sessions, _ := backend.ListSessions()
						return traySnapshot{
							WindowHidden:     windowHidden.Load(),
							ActiveCount:      countActiveSessions(sessions),
							CloseToTray:      prefs.CloseToTray,
							QuickHosts:       buildQuickTrayHosts(hosts, prefs.PrivacyMask),
							HostsUnavailable: !available,
						}
					},
					ShowWindow:     showMainWindow,
					HideWindow:     hideMainWindow,
					QuickConnect:   func() { emitTrayAction("quick-connect") },
					CommandPalette: func() { emitTrayAction("command-palette") },
					NewHost:        func() { emitTrayAction("new-host") },
					ConnectHost: func(hostID string) {
						showMainWindow()
						if isAppLocked() {
							return
						}
						if c := runtimeCtx.Load(); c != nil {
							runtime.EventsEmit(*c, "tray:connect-host", hostID)
						}
					},
					DisconnectAll: func() {
						if isAppLocked() {
							showMainWindow()
							return
						}
						_ = backend.CloseAllSessions()
						refreshTrayTooltip()
						go refreshMemoryLimit(true)
					},
					OpenSettings: func() { emitTrayAction("settings") },
					OpenDataDir: func() {
						if isAppLocked() {
							showMainWindow()
							return
						}
						_ = backend.OpenDataDir()
					},
					ToggleCloseTray: func() {
						if isAppLocked() {
							showMainWindow()
							return
						}
						prefs := backend.GetAppPrefs()
						prefs.CloseToTray = !prefs.CloseToTray
						if err := backend.SaveAppPrefs(prefs); err == nil {
							if c := runtimeCtx.Load(); c != nil {
								runtime.EventsEmit(*c, "app:prefs-updated", prefs)
							}
						}
					},
					OnGlobalHotkey: toggleMainWindow,
					Quit:           initiateQuit,
				})
				trayPtr.Store(tray)
				if hotkey := strings.TrimSpace(backend.GetAppPrefs().GlobalHotkey); hotkey != "" && tray != nil {
					_ = tray.SetGlobalHotkey(hotkey)
				}
			})
		},
		OnDomReady: func(ctx context.Context) {
			go func() {
				select {
				case <-time.After(450 * time.Millisecond):
					revealInitialWindow()
					flushPendingLocalShell()
				case <-shutdown:
				}
			}()
		},
		OnBeforeClose: func(ctx context.Context) bool {
			saveWindowState(resolved.Dir, ctx)
			if !forceQuit.Load() {
				if backend.GetAppPrefs().CloseToTray {
					hideMainWindow()
					return true
				}
				if sessions, err := backend.ListSessions(); err == nil && countActiveSessions(sessions) > 0 {
					nowNano := time.Now().UnixNano()
					prevNano := lastNativeQuitReqNano.Swap(nowNano)
					// Allow consecutive system close (double Alt+F4 / taskbar close within 3s)
					// to force exit even if the WebView frontend is unresponsive.
					if prevNano == 0 || time.Duration(nowNano-prevNano) > 3*time.Second {
						if windowHidden.Load() {
							showMainWindow()
						}
						runtime.EventsEmit(ctx, "app:request-quit")
						return true
					}
					initiateQuit()
					return false
				}
			}
			// Hide native window asynchronously and detach tray teardown before exit.
			closeOwnSingleInstanceWindow(instanceID)
			windowHidden.Store(true)
			hideWindowNonBlocking(ctx)
			go stopTray()
			return false
		},
		OnShutdown: func(context.Context) { closeApp() },
		Bind: []interface{}{&App{App: backend, onUIReady: func() {
			revealInitialWindow()
			flushPendingLocalShell()
		}}},
	}
	applyPlatformOptions(appOpts, appearance, appIcon, resolved)

	err = wails.Run(appOpts)
	if err != nil {
		closeApp()
		joined := errors.Join(err, shutdownErr)
		log.Printf("arcssh: runtime failure: %v", joined)
		return activeLogDir, joined
	}
	return activeLogDir, shutdownErr
}

// Wails can include serialized requests and responses in any log message.
type privateLogger struct{}

func (privateLogger) Print(string)   {}
func (privateLogger) Trace(string)   {}
func (privateLogger) Debug(string)   {}
func (privateLogger) Info(string)    {}
func (privateLogger) Warning(string) { log.Print("Wails warning (details withheld)") }
func (privateLogger) Error(string)   { log.Print("Wails error (details withheld)") }
func (privateLogger) Fatal(string) {
	err := errors.New("Wails fatal error (details withheld)")
	reportFatalStartupError(err, "")
	os.Exit(1)
}
