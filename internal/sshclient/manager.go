package sshclient

import (
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

var errSessionReplaced = errors.New("session replaced")

type authPromptResp struct {
	answers  []string
	accepted bool
}

type SessionLogSink interface {
	WriteChunk(data []byte)
	Close()
}

type Manager struct {
	mu                 sync.Mutex
	sessions           map[string]*Session
	closed             bool
	dialing            sync.WaitGroup
	lifecycle          sync.WaitGroup
	ctx                context.Context
	cancel             context.CancelFunc
	Dialer             *Dialer
	LogSinkFactory     func(hostID, hostName, sessionID string, knownSecrets []string) SessionLogSink
	ShellHooks         ShellHooks
	emit               func(string, any)
	shellInfo          func(string, string, int64) model.ShellInfo
	baseURL            string
	token              string
	authMu             sync.Mutex
	pendingAuthPrompts map[string]chan authPromptResp
	probes             probePool
}

func NewManager(dialer *Dialer, emit func(string, any), baseURL, token string, shellInfo func(string, string, int64) model.ShellInfo) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	m := &Manager{
		sessions:           make(map[string]*Session),
		ctx:                ctx,
		cancel:             cancel,
		Dialer:             dialer,
		emit:               emit,
		baseURL:            baseURL,
		token:              token,
		shellInfo:          shellInfo,
		pendingAuthPrompts: make(map[string]chan authPromptResp),
	}
	if dialer != nil {
		if dialer.PromptAuth == nil {
			dialer.PromptAuth = m.promptAuth
		}
		if dialer.OnHopProgress == nil && emit != nil {
			dialer.OnHopProgress = func(progress HopProgress) {
				emit("session:hop", progress)
			}
		}
	}
	return m
}

func (m *Manager) promptAuth(ctx context.Context, ch model.AuthPromptChallenge) ([]string, bool, error) {
	if ch.ChallengeID == "" {
		ch.ChallengeID = uuid.NewString()
	}
	reply := make(chan authPromptResp, 1)
	m.authMu.Lock()
	if m.ctx.Err() != nil {
		m.authMu.Unlock()
		return nil, false, errors.New("SSH manager is closed")
	}
	m.pendingAuthPrompts[ch.ChallengeID] = reply
	m.authMu.Unlock()
	defer func() {
		m.authMu.Lock()
		delete(m.pendingAuthPrompts, ch.ChallengeID)
		m.authMu.Unlock()
	}()

	m.emit("auth:prompt", ch)

	timer := time.NewTimer(authPromptTimeout)
	defer timer.Stop()
	select {
	case resp := <-reply:
		return resp.answers, resp.accepted, nil
	case <-ctx.Done():
		return nil, false, ctx.Err()
	case <-m.ctx.Done():
		return nil, false, errors.New("SSH manager is closed")
	case <-timer.C:
		return nil, false, errors.New("SSH authentication prompt timed out")
	}
}

func (m *Manager) RespondAuthPrompt(challengeID string, answers []string, accept bool) error {
	m.authMu.Lock()
	reply, ok := m.pendingAuthPrompts[challengeID]
	if ok {
		delete(m.pendingAuthPrompts, challengeID)
	}
	m.authMu.Unlock()
	if !ok {
		return fmt.Errorf("authentication prompt %q expired or already answered", challengeID)
	}
	reply <- authPromptResp{answers: answers, accepted: accept}
	return nil
}

type pollCall struct {
	done         chan struct{}
	includeProcs bool
	sample       model.MonitorSnapshot
	err          error
}

type Session struct {
	mu                  sync.Mutex
	info                model.SessionInfo
	prefs               model.HostPrefs
	conn                *Connection
	ctx                 context.Context
	cancel              context.CancelCauseFunc
	closeOnce           sync.Once
	wg                  sync.WaitGroup
	done                chan struct{}
	shells              map[string]*Shell
	sftpInit            sync.Mutex
	sftp                *fileChannel
	sftpFast            atomic.Pointer[fileChannel]
	homeDir             string
	collector           monitor.Collector
	monitorCancel       context.CancelFunc
	monitorDone         chan struct{}
	monitorIncludeProcs bool
	pollInFlight        *pollCall
	lastSnapshot        model.MonitorSnapshot
	lastSnapshotProcs   bool
	lastMonitorErr      error
	emit                func(string, any)
	shellInfo           func(string, string, int64) model.ShellInfo
	logSinkFactory      func(hostID, hostName, sessionID string, knownSecrets []string) SessionLogSink
	hooks               ShellHooks
	knownSecrets        []string
}

