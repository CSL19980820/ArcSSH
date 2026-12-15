// Command releaseprep verifies release preconditions and atomically bumps
// ArcSSH's three version files (VERSION, wails.json, frontend/package.json)
// with read-back verification and automatic rollback on failure. It never
// commits, tags, or pushes.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const (
	versionFile     = "VERSION"
	wailsFile       = "wails.json"
	frontendPkgFile = "frontend/package.json"
	changelogFile   = "CHANGELOG.md"
	notesDir        = "docs/releases"
)

var (
	versionPattern = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)
	stableTag      = regexp.MustCompile(`^v[0-9]+\.[0-9]+\.[0-9]+$`)
	wailsVerLine   = regexp.MustCompile(`(?m)("productVersion"\s*:\s*)"([^"]*)"`)
	pkgVerLine     = regexp.MustCompile(`(?m)^(\s*"version"\s*:\s*)"([^"]*)"`)
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "releaseprep:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("releaseprep", flag.ContinueOnError)
	version := flags.String("version", "", "target release version without v (e.g. 0.13.0)")
	root := flags.String("root", ".", "ArcSSH repository root")
	allowCI := flags.Bool("allow-ci-pending", false, "allow queued/in-progress CI runs on HEAD (failure still blocks)")
	dryRun := flags.Bool("dry-run", false, "validate all checks and print planned bump without writing")
	if err := flags.Parse(args); err != nil {
		return err
	}
	ver := strings.TrimPrefix(strings.TrimSpace(*version), "v")
	if ver == "" || flags.NArg() != 0 {
		return errors.New("usage: releaseprep -version X.Y.Z [-root DIR] [-allow-ci-pending] [-dry-run]")
	}
	if !versionPattern.MatchString(ver) {
		return fmt.Errorf("%q is not a semantic X.Y.Z version", *version)
	}
	absRoot, err := filepath.Abs(*root)
	if err != nil {
		return err
	}
	return prepare(newDeps(absRoot), options{version: ver, allowCIPending: *allowCI, dryRun: *dryRun}, out)
}

type options struct {
	version        string
	allowCIPending bool
	dryRun         bool
}

type deps struct {
	git   func(args ...string) (string, error)
	gh    func(args ...string) (string, error)
	read  func(file string) ([]byte, error)
	write func(file string, body []byte) error
}

func newDeps(root string) deps {
	runCmd := func(bin string) func(args ...string) (string, error) {
		return func(args ...string) (string, error) {
			cmd := exec.Command(bin, args...)
			cmd.Dir = root
			var stdout, stderr bytes.Buffer
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			if err := cmd.Run(); err != nil {
				msg := strings.TrimSpace(stderr.String())
				if msg == "" {
					msg = err.Error()
				}
				return strings.TrimSpace(stdout.String()), fmt.Errorf("%s %s: %s", bin, strings.Join(args, " "), msg)
			}
			return strings.TrimSpace(stdout.String()), nil
		}
	}
	return deps{
		git:  runCmd("git"),
		gh:   runCmd("gh"),
		read: func(file string) ([]byte, error) { return os.ReadFile(filepath.Join(root, file)) },
		write: func(file string, body []byte) error {
			return os.WriteFile(filepath.Join(root, file), body, 0o644)
		},
	}
}

type releaseItem struct {
	Tag        string `json:"tagName"`
	Draft      bool   `json:"isDraft"`
	Prerelease bool   `json:"isPrerelease"`
}

type ciRun struct {
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
	URL        string `json:"url"`
}

