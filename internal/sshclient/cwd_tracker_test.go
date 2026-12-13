package sshclient

import (
	"context"
	"io"
	"sync"
	"testing"
	"time"
)

func newTestCwdHarness(t *testing.T, home string, validDirs map[string]bool) (*ptyOutput, *trackedInput, <-chan string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	emitted := make(chan string, 32)
	sh := &Shell{ctx: ctx, cancel: cancel}
	out := &ptyOutput{
		shell:     sh,
		sessionID: "sess-test",
		shellID:   "shell-test",
		cwdDelay:  15 * time.Millisecond,
		onCwd: func(_, _, cwd string) {
			emitted <- cwd
		},
	}
	out.tracker.shell = sh
	out.tracker.verifyDelay = 10 * time.Millisecond
	out.tracker.verifyDir = func(_ context.Context, candidate string) bool {
		return validDirs[candidate]
	}
	sh.outPipe = out
	if home != "" {
		sh.setHomeDir(home)
	}
	t.Cleanup(out.close)
	in := newTrackedInput(io.Discard, &out.tracker)
	return out, in, emitted
}

func waitCwd(t *testing.T, ch <-chan string, want string) {
	t.Helper()
	select {
	case got := <-ch:
		if got != want {
			t.Fatalf("cwd event = %q, want %q", got, want)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for cwd event %q", want)
	}
}

func assertNoCwd(t *testing.T, ch <-chan string, wait time.Duration) {
	t.Helper()
	select {
	case got := <-ch:
		t.Fatalf("unexpected cwd event %q", got)
	case <-time.After(wait):
	}
}

func TestCwdTrackerStrategiesAndGuards(t *testing.T) {
	dirs := map[string]bool{
		"/root":            true,
		"/root/backups":    true,
		"/root/my backups": true,
		"/var/log":         true,
		"/etc/nginx":       true,
		"/opt/app":         true,
	}

	t.Run("debian-prompt-without-osc7", func(t *testing.T) {
		out, _, ch := newTestCwdHarness(t, "/root", dirs)
		out.observe([]byte("root@VM-0-8-debian:~/backups# "))
		waitCwd(t, ch, "/root/backups")

		// Colored Ubuntu prompt with absolute path.
		out.observe([]byte("\r\n\x1b[01;32mubuntu@ip-10-0-0-1\x1b[00m:\x1b[01;34m/var/log\x1b[00m$ "))
		waitCwd(t, ch, "/var/log")

		// Zsh / Starship space-separated prompt.
		out.observe([]byte("\r\nuser@host ~/my backups ❯ "))
		waitCwd(t, ch, "/root/my backups")
	})

	t.Run("osc0-and-osc2-title-with-stat-guard", func(t *testing.T) {
		out, _, ch := newTestCwdHarness(t, "/root", dirs)
		// Valid directory in OSC 0 title -> verified and emitted.
		out.observe([]byte("\x1b]0;root@VM-0-8-debian: ~/backups\a"))
		waitCwd(t, ch, "/root/backups")

		// OSC 2 with absolute path -> verified and emitted.
		out.observe([]byte("\x1b]2;ops@srv:/etc/nginx\x1b\\"))
		waitCwd(t, ch, "/etc/nginx")

		// Non-existent path in OSC 0 -> blocked by SFTP Stat guard.
		out.observe([]byte("\x1b]0;root@VM-0-8-debian: /does/not/exist\a"))
		assertNoCwd(t, ch, 80*time.Millisecond)
	})

	t.Run("centos-short-prompt-with-cd-and-cd-dash-and-dotdot", func(t *testing.T) {
		out, in, ch := newTestCwdHarness(t, "/root", dirs)

		// User types "cd /etc/nginx" and CentOS prints short basename "[root@node1 nginx]# ".
		_, _ = in.Write([]byte("cd /etc/nginx\r"))
		out.observe([]byte("[root@node1 nginx]# "))
		waitCwd(t, ch, "/etc/nginx")

		// User types "cd -" to jump back to previous directory (/root).
		_, _ = in.Write([]byte("cd -\r"))
		out.observe([]byte("/root\r\n[root@node1 ~]# "))
		waitCwd(t, ch, "/root")

		// Quoted path with space + trailing chained command.
		_, _ = in.Write([]byte(`cd "./my backups" && ls` + "\r"))
		out.observe([]byte("# "))
		waitCwd(t, ch, "/root/my backups")

		// "cd .." returns to /root.
		_, _ = in.Write([]byte("cd ..\r"))
		out.observe([]byte("# "))
		waitCwd(t, ch, "/root")

		// "pushd /opt/app" works identically.
		_, _ = in.Write([]byte("pushd /opt/app\r"))
		out.observe([]byte("[root@node1 app]# "))
		waitCwd(t, ch, "/opt/app")
	})

	t.Run("vim-alt-screen-suppresses-tracking", func(t *testing.T) {
		out, in, ch := newTestCwdHarness(t, "/root", dirs)
		// Enter alternate screen (vim/less/top).
		out.observe([]byte("\x1b[?1049h\x1b[H"))
		_, _ = in.Write([]byte("cd /etc/nginx\r"))
		out.observe([]byte("root@VM-0-8-debian:~/backups# "))
		assertNoCwd(t, ch, 80*time.Millisecond)

		// Exit alternate screen -> tracking resumes immediately.
		out.observe([]byte("\x1b[?1049lroot@VM-0-8-debian:~/backups# "))
		waitCwd(t, ch, "/root/backups")
	})

	t.Run("cat-fake-prompt-blocked-by-sftp-stat", func(t *testing.T) {
		var mu sync.Mutex
		var statCalls []string
		out, in, ch := newTestCwdHarness(t, "/root", dirs)
		out.tracker.verifyDir = func(_ context.Context, candidate string) bool {
			mu.Lock()
			statCalls = append(statCalls, candidate)
			mu.Unlock()
			return dirs[candidate]
		}

		// Printing a prompt-like line pointing to a non-existent directory must never emit.
		out.observe([]byte("root@VM-0-8-debian:/fake/does-not-exist# "))
		assertNoCwd(t, ch, 80*time.Millisecond)

		// Failed cd command outputting error text before minimal prompt must not emit.
		_, _ = in.Write([]byte("cd /etc/nginx\r"))
		out.observe([]byte("bash: cd: /etc/nginx: Permission denied\r\n# "))
		assertNoCwd(t, ch, 80*time.Millisecond)

		mu.Lock()
		called := len(statCalls)
		mu.Unlock()
		if called == 0 {
			t.Fatal("expected SFTP Stat verifier to be invoked for fake prompt candidate")
		}
	})

	t.Run("deferred-tilde-expands-once-homedir-arrives", func(t *testing.T) {
		out, _, ch := newTestCwdHarness(t, "", dirs)
		out.observe([]byte("root@VM-0-8-debian:~/backups# "))
		assertNoCwd(t, ch, 60*time.Millisecond)
		out.shell.setHomeDir("/root")
		waitCwd(t, ch, "/root/backups")
	})
}
