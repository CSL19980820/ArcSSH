package sshbridge

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// TargetLease represents a borrowed live upstream SSH transport for a bridge alias.
type TargetLease struct {
	Client       *ssh.Client
	HostID       string
	HostName     string
	ReadOnly     bool
	IsProduction bool
	Release      func()
}

// TargetResolver looks up an alias (e.g. "prod-web-1a2b3c4d.arcssh") and borrows its SSH transport.
type TargetResolver func(alias string) (*TargetLease, error)

// BridgeTarget stores a registered mapping from a deterministic `.arcssh` alias to a live session.
type BridgeTarget struct {
	Alias        string `json:"alias"`
	SessionID    string `json:"sessionId"`
	HostID       string `json:"hostId"`
	HostName     string `json:"hostName"`
	ReadOnly     bool   `json:"readOnly"`
	IsProduction bool   `json:"isProduction"`
}

// Status summarizes the runtime state of the local SSH bridge.
type Status struct {
	Running        bool           `json:"running"`
	Endpoint       string         `json:"endpoint,omitempty"`
	KnownHostsPath string         `json:"knownHostsPath,omitempty"`
	ConfigPath     string         `json:"configPath,omitempty"`
	ReadOnly       bool           `json:"readOnly"`
	ActiveConns    int64          `json:"activeConns"`
	Targets        []BridgeTarget `json:"targets"`
}

// Server is an in-process pure-Go SSH multiplexing bridge that lets native IDEs
// (VS Code, Cursor, Windsurf, Zed) connect directly through ArcSSH's live authenticated
// SSH sessions without storing credentials on disk.
type Server struct {
	dataDir    string
	resolver   TargetResolver
	readOnly   atomic.Bool
	activeConn atomic.Int64

	mu             sync.RWMutex
	targets        map[string]BridgeTarget
	listener       net.Listener
	endpoint       string
	token          string
	signer         ssh.Signer
	hostKeyPub     string
	knownHostsPath string
	running        bool

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// New creates a new SSH bridge server backed by dataDir and resolver.
func New(dataDir string, resolver TargetResolver) *Server {
	return &Server{
		dataDir:  dataDir,
		resolver: resolver,
		targets:  make(map[string]BridgeTarget),
	}
}

// SetReadOnly toggles global Bridge Read-Only SFTP guard mode.
func (s *Server) SetReadOnly(ro bool) {
	s.readOnly.Store(ro)
}

// ReadOnly reports whether global Bridge Read-Only guard mode is active.
func (s *Server) ReadOnly() bool {
	return s.readOnly.Load()
}

// RegisterTarget binds a deterministic alias to a live session/host metadata entry.
func (s *Server) RegisterTarget(t BridgeTarget) {
	key := strings.ToLower(strings.TrimSpace(t.Alias))
	if key == "" {
		return
	}
	t.Alias = key
	s.mu.Lock()
	s.targets[key] = t
	s.mu.Unlock()
}

// LookupTarget returns metadata registered for alias.
func (s *Server) LookupTarget(alias string) (BridgeTarget, bool) {
	key := strings.ToLower(strings.TrimSpace(alias))
	s.mu.RLock()
	t, ok := s.targets[key]
	s.mu.RUnlock()
	return t, ok
}

// UnregisterSession removes all registered bridge aliases pointing to sessionID.
func (s *Server) UnregisterSession(sessionID string) {
	s.mu.Lock()
	for k, v := range s.targets {
		if v.SessionID == sessionID {
			delete(s.targets, k)
		}
	}
	s.mu.Unlock()
}

// Status returns the current runtime status of the bridge server.
func (s *Server) Status() Status {
	s.mu.RLock()
	defer s.mu.RUnlock()
	targets := make([]BridgeTarget, 0, len(s.targets))
	for _, t := range s.targets {
		targets = append(targets, t)
	}
	cfgPath, _ := DefaultUserSSHConfigPath()
	return Status{
		Running:        s.running,
		Endpoint:       s.endpoint,
		KnownHostsPath: s.knownHostsPath,
		ConfigPath:     cfgPath,
		ReadOnly:       s.readOnly.Load(),
		ActiveConns:    s.activeConn.Load(),
		Targets:        targets,
	}
}

// Start launches the local IPC listener with an ephemeral Ed25519 host key and 256-bit bearer token.
func (s *Server) Start() error {
	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()

	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return fmt.Errorf("generate ephemeral Ed25519 key: %w", err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		return fmt.Errorf("create SSH signer: %w", err)
	}
	pubLine := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(signer.PublicKey())))

	tokenBytes := make([]byte, 32) // 256-bit token
	if _, err := rand.Read(tokenBytes); err != nil {
		return err
	}
	token := hex.EncodeToString(tokenBytes)

	nonceBytes := make([]byte, 8)
	if _, err := rand.Read(nonceBytes); err != nil {
		return err
	}
	nonce := hex.EncodeToString(nonceBytes)

	ln, endpoint, err := listenLocalIPC(s.dataDir, nonce)
	if err != nil {
		return err
	}

	knownHostsPath := filepath.Join(s.dataDir, knownHostsName)
	knownHostsContent := fmt.Sprintf("*.arcssh %s\n", pubLine)
	if err := writeFileRestricted(knownHostsPath, []byte(knownHostsContent)); err != nil {
		_ = ln.Close()
		return fmt.Errorf("write bridge known_hosts: %w", err)
	}

	disc := Discovery{
		Endpoint:       endpoint,
		Token:          token,
		HostKeyPub:     pubLine,
		KnownHostsPath: knownHostsPath,
		PID:            os.Getpid(),
	}
	discBytes, err := json.MarshalIndent(disc, "", "  ")
	if err != nil {
		_ = ln.Close()
		return err
	}
	if err := writeFileRestricted(discoveryPath(s.dataDir), discBytes); err != nil {
		_ = ln.Close()
		return fmt.Errorf("write bridge discovery file: %w", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.listener = ln
	s.endpoint = endpoint
	s.token = token
	s.signer = signer
	s.hostKeyPub = pubLine
	s.knownHostsPath = knownHostsPath
	s.ctx = ctx
	s.cancel = cancel
	s.running = true
	s.mu.Unlock()

	s.wg.Add(1)
	go s.acceptLoop(ln)
	return nil
}

// KnownHostsPath returns the active bridge known_hosts path once started.
func (s *Server) KnownHostsPath() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.knownHostsPath
}

