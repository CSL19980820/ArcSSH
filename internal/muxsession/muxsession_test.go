package muxsession

import (
	"errors"
	"strings"
	"testing"
)

func TestNameValidationAndCommandBuilders(t *testing.T) {
	if ValidName("") || ValidName("-flag") || ValidName("bad\nname") || ValidName(strings.Repeat("x", MaxNameBytes+1)) {
		t.Fatal("expected unsafe session names to fail ValidName")
	}
	if !ValidName("dev-box_1") {
		t.Fatal("expected valid session name")
	}
	if Tmux.ValidNameFor("win:1") || Tmux.ValidNameFor("pane.0") {
		t.Fatal("tmux must reject ':' and '.' in session names")
	}
	if !Zellij.ValidNameFor("win:1") {
		t.Fatal("Zellij allows ':' in session names")
	}

	// Verify fd 3 status/stderr separation wrappers in ListCommand
	tmuxList := Tmux.ListCommand()
	if !strings.HasPrefix(tmuxList, "sh -c ") || !strings.Contains(tmuxList, "3>&1") || !strings.Contains(tmuxList, statusMarker) {
		t.Fatalf("unexpected tmux ListCommand: %s", tmuxList)
	}
	zellijList := Zellij.ListCommand()
	if !strings.Contains(zellijList, "--no-formatting") || !strings.Contains(zellijList, "zellij list-sessions") {
		t.Fatalf("unexpected Zellij ListCommand: %s", zellijList)
	}

	if got := quote("team's box"); got != `'team'\''s box'` {
		t.Fatalf("POSIX quoting helper failed: %s", got)
	}
	attach := Tmux.AttachCommand("team's box")
	if !strings.HasPrefix(attach, "sh -c ") || !strings.Contains(attach, "tmux attach-session") {
		t.Fatalf("unexpected attach command: %s", attach)
	}
	if !Tmux.CanRename(Session{Name: "a", Exited: true}) {
		t.Fatal("tmux can always rename sessions")
	}
	if Zellij.CanRename(Session{Name: "a", Exited: true}) || Herdr.CanRename(Session{Name: "a"}) {
		t.Fatal("exited Zellij or Herdr must not advertise rename")
	}
	if !strings.Contains(Zellij.EndCommand(Session{Name: "z", Exited: true}), "delete-session") {
		t.Fatal("exited Zellij session should delete-session")
	}
	if !strings.Contains(Zellij.EndCommand(Session{Name: "z", Exited: false}), "kill-session") {
		t.Fatal("running Zellij session should kill-session")
	}
}

func TestReadListTmuxAndZellijEdgeCases(t *testing.T) {
	// 1. Missing binary marker
	if _, err := ReadList(Tmux, []byte(missingMarker+"\n")); !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("expected ErrNotInstalled, got %v", err)
	}

	// 2. tmux valid sessions + fd 3 trailer
	tmuxRaw := "main\t3\t1\t1700000000\teditor\nlogs\t1\t0\t1700000100\ttail\n" + statusMarker + "0\n"
	res, err := ReadList(Tmux, []byte(tmuxRaw))
	if err != nil || !res.Complete || len(res.Sessions) != 2 {
		t.Fatalf("tmux ReadList failed: res=%+v err=%v", res, err)
	}
	if res.Sessions[0].Name != "main" || res.Sessions[0].Windows != 3 || !res.Sessions[0].Attached || res.Sessions[0].Active != "editor" {
		t.Fatalf("unexpected tmux session 0: %+v", res.Sessions[0])
	}

	// 3. tmux no-server exit status 1 is empty COMPLETE list, not error
	tmuxEmpty := "\n" + statusMarker + "1\n" + stderrMarker + "no server running on /tmp/tmux-1000/default\n"
	res, err = ReadList(Tmux, []byte(tmuxEmpty))
	if err != nil || !res.Complete || len(res.Sessions) != 0 || res.Problem != "" {
		t.Fatalf("tmux empty server expected Complete empty, got res=%+v err=%v", res, err)
	}

	// 4. Genuine error preserves Problem line and sets Complete=false
	tmuxErr := "\n" + statusMarker + "1\n" + stderrMarker + "error connecting to /tmp/tmux-0/default (Permission denied)\n"
	res, err = ReadList(Tmux, []byte(tmuxErr))
	if err != nil || res.Complete || !strings.Contains(res.Problem, "Permission denied") {
		t.Fatalf("tmux permission error expected Problem, got res=%+v err=%v", res, err)
	}

	// 5. Truncated listing (no status marker) -> Complete=false
	res, err = ReadList(Tmux, []byte("main\t2\t0\t1700000000\tsh\n"))
	if err != nil || res.Complete || len(res.Sessions) != 1 {
		t.Fatalf("truncated listing expected Complete=false, got res=%+v err=%v", res, err)
	}

	// 6. Zellij ANSI colored listing + exited/current flags
	zellijRaw := "\x1b[32mdev\x1b[0m [Created 12m ago] (current)\nold [Created 2d ago] (EXITED - attach to resurrect)\n" + statusMarker + "0\n"
	res, err = ReadList(Zellij, []byte(zellijRaw))
	if err != nil || !res.Complete || len(res.Sessions) != 2 {
		t.Fatalf("Zellij ReadList failed: res=%+v err=%v", res, err)
	}
	if res.Sessions[0].Name != "dev" || !res.Sessions[0].Attached || res.Sessions[0].Exited || res.Sessions[0].Age != "12m" {
		t.Fatalf("unexpected Zellij session 0: %+v", res.Sessions[0])
	}
	if res.Sessions[1].Name != "old" || !res.Sessions[1].Exited || res.Sessions[1].Attached {
		t.Fatalf("unexpected Zellij session 1: %+v", res.Sessions[1])
	}
}
