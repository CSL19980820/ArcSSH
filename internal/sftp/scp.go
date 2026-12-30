package sftp

import (
	"arcssh/internal/model"
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// Candidate paths probed when opening an explicit sudo SFTP session.
var sudoSftpServerCandidates = []string{
	"/usr/lib/openssh/sftp-server",
	"/usr/libexec/openssh/sftp-server",
	"/usr/lib/ssh/sftp-server",
	"/usr/libexec/sftp-server",
	"/usr/lib/sftp-server",
	"/usr/sbin/sftp-server",
}

// IsSftpSubsystemDenied returns true when an error indicates the remote SSH server
// disabled or lacks the SFTP subsystem so callers may fall back to SCP mode.
func IsSftpSubsystemDenied(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "server denied the sftp subsystem") ||
		strings.Contains(msg, "subsystem request failed") ||
		strings.Contains(msg, "sftp subsystem") && strings.Contains(msg, "denied")
}

// OpenRequiredSudoSFTP explicitly opens a root-elevated SFTP subsystem via `sudo -S`.
// Contract: it NEVER silently downgrades to non-sudo SFTP when probing or elevation fails.
func OpenRequiredSudoSFTP(ctx context.Context, client *ssh.Client, sudoPassword string) (*sftp.Client, func(), error) {
	if client == nil {
		return nil, nil, errors.New("SSH client is required for sudo SFTP")
	}
	serverBin, err := probeRemoteSftpServer(ctx, client)
	if err != nil {
		return nil, nil, fmt.Errorf("sudo SFTP failed (no downgrade allowed): %w", err)
	}

	sess, err := client.NewSession()
	if err != nil {
		return nil, nil, fmt.Errorf("open SSH session for sudo SFTP: %w", err)
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		return nil, nil, err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		_ = sess.Close()
		return nil, nil, err
	}
	var stderrBuf bytes.Buffer
	sess.Stderr = &stderrBuf

	// -S reads password from stdin, -p '' suppresses prompt noise on stderr/stdout.
	cmd := "sudo -S -p '' " + ShellQuote(serverBin)
	if err := sess.Start(cmd); err != nil {
		_ = sess.Close()
		return nil, nil, fmt.Errorf("start sudo SFTP failed (no downgrade allowed): %w", err)
	}

	if sudoPassword != "" {
		pw := []byte(sudoPassword + "\n")
		_, writeErr := stdin.Write(pw)
		clear(pw)
		if writeErr != nil {
			_ = sess.Close()
			return nil, nil, fmt.Errorf("write sudo password failed (no downgrade allowed): %w", writeErr)
		}
	}

	stop := context.AfterFunc(ctx, func() { _ = sess.Close() })
	defer stop()

	sftpClient, err := sftp.NewClientPipe(stdout, stdin, ClientOptions()...)
	if err != nil {
		_ = sess.Close()
		detail := strings.TrimSpace(stderrBuf.String())
		if detail != "" {
			return nil, nil, fmt.Errorf("sudo SFTP handshake failed (no downgrade allowed): %s (%w)", detail, err)
		}
		return nil, nil, fmt.Errorf("sudo SFTP handshake failed (no downgrade allowed): %w", err)
	}

	cleanup := sync.OnceFunc(func() {
		_ = sftpClient.Close()
		_ = stdin.Close()
		_ = sess.Close()
	})
	return sftpClient, cleanup, nil
}

func probeRemoteSftpServer(ctx context.Context, client *ssh.Client) (string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	sess, err := client.NewSession()
	if err != nil {
		return "", err
	}
	defer sess.Close()
	stop := context.AfterFunc(probeCtx, func() { _ = sess.Close() })
	defer stop()

	var parts []string
	for _, p := range sudoSftpServerCandidates {
		parts = append(parts, fmt.Sprintf("[ -x %s ] && echo %s && exit 0", ShellQuote(p), ShellQuote(p)))
	}
	parts = append(parts, "command -v sftp-server 2>/dev/null")
	script := strings.Join(parts, "; ")

	out, err := sess.Output(script)
	if err != nil && len(bytes.TrimSpace(out)) == 0 {
		return "", errors.New("remote sftp-server binary not found in standard paths")
	}
	bin := strings.TrimSpace(string(out))
	if idx := strings.IndexByte(bin, '\n'); idx >= 0 {
		bin = strings.TrimSpace(bin[:idx])
	}
	if bin == "" || !strings.HasPrefix(bin, "/") {
		return "", errors.New("remote sftp-server binary not found")
	}
	return bin, nil
}

