package sshclient

import (
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/google/uuid"
)

type Manager struct {
	mu        sync.Mutex
	sessions  map[string]*Session
	closed    bool
	dialing   sync.WaitGroup
	lifecycle sync.WaitGroup
	ctx       context.Context
	cancel    context.CancelFunc
	Dialer    *Dialer
	emit      func(string, any)
	shellInfo func(string, string, int64) model.ShellInfo
	baseURL   string
	token     string
}

func NewManager(dialer *Dialer, emit func(string, any), baseURL, token string, shellInfo func(string, string, int64) model.ShellInfo) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{sessions: make(map[string]*Session), ctx: ctx, cancel: cancel, Dialer: dialer, emit: emit, baseURL: baseURL, token: token, shellInfo: shellInfo}
}

type Session struct {
	mu             sync.Mutex
	info           model.SessionInfo
	prefs          model.HostPrefs
	conn           *Connection
	ctx            context.Context
	cancel         context.CancelCauseFunc
	closeOnce      sync.Once
	wg             sync.WaitGroup
	done           chan struct{}
	shells         map[string]*Shell
	sftpInit       sync.Mutex
	sftp           *fileChannel
	collector      monitor.Collector
	monitorCancel  context.CancelFunc
	monitorDone    chan struct{}
	lastSnapshot   model.MonitorSnapshot
	lastMonitorErr error
	emit           func(string, any)
	shellInfo      func(string, string, int64) model.ShellInfo
}

func (m *Manager) Connect(h model.HostConfig) (model.SessionInfo, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return model.SessionInfo{}, errors.New("SSH manager is closed")
	}
	m.dialing.Add(1)
	m.mu.Unlock()
	defer m.dialing.Done()

	id := uuid.NewString()
	m.emit("session:status", model.SessionStatus{SessionID: id, Status: "connecting"})
	info, err := m.connect(id, h)
	if err != nil {
		m.emit("session:status", model.SessionStatus{SessionID: id, Status: "error", Error: err.Error()})
	}
	return info, err
}

func (m *Manager) connect(id string, h model.HostConfig) (model.SessionInfo, error) {
	conn, err := m.Dialer.Connect(m.ctx, h, true, true)
	if err != nil {
		return model.SessionInfo{}, err
	}

	ctx, cancel := context.WithCancelCause(m.ctx)
	s := &Session{conn: conn, ctx: ctx, cancel: cancel, done: make(chan struct{}), prefs: h.Prefs, shells: make(map[string]*Shell), emit: m.emit, shellInfo: m.shellInfo}
	s.info = model.SessionInfo{
		SessionID: id, HostID: h.ID, HostName: h.Name, Host: h.Host, Port: h.Port, Username: h.Auth.Username,
		Status: "connected", WSBaseURL: m.baseURL, WSToken: m.token,
	}
	// PTY setup has a hard deadline. Identity is optional and can finish after the shell opens.
	setup, cancelSetup := context.WithTimeout(ctx, time.Duration(h.Prefs.TimeoutMs)*time.Millisecond)
	defer cancelSetup()
	stop := context.AfterFunc(setup, conn.Close)
	s.wg.Go(func() {
		lookup, cancel := context.WithTimeout(ctx, time.Duration(h.Prefs.TimeoutMs)*time.Millisecond)
		defer cancel()
		name, version, cwd, err := monitor.Identity(lookup, conn.Client)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.info.OSName, s.info.OSVersion, s.info.InitialCwd = name, version, cwd
		if err != nil {
			s.info.Error = err.Error()
		}
		for _, sh := range s.shells {
			sh.mu.Lock()
			if sh.cwd == "" {
				sh.cwd = cwd
			}
			sh.mu.Unlock()
		}
	})
	_, err = s.OpenShell()
	if !stop() && err == nil {
		err = setup.Err()
	}
	if err != nil {
		s.stop()
		return model.SessionInfo{}, err
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		s.stop()
		return model.SessionInfo{}, errors.New("SSH manager is closed")
	}
	m.sessions[id] = s
	m.lifecycle.Add(1)
	info := s.Info()
	m.mu.Unlock()
	m.emit("session:status", model.SessionStatus{SessionID: id, Status: "connected"})
	s.startTransportWatch()
	go func() {
		defer m.lifecycle.Done()
		<-s.ctx.Done()
		s.stop()
		m.mu.Lock()
		delete(m.sessions, id)
		m.mu.Unlock()
		result := model.SessionStatus{SessionID: id, Status: "disconnected"}
		if cause := context.Cause(s.ctx); !errors.Is(cause, context.Canceled) {
			result.Status, result.Error = "error", cause.Error()
		}
		m.emit("session:status", result)
		close(s.done)
	}()
	return info, nil
}

