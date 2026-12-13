package mobilecore

import "arcssh/internal/mobilebridge"

// Start launches (or returns the already running) loopback ArcSSH core server
// for mobile shells. It returns a JSON object containing {"url","port","token"}.
func Start(dataDir, masterKeyHex, assetsDir string) (string, error) {
	return mobilebridge.StartGlobal(dataDir, masterKeyHex, assetsDir)
}

// Stop gracefully shuts down the embedded loopback server and clears any
// in-memory external master key.
func Stop() error {
	return mobilebridge.StopGlobal()
}

// ActiveSessionCount returns the number of live SSH sessions maintained by the core.
func ActiveSessionCount() int {
	return mobilebridge.ActiveGlobalSessions()
}
