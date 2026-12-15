package app

import (
	"arcssh/internal/localpty"
	"arcssh/internal/model"
	"arcssh/internal/ws"
	"errors"
	"strings"
	"sync"
)

var (
	localPTYMu   sync.Mutex
	localPTYByAp = make(map[*App]*localpty.Manager)
)

func (a *App) localPTYManager() *localpty.Manager {
	localPTYMu.Lock()
	defer localPTYMu.Unlock()
	if mgr, ok := localPTYByAp[a]; ok {
		return mgr
	}
	mgr := localpty.NewManager()
	localPTYByAp[a] = mgr
	if a.ws != nil {
		a.ws.AttachExtra = func(sessionID, shellID string) (ws.StreamEndpoint, func(), error) {
			sess, rel, err := mgr.Attach(sessionID, shellID)
			if err != nil {
				return ws.StreamEndpoint{}, nil, err
			}
			return ws.StreamEndpoint{
				Ctx:        sess.Context(),
				Input:      sess.Input,
				Output:     sess.Output,
				AwaitReady: sess.AwaitReady,
				Resize:     sess.Resize,
				Exit:       sess.Exit,
				Close:      sess.Close,
			}, rel, nil
		}
	}
	return mgr
}

// InitTerminalExtensions initializes local PTY + session log hooks on an App instance.
// Intended to be called once by integrator during App startup in app.go.
func (a *App) InitTerminalExtensions() {
	_ = a.localPTYManager()
	_ = a.sessionLogManager()
	a.configureTerminalHooks()
}

// ShutdownTerminalExtensions gracefully stops local PTYs and flushes active session logs.
// Intended to be called by integrator during App Shutdown in app.go.
func (a *App) ShutdownTerminalExtensions() {
	a.stopAllStreamMonitors()
	a.shutdownFidoState()
	a.shutdownTerminalHooks()
	a.shutdownCmdHist()
	a.releaseDiagLog()
	a.releaseUpdaterState()
	localPTYMu.Lock()
	mgr := localPTYByAp[a]
	delete(localPTYByAp, a)
	localPTYMu.Unlock()
	if mgr != nil {
		mgr.Shutdown()
	}
	a.shutdownSessionLog()
}

// ListLocalShells discovers installed local shells (PowerShell 7/5.1, CMD, Git Bash, WSL, Zsh/Bash/Fish/Nushell).
func (a *App) ListLocalShells() ([]model.LocalShellProfile, error) {
	discovered := localpty.DiscoverShells()
	out := make([]model.LocalShellProfile, 0, len(discovered))
	for _, p := range discovered {
		out = append(out, model.LocalShellProfile{
			ID:        p.ID,
			Name:      p.Name,
			Path:      p.Path,
			Args:      append([]string(nil), p.Args...),
			Icon:      p.Icon,
			IsDefault: p.IsDefault,
		})
	}
	return out, nil
}

// OpenLocalTerminal spawns a native local PTY session and binds it into the existing WS binary PTY server.
func (a *App) OpenLocalTerminal(profileID, cwd string, cols, rows int) (model.SessionInfo, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.SessionInfo{}, err
	}
	if a.ws == nil {
		return model.SessionInfo{}, errors.New("terminal WebSocket server is not initialized")
	}
	mgr := a.localPTYManager()
	logMgr := a.sessionLogManager()

	var logWriter interface {
		WriteChunk([]byte)
		Close()
	}
	var onOutput func([]byte)
	var onClose func()
	if logMgr != nil {
		hostTag := strings.TrimSpace(profileID)
		if hostTag == "" {
			hostTag = "local"
		}
		if w, err := logMgr.OpenWriter("local:"+hostTag, "Local-"+hostTag, "", nil); err == nil && w != nil {
			logWriter = w
			onOutput = w.WriteChunk
			onClose = w.Close
		}
	}

	sess, err := mgr.Open(localpty.OpenOptions{
		ProfileID: profileID,
		Cwd:       NormalizeOpenDirArg(cwd),
		Cols:      cols,
		Rows:      rows,
		OnOutput:  onOutput,
		OnClose:   onClose,
	})
	if err != nil {
		if logWriter != nil {
			logWriter.Close()
		}
		return model.SessionInfo{}, err
	}

	shellInfo := a.ws.ShellInfo(sess.SessionID, sess.ShellID, sess.CreatedAt)
	shellInfo.Title = sess.Profile.Name
	shellInfo.Cwd = sess.Cwd

	return model.SessionInfo{
		SessionID:  sess.SessionID,
		HostID:     "local:" + sess.Profile.ID,
		HostName:   sess.Profile.Name,
		Host:       "localhost",
		Port:       0,
		Username:   "local",
		Status:     "connected",
		OSName:     sess.Profile.Icon,
		InitialCwd: sess.Cwd,
		IsLocal:    true,
		LocalShell: sess.Profile.Name,
		Shells:     []model.ShellInfo{shellInfo},
		WSBaseURL:  a.ws.BaseURL,
		WSToken:    a.ws.Token,
	}, nil
}

// CloseLocalTerminal terminates a live local PTY session.
func (a *App) CloseLocalTerminal(sessionID string) error {
	localPTYMu.Lock()
	mgr := localPTYByAp[a]
	localPTYMu.Unlock()
	if mgr == nil {
		return nil
	}
	return mgr.CloseSession(sessionID)
}
