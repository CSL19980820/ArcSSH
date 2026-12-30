//go:build darwin

package main

import (
	"arcssh/internal/buildinfo"
	"arcssh/internal/paths"
	"arcssh/internal/platform"
	"arcssh/internal/version"
	"context"
	"os"
	"sync/atomic"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/mac"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func isProcessElevated() bool {
	return os.Geteuid() == 0
}

func hasExistingSingleInstance(string) bool {
	return false
}

func tryForwardToExistingInstance(string, []string, string) bool {
	return false
}

func closeOwnSingleInstanceWindow(string) {}

func isSystemLightTheme() (bool, bool) {
	return false, false
}

func applyPlatformOptions(appOpts *options.App, appearance bootAppearance, icon []byte, _ paths.Resolution) {
	macAppearance := mac.NSAppearanceNameDarkAqua
	if appearance.isLight {
		macAppearance = mac.NSAppearanceNameAqua
	}
	appOpts.Frameless = false
	appOpts.Mac = &mac.Options{
		TitleBar:                     mac.TitleBarHiddenInset(),
		Appearance:                   macAppearance,
		DisableEscapeExitsFullscreen: true,
		About: &mac.AboutInfo{
			Title:   buildinfo.ProductName,
			Message: buildinfo.ProductName + " " + version.Version,
			Icon:    icon,
		},
	}
}

func registerPlatformAttention(runtimeCtx *atomic.Pointer[context.Context]) {
	platform.RegisterAttentionHandler(func() {
		if ctx := runtimeCtx.Load(); ctx != nil {
			runtime.Show(*ctx)
		}
	})
}

func isMainWindowForeground(ctx context.Context) bool {
	return ctx != nil && !runtime.WindowIsMinimised(ctx)
}

func focusMainWindowNative(ctx context.Context) {
	if ctx != nil {
		runtime.Show(ctx)
	}
}

func hideWindowNonBlocking(ctx context.Context) {
	if ctx != nil {
		runtime.WindowHide(ctx)
	}
}
