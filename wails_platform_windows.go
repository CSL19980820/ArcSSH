//go:build windows

package main

import (
	"context"
	"sync/atomic"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

func applyPlatformOptions(appOpts *options.App, appearance bootAppearance, _ []byte) {
	theme := windows.Dark
	if appearance.isLight {
		theme = windows.Light
	}
	appOpts.Frameless = true
	appOpts.Windows = &windows.Options{
		Theme:                             theme,
		DisableFramelessWindowDecorations: false,
		ResizeDebounceMS:                  6,
	}
}

// Windows uses native FlashWindowEx in internal/platform directly without stealing focus.
func registerPlatformAttention(*atomic.Pointer[context.Context]) {}
