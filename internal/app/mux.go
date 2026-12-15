package app

import (
	"arcssh/internal/model"
	"arcssh/internal/muxsession"
	"arcssh/internal/sshclient"
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

func parseMuxKind(tool string) (muxsession.Kind, error) {
	switch strings.ToLower(strings.TrimSpace(tool)) {
	case "", "tmux":
		return muxsession.Tmux, nil
	case "zellij":
		return muxsession.Zellij, nil
	case "herdr":
		return muxsession.Herdr, nil
	default:
		return muxsession.Tmux, fmt.Errorf("不支持的终端复用器 %q", tool)
	}
}

// ListRemoteMuxSessions 枚举远端会话上已存在的 tmux / Zellij / Herdr 复用会话。
func (a *App) ListRemoteMuxSessions(sessionID string) ([]model.MuxSessionItem, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	sess, err := a.sessions.Session(sessionID)
	if err != nil {
		return nil, err
	}
	info := sess.Info()
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()

	items := make([]model.MuxSessionItem, 0)
	for _, kind := range muxsession.Kinds {
		ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
		sshSess, openErr := client.NewSession()
		if openErr != nil {
			cancel()
			continue
		}
		var outBuf bytes.Buffer
		sshSess.Stdout = &outBuf
		done := make(chan error, 1)
		go func() {
			done <- sshSess.Run(kind.ListCommand())
		}()
		var runErr error
		select {
		case runErr = <-done:
		case <-ctx.Done():
			_ = sshSess.Close()
			runErr = ctx.Err()
		}
		_ = sshSess.Close()
		cancel()
		if runErr != nil && outBuf.Len() == 0 {
			continue
		}
		listing, readErr := muxsession.ReadList(kind, outBuf.Bytes())
		if errors.Is(readErr, muxsession.ErrNotInstalled) || readErr != nil {
			continue
		}
		for _, ms := range listing.Sessions {
			state := "detached"
			if ms.Exited {
				state = "exited"
			} else if ms.Attached {
				state = "attached"
			}
			var createdMs int64
			if !ms.Created.IsZero() {
				createdMs = ms.Created.UnixMilli()
			}
			items = append(items, model.MuxSessionItem{
				SessionID:      ms.Name,
				HostID:         sessionID,
				HostName:       kind.Program(),
				Address:        fmt.Sprintf("%s:%s", kind.Program(), ms.Name),
				Username:       info.Username,
				State:          state,
				ActiveShells:   ms.Windows,
				BridgeAttached: ms.Attached,
				ConnectedAt:    createdMs,
			})
		}
	}
	return items, nil
}

// AttachRemoteMuxSession 在已有 SSH 会话上打开新终端标签并附着到指定 tmux / Zellij / Herdr 会话。
func (a *App) AttachRemoteMuxSession(sessionID, tool, name string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	sess, err := a.sessions.Session(sessionID)
	if err != nil {
		return err
	}
	kind, err := parseMuxKind(tool)
	if err != nil {
		return err
	}
	cleanName := strings.TrimSpace(name)
	if !kind.ValidNameFor(cleanName) {
		return fmt.Errorf("无效的 %s 会话名称 %q", kind.Label(), name)
	}
	attachCmd := kind.AttachCommand(cleanName)
	shellInfo, err := sess.OpenShellWithInit(
		sshclient.PTYDimensions{Cols: 80, Rows: 24},
		fmt.Sprintf("%s:%s", kind.Program(), cleanName),
		[]string{attachCmd},
	)
	if err != nil {
		return err
	}
	a.emitEvent("mux:attached", map[string]any{
		"sessionId": sessionID,
		"tool":      kind.Program(),
		"name":      cleanName,
		"shell":     shellInfo,
	})
	return nil
}
