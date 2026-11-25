package sshclient

import (
	"arcssh/internal/model"
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

func TestHTTPConnectPreservesBufferedSSHBytes(t *testing.T) {
	client, server := net.Pipe()
	defer server.Close()
	requestErr := make(chan error, 1)
	go func() {
		reader := bufio.NewReader(server)
		req, err := http.ReadRequest(reader)
		if err != nil {
			requestErr <- err
			return
		}
		if req.Method != "CONNECT" || req.Host != "ssh.example:2222" || req.Header.Get("Proxy-Authorization") != "Basic dXNlcjpwYXNz" {
			requestErr <- fmt.Errorf("unexpected HTTP CONNECT request")
			return
		}
		_, err = io.WriteString(server, "HTTP/1.1 200 Connection Established\r\n\r\nSSH-2.0-test\r\n")
		requestErr <- err
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	got, err := dialThrough(ctx, func(_ context.Context, _, address string) (net.Conn, error) {
		if address != "proxy.example:8080" {
			return nil, errors.New("wrong proxy endpoint")
		}
		return client, nil
	}, "ssh.example:2222", model.ProxyConfig{Type: "http", Host: "proxy.example", Port: 8080, Username: "user", Password: "pass"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer got.Close()
	line := make([]byte, len("SSH-2.0-test\r\n"))
	if _, err := io.ReadFull(got, line); err != nil || string(line) != "SSH-2.0-test\r\n" {
		t.Fatalf("buffered SSH banner not preserved: %q %v", line, err)
	}
	if err := <-requestErr; err != nil {
		t.Fatal(err)
	}
}

type noDeadlineConn struct{ net.Conn }

func (noDeadlineConn) SetDeadline(time.Time) error { return os.ErrNoDeadline }

func TestSOCKSCancellationWithoutNetworkDeadlines(t *testing.T) {
	client, server := net.Pipe()
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	read := make(chan error, 1)
	go func() {
		var greeting [3]byte
		_, err := io.ReadFull(server, greeting[:])
		cancel()
		read <- err
	}()
	done := make(chan error, 1)
	go func() {
		conn, err := dialThrough(ctx, func(context.Context, string, string) (net.Conn, error) { return noDeadlineConn{client}, nil },
			"ssh.example:22", model.ProxyConfig{Type: "socks5", Host: "proxy.example", Port: 1080}, nil)
		if conn != nil {
			conn.Close()
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil || !errors.Is(ctx.Err(), context.Canceled) {
			t.Fatal("cancelled SOCKS handshake succeeded", err)
		}
	case <-time.After(time.Second):
		t.Fatal("SOCKS did not cancel when transport deadlines were unavailable")
	}
	if err := <-read; err != nil {
		t.Fatal(err)
	}
}

type countingSigner struct {
	ssh.Signer
	count atomic.Int32
}

func (s *countingSigner) Sign(r io.Reader, data []byte) (*ssh.Signature, error) {
	s.count.Add(1)
	return s.Signer.Sign(r, data)
}

func testSigner(t *testing.T) ssh.Signer {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return signer
}

func TestSSHSessionSurvivesRekey(t *testing.T) {
	signer := &countingSigner{Signer: testSigner(t)}
	config := &ssh.ServerConfig{Config: ssh.Config{RekeyThreshold: 256}, NoClientAuth: true}
	config.AddHostKey(signer)
	listen, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listen.Close()
	srvDone := make(chan error, 1)
	go func() {
		raw, err := listen.Accept()
		if err != nil {
			srvDone <- err
			return
		}
		defer raw.Close()
		conn, _, reqs, err := ssh.NewServerConn(raw, config)
		if err != nil {
			srvDone <- err
			return
		}
		defer conn.Close()
		for req := range reqs {
			if err := req.Reply(true, req.Payload); err != nil {
				srvDone <- err
				return
			}
		}
		srvDone <- nil
	}()
	dir := t.TempDir()
	line := knownhosts.Line([]string{listen.Addr().String()}, signer.PublicKey())
	if err := os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(line+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	d := Dialer{Keys: NewKnownHosts(dir, func(string, any) {})}
	cfg := model.HostConfig{Host: "127.0.0.1", Port: listen.Addr().(*net.TCPAddr).Port, Auth: model.AuthConfig{Username: "test"}, Prefs: model.HostPrefs{TimeoutMs: 5000}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := d.Connect(ctx, cfg, true, true)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	cancel()
	sent := make([]byte, 2048)
	for range 4 {
		ok, data, err := conn.Client.SendRequest("rekey-test", true, sent)
		if err != nil || !ok || len(data) != len(sent) {
			t.Fatalf("SSH request through rekey: %t %d %v", ok, len(data), err)
		}
	}
	if signer.count.Load() < 2 {
		t.Fatal("SSH server did not rekey")
	}
	conn.Close()
	if err := <-srvDone; err != nil {
		t.Fatal(err)
	}
}

func TestRekeyRejectsChangedHostKey(t *testing.T) {
	approved, changed := testSigner(t).PublicKey(), testSigner(t).PublicKey()
	pin := handshakeHostKey{verify: func(string, net.Addr, ssh.PublicKey) error { return nil }}
	if err := pin.callback("host", nil, approved); err != nil {
		t.Fatal(err)
	}
	pin.handshakeDone, pin.verify = true, nil
	if err := pin.callback("host", nil, approved); err != nil {
		t.Fatal(err)
	}
	if err := pin.callback("host", nil, changed); err == nil {
		t.Fatal("changed key during rekey accepted")
	}
}
