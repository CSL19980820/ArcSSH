package autofill

import (
	"arcssh/internal/model"
	"strings"
	"testing"
	"time"
)

func TestValidationAndRulesFromModel(t *testing.T) {
	if _, err := Validate(""); err != ErrEmpty {
		t.Fatalf("expected ErrEmpty, got %v", err)
	}
	if _, err := Validate(strings.Repeat("a", MaxPattern+1)); err != ErrTooLong {
		t.Fatalf("expected ErrTooLong, got %v", err)
	}
	if _, err := Validate("^.*$"); err != ErrMatchesEmpty {
		t.Fatalf("expected ErrMatchesEmpty, got %v", err)
	}

	items := []model.AutoFillRule{
		{ID: "r1", Name: "sudo", Pattern: SudoPromptPattern, SecretRef: "host-pw", Kind: "password"},
		{ID: "r2", Name: "bad-empty", Pattern: "", SecretRef: "", Kind: "text"},
		{ID: "r3", Name: "otp", Pattern: `Verification code:`, Kind: "otp"},
	}
	rules, err := RulesFromModel(items)
	if err == nil {
		t.Fatal("expected partial conversion error for empty rule pattern")
	}
	if len(rules) != 2 || rules[0].Send != SendPassword || rules[1].Send != SendOTP {
		t.Fatalf("unexpected converted rules: %+v", rules)
	}
}

func TestSilenceAltScreenEchoTaintAndSingleShotLock(t *testing.T) {
	sudoRule := &Rule{
		ID:      "sudo",
		Pattern: SudoPromptPattern,
		Send:    SendPassword,
		Enter:   true,
		Enabled: true,
	}
	if err := sudoRule.Compile(); err != nil {
		t.Fatal(err)
	}
	rules := []*Rule{sudoRule}

	w := &Watcher{}
	// 1. 150ms remote silence check
	w.Output(100 * time.Millisecond)
	if wait, pending := w.Pending(150 * time.Millisecond); !pending || wait != 100*time.Millisecond {
		t.Fatalf("expected wait=100ms pending=true, got (%v, %v)", wait, pending)
	}
	if wait, pending := w.Pending(250 * time.Millisecond); !pending || wait != 0 {
		t.Fatalf("expected wait=0 pending=true at 150ms boundary, got (%v, %v)", wait, pending)
	}

	// 2. Alternate screen hard block
	w.SetAltScreen(true)
	if w.ScanLine("[sudo] password for alice: ", true, rules, nil) != nil {
		t.Fatal("autofill must never trigger on alternate screen")
	}
	w.SetAltScreen(false)

	// 3. Input taint / echo suppression: user typing matching prompt line must not fire
	w.Typed([]byte("[sudo] password for alice:"))
	if !w.HasInput() {
		t.Fatal("expected HasInput() to be true")
	}
	if w.Scan("[sudo] password for alice: ", rules, nil) != nil {
		t.Fatal("autofill must suppress echo of user typed input")
	}
	// Backspace deletes characters; Enter resets typed & increments enters
	w.Typed([]byte("\r"))
	if w.HasInput() {
		t.Fatal("Enter should clear typed buffer")
	}
	// ESC sets taint until Enter/Ctrl+C
	w.Typed([]byte("\x1b[A"))
	if w.Scan("[sudo] password for alice: ", rules, nil) != nil {
		t.Fatal("tainted input line must suppress autofill")
	}
	w.Typed([]byte{0x03}) // Ctrl+C clears taint

	// 4. Single-shot lock: fires once, locked against re-prompt loop, unlocks only after cursor leaves AND user presses Enter
	matched := w.Scan("[sudo] password for alice: ", rules, nil)
	if matched == nil || matched.ID != "sudo" {
		t.Fatalf("expected sudo rule to fire cleanly, got %v", matched)
	}
	w.Fired(matched.ID, "[sudo] password for alice: ")

	// Same line reappears (wrong password loop) -> MUST remain locked!
	if w.Scan("[sudo] password for alice: ", rules, nil) != nil {
		t.Fatal("rule must stay locked on identical prompt")
	}
	// Even if user presses Enter without leaving the prompt, still locked
	w.Typed([]byte("\r"))
	if w.Scan("[sudo] password for alice: ", rules, nil) != nil {
		t.Fatal("rule must stay locked if cursor never left prompt")
	}

	// Fresh watcher to verify: leaving prompt WITHOUT pressing Enter since firing MUST stay locked!
	w2 := &Watcher{}
	if r := w2.Scan("[sudo] password for alice: ", rules, nil); r == nil {
		t.Fatal("expected initial match on w2")
	} else {
		w2.Fired(r.ID, "[sudo] password for alice: ")
	}
	// Cursor leaves to normal shell line, but user has NOT pressed Enter since firing -> still locked!
	_ = w2.Scan("alice@web:~$ ", rules, nil)
	if w2.Scan("[sudo] password for alice: ", rules, nil) != nil {
		t.Fatal("rule must stay locked until user presses Enter after leaving prompt")
	}
	// Now user presses Enter, then a fresh sudo prompt appears -> allowed to fire again!
	w2.Typed([]byte("\r"))
	if w2.Scan("[sudo] password for alice: ", rules, nil) == nil {
		t.Fatal("expected rule to unlock after cursor left prompt and Enter was pressed")
	}
}

func TestPromptPatternsAndUserExtraction(t *testing.T) {
	if u := PasswordPromptUser("deploy@prod-01's password: "); u != "deploy" {
		t.Fatalf("unexpected SSH user %q", u)
	}
	if u := PasswordPromptUser("(ops@bastion) Password: "); u != "ops" {
		t.Fatalf("unexpected OpenSSH 8.6+ user %q", u)
	}
	if u := PasswordPromptUser("[sudo] password for bob: "); u != "bob" {
		t.Fatalf("unexpected sudo user %q", u)
	}
}
