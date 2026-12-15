package mobilebridge

import (
	"arcssh/internal/app"
	"arcssh/internal/model"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	sessionCookieName      = "arcssh_session"
	mobileAuthFailWindow   = 60 * time.Second
	mobileAuthFailMax      = 12
	mobileAuthLockDuration = 30 * time.Second
)

type Server struct {
	app           *app.App
	events        *eventStream
	listener      net.Listener
	httpSrv       *http.Server
	port          int
	portStr       string
	token         string
	authMu        sync.Mutex
	authFails     int
	authWindow    time.Time
	authLockedTil time.Time
	closeMu       sync.Mutex
	closed        bool
}

// Options configures the loopback mobile HTTP/SSE/WS bridge.
type Options struct {
	DataDir string
	Assets  fs.FS
}

func (s *Server) isRateLimited(now time.Time) bool {
	s.authMu.Lock()
	locked := now.Before(s.authLockedTil)
	s.authMu.Unlock()
	return locked
}

func (s *Server) noteAuthFailure(now time.Time) bool {
	s.authMu.Lock()
	defer s.authMu.Unlock()
	if s.authWindow.IsZero() || now.Sub(s.authWindow) > mobileAuthFailWindow {
		s.authWindow = now
		s.authFails = 1
	} else {
		s.authFails++
	}
	if s.authFails >= mobileAuthFailMax {
		s.authLockedTil = now.Add(mobileAuthLockDuration)
		return true
	}
	return false
}

func (s *Server) resetAuthFailures() {
	s.authMu.Lock()
	s.authFails = 0
	s.authLockedTil = time.Time{}
	s.authMu.Unlock()
}

func generateToken() (string, error) {
	var raw [32]byte
	if _, err := io.ReadFull(rand.Reader, raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func Start(opts Options) (*Server, error) {
	if strings.TrimSpace(opts.DataDir) == "" {
		return nil, errors.New("data directory is required")
	}
	token, err := generateToken()
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		_ = ln.Close()
		return nil, errors.New("unexpected listener address")
	}

	events := newEventStream()
	application, err := app.New(opts.DataDir, events, app.Dialogs{})
	if err != nil {
		_ = ln.Close()
		return nil, err
	}

	s := &Server{
		app:      application,
		events:   events,
		listener: ln,
		port:     tcpAddr.Port,
		portStr:  strconv.Itoa(tcpAddr.Port),
		token:    token,
	}
	s.httpSrv = &http.Server{
		Handler:           s.buildHandler(opts.Assets),
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		if err := s.httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			events.Emit("bridge:error", map[string]string{"error": err.Error()})
		}
	}()
	return s, nil
}

func (s *Server) Port() int     { return s.port }
func (s *Server) Token() string { return s.token }

func (s *Server) BootURL() string {
	return fmt.Sprintf("http://127.0.0.1:%d/?token=%s", s.port, s.token)
}

func (s *Server) ActiveSessionCount() int {
	s.closeMu.Lock()
	closed := s.closed
	s.closeMu.Unlock()
	if closed || s.app == nil {
		return 0
	}
	sessions, err := s.app.ListSessions()
	if err != nil {
		return 0
	}
	return len(sessions)
}

func (s *Server) Close(ctx context.Context) error {
	s.closeMu.Lock()
	if s.closed {
		s.closeMu.Unlock()
		return nil
	}
	s.closed = true
	s.closeMu.Unlock()

	s.events.close()
	s.httpSrv.SetKeepAlivesEnabled(false)
	httpErr := s.httpSrv.Shutdown(ctx)
	if httpErr != nil {
		_ = s.httpSrv.Close()
	}
	appWait := 2 * time.Second
	if dl, ok := ctx.Deadline(); ok {
		if rem := time.Until(dl); rem > appWait {
			appWait = rem
		}
	}
	appCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), appWait)
	defer cancel()
	appErr := app.Shutdown(appCtx, s.app)
	return errors.Join(httpErr, appErr)
}

func isLoopbackHost(host string) bool {
	return strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

func allowedOrigin(values []string, port string) bool {
	if len(values) == 0 {
		return true
	}
	if len(values) != 1 {
		return false
	}
	site, err := url.Parse(values[0])
	if err != nil || (site.Scheme != "http" && site.Scheme != "https") {
		return false
	}
	switch strings.ToLower(site.Hostname()) {
	case "localhost", "127.0.0.1", "::1":
		return site.Port() == port
	default:
		return false
	}
}

func (s *Server) tokenMatches(candidate string) bool {
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(s.token)) == 1
}

