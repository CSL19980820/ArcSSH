package demo_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"arcssh/internal/demo"
	arcsftp "arcssh/internal/sftp"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

func dialDemoSSH(t *testing.T, port int, auth ...ssh.AuthMethod) *ssh.Client {
	t.Helper()
	addr := net.JoinHostPort("127.0.0.1", fmt.Sprintf("%d", port))
	cfg := &ssh.ClientConfig{
		User:            demo.User,
		Auth:            auth,
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	}
	client, err := ssh.Dial("tcp", addr, cfg)
	if err != nil {
		t.Fatalf("ssh.Dial(%s) error = %v", addr, err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func runShellCommand(t *testing.T, client *ssh.Client, cmd string) string {
	t.Helper()
	sess, err := client.NewSession()
	if err != nil {
		t.Fatalf("NewSession(shell) error = %v", err)
	}
	defer sess.Close()
	sess.Stdin = strings.NewReader(cmd + "\nexit\n")
	out, err := sess.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe error = %v", err)
	}
	if err := sess.Shell(); err != nil {
		t.Fatalf("Shell() error = %v", err)
	}
	data, _ := io.ReadAll(out)
	_ = sess.Wait()
	return string(data)
}

func TestDefaultBehaviorPreserved(t *testing.T) {
	srv, err := demo.Start(t.TempDir())
	if err != nil {
		t.Fatalf("demo.Start() error = %v", err)
	}
	defer func() { _ = srv.Close() }()

	client := dialDemoSSH(t, srv.Port, ssh.Password(demo.Password))

	// Multiple concurrent sessions remain allowed by default.
	s1, err := client.NewSession()
	if err != nil {
		t.Fatalf("first NewSession() error = %v", err)
	}
	defer s1.Close()

	s2, err := client.NewSession()
	if err != nil {
		t.Fatalf("second concurrent NewSession() error = %v", err)
	}
	defer s2.Close()

	s1.Stdin = strings.NewReader("pwd\nexit\n")
	outPipe, err := s1.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe error = %v", err)
	}
	if err := s1.Shell(); err != nil {
		t.Fatalf("Shell() error = %v", err)
	}
	out, _ := io.ReadAll(outPipe)
	_ = s1.Wait()
	if !strings.Contains(string(out), demo.Home) {
		t.Fatalf("unexpected shell pwd output: %q", out)
	}

	sftpClient, err := sftp.NewClient(client)
	if err != nil {
		t.Fatalf("sftp.NewClient() error = %v", err)
	}
	defer sftpClient.Close()

	entries, err := sftpClient.ReadDir(demo.Home)
	if err != nil {
		t.Fatalf("ReadDir(%s) error = %v", demo.Home, err)
	}
	if len(entries) == 0 {
		t.Fatalf("expected seeded demo workspace files in %s", demo.Home)
	}
}

func TestFaultKBI_MultiStepMenuAndOTP(t *testing.T) {
	t.Setenv(demo.EnvKBI, "1")
	srv, err := demo.Start(t.TempDir())
	if err != nil {
		t.Fatalf("demo.Start() error = %v", err)
	}
	defer func() { _ = srv.Close() }()

	addr := net.JoinHostPort("127.0.0.1", fmt.Sprintf("%d", srv.Port))

	// 1. Password-only must fail because PartialSuccess requires 2FA KBI.
	if c, err := ssh.Dial("tcp", addr, &ssh.ClientConfig{
		User:            demo.User,
		Auth:            []ssh.AuthMethod{ssh.Password(demo.Password)},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         3 * time.Second,
	}); err == nil {
		_ = c.Close()
		t.Fatalf("expected password-only auth to fail when %s=1", demo.EnvKBI)
	}

	// 2. Wrong OTP must fail.
	if c, err := ssh.Dial("tcp", addr, &ssh.ClientConfig{
		User: demo.User,
		Auth: []ssh.AuthMethod{
			ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) ([]string, error) {
				if len(questions) != 1 {
					return nil, fmt.Errorf("unexpected questions %v", questions)
				}
				lower := strings.ToLower(questions[0])
				switch {
				case strings.Contains(lower, "password"):
					return []string{demo.Password}, nil
				case strings.Contains(lower, "profile"):
					return []string{demo.KBIMenuChoice}, nil
				default:
					return []string{"000000"}, nil
				}
			}),
		},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         3 * time.Second,
	}); err == nil {
		_ = c.Close()
		t.Fatalf("expected wrong OTP to fail")
	}

	// 3. Direct multi-step KBI (password -> bastion menu -> OTP) succeeds and captures exact steps/echos.
	var mu sync.Mutex
	var steps []string
	var echoFlags []bool
	directClient := dialDemoSSH(t, srv.Port, ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) ([]string, error) {
		mu.Lock()
		defer mu.Unlock()
		if len(questions) != 1 || len(echos) != 1 {
			return nil, fmt.Errorf("expected 1 question, got %v", questions)
		}
		steps = append(steps, questions[0])
		echoFlags = append(echoFlags, echos[0])
		lower := strings.ToLower(questions[0])
		switch {
		case strings.Contains(lower, "password"):
			return []string{demo.Password}, nil
		case strings.Contains(lower, "profile"):
			return []string{demo.KBIMenuChoice}, nil
		case strings.Contains(lower, "otp"):
			return []string{demo.KBIOTPCode}, nil
		default:
			return nil, fmt.Errorf("unexpected KBI prompt %q", questions[0])
		}
	}))

	mu.Lock()
	gotSteps := len(steps)
	gotEchos := append([]bool(nil), echoFlags...)
	mu.Unlock()
	if gotSteps != 3 {
		t.Fatalf("expected 3 KBI challenge steps, got %d (%v)", gotSteps, steps)
	}
	if gotEchos[0] != false || gotEchos[1] != true || gotEchos[2] != false {
		t.Fatalf("unexpected echo flags across KBI steps: %v", gotEchos)
	}

	sess, err := directClient.NewSession()
	if err != nil {
		t.Fatalf("NewSession after KBI error = %v", err)
	}
	_ = sess.Close()

	// 4. Password + second-stage KBI (PartialSuccess path) also succeeds.
	var secondStageSteps int
	partialClient := dialDemoSSH(t, srv.Port,
		ssh.Password(demo.Password),
		ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) ([]string, error) {
			secondStageSteps++
			lower := strings.ToLower(questions[0])
			if strings.Contains(lower, "profile") {
				return []string{demo.KBIMenuChoice}, nil
			}
			return []string{demo.KBIOTPCode}, nil
		}),
	)
	if secondStageSteps != 2 {
		t.Fatalf("expected 2 second-stage KBI prompts after password, got %d", secondStageSteps)
	}
	sess2, err := partialClient.NewSession()
	if err != nil {
		t.Fatalf("NewSession after password+KBI error = %v", err)
	}
	_ = sess2.Close()
}

