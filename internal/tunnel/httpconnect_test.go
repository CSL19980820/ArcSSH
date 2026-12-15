package tunnel

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestLoopbackEnforcementAndMaxStreamsValidation(t *testing.T) {
	invalid := []Rule{
		{ID: "r1", HostID: "h1", Type: "local", LocalHost: "localhost", LocalPort: 8080, RemoteHost: "127.0.0.1", RemotePort: 80},
		{ID: "r2", HostID: "h1", Type: "local", LocalHost: "0.0.0.0", LocalPort: 8080, RemoteHost: "127.0.0.1", RemotePort: 80},
		{ID: "r3", HostID: "h1", Type: "dynamic", LocalHost: "::", LocalPort: 1080},
		{ID: "r4", HostID: "h1", Type: "http", LocalHost: "192.168.1.10", LocalPort: 8888},
		{ID: "r5", HostID: "h1", Type: "http", LocalHost: "127.0.0.1", LocalPort: 8888, MaxStreams: -1},
	}
	for _, r := range invalid {
		rule := r
		if err := ValidateRule(&rule); err == nil {
			t.Fatalf("expected ValidateRule to reject rule %+v", r)
		}
	}

	valid := []Rule{
		{ID: "v1", HostID: "h1", Type: "local", LocalHost: "127.0.0.1", LocalPort: 0, RemoteHost: "127.0.0.1", RemotePort: 80},
		{ID: "v2", HostID: "h1", Type: "http", LocalHost: "::1", LocalPort: 0},
		{ID: "v3", HostID: "h1", Type: "http", LocalHost: "0.0.0.0", LocalPort: 0, AllowNonLoopback: true, MaxStreams: 8},
	}
	for _, r := range valid {
		rule := r
		if err := ValidateRule(&rule); err != nil {
			t.Fatalf("expected ValidateRule to accept rule %+v: %v", r, err)
		}
	}
}

func TestHTTPConnectStatusCodesAndBufferedPayload(t *testing.T) {
	echoPort, closeEcho := startEchoServer(t)
	defer closeEcho()

	// 1. Success (200) + pipelined trailing payload bytes
	cConn, sConn := net.Pipe()
	done := make(chan error, 1)
	go func() {
		defer sConn.Close()
		stream, remote, _, err := handleHTTPConnectConn(context.Background(), sConn, func(_ context.Context, network, addr string) (net.Conn, error) {
			return net.DialTimeout(network, addr, time.Second)
		})
		if err != nil {
			done <- err
			return
		}
		defer remote.Close()
		go func() {
			_, _ = io.Copy(remote, stream)
			_ = remote.Close()
		}()
		_, copyErr := io.Copy(stream, remote)
		done <- copyErr
	}()

	req := fmt.Sprintf("CONNECT 127.0.0.1:%d HTTP/1.1\r\nHost: 127.0.0.1:%d\r\n\r\nPIPELINED", echoPort, echoPort)
	if _, err := io.WriteString(cConn, req); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(cConn)
	status, err := br.ReadString('\n')
	if err != nil || !strings.Contains(status, "200") {
		t.Fatalf("expected 200 status, got %q err=%v", status, err)
	}
	blank, _ := br.ReadString('\n')
	if blank != "\r\n" {
		t.Fatalf("expected CRLF terminator, got %q", blank)
	}
	payload := make([]byte, len("PIPELINED"))
	if _, err := io.ReadFull(br, payload); err != nil || string(payload) != "PIPELINED" {
		t.Fatalf("expected pipelined payload back from echo server, got %q err=%v", payload, err)
	}
	_ = cConn.Close()
	_ = <-done

	// 2. Status codes 400 / 405 / 431 / 502 / 504
	cases := []struct {
		name string
		raw  string
		dial httpConnectDialFunc
		want string
	}{
		{
			name: "400-bad-target",
			raw:  "CONNECT bad_target HTTP/1.1\r\n\r\n",
			want: "400 Bad Request",
		},
		{
			name: "405-method-not-allowed",
			raw:  "GET 127.0.0.1:80 HTTP/1.1\r\n\r\n",
			want: "405 Method Not Allowed",
		},
		{
			name: "431-header-too-large",
			raw:  "CONNECT 127.0.0.1:80 HTTP/1.1\r\nX-Big: " + strings.Repeat("a", 8200) + "\r\n\r\n",
			want: "431 Request Header Fields Too Large",
		},
		{
			name: "502-bad-gateway",
			raw:  "CONNECT 127.0.0.1:80 HTTP/1.1\r\n\r\n",
			dial: func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("refused") },
			want: "502 Bad Gateway",
		},
		{
			name: "504-gateway-timeout",
			raw:  "CONNECT 127.0.0.1:80 HTTP/1.1\r\n\r\n",
			dial: func(context.Context, string, string) (net.Conn, error) { return nil, context.DeadlineExceeded },
			want: "504 Gateway Timeout",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cc, sc := net.Pipe()
			defer cc.Close()
			dial := tc.dial
			if dial == nil {
				dial = func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("unexpected dial") }
			}
			go func() {
				defer sc.Close()
				_, _, _, _ = handleHTTPConnectConn(context.Background(), sc, dial)
			}()
			go func(raw string) {
				_, _ = io.WriteString(cc, raw)
			}(tc.raw)
			resp, _ := io.ReadAll(cc)
			if !strings.Contains(string(resp), tc.want) {
				t.Fatalf("expected %q in HTTP reply, got %q", tc.want, string(resp))
			}
		})
	}
}

