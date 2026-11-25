package ws

import (
	"arcssh/internal/model"
	"arcssh/internal/sshclient"
	"context"
	"crypto/rand"
	"crypto/subtle"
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

var processToken = sync.OnceValues(func() (string, error) {
	var value [32]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(value[:]), nil
})

var upgrader = websocket.Upgrader{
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

type Server struct {
	BaseURL   string
	Token     string
	Sessions  *sshclient.Manager
	listener  net.Listener
	http      *http.Server
	mu        sync.Mutex
	closed    bool
	wg        sync.WaitGroup
	ctx       context.Context
	cancel    context.CancelFunc
	serveDone chan error
	drained   chan struct{}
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
	s := &Server{BaseURL: "ws://" + listener.Addr().String(), Token: token, listener: listener, ctx: ctx, cancel: cancel, serveDone: make(chan error, 1), drained: make(chan struct{})}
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

func (s *Server) ShellInfo(sessionID, shellID string, created int64) model.ShellInfo {
	q := url.Values{"sessionId": {sessionID}, "shellId": {shellID}, "token": {s.Token}}
	return model.ShellInfo{SessionID: sessionID, ShellID: shellID, Title: "终端", WSUrl: s.BaseURL + "/ws/pty?" + q.Encode(), CreatedAt: created}
}

func (s *Server) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		s.cancel()
		go func() { s.wg.Wait(); close(s.drained) }()
	}
	s.mu.Unlock()
	err := s.http.Shutdown(ctx)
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
	if err != nil || !net.ParseIP(remote).IsLoopback() || subtle.ConstantTimeCompare([]byte(q.Get("token")), []byte(s.Token)) != 1 {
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
	session, err := s.Sessions.Session(q.Get("sessionId"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	shell, release, err := session.AttachShell(q.Get("shellId"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	defer release()
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	s.stream(conn, shell)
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

func (s *Server) stream(conn *websocket.Conn, shell *sshclient.Shell) {
	defer conn.Close()
	stopServer := context.AfterFunc(s.ctx, func() { conn.Close(); shell.Close() })
	defer stopServer()
	stopShell := context.AfterFunc(shell.Context(), func() { conn.Close() })
	defer stopShell()
	conn.SetReadLimit(1 << 20)
	var writeMu sync.Mutex
	write := func(kind int, data []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		if err := conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
			return err
		}
		return conn.WriteMessage(kind, data)
	}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		if err := readInput(conn, shell, write); err != nil {
			conn.Close()
			shell.Close()
		}
	}()

	frame := make([]byte, 32*1024+1)
	for {
		n, err := shell.Output.Read(frame[1:])
		if n > 0 {
			if err := write(websocket.BinaryMessage, frame[:n+1]); err != nil {
				break
			}
		}
		if err != nil {
			if shell.Context().Err() == nil {
				code, reason := 1, err.Error()
				if errors.Is(err, io.EOF) {
					code, reason = shell.Exit()
				}
				data, marshalErr := json.Marshal(exitFrame{Type: "exit", Code: code, Reason: reason})
				if marshalErr == nil && write(websocket.TextMessage, data) == nil {
					conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
				}
			}
			break
		}
	}
	conn.Close()
	shell.Close()
	<-readDone
}

func readInput(conn *websocket.Conn, shell *sshclient.Shell, write func(int, []byte) error) error {
	for {
		kind, data, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		switch kind {
		case websocket.BinaryMessage:
			if len(data) == 0 || data[0] != 0 {
				return errors.New("invalid terminal input frame")
			}
			if err := shell.AwaitReady(); err != nil {
				return err
			}
			if _, err := shell.Input.Write(data[1:]); err != nil {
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
				if err := shell.Resize(msg.Cols, msg.Rows); err != nil {
					return err
				}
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
