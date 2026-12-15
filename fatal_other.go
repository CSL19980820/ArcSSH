//go:build !windows

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"time"
)

func showNativeErrorDialog(title, body string) {
	fmt.Fprintf(os.Stderr, "%s: %s\n", title, body)
	if os.Getenv("ARCSSH_HEADLESS") != "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	switch runtime.GOOS {
	case "darwin":
		script := `on run argv
display alert (item 1 of argv) message (item 2 of argv) as critical buttons {"OK"} default button "OK"
end run`
		_ = exec.CommandContext(ctx, "osascript", "-e", script, title, body).Run()
	case "linux":
		if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
			return
		}
		if path, err := exec.LookPath("zenity"); err == nil {
			_ = exec.CommandContext(ctx, path, "--error", "--no-wrap", "--title="+title, "--text="+body).Run()
			return
		}
		if path, err := exec.LookPath("kdialog"); err == nil {
			_ = exec.CommandContext(ctx, path, "--error", body, "--title", title).Run()
		}
	}
}
