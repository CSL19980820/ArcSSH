//go:build windows

package localpty

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32DLL                 = windows.NewLazySystemDLL("kernel32.dll")
	procUpdateProcThreadAttrWin = kernel32DLL.NewProc("UpdateProcThreadAttribute")
	procSetConsoleCtrlHandler   = kernel32DLL.NewProc("SetConsoleCtrlHandler")
)

// RestoreCtrlC clears any inherited Ctrl+C-ignored console state (such as after
// an auto-update restart or CREATE_NEW_PROCESS_GROUP) so child ConPTY shells receive Ctrl+C.
func RestoreCtrlC() error {
	if r, _, err := procSetConsoleCtrlHandler.Call(0, 0); r == 0 {
		return fmt.Errorf("localpty: SetConsoleCtrlHandler(0, 0): %w", err)
	}
	return nil
}

// UserRegistryEnviron rebuilds the current user's system + user environment block
// directly from the process user token so newly updated registry PATH entries
// take effect immediately in new shell tabs without restarting the app.
func UserRegistryEnviron() ([]string, error) {
	var token windows.Token
	err := windows.OpenProcessToken(
		windows.CurrentProcess(),
		windows.TOKEN_QUERY|windows.TOKEN_DUPLICATE|windows.TOKEN_IMPERSONATE,
		&token,
	)
	if err != nil {
		return nil, err
	}
	defer token.Close()
	return token.Environ(false)
}

type winConPTY struct {
	mu           sync.Mutex
	hpc          windows.Handle
	inPipe       windows.Handle // parent writes to child stdin
	outPipe      windows.Handle // parent reads child stdout
	proc         windows.Handle
	closed       bool
	outCloseOnce sync.Once
}

func buildCommandLine(exe string, args []string) string {
	parts := make([]string, 0, 1+len(args))
	parts = append(parts, syscall.EscapeArg(exe))
	for _, arg := range args {
		parts = append(parts, syscall.EscapeArg(arg))
	}
	return strings.Join(parts, " ")
}

func buildEnvEntries(base, extra []string) []string {
	merged := make([]string, 0, len(base)+len(extra)+4)
	seen := make(map[string]int, len(base))

	put := func(kv string) {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			return
		}
		key := strings.ToUpper(kv[:eq])
		if idx, exists := seen[key]; exists {
			merged[idx] = kv
		} else {
			seen[key] = len(merged)
			merged = append(merged, kv)
		}
	}

	for _, kv := range base {
		put(kv)
	}
	put("TERM=xterm-256color")
	put("COLORTERM=truecolor")
	put("TERM_PROGRAM=ArcSSH")
	for _, kv := range extra {
		put(kv)
	}
	return merged
}

func buildUnicodeEnvBlock(base, extra []string) ([]uint16, error) {
	merged := buildEnvEntries(base, extra)
	var block []uint16
	for _, kv := range merged {
		u16, err := windows.UTF16FromString(kv)
		if err != nil {
			return nil, err
		}
		block = append(block, u16...)
	}
	block = append(block, 0)
	return block, nil
}

func startPTYProcess(exe string, args []string, cwd string, cols, rows int, extraEnv []string) (ptyProcess, error) {
	// Clear any inherited Ctrl+C-ignored flag before creating the child ConPTY process.
	_ = RestoreCtrlC()

	baseEnv, err := UserRegistryEnviron()
	if err != nil || len(baseEnv) == 0 {
		baseEnv = os.Environ()
	}

	// Preserve inherited PROMPT when hooking cmd.exe unless caller explicitly disabled hooks.
	launchArgs := args
	launchExtra := extraEnv
	if !envDisablesHooks(extraEnv) {
		combinedForHook := buildEnvEntries(baseEnv, extraEnv)
		var hookedEnv []string
		launchArgs, hookedEnv, _ = PrepareShellLaunch(exe, args, combinedForHook, "arcssh")
		// Carry any newly injected or modified PROMPT in launchExtra without dropping baseEnv priority.
		for _, kv := range hookedEnv {
			if k, _, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, "PROMPT") {
				launchExtra = append(append([]string(nil), extraEnv...), kv)
			}
		}
	}

	var inRead, inWrite windows.Handle
	var outRead, outWrite windows.Handle
	if err := windows.CreatePipe(&inRead, &inWrite, nil, 0); err != nil {
		return nil, fmt.Errorf("create ConPTY stdin pipe: %w", err)
	}
	if err := windows.CreatePipe(&outRead, &outWrite, nil, 0); err != nil {
		_ = windows.CloseHandle(inRead)
		_ = windows.CloseHandle(inWrite)
		return nil, fmt.Errorf("create ConPTY stdout pipe: %w", err)
	}

	var hpc windows.Handle
	coord := windows.Coord{X: int16(cols), Y: int16(rows)}
	err = windows.CreatePseudoConsole(coord, inRead, outWrite, 0, &hpc)
	// ConPTY duplicates the handles it needs; close our copies of child ends so EOF works cleanly.
	_ = windows.CloseHandle(inRead)
	_ = windows.CloseHandle(outWrite)
	if err != nil {
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("CreatePseudoConsole: %w", err)
	}

	attrList, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("NewProcThreadAttributeList: %w", err)
	}
	defer attrList.Delete()

	// Note: PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE expects the HPCON handle value itself.
	// Call UpdateProcThreadAttribute directly with uintptr(hpc) to satisfy go vet's unsafe.Pointer check.
	ok, _, uerr := procUpdateProcThreadAttrWin.Call(
		uintptr(unsafe.Pointer(attrList.List())),
		0,
		windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
		uintptr(hpc),
		unsafe.Sizeof(hpc),
		0,
		0,
	)
	if ok == 0 {
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("UpdateProcThreadAttribute: %w", uerr)
	}

	cmdLine, err := windows.UTF16PtrFromString(buildCommandLine(exe, launchArgs))
	if err != nil {
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, err
	}
	var cwdPtr *uint16
	if strings.TrimSpace(cwd) != "" {
		cwdPtr, err = windows.UTF16PtrFromString(cwd)
		if err != nil {
			windows.ClosePseudoConsole(hpc)
			_ = windows.CloseHandle(inWrite)
			_ = windows.CloseHandle(outRead)
			return nil, err
		}
	}
	envBlock, err := buildUnicodeEnvBlock(baseEnv, launchExtra)
	if err != nil {
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, err
	}

	var si windows.StartupInfoEx
	si.Cb = uint32(unsafe.Sizeof(si))
	// STARTF_USESTDHANDLES with zero handles ensures child attaches strictly to the ConPTY
	// rather than inheriting parent test/GUI stdout pipes.
	si.Flags = windows.STARTF_USESTDHANDLES
	si.ProcThreadAttributeList = attrList.List()

	var pi windows.ProcessInformation
	err = windows.CreateProcess(
		nil,
		cmdLine,
		nil,
		nil,
		false,
		windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_UNICODE_ENVIRONMENT,
		&envBlock[0],
		cwdPtr,
		&si.StartupInfo,
		&pi,
	)
	if err != nil {
		windows.ClosePseudoConsole(hpc)
		_ = windows.CloseHandle(inWrite)
		_ = windows.CloseHandle(outRead)
		return nil, fmt.Errorf("start local shell %q: %w", exe, err)
	}
	_ = windows.CloseHandle(pi.Thread)

	return &winConPTY{
		hpc:     hpc,
		inPipe:  inWrite,
		outPipe: outRead,
		proc:    pi.Process,
	}, nil
}

