package demo

import (
	"bufio"
	"fmt"
	"io"
	"path"
	"slices"
	"strings"

	"golang.org/x/crypto/ssh"
)

func (s *Server) shell(channel ssh.Channel) {
	cwd := Home
	showPrompt := func() error {
		_, err := fmt.Fprintf(channel, "\x1b]7;file://localhost%s\a\x1b[32mqizhi@arc-demo\x1b[0m:%s$ ", cwd, cwd)
		return err
	}
	if _, err := fmt.Fprint(channel, "Welcome to Rocky Linux 9.4 (Blue Onyx)\r\n"); err != nil {
		return
	}
	if err := showPrompt(); err != nil {
		return
	}
	reader := bufio.NewReader(channel)
	line := make([]byte, 0, 128)
	wasCR := false
	for {
		b, err := reader.ReadByte()
		if err != nil {
			return
		}
		if wasCR && b == '\n' {
			wasCR = false
			continue
		}
		wasCR = b == '\r'
		switch b {
		case '\r', '\n':
			cmd := strings.TrimSpace(string(line))
			if _, err := fmt.Fprint(channel, "\r\n"); err != nil {
				return
			}
			if cmd == "exit" {
				exit(channel, 0)
				return
			}
			output := s.shellCommand(cmd, &cwd)
			if _, err := io.WriteString(channel, output); err != nil {
				return
			}
			if err := showPrompt(); err != nil {
				return
			}
			line = line[:0]
		case 3:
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

func (s *Server) shellCommand(command string, cwd *string) string {
	verb, rest, _ := strings.Cut(command, " ")
	arg := strings.Trim(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(rest), "-- ")), "'\"")
	resolve := func(value string) string {
		if strings.HasPrefix(value, "/") {
			return path.Clean(value)
		}
		return path.Join(*cwd, value)
	}
	switch verb {
	case "":
		return ""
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
	case "cd":
		target := Home
		if arg != "" && arg != "~" {
			target = resolve(arg)
		}
		entries, err := s.files.stat(target, false)
		if err != nil || !entries.(listItems)[0].IsDir() {
			return "cd: " + arg + ": No such directory\r\n"
		}
		*cwd = target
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