// Close stops the bridge listener, waits for active handlers, and cleans up the discovery file.
func (s *Server) Close() error {
	s.mu.Lock()
	if !s.running {
		s.mu.Unlock()
		return nil
	}
	s.running = false
	ln := s.listener
	cancel := s.cancel
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	var closeErr error
	if ln != nil {
		closeErr = ln.Close()
	}
	_ = os.Remove(discoveryPath(s.dataDir))
	s.wg.Wait()
	return closeErr
}

func (s *Server) acceptLoop(ln net.Listener) {
	defer s.wg.Done()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if s.ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		s.wg.Add(1)
		go func(c net.Conn) {
			defer s.wg.Done()
			s.handleIPCConn(c)
		}(conn)
	}
}

type bufferedNetConn struct {
	net.Conn
	r *bufio.Reader
}

func (b *bufferedNetConn) Read(p []byte) (int, error) {
	return b.r.Read(p)
}

func writeHandshakeResp(w io.Writer, resp handshakeResponse) {
	data, _ := json.Marshal(resp)
	data = append(data, '\n')
	_, _ = w.Write(data)
}

func (s *Server) handleIPCConn(rawConn net.Conn) {
	defer rawConn.Close()

	br := bufio.NewReader(rawConn)
	line, err := br.ReadBytes('\n')
	if err != nil {
		return
	}
	var req handshakeRequest
	if err := json.Unmarshal(bytes.TrimSpace(line), &req); err != nil {
		writeHandshakeResp(rawConn, handshakeResponse{OK: false, Error: "invalid handshake JSON"})
		return
	}

	s.mu.RLock()
	expectedToken := s.token
	signer := s.signer
	s.mu.RUnlock()

	if len(req.Token) == 0 || subtle.ConstantTimeCompare([]byte(req.Token), []byte(expectedToken)) != 1 {
		writeHandshakeResp(rawConn, handshakeResponse{OK: false, Error: "unauthorized bridge token"})
		return
	}
	if s.resolver == nil {
		writeHandshakeResp(rawConn, handshakeResponse{OK: false, Error: "bridge target resolver unavailable"})
		return
	}

	alias := strings.ToLower(strings.TrimSpace(req.Target))
	lease, err := s.resolver(alias)
	if err != nil || lease == nil || lease.Client == nil {
		msg := "target host session is not connected"
		if err != nil {
			msg = err.Error()
		}
		writeHandshakeResp(rawConn, handshakeResponse{OK: false, Error: msg})
		return
	}
	defer func() {
		if lease.Release != nil {
			lease.Release()
		}
	}()

	writeHandshakeResp(rawConn, handshakeResponse{OK: true})

	cfg := &ssh.ServerConfig{
		NoClientAuth: true,
	}
	cfg.AddHostKey(signer)

	s.activeConn.Add(1)
	defer s.activeConn.Add(-1)

	sshConn, chans, reqs, err := ssh.NewServerConn(&bufferedNetConn{Conn: rawConn, r: br}, cfg)
	if err != nil {
		return
	}
	defer sshConn.Close()

	stopOnShutdown := context.AfterFunc(s.ctx, func() { _ = sshConn.Close() })
	defer stopOnShutdown()

	effReadOnly := lease.ReadOnly || s.readOnly.Load()

	// Track reverse port forwards bound on this connection so they are torn down cleanly.
	var fwdMu sync.Mutex
	fwdListeners := make(map[string]net.Listener)
	defer func() {
		fwdMu.Lock()
		for k, ln := range fwdListeners {
			_ = ln.Close()
			delete(fwdListeners, k)
		}
		fwdMu.Unlock()
	}()

	var connWG sync.WaitGroup
	connWG.Add(1)
	go func() {
		defer connWG.Done()
		s.handleGlobalRequests(sshConn, lease.Client, reqs, &fwdMu, fwdListeners)
	}()

	for newChan := range chans {
		switch newChan.ChannelType() {
		case "session":
			connWG.Add(1)
			go func(nc ssh.NewChannel) {
				defer connWG.Done()
				s.handleSessionChannel(nc, lease.Client, effReadOnly)
			}(newChan)

		case "direct-tcpip":
			connWG.Add(1)
			go func(nc ssh.NewChannel) {
				defer connWG.Done()
				s.handleDirectTCPIP(nc, lease.Client)
			}(newChan)

		default:
			_ = newChan.Reject(ssh.UnknownChannelType, "unsupported channel type: "+newChan.ChannelType())
		}
	}
	connWG.Wait()
}