func (p *winConPTY) Read(dst []byte) (int, error) {
	if len(dst) == 0 {
		return 0, nil
	}
	p.mu.Lock()
	h := p.outPipe
	p.mu.Unlock()
	if h == 0 || h == windows.InvalidHandle {
		return 0, io.EOF
	}
	var read uint32
	err := windows.ReadFile(h, dst, &read, nil)
	if err != nil {
		if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_HANDLE_EOF) || errors.Is(err, windows.ERROR_OPERATION_ABORTED) {
			return int(read), io.EOF
		}
		return int(read), err
	}
	if read == 0 {
		return 0, io.EOF
	}
	return int(read), nil
}

// ReleaseOutput closes the parent stdout read pipe after the reader goroutine has exited,
// avoiding Windows kernel synchronous ReadFile/CloseHandle deadlock on anonymous pipes.
func (p *winConPTY) ReleaseOutput() {
	p.outCloseOnce.Do(func() {
		p.mu.Lock()
		outPipe := p.outPipe
		p.outPipe = 0
		p.mu.Unlock()
		if outPipe != 0 && outPipe != windows.InvalidHandle {
			_ = windows.CloseHandle(outPipe)
		}
	})
}

func (p *winConPTY) Write(src []byte) (int, error) {
	if len(src) == 0 {
		return 0, nil
	}
	p.mu.Lock()
	h := p.inPipe
	closed := p.closed
	p.mu.Unlock()
	if closed || h == 0 || h == windows.InvalidHandle {
		return 0, io.ErrClosedPipe
	}
	total := 0
	for total < len(src) {
		var written uint32
		if err := windows.WriteFile(h, src[total:], &written, nil); err != nil {
			return total, err
		}
		if written == 0 {
			return total, io.ErrShortWrite
		}
		total += int(written)
	}
	return total, nil
}

func (p *winConPTY) Resize(cols, rows int) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.hpc == 0 {
		return nil
	}
	return windows.ResizePseudoConsole(p.hpc, windows.Coord{X: int16(cols), Y: int16(rows)})
}

func (p *winConPTY) Wait() (int, error) {
	p.mu.Lock()
	h := p.proc
	p.mu.Unlock()
	if h == 0 || h == windows.InvalidHandle {
		return 0, nil
	}
	_, err := windows.WaitForSingleObject(h, windows.INFINITE)
	var code uint32
	if err == nil {
		_ = windows.GetExitCodeProcess(h, &code)
	}
	p.mu.Lock()
	if p.proc == h {
		p.proc = 0
	}
	p.mu.Unlock()
	_ = windows.CloseHandle(h)
	if err != nil {
		return 1, err
	}
	return int(code), nil
}

func (p *winConPTY) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	hpc := p.hpc
	inPipe := p.inPipe
	proc := p.proc
	p.hpc = 0
	p.inPipe = 0
	p.mu.Unlock()

	if hpc != 0 {
		windows.ClosePseudoConsole(hpc)
	}
	if inPipe != 0 && inPipe != windows.InvalidHandle {
		_ = windows.CloseHandle(inPipe)
	}
	if proc != 0 && proc != windows.InvalidHandle {
		waitRes, _ := windows.WaitForSingleObject(proc, 120)
		if waitRes != windows.WAIT_OBJECT_0 {
			_ = windows.TerminateProcess(proc, 1)
		}
	}
	return nil
}