func (m *Manager) Connect(h model.HostConfig) (model.SessionInfo, error) {
	return m.ConnectWithSize(h, defaultPTYCols, defaultPTYRows)
}

func (m *Manager) ConnectWithSize(h model.HostConfig, cols, rows int) (model.SessionInfo, error) {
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
	info, err := m.connect(id, h, cols, rows)
	if err != nil {
		m.emit("session:status", model.SessionStatus{SessionID: id, Status: "error", Error: err.Error()})
	}
	return info, err
}

func (m *Manager) OpenShellWithSize(sessionID string, cols, rows int) (model.ShellInfo, error) {
	s, err := m.Session(sessionID)
	if err != nil {
		return model.ShellInfo{}, err
	}
	return s.OpenShellWithSize(cols, rows)
}

func (m *Manager) OpenShellWithDimensions(sessionID string, dim PTYDimensions) (model.ShellInfo, error) {
	s, err := m.Session(sessionID)
	if err != nil {
		return model.ShellInfo{}, err
	}
	return s.OpenShellWithDimensions(dim)
}

// ReconnectSession rebuilds the SSH transport and initial PTY in place while
// preserving sessionID in the manager table.
func (m *Manager) ReconnectSession(sessionID string, h model.HostConfig, cols, rows int) (model.SessionInfo, error) {
	if sessionID == "" {
		return model.SessionInfo{}, errors.New("session ID is required")
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return model.SessionInfo{}, errors.New("SSH manager is closed")
	}
	old := m.sessions[sessionID]
	if old != nil {
		delete(m.sessions, sessionID)
		m.lifecycle.Add(1)
	}
	m.dialing.Add(1)
	m.mu.Unlock()
	defer m.dialing.Done()

	m.emit("session:status", model.SessionStatus{SessionID: sessionID, Status: "connecting"})
	if old != nil {
		old.cancel(errSessionReplaced)
		go func() {
			defer m.lifecycle.Done()
			old.stop()
		}()
	}

	info, err := m.connect(sessionID, h, cols, rows)
	if err != nil {
		m.emit("session:status", model.SessionStatus{SessionID: sessionID, Status: "error", Error: err.Error()})
		return model.SessionInfo{}, err
	}
	return info, nil
}