type directTCPIPData struct {
	DestAddr   string
	DestPort   uint32
	OriginAddr string
	OriginPort uint32
}

func (s *Server) handleDirectTCPIP(nc ssh.NewChannel, remote *ssh.Client) {
	var payload directTCPIPData
	if err := ssh.Unmarshal(nc.ExtraData(), &payload); err != nil {
		_ = nc.Reject(ssh.ConnectionFailed, "invalid direct-tcpip payload")
		return
	}
	addr := net.JoinHostPort(payload.DestAddr, fmt.Sprintf("%d", payload.DestPort))
	upstream, err := remote.Dial("tcp", addr)
	if err != nil {
		_ = nc.Reject(ssh.ConnectionFailed, err.Error())
		return
	}
	defer upstream.Close()

	ch, reqs, err := nc.Accept()
	if err != nil {
		return
	}
	defer ch.Close()
	go ssh.DiscardRequests(reqs)

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(upstream, ch)
		if cw, ok := upstream.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(ch, upstream)
		_ = ch.CloseWrite()
	}()
	wg.Wait()
}

type tcpipForwardPayload struct {
	BindAddr string
	BindPort uint32
}

type forwardedTCPIPData struct {
	DestAddr   string
	DestPort   uint32
	OriginAddr string
	OriginPort uint32
}

