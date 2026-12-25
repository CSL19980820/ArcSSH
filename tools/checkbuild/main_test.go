package main

import (
	"bytes"
	"debug/buildinfo"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"testing"
)

func TestCheckRejectsMissingMismatchedDirtyAndCGOBuilds(t *testing.T) {
	expected := expectedBuild{
		revision:     "0123456789abcdef0123456789abcdef01234567",
		when:         "2026-12-15T06:00:00Z",
		target:       "windows",
		arch:         "amd64",
		requireNoCGO: true,
		requireVCS:   true,
	}
	valid := []debug.BuildSetting{
		{Key: "vcs", Value: "git"},
		{Key: "vcs.revision", Value: expected.revision},
		{Key: "vcs.time", Value: "2026-12-15T14:00:00+08:00"},
		{Key: "vcs.modified", Value: "false"},
		{Key: "GOOS", Value: expected.target},
		{Key: "GOARCH", Value: expected.arch},
		{Key: "CGO_ENABLED", Value: "0"},
	}
	if err := expected.check(&debug.BuildInfo{Settings: valid}); err != nil {
		t.Fatal(err)
	}

	// Prefix revision without explicit -time also passes.
	noTime := expectedBuild{revision: "01234567", target: "windows", arch: "amd64", requireNoCGO: true, requireVCS: true}
	if err := noTime.check(&debug.BuildInfo{Settings: valid}); err != nil {
		t.Fatal(err)
	}

	// Relaxing -require-nocgo allows CGO_ENABLED=1 (e.g. macOS Cocoa or Linux WebKit).
	cgoAllowed := expected
	cgoAllowed.target = "linux"
	cgoAllowed.requireNoCGO = false
	withCGO := append([]debug.BuildSetting(nil), valid...)
	for i := range withCGO {
		switch withCGO[i].Key {
		case "GOOS":
			withCGO[i].Value = "linux"
		case "CGO_ENABLED":
			withCGO[i].Value = "1"
		}
	}
	if err := cgoAllowed.check(&debug.BuildInfo{Settings: withCGO}); err != nil {
		t.Fatalf("expected requireNoCGO=false to allow CGO build: %v", err)
	}

	for _, tc := range []struct{ key, val string }{
		{"vcs", ""},
		{"vcs.revision", ""},
		{"vcs.revision", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
		{"vcs.time", ""},
		{"vcs.time", "not-rfc3339"},
		{"vcs.time", "2026-12-14T06:00:00Z"},
		{"vcs.modified", "true"},
		{"GOOS", "linux"},
		{"GOARCH", "arm64"},
		{"CGO_ENABLED", "1"},
	} {
		t.Run(tc.key+"="+tc.val, func(t *testing.T) {
			mut := append([]debug.BuildSetting(nil), valid...)
			for i := range mut {
				if mut[i].Key == tc.key {
					mut[i].Value = tc.val
				}
			}
			if err := expected.check(&debug.BuildInfo{Settings: mut}); err == nil || !strings.Contains(err.Error(), tc.key) {
				t.Fatalf("expected error naming %s, got %v", tc.key, err)
			}
		})
	}

	if err := run(nil, io.Discard); err == nil {
		t.Fatal("expected usage error when required flags are omitted")
	}
}

func TestReadRealCompiledBinariesAcrossTargetsAndDirtyTreeRejection(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		"go.mod":  "module example.com/arcssh-checkbuild-test\n\ngo 1.22.0\n",
		"main.go": "package main\n\nfunc main() {}\n",
	} {
		if err := os.WriteFile(filepath.Join(repo, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	hooks := filepath.Join(root, "hooks")
	_ = os.MkdirAll(hooks, 0o700)
	git := func(args ...string) string {
		t.Helper()
		full := append([]string{"-c", "core.hooksPath=" + hooks, "-c", "commit.gpgsign=false", "-C", repo}, args...)
		cmd := exec.Command("git", full...)
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_DATE=2026-12-15T06:00:00Z", "GIT_COMMITTER_DATE=2026-12-15T06:00:00Z")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "-q")
	git("add", "go.mod", "main.go")
	git("-c", "user.name=ArcSSH Test", "-c", "user.email=test@arcssh.invalid", "commit", "-qm", "init")
	rev := git("rev-parse", "HEAD")

	otherOS := "linux"
	if runtime.GOOS == "linux" {
		otherOS = "windows"
	}
	for _, target := range []string{runtime.GOOS, otherOS} {
		t.Run(target, func(t *testing.T) {
			outBin := filepath.Join(root, "app-"+target)
			if target == "windows" {
				outBin += ".exe"
			}
			cmd := exec.Command("go", "build", "-trimpath", "-ldflags", "-s -w", "-o", outBin, ".")
			cmd.Dir = repo
			cmd.Env = append(os.Environ(), "GOOS="+target, "GOARCH="+runtime.GOARCH, "CGO_ENABLED=0", "GOWORK=off", "GOFLAGS=")
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("go build failed: %v\n%s", err, out)
			}
			info, err := buildinfo.ReadFile(outBin)
			if err != nil {
				t.Fatal(err)
			}
			if err := (expectedBuild{
				revision:     rev,
				when:         "2026-12-15T06:00:00Z",
				target:       target,
				arch:         runtime.GOARCH,
				requireNoCGO: true,
				requireVCS:   true,
			}).check(info); err != nil {
				t.Fatal(err)
			}
			var out bytes.Buffer
			if err := run([]string{
				"-program", outBin,
				"-revision", rev,
				"-time", "2026-12-15T06:00:00Z",
				"-target", target,
				"-arch", runtime.GOARCH,
			}, &out); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out.String(), rev) {
				t.Fatalf("unexpected stdout: %s", out.String())
			}
		})
	}

	// Dirty working tree must produce vcs.modified=true and be rejected.
	if err := os.WriteFile(filepath.Join(repo, "main.go"), []byte("package main\n\nfunc main() { _ = 1 }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	dirtyBin := filepath.Join(root, "dirty-app")
	cmd := exec.Command("go", "build", "-o", dirtyBin, ".")
	cmd.Dir = repo
	cmd.Env = append(os.Environ(), "GOOS="+runtime.GOOS, "GOARCH="+runtime.GOARCH, "CGO_ENABLED=0", "GOWORK=off", "GOFLAGS=")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("dirty go build failed: %v\n%s", err, out)
	}
	err := run([]string{"-program", dirtyBin, "-revision", rev, "-target", runtime.GOOS, "-arch", runtime.GOARCH}, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "vcs.modified") {
		t.Fatalf("expected vcs.modified rejection, got %v", err)
	}
}

func TestCheckAllowsMissingVCSWhenRelaxed(t *testing.T) {
	noVCS := []debug.BuildSetting{
		{Key: "GOOS", Value: "windows"},
		{Key: "GOARCH", Value: "amd64"},
		{Key: "CGO_ENABLED", Value: "0"},
	}
	expected := expectedBuild{
		target:       "windows",
		arch:         "amd64",
		requireNoCGO: true,
		requireVCS:   false,
	}
	if err := expected.check(&debug.BuildInfo{Settings: noVCS}); err != nil {
		t.Fatalf("expected missing VCS to pass when requireVCS=false: %v", err)
	}

	for _, tc := range []struct{ key, val string }{
		{"GOOS", "linux"},
		{"GOARCH", "arm64"},
		{"CGO_ENABLED", "1"},
	} {
		t.Run(tc.key+"="+tc.val, func(t *testing.T) {
			mut := append([]debug.BuildSetting(nil), noVCS...)
			for i := range mut {
				if mut[i].Key == tc.key {
					mut[i].Value = tc.val
				}
			}
			if err := expected.check(&debug.BuildInfo{Settings: mut}); err == nil || !strings.Contains(err.Error(), tc.key) {
				t.Fatalf("expected error naming %s, got %v", tc.key, err)
			}
		})
	}

	dirty := append(append([]debug.BuildSetting(nil), noVCS...), debug.BuildSetting{Key: "vcs.modified", Value: "true"})
	if err := expected.check(&debug.BuildInfo{Settings: dirty}); err == nil || !strings.Contains(err.Error(), "vcs.modified") {
		t.Fatalf("expected vcs.modified=true rejection even with requireVCS=false, got %v", err)
	}
}
