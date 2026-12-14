package main

import (
	"arcssh/internal/app"
	"arcssh/internal/model"
	"arcssh/internal/paths"
	"cmp"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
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
	bg      *options.RGBA
	isLight bool
}

var bootThemes = map[string]bootAppearance{
	"obsidian":         {bg: options.NewRGB(18, 18, 18), isLight: false},
	"tokyo-night":      {bg: options.NewRGB(26, 27, 38), isLight: false},
	"catppuccin-mocha": {bg: options.NewRGB(30, 30, 46), isLight: false},
	"nord":             {bg: options.NewRGB(36, 41, 51), isLight: false},
	"rose-pine":        {bg: options.NewRGB(25, 23, 36), isLight: false},
	"gruvbox":          {bg: options.NewRGB(29, 32, 33), isLight: false},
	"one-dark":         {bg: options.NewRGB(30, 34, 42), isLight: false},
	"graphite":         {bg: options.NewRGB(15, 15, 17), isLight: false},
	"catppuccin-latte": {bg: options.NewRGB(239, 241, 245), isLight: true},
	"paper-light":      {bg: options.NewRGB(248, 248, 247), isLight: true},
	"github-light":     {bg: options.NewRGB(255, 255, 255), isLight: true},
}

func resolveBootAppearance(dataDir string) bootAppearance {
	fallback := bootThemes["obsidian"]
	if dataDir == "" {
		return fallback
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, "prefs.json"))
	if err != nil {
		return fallback
	}
	var saved struct {
		Theme string `json:"theme"`
	}
	if err := json.Unmarshal(raw, &saved); err != nil {
		return fallback
	}
	if appearance, ok := bootThemes[saved.Theme]; ok {
		return appearance
	}
	return fallback
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func buildQuickTrayHosts(hosts []model.HostSummary) []trayHostItem {
	if len(hosts) == 0 {
		return nil
	}
	sorted := slices.Clone(hosts)
	slices.SortStableFunc(sorted, func(a, b model.HostSummary) int {
		if a.Favorite != b.Favorite {
			if a.Favorite {
				return -1
			}
			return 1
		}
		if a.LastConnectedAt != b.LastConnectedAt {
			return cmp.Compare(b.LastConnectedAt, a.LastConnectedAt)
		}
		return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	limit := min(len(sorted), 8)
	items := make([]trayHostItem, 0, limit)
	for _, h := range sorted[:limit] {
		name := strings.ReplaceAll(strings.TrimSpace(h.Name), "&", "&&")
		if name == "" {
			name = h.Host
		}
		addr := fmt.Sprintf("%s:%d", h.Host, h.Port)
		prefix := ""
		if h.Favorite {
			prefix = "★ "
		}
		items = append(items, trayHostItem{
			ID:    h.ID,
			Label: fmt.Sprintf("%s%s  (%s)", prefix, name, addr),
		})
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

func run() error {
	resolved, err := paths.ResolveDataDir()
	if err != nil {
		return fmt.Errorf("resolve ArcSSH data directory: %w", err)
	}

	var runtimeCtx atomic.Pointer[context.Context]
	var forceQuit atomic.Bool
	var windowHidden atomic.Bool
	var lastNativeQuitReqNano atomic.Int64
	var trayPtr atomic.Pointer[systemTray]
	var started, stopped, quitOnce sync.Once
	ready, shutdown := make(chan struct{}), make(chan struct{})

	var backend *app.App

	stopTray := func() {
		if t := trayPtr.Swap(nil); t != nil {
			t.Close()
		}
	}

	refreshTrayTooltip := func() {
		t := trayPtr.Load()
		if t == nil || backend == nil {
			return
		}
		sessions, err := backend.ListSessions()
		if err != nil {
			return
		}
		active := countActiveSessions(sessions)
		if active > 0 {
			t.UpdateTooltip(fmt.Sprintf("ArcSSH — %d 个活跃会话", active))
		} else {
			t.UpdateTooltip("ArcSSH")
		}
	}

	showMainWindow := func() {
		if ctx := runtimeCtx.Load(); ctx != nil {
			windowHidden.Store(false)
			runtime.WindowUnminimise(*ctx)
			runtime.WindowShow(*ctx)
		}
	}

	hideMainWindow := func() {
		if ctx := runtimeCtx.Load(); ctx != nil {
			windowHidden.Store(true)
			hideWindowNonBlocking(*ctx)
		}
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

	backend, err = app.New(resolved.Dir, app.EmitterFunc(func(name string, value any) {
		if ctx := runtimeCtx.Load(); ctx != nil {
			runtime.EventsEmit(*ctx, name, value)
		}
		if name == "session:status" || name == "session:closed" {
			go refreshTrayTooltip()
		}
	}), app.Dialogs{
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
	})
	if err != nil {
		return fmt.Errorf("initialize ArcSSH: %w", err)
	}
	registerPlatformAttention(&runtimeCtx)

	emitTrayAction := func(action string) {
		showMainWindow()
		if ctx := runtimeCtx.Load(); ctx != nil {
			runtime.EventsEmit(*ctx, "tray:action", action)
		}
	}

	appearance := resolveBootAppearance(resolved.Dir)
	appOpts := &options.App{
		Title:              "ArcSSH",
		Width:              1280,
		Height:             800,
		MinWidth:           800,
		MinHeight:          550,
		CSSDragProperty:    "--wails-draggable",
		CSSDragValue:       "drag",
		DragAndDrop:        &options.DragAndDrop{EnableFileDrop: true, DisableWebViewDrop: false, CSSDropProperty: "--wails-drop-target", CSSDropValue: "drop"},
		BackgroundColour:   appearance.bg,
		AssetServer:        &assetserver.Options{Assets: assets},
		Logger:             privateLogger{},
		LogLevel:           logger.WARNING,
		LogLevelProduction: logger.WARNING,
		SingleInstanceLock: &options.SingleInstanceLock{
			UniqueId: paths.SingleInstanceID(resolved.Dir),
			OnSecondInstanceLaunch: func(options.SecondInstanceData) {
				showMainWindow()
			},
		},
		OnStartup: func(ctx context.Context) {
			started.Do(func() {
				runtimeCtx.Store(&ctx)
				close(ready)
				tray := startSystemTray(trayIconICO, trayCallbacks{
					Snapshot: func() traySnapshot {
						payload, _ := backend.ListHosts()
						sessions, _ := backend.ListSessions()
						return traySnapshot{
							WindowHidden: windowHidden.Load(),
							ActiveCount:  countActiveSessions(sessions),
							CloseToTray:  payload.Prefs.CloseToTray,
							QuickHosts:   buildQuickTrayHosts(payload.Hosts),
						}
					},
					ShowWindow:     showMainWindow,
					HideWindow:     hideMainWindow,
					QuickConnect:   func() { emitTrayAction("quick-connect") },
					CommandPalette: func() { emitTrayAction("command-palette") },
					NewHost:        func() { emitTrayAction("new-host") },
					ConnectHost: func(hostID string) {
						showMainWindow()
						if c := runtimeCtx.Load(); c != nil {
							runtime.EventsEmit(*c, "tray:connect-host", hostID)
						}
					},
					DisconnectAll: func() {
						_ = backend.CloseAllSessions()
						refreshTrayTooltip()
					},
					OpenSettings: func() { emitTrayAction("settings") },
					OpenDataDir:  func() { _ = backend.OpenDataDir() },
					ToggleCloseTray: func() {
						prefs := backend.GetAppPrefs()
						prefs.CloseToTray = !prefs.CloseToTray
						if err := backend.SaveAppPrefs(prefs); err == nil {
							if c := runtimeCtx.Load(); c != nil {
								runtime.EventsEmit(*c, "app:prefs-updated", prefs)
							}
						}
					},
					Quit: initiateQuit,
				})
				trayPtr.Store(tray)
			})
		},
		OnBeforeClose: func(ctx context.Context) bool {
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
			windowHidden.Store(true)
			hideWindowNonBlocking(ctx)
			go stopTray()
			return false
		},
		OnShutdown: func(context.Context) { closeApp() },
		Bind:       []interface{}{&App{App: backend}},
	}
	applyPlatformOptions(appOpts, appearance, appIcon)

	err = wails.Run(appOpts)
	if err != nil {
		closeApp()
		return errors.Join(err, shutdownErr)
	}
	return shutdownErr
}

// Wails can include serialized requests and responses in any log message.
type privateLogger struct{}

func (privateLogger) Print(string)   {}
func (privateLogger) Trace(string)   {}
func (privateLogger) Debug(string)   {}
func (privateLogger) Info(string)    {}
func (privateLogger) Warning(string) { log.Print("Wails warning (details withheld)") }
func (privateLogger) Error(string)   { log.Print("Wails error (details withheld)") }
func (privateLogger) Fatal(string)   { log.Fatal("Wails fatal error (details withheld)") }