// ScpClient provides fallback directory browsing and SCP file transfers over SSH exec
// for restricted appliances/routers where the SFTP subsystem is disabled.
type ScpClient struct {
	Client           *ssh.Client
	FilenameEncoding string
}

func (c *ScpClient) exec(ctx context.Context, command string) (string, string, error) {
	if c == nil || c.Client == nil {
		return "", "", errors.New("SSH client is nil")
	}
	sess, err := c.Client.NewSession()
	if err != nil {
		return "", "", err
	}
	defer sess.Close()
	stop := context.AfterFunc(ctx, func() { _ = sess.Close() })
	defer stop()

	var stdout, stderr bytes.Buffer
	sess.Stdout = &stdout
	sess.Stderr = &stderr
	err = sess.Run(command)
	return stdout.String(), stderr.String(), err
}

// List enumerates a remote directory using `ls -la` over SSH exec.
func (c *ScpClient) List(ctx context.Context, dir string, showHidden bool) ([]model.SftpEntry, error) {
	if dir == "" {
		dir = "/"
	}
	quoted := ShellQuote(dir)
	cmd := fmt.Sprintf("LC_ALL=C ls -la --full-time %s 2>/dev/null || LC_ALL=C ls -la %s", quoted, quoted)
	stdout, stderr, err := c.exec(ctx, cmd)
	if err != nil && strings.TrimSpace(stdout) == "" {
		msg := strings.TrimSpace(stderr)
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("SCP fallback list %q: %s", dir, msg)
	}
	entries := ParseLsOutput(dir, stdout, showHidden)
	enc := NormalizeFilenameEncoding(c.FilenameEncoding)
	for i := range entries {
		rawPath := path.Join(dir, entries[i].Name)
		entries[i].RawPath = rawPath
		if enc != "utf-8" {
			entries[i].Name = DecodeRemoteFilename(entries[i].Name, enc)
			entries[i].Path = path.Join(dir, entries[i].Name)
			if entries[i].LinkTarget != "" {
				entries[i].LinkTarget = DecodeRemoteFilename(entries[i].LinkTarget, enc)
			}
		}
	}
	return entries, nil
}

// ParseLsOutput parses GNU/BSD/BusyBox `ls -la` or `ls -la --full-time` output into SftpEntry items.
func ParseLsOutput(dir, output string, showHidden bool) []model.SftpEntry {
	lines := strings.Split(strings.ReplaceAll(output, "\r\n", "\n"), "\n")
	entries := make([]model.SftpEntry, 0, len(lines))
	nowYear := time.Now().Year()

	for _, rawLine := range lines {
		line := strings.TrimRight(rawLine, "\r")
		if line == "" || strings.HasPrefix(line, "total ") {
			continue
		}
		if len(line) < 10 {
			continue
		}
		fileType := line[0]
		if fileType != '-' && fileType != 'd' && fileType != 'l' && fileType != 'c' && fileType != 'b' && fileType != 'p' && fileType != 's' {
			continue
		}
		entry, ok := parseSingleLsLine(dir, line, nowYear)
		if !ok {
			continue
		}
		if entry.Name == "." || entry.Name == ".." {
			continue
		}
		if !showHidden && strings.HasPrefix(entry.Name, ".") {
			continue
		}
		entries = append(entries, entry)
	}

	slices.SortFunc(entries, func(a, b model.SftpEntry) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Name, b.Name)
	})
	return entries
}

