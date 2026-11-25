package main

import (
	"arcssh/internal/app"
	"context"
	"embed"
	"errors"
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/logger"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

//go:embed all:frontend/dist
var assets embed.FS

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	var runtimeCtx atomic.Pointer[context.Context]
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
	backend, err := app.New("", app.EmitterFunc(func(name string, value any) {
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
	err = wails.Run(&options.App{
		Title: "ArcSSH", Width: 1280, Height: 800, MinWidth: 800, MinHeight: 550,
		Frameless: true, CSSDragProperty: "--wails-draggable", CSSDragValue: "drag",
		Windows:            &windows.Options{Theme: windows.Dark, DisableFramelessWindowDecorations: false, ResizeDebounceMS: 16},
		DragAndDrop:        &options.DragAndDrop{EnableFileDrop: true, DisableWebViewDrop: false, CSSDropProperty: "--wails-drop-target", CSSDropValue: "drop"},
		BackgroundColour:   options.NewRGB(20, 20, 20),
		AssetServer:        &assetserver.Options{Assets: assets},
		Logger:             privateLogger{},
		LogLevel:           logger.WARNING,
		LogLevelProduction: logger.WARNING,
		SingleInstanceLock: &options.SingleInstanceLock{UniqueId: "com.arcssh.desktop"},
		OnStartup: func(ctx context.Context) {
			started.Do(func() { runtimeCtx.Store(&ctx); close(ready) })
		},
		OnShutdown: func(context.Context) { closeApp() },
		Bind:       []interface{}{&App{App: backend}},
	})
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
