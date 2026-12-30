package ws

import (
	"arcssh/internal/model"
	"arcssh/internal/sshclient"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	wsReadBufferSize    = 16 * 1024
	wsWriteBufferSize   = 64 * 1024
	wsMaxBatchBytes     = 64 * 1024
	wsCoalesceWindow    = 3 * time.Millisecond
	wsFastIdleThreshold = 6 * time.Millisecond
	wsFlowWindowBytes   = 512 * 1024
	wsControlTimeout    = time.Second
)

var wsFramePool = sync.Pool{
	New: func() any {
		buf := make([]byte, wsMaxBatchBytes+1)
		return &buf
	},
}

var processToken = sync.OnceValues(func() (string, error) {
	var value [32]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(value[:]), nil
})

var upgrader = websocket.Upgrader{
	ReadBufferSize:  wsReadBufferSize,
	WriteBufferSize: wsWriteBufferSize,
	CheckOrigin: func(r *http.Request) bool {
		origin := r.Header.Get("Origin")
		if origin == "" {
			return true
		}
		u, err := url.Parse(origin)
		if err != nil {
			return false
		}
		host := u.Hostname()
		return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "wails.localhost" || origin == "wails://wails"
	},
}

// StreamBuffer is the minimal elastic buffer interface required by the WS PTY streamer.
type StreamBuffer interface {
	Write(p []byte) (int, error)
	CloseWrite(err error)
	Read(dst []byte) (int, error)
	TryRead(dst []byte) (int, error)
	ReadWait(dst []byte, wait <-chan time.Time) (int, error)
}

// StreamEndpoint exposes a generic terminal endpoint (remote SSH PTY or local ConPTY/Unix PTY).
type StreamEndpoint struct {
	Ctx        context.Context
	Input      io.Writer
	Output     StreamBuffer
	AwaitReady func() error
	Resize     func(cols, rows int) error
	Exit       func() (int, string)
	Close      func()
}

type Server struct {
	BaseURL     string
	Token       string
	Sessions    *sshclient.Manager
	AttachExtra func(sessionID, shellID string) (StreamEndpoint, func(), error)
	listener    net.Listener
	http        *http.Server
	mu          sync.Mutex
	shellTokens map[string]string
	closed      bool
	wg          sync.WaitGroup
	ctx         context.Context
	cancel      context.CancelFunc
	serveDone   chan error
	drained     chan struct{}
}

func randomTokenHex() (string, error) {
	var value [32]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(value[:]), nil
}

func shellTokenKey(sessionID, shellID string) string {
	return sessionID + "\x00" + shellID
}

func New() (*Server, error) {
	token, err := processToken()
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Server{
		BaseURL:     "ws://" + listener.Addr().String(),
		Token:       token,
		listener:    listener,
		shellTokens: map[string]string{},
		ctx:         ctx,
		cancel:      cancel,
		serveDone:   make(chan error, 1),
		drained:     make(chan struct{}),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/ws/pty", s.ServePTY)
	s.http = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	return s, nil
}

func (s *Server) Start() {
	go func() {
		err := s.http.Serve(s.listener)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		s.serveDone <- err
	}()
}

// ShellInfo mints a dedicated 256-bit token scoped strictly to (sessionID, shellID)
// so a leaked terminal URL can never be replayed to attach another host's PTY.
func (s *Server) ShellInfo(sessionID, shellID string, created int64) model.ShellInfo {
	tok := s.Token
	if scoped, err := randomTokenHex(); err == nil {
		tok = scoped
		key := shellTokenKey(sessionID, shellID)
		s.mu.Lock()
		if len(s.shellTokens) >= 512 && s.Sessions != nil {
			for k := range s.shellTokens {
				if idx := len(k); idx > 0 {
					for i := 0; i < idx; i++ {
						if k[i] == 0 {
							if _, err := s.Sessions.Session(k[:i]); err != nil {
								delete(s.shellTokens, k)
							}
							break
						}
					}
				}
			}
		}
		if len(s.shellTokens) >= 1024 {
			clear(s.shellTokens)
		}
		s.shellTokens[key] = scoped
		s.mu.Unlock()
	}
	q := url.Values{"sessionId": {sessionID}, "shellId": {shellID}, "token": {tok}}
	return model.ShellInfo{SessionID: sessionID, ShellID: shellID, Title: "终端", WSUrl: s.BaseURL + "/ws/pty?" + q.Encode(), CreatedAt: created}
}

func (s *Server) verifyPTYToken(sessionID, shellID, candidate string) bool {
	if candidate == "" {
		return false
	}
	key := shellTokenKey(sessionID, shellID)
	s.mu.Lock()
	scoped, hasScoped := s.shellTokens[key]
	s.mu.Unlock()
	if hasScoped {
		return subtle.ConstantTimeCompare([]byte(candidate), []byte(scoped)) == 1
	}
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(s.Token)) == 1
}

