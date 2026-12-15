package demo

import (
	"archive/tar"
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/service"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const User = "ops"
const Password = "arcssh-demo"

type Server struct {
	health         *http.Server
	healthListener net.Listener
	healthDone     chan error
	listener       net.Listener
	files          *filesystem
	sshConfig      *ssh.ServerConfig
	Port           int
	mu             sync.Mutex
	closing        bool
	clients        map[net.Conn]struct{}
	wg             sync.WaitGroup
	samples        atomic.Uint64
	serviceSamples atomic.Uint64
	opts           Options
	faults         *faultState
}

func Start(root string) (*Server, error) {
	return StartWithOptions(root, optionsFromEnv())
}

func StartWithOptions(root string, opts Options) (*Server, error) {
	files, err := newFilesystem(root)
	if err != nil {
		return nil, err
	}
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		files.root.Close()
		return nil, err
	}
	signer, err := ssh.NewSignerFromKey(private)
	if err != nil {
		files.root.Close()
		return nil, err
	}
	config := &ssh.ServerConfig{PasswordCallback: func(meta ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
		if meta.User() != User || subtle.ConstantTimeCompare(password, []byte(Password)) != 1 {
			return nil, errors.New("invalid demo credentials")
		}
		return nil, nil
	}}
	if opts.KBI {
		configureKBIAuth(config)
	}
	config.AddHostKey(signer)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		files.root.Close()
		return nil, err
	}
	s := &Server{listener: listener, files: files, sshConfig: config, Port: listener.Addr().(*net.TCPAddr).Port, clients: make(map[net.Conn]struct{}), opts: opts, faults: newFaultState()}
	if err := s.startHealth(); err != nil {
		return nil, errors.Join(err, listener.Close(), files.root.Close())
	}
	s.wg.Go(s.accept)
	return s, nil
}

func (s *Server) Close() error {
	s.mu.Lock()
	s.closing = true
	listenErr := s.listener.Close()
	for conn := range s.clients {
		conn.Close()
	}
	s.mu.Unlock()
	healthErr := s.health.Close()
	s.wg.Wait()
	return errors.Join(listenErr, healthErr, <-s.healthDone, s.files.root.Close())
}

func (s *Server) Host(name, group string) model.HostConfig {
	return model.HostConfig{Name: name, GroupID: group, Host: "127.0.0.1", Port: s.Port, OSHint: "rocky",
		Auth: model.AuthConfig{Method: "password", Username: User, Password: Password, AuthOrder: []string{"key", "password", "keyboard-interactive"}}, Proxy: model.ProxyConfig{Type: "none"},
		Prefs: model.HostPrefs{TimeoutMs: 5000, KeepaliveMs: 5000, KeepaliveMaxCount: 3, TermType: "xterm-256color", Encoding: "utf-8", DefaultRemoteDir: Home, FollowCwd: true, MonitorIntervalMs: 2000, OpenFilesByDefault: true, OpenMonitorByDefault: false},
	}
}

func (s *Server) accept() {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		if s.closing {
			s.mu.Unlock()
			conn.Close()
			return
		}
		s.clients[conn] = struct{}{}
		s.wg.Go(func() {
			defer conn.Close()
			defer func() {
				s.mu.Lock()
				delete(s.clients, conn)
				s.mu.Unlock()
			}()
			s.serve(conn)
		})
		s.mu.Unlock()
	}
}

func (s *Server) serve(conn net.Conn) {
	if err := conn.SetDeadline(time.Now().Add(15 * time.Second)); err != nil {
		return
	}
	client, channels, requests, err := ssh.NewServerConn(conn, s.sshConfig)
	if err != nil {
		return
	}
	defer client.Close()
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return
	}
	var handlers sync.WaitGroup
	defer handlers.Wait()
	handlers.Go(func() {
		for req := range requests {
			if req.WantReply && req.Reply(req.Type == "keepalive@openssh.com", nil) != nil {
				return
			}
		}
	})
	guard := s.newConnSessionGuard()
	for incoming := range channels {
		if incoming.ChannelType() == "session" && !guard.tryAcquire() {
			_ = incoming.Reject(ssh.Prohibited, "only one session channel permitted")
			continue
		}
		handlers.Go(func() {
			switch incoming.ChannelType() {
			case "session":
				defer guard.release()
				s.session(incoming, conn)
			case "direct-tcpip":
				s.forward(incoming)
			default:
				incoming.Reject(ssh.UnknownChannelType, "unsupported channel")
			}
		})
	}
}

