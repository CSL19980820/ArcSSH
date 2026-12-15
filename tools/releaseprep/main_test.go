package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	headSHA = "0123456789abcdef0123456789abcdef01234567"
)

type fakeRepo struct {
	git     map[string]string
	gitErr  map[string]error
	gh      map[string]string
	ghErr   map[string]error
	files   map[string]string
	writes  map[string]string
	failOn  string
	corrupt string
}

func newFakeRepo() *fakeRepo {
	return &fakeRepo{
		git:    map[string]string{},
		gitErr: map[string]error{},
		gh:     map[string]string{},
		ghErr:  map[string]error{},
		files:  map[string]string{},
		writes: map[string]string{},
	}
}

func (f *fakeRepo) deps() deps {
	lookup := func(table map[string]string, errs map[string]error) func(args ...string) (string, error) {
		return func(args ...string) (string, error) {
			key := strings.Join(args, " ")
			if err := errs[key]; err != nil {
				return "", err
			}
			val, ok := table[key]
			if !ok {
				return "", fmt.Errorf("unexpected call: %s", key)
			}
			return val, nil
		}
	}
	return deps{
		git: lookup(f.git, f.gitErr),
		gh:  lookup(f.gh, f.ghErr),
		read: func(file string) ([]byte, error) {
			v, ok := f.files[file]
			if !ok {
				return nil, errors.New("file not found")
			}
			return []byte(v), nil
		},
		write: func(file string, body []byte) error {
			if f.failOn == file {
				return errors.New("simulated write failure")
			}
			text := string(body)
			if f.corrupt == file && strings.Contains(text, "0.13.0") {
				text = strings.ReplaceAll(text, "0.13.0", "0.0.0")
			}
			f.files[file] = text
			f.writes[file] = text
			return nil
		},
	}
}

func (f *fakeRepo) standard() {
	f.git["branch --show-current"] = "master"
	f.git["status --porcelain"] = " M CHANGELOG.md"
	f.git["fetch -q origin master"] = ""
	f.git["rev-parse HEAD"] = headSHA
	f.git["rev-parse origin/master"] = headSHA
	f.gitErr["rev-parse --verify refs/tags/v0.13.0"] = errors.New("missing")
	f.git["ls-remote --tags origin refs/tags/v0.13.0"] = ""
	f.gh["release list --limit 50 --json tagName,isDraft,isPrerelease"] = `[{"tagName":"v0.12.0","isDraft":false,"isPrerelease":false},{"tagName":"v0.13.0","isDraft":true,"isPrerelease":false}]`
	f.gh["run list --workflow ci.yml --commit "+headSHA+" --limit 1 --json status,conclusion,url"] = `[{"status":"completed","conclusion":"success","url":"https://example.test/run/1"}]`

	f.files[versionFile] = "0.12.0"
	f.files[wailsFile] = "{\n  \"name\": \"ArcSSH\",\n  \"info\": {\n    \"productVersion\": \"0.12.0\"\n  }\n}\n"
	f.files[frontendPkgFile] = "{\n  \"name\": \"arcssh-ui\",\n  \"version\": \"0.12.0\",\n  \"private\": true\n}\n"
	f.files[changelogFile] = "# Changelog\n\n## [0.13.0] - 2026-12-20\n\n### Added\n- Release automation.\n\n## [0.12.0] - 2026-12-15\n- Prev.\n"
}

func TestPrepareBumpsAllThreeVersionFilesAtomically(t *testing.T) {
	repo := newFakeRepo()
	repo.standard()
	var out bytes.Buffer
	if err := prepare(repo.deps(), options{version: "0.13.0"}, &out); err != nil {
		t.Fatal(err)
	}
	if repo.files[versionFile] != "0.13.0" {
		t.Fatalf("VERSION = %q", repo.files[versionFile])
	}
	if got, _ := parseWailsVersion([]byte(repo.files[wailsFile])); got != "0.13.0" {
		t.Fatalf("wails.json version = %q", got)
	}
	if got, _ := parseFrontendPkgVersion([]byte(repo.files[frontendPkgFile])); got != "0.13.0" {
		t.Fatalf("frontend/package.json version = %q", got)
	}
	if !strings.Contains(out.String(), "updated to 0.13.0") {
		t.Fatalf("unexpected output: %s", out.String())
	}
}