func (s *Server) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		s.cancel()
		go func() { s.wg.Wait(); close(s.drained) }()
	}
	s.mu.Unlock()
	// Close the local loopback listener immediately instead of blocking on idle keep-alive sockets.
	err := s.http.Close()
	select {
	case <-s.drained:
	case <-ctx.Done():
		return errors.Join(err, ctx.Err())
	}
	select {
	case serveErr := <-s.serveDone:
		s.serveDone <- serveErr
		return errors.Join(err, serveErr)
	case <-ctx.Done():
		return errors.Join(err, ctx.Err())
	}
}

func (s *Server) ServePTY(w http.ResponseWriter, r *http.Request) {
	remote, _, err := net.SplitHostPort(r.RemoteAddr)
	q := r.URL.Query()
	sessionID, shellID := q.Get("sessionId"), q.Get("shellId")
	if err != nil || !net.ParseIP(remote).IsLoopback() || !s.verifyPTYToken(sessionID, shellID, q.Get("token")) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		http.Error(w, "terminal server is closed", http.StatusServiceUnavailable)
		return
	}
	s.wg.Add(1)
	s.mu.Unlock()
	defer s.wg.Done()
	var (
		ep      ptyEndpoint
		release func()
	)
	if s.Sessions != nil {
		if session, serr := s.Sessions.Session(sessionID); serr == nil {
			shell, rel, aerr := session.AttachShell(shellID)
			if aerr != nil {
				http.Error(w, aerr.Error(), http.StatusConflict)
				return
			}
			release = rel
			ep = ptyEndpoint{
				ctx:        shell.Context(),
				input:      shell.Input,
				output:     shell.Output,
				awaitReady: shell.AwaitReady,
				resize:     shell.Resize,
				exit:       shell.Exit,
				close:      shell.Close,
			}
		}
	}
	if release == nil && s.AttachExtra != nil {
		extra, rel, aerr := s.AttachExtra(sessionID, shellID)
		if aerr == nil {
			release = rel
			ep = ptyEndpoint{
				ctx:        extra.Ctx,
				input:      extra.Input,
				output:     extra.Output,
				awaitReady: extra.AwaitReady,
				resize:     extra.Resize,
				exit:       extra.Exit,
				close:      extra.Close,
			}
		}
	}
	if release == nil {
		http.Error(w, "session not found", http.StatusNotFound)
		return
	}
	defer func() {
		release()
		if ep.ctx.Err() != nil {
			s.mu.Lock()
			delete(s.shellTokens, shellTokenKey(sessionID, shellID))
			s.mu.Unlock()
		}
	}()
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	s.streamEndpoint(conn, ep)
}

type control struct {
	Type string `json:"type"`
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
}

type exitFrame struct {
	Type   string `json:"type"`
	Code   int    `json:"code"`
	Reason string `json:"reason"`
}

// flowWindow enforces a 512 KiB in-flight byte credit window once the client
// demonstrates ACK support via a [0x01, uint32BE] frame. Clients that never
// send ACKs stay unblocked and rely on the bounded PTY ring buffer and TCP.
type flowWindow struct {
	mu       sync.Mutex
	window   int64
	inFlight int64
	ackSeen  bool
	closed   bool
	wake     chan struct{}
	closedCh chan struct{}
}

func newFlowWindow(window int64) *flowWindow {
	return &flowWindow{
		window:   window,
		wake:     make(chan struct{}, 1),
		closedCh: make(chan struct{}),
	}
}

