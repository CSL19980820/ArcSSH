package demo

import (
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/service"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const User = "qizhi"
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
}

func Start(root string) (*Server, error) {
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
	config.AddHostKey(signer)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		files.root.Close()
		return nil, err
	}
	s := &Server{listener: listener, files: files, sshConfig: config, Port: listener.Addr().(*net.TCPAddr).Port, clients: make(map[net.Conn]struct{})}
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
		Auth: model.AuthConfig{Method: "password", Username: User, Password: Password}, Proxy: model.ProxyConfig{Type: "none"},
		Prefs: model.HostPrefs{TimeoutMs: 5000, KeepaliveMs: 5000, KeepaliveMaxCount: 3, TermType: "xterm-256color", Encoding: "utf-8", DefaultRemoteDir: Home, FollowCwd: true, MonitorIntervalMs: 2000, OpenFilesByDefault: true, OpenMonitorByDefault: true},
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
	for incoming := range channels {
		handlers.Go(func() {
			switch incoming.ChannelType() {
			case "session":
				s.session(incoming)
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

func (s *Server) session(incoming ssh.NewChannel) {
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
			if req.Type == "subsystem" && payload.Value != "sftp" {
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
					s.shell(channel)
				case "subsystem":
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
	case command == monitor.Command:
		if _, err := io.WriteString(channel, s.telemetry()); err == nil {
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
	case command == monitor.IdentityCommand:
		if _, err := io.WriteString(channel, demoIdentity); err == nil {
			exit(channel, 0)
		}
	default:
		if _, err := fmt.Fprintln(channel.Stderr(), "demo: unsupported command"); err == nil {
			exit(channel, 127)
		}
	}
}

func (s *Server) telemetry() string {
	t := s.samples.Add(1)
	active := []uint64{10000, 10300, 9700, 11000}
	var total, idle uint64
	var cpu string
	for i, base := range active {
		busy := base + t*(17+uint64(i)*9) + t*t%23
		free := uint64(45000) + t*73
		total += busy
		idle += free
		cpu += fmt.Sprintf("cpu%d %d 0 100 %d 10 0 0 0 0 0\n", i, busy, free)
	}
	return demoIdentity + "@@tz\n+0000 UTC\n@@uptime\n" + strconv.FormatUint(234400+t, 10) + " 0\n" +
		fmt.Sprintf("@@cpu\ncpu %d 0 400 %d 40 0 0 0 0 0\n%s", total, idle, cpu) +
		fmt.Sprintf("@@mem\nMemTotal: 16384000 kB\nMemAvailable: %d kB\nMemFree: 1920000 kB\nCached: 4230400 kB\nSwapTotal: 2097152 kB\nSwapFree: 1900000 kB\n", 6500000+t%120*8192) +
		fmt.Sprintf("@@net\nInter-| Receive | Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n eth0: %d 0 0 0 0 0 0 0 %d 0 0 0 0 0 0 0\n", 840000000+t*283178+t*t*53, 300000000+t*93436+t*t*31) +
		"@@disk\nFilesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda2 214748364800 112742891520 102005473280 53% /\n/dev/sdb1 107374182400 21474836480 85899345920 20% /data\n"
}
