package piagent

import (
	"arcssh/internal/model"
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestJobHelper(t *testing.T) {
	mode := os.Getenv("ARCSSH_JOB_TEST")
	if mode == "" {
		return
	}
	addr := os.Getenv("ARCSSH_JOB_PROBE_ADDR")
	if mode == "sleep" {
		conn, err := net.Dial("tcp4", addr)
		if err != nil {
			os.Exit(3)
		}
		_, _ = conn.Write([]byte("G"))
		time.Sleep(time.Minute)
		_ = conn.Close()
		os.Exit(0)
	}
	conn, err := net.Dial("tcp4", addr)
	if err != nil {
		os.Exit(4)
	}
	_, _ = conn.Write([]byte("P"))
	child := exec.Command(os.Args[0], "-test.run=^TestJobHelper$")
	child.Env = []string{
		"SYSTEMROOT=" + os.Getenv("SYSTEMROOT"),
		"PATH=" + os.Getenv("PATH"),
		"ARCSSH_JOB_TEST=sleep",
		"ARCSSH_JOB_PROBE_ADDR=" + addr,
	}
	if err := child.Start(); err != nil {
		os.Exit(2)
	}
	fmt.Println(os.Getpid(), child.Process.Pid)
	_, _ = bufio.NewReader(os.Stdin).ReadByte()
	_ = conn.Close()
	os.Exit(0)
}

func TestJobTree(t *testing.T) {
	for _, mode := range []string{"exit", "cancel", "close"} {
		t.Run(mode, func(t *testing.T) {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()

			probeConns := make(chan net.Conn, 4)
			go func() {
				for {
					c, err := ln.Accept()
					if err != nil {
						return
					}
					probeConns <- c
				}
			}()

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			env := append(os.Environ(),
				"ARCSSH_JOB_TEST=parent",
				"ARCSSH_JOB_PROBE_ADDR="+ln.Addr().String(),
			)
			p, err := startProcess(ctx, os.Args[0], []string{"-test.run=^TestJobHelper$"}, env, t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer p.close()

			line, err := bufio.NewReader(p.out).ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			if len(strings.Fields(line)) != 2 {
				t.Fatal(line)
			}

			// Wait for both parent and grandchild probe connections so we prove the entire tree exits.
			var conns []net.Conn
			for len(conns) < 2 {
				select {
				case c := <-probeConns:
					var tag [1]byte
					_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
					if _, err := io.ReadFull(c, tag[:]); err != nil {
						t.Fatal(err)
					}
					conns = append(conns, c)
				case <-time.After(3 * time.Second):
					t.Fatal("timed out waiting for child process tree probe")
				}
			}
			defer func() {
				for _, c := range conns {
					_ = c.Close()
				}
			}()

			switch mode {
			case "exit":
				if _, err = p.in.Write([]byte("x")); err != nil {
					t.Fatal(err)
				}
			case "cancel":
				cancel()
			case "close":
				p.kill()
			}

			// Both sockets must hit EOF promptly once the OS reaps the job / process group.
			for i, c := range conns {
				_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
				var b [1]byte
				_, err := c.Read(b[:])
				if err == nil {
					t.Fatalf("probe connection %d remained open (surviving process)", i)
				}
			}
		})
	}
}

func TestPiConfigMask(t *testing.T) {
	dir := t.TempDir()
	c := NewConfig(dir)
	req := model.PiConfigSaveRequest{Env: []model.PiEnvMutation{{Key: "TEST_KEY", Action: "set", Value: "synthetic-provider-secret"}}}
	v, err := c.Save(req)
	if err != nil {
		t.Fatal(err)
	}
	view, _ := json.Marshal(v)
	b, err := os.ReadFile(filepath.Join(dir, "pi-config.json"))
	if err != nil || !v.Env[0].HasValue || strings.Contains(string(view)+string(b), "synthetic-provider-secret") {
		t.Fatal("secret disclosure", err)
	}
	req.Env[0].Action = "keep"
	if _, err = c.Save(req); err != nil {
		t.Fatal(err)
	}
	_, env, err := c.load()
	if err != nil || env["TEST_KEY"] != "synthetic-provider-secret" {
		t.Fatal("keep failed", err)
	}
	req.Env[0].Action = "clear"
	v, err = c.Save(req)
	if err != nil || len(v.Env) != 0 {
		t.Fatal("clear", err)
	}
	req.Env[0].Key = "nOdE_Options"
	if _, err = c.Save(req); err == nil {
		t.Fatal("reserved setting accepted")
	}
}

func TestExtensionEnvironmentAndFraming(t *testing.T) {
	path := node("")
	if path == "" {
		t.Skip("Node unavailable")
	}
	cmd := exec.Command(path, "--test", "testdata/extension.test.mjs")
	if data, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, data)
	}
}
