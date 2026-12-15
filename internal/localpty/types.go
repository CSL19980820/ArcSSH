package localpty

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	defaultCols = 80
	defaultRows = 24
)

// ShellProfile describes an auto-discovered or user-selected local shell.
type ShellProfile struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Path      string   `json:"path"`
	Args      []string `json:"args,omitempty"`
	Icon      string   `json:"icon,omitempty"`
	IsDefault bool     `json:"isDefault,omitempty"`
}

// OpenOptions customizes a newly spawned local terminal session.
type OpenOptions struct {
	ProfileID string
	Path      string
	Args      []string
	Cwd       string
	Cols      int
	Rows      int
	Env       []string
	OnOutput  func(data []byte)
	OnClose   func()
}

// ptyProcess abstracts platform-specific pseudo-terminal processes (Windows ConPTY / Unix PTY).
type ptyProcess interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
	Wait() (int, error)
}

// Session represents one live local PTY session wired into ArcSSH's elastic OutputBuffer.
type Session struct {
	SessionID string
	ShellID   string
	Profile   ShellProfile
	Cwd       string
	CreatedAt int64

	Input  io.Writer
	Output *OutputBuffer

	proc       ptyProcess
	ctx        context.Context
	cancel     context.CancelFunc
	once       sync.Once
	done       chan struct{}
	exitCode   int
	exitReason string
	mu         sync.Mutex
	attached   bool
	onClose    func()
}

func (s *Session) Context() context.Context { return s.ctx }

func (s *Session) AwaitReady() error { return s.ctx.Err() }

func (s *Session) Resize(cols, rows int) error {
	cols, rows = normalizeSize(cols, rows)
	if s.proc == nil {
		return errors.New("local PTY is not initialized")
	}
	return s.proc.Resize(cols, rows)
}

func (s *Session) Exit() (int, string) {
	<-s.done
	return s.exitCode, s.exitReason
}

func (s *Session) Close() {
	s.once.Do(func() {
		s.cancel()
		if s.Output != nil {
			_ = s.Output.Close()
		}
		if s.proc != nil {
			_ = s.proc.Close()
		}
		if s.onClose != nil {
			s.onClose()
		}
	})
}

// Manager tracks active local PTY sessions and handles clean shutdown.
type Manager struct {
	mu       sync.Mutex
	sessions map[string]*Session
	closed   bool
	wg       sync.WaitGroup
}

func NewManager() *Manager {
	return &Manager{
		sessions: make(map[string]*Session),
	}
}

func normalizeSize(cols, rows int) (int, int) {
	if cols < 1 || cols > 65535 {
		cols = defaultCols
	}
	if rows < 1 || rows > 65535 {
		rows = defaultRows
	}
	return cols, rows
}

func resolveWorkingDir(raw string) string {
	dir := strings.TrimSpace(raw)
	if dir != "" {
		// Never run os.Stat on UNC or WSL paths on the caller thread to avoid cold-starting
		// a distro or hanging on unreachable SMB shares.
		if IsUNCPath(dir) || IsWSLUNC(dir) {
			if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
				return home
			}
			return "."
		}
		dir = filepath.Clean(dir)
		if info, err := SafeStatNonBlocking(dir); err == nil {
			if info.IsDir() {
				return dir
			}
			parent := filepath.Dir(dir)
			if pinfo, perr := SafeStatNonBlocking(parent); perr == nil && pinfo.IsDir() {
				return parent
			}
		}
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return home
	}
	if wd, err := os.Getwd(); err == nil && strings.TrimSpace(wd) != "" {
		return wd
	}
	return "."
}

func resolveProfile(opts OpenOptions) (ShellProfile, error) {
	if strings.TrimSpace(opts.Path) != "" {
		name := filepath.Base(opts.Path)
		return ShellProfile{
			ID:   "custom",
			Name: name,
			Path: opts.Path,
			Args: append([]string(nil), opts.Args...),
			Icon: "terminal",
		}, nil
	}
	profiles := DiscoverShells()
	if len(profiles) == 0 {
		return ShellProfile{}, errors.New("no available local shell detected on this system")
	}
	if wanted := strings.TrimSpace(opts.ProfileID); wanted != "" {
		for _, p := range profiles {
			if strings.EqualFold(p.ID, wanted) {
				if len(opts.Args) > 0 {
					p.Args = append([]string(nil), opts.Args...)
				}
				return p, nil
			}
		}
		return ShellProfile{}, fmt.Errorf("local shell profile %q not found", wanted)
	}
	for _, p := range profiles {
		if p.IsDefault {
			return p, nil
		}
	}
	return profiles[0], nil
}

