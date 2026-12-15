package tunnel

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// startMockSSHServer creates a real local loopback SSH server supporting
// direct-tcpip (-L / -D) and tcpip-forward (-R) channels for end-to-end tests.
func startMockSSHServer(t *testing.T) (addr string, closeFn func()) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatalf("NewSignerFromKey: %v", err)
	}
	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen mock ssh: %v", err)
	}

	var wg sync.WaitGroup
	done := make(chan struct{})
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
				sconn, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				defer sconn.Close()

				// Handle tcpip-forward global requests for -R testing
				go func() {
					var remoteListeners []net.Listener
					defer func() {
						for _, rl := range remoteListeners {
							_ = rl.Close()
						}
					}()
					for req := range reqs {
						switch req.Type {
						case "tcpip-forward":
							var payload struct {
								BindAddr string
								BindPort uint32
							}
							if err := ssh.Unmarshal(req.Payload, &payload); err != nil {
								_ = req.Reply(false, nil)
								continue
							}
							rln, err := net.Listen("tcp", net.JoinHostPort(payload.BindAddr, strconv.Itoa(int(payload.BindPort))))
							if err != nil {
								_ = req.Reply(false, nil)
								continue
							}
							remoteListeners = append(remoteListeners, rln)
							port := uint32(rln.Addr().(*net.TCPAddr).Port)
							_ = req.Reply(true, ssh.Marshal(struct{ Port uint32 }{Port: port}))
							go func(l net.Listener, bindHost string, bindPort uint32) {
								for {
									inc, err := l.Accept()
									if err != nil {
										return
									}
									go func(ic net.Conn) {
										defer ic.Close()
										ra := ic.RemoteAddr().(*net.TCPAddr)
										openPayload := ssh.Marshal(struct {
											DestAddr   string
											DestPort   uint32
											OriginAddr string
											OriginPort uint32
										}{
											DestAddr:   bindHost,
											DestPort:   bindPort,
											OriginAddr: ra.IP.String(),
											OriginPort: uint32(ra.Port),
										})
										ch, _, err := sconn.OpenChannel("forwarded-tcpip", openPayload)
										if err != nil {
											return
										}
										defer ch.Close()
										go io.Copy(ch, ic)
										_, _ = io.Copy(ic, ch)
									}(inc)
								}
							}(rln, payload.BindAddr, port)
						default:
							if req.WantReply {
								_ = req.Reply(false, nil)
							}
						}
					}
				}()

				// Handle direct-tcpip channels for -L and -D testing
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
					target, err := net.DialTimeout("tcp", net.JoinHostPort(payload.DestAddr, strconv.Itoa(int(payload.DestPort))), 3*time.Second)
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
						go io.Copy(target, ch)
						_, _ = io.Copy(ch, target)
					}()
				}
			}(raw)
		}
	}()

	return ln.Addr().String(), func() {
		close(done)
		_ = ln.Close()
		wg.Wait()
	}
}

