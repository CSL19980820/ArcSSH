package demo

import (
	"bufio"
	"bytes"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const (
	// EnvKBI enables multi-step keyboard-interactive 2FA menu/OTP challenge.
	EnvKBI = "ARCSSH_DEMO_KBI"
	// EnvSFTPStall stalls the server side after accepting the sftp subsystem.
	EnvSFTPStall = "ARCSSH_DEMO_SFTP_STALL"
	// EnvSCPOnly rejects sftp subsystem requests while keeping SCP/exec working.
	EnvSCPOnly = "ARCSSH_DEMO_SCP_ONLY"
	// EnvOneSession allows at most 1 concurrent session channel per SSH connection.
	EnvOneSession = "ARCSSH_DEMO_ONE_SESSION"

	// KBIMenuChoice is the accepted bastion menu choice when KBI 2FA is active.
	KBIMenuChoice = "1"
	// KBIOTPCode is the accepted OTP token when KBI 2FA is active.
	KBIOTPCode = "123456"
)

// Options configures fault-injection behaviors on the demo SSH server.
type Options struct {
	KBI        bool
	SFTPStall  bool
	SCPOnly    bool
	OneSession bool
}

func envBool(name string) bool {
	v := strings.TrimSpace(os.Getenv(name))
	return v == "1" || strings.EqualFold(v, "true")
}

func optionsFromEnv() Options {
	return Options{
		KBI:        envBool(EnvKBI),
		SFTPStall:  envBool(EnvSFTPStall),
		SCPOnly:    envBool(EnvSCPOnly),
		OneSession: envBool(EnvOneSession),
	}
}

type faultState struct {
	mu    sync.Mutex
	perms map[string]uint32
}

func newFaultState() *faultState {
	return &faultState{
		perms: make(map[string]uint32),
	}
}

func (f *faultState) setPerm(p string, mode uint32) {
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.perms[cleanDemoPath(p)] = mode & 0o7777
}

func (f *faultState) getPerm(p string) (uint32, bool) {
	if f == nil {
		return 0, false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	m, ok := f.perms[cleanDemoPath(p)]
	return m, ok
}

func (f *faultState) delPerm(p string) {
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.perms, cleanDemoPath(p))
}

func configureKBIAuth(config *ssh.ServerConfig) {
	// Second stage after password succeeds: bastion menu + OTP token.
	secondStageKBI := func(meta ssh.ConnMetadata, client ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
		if meta.User() != User {
			return nil, errors.New("invalid demo user")
		}
		return runKBIMenuAndOTP(meta.User(), client)
	}

	config.PasswordCallback = func(meta ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
		if meta.User() != User || subtle.ConstantTimeCompare(password, []byte(Password)) != 1 {
			return nil, errors.New("invalid demo credentials")
		}
		return nil, &ssh.PartialSuccessError{
			Next: ssh.ServerAuthCallbacks{
				KeyboardInteractiveCallback: secondStageKBI,
			},
		}
	}

	// Direct keyboard-interactive flow (password -> bastion menu -> OTP token).
	config.KeyboardInteractiveCallback = func(meta ssh.ConnMetadata, client ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
		if meta.User() != User {
			return nil, errors.New("invalid demo user")
		}
		answers, err := client(
			meta.User(),
			"Step 1/3: Verify account password",
			[]string{"Password: "},
			[]bool{false},
		)
		if err != nil || len(answers) != 1 || subtle.ConstantTimeCompare([]byte(answers[0]), []byte(Password)) != 1 {
			return nil, errors.New("invalid password in keyboard-interactive flow")
		}
		return runKBIMenuAndOTP(meta.User(), client)
	}
}

func runKBIMenuAndOTP(user string, client ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
	menuAnswers, err := client(
		user,
		"Bastion Access Gateway\n1. Production Ops Shell (OTP required)\n2. Read-only Audit Console",
		[]string{"Select gateway profile [1-2]: "},
		[]bool{true},
	)
	if err != nil || len(menuAnswers) != 1 || strings.TrimSpace(menuAnswers[0]) != KBIMenuChoice {
		return nil, errors.New("invalid gateway profile selection")
	}

	otpAnswers, err := client(
		user,
		"Two-Factor Authentication required for profile 1",
		[]string{"Enter OTP code: "},
		[]bool{false},
	)
	if err != nil || len(otpAnswers) != 1 || subtle.ConstantTimeCompare([]byte(strings.TrimSpace(otpAnswers[0])), []byte(KBIOTPCode)) != 1 {
		return nil, errors.New("invalid OTP code")
	}
	return nil, nil
}

type connSessionGuard struct {
	limitOne bool
	active   atomic.Int32
}

func (s *Server) newConnSessionGuard() *connSessionGuard {
	return &connSessionGuard{limitOne: s.opts.OneSession}
}

func (g *connSessionGuard) tryAcquire() bool {
	if g == nil || !g.limitOne {
		return true
	}
	return g.active.CompareAndSwap(0, 1)
}

func (g *connSessionGuard) release() {
	if g == nil || !g.limitOne {
		return
	}
	g.active.Store(0)
}

func (s *Server) stallChannel(channel ssh.Channel) {
	// Drain incoming frames silently without writing anything back (including no SSH_FXP_VERSION),
	// keeping the SFTP subsystem stalled until the client times out or the server closes.
	_, _ = io.Copy(io.Discard, channel)
}

func cleanDemoPath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	if p == "" || p == "." || p == "~" {
		return Home
	}
	if strings.HasPrefix(p, "~/") {
		p = Home + "/" + strings.TrimPrefix(p, "~/")
	} else if !strings.HasPrefix(p, "/") {
		p = Home + "/" + p
	}
	return path.Clean(p)
}

