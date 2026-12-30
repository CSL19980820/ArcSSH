//go:build windows

package sshbridge

import (
	"errors"
	"io"
	"net"
	"testing"

	"github.com/google/uuid"
)

func TestLocalPipeReadyBeforeAccept(t *testing.T) {
	listener, endpoint, err := listenLocalIPC(t.TempDir(), uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	// A proxy may discover the listener before the accept goroutine gets CPU time.
	client, err := dialLocalIPC(endpoint, 0)
	if err != nil {
		t.Fatalf("first local connection before Accept: %v", err)
	}
	defer client.Close()
	server, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	var msg [5]byte
	if _, err := io.ReadFull(server, msg[:]); err != nil || string(msg[:]) != "hello" {
		t.Fatalf("accepted stream after listener close: %q, %v", msg, err)
	}
}

func TestLocalPipeCloseBeforeAccept(t *testing.T) {
	nonce := uuid.NewString()
	dir := t.TempDir()
	listener, _, err := listenLocalIPC(dir, nonce)
	if err != nil {
		t.Fatal(err)
	}
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := listener.Accept(); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("accept after close: %v", err)
	}
	next, _, err := listenLocalIPC(dir, nonce)
	if err != nil {
		t.Fatalf("first pipe instance still owned after close: %v", err)
	}
	next.Close()
}
