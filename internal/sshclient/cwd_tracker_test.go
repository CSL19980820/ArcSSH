package sshclient

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"io"
	"net"
	"os"
	"path"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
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

func TestCwdTrackerWindowsSupport(t *testing.T) {
	dirs := map[string]bool{
		"/C:/":                   true,
		"/C:/Users/Admin":        true,
		"/C:/Users/Admin/work":   true,
		"/C:/Program Files/App":  true,
		"/D:/":                   true,
		"/D:/my proj":            true,
		"/D:/Logs":               true,
	}

	t.Run("cmd-and-powershell-prompts", func(t *testing.T) {
		out, _, ch := newTestCwdHarness(t, "/C:/Users/Admin", dirs)

		out.observe([]byte("C:\\Users\\Admin\\work> "))
		waitCwd(t, ch, "/C:/Users/Admin/work")

		out.observe([]byte("\r\nPS C:\\Program Files\\App> "))
		waitCwd(t, ch, "/C:/Program Files/App")

		out.observe([]byte("\r\nPS C:\\> "))
		waitCwd(t, ch, "/C:/")

		out.observe([]byte("\r\n(venv) PS D:\\my proj> "))
		waitCwd(t, ch, "/D:/my proj")

		out.observe([]byte("\r\nC:\\> "))
		waitCwd(t, ch, "/C:/")
	})

	t.Run("osc0-osc2-osc7-windows-paths", func(t *testing.T) {
		out, _, ch := newTestCwdHarness(t, "/C:/Users/Admin", dirs)

		out.observe([]byte("\x1b]0;Administrator: C:\\Program Files\\App\a"))
		waitCwd(t, ch, "/C:/Program Files/App")

		out.observe([]byte("\x1b]2;PS D:\\Logs\x1b\\"))
		waitCwd(t, ch, "/D:/Logs")

		out.observe([]byte("\x1b]7;file://WIN-HOST/C:/\x1b\\"))
		waitCwd(t, ch, "/C:/")
	})

	t.Run("cd-slash-d-and-error-markers", func(t *testing.T) {
		arg, isBare, ok := parseCdCommand(`cd /d "D:\my proj" && dir`)
		if !ok || isBare || arg != `D:\my proj` {
			t.Fatalf("parseCdCommand(/d) = (%q, %v, %v)", arg, isBare, ok)
		}
		arg, isBare, ok = parseCdCommand(`cd /D C:\`)
		if !ok || isBare || arg != `C:\` {
			t.Fatalf("parseCdCommand(/D root) = (%q, %v, %v)", arg, isBare, ok)
		}

		// Navigating up from /C:/ must stay on /C:/
		if got, ok := resolveCdTarget("..", false, "/C:/", "", "/C:/Users/Admin"); !ok || got != "/C:/" {
			t.Fatalf("resolveCdTarget(.. at /C:/) = (%q, %v), want /C:/", got, ok)
		}
		if got, ok := resolveCdTarget(`\`, false, "/D:/my proj", "", "/C:/Users/Admin"); !ok || got != "/D:/" {
			t.Fatalf("resolveCdTarget(\\ on D:) = (%q, %v), want /D:/", got, ok)
		}

		out, in, ch := newTestCwdHarness(t, "/C:/Users/Admin", dirs)
		_, _ = in.Write([]byte("cd /d C:\\Program Files\\App\r"))
		out.observe([]byte("系统找不到指定的路径。\r\n> "))
		assertNoCwd(t, ch, 80*time.Millisecond)

		_, _ = in.Write([]byte("cd C:\\Users\\Admin\\work\r"))
		out.observe([]byte("Cannot find path 'C:\\Users\\Admin\\work'\r\n> "))
		assertNoCwd(t, ch, 80*time.Millisecond)
	})

	t.Run("shell-initialize-windows-cd", func(t *testing.T) {
		var buf bytes.Buffer
		sh := &Shell{Input: &buf, isWindows: true}
		if err := sh.initialize(model.HostPrefs{DefaultRemoteDir: "/C:/Users/Admin"}); err != nil {
			t.Fatal(err)
		}
		if got, want := buf.String(), "cd \"C:\\Users\\Admin\"\r"; got != want {
			t.Fatalf("Shell.initialize wrote %q, want %q", got, want)
		}

		buf.Reset()
		sh2 := &Shell{Input: &buf, isWindows: false}
		if err := sh2.initialize(model.HostPrefs{DefaultRemoteDir: "/D:/"}); err != nil {
			t.Fatal(err)
		}
		if got, want := buf.String(), "cd \"D:\\\"\r"; got != want {
			t.Fatalf("Shell.initialize drive path wrote %q, want %q", got, want)
		}
	})
}

func TestCwdTrackerTabCompletionEditingAndHistory(t *testing.T) {
	dirs := map[string]bool{
		"/":                               true,
		"/root":                           true,
		"/home/qizhi":                     true,
		"/home/qizhi/workdir":             true,
		"/home/qizhi/workdir/meilisearch": true,
		"/opt/app":                        true,
		"/etc/nginx":                      true,
		"/var/log":                        true,
	}

	t.Run("kylin-centos-tab-completion-and-echo-recovery", func(t *testing.T) {
		out, in, ch := newTestCwdHarness(t, "/root", dirs)

		// User types "cd /" cleanly.
		_, _ = in.Write([]byte("cd /\r"))
		out.observe([]byte("[root@qizhi-server145 /]# "))
		waitCwd(t, ch, "/")

		// User types with Tab completion: input line is tainted, must recover from echoed prompt line.
		_, _ = in.Write([]byte("cd /home/qiz\twor\t\r"))
		out.observe([]byte("[root@qizhi-server145 /]# cd /home/qizhi/workdir/\r\n[root@qizhi-server145 workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")

		// Relative subdir via Tab completion from workdir into meilisearch.
		_, _ = in.Write([]byte("cd meili\t\r"))
		out.observe([]byte("[root@qizhi-server145 workdir]# cd meilisearch/\r\n[root@qizhi-server145 meilisearch]# "))
		waitCwd(t, ch, "/home/qizhi/workdir/meilisearch")
	})

	t.Run("bracketed-paste-and-csi-line-editing", func(t *testing.T) {
		out, in, ch := newTestCwdHarness(t, "/root", dirs)

		// Bracketed paste should NOT taint trackedInput.
		_, _ = in.Write([]byte("\x1b[200~cd /home/qizhi/workdir/\x1b[201~\r"))
		out.observe([]byte("[root@qizhi-server145 workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")

		// Arrow-up history + \r\x1b[K redraw + \x1b[D + \x1b[P inline edit echoed back by shell.
		_, _ = in.Write([]byte("\x1b[A\r"))
		out.observe([]byte("[root@qizhi-server145 workdir]# cd /opt/appx\x1b[D\x1b[P\r\n[root@qizhi-server145 app]# "))
		waitCwd(t, ch, "/opt/app")

		// Backspace + space + backspace redraws.
		_, _ = in.Write([]byte("\x1b[A\x7f\x7f\r"))
		out.observe([]byte("[root@qizhi-server145 app]# cd /etc/nginx\r\x1b[K[root@qizhi-server145 app]# cd /var/log\r\n[root@qizhi-server145 log]# "))
		waitCwd(t, ch, "/var/log")
	})

	t.Run("old-prompt-redraw-comment-and-crlf-error-guards", func(t *testing.T) {
		out, in, ch := newTestCwdHarness(t, "/root", dirs)

		// Move to / first.
		_, _ = in.Write([]byte("cd /\r"))
		out.observe([]byte("[root@qizhi-server145 /]# "))
		waitCwd(t, ch, "/")

		// Pending cd to /home/qizhi/workdir must NOT be cleared if old "/" prompt redraws before command completes.
		_, _ = in.Write([]byte("cd /home/qizhi/workdir/\r"))
		out.observe([]byte("[root@qizhi-server145 /]# "))
		out.observe([]byte("\r\n[root@qizhi-server145 workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")

		// Comment line printed by cat/less must NEVER trigger cd command extraction.
		out.observe([]byte("# cd /etc/nginx\r\n[root@qizhi-server145 workdir]# "))
		assertNoCwd(t, ch, 80*time.Millisecond)

		// Colored error output with \r\n must mark cd failed and suppress jump.
		_, _ = in.Write([]byte("cd /etc/nginx\r"))
		out.observe([]byte("\x1b[31mbash: cd: /etc/nginx: Permission denied\x1b[0m\r\n[root@qizhi-server145 workdir]# "))
		assertNoCwd(t, ch, 80*time.Millisecond)
	})

	t.Run("recent-dir-history-fallback-and-chained-pipe-guards", func(t *testing.T) {
		out, in, ch := newTestCwdHarness(t, "/root", dirs)

		// Visit /home/qizhi/workdir so it enters recentDirs, then go to /var/log.
		_, _ = in.Write([]byte("cd /home/qizhi/workdir\r"))
		out.observe([]byte("[root@qizhi-server145 workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")

		_, _ = in.Write([]byte("cd /var/log\r"))
		out.observe([]byte("[root@qizhi-server145 log]# "))
		waitCwd(t, ch, "/var/log")

		// Jump back via alias/script without tracked cd input -> short prompt matches recentDirs.
		out.observe([]byte("[root@qizhi-server145 workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")

		// Chained command with leading ls && cd /opt/app should track /opt/app.
		_, _ = in.Write([]byte("ls && cd /opt/app\r"))
		out.observe([]byte("[root@qizhi-server145 app]# "))
		waitCwd(t, ch, "/opt/app")

		// Piped cd runs in subshell -> must NOT change parent cwd.
		_, _ = in.Write([]byte("cd /etc/nginx | cat\r"))
		out.observe([]byte("[root@qizhi-server145 app]# "))
		assertNoCwd(t, ch, 80*time.Millisecond)
	})
}

func TestCwdTrackerConcurrencyAndRaceGuards(t *testing.T) {
	dirs := map[string]bool{
		"/":                   true,
		"/root":               true,
		"/root/workdir":       true, // Decoy: must NEVER override high-confidence OSC/cd targets.
		"/workdir":            true, // Decoy
		"/home/qizhi/workdir": true,
		"/opt/app":            true,
		"/var/log":            true,
	}

	t.Run("single-chunk-osc0-plus-short-prompt-does-not-self-destruct", func(t *testing.T) {
		var mu sync.Mutex
		var statCalls []string
		out, _, ch := newTestCwdHarness(t, "/root", dirs)
		out.tracker.verifyDir = func(_ context.Context, candidate string) bool {
			mu.Lock()
			statCalls = append(statCalls, candidate)
			mu.Unlock()
			return dirs[candidate]
		}

		// Rocky Linux 9 single chunk with OSC 0 full path followed immediately by short prompt.
		out.observe([]byte("\x1b]0;root@host:/home/qizhi/workdir\x07[root@host workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")
		assertNoCwd(t, ch, 80*time.Millisecond)

		mu.Lock()
		gotCalls := append([]string(nil), statCalls...)
		mu.Unlock()
		if len(gotCalls) != 1 || gotCalls[0] != "/home/qizhi/workdir" {
			t.Fatalf("statCalls = %v, want [/home/qizhi/workdir]", gotCalls)
		}
	})

	t.Run("single-chunk-osc7-plus-short-prompt-does-not-override", func(t *testing.T) {
		var mu sync.Mutex
		var statCalls []string
		out, _, ch := newTestCwdHarness(t, "/root", dirs)
		out.tracker.verifyDir = func(_ context.Context, candidate string) bool {
			mu.Lock()
			statCalls = append(statCalls, candidate)
			mu.Unlock()
			return dirs[candidate]
		}

		out.observe([]byte("\x1b]7;file://host/home/qizhi/workdir\x07[root@host workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")
		assertNoCwd(t, ch, 80*time.Millisecond)

		mu.Lock()
		gotCalls := append([]string(nil), statCalls...)
		mu.Unlock()
		if len(gotCalls) != 0 {
			t.Fatalf("expected zero SFTP stat calls after authoritative OSC 7, got %v", gotCalls)
		}
	})

	t.Run("single-chunk-osc0-followed-by-explicit-cd-advances", func(t *testing.T) {
		out, _, ch := newTestCwdHarness(t, "/root", dirs)
		out.observe([]byte("\x1b]0;root@host:/home/qizhi/workdir\x07[root@host workdir]# cd /opt/app\r\n[root@host app]# "))
		waitCwd(t, ch, "/opt/app")
		assertNoCwd(t, ch, 80*time.Millisecond)
	})

	t.Run("split-packet-trailing-space-and-ls-reprompt-during-sftp-rtt", func(t *testing.T) {
		started := make(chan string, 4)
		release := make(chan struct{})
		var mu sync.Mutex
		var statCalls []string

		out, in, ch := newTestCwdHarness(t, "/root", dirs)
		out.tracker.verifyDir = func(_ context.Context, candidate string) bool {
			mu.Lock()
			statCalls = append(statCalls, candidate)
			mu.Unlock()
			if candidate == "/home/qizhi/workdir" {
				started <- candidate
				<-release
			}
			return dirs[candidate]
		}

		// Chunk 1 arrives without trailing space; chunk 2 delivers trailing space.
		out.observe([]byte("\x1b]0;root@host:/home/qizhi/workdir\x07[root@host workdir]#"))
		time.Sleep(5 * time.Millisecond)
		out.observe([]byte(" "))

		select {
		case got := <-started:
			if got != "/home/qizhi/workdir" {
				t.Fatalf("unexpected verify candidate %q", got)
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for SFTP Stat to start")
		}

		out.tracker.verifyMu.Lock()
		epochBeforeLs := out.tracker.verifyEpoch
		out.tracker.verifyMu.Unlock()

		// During SFTP RTT, user types `ls` and prompt redraws twice.
		_, _ = in.Write([]byte("ls\r"))
		out.observe([]byte("file1 file2\r\n[root@host workdir]# "))
		out.observe([]byte("\r\n[root@host workdir]# "))

		out.tracker.verifyMu.Lock()
		epochAfterLs := out.tracker.verifyEpoch
		out.tracker.verifyMu.Unlock()
		if epochAfterLs != epochBeforeLs {
			t.Fatalf("verifyEpoch mutated during RTT re-prompt: before=%d after=%d", epochBeforeLs, epochAfterLs)
		}

		close(release)
		waitCwd(t, ch, "/home/qizhi/workdir")
		assertNoCwd(t, ch, 80*time.Millisecond)

		mu.Lock()
		gotCalls := append([]string(nil), statCalls...)
		mu.Unlock()
		if len(gotCalls) != 1 || gotCalls[0] != "/home/qizhi/workdir" {
			t.Fatalf("statCalls = %v, want [/home/qizhi/workdir]", gotCalls)
		}
	})

	t.Run("low-confidence-reprompt-during-rtt-stays-idempotent", func(t *testing.T) {
		started := make(chan string, 8)
		release := make(chan struct{})
		out, in, ch := newTestCwdHarness(t, "/root", dirs)

		// Remember /home/qizhi/workdir first, then move to /var/log.
		_, _ = in.Write([]byte("cd /home/qizhi/workdir\r"))
		out.observe([]byte("[root@host workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")

		_, _ = in.Write([]byte("cd /var/log\r"))
		out.observe([]byte("[root@host log]# "))
		waitCwd(t, ch, "/var/log")

		// Enable blocking RTT for the short-name verification pass.
		out.tracker.verifyDir = func(_ context.Context, candidate string) bool {
			if candidate == "/home/qizhi/workdir" {
				started <- candidate
				<-release
			}
			return dirs[candidate]
		}

		// Alias jump without cd, followed by split space and ls reprompt while verifying.
		out.observe([]byte("[root@host workdir]#"))
		time.Sleep(5 * time.Millisecond)
		out.observe([]byte(" "))

		select {
		case <-started:
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for shortName verification to reach /home/qizhi/workdir")
		}

		out.tracker.verifyMu.Lock()
		epochBefore := out.tracker.verifyEpoch
		out.tracker.verifyMu.Unlock()

		_, _ = in.Write([]byte("ls\r"))
		out.observe([]byte("a b\r\n[root@host workdir]# "))

		out.tracker.verifyMu.Lock()
		epochAfter := out.tracker.verifyEpoch
		out.tracker.verifyMu.Unlock()
		if epochAfter != epochBefore {
			t.Fatalf("low-confidence re-prompt mutated verifyEpoch: before=%d after=%d", epochBefore, epochAfter)
		}

		close(release)
		waitCwd(t, ch, "/home/qizhi/workdir")
	})

	t.Run("deferred-tilde-stale-after-default-remote-dir-completed", func(t *testing.T) {
		out, in, ch := newTestCwdHarness(t, "", dirs)
		// Initial ~ arrives before monitor.Identity finishes -> queued in deferredTilde.
		out.observe([]byte("\x1b]0;root@host:~\x07[root@host ~]# "))
		assertNoCwd(t, ch, 40*time.Millisecond)

		// DefaultRemoteDir pushes shell to /opt/app before homeDir arrives.
		_, _ = in.Write([]byte("cd -- '/opt/app'\r"))
		out.observe([]byte("\x1b]0;root@host:/opt/app\x07[root@host app]# "))
		waitCwd(t, ch, "/opt/app")

		// Late monitor.Identity completes with /root: must NOT drag shell back to /root.
		if assigned := out.shell.setHomeDir("/root"); assigned {
			t.Fatalf("expected setHomeDir not to assign initial cwd when already at /opt/app")
		}
		assertNoCwd(t, ch, 80*time.Millisecond)
		cur, _, home := out.shell.cwdState()
		if cur != "/opt/app" || home != "/root" {
			t.Fatalf("cwdState = (%q, %q), want (/opt/app, /root)", cur, home)
		}
	})

	t.Run("deferred-tilde-stale-while-default-remote-dir-verifying", func(t *testing.T) {
		started := make(chan string, 4)
		release := make(chan struct{})
		out, in, ch := newTestCwdHarness(t, "", dirs)
		out.tracker.verifyDir = func(_ context.Context, candidate string) bool {
			if candidate == "/opt/app" {
				started <- candidate
				<-release
			}
			return dirs[candidate]
		}

		// Initial ~ queued before Identity finishes.
		out.observe([]byte("\x1b]0;root@host:~\x07[root@host ~]# "))

		// Shell.initialize sends cd -- '/opt/app' and prompt arrives; verification starts.
		_, _ = in.Write([]byte("cd -- '/opt/app'\r"))
		out.observe([]byte("[root@host app]# "))

		select {
		case <-started:
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for /opt/app verification to start")
		}

		out.tracker.verifyMu.Lock()
		epochBeforeHome := out.tracker.verifyEpoch
		out.tracker.verifyMu.Unlock()

		// Late Identity resolves /root while /opt/app is still verifying.
		if assigned := out.shell.setHomeDir("/root"); assigned {
			t.Fatalf("expected setHomeDir to suppress initial assignment during active non-home transition")
		}

		out.tracker.verifyMu.Lock()
		epochAfterHome := out.tracker.verifyEpoch
		out.tracker.verifyMu.Unlock()
		if epochAfterHome != epochBeforeHome {
			t.Fatalf("late setHomeDir mutated verifyEpoch: before=%d after=%d", epochBeforeHome, epochAfterHome)
		}

		close(release)
		waitCwd(t, ch, "/opt/app")
		assertNoCwd(t, ch, 80*time.Millisecond)
	})

	t.Run("default-remote-dir-remembered-pending-ttl-and-cd-capture", func(t *testing.T) {
		out, in, ch := newTestCwdHarness(t, "/root", dirs)
		out.tracker.prepareDefaultRemoteDir("/home/qizhi/workdir", "/root")

		// Move to /var/log, then receive short prompt without cd input -> resolves via remembered DefaultRemoteDir.
		_, _ = in.Write([]byte("cd /var/log\r"))
		out.observe([]byte("[root@host log]# "))
		waitCwd(t, ch, "/var/log")

		out.observe([]byte("[root@host workdir]# "))
		waitCwd(t, ch, "/home/qizhi/workdir")

		// Verify pendingCdTTL was relaxed for slow logins (>= 15s) and survives 10s delay.
		if pendingCdTTL < 15*time.Second {
			t.Fatalf("pendingCdTTL = %v, want >= 15s", pendingCdTTL)
		}
		_, _ = in.Write([]byte("cd -- '/opt/app'\r"))
		out.tracker.cdMu.Lock()
		out.tracker.pendingCdAt = time.Now().Add(-10 * time.Second)
		out.tracker.cdMu.Unlock()
		out.observe([]byte("# "))
		waitCwd(t, ch, "/opt/app")

		// Verify observePlainFast split "\r" followed by single "\n" preserves echoed command extraction.
		out.observe([]byte("[root@host app]# cd -- '/var/log'\r"))
		out.observe([]byte("\n"))
		out.observe([]byte("[root@host log]# "))
		waitCwd(t, ch, "/var/log")

		// Verify parseCdCommand edge cases for `cd -- '/path'` and variants.
		cases := []struct {
			cmd  string
			want string
			bare bool
			ok   bool
		}{
			{`cd -- '/opt/app'`, `/opt/app`, false, true},
			{`cd -- '/opt/it'"'"'s app'`, `/opt/it's app`, false, true},
			{`cd -LP -- '/home/qizhi/workdir'`, `/home/qizhi/workdir`, false, true},
			{`cd -- /tmp/a\(b\)`, `/tmp/a(b)`, false, true},
			{`cd -- '/tmp/a[1]'`, `/tmp/a[1]`, false, true},
			{`cd -- '/opt/app' >/dev/null`, `/opt/app`, false, true},
			{`cd --`, ``, true, true},
			{`cd -- -`, `-`, false, true},
			{`cd ''`, ``, false, false},
			{`cd $HOME/app`, ``, false, false},
		}
		for _, tc := range cases {
			arg, bare, ok := parseCdCommand(tc.cmd)
			if arg != tc.want || bare != tc.bare || ok != tc.ok {
				t.Fatalf("parseCdCommand(%q) = (%q, %v, %v), want (%q, %v, %v)", tc.cmd, arg, bare, ok, tc.want, tc.bare, tc.ok)
			}
		}
	})

	t.Run("verify-remote-dir-sftp-reset-and-retry", func(t *testing.T) {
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

		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}

		var sftpOpens atomic.Int32
		rootHandler := sftp.InMemHandler()
		_ = os.ModeDir
		var wg sync.WaitGroup
		defer wg.Wait()
		defer ln.Close()

		wg.Go(func() {
			for {
				raw, err := ln.Accept()
				if err != nil {
					return
				}
				wg.Go(func() {
					defer raw.Close()
					sc, chans, reqs, err := ssh.NewServerConn(raw, srvCfg)
					if err != nil {
						return
					}
					defer sc.Close()
					go ssh.DiscardRequests(reqs)
					for newCh := range chans {
						if newCh.ChannelType() != "session" {
							_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
							continue
						}
						ch, requests, err := newCh.Accept()
						if err != nil {
							continue
						}
						wg.Go(func() {
							defer ch.Close()
							for req := range requests {
								if req.Type == "subsystem" && len(req.Payload) >= 4 && string(req.Payload[4:]) == "sftp" {
									if req.WantReply {
										_ = req.Reply(true, nil)
									}
									n := sftpOpens.Add(1)
									if n == 1 {
										// First SFTP channel opens cleanly (version handshake succeeds), then closes on first packet -> Stat sees EOF.
										srv := sftp.NewRequestServer(ch, sftp.Handlers{
											FileList: sftpFileListerFunc(func(r *sftp.Request) (sftp.ListerAt, error) {
												_ = ch.Close()
												return nil, io.EOF
											}),
										})
										_ = srv.Serve()
										_ = srv.Close()
										return
									}
									srv := sftp.NewRequestServer(ch, rootHandler)
									_ = srv.Serve()
									_ = srv.Close()
									return
								}
								if req.WantReply {
									_ = req.Reply(false, nil)
								}
							}
						})
					}
				})
			}
		})

		clientConn, chans, reqs, err := ssh.NewClientConn(mustDialTCP(t, ln.Addr().String()), ln.Addr().String(), &ssh.ClientConfig{
			User:            "root",
			HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		})
		if err != nil {
			t.Fatal(err)
		}
		sshClient := ssh.NewClient(clientConn, chans, reqs)
		defer sshClient.Close()

		ctx, cancel := context.WithCancelCause(context.Background())
		sess := &Session{
			conn:   &Connection{Client: sshClient},
			ctx:    ctx,
			cancel: cancel,
			shells: make(map[string]*Shell),
		}
		defer sess.stop()

		first, err := sess.SFTP()
		if err != nil {
			t.Fatal(err)
		}

		// Create target dir on second channel by verifying "/" or checking InMemHandler root,
		// wait: InMemHandler starts with "/". Let's check "/" and a created directory via Mkdir on fresh channel?
		// Or better: Stat("/") works directly on InMemHandler!
		verifyCtx, verifyCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer verifyCancel()
		if !sess.verifyRemoteDir(verifyCtx, path.Clean("/")) {
			t.Fatal("expected verifyRemoteDir(\"/\") to reset broken SFTP channel and retry successfully")
		}
		if opens := sftpOpens.Load(); opens != 2 {
			t.Fatalf("sftpOpens = %d, want 2 (initial + ResetSFTP retry)", opens)
		}
		second, err := sess.SFTP()
		if err != nil {
			t.Fatal(err)
		}
		if second == first {
			t.Fatal("expected a fresh *sftp.Client after ResetSFTP")
		}
	})
}

type sftpFileListerFunc func(*sftp.Request) (sftp.ListerAt, error)

func (f sftpFileListerFunc) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	return f(r)
}

func mustDialTCP(t *testing.T, addr string) net.Conn {
	t.Helper()
	c, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	return c
}