// execFileOp handles standard SCP / SFTP-fallback shell commands inside the sandboxed demo filesystem.
func (s *Server) execFileOp(channel ssh.Channel, command string) bool {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return false
	}

	// Support fallback compound ls command emitted by internal/sftp.ScpClient:
	// `LC_ALL=C ls -la --full-time '<dir>' 2>/dev/null || LC_ALL=C ls -la '<dir>'`
	if strings.Contains(trimmed, "||") {
		parts := strings.SplitN(trimmed, "||", 2)
		left := stripShellRedir(strings.TrimSpace(parts[0]))
		if isSupportedFileCmd(left) {
			trimmed = left
		}
	} else {
		trimmed = stripShellRedir(trimmed)
	}

	args := splitShellArgs(trimmed)
	for len(args) > 0 && isEnvAssignment(args[0]) {
		args = args[1:]
	}
	if len(args) == 0 {
		return false
	}

	switch args[0] {
	case "ls":
		s.execLS(channel, args[1:])
		return true
	case "scp":
		s.execSCP(channel, args[1:])
		return true
	case "mkdir":
		s.execMkdir(channel, args[1:])
		return true
	case "rm":
		s.execRM(channel, args[1:])
		return true
	case "mv":
		s.execMV(channel, args[1:])
		return true
	case "chmod":
		s.execChmod(channel, args[1:])
		return true
	default:
		return false
	}
}

func isSupportedFileCmd(cmd string) bool {
	args := splitShellArgs(cmd)
	for len(args) > 0 && isEnvAssignment(args[0]) {
		args = args[1:]
	}
	if len(args) == 0 {
		return false
	}
	switch args[0] {
	case "ls", "scp", "mkdir", "rm", "mv", "chmod":
		return true
	default:
		return false
	}
}