func TestPrepareBlocksInvalidStates(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*fakeRepo, *options)
		want   string
	}{
		{
			name:   "wrong branch",
			mutate: func(r *fakeRepo, o *options) { r.git["branch --show-current"] = "feat/x" },
			want:   "main or master",
		},
		{
			name:   "dirty unrelated file",
			mutate: func(r *fakeRepo, o *options) { r.git["status --porcelain"] = " M CHANGELOG.md\n?? scratch.txt" },
			want:   "not clean",
		},
		{
			name:   "version mismatch across files",
			mutate: func(r *fakeRepo, o *options) { r.files[frontendPkgFile] = "{\n  \"version\": \"0.11.0\"\n}\n" },
			want:   "version mismatch",
		},
		{
			name:   "version not strictly greater than previous",
			mutate: func(r *fakeRepo, o *options) { o.version = "0.12.0" },
			want:   "strictly greater",
		},
		{
			name: "missing changelog heading",
			mutate: func(r *fakeRepo, o *options) {
				r.files[changelogFile] = "# Changelog\n\n## [0.12.0]\n- Old\n"
			},
			want: "missing section heading",
		},
		{
			name: "empty changelog section",
			mutate: func(r *fakeRepo, o *options) {
				r.files[changelogFile] = "# Changelog\n\n## [0.13.0] - 2026-12-20\n\n## [0.12.0]\n- Old\n"
			},
			want: "empty content",
		},
		{
			name: "CI failed",
			mutate: func(r *fakeRepo, o *options) {
				r.gh["run list --workflow ci.yml --commit "+headSHA+" --limit 1 --json status,conclusion,url"] = `[{"status":"completed","conclusion":"failure","url":"https://example.test/2"}]`
			},
			want: `concluded "failure"`,
		},
		{
			name: "CI pending blocked by default",
			mutate: func(r *fakeRepo, o *options) {
				r.gh["run list --workflow ci.yml --commit "+headSHA+" --limit 1 --json status,conclusion,url"] = `[{"status":"in_progress","conclusion":"","url":"https://example.test/3"}]`
			},
			want: "in_progress",
		},
		{
			name: "CI pending allowed with flag",
			mutate: func(r *fakeRepo, o *options) {
				r.gh["run list --workflow ci.yml --commit "+headSHA+" --limit 1 --json status,conclusion,url"] = `[{"status":"in_progress","conclusion":"","url":"https://example.test/3"}]`
				o.allowCIPending = true
			},
			want: "",
		},
		{
			name: "tag exists remotely",
			mutate: func(r *fakeRepo, o *options) {
				r.git["ls-remote --tags origin refs/tags/v0.13.0"] = "abc\trefs/tags/v0.13.0"
			},
			want: "already exists on origin",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo := newFakeRepo()
			repo.standard()
			opts := options{version: "0.13.0"}
			tc.mutate(repo, &opts)
			var out bytes.Buffer
			err := prepare(repo.deps(), opts, &out)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want substring %q", err, tc.want)
			}
			if len(repo.writes) != 0 {
				t.Fatalf("blocked preflight wrote files: %v", repo.writes)
			}
		})
	}
}

func TestAtomicRollbackOnWriteOrReadbackFailure(t *testing.T) {
	for _, mode := range []string{"write-fail", "readback-mismatch"} {
		t.Run(mode, func(t *testing.T) {
			repo := newFakeRepo()
			repo.standard()
			origVer := repo.files[versionFile]
			origWails := repo.files[wailsFile]
			origPkg := repo.files[frontendPkgFile]

			if mode == "write-fail" {
				repo.failOn = frontendPkgFile
			} else {
				repo.corrupt = wailsFile
			}

			var out bytes.Buffer
			err := prepare(repo.deps(), options{version: "0.13.0"}, &out)
			if err == nil {
				t.Fatal("expected atomic bump error")
			}
			if repo.files[versionFile] != origVer || repo.files[wailsFile] != origWails || repo.files[frontendPkgFile] != origPkg {
				t.Fatalf("rollback incomplete: ver=%q wails=%q pkg=%q",
					repo.files[versionFile], repo.files[wailsFile], repo.files[frontendPkgFile])
			}
		})
	}

	// Real disk dry-run + atomic write check.
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "frontend"), 0o755)
	_ = os.WriteFile(filepath.Join(root, versionFile), []byte("0.12.0"), 0o644)
	_ = os.WriteFile(filepath.Join(root, wailsFile), []byte("{\n  \"info\": {\n    \"productVersion\": \"0.12.0\"\n  }\n}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(root, frontendPkgFile), []byte("{\n  \"version\": \"0.12.0\"\n}\n"), 0o644)
	d := newDeps(root)
	v, _ := d.read(versionFile)
	w, _ := d.read(wailsFile)
	p, _ := d.read(frontendPkgFile)
	var out bytes.Buffer
	if err := bumpAtomic(d, options{version: "0.13.0", dryRun: true}, v, w, p, &out); err != nil {
		t.Fatal(err)
	}
	vAfter, _ := d.read(versionFile)
	if string(vAfter) != "0.12.0" {
		t.Fatalf("dry-run modified disk file: %q", vAfter)
	}
}
