package main

import "arcssh/internal/app"

// App keeps the Wails binding at window.go.main.App while sharing the backend.
type App struct {
	*app.App
	onUIReady func()
}

// NotifyUIReady signals that the frontend has painted its first themed frame so the native window can reveal cleanly.
func (a *App) NotifyUIReady() {
	if a.onUIReady != nil {
		a.onUIReady()
	}
}