type directTCPIP struct {
	Host       string
	Port       uint32
	Origin     string
	OriginPort uint32
}

func (s *Server) forward(incoming ssh.NewChannel) {
	var request directTCPIP
	if err := ssh.Unmarshal(incoming.ExtraData(), &request); err != nil || request.Host != "127.0.0.1" || (request.Port != uint32(s.Port) && request.Port != uint32(s.HealthPort())) {
		incoming.Reject(ssh.Prohibited, "demo forwarding is restricted to this SSH server")
		return
	}
	to, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.FormatUint(uint64(request.Port), 10)), time.Second)
	if err != nil {
		incoming.Reject(ssh.ConnectionFailed, "demo forward failed")
		return
	}
	defer to.Close()
	channel, requests, err := incoming.Accept()
	if err != nil {
		return
	}
	defer channel.Close()
	var pipes sync.WaitGroup
	pipes.Go(func() { ssh.DiscardRequests(requests) })
	pipes.Go(func() {
		io.Copy(to, channel)
		to.Close()
	})
	io.Copy(channel, to)
	channel.Close()
	pipes.Wait()
}

func (s *Server) session(incoming ssh.NewChannel, conn net.Conn) {
	channel, requests, err := incoming.Accept()
	if err != nil {
		return
	}
	defer channel.Close()
	var work sync.WaitGroup
	started := false
	for req := range requests {
		accepted := false
		switch req.Type {
		case "pty-req", "window-change", "env":
			accepted = true
		case "exec", "shell", "subsystem":
			if started {
				break
			}
			var payload struct{ Value string }
			if req.Type != "shell" && ssh.Unmarshal(req.Payload, &payload) != nil {
				break
			}
			if req.Type == "subsystem" && (payload.Value != "sftp" || s.opts.SCPOnly) {
				break
			}
			accepted = true
			started = true
			if req.WantReply && req.Reply(true, nil) != nil {
				break
			}
			work.Go(func() {
				defer channel.Close()
				switch req.Type {
				case "exec":
					s.exec(channel, payload.Value)
				case "shell":
					s.shell(channel, conn)
				case "subsystem":
					if s.opts.SFTPStall {
						s.stallChannel(channel)
						break
					}
					h := s.files
					server := sftp.NewRequestServer(channel, sftp.Handlers{FileGet: h, FilePut: h, FileCmd: h, FileList: h}, sftp.WithStartDirectory(Home))
					defer server.Close()
					if err := server.Serve(); err != nil && !errors.Is(err, io.EOF) {
						fmt.Fprintln(channel.Stderr(), err)
					}
				}
			})
			continue
		}
		if req.WantReply && req.Reply(accepted, nil) != nil {
			break
		}
	}
	channel.Close()
	work.Wait()
}

const demoIdentity = "@@os\nNAME=\"Rocky Linux\"\nVERSION=\"9.4 (Blue Onyx)\"\n@@uname\nLinux x86_64\n@@cwd\n" + Home + "\n"

func exit(channel ssh.Channel, code uint32) {
	channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Code uint32 }{code}))
}