func (m *Manager) connect(id string, h model.HostConfig, cols, rows int) (model.SessionInfo, error) {
	conn, err := m.Dialer.Connect(m.ctx, h, true, true)
	if err != nil {
		return model.SessionInfo{}, err
	}

	conn.MarkShared()
	ctx, cancel := context.WithCancelCause(m.ctx)
	var secrets []string
	if h.Auth.Password != "" {
		secrets = append(secrets, h.Auth.Password)
	}
	if h.Auth.Passphrase != "" {
		secrets = append(secrets, h.Auth.Passphrase)
	}
	s := &Session{
		conn:           conn,
		ctx:            ctx,
		cancel:         cancel,
		done:           make(chan struct{}),
		prefs:          h.Prefs,
		shells:         make(map[string]*Shell),
		emit:           m.emit,
		shellInfo:      m.shellInfo,
		logSinkFactory: m.LogSinkFactory,
		hooks:          m.ShellHooks,
		knownSecrets:   secrets,
	}
	s.info = model.SessionInfo{
		SessionID: id, HostID: h.ID, HostName: h.Name, Host: h.Host, Port: h.Port, Username: h.Auth.Username,
		Status: "connected", WSBaseURL: m.baseURL, WSToken: m.token,
	}
	// PTY setup has a hard deadline. Identity is optional and can finish after the shell opens.
	setup, cancelSetup := context.WithTimeout(ctx, time.Duration(h.Prefs.TimeoutMs)*time.Millisecond)
	defer cancelSetup()
	stop := context.AfterFunc(setup, conn.Close)
	identityDone := make(chan struct{})
	if conn.InteractiveOnlySession() {
		close(identityDone)
	} else {
		s.wg.Go(func() {
			defer close(identityDone)
			lookup, cancel := context.WithTimeout(ctx, time.Duration(h.Prefs.TimeoutMs)*time.Millisecond)
			defer cancel()
			conn.beginProbeCommand()
			name, version, cwd, err := monitor.Identity(lookup, conn.Client)
			failure, answered := probeOutcome(lookup, conn.ctx, err)
			conn.endProbeCommand(failure, answered)
			s.mu.Lock()
			s.info.OSName, s.info.OSVersion = name, version
			if err != nil {
				s.info.Error = err.Error()
			}
			s.mu.Unlock()
			cwd = monitor.NormalizeRemotePath(cwd)
			if strings.HasPrefix(cwd, "/") {
				s.applyHomeDir(cwd)
				return
			}
			// Fallback to SFTP Getwd() when exec identity is unavailable or omits pwd.
			if files, sftpErr := s.SFTP(); sftpErr == nil {
				wd, wdErr := files.Getwd()
				if wdErr != nil && ctx.Err() == nil && isStaleSFTPChannelErr(wdErr) {
					s.ResetSFTP(files)
					if fresh, reopenErr := s.SFTP(); reopenErr == nil {
						wd, wdErr = fresh.Getwd()
					}
				}
				if wdErr == nil {
					wd = monitor.NormalizeRemotePath(wd)
					if strings.HasPrefix(wd, "/") {
						s.applyHomeDir(wd)
					}
				}
			}
		})
	}
	_, err = s.OpenShellWithSize(cols, rows)
	if !stop() && err == nil {
		err = setup.Err()
	}
	if err != nil {
		s.stop()
		return model.SessionInfo{}, err
	}
	// Give fast hosts a brief window so initialCwd/homeDir lands in ConnectHost's first response;
	// slower hosts push shell:cwd asynchronously once identity finishes.
	select {
	case <-identityDone:
	case <-time.After(25 * time.Millisecond):
	case <-ctx.Done():
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		s.stop()
		return model.SessionInfo{}, errors.New("SSH manager is closed")
	}
	var displaced *Session
	if prev, ok := m.sessions[id]; ok && prev != s {
		displaced = prev
	}
	m.sessions[id] = s
	m.lifecycle.Add(1)
	info := s.Info()
	m.mu.Unlock()
	if displaced != nil {
		displaced.cancel(errSessionReplaced)
	}
	m.emit("session:status", model.SessionStatus{SessionID: id, Status: "connected"})
	s.startTransportWatch()
	if !h.SudoSftp && !conn.InteractiveOnlySession() {
		s.wg.Go(func() {
			if s.ctx.Err() != nil {
				return
			}
			_, _ = s.SFTP()
		})
	}
	go func() {
		defer m.lifecycle.Done()
		<-s.ctx.Done()
		s.stop()
		m.mu.Lock()
		if m.sessions[id] == s {
			delete(m.sessions, id)
		}
		m.mu.Unlock()
		cause := context.Cause(s.ctx)
		if !errors.Is(cause, errSessionReplaced) {
			result := model.SessionStatus{SessionID: id, Status: "disconnected"}
			if !errors.Is(cause, context.Canceled) {
				result.Status, result.Error = "error", cause.Error()
			}
			m.emit("session:status", result)
		}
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
			if s.conn.SettleProbeRefusal(auxiliaryProbeSettle) {
				s.conn.interactiveOnly.Store(true)
				if err == nil {
					err = ErrCommandRefused
				} else {
					err = fmt.Errorf("%w: %v", ErrCommandRefused, err)
				}
			} else if err == nil {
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
		s.sftp = nil
		s.sftpFast.Store(nil)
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
		clear(s.knownSecrets)
		s.knownSecrets = nil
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
	m.authMu.Lock()
	for id, reply := range m.pendingAuthPrompts {
		select {
		case reply <- authPromptResp{accepted: false}:
		default:
		}
		delete(m.pendingAuthPrompts, id)
	}
	m.authMu.Unlock()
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

// Conn returns the underlying SSH Connection owned by this Session.
func (s *Session) Conn() *Connection {
	if s == nil {
		return nil
	}
	return s.conn
}

// SetShellHooks configures Wave 2 output/input/codec wrappers for future
// shells opened on this session.
func (s *Session) SetShellHooks(hooks ShellHooks) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.hooks = hooks
	s.mu.Unlock()
}

// CloseSession detaches the session immediately and drains teardown on the
// session's lifecycle goroutine (tracked by Manager.lifecycle for Shutdown).
func (m *Manager) CloseSession(id string) error {
	m.mu.Lock()
	s, ok := m.sessions[id]
	if !ok {
		m.mu.Unlock()
		return fmt.Errorf("session %q not found", id)
	}
	delete(m.sessions, id)
	m.mu.Unlock()
	s.cancel(context.Canceled)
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

func (m *Manager) SetMonitorMode(sessionID string, intervalMs int, includeProcs bool) error {
	if intervalMs < 0 {
		return errors.New("invalid monitor interval")
	}
	s, err := m.Session(sessionID)
	if err != nil {
		return err
	}
	return s.SetMonitorMode(time.Duration(intervalMs)*time.Millisecond, includeProcs)
}

func (s *Session) emitCwd(shellID, cwd string) {
	if cwd == "" {
		return
	}
	s.emit("shell:cwd", model.ShellCwdEvent{
		SessionID: s.info.SessionID,
		ShellID:   shellID,
		Cwd:       cwd,
	})
}

func (s *Session) applyHomeDir(home string) {
	home = monitor.NormalizeRemotePath(home)
	if home == "" || !strings.HasPrefix(home, "/") {
		return
	}
	s.mu.Lock()
	if s.homeDir == "" {
		s.homeDir = home
	}
	if s.info.InitialCwd == "" {
		s.info.InitialCwd = home
	}
	shells := make([]*Shell, 0, len(s.shells))
	for _, sh := range s.shells {
		shells = append(shells, sh)
	}
	s.mu.Unlock()

	for _, sh := range shells {
		if assignedInitial := sh.setHomeDir(home); assignedInitial && sh.outPipe != nil {
			sh.outPipe.emitInitialCwd(home)
		}
	}
}

func (s *Session) Info() model.SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	info := s.info
	info.Shells = make([]model.ShellInfo, 0, len(s.shells))
	for _, shell := range s.shells {
		shell.mu.Lock()
		shInfo := shell.Info
		if shell.cwd != "" {
			shInfo.Cwd = shell.cwd
		}
		shell.mu.Unlock()
		info.Shells = append(info.Shells, shInfo)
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

func (s *Session) poll(ctx context.Context, includeProcs bool) (model.MonitorSnapshot, error) {
	for {
		s.mu.Lock()
		inFlight := s.pollInFlight
		if inFlight != nil {
			matches := !includeProcs || inFlight.includeProcs
			s.mu.Unlock()
			select {
			case <-inFlight.done:
				if matches {
					return inFlight.sample, inFlight.err
				}
				continue
			case <-ctx.Done():
				return model.MonitorSnapshot{}, ctx.Err()
			}
		}
		call := &pollCall{done: make(chan struct{}), includeProcs: includeProcs}
		s.pollInFlight = call
		s.mu.Unlock()

		sampleCtx, cancel := context.WithTimeout(ctx, time.Duration(s.prefs.TimeoutMs)*time.Millisecond)
		var (
			sample model.MonitorSnapshot
			err    error
		)
		if s.conn != nil && s.conn.InteractiveOnlySession() {
			err = ErrCommandRefused
		} else {
			if s.conn != nil {
				s.conn.beginProbeCommand()
			}
			sample, err = s.collector.CollectWithOptions(sampleCtx, s.conn.Client, s.info.SessionID, s.info.Host, monitor.CollectOptions{
				IncludeProcs: includeProcs,
			})
			if s.conn != nil {
				failure, answered := probeOutcome(sampleCtx, s.conn.ctx, err)
				s.conn.endProbeCommand(failure, answered)
			}
		}
		cancel()

		s.mu.Lock()
		call.sample, call.err = sample, err
		if s.pollInFlight == call {
			s.pollInFlight = nil
		}
		if ctx.Err() == nil {
			if err == nil {
				s.lastSnapshot = sample
				s.lastSnapshotProcs = includeProcs
			}
			s.lastMonitorErr = err
		}
		s.mu.Unlock()
		close(call.done)
		return sample, err
	}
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
	includeProcs := s.monitorIncludeProcs
	hasProcs := s.lastSnapshotProcs
	inFlight := s.pollInFlight
	s.mu.Unlock()
	if running && (!includeProcs || hasProcs) && (snapshot.Timestamp != 0 || lastErr != nil) {
		return snapshot, lastErr
	}
	if inFlight != nil && (!includeProcs || inFlight.includeProcs) {
		select {
		case <-inFlight.done:
			return inFlight.sample, inFlight.err
		case <-ctx.Done():
			return model.MonitorSnapshot{}, ctx.Err()
		}
	}
	return s.poll(ctx, includeProcs)
}

func (s *Session) StartMonitor(interval time.Duration) error {
	return s.SetMonitorMode(interval, false)
}

func (s *Session) SetMonitorMode(interval time.Duration, includeProcs bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ctx.Err(); err != nil {
		return err
	}
	if s.monitorCancel != nil {
		s.monitorCancel()
	}
	if interval <= 0 {
		interval = time.Duration(s.prefs.MonitorIntervalMs) * time.Millisecond
		if interval <= 0 {
			interval = 2 * time.Second
		}
	}
	ctx, cancel := context.WithCancel(s.ctx)
	previous := s.monitorDone
	done := make(chan struct{})
	if includeProcs && !s.monitorIncludeProcs {
		s.lastSnapshotProcs = false
		s.lastMonitorErr = nil
	}
	s.monitorCancel, s.monitorDone = cancel, done
	s.monitorIncludeProcs = includeProcs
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
			sample, err := s.poll(ctx, includeProcs)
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
