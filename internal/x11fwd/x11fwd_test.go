package x11fwd

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"io"
	"net"
	"strconv"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func encodeXauthEntry(e Entry) []byte {
	var out []byte
	var f [2]byte
	binary.BigEndian.PutUint16(f[:], e.Family)
	out = append(out, f[:]...)
	writeField := func(b []byte) {
		var l [2]byte
		binary.BigEndian.PutUint16(l[:], uint16(len(b)))
		out = append(out, l[:]...)
		out = append(out, b...)
	}
	writeField(e.Address)
	writeField([]byte(e.Number))
	writeField([]byte(e.Name))
	writeField(e.Data)
	return out
}

func TestDisplayAndXauthorityLookup(t *testing.T) {
	d, err := ParseDisplay("127.0.0.1:4.2", "windows")
	if err != nil || d.Network != "tcp" || d.Address != "127.0.0.1:6004" || d.Screen != 2 {
		t.Fatalf("unexpected display: %+v err=%v", d, err)
	}
	macD, err := ParseDisplay("/private/tmp/com.apple.launchd.123/org.xquartz:0", "darwin")
	if err != nil || macD.Network != "unix" || macD.Number != 0 {
		t.Fatalf("unexpected macOS display: %+v err=%v", macD, err)
	}

	realCookie := []byte("0123456789abcdef")
	raw := append(
		encodeXauthEntry(Entry{Family: FamilyWild, Number: "", Name: cookieProtocol, Data: []byte("wildcard-fallback")}),
		encodeXauthEntry(Entry{Family: FamilyInternet, Address: net.ParseIP("127.0.0.1").To4(), Number: "4", Name: cookieProtocol, Data: realCookie})...,
	)
	entries, err := ParseXauthority(raw)
	if err != nil || len(entries) != 2 {
		t.Fatalf("ParseXauthority: %v len=%d", err, len(entries))
	}
	auth, ok := Lookup(entries, d, "workstation")
	if !ok || !bytes.Equal(auth.Data, realCookie) {
		t.Fatalf("expected specific entry to beat wildcard, got ok=%v data=%x", ok, auth.Data)
	}
}