func (s *Server) isAuthenticated(r *http.Request) bool {
	if cookie, err := r.Cookie(sessionCookieName); err == nil && s.tokenMatches(cookie.Value) {
		return true
	}
	if hdr := strings.TrimSpace(r.Header.Get("X-ArcSSH-Token")); hdr != "" && s.tokenMatches(hdr) {
		return true
	}
	return false
}

func (s *Server) buildHandler(assets fs.FS) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/{method}", s.requireAuth(apiHandler(s.app)))
	mux.HandleFunc("GET /events", s.requireAuth(s.events.serve))
	mux.HandleFunc("GET /ws/pty", s.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		app.ServePTY(s.app, w, r)
	}))
	mux.HandleFunc("GET /api/sftp/download", s.requireAuth(s.handleSftpDownload))

	var fileSrv http.Handler
	if assets != nil {
		fileSrv = http.FileServerFS(assets)
	}

	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		// Bootstrap handoff: verify one-time query token, set HttpOnly SameSite=Strict cookie, redirect to clean URL.
		if qTok := r.URL.Query().Get("token"); qTok != "" {
			now := time.Now()
			if s.isRateLimited(now) {
				http.Error(w, "too many requests", http.StatusTooManyRequests)
				return
			}
			if !s.tokenMatches(qTok) {
				if s.noteAuthFailure(now) {
					http.Error(w, "too many requests", http.StatusTooManyRequests)
					return
				}
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			s.resetAuthFailures()
			http.SetCookie(w, &http.Cookie{
				Name:     sessionCookieName,
				Value:    s.token,
				Path:     "/",
				HttpOnly: true,
				SameSite: http.SameSiteStrictMode,
			})
			http.Redirect(w, r, safeRedirectTarget(r.URL.Path), http.StatusFound)
			return
		}
		if !s.isAuthenticated(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if assets == nil {
			http.Error(w, "frontend assets unavailable", http.StatusNotFound)
			return
		}
		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if name != "" {
			info, err := fs.Stat(assets, name)
			if err == nil && !info.IsDir() {
				fileSrv.ServeHTTP(w, r)
				return
			}
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		index, err := fs.ReadFile(assets, "index.html")
		if err != nil {
			http.Error(w, "frontend build unavailable", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", fmt.Sprintf(
			"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:%s ws://localhost:%s; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
			s.portStr, s.portStr,
		))
		_, _ = w.Write(index)
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		remote, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || !net.ParseIP(remote).IsLoopback() || !isLoopbackHost(host) ||
			!allowedOrigin(r.Header.Values("Origin"), s.portStr) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		mux.ServeHTTP(w, r)
	})
}

