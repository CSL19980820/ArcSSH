//go:build !windows && !darwin

package main

import (
	"arcssh/internal/buildinfo"
	"arcssh/internal/platform"
	"context"
	"os"
	"strings"
	"sync/atomic"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/linux"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func isProcessElevated() bool {
	return os.Geteuid() == 0
}

func hasExistingSingleInstance(string) bool {
	return false
}

func isSystemLightTheme() (bool, bool) {
	return false, false
}

func applyPlatformOptions(appOpts *options.App, _ bootAppearance, icon []byte) {
	appOpts.Frameless = false
	appOpts.Linux = &linux.Options{
		Icon:             icon,
		ProgramName:      strings.ToLower(buildinfo.DataName),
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

func isMainWindowForeground(ctx context.Context) bool {
	return ctx != nil && !runtime.WindowIsMinimised(ctx)
}

func focusMainWindowNative(context.Context) {}

func hideWindowNonBlocking(ctx context.Context) {
	if ctx != nil {
		runtime.WindowHide(ctx)
	}
}
