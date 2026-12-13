package main

import (
	"arcssh/internal/app"
	"arcssh/internal/paths"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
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

type bootAppearance struct {
	bg      *options.RGBA
	isLight bool
}

var bootThemes = map[string]bootAppearance{
	"obsidian":         {bg: options.NewRGB(17, 19, 23), isLight: false},
	"tokyo-night":      {bg: options.NewRGB(26, 27, 38), isLight: false},
	"catppuccin-mocha": {bg: options.NewRGB(30, 30, 46), isLight: false},
	"nord":             {bg: options.NewRGB(36, 41, 51), isLight: false},
	"rose-pine":        {bg: options.NewRGB(25, 23, 36), isLight: false},
	"gruvbox":          {bg: options.NewRGB(29, 32, 33), isLight: false},
	"one-dark":         {bg: options.NewRGB(30, 34, 42), isLight: false},
	"graphite":         {bg: options.NewRGB(15, 15, 17), isLight: false},
	"catppuccin-latte": {bg: options.NewRGB(239, 241, 245), isLight: true},
	"paper-light":      {bg: options.NewRGB(247, 248, 250), isLight: true},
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

func run() error {
	resolved, err := paths.ResolveDataDir()
	if err != nil {
		return fmt.Errorf("resolve ArcSSH data directory: %w", err)
	}

	var runtimeCtx atomic.Pointer[context.Context]
	var forceQuit atomic.Bool
	var started, stopped sync.Once
	ready, shutdown := make(chan struct{}), make(chan struct{})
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
	backend, err := app.New(resolved.Dir, app.EmitterFunc(func(name string, value any) {
		if ctx := runtimeCtx.Load(); ctx != nil {
			runtime.EventsEmit(*ctx, name, value)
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
		ForceQuit: func() {
			forceQuit.Store(true)
			if ctx := runtimeCtx.Load(); ctx != nil {
				runtime.Quit(*ctx)
			}
		},
	})
	if err != nil {
		return fmt.Errorf("initialize ArcSSH: %w", err)
	}
	var shutdownErr error
	closeApp := func() {
		stopped.Do(func() {
			close(shutdown)
			runtimeCtx.Store(nil)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			shutdownErr = app.Shutdown(ctx, backend)
		})
	}
	registerPlatformAttention(&runtimeCtx)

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
				if ctx := runtimeCtx.Load(); ctx != nil {
					runtime.WindowUnminimise(*ctx)
					runtime.Show(*ctx)
				}
			},
		},
		OnStartup: func(ctx context.Context) {
			started.Do(func() { runtimeCtx.Store(&ctx); close(ready) })
		},
		OnBeforeClose: func(ctx context.Context) bool {
			if !forceQuit.Load() {
				if sessions, err := backend.ListSessions(); err == nil && len(sessions) > 0 {
					runtime.EventsEmit(ctx, "app:request-quit")
					return true
				}
			}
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
