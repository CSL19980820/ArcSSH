package sshbridge

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

func startMockUpstreamSSH(t *testing.T) (*ssh.Client, func()) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	srvCfg := &ssh.ServerConfig{NoClientAuth: true}
	srvCfg.AddHostKey(signer)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}

	memHandlers := sftp.InMemHandler()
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
				sc, chans, reqs, err := ssh.NewServerConn(c, srvCfg)
				if err != nil {
					return
				}
				defer sc.Close()
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					switch nc.ChannelType() {
					case "session":
						ch, chReqs, err := nc.Accept()
						if err != nil {
							continue
						}
						go func(channel ssh.Channel, requests <-chan *ssh.Request) {
							defer channel.Close()
							for req := range requests {
								switch req.Type {
								case "exec":
									var p struct{ Command string }
									_ = ssh.Unmarshal(req.Payload, &p)
									_ = req.Reply(true, nil)
									_, _ = io.WriteString(channel, "ECHO:"+p.Command)
									exitStatus := make([]byte, 4)
									binary.BigEndian.PutUint32(exitStatus, 0)
									_, _ = channel.SendRequest("exit-status", false, exitStatus)
									return
								case "subsystem":
									var sub struct{ Name string }
									if ssh.Unmarshal(req.Payload, &sub) == nil && sub.Name == "sftp" {
										_ = req.Reply(true, nil)
										srv := sftp.NewRequestServer(channel, memHandlers)
										_ = srv.Serve()
										return
									}
									_ = req.Reply(false, nil)
								default:
									_ = req.Reply(false, nil)
								}
							}
						}(ch, chReqs)

					case "direct-tcpip":
						var d directTCPIPData
						if err := ssh.Unmarshal(nc.ExtraData(), &d); err != nil {
							_ = nc.Reject(ssh.ConnectionFailed, "bad payload")
							continue
						}
						target, err := net.DialTimeout("tcp", net.JoinHostPort(d.DestAddr, "0"), time.Second)
						_ = target
						_ = err
						ch, chReqs, err := nc.Accept()
						if err != nil {
							continue
						}
						go ssh.DiscardRequests(chReqs)
						go func(channel ssh.Channel) {
							defer channel.Close()
							_, _ = io.WriteString(channel, "FORWARDED_OK")
						}(ch)

					default:
						_ = nc.Reject(ssh.UnknownChannelType, "unsupported")
					}
				}
			}(raw)
		}
	}()

	client, err := ssh.Dial("tcp", ln.Addr().String(), &ssh.ClientConfig{
		User:            "test",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         3 * time.Second,
	})
	if err != nil {
		_ = ln.Close()
		t.Fatal(err)
	}

	cleanup := func() {
		_ = client.Close()
		_ = ln.Close()
		wg.Wait()
	}
	return client, cleanup
}

type pipePairConn struct {
	r io.ReadCloser
	w io.WriteCloser
}

func (p *pipePairConn) Read(b []byte) (int, error)  { return p.r.Read(b) }
func (p *pipePairConn) Write(b []byte) (int, error) { return p.w.Write(b) }
func (p *pipePairConn) Close() error                { return errors.Join(p.r.Close(), p.w.Close()) }
func (p *pipePairConn) LocalAddr() net.Addr         { return dummyAddr("local") }
func (p *pipePairConn) RemoteAddr() net.Addr        { return dummyAddr("remote") }
func (p *pipePairConn) SetDeadline(time.Time) error { return nil }
func (p *pipePairConn) SetReadDeadline(time.Time) error {
	return nil
}
func (p *pipePairConn) SetWriteDeadline(time.Time) error {
	return nil
}

type dummyAddr string

func (d dummyAddr) Network() string { return "pipe" }
func (d dummyAddr) String() string  { return string(d) }

func dialThroughProxy(t *testing.T, dataDir, alias string) (*ssh.Client, func()) {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()

	proxyDone := make(chan error, 1)
	go func() {
		proxyDone <- RunProxy(dataDir, alias, inR, outW)
		_ = outW.Close()
		_ = inR.Close()
	}()

	conn := &pipePairConn{r: outR, w: inW}
	c, chans, reqs, err := ssh.NewClientConn(conn, alias+":22", &ssh.ClientConfig{
		User:            "dev",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	})
	if err != nil {
		_ = conn.Close()
		select {
		case proxyErr := <-proxyDone:
			t.Fatalf("SSH handshake through RunProxy failed: %v (proxy: %v)", err, proxyErr)
		default:
			t.Fatalf("SSH handshake through RunProxy failed: %v", err)
		}
	}
	client := ssh.NewClient(c, chans, reqs)
	return client, func() {
		_ = client.Close()
		_ = conn.Close()
		<-proxyDone
	}
}

