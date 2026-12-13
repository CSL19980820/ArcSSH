package mobilebridge

import (
	"arcssh/internal/crypto"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"strings"
	"sync"
	"time"
)

var (
	globalMu     sync.Mutex
	globalServer *Server
)

type StartResult struct {
	URL   string `json:"url"`
	Port  int    `json:"port"`
	Token string `json:"token"`
}

// StartGlobal launches (or reuses) the singleton embedded loopback server for
// mobile shells and returns its bootstrap JSON payload {"url","port","token"}.
func StartGlobal(dataDir, masterKeyHex, assetsDir string) (string, error) {
	globalMu.Lock()
	defer globalMu.Unlock()

	if globalServer != nil {
		return marshalStartResult(globalServer)
	}
	dataDir = strings.TrimSpace(dataDir)
	if dataDir == "" {
		return "", errors.New("dataDir is required")
	}
	if keyHex := strings.TrimSpace(masterKeyHex); keyHex != "" {
		key, err := hex.DecodeString(keyHex)
		if err != nil {
			return "", errors.New("invalid masterKeyHex")
		}
		defer clear(key)
		if err := crypto.SetExternalMasterKey(key); err != nil {
			return "", err
		}
	}
	crypto.SetDataDir(dataDir)

	var assetsFS fs.FS
	if dir := strings.TrimSpace(assetsDir); dir != "" {
		assetsFS = os.DirFS(dir)
	}

	srv, err := Start(Options{
		DataDir: dataDir,
		Assets:  assetsFS,
	})
	if err != nil {
		return "", err
	}
	globalServer = srv
	return marshalStartResult(srv)
}

func marshalStartResult(srv *Server) (string, error) {
	b, err := json.Marshal(StartResult{
		URL:   srv.BootURL(),
		Port:  srv.Port(),
		Token: srv.Token(),
	})
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// StopGlobal gracefully shuts down the singleton mobile server and clears any
// injected master key from memory.
func StopGlobal() error {
	globalMu.Lock()
	srv := globalServer
	globalServer = nil
	globalMu.Unlock()

	var closeErr error
	if srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		closeErr = srv.Close(ctx)
	}
	clearErr := crypto.SetExternalMasterKey(nil)
	return errors.Join(closeErr, clearErr)
}

// ActiveGlobalSessions returns the number of active SSH sessions on the
// singleton mobile server.
func ActiveGlobalSessions() int {
	globalMu.Lock()
	srv := globalServer
	globalMu.Unlock()
	if srv == nil {
		return 0
	}
	return srv.ActiveSessionCount()
}