func (s *Server) exec(channel ssh.Channel, command string) {
	switch {
	case command == service.Command:
		if _, err := io.WriteString(channel, s.serviceSample()); err == nil {
			exit(channel, 0)
		}
	case command == monitor.IdentityCommand:
		if _, err := io.WriteString(channel, demoIdentity); err == nil {
			exit(channel, 0)
		}
	case command == monitor.ProbeMetricsCommand:
		if _, err := io.WriteString(channel, s.probeMetricsTelemetry()); err == nil {
			exit(channel, 0)
		}
	case command == monitor.Command || strings.Contains(command, "@@cpu"):
		if _, err := io.WriteString(channel, s.telemetryFor(command)); err == nil {
			exit(channel, 0)
		}
	case command == "pwd":
		if _, err := fmt.Fprintln(channel, Home); err == nil {
			exit(channel, 0)
		}
	case command == "uname -sm":
		if _, err := fmt.Fprintln(channel, "Linux x86_64"); err == nil {
			exit(channel, 0)
		}
	case strings.HasPrefix(command, "tar -czf "), strings.HasPrefix(command, "tar -xzf "):
		if err := s.execDemoTar(command); err != nil {
			fmt.Fprintln(channel.Stderr(), err)
			exit(channel, 1)
		} else {
			exit(channel, 0)
		}
	case strings.Contains(command, `tar -czf "$stage/`):
		if code, err := s.execDemoStagedTar(command); err != nil {
			fmt.Fprintln(channel.Stderr(), err)
			exit(channel, code)
		} else {
			exit(channel, 0)
		}
	default:
		if s.execFileOp(channel, command) {
			return
		}
		if _, err := fmt.Fprintln(channel.Stderr(), "demo: unsupported command"); err == nil {
			exit(channel, 127)
		}
	}
}

func parsePOSIXArgs(cmd string) ([]string, error) {
	var args []string
	var cur strings.Builder
	inSingle := false
	hasToken := false
	for i := 0; i < len(cmd); i++ {
		c := cmd[i]
		if inSingle {
			if c == '\'' {
				inSingle = false
			} else {
				cur.WriteByte(c)
			}
			continue
		}
		switch c {
		case '\'':
			inSingle = true
			hasToken = true
		case ' ', '\t':
			if hasToken {
				args = append(args, cur.String())
				cur.Reset()
				hasToken = false
			}
		case '\\':
			if i+1 < len(cmd) {
				i++
				cur.WriteByte(cmd[i])
				hasToken = true
			}
		default:
			cur.WriteByte(c)
			hasToken = true
		}
	}
	if inSingle {
		return nil, errors.New("unterminated quote")
	}
	if hasToken {
		args = append(args, cur.String())
	}
	return args, nil
}

func (s *Server) execDemoStagedTar(command string) (uint32, error) {
	tarIdx := strings.Index(command, "tar -czf ")
	mvIdx := strings.Index(command, " && mv ")
	if tarIdx < 0 || mvIdx <= tarIdx {
		return 1, errors.New("invalid staged tar command")
	}
	tarPart := strings.TrimSpace(command[tarIdx:mvIdx])
	mvPart := strings.TrimSpace(command[mvIdx+len(" && mv "):])
	mvArgs, err := parsePOSIXArgs(mvPart)
	if err != nil || len(mvArgs) < 3 {
		return 1, errors.New("invalid staged mv clause")
	}
	dstArchive := mvArgs[len(mvArgs)-1]
	tarArgs, err := parsePOSIXArgs(tarPart)
	if err != nil || len(tarArgs) < 6 || tarArgs[0] != "tar" || tarArgs[1] != "-czf" || tarArgs[3] != "-C" {
		return 1, errors.New("invalid staged tar args")
	}
	baseDir := tarArgs[4]
	items := tarArgs[5:]
	if len(items) > 0 && items[0] == "--" {
		items = items[1:]
	}
	if len(items) == 0 {
		return 1, errors.New("no archive entries")
	}
	if strings.Contains(command, "ARCHIVE_EXISTS:") {
		if _, statErr := s.files.stat(dstArchive, true); statErr == nil {
			return 17, fmt.Errorf("ARCHIVE_EXISTS:%s", path.Base(dstArchive))
		}
	}
	if err := s.files.tarCreateGzip(dstArchive, baseDir, items); err != nil {
		return 1, err
	}
	return 0, nil
}

