package main

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"

	"github.com/google/uuid"
)

// 普通工具仍然串行处理，确认答复必须在原工具调用返回前送达。
type stdioForms struct {
	mu     sync.Mutex
	out    io.Writer
	closed bool
	reply  func([]byte)
}

func (s *stdioForms) setHandler(reply func([]byte)) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reply = reply
	return !s.closed
}

func (s *stdioForms) route(line []byte) bool {
	var head struct {
		JSONRPC, Method string
		ID              json.RawMessage
		Result, Error   json.RawMessage
	}
	if json.Unmarshal(line, &head) != nil || head.JSONRPC != "2.0" {
		return false
	}
	response := head.Method == "" && len(head.ID) > 0 && (len(head.Result) > 0 || len(head.Error) > 0)
	if !response && head.Method != "notifications/cancelled" {
		return false
	}
	s.mu.Lock()
	reply := s.reply
	s.mu.Unlock()
	if reply != nil {
		reply(line)
	}
	return true
}

func (s *stdioForms) close() {
	s.mu.Lock()
	s.closed = true
	reply := s.reply
	s.mu.Unlock()
	if reply != nil {
		reply(nil)
	}
}

func (s *stdioForms) standalone(ctx context.Context, se *standaloneEngine, c mcpcore.Caller, raw []byte) any {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	session := uuid.NewString()
	e := se.engine
	c.Form = &mcpcore.FormChannel{Session: session, Refresh: func() error {
		// 等待用户期间桌面端可能已改动策略或主机，重新读取供执行前复核。
		if err := se.store.ReloadReadOnly(); err != nil {
			return err
		}
		return e.Policy.Reload()
	}, Send: func(msg []byte) error {
		if !s.setHandler(func(reply []byte) {
			if reply == nil {
				cancel()
				return
			}
			e.Approvals.HandleFormReply(session, reply)
		}) {
			return io.ErrClosedPipe
		}
		return writeJSONLine(s.out, msg)
	}}
	defer s.setHandler(nil)
	return e.Handle(ctx, c, raw)
}

// 只转发本次请求的表单，最终工具结果仍由原来的 JSON-RPC 循环写出。
func (s *stdioForms) readStream(ctx context.Context, client *http.Client, ep mcpbridge.Endpoint, id clientIdentity, sid string, body io.ReadCloser) ([]byte, error) {
	defer body.Close()
	defer s.setHandler(nil)
	scan := bufio.NewScanner(body)
	scan.Buffer(make([]byte, 8192), model.EditRequestBytes(model.MaxEditFileSizeMB))
	for scan.Scan() {
		data, ok := bytes.CutPrefix(scan.Bytes(), []byte("data:"))
		if !ok {
			continue
		}
		data = bytes.TrimSpace(data)
		if len(data) == 0 {
			continue
		}
		var msg struct {
			Method string
			ID     json.RawMessage
		}
		if err := json.Unmarshal(data, &msg); err != nil {
			return nil, err
		}
		if msg.Method == "" {
			return bytes.Clone(data), nil
		}
		if msg.Method != "elicitation/create" || len(msg.ID) == 0 {
			return nil, errors.New("unexpected bridge request")
		}
		if !s.setHandler(func(reply []byte) {
			if reply == nil {
				body.Close()
				return
			}
			var head struct {
				Method string
				ID     json.RawMessage
			}
			if json.Unmarshal(reply, &head) != nil || (head.Method == "" && !bytes.Equal(head.ID, msg.ID)) {
				return
			}
			status, _, _, err := sendBridgeHTTP(ctx, client, ep, reply, id, sid)
			if err != nil || status != http.StatusAccepted {
				body.Close()
			}
		}) {
			return nil, io.ErrClosedPipe
		}
		if err := writeJSONLine(s.out, data); err != nil {
			return nil, err
		}
	}
	if err := scan.Err(); err != nil {
		return nil, err
	}
	return nil, io.ErrUnexpectedEOF
}