func isEnvAssignment(arg string) bool {
	eq := strings.IndexByte(arg, '=')
	if eq <= 0 {
		return false
	}
	for i := 0; i < eq; i++ {
		c := arg[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func stripShellRedir(cmd string) string {
	if idx := strings.Index(cmd, " 2>/dev/null"); idx >= 0 {
		return strings.TrimSpace(cmd[:idx])
	}
	return cmd
}

func splitShellArgs(cmd string) []string {
	var args []string
	var cur strings.Builder
	inToken := false
	inSingle := false
	inDouble := false
	escaped := false

	for i := 0; i < len(cmd); i++ {
		c := cmd[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			inToken = true
			continue
		}
		if inSingle {
			if c == '\'' {
				inSingle = false
			} else {
				cur.WriteByte(c)
			}
			inToken = true
			continue
		}
		if inDouble {
			if c == '\\' {
				escaped = true
			} else if c == '"' {
				inDouble = false
			} else {
				cur.WriteByte(c)
			}
			inToken = true
			continue
		}
		switch c {
		case '\\':
			escaped = true
			inToken = true
		case '\'':
			inSingle = true
			inToken = true
		case '"':
			inDouble = true
			inToken = true
		case ' ', '\t', '\r', '\n':
			if inToken {
				args = append(args, cur.String())
				cur.Reset()
				inToken = false
			}
		default:
			cur.WriteByte(c)
			inToken = true
		}
	}
	if inToken {
		args = append(args, cur.String())
	}
	return args
}

func (s *Server) statSandbox(p string) (fs.FileInfo, error) {
	lister, err := s.files.Filelist(&sftp.Request{Method: "Stat", Filepath: cleanDemoPath(p)})
	if err != nil {
		return nil, err
	}
	buf := make([]fs.FileInfo, 1)
	n, err := lister.ListAt(buf, 0)
	if n > 0 {
		return buf[0], nil
	}
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	return nil, os.ErrNotExist
}

func (s *Server) listSandbox(p string) ([]fs.FileInfo, error) {
	lister, err := s.files.Filelist(&sftp.Request{Method: "List", Filepath: cleanDemoPath(p)})
	if err != nil {
		return nil, err
	}
	var all []fs.FileInfo
	var offset int64
	buf := make([]fs.FileInfo, 64)
	for {
		n, lerr := lister.ListAt(buf, offset)
		if n > 0 {
			all = append(all, buf[:n]...)
			offset += int64(n)
		}
		if lerr != nil {
			if errors.Is(lerr, io.EOF) {
				break
			}
			return nil, lerr
		}
		if n == 0 {
			break
		}
	}
	sort.Slice(all, func(i, j int) bool {
		return all[i].Name() < all[j].Name()
	})
	return all, nil
}

func (s *Server) readSandboxFile(p string) ([]byte, fs.FileInfo, error) {
	clean := cleanDemoPath(p)
	info, err := s.statSandbox(clean)
	if err != nil {
		return nil, nil, err
	}
	if info.IsDir() {
		return nil, nil, fmt.Errorf("%s: is a directory", clean)
	}
	ra, err := s.files.Fileread(&sftp.Request{Method: "Get", Filepath: clean})
	if err != nil {
		return nil, nil, err
	}
	if c, ok := ra.(io.Closer); ok {
		defer c.Close()
	}
	var out bytes.Buffer
	buf := make([]byte, 32*1024)
	var offset int64
	for {
		n, rerr := ra.ReadAt(buf, offset)
		if n > 0 {
			out.Write(buf[:n])
			offset += int64(n)
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				break
			}
			return nil, nil, rerr
		}
		if n == 0 {
			break
		}
	}
	return out.Bytes(), info, nil
}

func (s *Server) writeSandboxFile(p string, data []byte, mode uint32) error {
	clean := cleanDemoPath(p)
	// SSH_FXF_WRITE (0x02) | SSH_FXF_CREAT (0x08) | SSH_FXF_TRUNC (0x10)
	wa, err := s.files.Filewrite(&sftp.Request{Method: "Put", Filepath: clean, Flags: 0x02 | 0x08 | 0x10})
	if err != nil {
		return err
	}
	var writeErr error
	var offset int64
	for len(data) > 0 {
		n, werr := wa.WriteAt(data, offset)
		offset += int64(n)
		data = data[n:]
		if werr != nil {
			writeErr = werr
			break
		}
	}
	if c, ok := wa.(io.Closer); ok {
		if cerr := c.Close(); cerr != nil && writeErr == nil {
			writeErr = cerr
		}
	}
	if writeErr != nil {
		return writeErr
	}
	if mode != 0 {
		_ = s.setSandboxPerm(clean, mode)
	}
	return nil
}

func (s *Server) setSandboxPerm(p string, mode uint32) error {
	clean := cleanDemoPath(p)
	attrs := make([]byte, 8)
	binary.BigEndian.PutUint32(attrs[0:4], 0x00000004)
	binary.BigEndian.PutUint32(attrs[4:8], mode&0o7777)
	err := s.files.Filecmd(&sftp.Request{
		Method:   "Setstat",
		Filepath: clean,
		Attrs:    attrs,
	})
	if s.faults != nil {
		s.faults.setPerm(clean, mode)
	}
	return err
}

func (s *Server) mkdirPSandbox(p string) error {
	clean := cleanDemoPath(p)
	if clean == "/" || clean == Home {
		_, err := s.statSandbox(clean)
		return err
	}
	trimmed := strings.TrimPrefix(clean, "/")
	parts := strings.Split(trimmed, "/")
	cur := ""
	for _, part := range parts {
		if part == "" {
			continue
		}
		cur += "/" + part
		if info, err := s.statSandbox(cur); err == nil {
			if !info.IsDir() {
				return fmt.Errorf("%s: file exists and is not a directory", cur)
			}
			continue
		}
		if err := s.files.Filecmd(&sftp.Request{Method: "Mkdir", Filepath: cur}); err != nil {
			if _, serr := s.statSandbox(cur); serr != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Server) removeRecursiveSandbox(p string) error {
	clean := cleanDemoPath(p)
	if clean == "/" || clean == Home {
		return errors.New("refusing to remove demo root directory")
	}
	info, err := s.statSandbox(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if !info.IsDir() {
		if err := s.files.Filecmd(&sftp.Request{Method: "Remove", Filepath: clean}); err != nil {
			return err
		}
		s.faults.delPerm(clean)
		return nil
	}
	entries, err := s.listSandbox(clean)
	if err != nil {
		return err
	}
	for _, ent := range entries {
		child := path.Join(clean, ent.Name())
		if err := s.removeRecursiveSandbox(child); err != nil {
			return err
		}
	}
	if err := s.files.Filecmd(&sftp.Request{Method: "Rmdir", Filepath: clean}); err != nil {
		return err
	}
	s.faults.delPerm(clean)
	return nil
}

func (s *Server) execLS(channel ssh.Channel, args []string) {
	fullTime := false
	showAll := false
	var targets []string
	afterDash := false
	for _, arg := range args {
		if !afterDash && arg == "--" {
			afterDash = true
			continue
		}
		if !afterDash && arg == "--full-time" {
			fullTime = true
			continue
		}
		if !afterDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			if strings.ContainsRune(arg, 'a') {
				showAll = true
			}
			continue
		}
		targets = append(targets, arg)
	}
	if len(targets) == 0 {
		targets = []string{Home}
	}

	target := cleanDemoPath(targets[0])
	info, err := s.statSandbox(target)
	if err != nil {
		fmt.Fprintf(channel.Stderr(), "ls: cannot access '%s': %v\n", target, err)
		exit(channel, 2)
		return
	}

	var buf bytes.Buffer
	if !info.IsDir() {
		buf.WriteString(s.formatLSLine(target, info, info.Name(), fullTime))
		buf.WriteByte('\n')
		_, _ = channel.Write(buf.Bytes())
		exit(channel, 0)
		return
	}

	entries, err := s.listSandbox(target)
	if err != nil {
		fmt.Fprintf(channel.Stderr(), "ls: cannot open directory '%s': %v\n", target, err)
		exit(channel, 2)
		return
	}
	fmt.Fprintf(&buf, "total %d\n", len(entries))
	if showAll {
		buf.WriteString(s.formatLSLine(target, info, ".", fullTime))
		buf.WriteByte('\n')
		parent := path.Dir(target)
		pInfo := info
		if pi, perr := s.statSandbox(parent); perr == nil {
			pInfo = pi
		}
		buf.WriteString(s.formatLSLine(parent, pInfo, "..", fullTime))
		buf.WriteByte('\n')
	}
	for _, ent := range entries {
		if !showAll && strings.HasPrefix(ent.Name(), ".") {
			continue
		}
		buf.WriteString(s.formatLSLine(path.Join(target, ent.Name()), ent, ent.Name(), fullTime))
		buf.WriteByte('\n')
	}
	_, _ = channel.Write(buf.Bytes())
	exit(channel, 0)
}

func (s *Server) effectiveMode(fullPath string, info fs.FileInfo) fs.FileMode {
	mode := info.Mode()
	if ov, ok := s.faults.getPerm(fullPath); ok {
		typeBits := mode & fs.ModeType
		return typeBits | fs.FileMode(ov&0o777)
	}
	return mode
}

func (s *Server) formatLSLine(fullPath string, info fs.FileInfo, displayName string, fullTime bool) string {
	mode := s.effectiveMode(fullPath, info)
	perm := formatUnixMode(mode)
	links := 1
	size := info.Size()
	if info.IsDir() {
		links = 2
		if size == 0 {
			size = 4096
		}
	}
	mt := info.ModTime().UTC()
	var ts string
	if fullTime {
		ts = mt.Format("2006-01-02 15:04:05.000000000 +0000")
	} else {
		ts = mt.Format("Jan _2 15:04")
	}
	return fmt.Sprintf("%s %d %s %s %d %s %s", perm, links, User, User, size, ts, displayName)
}

func formatUnixMode(m fs.FileMode) string {
	buf := [10]byte{'-', '-', '-', '-', '-', '-', '-', '-', '-', '-'}
	if m.IsDir() {
		buf[0] = 'd'
	} else if m&fs.ModeSymlink != 0 {
		buf[0] = 'l'
	}
	perm := uint32(m.Perm())
	rwx := [3]byte{'r', 'w', 'x'}
	for i := 0; i < 9; i++ {
		if perm&(1<<uint(8-i)) != 0 {
			buf[1+i] = rwx[i%3]
		}
	}
	return string(buf[:])
}

func (s *Server) execSCP(channel ssh.Channel, args []string) {
	sink := false
	source := false
	var target string
	afterDash := false
	for _, arg := range args {
		if !afterDash && arg == "--" {
			afterDash = true
			continue
		}
		if !afterDash && strings.HasPrefix(arg, "-") {
			if strings.ContainsRune(arg, 't') {
				sink = true
			}
			if strings.ContainsRune(arg, 'f') {
				source = true
			}
			continue
		}
		target = arg
	}
	if target == "" || sink == source {
		fmt.Fprintln(channel.Stderr(), "scp: invalid mode or missing target")
		exit(channel, 1)
		return
	}
	if sink {
		s.execSCPSink(channel, target)
	} else {
		s.execSCPSource(channel, target)
	}
}

func writeSCPError(w io.Writer, msg string) {
	msg = strings.ReplaceAll(strings.TrimSpace(msg), "\n", " ")
	_, _ = fmt.Fprintf(w, "\x01%s\n", msg)
}

func readSCPAck(r io.Reader) error {
	var ack [1]byte
	if _, err := io.ReadFull(r, ack[:]); err != nil {
		return err
	}
	if ack[0] == 0 {
		return nil
	}
	msg, _ := bufio.NewReader(r).ReadString('\n')
	return fmt.Errorf("scp client error (%d): %s", ack[0], strings.TrimSpace(msg))
}

func (s *Server) execSCPSink(channel ssh.Channel, rawTarget string) {
	target := cleanDemoPath(rawTarget)
	targetIsDir := false
	if info, err := s.statSandbox(target); err == nil && info.IsDir() {
		targetIsDir = true
	} else if strings.HasSuffix(strings.ReplaceAll(rawTarget, "\\", "/"), "/") {
		targetIsDir = true
	}

	br := bufio.NewReader(channel)
	dirStack := []string{target}
	if _, err := channel.Write([]byte{0}); err != nil {
		exit(channel, 1)
		return
	}

	for {
		line, err := br.ReadString('\n')
		if err != nil {
			if errors.Is(err, io.EOF) && line == "" {
				exit(channel, 0)
				return
			}
			writeSCPError(channel, err.Error())
			exit(channel, 1)
			return
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			continue
		}
		switch line[0] {
		case 'T':
			if _, err := channel.Write([]byte{0}); err != nil {
				exit(channel, 1)
				return
			}
		case 'E':
			if len(dirStack) > 1 {
				dirStack = dirStack[:len(dirStack)-1]
			}
			if _, err := channel.Write([]byte{0}); err != nil {
				exit(channel, 1)
				return
			}
		case 'D':
			fields := strings.SplitN(line[1:], " ", 3)
			if len(fields) != 3 {
				writeSCPError(channel, "malformed D header")
				exit(channel, 1)
				return
			}
			name := filepath.Base(strings.ReplaceAll(fields[2], "\\", "/"))
			if name == "" || name == "." || name == ".." {
				writeSCPError(channel, "invalid directory name")
				exit(channel, 1)
				return
			}
			newDir := path.Join(dirStack[len(dirStack)-1], name)
			if err := s.mkdirPSandbox(newDir); err != nil {
				writeSCPError(channel, err.Error())
				exit(channel, 1)
				return
			}
			dirStack = append(dirStack, newDir)
			if _, err := channel.Write([]byte{0}); err != nil {
				exit(channel, 1)
				return
			}
		case 'C':
			fields := strings.SplitN(line[1:], " ", 3)
			if len(fields) != 3 {
				writeSCPError(channel, "malformed C header")
				exit(channel, 1)
				return
			}
			modeVal, perr := strconv.ParseUint(fields[0], 8, 32)
			sizeVal, serr := strconv.ParseInt(fields[1], 10, 64)
			name := path.Base(strings.ReplaceAll(fields[2], "\\", "/"))
			if perr != nil || serr != nil || sizeVal < 0 || name == "" || name == "." || name == ".." {
				writeSCPError(channel, "invalid file metadata")
				exit(channel, 1)
				return
			}
			if _, err := channel.Write([]byte{0}); err != nil {
				exit(channel, 1)
				return
			}
			payload := make([]byte, sizeVal)
			if _, err := io.ReadFull(br, payload); err != nil {
				writeSCPError(channel, err.Error())
				exit(channel, 1)
				return
			}
			var trailer [1]byte
			if _, err := io.ReadFull(br, trailer[:]); err != nil {
				writeSCPError(channel, err.Error())
				exit(channel, 1)
				return
			}
			if trailer[0] != 0 {
				writeSCPError(channel, "missing trailing null byte")
				exit(channel, 1)
				return
			}
			dest := dirStack[len(dirStack)-1]
			if len(dirStack) > 1 || targetIsDir {
				dest = path.Join(dest, name)
			}
			if err := s.writeSandboxFile(dest, payload, uint32(modeVal)); err != nil {
				writeSCPError(channel, err.Error())
				exit(channel, 1)
				return
			}
			if _, err := channel.Write([]byte{0}); err != nil {
				exit(channel, 1)
				return
			}
		default:
			writeSCPError(channel, fmt.Sprintf("unsupported scp directive %q", line[0]))
			exit(channel, 1)
			return
		}
	}
}

func (s *Server) execSCPSource(channel ssh.Channel, rawTarget string) {
	if err := readSCPAck(channel); err != nil {
		exit(channel, 1)
		return
	}
	target := cleanDemoPath(rawTarget)
	data, info, err := s.readSandboxFile(target)
	if err != nil {
		writeSCPError(channel, err.Error())
		fmt.Fprintf(channel.Stderr(), "scp: %s: %v\n", target, err)
		exit(channel, 1)
		return
	}
	mode := s.effectiveMode(target, info).Perm()
	if mode == 0 {
		mode = 0o644
	}
	header := fmt.Sprintf("C%04o %d %s\n", mode, len(data), path.Base(target))
	if _, err := io.WriteString(channel, header); err != nil {
		exit(channel, 1)
		return
	}
	if err := readSCPAck(channel); err != nil {
		exit(channel, 1)
		return
	}
	if _, err := channel.Write(data); err != nil {
		exit(channel, 1)
		return
	}
	if _, err := channel.Write([]byte{0}); err != nil {
		exit(channel, 1)
		return
	}
	if err := readSCPAck(channel); err != nil {
		exit(channel, 1)
		return
	}
	exit(channel, 0)
}

func (s *Server) execMkdir(channel ssh.Channel, args []string) {
	var targets []string
	afterDash := false
	for _, arg := range args {
		if !afterDash && arg == "--" {
			afterDash = true
			continue
		}
		if !afterDash && strings.HasPrefix(arg, "-") {
			continue
		}
		targets = append(targets, arg)
	}
	for _, t := range targets {
		if err := s.mkdirPSandbox(t); err != nil {
			fmt.Fprintf(channel.Stderr(), "mkdir: cannot create directory '%s': %v\n", t, err)
			exit(channel, 1)
			return
		}
	}
	exit(channel, 0)
}

func (s *Server) execRM(channel ssh.Channel, args []string) {
	var targets []string
	afterDash := false
	for _, arg := range args {
		if !afterDash && arg == "--" {
			afterDash = true
			continue
		}
		if !afterDash && strings.HasPrefix(arg, "-") {
			continue
		}
		targets = append(targets, arg)
	}
	for _, t := range targets {
		if err := s.removeRecursiveSandbox(t); err != nil {
			fmt.Fprintf(channel.Stderr(), "rm: cannot remove '%s': %v\n", t, err)
			exit(channel, 1)
			return
		}
	}
	exit(channel, 0)
}

func (s *Server) execMV(channel ssh.Channel, args []string) {
	var paths []string
	afterDash := false
	for _, arg := range args {
		if !afterDash && arg == "--" {
			afterDash = true
			continue
		}
		if !afterDash && strings.HasPrefix(arg, "-") {
			continue
		}
		paths = append(paths, arg)
	}
	if len(paths) < 2 {
		fmt.Fprintln(channel.Stderr(), "mv: missing file operand")
		exit(channel, 1)
		return
	}
	src := cleanDemoPath(paths[0])
	dst := cleanDemoPath(paths[1])
	if info, err := s.statSandbox(dst); err == nil && info.IsDir() {
		dst = path.Join(dst, path.Base(src))
	}
	if err := s.files.Filecmd(&sftp.Request{Method: "Rename", Filepath: src, Target: dst}); err != nil {
		fmt.Fprintf(channel.Stderr(), "mv: cannot rename '%s' to '%s': %v\n", src, dst, err)
		exit(channel, 1)
		return
	}
	if ov, ok := s.faults.getPerm(src); ok {
		s.faults.delPerm(src)
		s.faults.setPerm(dst, ov)
	}
	exit(channel, 0)
}

func (s *Server) execChmod(channel ssh.Channel, args []string) {
	recursive := false
	var rest []string
	afterDash := false
	for _, arg := range args {
		if !afterDash && arg == "--" {
			afterDash = true
			continue
		}
		if !afterDash && strings.HasPrefix(arg, "-") {
			if strings.ContainsRune(arg, 'R') {
				recursive = true
			}
			continue
		}
		rest = append(rest, arg)
	}
	if len(rest) < 2 {
		fmt.Fprintln(channel.Stderr(), "chmod: missing operand")
		exit(channel, 1)
		return
	}
	modeVal, err := strconv.ParseUint(rest[0], 8, 32)
	if err != nil {
		fmt.Fprintf(channel.Stderr(), "chmod: invalid mode '%s'\n", rest[0])
		exit(channel, 1)
		return
	}
	for _, t := range rest[1:] {
		if err := s.chmodSandbox(cleanDemoPath(t), uint32(modeVal), recursive); err != nil {
			fmt.Fprintf(channel.Stderr(), "chmod: cannot access '%s': %v\n", t, err)
			exit(channel, 1)
			return
		}
	}
	exit(channel, 0)
}

func (s *Server) chmodSandbox(target string, mode uint32, recursive bool) error {
	info, err := s.statSandbox(target)
	if err != nil {
		return err
	}
	if err := s.setSandboxPerm(target, mode); err != nil {
		return err
	}
	if recursive && info.IsDir() {
		entries, err := s.listSandbox(target)
		if err != nil {
			return err
		}
		for _, ent := range entries {
			if err := s.chmodSandbox(path.Join(target, ent.Name()), mode, true); err != nil {
				return err
			}
		}
	}
	return nil
}
