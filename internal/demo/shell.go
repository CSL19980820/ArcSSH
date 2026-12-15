package demo

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
)

func formatPromptPath(cwd string) string {
	clean := path.Clean(cwd)
	if clean == Home {
		return "~"
	}
	if strings.HasPrefix(clean, Home+"/") {
		return "~" + clean[len(Home):]
	}
	return clean
}

func (s *Server) shell(channel ssh.Channel, conn net.Conn) {
	cwd := Home
	prevCwd := Home
	promptMode := strings.ToLower(strings.TrimSpace(os.Getenv("ARCSSH_DEMO_PROMPT")))
	if promptMode != "debian" && promptMode != "centos" {
		promptMode = "osc7"
	}

	showPrompt := func() error {
		switch promptMode {
		case "debian":
			// Standard Debian root prompt with NO OSC 7 / OSC 0 escape sequences.
			_, err := fmt.Fprintf(channel, "root@demo-debian:%s# ", formatPromptPath(cwd))
			return err
		case "centos":
			// Standard CentOS/Rocky short basename prompt with NO OSC 7.
			short := path.Base(cwd)
			if path.Clean(cwd) == Home {
				short = "~"
			}
			_, err := fmt.Fprintf(channel, "[root@demo-centos %s]# ", short)
			return err
		default:
			_, err := fmt.Fprintf(channel, "\x1b]7;file://localhost%s\a\x1b[32m%s@arc-demo\x1b[0m:%s$ ", cwd, User, cwd)
			return err
		}
	}
	if _, err := fmt.Fprint(channel, "Welcome to Rocky Linux 9.4 (Blue Onyx)\r\n"); err != nil {
		return
	}
	if err := showPrompt(); err != nil {
		return
	}

	inputCh := make(chan byte, 4096)
	var interrupted atomic.Bool
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		defer close(inputCh)
		reader := bufio.NewReader(channel)
		for {
			b, err := reader.ReadByte()
			if err != nil {
				return
			}
			if b == 3 {
				interrupted.Store(true)
			}
			inputCh <- b
		}
	}()
	defer func() {
		channel.Close()
		<-readDone
	}()

	line := make([]byte, 0, 128)
	wasCR := false
	for b := range inputCh {
		if wasCR && b == '\n' {
			wasCR = false
			continue
		}
		wasCR = b == '\r'
		switch b {
		case '\r', '\n':
			cmd := strings.TrimSpace(string(line))
			line = line[:0]
			if _, err := fmt.Fprint(channel, "\r\n"); err != nil {
				return
			}
			if cmd == "exit" {
				exit(channel, 0)
				return
			}
			interrupted.Store(false)
			keepGoing := s.runShellCommand(channel, conn, cmd, &cwd, &prevCwd, &promptMode, inputCh, &interrupted)
			if !keepGoing {
				return
			}
			if err := showPrompt(); err != nil {
				return
			}
		case 3:
			interrupted.Store(false)
			line = line[:0]
			if _, err := fmt.Fprint(channel, "^C\r\n"); err != nil {
				return
			}
			if err := showPrompt(); err != nil {
				return
			}
		case 4:
			if len(line) == 0 {
				exit(channel, 0)
				return
			}
		case 8, 127:
			if len(line) > 0 {
				line = line[:len(line)-1]
				if _, err := fmt.Fprint(channel, "\b \b"); err != nil {
					return
				}
			}
		default:
			if b >= 32 && len(line) < 4096 {
				line = append(line, b)
				if _, err := channel.Write([]byte{b}); err != nil {
					return
				}
			}
		}
	}
}