func prepare(d deps, o options, out io.Writer) error {
	tag := "v" + o.version
	fmt.Fprintf(out, "== preflight for %s\n", tag)

	branch, err := d.git("branch", "--show-current")
	if err != nil {
		return err
	}
	if branch != "main" && branch != "master" {
		return fmt.Errorf("releases must be prepared on main or master, not %q", branch)
	}

	allowed := []string{
		changelogFile,
		filepath.ToSlash(filepath.Join(notesDir, o.version+".md")),
		filepath.ToSlash(filepath.Join(notesDir, o.version+".en.md")),
	}
	status, err := d.git("status", "--porcelain")
	if err != nil {
		return err
	}
	if dirty := dirtyExcept(status, allowed); dirty != "" {
		return fmt.Errorf("working tree is not clean (%s); commit or revert unrelated changes first", dirty)
	}

	if _, err := d.git("fetch", "-q", "origin", branch); err != nil {
		return err
	}
	head, err := d.git("rev-parse", "HEAD")
	if err != nil {
		return err
	}
	remote, err := d.git("rev-parse", "origin/"+branch)
	if err != nil {
		return err
	}
	if head != remote {
		return fmt.Errorf("HEAD %s differs from origin/%s %s; fast-forward first", short(head), branch, short(remote))
	}
	fmt.Fprintf(out, "  clean %s at %s\n", branch, short(head))

	// Check current versions across VERSION, wails.json, and frontend/package.json.
	verRaw, err := d.read(versionFile)
	if err != nil {
		return err
	}
	wailsRaw, err := d.read(wailsFile)
	if err != nil {
		return err
	}
	pkgRaw, err := d.read(frontendPkgFile)
	if err != nil {
		return err
	}

	verCur := strings.TrimPrefix(strings.TrimSpace(string(verRaw)), "v")
	wailsCur, err := parseWailsVersion(wailsRaw)
	if err != nil {
		return err
	}
	pkgCur, err := parseFrontendPkgVersion(pkgRaw)
	if err != nil {
		return err
	}
	if verCur == "" || verCur != wailsCur || verCur != pkgCur {
		return fmt.Errorf("version mismatch across files: %s=%q, %s=%q, %s=%q",
			versionFile, verCur, wailsFile, wailsCur, frontendPkgFile, pkgCur)
	}

	previous, err := previousRelease(d)
	if err != nil {
		return err
	}
	if previous != "" && compareVersions(o.version, previous) <= 0 {
		return fmt.Errorf("%s is not strictly greater than previous release v%s", o.version, previous)
	}
	if compareVersions(o.version, verCur) <= 0 {
		return fmt.Errorf("%s is not strictly greater than current repository version %s", o.version, verCur)
	}
	if previous != "" {
		fmt.Fprintf(out, "  version bump %s -> %s (previous release v%s)\n", verCur, o.version, previous)
	} else {
		fmt.Fprintf(out, "  version bump %s -> %s (no previous GitHub release)\n", verCur, o.version)
	}

	// Ensure target tag does not exist locally or remotely.
	if _, err := d.git("rev-parse", "--verify", "refs/tags/"+tag); err == nil {
		return fmt.Errorf("tag %s already exists locally", tag)
	}
	remoteTag, err := d.git("ls-remote", "--tags", "origin", "refs/tags/"+tag)
	if err != nil {
		return err
	}
	if remoteTag != "" {
		return fmt.Errorf("tag %s already exists on origin", tag)
	}

	// Verify CHANGELOG.md contains a non-empty section for the target version.
	changelogRaw, err := d.read(changelogFile)
	if err != nil {
		return fmt.Errorf("reading %s: %w", changelogFile, err)
	}
	section, err := extractChangelogSection(string(changelogRaw), o.version)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "  CHANGELOG.md section [%s] verified (%d bytes)\n", o.version, len(section))

	if err := checkHeadCI(d, head, o.allowCIPending, out); err != nil {
		return err
	}

	return bumpAtomic(d, o, verRaw, wailsRaw, pkgRaw, out)
}

func checkHeadCI(d deps, head string, allowPending bool, out io.Writer) error {
	raw, err := d.gh("run", "list", "--workflow", "ci.yml", "--commit", head, "--limit", "1", "--json", "status,conclusion,url")
	if err != nil {
		return err
	}
	var runs []ciRun
	if err := json.Unmarshal([]byte(raw), &runs); err != nil {
		return fmt.Errorf("parse CI runs: %w", err)
	}
	if len(runs) == 0 {
		if allowPending {
			fmt.Fprintln(out, "  warning: no CI run found for HEAD yet; continuing due to -allow-ci-pending")
			return nil
		}
		return fmt.Errorf("no ci.yml run found for %s yet; wait for CI or pass -allow-ci-pending", short(head))
	}
	r := runs[0]
	switch {
	case r.Status != "completed":
		if allowPending {
			fmt.Fprintf(out, "  warning: CI for %s is %s; continuing due to -allow-ci-pending\n", short(head), r.Status)
			return nil
		}
		return fmt.Errorf("CI for %s is %s (%s); wait or pass -allow-ci-pending", short(head), r.Status, r.URL)
	case r.Conclusion != "success":
		return fmt.Errorf("CI for %s concluded %q (%s)", short(head), r.Conclusion, r.URL)
	}
	fmt.Fprintf(out, "  CI for %s passed\n", short(head))
	return nil
}

func previousRelease(d deps) (string, error) {
	raw, err := d.gh("release", "list", "--limit", "50", "--json", "tagName,isDraft,isPrerelease")
	if err != nil {
		return "", err
	}
	var releases []releaseItem
	if err := json.Unmarshal([]byte(raw), &releases); err != nil {
		return "", fmt.Errorf("parse release list: %w", err)
	}
	best := ""
	for _, item := range releases {
		if item.Draft || item.Prerelease || !stableTag.MatchString(item.Tag) {
			continue
		}
		v := strings.TrimPrefix(item.Tag, "v")
		if best == "" || compareVersions(v, best) > 0 {
			best = v
		}
	}
	return best, nil
}

