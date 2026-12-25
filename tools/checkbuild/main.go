// Command checkbuild inspects Go build metadata embedded inside compiled
// release binaries via debug/buildinfo.ReadFile and enforces clean VCS state,
// target OS/arch, and CGO_ENABLED=0 (unless explicitly relaxed for native GUI).
package main

import (
	"debug/buildinfo"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime/debug"
	"strings"
	"time"
)

type expectedBuild struct {
	revision     string
	when         string
	target       string
	arch         string
	requireNoCGO bool
	requireVCS   bool
}

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "checkbuild:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("checkbuild", flag.ContinueOnError)
	var program string
	var expected expectedBuild
	flags.StringVar(&program, "program", "", "release executable to inspect")
	flags.StringVar(&expected.revision, "revision", "", "expected Git commit revision (full SHA or >=7 char prefix)")
	flags.StringVar(&expected.when, "time", "", "optional expected Git commit time (RFC3339)")
	flags.StringVar(&expected.target, "target", "", "expected GOOS")
	flags.StringVar(&expected.arch, "arch", "", "expected GOARCH")
	flags.BoolVar(&expected.requireNoCGO, "require-nocgo", true, "require CGO_ENABLED=0 in embedded build settings")
	flags.BoolVar(&expected.requireVCS, "require-vcs", true, "require embedded vcs/vcs.revision/vcs.modified metadata (set false for wails build which forces -buildvcs=false)")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if program == "" || expected.target == "" || expected.arch == "" || flags.NArg() != 0 {
		return fmt.Errorf("usage: checkbuild -program FILE -target GOOS -arch GOARCH [-revision SHA] [-time RFC3339] [-require-nocgo=true]")
	}
	info, err := buildinfo.ReadFile(program)
	if err != nil {
		return fmt.Errorf("read %s: %w", program, err)
	}
	if err := expected.check(info); err != nil {
		return fmt.Errorf("%s: %w", program, err)
	}
	rev := settingValue(info, "vcs.revision")
	if rev == "" {
		rev = "disabled"
	}
	fmt.Fprintf(out, "verified build %s %s/%s cgo=%s\n", rev, expected.target, expected.arch, settingValue(info, "CGO_ENABLED"))
	return nil
}

func settingValue(info *debug.BuildInfo, key string) string {
	for _, s := range info.Settings {
		if s.Key == key {
			return s.Value
		}
	}
	return ""
}

func (expected expectedBuild) check(info *debug.BuildInfo) error {
	settings := make(map[string]string, len(info.Settings))
	for _, setting := range info.Settings {
		settings[setting.Key] = setting.Value
	}

	checks := []struct{ key, want string }{
		{"GOOS", expected.target},
		{"GOARCH", expected.arch},
	}
	if expected.requireVCS {
		checks = append(
			[]struct{ key, want string }{
				{"vcs", "git"},
				{"vcs.modified", "false"},
			},
			checks...,
		)
	}
	if expected.requireNoCGO {
		checks = append(checks, struct{ key, want string }{"CGO_ENABLED", "0"})
	}
	for _, field := range checks {
		if got := settings[field.key]; got != field.want {
			return fmt.Errorf("%s=%q, want %q", field.key, got, field.want)
		}
	}

	if !expected.requireVCS {
		if got := settings["vcs.modified"]; got == "true" {
			return fmt.Errorf("vcs.modified=%q, want \"false\"", got)
		}
		return nil
	}

	rev := strings.TrimSpace(settings["vcs.revision"])
	if len(rev) < 7 {
		return fmt.Errorf("vcs.revision=%q, want valid git commit SHA", rev)
	}
	if expected.revision != "" {
		wantRev := strings.ToLower(strings.TrimSpace(expected.revision))
		gotRev := strings.ToLower(rev)
		if len(wantRev) >= 40 {
			if gotRev != wantRev {
				return fmt.Errorf("vcs.revision=%q, want %q", rev, expected.revision)
			}
		} else if len(wantRev) < 7 || (!strings.HasPrefix(gotRev, wantRev) && !strings.HasPrefix(wantRev, gotRev)) {
			return fmt.Errorf("vcs.revision=%q, want %q", rev, expected.revision)
		}
	}

	if expected.when != "" {
		want, err := time.Parse(time.RFC3339, expected.when)
		if err != nil {
			return fmt.Errorf("invalid expected commit time: %w", err)
		}
		got, err := time.Parse(time.RFC3339, settings["vcs.time"])
		if err != nil || !got.Equal(want) {
			return fmt.Errorf("vcs.time=%q, want %q", settings["vcs.time"], expected.when)
		}
	}
	return nil
}