func TestBridgeEndToEndExecForwardAndReadOnlySFTP(t *testing.T) {
	upstream, stopUpstream := startMockUpstreamSSH(t)
	defer stopUpstream()

	// Seed a readable file on upstream in-memory SFTP.
	seedSFTP, err := sftp.NewClient(upstream)
	if err != nil {
		t.Fatal(err)
	}
	f, err := seedSFTP.Create("/hello.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.Write([]byte("bridge-content"))
	_ = f.Close()
	_ = seedSFTP.Close()

	dataDir := t.TempDir()
	alias := MakeHostAlias("Prod Web", "sess-123")
	var readOnlyFlag bool

	srv := New(dataDir, func(reqAlias string) (*TargetLease, error) {
		if reqAlias != alias {
			return nil, errors.New("unknown alias")
		}
		return &TargetLease{
			Client:   upstream,
			HostID:   "host-1",
			HostName: "Prod Web",
			ReadOnly: readOnlyFlag,
			Release:  func() {},
		}, nil
	})
	if err := srv.Start(); err != nil {
		t.Fatalf("bridge Start failed: %v", err)
	}
	defer srv.Close()

	// 1. Exec multiplexing through RunProxy over local IPC pipe/socket.
	client, closeClient := dialThroughProxy(t, dataDir, alias)
	sess, err := client.NewSession()
	if err != nil {
		closeClient()
		t.Fatal(err)
	}
	out, err := sess.Output("uname -a")
	_ = sess.Close()
	if err != nil {
		closeClient()
		t.Fatalf("exec via bridge failed: %v", err)
	}
	if string(out) != "ECHO:uname -a" {
		closeClient()
		t.Fatalf("unexpected exec output: %q", string(out))
	}

	// 2. Direct-TCPIP port forward check.
	fwdConn, err := client.Dial("tcp", "127.0.0.1:8080")
	if err != nil {
		closeClient()
		t.Fatalf("direct-tcpip via bridge failed: %v", err)
	}
	fwdBytes, _ := io.ReadAll(fwdConn)
	_ = fwdConn.Close()
	if string(fwdBytes) != "FORWARDED_OK" {
		closeClient()
		t.Fatalf("unexpected direct-tcpip output: %q", string(fwdBytes))
	}
	closeClient()

	// 3. Bridge Read-Only SFTP mode allows reads and blocks writes with permission denied.
	readOnlyFlag = true
	roClient, closeRO := dialThroughProxy(t, dataDir, alias)
	defer closeRO()

	roSFTP, err := sftp.NewClient(roClient)
	if err != nil {
		t.Fatalf("open read-only SFTP via bridge failed: %v", err)
	}
	defer roSFTP.Close()

	rf, err := roSFTP.Open("/hello.txt")
	if err != nil {
		t.Fatalf("read-only SFTP Open failed: %v", err)
	}
	got, err := io.ReadAll(rf)
	_ = rf.Close()
	if err != nil || string(got) != "bridge-content" {
		t.Fatalf("read-only SFTP content mismatch: %q err=%v", string(got), err)
	}

	if wf, wErr := roSFTP.Create("/evil.txt"); wErr == nil {
		_ = wf.Close()
		t.Fatal("read-only SFTP must reject file creation")
	}
	if rmErr := roSFTP.Remove("/hello.txt"); rmErr == nil {
		t.Fatal("read-only SFTP must reject file deletion")
	}
}

func TestSSHConfigMergeAndProxyCommandEscaping(t *testing.T) {
	if runtime.GOOS == "windows" {
		cmd := FormatProxyCommand(`C:\Users\张三 Space\.arcssh\bin\arcssh-mcp.exe`)
		if strings.Contains(cmd, `\`) {
			t.Fatalf("Windows ProxyCommand should normalize to forward slashes: %s", cmd)
		}
		if !strings.HasSuffix(cmd, `proxy %h`) {
			t.Fatalf("unexpected ProxyCommand suffix: %s", cmd)
		}
	}

	block := BuildSSHConfigBlock("/opt/arc ssh/$bin/arcssh-mcp", "/home/user/.config/arcssh/known_hosts")
	existing := "Host mybox\n  HostName 10.0.0.1\n\nHost *\n  ServerAliveInterval 60\n"
	merged := MergeSSHConfigBlock(existing, block)

	idxArc := strings.Index(merged, "Host *.arcssh")
	idxWild := strings.Index(merged, "Host *")
	if idxArc < 0 || idxWild < 0 || idxArc > idxWild {
		t.Fatalf("Host *.arcssh must be inserted before catch-all Host *:\n%s", merged)
	}

	// Idempotent second merge must not duplicate markers.
	merged2 := MergeSSHConfigBlock(merged, block)
	if bytes.Count([]byte(merged2), []byte(beginMarker)) != 1 {
		t.Fatalf("duplicate markers after second merge:\n%s", merged2)
	}
}

func TestParseOsc7337Payload(t *testing.T) {
	ed, p, isDir, err := ParseOsc7337Payload("open;vscode;/opt/my-app")
	if err != nil || ed != "vscode" || p != "/opt/my-app" || !isDir {
		t.Fatalf("unexpected OSC parse result: ed=%q p=%q isDir=%v err=%v", ed, p, isDir, err)
	}
	ed, p, isDir, err = ParseOsc7337Payload("open;zed;/etc/nginx/nginx.conf;file")
	if err != nil || ed != "zed" || p != "/etc/nginx/nginx.conf" || isDir {
		t.Fatalf("unexpected OSC file parse result: ed=%q p=%q isDir=%v err=%v", ed, p, isDir, err)
	}
	if _, _, _, err := ParseOsc7337Payload("open;vscode;relative/path"); err == nil {
		t.Fatal("expected error for relative OSC path")
	}
}
