package main

import (
	"arcssh/internal/app"
	"arcssh/internal/model"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"path"
	"reflect"
	"strings"
	"sync"
	"time"
)

func isLoopbackHost(host string) bool {
	return strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

func newBridge(a *app.App, events *eventStream, assets fs.FS, port string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/{method}", api(a))
	mux.HandleFunc("GET /events", events.serve)
	mux.HandleFunc("GET /ws/pty", func(w http.ResponseWriter, r *http.Request) { app.ServePTY(a, w, r) })
	files := http.FileServerFS(assets)
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if name != "" {
			info, err := fs.Stat(assets, name)
			if err == nil && !info.IsDir() {
				files.ServeHTTP(w, r)
				return
			}
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				http.Error(w, err.Error(), 500)
				return
			}
		}
		index, err := fs.ReadFile(assets, "index.html")
		if err != nil {
			http.Error(w, "frontend build unavailable", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(index)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		remote, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || !net.ParseIP(remote).IsLoopback() || !isLoopbackHost(host) ||
			!allowedOrigin(r.Header.Values("Origin"), port) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		mux.ServeHTTP(w, r)
	})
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
		return site.Port() == port || site.Port() == "5173"
	default:
		return false
	}
}

type apiResponse struct {
	Data any `json:"data"`
}

type apiError struct {
	Error string `json:"error"`
}

func api(a *app.App) http.HandlerFunc {
	target := reflect.ValueOf(a)
	methods := make(map[string]reflect.Value)
	for i := range target.NumMethod() {
		methods[target.Type().Method(i).Name] = target.Method(i)
	}
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		writeErr := func(status int, err error) {
			w.WriteHeader(status)
			json.NewEncoder(w).Encode(apiError{Error: err.Error()})
		}
		method, ok := methods[r.PathValue("method")]
		if !ok {
			writeErr(400, errors.New("unknown API method"))
			return
		}
		limit := 64 << 20
		switch r.PathValue("method") {
		case "SftpWriteText", "SftpWriteEditableFile", "SftpSaveEditableFile":
			limit = model.EditRequestBytes(model.MaxEditFileSizeMB)
		}
		r.Body = http.MaxBytesReader(w, r.Body, int64(limit))
		decoder := json.NewDecoder(r.Body)
		var input struct {
			Args []json.RawMessage `json:"args"`
		}
		if err := decoder.Decode(&input); err != nil {
			writeErr(400, err)
			return
		}
		if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
			writeErr(400, errors.New("request must contain one JSON object"))
			return
		}
		if input.Args == nil || len(input.Args) != method.Type().NumIn() {
			writeErr(400, fmt.Errorf("expected args array with %d arguments", method.Type().NumIn()))
			return
		}
		args := make([]reflect.Value, len(input.Args))
		for i, raw := range input.Args {
			value := reflect.New(method.Type().In(i))
			if err := json.Unmarshal(raw, value.Interface()); err != nil {
				writeErr(400, fmt.Errorf("argument %d: %w", i+1, err))
				return
			}
			args[i] = value.Elem()
		}
		out := method.Call(args)
		errType := reflect.TypeOf((*error)(nil)).Elem()
		nonErrCount := len(out)
		if nonErrCount > 0 && method.Type().Out(nonErrCount-1).Implements(errType) {
			if !out[nonErrCount-1].IsNil() {
				writeErr(400, out[nonErrCount-1].Interface().(error))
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
			writeErr(500, err)
			return
		}
		w.Write(payload)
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

func newEventStream() *eventStream { return &eventStream{subs: make(map[chan streamEvent]struct{})} }

func (e *eventStream) Emit(name string, value any) {
	data, err := json.Marshal(value)
	if err != nil {
		// An unencodable event affects only that event.
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	for sub := range e.subs {
		select {
		case sub <- streamEvent{name, data}:
		default:
			// A slow subscriber can still receive subsequent events.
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
	defer func() { e.mu.Lock(); delete(e.subs, sub); e.mu.Unlock() }()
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