func (s *Server) runShellCommand(channel ssh.Channel, conn net.Conn, command string, cwd, prevCwd, promptMode *string, inputCh <-chan byte, interrupted *atomic.Bool) bool {
	verb, rest, _ := strings.Cut(command, " ")
	arg := strings.Trim(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(rest), "-- ")), "'\"")
	resolve := func(value string) string {
		if value == "~" {
			return Home
		}
		if strings.HasPrefix(value, "~/") {
			return path.Clean(path.Join(Home, value[2:]))
		}
		if strings.HasPrefix(value, "/") {
			return path.Clean(value)
		}
		return path.Clean(path.Join(*cwd, value))
	}

	switch verb {
	case "":
		return true
	case "help":
		_, err := io.WriteString(channel, "Built-ins: pwd, cd, pushd, mkdir, ls, cat, echo, uname, whoami, prompt <debian|centos|osc7>, fakevim, clear, exit, flood <lines>, mkbigdir <count> [dir], sleep <ms>, drop\r\n")
		return err == nil
	case "prompt":
		mode := strings.ToLower(strings.TrimSpace(arg))
		switch mode {
		case "debian", "centos", "osc7":
			*promptMode = mode
		default:
			_, err := io.WriteString(channel, "usage: prompt <debian|centos|osc7>\r\n")
			return err == nil
		}
		return true
	case "fakevim":
		if _, err := io.WriteString(channel, "\x1b[?1049h\x1b[H~ VIM DEMO ~\r\nroot@demo-debian:~/logs# "); err != nil {
			return false
		}
		for b := range inputCh {
			if b == 'q' || b == 3 {
				_, err := io.WriteString(channel, "\x1b[?1049l")
				return err == nil
			}
		}
		return false
	case "drop":
		_, _ = io.WriteString(channel, "\x1b[33mSimulating network drop...\x1b[0m\r\n")
		// Allow SSH channel data packet to flush to the peer before closing TCP under -race timing.
		time.Sleep(40 * time.Millisecond)
		if conn != nil {
			_ = conn.Close()
		}
		return false
	case "flood":
		return runFlood(channel, rest, inputCh, interrupted)
	case "sleep":
		return runSleep(channel, rest, inputCh, interrupted)
	case "mkbigdir":
		count := 2000
		dirName := "bigdir"
		fields := strings.Fields(rest)
		if len(fields) >= 1 {
			if n, err := strconv.Atoi(fields[0]); err == nil && n > 0 {
				count = min(n, 20000)
			}
		}
		if len(fields) >= 2 {
			dirName = fields[1]
		}
		target := resolve(dirName)
		start := time.Now()
		filesN, linksN, err := s.files.makeBigDir(target, count)
		if err != nil {
			_, werr := fmt.Fprintf(channel, "mkbigdir: %v\r\n", err)
			return werr == nil
		}
		_, werr := fmt.Fprintf(channel, "created %s (%d files + %d symlinks = %d entries) in %dms\r\n",
			target, filesN, linksN, filesN+linksN, time.Since(start).Milliseconds())
		return werr == nil
	default:
		output := s.shellCommand(verb, arg, cwd, prevCwd, resolve)
		if output != "" {
			if _, err := io.WriteString(channel, output); err != nil {
				return false
			}
		}
		return true
	}
}

func drainInterrupt(inputCh <-chan byte, interrupted *atomic.Bool) (stop, closed bool) {
	if interrupted.Swap(false) {
		for {
			select {
			case _, ok := <-inputCh:
				if !ok {
					return true, true
				}
			default:
				return true, false
			}
		}
	}
	for {
		select {
		case b, ok := <-inputCh:
			if !ok {
				return true, true
			}
			if b == 3 {
				return true, false
			}
		default:
			return false, false
		}
	}
}