func parseSingleLsLine(dir, line string, nowYear int) (model.SftpEntry, bool) {
	// Parse fields sequentially while preserving spaces inside the final filename token.
	tokens := make([]string, 0, 9)
	positions := make([]int, 0, 9)
	i := 0
	n := len(line)
	for len(tokens) < 8 && i < n {
		for i < n && (line[i] == ' ' || line[i] == '\t') {
			i++
		}
		if i >= n {
			break
		}
		start := i
		for i < n && line[i] != ' ' && line[i] != '\t' {
			i++
		}
		tokens = append(tokens, line[start:i])
		positions = append(positions, start)
	}
	if len(tokens) < 8 {
		return model.SftpEntry{}, false
	}
	modeStr := tokens[0]
	size, err := strconv.ParseInt(tokens[4], 10, 64)
	if err != nil {
		// Device nodes (major, minor) have extra token; skip cleanly.
		return model.SftpEntry{}, false
	}

	var modTime int64
	var nameStart int

	// Detect `--full-time`: tokens[5]="2025-01-02", tokens[6]="15:04:05.000000000", tokens[7]="+0800"
	if len(tokens[5]) == 10 && tokens[5][4] == '-' && tokens[5][7] == '-' && strings.Contains(tokens[6], ":") {
		// Consume optional timezone token (already in tokens[7]) then name begins after it.
		tsStr := tokens[5] + " " + tokens[6]
		if dot := strings.IndexByte(tokens[6], '.'); dot >= 0 {
			tsStr = tokens[5] + " " + tokens[6][:dot]
		}
		if t, parseErr := time.Parse("2006-01-02 15:04:05", tsStr); parseErr == nil {
			modTime = t.UnixMilli()
		}
		// Advance past whitespace after token[7].
		pos := positions[7] + len(tokens[7])
		for pos < n && (line[pos] == ' ' || line[pos] == '\t') {
			pos++
		}
		nameStart = pos
	} else {
		// Classic ls: tokens[5]="Jan", tokens[6]="02", tokens[7]="15:04" or "2024"
		dateStr := fmt.Sprintf("%s %s %s", tokens[5], tokens[6], tokens[7])
		if strings.Contains(tokens[7], ":") {
			if t, parseErr := time.Parse("2006 Jan 2 15:04", fmt.Sprintf("%d %s", nowYear, dateStr)); parseErr == nil {
				modTime = t.UnixMilli()
			}
		} else {
			if t, parseErr := time.Parse("Jan 2 2006", dateStr); parseErr == nil {
				modTime = t.UnixMilli()
			}
		}
		pos := positions[7] + len(tokens[7])
		for pos < n && (line[pos] == ' ' || line[pos] == '\t') {
			pos++
		}
		nameStart = pos
	}

	if nameStart >= n {
		return model.SftpEntry{}, false
	}
	rawName := line[nameStart:]
	isLink := modeStr[0] == 'l'
	linkTarget := ""
	name := rawName
	if isLink {
		if idx := strings.Index(rawName, " -> "); idx >= 0 {
			name = rawName[:idx]
			linkTarget = rawName[idx+4:]
		}
	}
	if name == "" {
		return model.SftpEntry{}, false
	}

	perm := parseUnixModeBits(modeStr)
	return model.SftpEntry{
		Name:       name,
		Path:       path.Join(dir, name),
		IsDir:      modeStr[0] == 'd',
		IsSymlink:  isLink,
		LinkTarget: linkTarget,
		Size:       size,
		Mode:       modeStr,
		PermOctal:  fmt.Sprintf("%04o", perm),
		ModTime:    modTime,
	}, true
}

func parseUnixModeBits(modeStr string) uint32 {
	if len(modeStr) < 10 {
		return 0
	}
	var perm uint32
	if modeStr[1] == 'r' {
		perm |= 0400
	}
	if modeStr[2] == 'w' {
		perm |= 0200
	}
	switch modeStr[3] {
	case 'x':
		perm |= 0100
	case 's':
		perm |= 04100
	case 'S':
		perm |= 04000
	}
	if modeStr[4] == 'r' {
		perm |= 0040
	}
	if modeStr[5] == 'w' {
		perm |= 0020
	}
	switch modeStr[6] {
	case 'x':
		perm |= 0010
	case 's':
		perm |= 02010
	case 'S':
		perm |= 02000
	}
	if modeStr[7] == 'r' {
		perm |= 0004
	}
	if modeStr[8] == 'w' {
		perm |= 0002
	}
	switch modeStr[9] {
	case 'x':
		perm |= 0001
	case 't':
		perm |= 01001
	case 'T':
		perm |= 01000
	}
	return perm
}

// SCP protocol stream primitives (exported for unit tests over net.Pipe / io.Pipe).

func readScpAck(r *bufio.Reader) error {
	b, err := r.ReadByte()
	if err != nil {
		return fmt.Errorf("read SCP ack: %w", err)
	}
	switch b {
	case 0:
		return nil
	case 1, 2:
		msg, _ := r.ReadString('\n')
		return fmt.Errorf("remote SCP error (%d): %s", b, strings.TrimSpace(msg))
	default:
		return fmt.Errorf("unexpected SCP response byte: 0x%02x", b)
	}
}