func startHalfCloseSSHServer(t *testing.T) (string, func()) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			raw, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				defer c.Close()
				sc, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				defer sc.Close()
				go ssh.DiscardRequests(reqs)
				for newCh := range chans {
					if newCh.ChannelType() != "direct-tcpip" {
						_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					var payload struct {
						DestAddr   string
						DestPort   uint32
						OriginAddr string
						OriginPort uint32
					}
					if err := ssh.Unmarshal(newCh.ExtraData(), &payload); err != nil {
						_ = newCh.Reject(ssh.ConnectionFailed, err.Error())
						continue
					}
					target, err := net.DialTimeout("tcp", net.JoinHostPort(payload.DestAddr, strconv.Itoa(int(payload.DestPort))), 2*time.Second)
					if err != nil {
						_ = newCh.Reject(ssh.ConnectionFailed, err.Error())
						continue
					}
					ch, requests, err := newCh.Accept()
					if err != nil {
						_ = target.Close()
						continue
					}
					go ssh.DiscardRequests(requests)
					go func() {
						defer ch.Close()
						defer target.Close()
						var cpWg sync.WaitGroup
						cpWg.Add(2)
						go func() {
							defer cpWg.Done()
							_, _ = io.Copy(target, ch)
							if cw, ok := target.(interface{ CloseWrite() error }); ok {
								_ = cw.CloseWrite()
							}
						}()
						go func() {
							defer cpWg.Done()
							_, _ = io.Copy(ch, target)
							_ = ch.CloseWrite()
						}()
						cpWg.Wait()
					}()
				}
			}(raw)
		}
	}()
	return ln.Addr().String(), func() {
		_ = ln.Close()
		wg.Wait()
	}
}

func TestHTTPTunnelManagerAndMaxStreamsEnforcement(t *testing.T) {
	sshAddr, closeSSH := startHalfCloseSSHServer(t)
	defer closeSSH()
	echoPort, closeEcho := startEchoServer(t)
	defer closeEcho()

	mgr := NewManager(func(ctx context.Context, hostID string) (*ssh.Client, func(), error) {
		return dialMockSSH(t, sshAddr)
	}, nil)
	defer mgr.Shutdown()

	st, err := mgr.Start(Rule{
		ID:         "http-1",
		Name:       "http-proxy",
		HostID:     "h1",
		Type:       "http",
		LocalHost:  "127.0.0.1",
		LocalPort:  0,
		MaxStreams: 2,
		Enabled:    true,
	})
	if err != nil || st.State != "running" || st.LocalPort == 0 {
		t.Fatalf("start http tunnel: err=%v status=%+v", err, st)
	}

	dialHTTP := func() net.Conn {
		c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", st.LocalPort), 2*time.Second)
		if err != nil {
			t.Fatalf("dial http tunnel: %v", err)
		}
		_, _ = fmt.Fprintf(c, "CONNECT 127.0.0.1:%d HTTP/1.1\r\nHost: 127.0.0.1:%d\r\n\r\n", echoPort, echoPort)
		return c
	}

	c1 := dialHTTP()
	c2 := dialHTTP()
	readHTTP200 := func(label string, c net.Conn) {
		c.SetReadDeadline(time.Now().Add(2 * time.Second))
		r := bufio.NewReader(c)
		line, err := r.ReadString('\n')
		if err != nil || !strings.Contains(line, "200") {
			t.Fatalf("%s expected 200 CONNECT response, got %q err=%v status=%+v", label, line, err, mgr.Status("http-1"))
		}
		_, _ = r.ReadString('\n')
		c.SetReadDeadline(time.Time{})
	}
	readHTTP200("c1", c1)
	readHTTP200("c2", c2)

	// Verify both live streams relay traffic concurrently.
	var wg sync.WaitGroup
	for i, c := range []net.Conn{c1, c2} {
		wg.Add(1)
		go func(idx int, conn net.Conn) {
			defer wg.Done()
			msg := []byte(fmt.Sprintf("stream-%d", idx))
			_, _ = conn.Write(msg)
			buf := make([]byte, len(msg))
			if _, err := io.ReadFull(conn, buf); err != nil || !bytes.Equal(buf, msg) {
				t.Errorf("stream %d echo mismatch: %q err=%v", idx, buf, err)
			}
		}(i, c)
	}
	wg.Wait()

	// 3rd stream exceeds MaxStreams=2 and must be rejected immediately (closed).
	c3, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", st.LocalPort), 2*time.Second)
	if err == nil {
		_, _ = fmt.Fprintf(c3, "CONNECT 127.0.0.1:%d HTTP/1.1\r\n\r\n", echoPort)
		c3.SetReadDeadline(time.Now().Add(time.Second))
		buf := make([]byte, 16)
		if n, rerr := c3.Read(buf); n > 0 || rerr == nil {
			t.Fatalf("expected 3rd connection to close under MaxStreams=2, got n=%d data=%q err=%v", n, buf[:n], rerr)
		}
		_ = c3.Close()
	}

	// Releasing c1 frees a slot so a new connection succeeds.
	_ = c1.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Status("http-1").ActiveConns <= 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	c4 := dialHTTP()
	readHTTP200("c4", c4)
	_ = c4.Close()
	_ = c2.Close()
}