func runFlood(channel ssh.Channel, arg string, inputCh <-chan byte, interrupted *atomic.Bool) bool {
	lines := 10000
	if n, err := strconv.Atoi(strings.TrimSpace(arg)); err == nil && n > 0 {
		lines = min(n, 500000)
	}
	levels := [4]string{
		"\x1b[32mINFO \x1b[0m",
		"\x1b[36mDEBUG\x1b[0m",
		"\x1b[33mWARN \x1b[0m",
		"\x1b[31mERROR\x1b[0m",
	}
	var batch strings.Builder
	batch.Grow(4096)
	const batchLines = 32
	for i := 1; i <= lines; i++ {
		if stop, closed := drainInterrupt(inputCh, interrupted); stop {
			if closed {
				return false
			}
			_, err := io.WriteString(channel, "^C\r\n")
			return err == nil
		}
		fmt.Fprintf(&batch, "\x1b[90m2026-12-13T12:00:%02d.%03dZ\x1b[0m [%s] \x1b[1mworker-%02d\x1b[0m req=%06d latency=%dms payload=arcssh-stream-benchmark\r\n",
			(i/1000)%60, i%1000, levels[i%4], i%16, i, (i*17)%120)
		if i%batchLines == 0 || i == lines {
			if _, err := io.WriteString(channel, batch.String()); err != nil {
				return false
			}
			batch.Reset()
		}
	}
	return true
}

func runSleep(channel ssh.Channel, arg string, inputCh <-chan byte, interrupted *atomic.Bool) bool {
	ms := 1000
	if n, err := strconv.Atoi(strings.TrimSpace(arg)); err == nil && n > 0 {
		ms = min(n, 60000)
	}
	if stop, closed := drainInterrupt(inputCh, interrupted); stop {
		if closed {
			return false
		}
		_, err := io.WriteString(channel, "^C\r\n")
		return err == nil
	}
	timer := time.NewTimer(time.Duration(ms) * time.Millisecond)
	defer timer.Stop()
	for {
		select {
		case <-timer.C:
			return true
		case b, ok := <-inputCh:
			if !ok {
				return false
			}
			if b == 3 {
				interrupted.Store(false)
				_, err := io.WriteString(channel, "^C\r\n")
				return err == nil
			}
		}
	}
}

func (s *Server) shellCommand(verb, arg string, cwd, prevCwd *string, resolve func(string) string) string {
	switch verb {
	case "pwd":
		return *cwd + "\r\n"
	case "uname":
		return "Linux arc-demo 5.14.0-427.el9.x86_64 x86_64 GNU/Linux\r\n"
	case "whoami":
		return User + "\r\n"
	case "clear":
		return "\x1b[2J\x1b[H"
	case "echo":
		return arg + "\r\n"
	case "mkdir":
		if arg == "" {
			return "mkdir: missing operand\r\n"
		}
		target := resolve(arg)
		s.files.mu.Lock()
		err := s.files.root.MkdirAll(s.files.native(target), 0755)
		s.files.mu.Unlock()
		if err != nil {
			return "mkdir: " + err.Error() + "\r\n"
		}
		return ""
	case "cd", "pushd":
		var target string
		echoTarget := false
		switch {
		case arg == "" || arg == "~":
			target = Home
		case arg == "-":
			target = *prevCwd
			echoTarget = true
		default:
			target = resolve(arg)
		}
		entries, err := s.files.stat(target, false)
		if err != nil || !entries.(listItems)[0].IsDir() {
			return verb + ": " + arg + ": No such file or directory\r\n"
		}
		*prevCwd = *cwd
		*cwd = target
		if echoTarget {
			return target + "\r\n"
		}
		return ""
	case "ls":
		target := *cwd
		if arg != "" && !strings.HasPrefix(arg, "-") {
			target = resolve(arg)
		}
		rows, err := s.files.list(target)
		if err != nil {
			return "ls: " + err.Error() + "\r\n"
		}
		names := make([]string, 0, len(rows))
		for _, entry := range rows {
			if !strings.HasPrefix(entry.Name(), ".") || strings.Contains(arg, "a") {
				names = append(names, entry.Name())
			}
		}
		slices.Sort(names)
		return strings.Join(names, "  ") + "\r\n"
	case "cat":
		data, err := s.files.read(resolve(arg))
		if err != nil {
			return "cat: " + err.Error() + "\r\n"
		}
		return strings.ReplaceAll(string(data), "\n", "\r\n")
	default:
		return verb + ": command not found\r\n"
	}
}
