package piagent

import (
	"context"
	"errors"
	"fmt"
	"golang.org/x/sys/windows"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"unicode/utf16"
	"unsafe"
)

type process struct {
	in, out *os.File
	kill    func()
	done    chan struct{}
	err     error
}

func (p *process) close() error { p.kill(); p.in.Close(); p.out.Close(); <-p.done; return p.err }
func startProcess(ctx context.Context, exe string, args, env []string, dir string) (*process, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	app, err := windows.UTF16PtrFromString(exe)
	if err != nil {
		return nil, err
	}
	command, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(append([]string{exe}, args...)))
	if err != nil {
		return nil, err
	}
	cwd, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return nil, err
	}
	env = slices.Clone(env)
	slices.SortFunc(env, func(a, b string) int { return strings.Compare(strings.ToUpper(a), strings.ToUpper(b)) })
	for _, v := range env {
		if strings.ContainsRune(v, 0) {
			return nil, errors.New("invalid environment")
		}
	}
	block := utf16.Encode([]rune(strings.Join(env, "\x00") + "\x00\x00"))
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	kill := sync.OnceFunc(func() { windows.CloseHandle(job) })
	started := false
	defer func() {
		if !started {
			kill()
		}
	}()
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		return nil, err
	}
	childIn, in, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer childIn.Close()
	defer func() {
		if !started {
			in.Close()
		}
	}()
	out, childOut, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer childOut.Close()
	defer func() {
		if !started {
			out.Close()
		}
	}()
	stderr, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		return nil, err
	}
	defer stderr.Close()
	attrs, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return nil, err
	}
	defer attrs.Delete()
	handles := [3]windows.Handle{}
	for i, f := range []*os.File{childIn, childOut, stderr} {
		err = windows.DuplicateHandle(windows.CurrentProcess(), windows.Handle(f.Fd()), windows.CurrentProcess(), &handles[i], 0, true, windows.DUPLICATE_SAME_ACCESS)
		if err != nil {
			return nil, err
		}
		defer windows.CloseHandle(handles[i])
	}
	if err = attrs.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), unsafe.Sizeof(handles)); err != nil {
		return nil, err
	}
	const jobList = 0x0002000D
	if err = attrs.Update(jobList, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return nil, err
	}
	si := windows.StartupInfoEx{}
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = windows.STARTF_USESTDHANDLES
	si.StdInput, si.StdOutput, si.StdErr = handles[0], handles[1], handles[2]
	si.ProcThreadAttributeList = attrs.List()
	var pi windows.ProcessInformation
	err = windows.CreateProcess(app, command, nil, nil, true, windows.CREATE_UNICODE_ENVIRONMENT|windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_NO_WINDOW, &block[0], cwd, &si.StartupInfo, &pi)
	runtime.KeepAlive(handles)
	if err != nil {
		return nil, err
	}
	started = true
	windows.CloseHandle(pi.Thread)
	p := &process{in: in, out: out, kill: kill, done: make(chan struct{})}
	stop := context.AfterFunc(ctx, kill)
	go func() {
		defer close(p.done)
		defer windows.CloseHandle(pi.Process)
		defer kill()
		defer stop()
		_, p.err = windows.WaitForSingleObject(pi.Process, windows.INFINITE)
		if p.err == nil {
			var code uint32
			p.err = windows.GetExitCodeProcess(pi.Process, &code)
			if p.err == nil && code != 0 {
				p.err = fmt.Errorf("process exit %d", code)
			}
		}
	}()
	return p, nil
}