func (s *Server) execDemoTar(command string) error {
	args, err := parsePOSIXArgs(command)
	if err != nil {
		return err
	}
	if len(args) < 5 || args[0] != "tar" {
		return errors.New("invalid tar command")
	}
	switch args[1] {
	case "-czf":
		// tar -czf <archive> -C <dir> -- <rels...>
		archive := args[2]
		if args[3] != "-C" {
			return errors.New("missing -C")
		}
		baseDir := args[4]
		items := args[5:]
		if len(items) > 0 && items[0] == "--" {
			items = items[1:]
		}
		if len(items) == 0 {
			return errors.New("no archive entries")
		}
		return s.files.tarCreateGzip(archive, baseDir, items)
	case "-xzf":
		// tar -xzf <archive> -C <dir>
		archive := args[2]
		if args[3] != "-C" {
			return errors.New("missing -C")
		}
		return s.files.tarExtractGzip(archive, args[4])
	default:
		return errors.New("unsupported tar flags")
	}
}

func (f *filesystem) tarCreateGzip(archivePath, baseDir string, rels []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	outFile, err := f.root.OpenFile(f.native(f.resolveLocked(archivePath)), os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0644)
	if err != nil {
		return err
	}
	gz := gzip.NewWriter(outFile)
	tw := tar.NewWriter(gz)
	var add func(rel string) error
	add = func(rel string) error {
		full := path.Join(baseDir, rel)
		resolved := f.resolveLocked(full)
		native := f.native(resolved)
		info, err := f.root.Stat(native)
		if err != nil {
			return err
		}
		hdr, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		hdr.Name = rel
		if info.IsDir() {
			hdr.Name = strings.TrimRight(rel, "/") + "/"
			if err := tw.WriteHeader(hdr); err != nil {
				return err
			}
			dir, err := f.root.Open(native)
			if err != nil {
				return err
			}
			rows, err := dir.Readdir(-1)
			dir.Close()
			if err != nil {
				return err
			}
			for _, row := range rows {
				if err := add(path.Join(rel, row.Name())); err != nil {
					return err
				}
			}
			return nil
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		src, err := f.root.Open(native)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(tw, src)
		return errors.Join(copyErr, src.Close())
	}
	var walkErr error
	for _, rel := range rels {
		if walkErr = add(rel); walkErr != nil {
			break
		}
	}
	return errors.Join(walkErr, tw.Close(), gz.Close(), outFile.Close())
}

func (f *filesystem) tarExtractGzip(archivePath, destDir string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	inFile, err := f.root.Open(f.native(f.resolveLocked(archivePath)))
	if err != nil {
		return err
	}
	defer inFile.Close()
	gz, err := gzip.NewReader(inFile)
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	cleanDest := f.resolveLocked(path.Clean(destDir))
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		cleanName := path.Clean(strings.TrimPrefix(hdr.Name, "./"))
		if cleanName == "." || cleanName == "" || path.IsAbs(cleanName) || cleanName == ".." || strings.HasPrefix(cleanName, "../") {
			return fmt.Errorf("unsafe archive entry %q", hdr.Name)
		}
		target := f.native(path.Join(cleanDest, cleanName))
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := f.root.MkdirAll(target, 0755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			parent := path.Dir(path.Join(cleanDest, cleanName))
			if err := f.root.MkdirAll(f.native(parent), 0755); err != nil {
				return err
			}
			out, err := f.root.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0644)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, tr)
			if err := errors.Join(copyErr, out.Close()); err != nil {
				return err
			}
		}
	}
}