func startEchoServer(t *testing.T) (int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("echo listen: %v", err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, func() { _ = ln.Close() }
}

func dialMockSSH(t *testing.T, addr string) (*ssh.Client, func(), error) {
	t.Helper()
	c, err := ssh.Dial("tcp", addr, &ssh.ClientConfig{
		User:            "test",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         3 * time.Second,
	})
	if err != nil {
		return nil, nil, err
	}
	return c, func() { _ = c.Close() }, nil
}

func TestLocalRemoteDynamicAndTemporaryTunnels(t *testing.T) {
	sshAddr, closeSSH := startMockSSHServer(t)
	defer closeSSH()
	echoPort, closeEcho := startEchoServer(t)
	defer closeEcho()

	mgr := NewManager(func(ctx context.Context, hostID string) (*ssh.Client, func(), error) {
		return dialMockSSH(t, sshAddr)
	}, nil)
	defer mgr.Shutdown()

	// 1. Local forwarding (-L) via StartTemporary (random port)
	rule, st, err := mgr.StartTemporary("h1", "127.0.0.1", echoPort, "echo-temp")
	if err != nil {
		t.Fatalf("StartTemporary: %v", err)
	}
	if st.State != "running" || st.LocalPort == 0 || rule.LocalPort != st.LocalPort {
		t.Fatalf("unexpected temp tunnel status: rule=%+v status=%+v", rule, st)
	}
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", st.LocalPort), 2*time.Second)
	if err != nil {
		t.Fatalf("dial local tunnel: %v", err)
	}
	msg := []byte("hello-arcssh-local")
	if _, err := conn.Write(msg); err != nil {
		t.Fatalf("write local tunnel: %v", err)
	}
	buf := make([]byte, len(msg))
	if _, err := io.ReadFull(conn, buf); err != nil {
		t.Fatalf("read local tunnel: %v", err)
	}
	_ = conn.Close()
	if !bytes.Equal(buf, msg) {
		t.Fatalf("expected %q, got %q", msg, buf)
	}

	// 2. Dynamic SOCKS5 (-D)
	dynSt, err := mgr.Start(Rule{
		ID:        "dyn-1",
		Name:      "socks5",
		HostID:    "h1",
		Type:      "dynamic",
		LocalHost: "127.0.0.1",
		LocalPort: 0,
		Enabled:   true,
	})
	if err != nil {
		t.Fatalf("start dynamic tunnel: %v", err)
	}
	sc, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", dynSt.LocalPort), 2*time.Second)
	if err != nil {
		t.Fatalf("dial socks5: %v", err)
	}
	// Greeting: ver=5, nmethods=1, no-auth=0
	_, _ = sc.Write([]byte{5, 1, 0})
	greetReply := make([]byte, 2)
	if _, err := io.ReadFull(sc, greetReply); err != nil || greetReply[0] != 5 || greetReply[1] != 0 {
		t.Fatalf("socks5 greeting failed: %v %x", err, greetReply)
	}
	// Request: CONNECT 127.0.0.1:echoPort
	req := []byte{5, 1, 0, 1, 127, 0, 0, 1, 0, 0}
	binary.BigEndian.PutUint16(req[8:10], uint16(echoPort))
	_, _ = sc.Write(req)
	rep := make([]byte, 10)
	if _, err := io.ReadFull(sc, rep); err != nil || rep[1] != 0 {
		t.Fatalf("socks5 connect failed: %v %x", err, rep)
	}
	dMsg := []byte("hello-socks5")
	_, _ = sc.Write(dMsg)
	dBuf := make([]byte, len(dMsg))
	if _, err := io.ReadFull(sc, dBuf); err != nil {
		t.Fatalf("socks5 echo read: %v", err)
	}
	_ = sc.Close()
	if !bytes.Equal(dBuf, dMsg) {
		t.Fatalf("socks5 expected %q, got %q", dMsg, dBuf)
	}

	// 3. Remote forwarding (-R): listen on free port via SSH server, forward to local echo server
	probeLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("pick free remote port: %v", err)
	}
	freeRemotePort := probeLn.Addr().(*net.TCPAddr).Port
	_ = probeLn.Close()

	remSt, err := mgr.Start(Rule{
		ID:         "rem-1",
		Name:       "remote-echo",
		HostID:     "h1",
		Type:       "remote",
		LocalHost:  "127.0.0.1",
		LocalPort:  echoPort,
		RemoteHost: "127.0.0.1",
		RemotePort: freeRemotePort,
		Enabled:    true,
	})
	if err != nil || remSt.State != "running" {
		t.Fatalf("start remote tunnel: err=%v status=%+v", err, remSt)
	}
	rc, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", freeRemotePort), 2*time.Second)
	if err != nil {
		t.Fatalf("dial remote forwarded port: %v", err)
	}
	rMsg := []byte("hello-remote-fwd")
	_, _ = rc.Write(rMsg)
	rBuf := make([]byte, len(rMsg))
	if _, err := io.ReadFull(rc, rBuf); err != nil {
		t.Fatalf("read remote fwd: %v", err)
	}
	_ = rc.Close()
	if !bytes.Equal(rBuf, rMsg) {
		t.Fatalf("remote expected %q, got %q", rMsg, rBuf)
	}

	// Stop one tunnel cleanly
	if err := mgr.Stop(rule.ID); err != nil {
		t.Fatalf("stop temp tunnel: %v", err)
	}
	if st := mgr.Status(rule.ID); st.State != "stopped" {
		t.Fatalf("expected stopped status, got %+v", st)
	}
}

func TestFatalErrorStopsImmediatelyAndTransientReconnects(t *testing.T) {
	// 1. Auth error must classify as fatal and never loop
	var calls atomic.Int32
	mgrFatal := NewManager(func(ctx context.Context, hostID string) (*ssh.Client, func(), error) {
		calls.Add(1)
		return nil, nil, errors.New("ssh: unable to authenticate, attempted methods [none password]")
	}, nil)
	mgrFatal.backoffFn = func(int) time.Duration { return 10 * time.Millisecond }
	defer mgrFatal.Shutdown()

	st, err := mgrFatal.Start(Rule{
		ID:         "fatal-1",
		HostID:     "h1",
		Type:       "local",
		LocalHost:  "127.0.0.1",
		LocalPort:  0,
		RemoteHost: "127.0.0.1",
		RemotePort: 80,
		Enabled:    true,
	})
	if err == nil || st.State != "error" {
		t.Fatalf("expected immediate fatal error, got err=%v st=%+v", err, st)
	}
	time.Sleep(50 * time.Millisecond)
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected fatal auth error not to retry, got %d calls", got)
	}

	// 2. Port already in use must stop immediately
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("occupy port: %v", err)
	}
	defer occupied.Close()
	occupiedPort := occupied.Addr().(*net.TCPAddr).Port

	sshAddr, closeSSH := startMockSSHServer(t)
	defer closeSSH()
	mgrPort := NewManager(func(ctx context.Context, hostID string) (*ssh.Client, func(), error) {
		return dialMockSSH(t, sshAddr)
	}, nil)
	defer mgrPort.Shutdown()

	st2, err2 := mgrPort.Start(Rule{
		ID:         "busy-1",
		HostID:     "h1",
		Type:       "local",
		LocalHost:  "127.0.0.1",
		LocalPort:  occupiedPort,
		RemoteHost: "127.0.0.1",
		RemotePort: 80,
		Enabled:    true,
	})
	if err2 == nil || st2.State != "error" {
		t.Fatalf("expected port busy error, got err=%v st=%+v", err2, st2)
	}

	// 3. Backoff schedule check
	if ReconnectBackoff(1) != 3*time.Second || ReconnectBackoff(2) != 6*time.Second || ReconnectBackoff(10) != 60*time.Second {
		t.Fatalf("unexpected backoff schedule: %v %v %v", ReconnectBackoff(1), ReconnectBackoff(2), ReconnectBackoff(10))
	}
}