func (s *Server) handleGlobalRequests(
	sshConn *ssh.ServerConn,
	remote *ssh.Client,
	reqs <-chan *ssh.Request,
	fwdMu *sync.Mutex,
	fwdListeners map[string]net.Listener,
) {
	for req := range reqs {
		switch req.Type {
		case "tcpip-forward":
			var p tcpipForwardPayload
			if err := ssh.Unmarshal(req.Payload, &p); err != nil {
				_ = req.Reply(false, nil)
				continue
			}
			bindAddr := net.JoinHostPort(p.BindAddr, fmt.Sprintf("%d", p.BindPort))
			ln, err := remote.Listen("tcp", bindAddr)
			if err != nil {
				_ = req.Reply(false, nil)
				continue
			}
			actualPort := p.BindPort
			if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
				actualPort = uint32(tcpAddr.Port)
			}
			key := fmt.Sprintf("%s:%d", p.BindAddr, actualPort)
			fwdMu.Lock()
			fwdListeners[key] = ln
			fwdMu.Unlock()

			var replyPayload []byte
			if p.BindPort == 0 {
				replyPayload = make([]byte, 4)
				binary.BigEndian.PutUint32(replyPayload, actualPort)
			}
			_ = req.Reply(true, replyPayload)

			go func(listener net.Listener, bindHost string, port uint32) {
				for {
					inConn, err := listener.Accept()
					if err != nil {
						return
					}
					go func(c net.Conn) {
						defer c.Close()
						origHost, origPortStr, _ := net.SplitHostPort(c.RemoteAddr().String())
						var origPort uint32
						_, _ = fmt.Sscanf(origPortStr, "%d", &origPort)
						extra := ssh.Marshal(forwardedTCPIPData{
							DestAddr:   bindHost,
							DestPort:   port,
							OriginAddr: origHost,
							OriginPort: origPort,
						})
						ch, chReqs, err := sshConn.OpenChannel("forwarded-tcpip", extra)
						if err != nil {
							return
						}
						defer ch.Close()
						go ssh.DiscardRequests(chReqs)
						var wg sync.WaitGroup
						wg.Add(2)
						go func() {
							defer wg.Done()
							_, _ = io.Copy(ch, c)
							_ = ch.CloseWrite()
						}()
						go func() {
							defer wg.Done()
							_, _ = io.Copy(c, ch)
						}()
						wg.Wait()
					}(inConn)
				}
			}(ln, p.BindAddr, actualPort)

		case "cancel-tcpip-forward":
			var p tcpipForwardPayload
			if err := ssh.Unmarshal(req.Payload, &p); err != nil {
				_ = req.Reply(false, nil)
				continue
			}
			key := fmt.Sprintf("%s:%d", p.BindAddr, p.BindPort)
			fwdMu.Lock()
			ln, ok := fwdListeners[key]
			if ok {
				delete(fwdListeners, key)
			}
			fwdMu.Unlock()
			if ok {
				_ = ln.Close()
			}
			_ = req.Reply(ok, nil)

		case "keepalive@openssh.com":
			_ = req.Reply(true, nil)

		default:
			_ = req.Reply(false, nil)
		}
	}
}

func (s *Server) handleSessionChannel(nc ssh.NewChannel, remote *ssh.Client, readOnly bool) {
	localCh, localReqs, err := nc.Accept()
	if err != nil {
		return
	}
	defer localCh.Close()

	// Defer opening upstream session until the first substantive request arrives so that
	// read-only SFTP subsystem requests can be intercepted cleanly in-process.
	var (
		upCh     ssh.Channel
		upReqs   <-chan *ssh.Request
		upOpened bool
		pumpWG   sync.WaitGroup
	)
	openUpstream := func() error {
		if upOpened {
			return nil
		}
		ch, reqs, err := remote.OpenChannel("session", nil)
		if err != nil {
			return err
		}
		upCh = ch
		upReqs = reqs
		upOpened = true

		// Forward upstream channel requests (exit-status, exit-signal, etc.) and stdout/stderr
		// back to the local IDE; once upstream has completely closed both requests and output,
		// close localCh so the local SSH client's Session.Wait() finishes immediately.
		var outDone sync.WaitGroup
		outDone.Add(2)
		pumpWG.Add(3)
		go func() {
			defer pumpWG.Done()
			defer outDone.Done()
			for r := range upReqs {
				ok, _ := localCh.SendRequest(r.Type, r.WantReply, r.Payload)
				if r.WantReply {
					_ = r.Reply(ok, nil)
				}
			}
		}()
		go func() {
			defer pumpWG.Done()
			_, _ = io.Copy(upCh, localCh)
			_ = upCh.CloseWrite()
		}()
		go func() {
			defer pumpWG.Done()
			defer outDone.Done()
			var errWG sync.WaitGroup
			errWG.Add(1)
			go func() {
				defer errWG.Done()
				_, _ = io.Copy(localCh.Stderr(), upCh.Stderr())
			}()
			_, _ = io.Copy(localCh, upCh)
			errWG.Wait()
			_ = localCh.CloseWrite()
		}()
		pumpWG.Add(1)
		go func() {
			defer pumpWG.Done()
			outDone.Wait()
			_ = localCh.Close()
		}()
		return nil
	}

	defer func() {
		if upCh != nil {
			_ = upCh.Close()
		}
		pumpWG.Wait()
	}()

	for req := range localReqs {
		if req.Type == "subsystem" && readOnly {
			var sub struct{ Name string }
			if ssh.Unmarshal(req.Payload, &sub) == nil && sub.Name == "sftp" {
				if err := s.serveReadOnlySFTP(localCh, remote, req); err != nil {
					return
				}
				return
			}
		}
		if err := openUpstream(); err != nil {
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
			return
		}
		ok, sendErr := upCh.SendRequest(req.Type, req.WantReply, req.Payload)
		if req.WantReply {
			_ = req.Reply(sendErr == nil && ok, nil)
		}
	}
}

