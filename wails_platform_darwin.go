//go:build darwin

package main

import (
	"arcssh/internal/platform"
	"arcssh/internal/version"
	"context"
	"sync/atomic"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/mac"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func isSystemLightTheme() (bool, bool) {
	return false, false
}

func applyPlatformOptions(appOpts *options.App, appearance bootAppearance, icon []byte) {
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
			Title:   "ArcSSH",
			Message: "ArcSSH " + version.Version,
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

func hideWindowNonBlocking(ctx context.Context) {
	if ctx != nil {
		runtime.WindowHide(ctx)
	}
}
