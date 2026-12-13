//go:build !windows

package piagent

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

type process struct {
	in, out *os.File
	kill    func()
	done    chan struct{}
	err     error
}

func (p *process) close() error {
	p.kill()
	_ = p.in.Close()
	_ = p.out.Close()
	<-p.done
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
	stderr, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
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
	cmd.Stderr = stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	err = cmd.Start()
	_ = childIn.Close()
	_ = childOut.Close()
	_ = stderr.Close()
	if err != nil {
		_ = in.Close()
		_ = out.Close()
		return nil, err
	}

	pgid := cmd.Process.Pid
	kill := sync.OnceFunc(func() {
		// Kill the entire process group (child and all descendants).
		_ = unix.Kill(-pgid, unix.SIGKILL)
	})
	p := &process{in: in, out: out, kill: kill, done: make(chan struct{})}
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