func TestFaultSFTPStall_HangsUntilCancelled(t *testing.T) {
	t.Setenv(demo.EnvSFTPStall, "1")
	srv, err := demo.Start(t.TempDir())
	if err != nil {
		t.Fatalf("demo.Start() error = %v", err)
	}
	defer func() { _ = srv.Close() }()

	client := dialDemoSSH(t, srv.Port, ssh.Password(demo.Password))

	// Shell still works cleanly even when SFTP subsystem stalls.
	if out := runShellCommand(t, client, "pwd"); !strings.Contains(out, demo.Home) {
		t.Fatalf("shell failed during SFTP stall mode: out=%q", out)
	}

	// SFTP subsystem request succeeds, then server stalls before returning SSH_FXP_VERSION.
	ch, reqs, err := client.OpenChannel("session", nil)
	if err != nil {
		t.Fatalf("OpenChannel(session) error = %v", err)
	}
	defer ch.Close()
	go ssh.DiscardRequests(reqs)

	ok, err := ch.SendRequest("subsystem", true, ssh.Marshal(struct{ Name string }{"sftp"}))
	if err != nil || !ok {
		t.Fatalf("expected sftp subsystem request to be accepted before stalling, ok=%v err=%v", ok, err)
	}

	sftpDone := make(chan error, 1)
	go func() {
		_, err := sftp.NewClientPipe(ch, ch)
		sftpDone <- err
	}()

	select {
	case err := <-sftpDone:
		t.Fatalf("expected SFTP handshake to remain stalled, returned early: %v", err)
	case <-time.After(300 * time.Millisecond):
		// Timed out as expected; closing channel unblocks server stall cleanly.
		_ = ch.Close()
	}

	select {
	case err := <-sftpDone:
		if err == nil {
			t.Fatalf("expected aborted SFTP handshake to return an error after close")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("SFTP handshake goroutine did not exit after closing stalled channel")
	}
}

func TestFaultSCPOnly_RejectsSFTPAndRunsScpClient(t *testing.T) {
	t.Setenv(demo.EnvSCPOnly, "1")
	srv, err := demo.Start(t.TempDir())
	if err != nil {
		t.Fatalf("demo.Start() error = %v", err)
	}
	defer func() { _ = srv.Close() }()

	client := dialDemoSSH(t, srv.Port, ssh.Password(demo.Password))

	// 1. SFTP subsystem is strictly denied.
	if _, sftpErr := sftp.NewClient(client); sftpErr == nil {
		t.Fatalf("expected sftp.NewClient to fail when %s=1", demo.EnvSCPOnly)
	} else if !arcsftp.IsSftpSubsystemDenied(sftpErr) {
		// Also verify raw subsystem denial.
		ch, reqs, oerr := client.OpenChannel("session", nil)
		if oerr != nil {
			t.Fatalf("OpenChannel error = %v (prior sftpErr=%v)", oerr, sftpErr)
		}
		go ssh.DiscardRequests(reqs)
		ok, rerr := ch.SendRequest("subsystem", true, ssh.Marshal(struct{ Name string }{"sftp"}))
		_ = ch.Close()
		if ok || rerr != nil {
			t.Fatalf("expected sftp subsystem request rejected, ok=%v rerr=%v sftpErr=%v", ok, rerr, sftpErr)
		}
	}

	// 2. Real internal/sftp.ScpClient works end-to-end against demo.Server.
	scp := &arcsftp.ScpClient{Client: client}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	workspaceEntries, err := scp.List(ctx, demo.Home, false)
	if err != nil {
		t.Fatalf("scp.List(%s) error = %v", demo.Home, err)
	}
	if len(workspaceEntries) == 0 {
		t.Fatalf("expected seeded entries in %s via scp.List", demo.Home)
	}

	workDir := demo.Home + "/scp-check"
	if err := scp.Mkdir(ctx, workDir); err != nil {
		t.Fatalf("scp.Mkdir(%s) error = %v", workDir, err)
	}

	localTmp := t.TempDir()
	localUpload := filepath.Join(localTmp, "notes.txt")
	payload := []byte("scp-only-fault-injection-verified\n")
	if err := os.WriteFile(localUpload, payload, 0o644); err != nil {
		t.Fatalf("WriteFile error = %v", err)
	}
	remoteFile := workDir + "/notes.txt"
	if err := scp.UploadFile(ctx, localUpload, remoteFile, nil); err != nil {
		t.Fatalf("scp.UploadFile(%s) error = %v", remoteFile, err)
	}

	if err := scp.Chmod(ctx, remoteFile, "0750", false); err != nil {
		t.Fatalf("scp.Chmod(%s) error = %v", remoteFile, err)
	}

	dirEntries, err := scp.List(ctx, workDir, true)
	if err != nil {
		t.Fatalf("scp.List(%s) error = %v", workDir, err)
	}
	var found bool
	for _, entry := range dirEntries {
		if entry.Name == "notes.txt" {
			found = true
			if entry.Size != int64(len(payload)) {
				t.Fatalf("unexpected uploaded size %d, want %d", entry.Size, len(payload))
			}
			if entry.PermOctal != "0750" && entry.PermOctal != "750" && !strings.Contains(entry.Mode, "rwxr-x") {
				t.Fatalf("expected chmod 0750 reflected in entry, got mode=%q permOctal=%q", entry.Mode, entry.PermOctal)
			}
		}
	}
	if !found {
		t.Fatalf("uploaded file notes.txt not listed in %s: %+v", workDir, dirEntries)
	}

	renamedFile := workDir + "/renamed.txt"
	if err := scp.Rename(ctx, remoteFile, renamedFile); err != nil {
		t.Fatalf("scp.Rename error = %v", err)
	}

	localDownload := filepath.Join(localTmp, "downloaded.txt")
	if err := scp.DownloadFile(ctx, renamedFile, localDownload, nil); err != nil {
		t.Fatalf("scp.DownloadFile(%s) error = %v", renamedFile, err)
	}
	gotPayload, err := os.ReadFile(localDownload)
	if err != nil {
		t.Fatalf("ReadFile(%s) error = %v", localDownload, err)
	}
	if !bytes.Equal(gotPayload, payload) {
		t.Fatalf("downloaded payload = %q, want %q", gotPayload, payload)
	}

	if err := scp.Remove(ctx, workDir); err != nil {
		t.Fatalf("scp.Remove(%s) error = %v", workDir, err)
	}
	afterEntries, err := scp.List(ctx, demo.Home, false)
	if err != nil {
		t.Fatalf("scp.List(%s) after remove error = %v", demo.Home, err)
	}
	for _, entry := range afterEntries {
		if entry.Name == "scp-check" {
			t.Fatalf("expected %s removed, still listed", workDir)
		}
	}
}

func TestFaultOneSession_RejectsSecondConcurrentSession(t *testing.T) {
	t.Setenv(demo.EnvOneSession, "1")
	srv, err := demo.Start(t.TempDir())
	if err != nil {
		t.Fatalf("demo.Start() error = %v", err)
	}
	defer func() { _ = srv.Close() }()

	client := dialDemoSSH(t, srv.Port, ssh.Password(demo.Password))

	// First session opens and stays active with an interactive shell.
	s1, err := client.NewSession()
	if err != nil {
		t.Fatalf("first NewSession() error = %v", err)
	}
	stdin, err := s1.StdinPipe()
	if err != nil {
		t.Fatalf("StdinPipe error = %v", err)
	}
	stdout, err := s1.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe error = %v", err)
	}
	if err := s1.Shell(); err != nil {
		t.Fatalf("Shell() error = %v", err)
	}

	// Second concurrent session on the same connection MUST be rejected.
	s2, err := client.NewSession()
	if err == nil {
		_ = s2.Close()
		t.Fatalf("expected 2nd concurrent session on same connection to be rejected when %s=1", demo.EnvOneSession)
	}
	var openErr *ssh.OpenChannelError
	if !errors.As(err, &openErr) || openErr.Reason != ssh.Prohibited {
		t.Fatalf("expected ssh.OpenChannelError(Prohibited), got %T: %v", err, err)
	}

	// Verify 1st shell still functions normally while 2nd was rejected.
	if _, err := io.WriteString(stdin, "pwd\nexit\n"); err != nil {
		t.Fatalf("write to first shell error = %v", err)
	}
	var shellOut bytes.Buffer
	_, _ = io.Copy(&shellOut, stdout)
	_ = s1.Wait()
	_ = s1.Close()
	if !strings.Contains(shellOut.String(), demo.Home) {
		t.Fatalf("expected shell output to contain %q, got %q", demo.Home, shellOut.String())
	}

	// A separate TCP/SSH connection gets its own single session slot.
	client2 := dialDemoSSH(t, srv.Port, ssh.Password(demo.Password))
	if out := runShellCommand(t, client2, "pwd"); !strings.Contains(out, demo.Home) {
		t.Fatalf("shell on second connection failed: out=%q", out)
	}
}
