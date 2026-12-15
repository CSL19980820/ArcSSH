package app

import (
	"path/filepath"
	"testing"
)

func TestNormalizeOpenDirArg(t *testing.T) {
	tests := []struct {
		in   string
		want string
	}{
		{`C:\.`, filepath.Clean(`C:\`)},
		{`"D:\Projects\ArcSSH."`, filepath.Clean(`D:\Projects\ArcSSH`)},
		{`D:\Projects\ArcSSH\.`, filepath.Clean(`D:\Projects\ArcSSH`)},
		{``, ``},
	}
	for _, tc := range tests {
		got := NormalizeOpenDirArg(tc.in)
		if got != tc.want {
			t.Fatalf("NormalizeOpenDirArg(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestParseSSHDeepLinkAndLaunchArgs(t *testing.T) {
	req, ok := ParseSSHDeepLink("ssh://ops@10.0.1.20:2222")
	if !ok {
		t.Fatal("expected ssh:// URL to parse")
	}
	if req.Username != "ops" || req.Host != "10.0.1.20" || req.Port != 2222 {
		t.Fatalf("unexpected parsed ssh link: %+v", req)
	}

	dir, parsed := ParseLaunchArgs([]string{"ArcSSH.exe", `--open-dir=C:\.`, "ssh://admin@prod.internal"})
	if dir != filepath.Clean(`C:\`) {
		t.Fatalf("unexpected openDir=%q", dir)
	}
	if parsed == nil || parsed.Host != "prod.internal" || parsed.Username != "admin" || parsed.Port != 22 {
		t.Fatalf("unexpected parsed sshReq=%+v", parsed)
	}
}
