package app_test

import (
	"arcssh/internal/app"
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"context"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestDebianPromptZeroOSC7AutoCwdTrackingAndZeroLeak(t *testing.T) {
	t.Setenv("ARCSSH_DEMO_PROMPT", "debian")
	baseline := runtime.NumGoroutine()

	t.Run("debian-no-osc7-end-to-end", func(t *testing.T) {
		dir := t.TempDir()
		demoSrv := must(demo.Start(t.TempDir()))(t)
		t.Cleanup(func() { check(t, demoSrv.Close()) })

		keys := make(chan model.HostKeyChallenge, 8)
		shellCwds := make(chan model.ShellCwdEvent, 32)

		application := must(app.New(dir, app.EmitterFunc(func(name string, value any) {
			switch name {
			case "hostkey:challenge":
				keys <- value.(model.HostKeyChallenge)
			case "shell:cwd":
				shellCwds <- value.(model.ShellCwdEvent)
			}
		}), app.Dialogs{
			SelectDownload: func(name string) (string, error) { return filepath.Join(dir, name), nil },
		}))(t)
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			check(t, app.Shutdown(ctx, application))
		})

		cfg := demoSrv.Host("Debian-NoOSC7", "")
		saved := must(application.SaveHost(cfg))(t)

		type connRes struct {
			info model.SessionInfo
			err  error
		}
		reply := make(chan connRes, 1)
		go func() {
			info, err := application.ConnectHost(saved.ID)
			reply <- connRes{info, err}
		}()
		ch := receive(t, keys)
		check(t, application.RespondHostKey(ch.ChallengeID, true))

		connected := receive(t, reply)
		check(t, connected.err)
		info := connected.info

		// 1. Initial real home directory must be populated immediately (not "/").
		if info.InitialCwd != demo.Home {
			t.Fatalf("InitialCwd = %q, want %q", info.InitialCwd, demo.Home)
		}
		if len(info.Shells) != 1 || info.Shells[0].Cwd != demo.Home {
			t.Fatalf("ShellInfo.Cwd = %+v, want %q", info.Shells, demo.Home)
		}

		waitFor := func(step string, ch <-chan model.ShellCwdEvent, want string) {
			t.Helper()
			deadline := time.After(3 * time.Second)
			for {
				select {
				case ev := <-ch:
					t.Logf("[%s] got cwd event session=%s shell=%s cwd=%q", step, ev.SessionID, ev.ShellID, ev.Cwd)
					if ev.SessionID == info.SessionID && ev.Cwd == want {
						return
					}
				case <-deadline:
					t.Fatalf("[%s] timed out waiting for cwd %q", step, want)
				}
			}
		}
		waitFor("init", shellCwds, demo.Home)

		wsConn := terminal(t, info.Shells[0].WSUrl)
		defer wsConn.Close()
		readPTY(t, wsConn, "root@demo-debian:~# ")

		// 2. Create backups/ and cd into it under pure Debian prompt (zero OSC 7).
		check(t, wsConn.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("mkdir backups\rcd backups/\r")...)))
		readPTY(t, wsConn, "root@demo-debian:~/backups# ")
		wantBackups := demo.Home + "/backups"
		waitFor("backups", shellCwds, wantBackups)
		if got := must(application.GetShellCwd(info.SessionID, info.Shells[0].ShellID))(t); got != wantBackups {
			t.Fatalf("GetShellCwd = %q, want %q", got, wantBackups)
		}

		// 3. cd - switches back to demo.Home.
		check(t, wsConn.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("cd -\r")...)))
		readPTY(t, wsConn, "root@demo-debian:~# ")
		waitFor("cd-dash", shellCwds, demo.Home)

		// 4. Alt-screen (fakevim) with fake prompt must NOT emit cwd jump.
		check(t, wsConn.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("fakevim\r")...)))
		readPTY(t, wsConn, "VIM DEMO")
		select {
		case ev := <-shellCwds:
			t.Fatalf("unexpected cwd update during alt-screen: %+v", ev)
		case <-time.After(250 * time.Millisecond):
		}

		// Exit fakevim and cd into logs -> tracking resumes cleanly.
		check(t, wsConn.WriteMessage(websocket.BinaryMessage, append([]byte{0}, []byte("qcd logs\r")...)))
		readPTY(t, wsConn, "root@demo-debian:~/logs# ")
		wantLogs := demo.Home + "/logs"
		waitFor("logs", shellCwds, wantLogs)

		check(t, application.CloseSession(info.SessionID))
	})

	deadline := time.Now().Add(3 * time.Second)
	for runtime.NumGoroutine() > baseline && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > baseline {
		buf := make([]byte, 1<<18)
		t.Fatalf("goroutine leak after Debian CWD test: baseline=%d after=%d\n%s", baseline, n, buf[:runtime.Stack(buf, true)])
	}
}
