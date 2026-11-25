package main

import "arcssh/internal/app"

// App keeps the Wails binding at window.go.main.App while sharing the backend.
type App struct{ *app.App }