// serveReadOnlySFTP mounts an in-process read-only SFTP server proxying reads to the upstream
// SFTP subsystem while unconditionally rejecting all mutations with SSH_FX_PERMISSION_DENIED.
func (s *Server) serveReadOnlySFTP(localCh ssh.Channel, remote *ssh.Client, subReq *ssh.Request) error {
	upstreamSFTP, err := sftp.NewClient(remote)
	if err != nil {
		if subReq.WantReply {
			_ = subReq.Reply(false, nil)
		}
		return err
	}
	defer upstreamSFTP.Close()

	if subReq.WantReply {
		_ = subReq.Reply(true, nil)
	}

	ro := &readOnlySftpHandler{client: upstreamSFTP}
	srv := sftp.NewRequestServer(localCh, sftp.Handlers{
		FileGet:  ro,
		FilePut:  ro,
		FileCmd:  ro,
		FileList: ro,
	})
	_ = srv.Serve()
	return nil
}

type readOnlySftpHandler struct {
	client *sftp.Client
}

type sftpFileReaderAt struct {
	file *sftp.File
}

func (r *sftpFileReaderAt) ReadAt(p []byte, off int64) (int, error) {
	return r.file.ReadAt(p, off)
}

func (r *sftpFileReaderAt) Close() error {
	return r.file.Close()
}

func (h *readOnlySftpHandler) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	f, err := h.client.Open(r.Filepath)
	if err != nil {
		return nil, err
	}
	return &sftpFileReaderAt{file: f}, nil
}

func (h *readOnlySftpHandler) Filewrite(_ *sftp.Request) (io.WriterAt, error) {
	return nil, sftp.ErrSSHFxPermissionDenied
}

func (h *readOnlySftpHandler) Filecmd(_ *sftp.Request) error {
	return sftp.ErrSSHFxPermissionDenied
}

type sliceListerAt []os.FileInfo

func (l sliceListerAt) ListAt(f []os.FileInfo, offset int64) (int, error) {
	if offset >= int64(len(l)) {
		return 0, io.EOF
	}
	n := copy(f, l[offset:])
	if offset+int64(n) >= int64(len(l)) {
		return n, io.EOF
	}
	return n, nil
}

func (h *readOnlySftpHandler) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	switch r.Method {
	case "List":
		entries, err := h.client.ReadDir(r.Filepath)
		if err != nil {
			return nil, err
		}
		return sliceListerAt(entries), nil
	case "Stat":
		info, err := h.client.Stat(r.Filepath)
		if err != nil {
			return nil, err
		}
		return sliceListerAt([]os.FileInfo{info}), nil
	case "Readlink":
		target, err := h.client.ReadLink(r.Filepath)
		if err != nil {
			return nil, err
		}
		return sliceListerAt([]os.FileInfo{readlinkInfo(target)}), nil
	default:
		return nil, sftp.ErrSSHFxOpUnsupported
	}
}

type readlinkInfo string

func (r readlinkInfo) Name() string       { return string(r) }
func (r readlinkInfo) Size() int64        { return 0 }
func (r readlinkInfo) Mode() os.FileMode  { return os.ModeSymlink | 0777 }
func (r readlinkInfo) ModTime() time.Time { return time.Time{} }
func (r readlinkInfo) IsDir() bool        { return false }
func (r readlinkInfo) Sys() any           { return nil }