func parseWailsVersion(raw []byte) (string, error) {
	var doc struct {
		Info struct {
			ProductVersion string `json:"productVersion"`
		} `json:"info"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", fmt.Errorf("parse %s: %w", wailsFile, err)
	}
	if strings.TrimSpace(doc.Info.ProductVersion) == "" {
		return "", fmt.Errorf("%s missing info.productVersion", wailsFile)
	}
	return strings.TrimSpace(doc.Info.ProductVersion), nil
}

func parseFrontendPkgVersion(raw []byte) (string, error) {
	var doc struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", fmt.Errorf("parse %s: %w", frontendPkgFile, err)
	}
	if strings.TrimSpace(doc.Version) == "" {
		return "", fmt.Errorf("%s missing version", frontendPkgFile)
	}
	return strings.TrimSpace(doc.Version), nil
}

func setWailsVersion(raw []byte, target string) ([]byte, error) {
	matches := wailsVerLine.FindAllIndex(raw, -1)
	if len(matches) != 1 {
		return nil, fmt.Errorf("%s must contain exactly one productVersion line, found %d", wailsFile, len(matches))
	}
	next := wailsVerLine.ReplaceAll(raw, []byte(`${1}"`+target+`"`))
	got, err := parseWailsVersion(next)
	if err != nil || got != target {
		return nil, fmt.Errorf("failed to validate updated %s: %v", wailsFile, err)
	}
	return next, nil
}

func setFrontendPkgVersion(raw []byte, target string) ([]byte, error) {
	matches := pkgVerLine.FindAllIndex(raw, -1)
	if len(matches) != 1 {
		return nil, fmt.Errorf("%s must contain exactly one top-level version line, found %d", frontendPkgFile, len(matches))
	}
	next := pkgVerLine.ReplaceAll(raw, []byte(`${1}"`+target+`"`))
	got, err := parseFrontendPkgVersion(next)
	if err != nil || got != target {
		return nil, fmt.Errorf("failed to validate updated %s: %v", frontendPkgFile, err)
	}
	return next, nil
}

func extractChangelogSection(body, version string) (string, error) {
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	headerRe := regexp.MustCompile(`^##\s+\[` + regexp.QuoteMeta(version) + `\](?:\s|$)`)
	nextRe := regexp.MustCompile(`^##\s+\[`)
	found := false
	var content []string
	for _, line := range lines {
		if !found {
			if headerRe.MatchString(line) {
				found = true
			}
			continue
		}
		if nextRe.MatchString(line) {
			break
		}
		if strings.TrimSpace(line) != "" {
			content = append(content, line)
		}
	}
	if !found {
		return "", fmt.Errorf("%s is missing section heading `## [%s]`", changelogFile, version)
	}
	joined := strings.TrimSpace(strings.Join(content, "\n"))
	if joined == "" {
		return "", fmt.Errorf("%s section `## [%s]` has empty content", changelogFile, version)
	}
	return joined, nil
}

func bumpAtomic(d deps, o options, verRaw, wailsRaw, pkgRaw []byte, out io.Writer) error {
	nextVer := []byte(o.version)
	if bytes.HasSuffix(verRaw, []byte("\n")) {
		nextVer = []byte(o.version + "\n")
	}
	nextWails, err := setWailsVersion(wailsRaw, o.version)
	if err != nil {
		return err
	}
	nextPkg, err := setFrontendPkgVersion(pkgRaw, o.version)
	if err != nil {
		return err
	}

	if o.dryRun {
		fmt.Fprintf(out, "\n== dry run: would update %s, %s, %s to %s (no files written)\n",
			versionFile, wailsFile, frontendPkgFile, o.version)
		return nil
	}

	targets := []struct {
		file     string
		original []byte
		updated  []byte
	}{
		{versionFile, verRaw, nextVer},
		{wailsFile, wailsRaw, nextWails},
		{frontendPkgFile, pkgRaw, nextPkg},
	}

	rollback := func(count int) {
		for i := count - 1; i >= 0; i-- {
			_ = d.write(targets[i].file, targets[i].original)
		}
	}

	for i, item := range targets {
		if err := d.write(item.file, item.updated); err != nil {
			rollback(i)
			return fmt.Errorf("write %s failed (rolled back): %w", item.file, err)
		}
	}

	// Read-back verification across all three files; rollback everything on any discrepancy.
	for _, item := range targets {
		got, err := d.read(item.file)
		if err != nil || !bytes.Equal(got, item.updated) {
			rollback(len(targets))
			return fmt.Errorf("read-back verification failed for %s (all version files rolled back)", item.file)
		}
	}

	fmt.Fprintf(out, "\n== updated to %s\n  %s\n  %s\n  %s\n", o.version, versionFile, wailsFile, frontendPkgFile)
	fmt.Fprintf(out, "next: inspect `git diff`, commit, create tag v%s, and push.\n", o.version)
	return nil
}

func compareVersions(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		var x, y int
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x < y {
			return -1
		}
		if x > y {
			return 1
		}
	}
	return 0
}

func dirtyExcept(status string, allowed []string) string {
	for _, rawLine := range strings.Split(status, "\n") {
		line := strings.TrimRight(rawLine, "\r\n")
		if strings.TrimSpace(line) == "" {
			continue
		}
		pathPart := line
		if len(line) > 3 {
			pathPart = strings.TrimSpace(line[3:])
		}
		if idx := strings.LastIndex(pathPart, " -> "); idx >= 0 {
			pathPart = strings.TrimSpace(pathPart[idx+4:])
		}
		pathPart = filepath.ToSlash(strings.Trim(pathPart, `"`))
		keep := false
		for _, okPath := range allowed {
			if pathPart == okPath {
				keep = true
				break
			}
		}
		if !keep {
			return strings.TrimSpace(line)
		}
	}
	return ""
}

func short(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}