func (s *Session) startTransportWatch() {
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		err := s.conn.Client.Wait()
		if s.ctx.Err() == nil {
			if err == nil {
				err = errors.New("SSH connection closed by remote host")
			}
			s.cancel(err)
		}
	}()
	if s.prefs.KeepaliveMs > 0 {
		s.wg.Add(1)
		go s.keepalive()
	}
}

func (s *Session) stop() {
	s.closeOnce.Do(func() {
		s.cancel(context.Canceled)
		s.mu.Lock()
		if s.monitorCancel != nil {
			s.monitorCancel()
		}
		shells := s.shells
		s.shells = make(map[string]*Shell)
		files := s.sftp
		s.mu.Unlock()
		s.conn.Close()
		for _, shell := range shells {
			shell.Close()
		}
		if files != nil {
			files.remote.Close()
		}
		if files != nil {
			files.join()
		}
		s.wg.Wait()
	})
}

func (m *Manager) Shutdown() {
	m.mu.Lock()
	m.closed = true
	m.cancel()
	sessions := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		sessions = append(sessions, s)
	}
	m.mu.Unlock()
	for _, s := range sessions {
		<-s.done
	}
	m.dialing.Wait()
	m.lifecycle.Wait()
}

func (m *Manager) Session(id string) (*Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	if !ok {
		return nil, fmt.Errorf("session %q not found", id)
	}
	return s, nil
}

func (m *Manager) CloseSession(id string) error {
	s, err := m.Session(id)
	if err != nil {
		return err
	}
	s.cancel(context.Canceled)
	<-s.done
	return nil
}

func (m *Manager) List() []model.SessionInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	result := make([]model.SessionInfo, 0, len(m.sessions))
	for _, s := range m.sessions {
		result = append(result, s.Info())
	}
	return result
}

func (s *Session) Info() model.SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	info := s.info
	info.Shells = make([]model.ShellInfo, 0, len(s.shells))
	for _, shell := range s.shells {
		info.Shells = append(info.Shells, shell.Info)
	}
	return info
}

// Work registers an operation before teardown begins.
func (s *Session) Work() (context.Context, func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ctx.Err(); err != nil {
		return nil, nil, err
	}
	s.wg.Add(1)
	return s.ctx, s.wg.Done, nil
}

func (s *Session) poll(ctx context.Context) (model.MonitorSnapshot, error) {
	sampleCtx, cancel := context.WithTimeout(ctx, time.Duration(s.prefs.TimeoutMs)*time.Millisecond)
	defer cancel()
	sample, err := s.collector.Collect(sampleCtx, s.conn.Client, s.info.SessionID, s.info.Host)
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() == nil {
		if err == nil {
			s.lastSnapshot = sample
		}
		s.lastMonitorErr = err
	}
	return sample, err
}

func (s *Session) Snapshot() (model.MonitorSnapshot, error) {
	ctx, done, err := s.Work()
	if err != nil {
		return model.MonitorSnapshot{}, err
	}
	defer done()
	s.mu.Lock()
	snapshot, lastErr := s.lastSnapshot, s.lastMonitorErr
	running := s.monitorCancel != nil
	s.mu.Unlock()
	if running && (snapshot.Timestamp != 0 || lastErr != nil) {
		return snapshot, lastErr
	}
	return s.poll(ctx)
}

func (s *Session) StartMonitor(interval time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ctx.Err(); err != nil {
		return err
	}
	if s.monitorCancel != nil {
		s.monitorCancel()
	}
	if interval == 0 {
		interval = time.Duration(s.prefs.MonitorIntervalMs) * time.Millisecond
	}
	ctx, cancel := context.WithCancel(s.ctx)
	previous := s.monitorDone
	done := make(chan struct{})
	s.monitorCancel, s.monitorDone = cancel, done
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer close(done)
		if previous != nil {
			<-previous
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for ctx.Err() == nil {
			sample, err := s.poll(ctx)
			if err == nil && ctx.Err() == nil {
				s.emit("monitor:update", sample)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return nil
}

func (s *Session) StopMonitor() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.monitorCancel != nil {
		s.monitorCancel()
		s.monitorCancel = nil
	}
}