func writeScpBlock(w io.Writer, data []byte) (int, error) {
	n, err := w.Write(data)
	if err == nil && n != len(data) {
		err = io.ErrShortWrite
	}
	return n, err
}

// ScpSendStream writes a single file over an already-started `scp -t` pipe pair.
func ScpSendStream(ctx context.Context, stdin io.Writer, stdout io.Reader, fileName string, mode os.FileMode, size int64, body io.Reader, onProgress func(int64)) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if fileName == "" || strings.ContainsAny(fileName, "/\\\r\n\x00") {
		return fmt.Errorf("invalid SCP file name %q", fileName)
	}
	br := bufio.NewReader(stdout)
	if err := readScpAck(br); err != nil {
		return err
	}
	perm := mode.Perm()
	if perm == 0 {
		perm = 0644
	}
	header := fmt.Sprintf("C%04o %d %s\n", perm, size, fileName)
	if _, err := writeScpBlock(stdin, []byte(header)); err != nil {
		return err
	}
	if err := readScpAck(br); err != nil {
		return err
	}
	buf := make([]byte, 64<<10)
	var sent int64
	for sent < size {
		if err := ctx.Err(); err != nil {
			return err
		}
		toRead := int64(len(buf))
		if rem := size - sent; rem < toRead {
			toRead = rem
		}
		n, rErr := body.Read(buf[:toRead])
		if n > 0 {
			written, wErr := writeScpBlock(stdin, buf[:n])
			sent += int64(written)
			if onProgress != nil && written > 0 {
				onProgress(int64(written))
			}
			if wErr != nil {
				return wErr
			}
		}
		if rErr == io.EOF {
			break
		}
		if rErr != nil {
			return rErr
		}
	}
	if sent != size {
		return fmt.Errorf("short read during SCP send: sent %d of %d bytes", sent, size)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := writeScpBlock(stdin, []byte{0}); err != nil {
		return err
	}
	return readScpAck(br)
}

// ScpReceiveStream reads a single file over an already-started `scp -f` pipe pair.
func ScpReceiveStream(ctx context.Context, stdin io.Writer, stdout io.Reader, dst io.Writer, onProgress func(int64)) (string, int64, error) {
	if err := ctx.Err(); err != nil {
		return "", 0, err
	}
	br := bufio.NewReader(stdout)
	// Signal ready to receive file header.
	if _, err := writeScpBlock(stdin, []byte{0}); err != nil {
		return "", 0, err
	}
	for {
		if err := ctx.Err(); err != nil {
			return "", 0, err
		}
		b, err := br.ReadByte()
		if err != nil {
			return "", 0, fmt.Errorf("read SCP header tag: %w", err)
		}
		switch b {
		case 1, 2:
			msg, _ := br.ReadString('\n')
			return "", 0, fmt.Errorf("remote SCP error (%d): %s", b, strings.TrimSpace(msg))
		case 'T':
			// Timestamp line: ignore and ack.
			if _, err := br.ReadString('\n'); err != nil {
				return "", 0, err
			}
			if _, err := writeScpBlock(stdin, []byte{0}); err != nil {
				return "", 0, err
			}
			continue
		case 'C':
			line, err := br.ReadString('\n')
			if err != nil {
				return "", 0, err
			}
			fields := strings.SplitN(strings.TrimRight(line, "\r\n"), " ", 3)
			if len(fields) != 3 {
				return "", 0, fmt.Errorf("malformed SCP file header %q", line)
			}
			size, err := strconv.ParseInt(fields[1], 10, 64)
			if err != nil || size < 0 {
				return "", 0, fmt.Errorf("invalid SCP file size %q", fields[1])
			}
			name := fields[2]
			// Ack header, start receiving body.
			if _, err := writeScpBlock(stdin, []byte{0}); err != nil {
				return "", 0, err
			}
			buf := make([]byte, 64<<10)
			var received int64
			for received < size {
				if err := ctx.Err(); err != nil {
					return name, received, err
				}
				toRead := int64(len(buf))
				if rem := size - received; rem < toRead {
					toRead = rem
				}
				n, rErr := br.Read(buf[:toRead])
				if n > 0 {
					written, wErr := writeScpBlock(dst, buf[:n])
					received += int64(written)
					if onProgress != nil && written > 0 {
						onProgress(int64(written))
					}
					if wErr != nil {
						return name, received, wErr
					}
				}
				if rErr != nil {
					return name, received, rErr
				}
			}
			if err := ctx.Err(); err != nil {
				return name, received, err
			}
			if err := readScpAck(br); err != nil {
				return name, received, err
			}
			// Send final completion ack.
			_, err = writeScpBlock(stdin, []byte{0})
			return name, received, err
		default:
			return "", 0, fmt.Errorf("unexpected SCP protocol directive: %q", b)
		}
	}
}