// Open spawns a new local shell backed by the OS native PTY (ConPTY on Windows, PTY on Unix).
func (m *Manager) Open(opts OpenOptions) (*Session, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, errors.New("local terminal manager is closed")
	}
	m.mu.Unlock()

	profile, err := resolveProfile(opts)
	if err != nil {
		return nil, err
	}
	cols, rows := normalizeSize(opts.Cols, opts.Rows)
	cwd := resolveWorkingDir(opts.Cwd)

	proc, err := startPTYProcess(profile.Path, profile.Args, cwd, cols, rows, opts.Env)
	if err != nil {
		return nil, err
	}

	sessionID := "local-" + uuid.NewString()
	shellID := uuid.NewString()
	ctx, cancel := context.WithCancel(context.Background())
	outBuf := NewOutputBuffer(DefaultPTYBufferSize)

	sess := &Session{
		SessionID: sessionID,
		ShellID:   shellID,
		Profile:   profile,
		Cwd:       cwd,
		CreatedAt: time.Now().UnixMilli(),
		Input:     proc,
		Output:    outBuf,
		proc:      proc,
		ctx:       ctx,
		cancel:    cancel,
		done:      make(chan struct{}),
		onClose:   opts.OnClose,
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		sess.Close()
		return nil, errors.New("local terminal manager is closed")
	}
	m.sessions[sessionID] = sess
	m.wg.Add(1)
	m.mu.Unlock()

	go func() {
		defer m.wg.Done()
		defer func() {
			m.mu.Lock()
			if m.sessions[sessionID] == sess {
				delete(m.sessions, sessionID)
			}
			m.mu.Unlock()
			close(sess.done)
			sess.Close()
		}()

		readDone := make(chan struct{})
		go func() {
			defer close(readDone)
			if releaser, ok := proc.(interface{ ReleaseOutput() }); ok {
				defer releaser.ReleaseOutput()
			}
			buf := make([]byte, 16*1024)
			for {
				n, rerr := proc.Read(buf)
				if n > 0 {
					chunk := buf[:n]
					if opts.OnOutput != nil {
						opts.OnOutput(chunk)
					}
					if _, werr := outBuf.Write(chunk); werr != nil {
						return
					}
				}
				if rerr != nil {
					return
				}
			}
		}()

		code, werr := proc.Wait()
		sess.exitCode = code
		if werr != nil {
			sess.exitReason = werr.Error()
		}
		// Close PTY output side once the process exits so reader unblocks promptly.
		_ = proc.Close()
		<-readDone
		outBuf.CloseWrite(nil)
	}()

	return sess, nil
}

// Attach binds a single WebSocket stream exclusively to the local session.
func (m *Manager) Attach(sessionID, shellID string) (*Session, func(), error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, nil, errors.New("local terminal manager is closed")
	}
	sess, ok := m.sessions[sessionID]
	if !ok {
		return nil, nil, fmt.Errorf("local session %q not found", sessionID)
	}
	if shellID != "" && sess.ShellID != shellID {
		return nil, nil, fmt.Errorf("local shell %q not found", shellID)
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if err := sess.ctx.Err(); err != nil {
		return nil, nil, err
	}
	if sess.attached {
		return nil, nil, errors.New("local terminal already has an active stream")
	}
	sess.attached = true
	m.wg.Add(1)
	return sess, func() {
		sess.mu.Lock()
		sess.attached = false
		sess.mu.Unlock()
		m.wg.Done()
	}, nil
}

func (m *Manager) Session(sessionID string) (*Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[sessionID]
	if !ok {
		return nil, fmt.Errorf("local session %q not found", sessionID)
	}
	return sess, nil
}

func (m *Manager) CloseSession(sessionID string) error {
	m.mu.Lock()
	sess, ok := m.sessions[sessionID]
	if ok {
		delete(m.sessions, sessionID)
	}
	m.mu.Unlock()
	if ok {
		sess.Close()
	}
	return nil
}

func (m *Manager) List() []*Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		out = append(out, s)
	}
	return out
}

func (m *Manager) Shutdown() {
	m.mu.Lock()
	m.closed = true
	list := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	clear(m.sessions)
	m.mu.Unlock()

	for _, s := range list {
		s.Close()
	}
	m.wg.Wait()
}