func (f *flowWindow) waitBudget(maxChunk int) (int, bool) {
	for {
		f.mu.Lock()
		if f.closed {
			f.mu.Unlock()
			return 0, false
		}
		if !f.ackSeen {
			f.mu.Unlock()
			return maxChunk, true
		}
		if avail := f.window - f.inFlight; avail > 0 {
			budget := int(min(int64(maxChunk), avail))
			f.mu.Unlock()
			return budget, true
		}
		f.mu.Unlock()
		select {
		case <-f.wake:
		case <-f.closedCh:
			return 0, false
		}
	}
}

func (f *flowWindow) consume(n int64) {
	f.mu.Lock()
	f.inFlight += n
	if !f.ackSeen && f.inFlight > f.window {
		f.inFlight = f.window
	}
	f.mu.Unlock()
}

func (f *flowWindow) ack(n int64) {
	f.mu.Lock()
	f.ackSeen = true
	f.inFlight -= n
	if f.inFlight < 0 {
		f.inFlight = 0
	}
	f.mu.Unlock()
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

func (f *flowWindow) close() {
	f.mu.Lock()
	if !f.closed {
		f.closed = true
		close(f.closedCh)
	}
	f.mu.Unlock()
}

type ptyEndpoint struct {
	ctx        context.Context
	input      io.Writer
	output     StreamBuffer
	awaitReady func() error
	resize     func(cols, rows int) error
	exit       func() (int, string)
	close      func()
}

func (s *Server) stream(conn *websocket.Conn, shell *sshclient.Shell) {
	s.streamEndpoint(conn, ptyEndpoint{
		ctx:        shell.Context(),
		input:      shell.Input,
		output:     shell.Output,
		awaitReady: shell.AwaitReady,
		resize:     shell.Resize,
		exit:       shell.Exit,
		close:      shell.Close,
	})
}

func (s *Server) streamEndpoint(conn *websocket.Conn, ep ptyEndpoint) {
	defer conn.Close()
	flow := newFlowWindow(wsFlowWindowBytes)
	stopServer := context.AfterFunc(s.ctx, func() {
		flow.close()
		conn.Close()
		ep.close()
	})
	defer stopServer()
	stopShell := context.AfterFunc(ep.ctx, func() {
		flow.close()
		conn.Close()
	})
	defer stopShell()

	conn.SetReadLimit(1 << 20)
	var writeMu sync.Mutex
	write := func(kind int, data []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return conn.WriteMessage(kind, data)
	}
	writeWithTimeout := func(kind int, data []byte, timeout time.Duration) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		if err := conn.SetWriteDeadline(time.Now().Add(timeout)); err != nil {
			return err
		}
		return conn.WriteMessage(kind, data)
	}

	// Single-slot conflating resize worker so WindowChange never stalls stdin or Ctrl+C.
	type resizeReq struct {
		cols int
		rows int
	}
	var resizeMu sync.Mutex
	var pendingResize resizeReq
	var hasResize bool
	resizeNotify := make(chan struct{}, 1)
	resizeStop := make(chan struct{})
	resizeDone := make(chan struct{})
	go func() {
		defer close(resizeDone)
		for {
			select {
			case <-resizeStop:
				return
			case <-resizeNotify:
				for {
					resizeMu.Lock()
					if !hasResize {
						resizeMu.Unlock()
						break
					}
					req := pendingResize
					hasResize = false
					resizeMu.Unlock()
					if err := ep.resize(req.cols, req.rows); err != nil && ep.ctx.Err() != nil {
						return
					}
					select {
					case <-resizeStop:
						return
					default:
					}
				}
			}
		}
	}()
	enqueueResize := func(cols, rows int) {
		resizeMu.Lock()
		pendingResize = resizeReq{cols: cols, rows: rows}
		hasResize = true
		resizeMu.Unlock()
		select {
		case resizeNotify <- struct{}{}:
		default:
		}
	}

	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		if err := readInput(conn, ep, write, flow, enqueueResize); err != nil {
			flow.close()
			conn.Close()
			ep.close()
		}
	}()

	framePtr := wsFramePool.Get().(*[]byte)
	frame := *framePtr
	defer wsFramePool.Put(framePtr)
	frame[0] = 0x00
	coalesceTimer := time.NewTimer(wsCoalesceWindow)
	coalesceTimer.Stop()
	defer coalesceTimer.Stop()
	var lastSend time.Time

	for {
		maxChunk, ok := flow.waitBudget(wsMaxBatchBytes)
		if !ok {
			break
		}
		n, err := ep.output.Read(frame[1 : 1+maxChunk])
		if n > 0 {
			if err == nil && n < maxChunk {
				if more, tryErr := ep.output.TryRead(frame[1+n : 1+maxChunk]); more > 0 || tryErr != nil {
					n += more
					err = tryErr
				}
			}
			// Low-frequency bursts (>6ms since previous frame) flush immediately at 0ms.
			// Sustained high-throughput streams coalesce up to 3ms or 64 KiB per frame.
			if err == nil && n < maxChunk && !lastSend.IsZero() && time.Since(lastSend) <= wsFastIdleThreshold {
				coalesceTimer.Reset(wsCoalesceWindow)
				for n < maxChunk && err == nil {
					more, waitErr := ep.output.ReadWait(frame[1+n:1+maxChunk], coalesceTimer.C)
					if more > 0 {
						n += more
					}
					if waitErr != nil {
						err = waitErr
						break
					}
					if more == 0 {
						break
					}
				}
				coalesceTimer.Stop()
			}
			flow.consume(int64(n))
			if writeErr := write(websocket.BinaryMessage, frame[:1+n]); writeErr != nil {
				break
			}
			lastSend = time.Now()
		}
		if err != nil {
			if ep.ctx.Err() == nil {
				code, reason := 1, err.Error()
				if errors.Is(err, io.EOF) {
					code, reason = ep.exit()
				}
				data, marshalErr := json.Marshal(exitFrame{Type: "exit", Code: code, Reason: reason})
				if marshalErr == nil && writeWithTimeout(websocket.TextMessage, data, wsControlTimeout) == nil {
					_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(wsControlTimeout))
				}
			}
			break
		}
	}

	flow.close()
	conn.Close()
	ep.close()
	close(resizeStop)
	<-readDone
	<-resizeDone
}