func TestHubFakeCookieReplacementAndMaxChannels(t *testing.T) {
	realCookie := []byte{0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0, 0xd0, 0xe0, 0xf0, 0x01}

	// Fake X11 display server: verifies realCookie arrived on initial Setup packet, then echoes payload.
	xLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer xLn.Close()
	xPort := xLn.Addr().(*net.TCPAddr).Port
	displayNum := xPort - 6000
	if displayNum < 0 {
		// Create a listener on an available port >= 6000 for ParseDisplay host:display syntax.
		xLn.Close()
		var bound bool
		for p := 6100; p < 6200; p++ {
			if l, lerr := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(p)); lerr == nil {
				xLn = l
				xPort = p
				displayNum = p - 6000
				bound = true
				break
			}
		}
		if !bound {
			t.Fatal("could not bind X11 test port >= 6000")
		}
		defer xLn.Close()
	}

	xauthBytes := encodeXauthEntry(Entry{
		Family:  FamilyInternet,
		Address: net.ParseIP("127.0.0.1").To4(),
		Number:  strconv.Itoa(displayNum),
		Name:    cookieProtocol,
		Data:    realCookie,
	})

	holdGate := make(chan struct{})
	var closeHoldOnce sync.Once
	closeHold := func() { closeHoldOnce.Do(func() { close(holdGate) }) }
	defer closeHold()

	go func() {
		for {
			c, err := xLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				setup, err := ReadSetup(conn)
				if err != nil {
					return
				}
				if setup.AuthName != cookieProtocol || !bytes.Equal(setup.AuthData, realCookie) {
					_, _ = io.WriteString(conn, "BAD-COOKIE")
					return
				}
				_, _ = io.WriteString(conn, "COOKIE-OK")
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	hub := NewHub()
	grant, err := hub.Register(Environ{
		Display: "127.0.0.1:" + strconv.Itoa(displayNum),
		GOOS:    "windows",
		ReadFile: func(string) ([]byte, error) {
			return xauthBytes, nil
		},
		Xauthority: "/mock/.Xauthority",
	})
	if err != nil {
		t.Fatalf("Register failed: %v", err)
	}
	defer grant.Release()

	fakeCookie, err := hex.DecodeString(grant.Cookie())
	if err != nil || len(fakeCookie) != 16 || bytes.Equal(fakeCookie, realCookie) {
		t.Fatalf("unexpected fake cookie %x", fakeCookie)
	}

	// Spin up loopback TCP SSH pair so Hub.Serve runs over real ssh.NewChannel values.
	sshLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer sshLn.Close()
	_, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	hostSigner, _ := ssh.NewSignerFromKey(hostPriv)
	srvCfg := &ssh.ServerConfig{NoClientAuth: true}
	srvCfg.AddHostKey(hostSigner)

	srvCh := make(chan *ssh.ServerConn, 1)
	go func() {
		sConn, aerr := sshLn.Accept()
		if aerr != nil {
			srvCh <- nil
			return
		}
		sc, chans, reqs, serr := ssh.NewServerConn(sConn, srvCfg)
		if serr == nil {
			go ssh.DiscardRequests(reqs)
			go func() {
				for ch := range chans {
					_ = ch.Reject(ssh.UnknownChannelType, "unused")
				}
			}()
		}
		srvCh <- sc
	}()

	cConn, err := net.DialTimeout("tcp", sshLn.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	clConn, clChans, clReqs, err := ssh.NewClientConn(cConn, sshLn.Addr().String(), &ssh.ClientConfig{
		User:            "u",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer clConn.Close()
	go ssh.DiscardRequests(clReqs)
	go hub.Serve(clChans)

	sc := <-srvCh
	defer sc.Close()

	// 1. Valid fake cookie is accepted and swapped for realCookie before reaching X server.
	x11Ch, x11Reqs, err := sc.OpenChannel("x11", nil)
	if err != nil {
		t.Fatalf("OpenChannel x11: %v", err)
	}
	go ssh.DiscardRequests(x11Reqs)

	pkt := Setup{Order: 'B', Major: 11, Minor: 0, AuthName: cookieProtocol, AuthData: fakeCookie}.Marshal()
	if _, err := x11Ch.Write(pkt); err != nil {
		t.Fatal(err)
	}
	reply := make([]byte, len("COOKIE-OK"))
	if _, err := io.ReadFull(x11Ch, reply); err != nil || string(reply) != "COOKIE-OK" {
		t.Fatalf("expected X11 cookie replacement reply COOKIE-OK, got %q err=%v", reply, err)
	}
	_ = x11Ch.Close()

	// 2. Wrong cookie is silently dropped (never reaches real X server or never returns COOKIE-OK).
	badCh, badReqs, err := sc.OpenChannel("x11", nil)
	if err != nil {
		t.Fatalf("OpenChannel bad x11: %v", err)
	}
	go ssh.DiscardRequests(badReqs)
	badPkt := Setup{Order: 'l', Major: 11, Minor: 0, AuthName: cookieProtocol, AuthData: bytes.Repeat([]byte{0xff}, 16)}.Marshal()
	_, _ = badCh.Write(badPkt)
	var one [1]byte
	if _, rerr := badCh.Read(one[:]); rerr == nil {
		t.Fatal("expected bogus cookie channel to close without response")
	}

	// 3. Enforce MaxChannels (32): saturate slots without finishing Setup, then 33rd must reject.
	var held []ssh.Channel
	for i := range MaxChannels {
		ch, r, openErr := sc.OpenChannel("x11", nil)
		if openErr != nil {
			t.Fatalf("slot %d failed unexpectedly: %v", i, openErr)
		}
		go ssh.DiscardRequests(r)
		held = append(held, ch)
	}
	// Give hub.Serve a moment to acquire all 32 slots.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if len(hub.slots) == MaxChannels {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if _, _, overErr := sc.OpenChannel("x11", nil); overErr == nil {
		t.Fatal("expected 33rd X11 channel to be rejected due to MaxChannels limit")
	}
	for _, ch := range held {
		_ = ch.Close()
	}
}
