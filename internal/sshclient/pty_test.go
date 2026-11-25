package sshclient

import "testing"

func TestOSC7SplitAndPlainAllocations(t *testing.T) {
	p := ptyOutput{shell: &Shell{}}
	line := []byte("normal terminal output\r\n")
	if n := testing.AllocsPerRun(1000, func() { p.observe(line) }); n != 0 {
		t.Fatalf("plain output allocated %v", n)
	}
	for _, part := range []string{"text\x1b", "]7;fi", "le://host/a%20b", "\x1b", "\\"} {
		p.observe([]byte(part))
	}
	if p.shell.cwd != "/a b" {
		t.Fatalf("cwd %q", p.shell.cwd)
	}
}