func readInput(
	conn *websocket.Conn,
	ep ptyEndpoint,
	write func(int, []byte) error,
	flow *flowWindow,
	enqueueResize func(cols, rows int),
) error {
	// Reuse storage for keystrokes and acknowledgments. Keep fragmented
	// pastes atomic so a read error cannot deliver a partial command.
	var frame bytes.Buffer
	for {
		if frame.Cap() > 2*wsMaxBatchBytes {
			frame = bytes.Buffer{}
		} else {
			frame.Reset()
		}
		kind, reader, err := conn.NextReader()
		if err != nil {
			return err
		}
		if _, err := frame.ReadFrom(reader); err != nil {
			return err
		}
		data := frame.Bytes()
		switch kind {
		case websocket.BinaryMessage:
			if len(data) == 0 {
				return errors.New("invalid terminal input frame")
			}
			switch data[0] {
			case 0x00:
				if err := ep.awaitReady(); err != nil {
					return err
				}
				if _, err := ep.input.Write(data[1:]); err != nil {
					if !errors.Is(err, sshclient.ErrInputEncoding) {
						return err
					}
					payload, err := json.Marshal(struct {
						Type    string `json:"type"`
						Message string `json:"message"`
					}{"error", err.Error()})
					if err != nil {
						return err
					}
					if err := write(websocket.TextMessage, payload); err != nil {
						return err
					}
				}
			case 0x01:
				if len(data) != 5 {
					return errors.New("invalid flow control frame")
				}
				if ackBytes := binary.BigEndian.Uint32(data[1:5]); ackBytes > 0 {
					flow.ack(int64(ackBytes))
				}
			default:
				return errors.New("invalid terminal input frame")
			}
		case websocket.TextMessage:
			var msg control
			if err := json.Unmarshal(data, &msg); err != nil {
				return err
			}
			switch msg.Type {
			case "resize":
				if msg.Cols < 1 || msg.Rows < 1 || msg.Cols > 65535 || msg.Rows > 65535 {
					return errors.New("invalid terminal dimensions")
				}
				enqueueResize(msg.Cols, msg.Rows)
			case "ping":
				if err := write(websocket.TextMessage, []byte(`{"type":"pong"}`)); err != nil {
					return err
				}
			default:
				return errors.New("unknown terminal control frame")
			}
		}
	}
}
