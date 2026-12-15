package fidoaskpass

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestAskpassIPCRoundtripAuthAndCancel(t *testing.T) {
	dir := t.TempDir()
	ln, addr, err := Listen(dir)
	if err != nil {
		t.Fatalf("Listen failed: %v", err)
	}
	defer ln.Close()

	const expectedToken = "secret-one-time-token"
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 3 {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			var req Request
			_ = json.NewDecoder(c).Decode(&req)
			switch {
			case req.Token != expectedToken:
				_ = json.NewEncoder(c).Encode(Response{OK: false})
			case req.Prompt == "cancel-me":
				_ = json.NewEncoder(c).Encode(Response{OK: false})
			default:
				_ = json.NewEncoder(c).Encode(Response{OK: true, Response: "pin-9876"})
			}
			_ = c.Close()
		}
	}()

	// 1. SSH_ASKPASS_PROMPT=none exits 0 immediately without dialing.
	t.Setenv("SSH_ASKPASS_PROMPT", "none")
	var noneOut bytes.Buffer
	if code := HandleCLI([]string{"Touch"}, &noneOut); code != 0 || noneOut.Len() != 0 {
		t.Fatalf("SSH_ASKPASS_PROMPT=none returned code=%d out=%q", code, noneOut.String())
	}

	// 2. Wrong token rejected (exit 1).
	t.Setenv("SSH_ASKPASS_PROMPT", "")
	t.Setenv(EnvSocket, addr)
	t.Setenv(EnvToken, "bad-token")
	var badOut bytes.Buffer
	if code := HandleCLI([]string{"Enter PIN"}, &badOut); code == 0 {
		t.Fatal("expected bad token to fail")
	}

	// 3. Cancelled prompt (exit 1).
	t.Setenv(EnvToken, expectedToken)
	if code := HandleCLI([]string{"cancel-me"}, &badOut); code == 0 {
		t.Fatal("expected cancelled prompt to fail")
	}

	// 4. Valid prompt roundtrip.
	var okOut bytes.Buffer
	if code := HandleCLI([]string{"Enter", "PIN"}, &okOut); code != 0 || okOut.String() != "pin-9876\n" {
		t.Fatalf("HandleCLI success got code=%d out=%q", code, okOut.String())
	}
	<-done
}

func TestAskpassRapidSequentialRoundtrips(t *testing.T) {
	dir := t.TempDir()
	ln, addr, err := Listen(dir)
	if err != nil {
		t.Fatalf("Listen failed: %v", err)
	}
	defer ln.Close()

	const rounds = 25
	const token = "rapid-seq-token"
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range rounds {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			var req Request
			_ = json.NewDecoder(c).Decode(&req)
			if req.Token != token {
				_ = json.NewEncoder(c).Encode(Response{OK: false})
			} else {
				_ = json.NewEncoder(c).Encode(Response{OK: true, Response: req.Prompt + "-ok"})
			}
			_ = c.Close()
		}
	}()

	t.Setenv("SSH_ASKPASS_PROMPT", "")
	t.Setenv(EnvSocket, addr)
	t.Setenv(EnvToken, token)
	for i := range rounds {
		var out bytes.Buffer
		if code := HandleCLI([]string{"pin"}, &out); code != 0 || out.String() != "pin-ok\n" {
			t.Fatalf("round %d failed: code=%d out=%q", i, code, out.String())
		}
	}
	<-done
}
