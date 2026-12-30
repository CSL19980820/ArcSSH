//go:build !windows && !darwin

package main

import (
	"arcssh/internal/buildinfo"
	"arcssh/internal/paths"
	"arcssh/internal/platform"
	"context"
	"encoding/json"
	"os"
	"strings"
	"sync/atomic"

	"github.com/godbus/dbus/v5"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/linux"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func isProcessElevated() bool {
	return os.Geteuid() == 0
}

func wailsLinuxDBusEndpoint(instanceID string) (dbusName, dbusPath string) {
	id := "wails_app_" + strings.ReplaceAll(strings.ReplaceAll(instanceID, "-", "_"), ".", "_")
	return "org." + id + ".SingleInstance", "/org/" + id + "/SingleInstance"
}

func hasExistingSingleInstance(instanceID string) bool {
	if instanceID == "" {
		return false
	}
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return false
	}
	defer conn.Close()
	dbusName, _ := wailsLinuxDBusEndpoint(instanceID)
	var hasOwner bool
	if err := conn.BusObject().Call("org.freedesktop.DBus.NameHasOwner", 0, dbusName).Store(&hasOwner); err != nil {
		return false
	}
	return hasOwner
}

func tryForwardToExistingInstance(instanceID string, args []string, workDir string) bool {
	if instanceID == "" {
		return false
	}
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return false
	}
	defer conn.Close()
	dbusName, dbusPath := wailsLinuxDBusEndpoint(instanceID)
	var hasOwner bool
	if err := conn.BusObject().Call("org.freedesktop.DBus.NameHasOwner", 0, dbusName).Store(&hasOwner); err != nil || !hasOwner {
		return false
	}
	raw, err := json.Marshal(options.SecondInstanceData{
		Args:             args,
		WorkingDirectory: workDir,
	})
	if err != nil {
		return false
	}
	return conn.Object(dbusName, dbus.ObjectPath(dbusPath)).Call(dbusName+".SendMessage", 0, string(raw)).Store() == nil
}

func closeOwnSingleInstanceWindow(string) {}

func isSystemLightTheme() (bool, bool) {
	return false, false
}

func applyPlatformOptions(appOpts *options.App, _ bootAppearance, icon []byte, _ paths.Resolution) {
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
