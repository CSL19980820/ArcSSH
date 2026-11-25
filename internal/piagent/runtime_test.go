package piagent

import (
	"arcssh/internal/model"
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"golang.org/x/sys/windows"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestJobHelper(t *testing.T) {
	mode := os.Getenv("ARCSSH_JOB_TEST")
	if mode == "" {
		return
	}
	if mode == "sleep" {
		time.Sleep(time.Minute)
		os.Exit(0)
	}
	child := exec.Command(os.Args[0], "-test.run=^TestJobHelper$")
	child.Env = []string{"SYSTEMROOT=" + os.Getenv("SYSTEMROOT"), "ARCSSH_JOB_TEST=sleep"}
	if err := child.Start(); err != nil {
		os.Exit(2)
	}
	fmt.Println(os.Getpid(), child.Process.Pid)
	bufio.NewReader(os.Stdin).ReadByte()
	os.Exit(0)
}
func TestJobTree(t *testing.T) {
	for _, mode := range []string{"exit", "cancel", "close"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			p, err := startProcess(ctx, os.Args[0], []string{"-test.run=^TestJobHelper$"}, append(os.Environ(), "ARCSSH_JOB_TEST=parent"), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer p.close()
			line, err := bufio.NewReader(p.out).ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			pids := strings.Fields(line)
			if len(pids) != 2 {
				t.Fatal(line)
			}
			handles := []windows.Handle{}
			for _, s := range pids {
				id, err := strconv.Atoi(s)
				if err != nil {
					t.Fatal(err)
				}
				h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(id))
				if err != nil {
					t.Fatal(err)
				}
				defer windows.CloseHandle(h)
				handles = append(handles, h)
			}
			switch mode {
			case "exit":
				_, err = p.in.Write([]byte("x"))
				if err != nil {
					t.Fatal(err)
				}
			case "cancel":
				cancel()
			case "close":
				p.kill()
			}
			for _, h := range handles {
				v, err := windows.WaitForSingleObject(h, 5000)
				if err != nil || v != windows.WAIT_OBJECT_0 {
					t.Fatalf("surviving process %v %v", v, err)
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
