package sshclient

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/ssh"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/transform"
)

var ErrInputEncoding = errors.New("terminal input cannot be represented in GBK")

type gbkInput struct{ io.Writer }

func (w gbkInput) Write(input []byte) (int, error) {
	data, err := simplifiedchinese.GBK.NewEncoder().Bytes(input)
	if err != nil {
		return 0, fmt.Errorf("%w: %v", ErrInputEncoding, err)
	}
	if n, err := w.Writer.Write(data); err != nil {
		return 0, err
	} else if n != len(data) {
		return 0, io.ErrShortWrite
	}
	return len(input), nil
}

type Shell struct {
	Info       model.ShellInfo
	remote     *ssh.Session
	Input      io.Writer
	Output     *io.PipeReader
	writer     *io.PipeWriter
	ctx        context.Context
	cancel     context.CancelFunc
	once       sync.Once
	done       chan struct{}
	ready      chan struct{}
	exitCode   int
	exitReason string
	mu         sync.Mutex
	attached   bool
	cwd        string
}

func (s *Session) OpenShell() (model.ShellInfo, error) {
	ctx, done, err := s.Work()
	if err != nil {
		return model.ShellInfo{}, err
	}
	defer done()
	remote, err := s.conn.Client.NewSession()
	if err != nil {
		return model.ShellInfo{}, err
	}
	stopSetup := context.AfterFunc(ctx, func() { remote.Close() })
	defer stopSetup()
	stdin, err := remote.StdinPipe()
	if err != nil {
		remote.Close()
		return model.ShellInfo{}, err
	}
	reader, writer := io.Pipe()
	shellCtx, cancel := context.WithCancel(context.Background())
	shell := &Shell{remote: remote, Input: stdin, Output: reader, writer: writer, ctx: shellCtx, cancel: cancel, done: make(chan struct{}), ready: make(chan struct{})}
	out := &ptyOutput{shell: shell}
	remote.Stdout, remote.Stderr = out, out
	var textOutputs []*transform.Writer
	if s.prefs.Encoding == "gbk" {
		shell.Input = gbkInput{stdin}
		stdOut := transform.NewWriter(out, simplifiedchinese.GBK.NewDecoder())
		stdErr := transform.NewWriter(out, simplifiedchinese.GBK.NewDecoder())
		remote.Stdout, remote.Stderr = stdOut, stdErr
		textOutputs = []*transform.Writer{stdOut, stdErr}
	}
	// Servers may decline environment requests while allowing PTY allocation.
	_ = remote.Setenv("COLORTERM", "truecolor")
	if err := remote.RequestPty(s.prefs.TermType, 24, 80, ssh.TerminalModes{ssh.ECHO: 1, ssh.TTY_OP_ISPEED: 38400, ssh.TTY_OP_OSPEED: 38400}); err != nil {
		shell.Close()
		return model.ShellInfo{}, fmt.Errorf("request PTY: %w", err)
	}
	if err := remote.Shell(); err != nil {
		shell.Close()
		return model.ShellInfo{}, fmt.Errorf("start shell: %w", err)
	}
	s.mu.Lock()
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		shell.Close()
		return model.ShellInfo{}, err
	}
	shell.Info = s.shellInfo(s.info.SessionID, uuid.NewString(), time.Now().UnixMilli())
	shell.mu.Lock()
	if shell.cwd == "" {
		shell.cwd = s.info.InitialCwd
	}
	shell.mu.Unlock()
	s.shells[shell.Info.ShellID] = shell
	s.wg.Add(2)
	s.mu.Unlock()
	go func() {
		defer s.wg.Done()
		shell.wait(textOutputs)
		s.mu.Lock()
		delete(s.shells, shell.Info.ShellID)
		s.mu.Unlock()
		close(shell.done)
		shell.writer.Close()
	}()
	go func() {
		defer s.wg.Done()
		defer close(shell.ready)
		if err := shell.initialize(s.prefs); err != nil && shell.ctx.Err() == nil {
			shell.writer.CloseWithError(fmt.Errorf("initialize shell: %w", err))
			shell.remote.Close()
		}
	}()
	return shell.Info, nil
}

