package mcpbridge

import (
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

type Endpoint struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}
type listener struct {
	srv      *http.Server
	addr     string
	cancel   context.CancelFunc
	done     chan error
	mu       sync.Mutex
	closing  bool
	requests sync.WaitGroup
}

func (l *listener) stop() error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	l.closing = true
	l.mu.Unlock()
	l.cancel()
	err := errors.Join(l.srv.Close(), <-l.done)
	l.requests.Wait()
	return err
}

type scoped struct {
	caller mcpcore.Caller
	ctx    context.Context
	cancel context.CancelFunc
}
type Server struct {
	mu                       sync.RWMutex
	dir                      string
	maxEditMB                func() int
	engine                   *mcpcore.Engine
	root                     context.Context
	bridge, http             *listener
	external, token, httpErr string
	runs                     map[string]scoped
	configMu                 sync.Mutex
	closed                   bool
}

func token() string          { var b [32]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }
func match(a, b string) bool { return a != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }
func New(ctx context.Context, dir string, e *mcpcore.Engine, maxEditMB func() int) (*Server, error) {
	b := &Server{dir: dir, engine: e, root: ctx, maxEditMB: maxEditMB, external: token(), runs: map[string]scoped{}}
	l, err := b.listen("127.0.0.1:0", false)
	if err != nil {
		return nil, err
	}
	b.bridge = l
	data, err := json.Marshal(Endpoint{"http://" + l.addr + "/mcp", b.external})
	if err == nil {
		err = privateFile(filepath.Join(dir, "mcp-bridge.json"), data)
	}
	if err != nil {
		return nil, errors.Join(err, l.stop())
	}
	b.Configure(e.Policy.Get())
	return b, nil
}
func (b *Server) listen(addr string, httpMode bool) (*listener, error) {
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(b.root)
	l := &listener{addr: ln.Addr().String(), cancel: cancel, done: make(chan error, 1)}
	l.srv = &http.Server{BaseContext: func(net.Listener) context.Context { return ctx }, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		l.mu.Lock()
		if l.closing {
			l.mu.Unlock()
			http.Error(w, "Server closing", 503)
			return
		}
		l.requests.Add(1)
		l.mu.Unlock()
		defer l.requests.Done()
		if r.URL.Path != "/mcp" {
			http.NotFound(w, r)
			return
		}
		orig := r.Header.Values("Origin")
		if r.Host != l.addr || len(orig) > 1 || len(orig) == 1 && orig[0] != "http://"+l.addr {
			http.Error(w, "Forbidden", 403)
			return
		}
		auth, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			http.Error(w, "Unauthorized", 401)
			return
		}
		b.mu.RLock()
		var caller mcpcore.Caller
		var runCtx context.Context
		switch {
		case httpMode && match(b.token, auth):
			caller.Source = "http-mcp"
		case !httpMode && match(b.external, auth):
			caller.Source = "external-mcp"
		case !httpMode:
			if scope, found := b.runs[auth]; found {
				caller = scope.caller
				runCtx = scope.ctx
			}
		}
		b.mu.RUnlock()
		if caller.Source == "" {
			http.Error(w, "Unauthorized", 401)
			return
		}
		if r.Method != "POST" {
			w.Header().Set("Allow", "POST")
			http.Error(w, "Method not allowed", 405)
			return
		}
		if cap, ok := r.Header["X-Arcssh-Allow-Writes"]; ok {
			caller.ReadOnly = caller.ReadOnly || len(cap) != 1 || !mcpcore.AllowsWrites(cap[0])
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, int64(model.EditRequestBytes(b.maxEditMB()))))
		if err != nil {
			http.Error(w, "Invalid request body", 400)
			return
		}
		requestCtx := r.Context()
		if runCtx != nil {
			var stop context.CancelFunc
			requestCtx, stop = context.WithCancel(requestCtx)
			defer stop()
			after := context.AfterFunc(runCtx, stop)
			defer after()
			if runCtx.Err() != nil {
				http.Error(w, "Revoked", 401)
				return
			}
		}
		result := b.engine.Handle(requestCtx, caller, raw)
		if result == nil {
			w.WriteHeader(202)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(result)
	})}
	go func() {
		err := l.srv.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		l.done <- err
	}()
	return l, nil
}
func (b *Server) RegisterPiRunToken(ids []string, writes bool) (Endpoint, func(), error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return Endpoint{}, nil, errors.New("bridge closed")
	}
	key := token()
	ctx, cancel := context.WithCancel(b.root)
	b.runs[key] = scoped{mcpcore.Caller{Source: "pi-agent", HostIDs: slices.Clone(ids), ReadOnly: !writes}, ctx, cancel}
	return Endpoint{"http://" + b.bridge.addr + "/mcp", key}, func() { b.mu.Lock(); delete(b.runs, key); cancel(); b.mu.Unlock() }, nil
}
func (b *Server) Rotate() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return errors.New("bridge closed")
	}
	t := token()
	if err := privateFile(filepath.Join(b.dir, "mcp-http-token"), []byte(t)); err != nil {
		return err
	}
	b.token = t
	return nil
}
func (b *Server) Configure(p model.McpPolicy) {
	b.configMu.Lock()
	defer b.configMu.Unlock()
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	addr := fmt.Sprintf("127.0.0.1:%d", p.HTTPPort)
	old := b.http
	if p.HTTPEnabled && old != nil && old.addr == addr {
		b.mu.Unlock()
		return
	}
	b.http = nil
	b.httpErr = ""
	b.mu.Unlock()
	err := old.stop()
	var l *listener
	if p.HTTPEnabled && err == nil {
		err = b.ensureToken()
		if err == nil {
			l, err = b.listen(addr, true)
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.http = l
	if err != nil {
		b.httpErr = err.Error()
	}
}
func (b *Server) ensureToken() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.token != "" {
		return nil
	}
	file := filepath.Join(b.dir, "mcp-http-token")
	data, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		data = []byte(token())
	} else if err != nil {
		return err
	}
	decoded, err := hex.DecodeString(string(data))
	if err != nil || len(decoded) != 32 {
		return errors.New("invalid MCP HTTP token file")
	}
	if err := privateFile(file, data); err != nil {
		return err
	}
	b.token = string(data)
	return nil
}
func (b *Server) Status(binary string) model.McpStatus {
	p := b.engine.Policy.Get()
	b.mu.RLock()
	defer b.mu.RUnlock()
	s := model.McpStatus{BridgeRunning: !b.closed, DataDir: b.dir, McpBinaryPath: binary, HTTPEnabled: p.HTTPEnabled, HTTPRunning: b.http != nil, HTTPError: b.httpErr, HTTPToken: b.token}
	if b.http != nil {
		s.HTTPEndpoint = "http://" + b.http.addr + "/mcp"
	}
	return s
}
func (b *Server) Close() error {
	b.configMu.Lock()
	defer b.configMu.Unlock()
	b.mu.Lock()
	b.closed = true
	for k, r := range b.runs {
		r.cancel()
		delete(b.runs, k)
	}
	h := b.http
	b.http = nil
	b.mu.Unlock()
	return errors.Join(os.Remove(filepath.Join(b.dir, "mcp-bridge.json")), b.bridge.stop(), h.stop())
}
