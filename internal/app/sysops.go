package app

import (
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"context"
	"errors"
	"time"

	"golang.org/x/crypto/ssh"
)

func (a *App) sessionClientAndHost(sessionID string) (*ssh.Client, model.HostConfig, func(), error) {
	if err := a.guardAppLock(); err != nil {
		return nil, model.HostConfig{}, nil, err
	}
	sess, err := a.sessions.Session(sessionID)
	if err != nil {
		return nil, model.HostConfig{}, nil, err
	}
	info := sess.Info()
	if info.HostID == "" {
		return nil, model.HostConfig{}, nil, errors.New("当前会话未关联主机配置")
	}
	host, err := a.store.GetHostForEdit(info.HostID)
	if err != nil {
		// Fallback for ephemeral quick-connect hosts
		a.ephemeralMu.Lock()
		eph, ok := a.ephemeralHosts[info.HostID]
		a.ephemeralMu.Unlock()
		if !ok {
			return nil, model.HostConfig{}, nil, err
		}
		host = eph
	}
	client, release, ok := a.sessions.HostClient(info.HostID)
	if !ok {
		return nil, model.HostConfig{}, nil, errors.New("会话 SSH 传输连接不可用")
	}
	return client, host, release, nil
}

func (a *App) ListSessionProcesses(sessionID string, limit int) ([]monitor.SysProcess, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.ListProcesses(ctx, client, limit)
}

func (a *App) SignalSessionProcess(sessionID string, pid int, signal string, confirmProduction bool) error {
	client, host, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	return monitor.SignalProcess(ctx, client, host, pid, signal, confirmProduction)
}

func (a *App) ListSessionListeningPorts(sessionID string) ([]monitor.ListeningPort, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.ListListeningPorts(ctx, client)
}

func (a *App) ListSessionSystemdUnits(sessionID string) ([]monitor.SystemdUnit, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.ListSystemdUnits(ctx, client)
}

func (a *App) ControlSessionSystemdUnit(sessionID, unit, action string, confirmProduction bool) error {
	client, host, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
	defer cancel()
	return monitor.ControlSystemdUnit(ctx, client, host, unit, action, confirmProduction)
}

func (a *App) ListSessionContainers(sessionID string) ([]monitor.ContainerInfo, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.ListContainers(ctx, client)
}

func (a *App) ControlSessionContainer(sessionID, runtimeName, containerID, action string, confirmProduction bool) error {
	client, host, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
	defer cancel()
	return monitor.ControlContainer(ctx, client, host, runtimeName, containerID, action, confirmProduction)
}

func (a *App) FetchSessionContainerLogs(sessionID, runtimeName, containerID string, tailLines int) (string, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return "", err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.FetchContainerLogs(ctx, client, runtimeName, containerID, tailLines)
}
