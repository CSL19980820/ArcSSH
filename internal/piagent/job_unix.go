//go:build !windows

package piagent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func hideWindow(_ *exec.Cmd) {}

type process struct {
	in, out    *os.File
	kill       func()
	done       chan struct{}
	stderrDone chan struct{}
	stderrTail *tailBuffer
	err        error
}

func (p *process) stderrSummary() string {
	if p == nil || p.stderrTail == nil {
		return ""
	}
	select {
	case <-p.stderrDone:
	case <-time.After(200 * time.Millisecond):
	}
	return p.stderrTail.String()
}

func (p *process) waitExitError() error {
	if p == nil {
		return nil
	}
	select {
	case <-p.done:
		return p.err
	case <-time.After(200 * time.Millisecond):
		return nil
	}
}

func (p *process) exited() bool {
	if p == nil {
		return true
	}
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

func (p *process) close() error {
	p.kill()
	_ = p.in.Close()
	_ = p.out.Close()
	<-p.done
	select {
	case <-p.stderrDone:
	case <-time.After(200 * time.Millisecond):
	}
	return p.err
}

func startProcess(ctx context.Context, exe string, args, env []string, dir string) (*process, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	env = slices.Clone(env)
	for _, v := range env {
		if strings.ContainsRune(v, 0) {
			return nil, errors.New("invalid environment")
		}
	}
	childIn, in, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	out, childOut, err := os.Pipe()
	if err != nil {
		_ = childIn.Close()
		_ = in.Close()
		return nil, err
	}
	errRead, childErr, err := os.Pipe()
	if err != nil {
		_ = childIn.Close()
		_ = in.Close()
		_ = out.Close()
		_ = childOut.Close()
		return nil, err
	}

	cmd := exec.Command(exe, args...)
	cmd.Dir = dir
	cmd.Env = env
	cmd.Stdin = childIn
	cmd.Stdout = childOut
	cmd.Stderr = childErr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	err = cmd.Start()
	_ = childIn.Close()
	_ = childOut.Close()
	_ = childErr.Close()
	if err != nil {
		_ = in.Close()
		_ = out.Close()
		_ = errRead.Close()
		return nil, err
	}

	pgid := cmd.Process.Pid
	kill := sync.OnceFunc(func() {
		// Kill the entire process group (child and all descendants).
		_ = unix.Kill(-pgid, unix.SIGKILL)
	})
	tail := &tailBuffer{}
	p := &process{
		in:         in,
		out:        out,
		kill:       kill,
		done:       make(chan struct{}),
		stderrDone: make(chan struct{}),
		stderrTail: tail,
	}
	go func() {
		defer close(p.stderrDone)
		defer errRead.Close()
		_, _ = io.Copy(tail, errRead)
	}()
	stop := context.AfterFunc(ctx, kill)
	go func() {
		defer close(p.done)
		defer kill()
		defer stop()
		waitErr := cmd.Wait()
		if waitErr != nil {
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				p.err = fmt.Errorf("process exit %d", exitErr.ExitCode())
			} else {
				p.err = waitErr
			}
		}
	}()
	return p, nil
}