func safeRedirectTarget(rawPath string) string {
	if rawPath == "" || !strings.HasPrefix(rawPath, "/") || strings.HasPrefix(rawPath, "//") || strings.Contains(rawPath, "\\") {
		return "/"
	}
	return rawPath
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.isAuthenticated(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

func sanitizeDownloadName(remotePath string) string {
	base := path.Base(strings.TrimSpace(remotePath))
	base = strings.ReplaceAll(base, "\r", "")
	base = strings.ReplaceAll(base, "\n", "")
	base = strings.ReplaceAll(base, "\x00", "")
	base = strings.ReplaceAll(base, "\\", "_")
	base = strings.ReplaceAll(base, "/", "_")
	if base == "" || base == "." || base == ".." {
		return "download"
	}
	return base
}

func (s *Server) handleSftpDownload(w http.ResponseWriter, r *http.Request) {
	sessionID := strings.TrimSpace(r.URL.Query().Get("sessionId"))
	remotePath := strings.TrimSpace(r.URL.Query().Get("path"))
	if sessionID == "" || remotePath == "" || strings.ContainsRune(remotePath, 0) {
		http.Error(w, "sessionId and path are required", http.StatusBadRequest)
		return
	}
	entry, err := s.app.SftpStat(sessionID, remotePath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if entry.IsDir {
		http.Error(w, "directory download is not supported directly; compress as .tar.gz first", http.StatusBadRequest)
		return
	}
	tmpDir, err := os.MkdirTemp("", "arcssh-mobile-dl-*")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer os.RemoveAll(tmpDir)

	if err := s.app.SftpDownloadPaths(sessionID, []string{remotePath}, tmpDir); err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	localName := path.Base(remotePath)
	localPath := filepath.Join(tmpDir, filepath.Base(localName))
	f, err := os.Open(localPath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	disposition := mime.FormatMediaType("attachment", map[string]string{
		"filename": sanitizeDownloadName(remotePath),
	})
	if disposition == "" {
		disposition = `attachment; filename="download"`
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", disposition)
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.Copy(w, f)
}

type apiResponse struct {
	Data any `json:"data"`
}

type apiError struct {
	Error string `json:"error"`
}

func apiHandler(a *app.App) http.HandlerFunc {
	target := reflect.ValueOf(a)
	methods := make(map[string]reflect.Value)
	for i := range target.NumMethod() {
		methods[target.Type().Method(i).Name] = target.Method(i)
	}
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		writeErr := func(status int, err error) {
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(apiError{Error: err.Error()})
		}
		methodName := r.PathValue("method")
		method, ok := methods[methodName]
		if !ok {
			writeErr(http.StatusBadRequest, errors.New("unknown API method"))
			return
		}
		limit := 64 << 20
		switch methodName {
		case "SftpWriteText", "SftpWriteEditableFile", "SftpSaveEditableFile":
			limit = model.EditRequestBytes(model.MaxEditFileSizeMB)
		}
		r.Body = http.MaxBytesReader(w, r.Body, int64(limit))
		decoder := json.NewDecoder(r.Body)
		var input struct {
			Args []json.RawMessage `json:"args"`
		}
		if err := decoder.Decode(&input); err != nil {
			writeErr(http.StatusBadRequest, err)
			return
		}
		if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
			writeErr(http.StatusBadRequest, errors.New("request must contain one JSON object"))
			return
		}
		if input.Args == nil || len(input.Args) != method.Type().NumIn() {
			writeErr(http.StatusBadRequest, fmt.Errorf("expected args array with %d arguments", method.Type().NumIn()))
			return
		}
		args := make([]reflect.Value, len(input.Args))
		for i, raw := range input.Args {
			value := reflect.New(method.Type().In(i))
			if err := json.Unmarshal(raw, value.Interface()); err != nil {
				writeErr(http.StatusBadRequest, fmt.Errorf("argument %d: %w", i+1, err))
				return
			}
			args[i] = value.Elem()
		}
		out := method.Call(args)
		errType := reflect.TypeOf((*error)(nil)).Elem()
		nonErrCount := len(out)
		if nonErrCount > 0 && method.Type().Out(nonErrCount-1).Implements(errType) {
			if !out[nonErrCount-1].IsNil() {
				writeErr(http.StatusBadRequest, out[nonErrCount-1].Interface().(error))
				return
			}
			nonErrCount--
		}
		var data any
		switch nonErrCount {
		case 0:
			data = nil
		case 1:
			data = out[0].Interface()
		default:
			vals := make([]any, nonErrCount)
			for i := 0; i < nonErrCount; i++ {
				vals[i] = out[i].Interface()
			}
			data = vals
		}
		payload, err := json.Marshal(apiResponse{Data: data})
		if err != nil {
			writeErr(http.StatusInternalServerError, err)
			return
		}
		_, _ = w.Write(payload)
	}
}

type streamEvent struct {
	name string
	data []byte
}

type eventStream struct {
	mu     sync.Mutex
	subs   map[chan streamEvent]struct{}
	closed bool
}

func newEventStream() *eventStream {
	return &eventStream{subs: make(map[chan streamEvent]struct{})}
}

func (e *eventStream) Emit(name string, value any) {
	data, err := json.Marshal(value)
	if err != nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	for sub := range e.subs {
		select {
		case sub <- streamEvent{name, data}:
		default:
		}
	}
}

func (e *eventStream) close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.closed = true
	for sub := range e.subs {
		close(sub)
		delete(e.subs, sub)
	}
}

func (e *eventStream) serve(w http.ResponseWriter, r *http.Request) {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		http.Error(w, "event stream is closed", http.StatusServiceUnavailable)
		return
	}
	sub := make(chan streamEvent, 128)
	e.subs[sub] = struct{}{}
	e.mu.Unlock()
	defer func() {
		e.mu.Lock()
		delete(e.subs, sub)
		e.mu.Unlock()
	}()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	controller := http.NewResponseController(w)
	write := func(format string, args ...any) error {
		if err := controller.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
			return err
		}
		if _, err := fmt.Fprintf(w, format, args...); err != nil {
			return err
		}
		if err := controller.Flush(); err != nil {
			return err
		}
		return controller.SetWriteDeadline(time.Time{})
	}
	if err := write(": connected\n\n"); err != nil {
		return
	}
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if err := write(": keepalive\n\n"); err != nil {
				return
			}
		case msg, ok := <-sub:
			if !ok || write("event: %s\ndata: %s\n\n", msg.name, msg.data) != nil {
				return
			}
		}
	}
}