func (s *Shell) initialize(prefs model.HostPrefs) error {
	if dir := prefs.DefaultRemoteDir; dir != "" {
		quoted := "'" + strings.ReplaceAll(dir, "'", "'\"'\"'") + "'"
		if _, err := io.WriteString(s.Input, "cd -- "+quoted+"\r"); err != nil {
			return err
		}
	}
	for _, command := range prefs.InitCommands {
		if _, err := io.WriteString(s.Input, command+"\r"); err != nil {
			return err
		}
	}
	return nil
}

func (s *Shell) wait(textOutputs []*transform.Writer) {
	err := s.remote.Wait()
	for _, output := range textOutputs {
		err = errors.Join(err, output.Close())
	}
	if err != nil {
		var exit *ssh.ExitError
		s.exitCode = 1
		if errors.As(err, &exit) {
			s.exitCode = exit.ExitStatus()
		}
		s.exitReason = err.Error()
	}
}

func (s *Shell) Close() {
	s.once.Do(func() {
		s.cancel()
		s.Output.Close()
		s.writer.Close()
		s.remote.Close()
	})
}

func (s *Shell) AwaitReady() error {
	select {
	case <-s.ctx.Done():
		return s.ctx.Err()
	case <-s.ready:
		return nil
	}
}
func (s *Shell) Context() context.Context { return s.ctx }

func (s *Shell) Resize(cols, rows int) error { return s.remote.WindowChange(rows, cols) }

func (s *Shell) Exit() (int, string) {
	<-s.done
	return s.exitCode, s.exitReason
}

func (s *Session) shell(id string) (*Shell, error) {
	shell, ok := s.shells[id]
	if !ok {
		return nil, fmt.Errorf("shell %q not found", id)
	}
	return shell, nil
}

func (s *Session) AttachShell(id string) (*Shell, func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ctx.Err(); err != nil {
		return nil, nil, err
	}
	shell, err := s.shell(id)
	if err != nil {
		return nil, nil, err
	}
	shell.mu.Lock()
	defer shell.mu.Unlock()
	if err := shell.ctx.Err(); err != nil {
		return nil, nil, err
	}
	if shell.attached {
		return nil, nil, errors.New("terminal already has a WebSocket")
	}
	shell.attached = true
	s.wg.Add(1)
	return shell, func() {
		shell.mu.Lock()
		shell.attached = false
		shell.mu.Unlock()
		s.wg.Done()
	}, nil
}

func (s *Session) CloseShell(id string) error {
	s.mu.Lock()
	shell, ok := s.shells[id]
	if ok {
		delete(s.shells, id)
		s.wg.Add(1)
	}
	s.mu.Unlock()
	if ok {
		defer s.wg.Done()
		shell.Close()
	}
	return nil
}

func (s *Session) ShellCwd(id string) (string, error) {
	s.mu.Lock()
	shell, err := s.shell(id)
	s.mu.Unlock()
	if err != nil {
		return "", err
	}
	shell.mu.Lock()
	cwd := shell.cwd
	shell.mu.Unlock()
	if cwd != "" {
		return cwd, nil
	}
	_, done, err := s.Work()
	if err != nil {
		return "", err
	}
	defer done()
	files, err := s.SFTP()
	if err != nil {
		return "", err
	}
	return files.Getwd()
}

// OSC 7 is produced by shells that report the current directory to terminals.
type ptyOutput struct {
	shell   *Shell
	mu      sync.Mutex
	pending []byte
}

func (p *ptyOutput) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.observe(data)
	return p.shell.writer.Write(data)
}

func (p *ptyOutput) observe(data []byte) {
	const marker = "\x1b]7;"
	if len(p.pending) > 0 {
		data = append(p.pending, data...)
		p.pending = nil
	}
	for {
		start := bytes.Index(data, []byte(marker))
		if start < 0 {
			for n := min(len(data), len(marker)-1); n > 0; n-- {
				if bytes.HasSuffix(data, []byte(marker[:n])) {
					p.pending = []byte(marker[:n])
					break
				}
			}
			return
		}
		value := data[start+len(marker):]
		end := bytes.IndexAny(value, "\a\x1b")
		if end < 0 {
			if len(value) <= 4096 {
				p.pending = bytes.Clone(data[start:])
			}
			return
		}
		u, err := url.Parse(string(value[:end]))
		if err == nil && u.Scheme == "file" && strings.HasPrefix(u.Path, "/") {
			p.shell.mu.Lock()
			p.shell.cwd = u.Path
			p.shell.mu.Unlock()
		}
		data = value[end+1:]
	}
}
