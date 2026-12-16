package piagent

import (
	"context"
	"errors"
	"fmt"
	"golang.org/x/sys/windows"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

func hideWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
}

func quoteCmdArg(arg string) string {
	if arg == "" {
		return `""`
	}
	if !strings.ContainsAny(arg, " \t\"&|<>^()%!") {
		return arg
	}
	escaped := strings.ReplaceAll(arg, `"`, `\"`)
	return `"` + escaped + `"`
}

func resolveProcessCommand(exe string, args []string) (string, string) {
	ext := strings.ToLower(filepath.Ext(exe))
	if ext != ".cmd" && ext != ".bat" {
		return exe, windows.ComposeCommandLine(append([]string{exe}, args...))
	}
	comspec := strings.TrimSpace(os.Getenv("COMSPEC"))
	if comspec == "" {
		sysRoot := strings.TrimSpace(os.Getenv("SystemRoot"))
		if sysRoot == "" {
			sysRoot = `C:\Windows`
		}
		comspec = filepath.Join(sysRoot, "System32", "cmd.exe")
	}
	parts := make([]string, 0, len(args)+1)
	parts = append(parts, `"`+strings.ReplaceAll(exe, `"`, `\"`)+`"`)
	for _, a := range args {
		parts = append(parts, quoteCmdArg(a))
	}
	inner := strings.Join(parts, " ")
	cmdLine := quoteCmdArg(comspec) + ` /d /s /c "` + inner + `"`
	return comspec, cmdLine
}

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
	launchApp, launchCmd := resolveProcessCommand(exe, args)
	app, err := windows.UTF16PtrFromString(launchApp)
	if err != nil {
		return nil, err
	}
	command, err := windows.UTF16PtrFromString(launchCmd)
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
	var blockPtr *uint16
	if len(env) > 0 {
		block := utf16.Encode([]rune(strings.Join(env, "\x00") + "\x00\x00"))
		blockPtr = &block[0]
	}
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
	errRead, childErr, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer childErr.Close()
	defer func() {
		if !started {
			errRead.Close()
		}
	}()
	attrs, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return nil, err
	}
	defer attrs.Delete()
	handles := [3]windows.Handle{}
	for i, f := range []*os.File{childIn, childOut, childErr} {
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
	err = windows.CreateProcess(app, command, nil, nil, true, windows.CREATE_UNICODE_ENVIRONMENT|windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_NO_WINDOW, blockPtr, cwd, &si.StartupInfo, &pi)
	runtime.KeepAlive(handles)
	if err != nil {
		return nil, err
	}
	started = true
	windows.CloseHandle(pi.Thread)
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
