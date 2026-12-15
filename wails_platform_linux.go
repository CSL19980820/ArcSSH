//go:build !windows && !darwin

package main

import (
	"arcssh/internal/platform"
	"context"
	"sync/atomic"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/linux"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func isSystemLightTheme() (bool, bool) {
	return false, false
}

func applyPlatformOptions(appOpts *options.App, _ bootAppearance, icon []byte) {
	appOpts.Frameless = false
	appOpts.Linux = &linux.Options{
		Icon:             icon,
		ProgramName:      "arcssh",
		WebviewGpuPolicy: linux.WebviewGpuPolicyOnDemand,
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