func (s *Server) cpuAndNetBlocks(t uint64) (cpuBlock, netBlock string) {
	active := []uint64{10000, 10300, 9700, 11000}
	var total, idle uint64
	var cores strings.Builder
	for i, base := range active {
		busy := base + t*(17+uint64(i)*9) + t*t%23
		free := uint64(45000) + t*73
		total += busy
		idle += free
		fmt.Fprintf(&cores, "cpu%d %d 0 100 %d 10 0 0 0 0 0\n", i, busy, free)
	}
	cpuBlock = fmt.Sprintf("cpu %d 0 400 %d 40 0 0 0 0 0\n%s", total, idle, cores.String())
	netBlock = fmt.Sprintf(
		"Inter-| Receive | Transmit\n"+
			" face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n"+
			" lo: %d 0 0 0 0 0 0 0 %d 0 0 0 0 0 0 0\n"+
			" docker0: %d 0 0 0 0 0 0 0 %d 0 0 0 0 0 0 0\n"+
			" eth0: %d 0 0 0 0 0 0 0 %d 0 0 0 0 0 0 0\n",
		50000000+t*99999, 50000000+t*99999,
		90000000+t*88888, 90000000+t*88888,
		840000000+t*283178+t*t*53, 300000000+t*93436+t*t*31,
	)
	return cpuBlock, netBlock
}

func (s *Server) probeMetricsTelemetry() string {
	t1 := s.samples.Add(1)
	cpu1, net1 := s.cpuAndNetBlocks(t1)
	var b strings.Builder
	b.WriteString("@@cpu1\n")
	b.WriteString(cpu1)
	b.WriteString("@@net1\n")
	b.WriteString(net1)
	b.WriteString(s.telemetryFor(monitor.Command))
	return b.String()
}

func (s *Server) telemetryFor(command string) string {
	t := s.samples.Add(1)
	cpuBlock, netBlock := s.cpuAndNetBlocks(t)
	var b strings.Builder
	includeStatic := strings.Contains(command, "@@os") || strings.Contains(command, "@@tz")
	includeDisk := strings.Contains(command, "@@disk")
	includeProcs := strings.Contains(command, "@@procs")

	if includeStatic {
		b.WriteString(demoIdentity)
		b.WriteString("@@tz\n+0000 UTC\n")
	}
	fmt.Fprintf(&b, "@@uptime\n%d 0\n", 234400+t)
	b.WriteString("@@cpu\n")
	b.WriteString(cpuBlock)
	fmt.Fprintf(&b, "@@mem\nMemTotal: 16384000 kB\nMemAvailable: %d kB\nMemFree: 1920000 kB\nCached: 4230400 kB\nSwapTotal: 2097152 kB\nSwapFree: %d kB\n",
		6500000+t%120*8192, 1850000+t%40*1024)
	fmt.Fprintf(&b, "@@load\n%.2f %.2f %.2f 2/318 4812\n",
		0.42+float64(t%15)*0.08, 0.58+float64(t%9)*0.04, 0.51+float64(t%7)*0.02)
	b.WriteString("@@net\n")
	b.WriteString(netBlock)
	if includeDisk {
		b.WriteString("@@disk\nFilesystem 1-blocks Used Available Capacity Mounted on\n")
		b.WriteString("/dev/sda2 214748364800 112742891520 102005473280 53% /\n")
		b.WriteString("/dev/sdb1 107374182400 21474836480 85899345920 20% /data\n")
	}
	if includeProcs {
		b.WriteString("@@procs\n")
		fmt.Fprintf(&b, "1012 ops %.1f 14.2 java\n", 18.4+float64(t%10)*0.7)
		fmt.Fprintf(&b, "1048 postgres %.1f 11.8 postgres\n", 9.6+float64(t%6)*0.5)
		fmt.Fprintf(&b, "1105 redis %.1f 4.1 redis-server\n", 4.2+float64(t%5)*0.3)
		fmt.Fprintf(&b, "1201 nginx %.1f 1.8 nginx\n", 2.5+float64(t%4)*0.2)
		b.WriteString("1310 ops 1.9 3.6 node\n")
		b.WriteString("1422 root 1.1 2.4 dockerd\n")
		b.WriteString("1509 root 0.7 1.2 containerd\n")
		b.WriteString("1620 ops 0.4 0.8 sshd\n")
		b.WriteString("1704 root 0.2 0.5 systemd-journal\n")
		b.WriteString("1812 root 0.1 0.3 crond\n")
	}
	return b.String()
}