// UploadFile transfers a single local file to remotePath via SCP.
func (c *ScpClient) UploadFile(ctx context.Context, localPath, remotePath string, onProgress func(int64)) error {
	f, err := os.Open(localPath)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%q is not a regular file", localPath)
	}
	sess, err := c.Client.NewSession()
	if err != nil {
		return err
	}
	defer sess.Close()
	stop := context.AfterFunc(ctx, func() { _ = sess.Close() })
	defer stop()

	stdin, err := sess.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		return err
	}
	remoteDir := path.Dir(remotePath)
	remoteName := path.Base(remotePath)
	if err := sess.Start("scp -t " + ShellQuote(remoteDir)); err != nil {
		return err
	}
	sendErr := ScpSendStream(ctx, stdin, stdout, remoteName, info.Mode(), info.Size(), f, onProgress)
	_ = stdin.Close()
	waitErr := sess.Wait()
	return errors.Join(sendErr, waitErr)
}

// DownloadFile transfers a single remote file to localPath via SCP with atomic temp commit.
func (c *ScpClient) DownloadFile(ctx context.Context, remotePath, localPath string, onProgress func(int64)) error {
	if err := os.MkdirAll(filepath.Dir(localPath), 0755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(localPath), ".arcssh-scp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanupTmp := true
	defer func() {
		_ = tmp.Close()
		if cleanupTmp {
			_ = os.Remove(tmpName)
		}
	}()

	sess, err := c.Client.NewSession()
	if err != nil {
		return err
	}
	defer sess.Close()
	stop := context.AfterFunc(ctx, func() { _ = sess.Close() })
	defer stop()

	stdin, err := sess.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		return err
	}
	if err := sess.Start("scp -f " + ShellQuote(remotePath)); err != nil {
		return err
	}
	_, _, recvErr := ScpReceiveStream(ctx, stdin, stdout, tmp, onProgress)
	_ = stdin.Close()
	waitErr := sess.Wait()
	if err := errors.Join(recvErr, waitErr, tmp.Close(), ctx.Err()); err != nil {
		return err
	}
	if err := os.Rename(tmpName, localPath); err != nil {
		return err
	}
	cleanupTmp = false
	return nil
}

func (c *ScpClient) Mkdir(ctx context.Context, target string) error {
	_, stderr, err := c.exec(ctx, "mkdir -p -- "+ShellQuote(target))
	if err != nil {
		return fmt.Errorf("SCP mkdir: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return nil
}

func (c *ScpClient) Remove(ctx context.Context, target string) error {
	cleaned := path.Clean(strings.TrimRight(target, "/"))
	if cleaned == "" || cleaned == "/" || cleaned == "." {
		return errors.New("cannot delete root or current directory")
	}
	_, stderr, err := c.exec(ctx, "rm -rf -- "+ShellQuote(cleaned))
	if err != nil {
		return fmt.Errorf("SCP delete: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return nil
}

func (c *ScpClient) Rename(ctx context.Context, oldPath, newPath string) error {
	_, stderr, err := c.exec(ctx, "mv -- "+ShellQuote(oldPath)+" "+ShellQuote(newPath))
	if err != nil {
		return fmt.Errorf("SCP rename: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return nil
}

func (c *ScpClient) Chmod(ctx context.Context, target, octal string, recursive bool) error {
	flag := ""
	if recursive {
		flag = "-R "
	}
	_, stderr, err := c.exec(ctx, fmt.Sprintf("chmod %s%s -- %s", flag, ShellQuote(octal), ShellQuote(target)))
	if err != nil {
		return fmt.Errorf("SCP chmod: %s (%w)", strings.TrimSpace(stderr), err)
	}
	return nil
}
