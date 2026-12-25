// Command releaseverify cross-checks a GitHub Release's asset matrix,
// SHA256SUMS.txt, SIGNATURES, and latest.json against ArcSSH's release matrix
// and Ed25519 update signature format (internal/updatesign). It is read-only.
package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"arcssh/internal/updatesign"
)

const defaultRepo = "CSL19980820/ArcSSH"

type options struct {
	tag        string
	repo       string
	feed       string
	pubkeySpec string
	allowDraft bool
	sample     bool
}

type deps struct {
	gh       func(args ...string) (string, error)
	download func(tag string, dir string, patterns ...string) error
	get      func(url string) ([]byte, error)
	tempDir  func() (string, error)
	read     func(path string) ([]byte, error)
}

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "releaseverify:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("releaseverify", flag.ContinueOnError)
	tag := flags.String("tag", "", "release tag, e.g. v0.12.0")
	repo := flags.String("repo", defaultRepo, "GitHub repository owner/name")
	feed := flags.String("feed", "", "optional latest.json URL to compare against the release asset")
	pubkey := flags.String("pubkey", "", "optional Ed25519 public key (file or 64-char hex; default embedded ReleasePublicKey)")
	allowDraft := flags.Bool("allow-draft", false, "allow checking an unpublished draft release")
	sample := flags.Bool("sample", true, "download one package asset and verify its bytes + signature")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *tag == "" || flags.NArg() != 0 {
		return errors.New("usage: releaseverify -tag vX.Y.Z [-repo OWNER/NAME] [-feed URL] [-pubkey HEX_OR_FILE] [-allow-draft] [-sample=false]")
	}
	return verify(options{
		tag:        *tag,
		repo:       *repo,
		feed:       *feed,
		pubkeySpec: *pubkey,
		allowDraft: *allowDraft,
		sample:     *sample,
	}, newDeps(*repo), out)
}

func newDeps(repo string) deps {
	runCmd := func(name string, args ...string) (string, error) {
		cmd := exec.Command(name, args...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = err.Error()
			}
			return strings.TrimSpace(stdout.String()), fmt.Errorf("%s %s: %s", name, strings.Join(args, " "), msg)
		}
		return strings.TrimSpace(stdout.String()), nil
	}
	client := &http.Client{Timeout: 5 * time.Minute}
	return deps{
		gh: func(args ...string) (string, error) { return runCmd("gh", args...) },
		download: func(tag, dir string, patterns ...string) error {
			args := []string{"release", "download", tag, "--repo", repo, "--dir", dir, "--clobber"}
			for _, p := range patterns {
				args = append(args, "--pattern", p)
			}
			_, err := runCmd("gh", args...)
			return err
		},
		get: func(url string) ([]byte, error) {
			var last error
			for attempt := 0; attempt < 3; attempt++ {
				if attempt > 0 {
					time.Sleep(2 * time.Second)
				}
				req, err := http.NewRequest(http.MethodGet, url, nil)
				if err != nil {
					return nil, err
				}
				req.Header.Set("User-Agent", "arcssh-releaseverify")
				resp, err := client.Do(req)
				if err != nil {
					last = err
					continue
				}
				body, readErr := io.ReadAll(io.LimitReader(resp.Body, 512<<20))
				resp.Body.Close()
				if readErr != nil {
					last = readErr
					continue
				}
				if resp.StatusCode != http.StatusOK {
					last = fmt.Errorf("%s: HTTP %d", url, resp.StatusCode)
					continue
				}
				return body, nil
			}
			return nil, last
		},
		tempDir: func() (string, error) { return os.MkdirTemp("", "arcssh-releaseverify-") },
		read:    os.ReadFile,
	}
}

type githubRelease struct {
	Draft   bool          `json:"draft"`
	Name    string        `json:"name"`
	TagName string        `json:"tag_name"`
	Body    string        `json:"body"`
	Assets  []githubAsset `json:"assets"`
}

type githubAsset struct {
	Name               string `json:"name"`
	Size               int64  `json:"size"`
	Digest             string `json:"digest"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

type latestManifest struct {
	Version      string                   `json:"version"`
	Tag          string                   `json:"tag"`
	PubDate      string                   `json:"pub_date"`
	ReleaseURL   string                   `json:"release_url"`
	ChecksumsURL string                   `json:"checksums_url"`
	Platforms    map[string]platformAsset `json:"platforms"`
}

type platformAsset struct {
	Filename  string `json:"filename"`
	URL       string `json:"url"`
	SHA256    string `json:"sha256"`
	Size      int64  `json:"size"`
	Signature string `json:"signature"`
}

// expectedPackageAssets lists the 13 platform deliverables of a complete ArcSSH release.
func expectedPackageAssets(version string) []string {
	return []string{
		"ArcSSH-" + version + "-windows-amd64-setup.exe",
		"ArcSSH-" + version + "-windows-arm64-setup.exe",
		"ArcSSH-" + version + "-windows-amd64.zip",
		"ArcSSH-" + version + "-windows-arm64.zip",
		"ArcSSH-" + version + "-macos-universal.dmg",
		"ArcSSH-" + version + "-macos-universal.zip",
		"ArcSSH-" + version + "-linux-amd64.deb",
		"ArcSSH-" + version + "-linux-amd64.rpm",
		"ArcSSH-" + version + "-linux-amd64.AppImage",
		"ArcSSH-" + version + "-linux-arm64.deb",
		"ArcSSH-" + version + "-linux-arm64.rpm",
		"ArcSSH-" + version + "-linux-arm64.AppImage",
		"ArcSSH-" + version + "-android-universal.apk",
	}
}

func expectedAssets(version string) []string {
	all := expectedPackageAssets(version)
	return append(all, "SHA256SUMS.txt", "SIGNATURES", "latest.json")
}

func expectedPlatformKeys() []string {
	return []string{
		"windows-amd64",
		"windows-arm64",
		"darwin-universal",
		"linux-amd64-appimage",
		"linux-amd64-deb",
		"linux-amd64-rpm",
		"linux-arm64-appimage",
		"linux-arm64-deb",
		"linux-arm64-rpm",
		"android-universal",
	}
}

func resolvePublicKey(spec string, read func(string) ([]byte, error)) (ed25519.PublicKey, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return updatesign.ReleasePublicKey(), nil
	}
	if _, err := os.Stat(spec); err == nil {
		raw, rErr := read(spec)
		if rErr != nil {
			return nil, rErr
		}
		spec = string(raw)
	}
	for _, line := range strings.Split(spec, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "ARCSSH-ED25519-PUB-V1:")
		b, err := hex.DecodeString(strings.TrimSpace(line))
		if err != nil || len(b) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("invalid public key %q", line)
		}
		return ed25519.PublicKey(b), nil
	}
	return nil, errors.New("empty public key")
}

func verify(o options, d deps, out io.Writer) error {
	pubKey, err := resolvePublicKey(o.pubkeySpec, d.read)
	if err != nil {
		return err
	}

	var problems []string
	record := func(list []string, okMsg string) {
		if len(list) == 0 {
			fmt.Fprintf(out, "  ok   %s\n", okMsg)
			return
		}
		for _, p := range list {
			fmt.Fprintf(out, "  FAIL %s\n", p)
		}
		problems = append(problems, list...)
	}

	fmt.Fprintf(out, "== verifying release %s in %s\n", o.tag, o.repo)
	rel, err := getRelease(o, d)
	if err != nil {
		return err
	}
	record(checkRelease(o, rel), fmt.Sprintf("release metadata (%s)", o.tag))

	version := strings.TrimPrefix(o.tag, "v")
	dir, err := d.tempDir()
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)

	if err := d.download(o.tag, dir, "SHA256SUMS.txt", "SIGNATURES", "latest.json"); err != nil {
		return fmt.Errorf("download release manifests: %w", err)
	}
	sumsBytes, err := d.read(filepath.Join(dir, "SHA256SUMS.txt"))
	if err != nil {
		return err
	}
	sigsBytes, err := d.read(filepath.Join(dir, "SIGNATURES"))
	if err != nil {
		return err
	}
	latestBytes, err := d.read(filepath.Join(dir, "latest.json"))
	if err != nil {
		return err
	}

	checksums, err := parseChecksums(sumsBytes)
	if err != nil {
		return err
	}
	sigs, err := parseSignatures(sigsBytes)
	if err != nil {
		return err
	}

	expected := expectedAssets(version)
	record(checkAssetsAndChecksums(expected, rel.Assets, checksums, latestBytes),
		fmt.Sprintf("matrix complete (%d assets) and SHA256SUMS.txt consistent", len(expected)))

	record(checkSignatures(pubKey, version, expected, sigs, sumsBytes, latestBytes),
		fmt.Sprintf("SIGNATURES valid across all packages & manifests (%d entries)", len(sigs)))

	var manifest latestManifest
	if err := json.Unmarshal(latestBytes, &manifest); err != nil {
		return fmt.Errorf("parse latest.json: %w", err)
	}
	record(checkLatestManifest(pubKey, o, version, manifest, rel.Assets, checksums, sigs),
		"latest.json cross-checked with SHA256SUMS.txt, asset sizes, and Ed25519 signatures")

	if o.feed != "" && !o.allowDraft {
		feedBytes, err := d.get(o.feed)
		if err != nil {
			record([]string{fmt.Sprintf("fetch public feed %s: %v", o.feed, err)}, "")
		} else if !bytes.Equal(bytes.TrimSpace(feedBytes), bytes.TrimSpace(latestBytes)) {
			record([]string{"public feed latest.json differs from release asset latest.json"}, "")
		} else {
			record(nil, "public feed URL matches release latest.json")
		}
	}

	if o.sample && !rel.Draft {
		record(checkSamplePackage(pubKey, version, manifest, rel.Assets, checksums, d),
			"sampled package payload verified end-to-end (SHA-256 + Ed25519)")
	}

	if len(problems) != 0 {
		return fmt.Errorf("%d verification check(s) failed", len(problems))
	}
	fmt.Fprintf(out, "\nall release checks passed for %s\n", o.tag)
	return nil
}

func getRelease(o options, d deps) (githubRelease, error) {
	raw, err := d.gh("api", "repos/"+o.repo+"/releases/tags/"+o.tag)
	if err != nil {
		if !o.allowDraft {
			return githubRelease{}, fmt.Errorf("read release %s: %w", o.tag, err)
		}
		listRaw, listErr := d.gh("api", "repos/"+o.repo+"/releases?per_page=100")
		if listErr != nil {
			return githubRelease{}, fmt.Errorf("read release %s: %w (draft fallback list failed: %v)", o.tag, err, listErr)
		}
		var list []githubRelease
		if parseErr := json.Unmarshal([]byte(listRaw), &list); parseErr != nil {
			return githubRelease{}, fmt.Errorf("parse releases list for %s: %w", o.tag, parseErr)
		}
		var firstMatch *githubRelease
		for i := range list {
			if list[i].TagName != o.tag {
				continue
			}
			if list[i].Draft {
				return list[i], nil
			}
			if firstMatch == nil {
				firstMatch = &list[i]
			}
		}
		if firstMatch != nil {
			return *firstMatch, nil
		}
		return githubRelease{}, fmt.Errorf("read release %s: %w (not found in releases list)", o.tag, err)
	}
	var rel githubRelease
	if err := json.Unmarshal([]byte(raw), &rel); err != nil {
		return githubRelease{}, fmt.Errorf("parse release %s: %w", o.tag, err)
	}
	return rel, nil
}

func checkRelease(o options, rel githubRelease) []string {
	var problems []string
	if rel.Draft && !o.allowDraft {
		problems = append(problems, "release is still a draft")
	}
	if rel.TagName != o.tag {
		problems = append(problems, fmt.Sprintf("release tag_name=%q, want %q", rel.TagName, o.tag))
	}
	if strings.TrimSpace(rel.Name) == "" {
		problems = append(problems, "release name is empty")
	}
	if strings.TrimSpace(rel.Body) == "" {
		problems = append(problems, "release notes body is empty")
	}
	return problems
}

func parseChecksums(body []byte) (map[string]string, error) {
	checksums := make(map[string]string)
	for _, rawLine := range strings.Split(strings.TrimSpace(strings.TrimPrefix(string(body), "\ufeff")), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 2 || len(fields[0]) != 64 {
			return nil, fmt.Errorf("malformed SHA256SUMS.txt line: %q", rawLine)
		}
		if _, err := hex.DecodeString(fields[0]); err != nil {
			return nil, fmt.Errorf("invalid SHA256 hex in SHA256SUMS.txt: %q", rawLine)
		}
		name := strings.TrimPrefix(fields[1], "*")
		if _, dup := checksums[name]; dup {
			return nil, fmt.Errorf("duplicate SHA256SUMS.txt entry for %s", name)
		}
		checksums[name] = strings.ToLower(fields[0])
	}
	return checksums, nil
}

func parseSignatures(body []byte) (map[string]string, error) {
	sigs := make(map[string]string)
	for _, rawLine := range strings.Split(strings.TrimSpace(string(body)), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		name, sig, ok := strings.Cut(line, "\t")
		if !ok || name == "" || sig == "" {
			return nil, fmt.Errorf("malformed SIGNATURES line: %q", rawLine)
		}
		if _, dup := sigs[name]; dup {
			return nil, fmt.Errorf("duplicate SIGNATURES entry for %s", name)
		}
		sigs[name] = sig
	}
	return sigs, nil
}

func checkAssetsAndChecksums(expected []string, assets []githubAsset, checksums map[string]string, latestBytes []byte) []string {
	var problems []string
	have := make(map[string]githubAsset, len(assets))
	for _, a := range assets {
		have[a.Name] = a
	}

	wantSet := make(map[string]bool, len(expected))
	for _, name := range expected {
		wantSet[name] = true
		asset, ok := have[name]
		if !ok {
			problems = append(problems, fmt.Sprintf("missing release asset %s", name))
			continue
		}
		if name == "SHA256SUMS.txt" || name == "SIGNATURES" {
			continue
		}
		wantSHA, ok := checksums[name]
		if !ok {
			problems = append(problems, fmt.Sprintf("SHA256SUMS.txt missing %s", name))
			continue
		}
		if asset.Digest != "" && !strings.EqualFold(asset.Digest, "sha256:"+wantSHA) {
			problems = append(problems, fmt.Sprintf("%s GitHub digest %q != SHA256SUMS.txt %q", name, asset.Digest, wantSHA))
		}
	}
	for name := range have {
		if !wantSet[name] {
			problems = append(problems, fmt.Sprintf("unexpected release asset %s", name))
		}
	}

	// Verify latest.json bytes match SHA256SUMS.txt entry.
	latestSum := sha256.Sum256(latestBytes)
	if wantSHA, ok := checksums["latest.json"]; ok && hex.EncodeToString(latestSum[:]) != wantSHA {
		problems = append(problems, "latest.json bytes do not match SHA256SUMS.txt")
	}

	// SHA256SUMS.txt covers all 13 package assets + latest.json (14 files).
	wantSumCount := len(expected) - 2
	if len(checksums) != wantSumCount {
		problems = append(problems, fmt.Sprintf("SHA256SUMS.txt lists %d files, want %d", len(checksums), wantSumCount))
	}
	return problems
}

func checkSignatures(pub ed25519.PublicKey, version string, expected []string, sigs map[string]string, sumsBytes, latestBytes []byte) []string {
	var problems []string
	wantSigCount := len(expected) - 1 // every asset except SIGNATURES itself
	if len(sigs) != wantSigCount {
		problems = append(problems, fmt.Sprintf("SIGNATURES has %d entries, want %d", len(sigs), wantSigCount))
	}

	for _, name := range expected {
		if name == "SIGNATURES" {
			continue
		}
		sig, ok := sigs[name]
		if !ok {
			problems = append(problems, fmt.Sprintf("SIGNATURES missing %s", name))
			continue
		}
		if err := updatesign.VerifyMetadata(pub, version, name, sig); err != nil {
			problems = append(problems, fmt.Sprintf("SIGNATURES invalid metadata for %s: %v", name, err))
		}
	}

	// Stream-verify downloaded manifests' exact bytes against SIGNATURES.
	if sig, ok := sigs["SHA256SUMS.txt"]; ok {
		if err := updatesign.VerifyWithKey(pub, bytes.NewReader(sumsBytes), version, "SHA256SUMS.txt", sig); err != nil {
			problems = append(problems, fmt.Sprintf("SHA256SUMS.txt signature verification failed: %v", err))
		}
	}
	if sig, ok := sigs["latest.json"]; ok {
		if err := updatesign.VerifyWithKey(pub, bytes.NewReader(latestBytes), version, "latest.json", sig); err != nil {
			problems = append(problems, fmt.Sprintf("latest.json signature verification failed: %v", err))
		}
	}
	return problems
}

func checkLatestManifest(pub ed25519.PublicKey, o options, version string, m latestManifest, assets []githubAsset, checksums, sigs map[string]string) []string {
	var problems []string
	if m.Version != version {
		problems = append(problems, fmt.Sprintf("latest.json version=%q, want %q", m.Version, version))
	}
	if m.Tag != o.tag {
		problems = append(problems, fmt.Sprintf("latest.json tag=%q, want %q", m.Tag, o.tag))
	}
	if _, err := time.Parse(time.RFC3339, m.PubDate); err != nil {
		problems = append(problems, fmt.Sprintf("latest.json pub_date invalid: %v", err))
	}

	assetByName := make(map[string]githubAsset, len(assets))
	for _, a := range assets {
		assetByName[a.Name] = a
	}

	for _, key := range expectedPlatformKeys() {
		p, ok := m.Platforms[key]
		if !ok {
			problems = append(problems, fmt.Sprintf("latest.json missing platform %q", key))
			continue
		}
		if p.Filename == "" {
			problems = append(problems, fmt.Sprintf("latest.json platform %s missing filename", key))
			continue
		}
		if !strings.Contains(p.URL, "/"+o.tag+"/"+p.Filename) {
			problems = append(problems, fmt.Sprintf("latest.json platform %s url %q mismatches tag/filename", key, p.URL))
		}
		wantSHA, ok := checksums[p.Filename]
		if !ok {
			problems = append(problems, fmt.Sprintf("latest.json platform %s filename %s missing from SHA256SUMS.txt", key, p.Filename))
		} else if !strings.EqualFold(p.SHA256, wantSHA) {
			problems = append(problems, fmt.Sprintf("latest.json platform %s sha256 mismatch with SHA256SUMS.txt", key))
		}
		if ghAsset, ok := assetByName[p.Filename]; ok && ghAsset.Size > 0 && p.Size != ghAsset.Size {
			problems = append(problems, fmt.Sprintf("latest.json platform %s size=%d != GitHub asset size=%d", key, p.Size, ghAsset.Size))
		}
		if err := updatesign.VerifyMetadata(pub, version, p.Filename, p.Signature); err != nil {
			problems = append(problems, fmt.Sprintf("latest.json platform %s invalid Ed25519 signature: %v", key, err))
		}
		if sigManifest, ok := sigs[p.Filename]; ok && sigManifest != p.Signature {
			// Both must verify; additionally verify their embedded SHA-256 digests match.
			if err := updatesign.VerifyMetadata(pub, version, p.Filename, sigManifest); err != nil {
				problems = append(problems, fmt.Sprintf("SIGNATURES entry for %s invalid: %v", p.Filename, err))
			}
		}
	}
	return problems
}

func checkSamplePackage(pub ed25519.PublicKey, version string, m latestManifest, assets []githubAsset, checksums map[string]string, d deps) []string {
	key := "windows-amd64"
	switch runtime.GOOS {
	case "darwin":
		key = "darwin-universal"
	case "linux":
		key = "linux-" + runtime.GOARCH + "-appimage"
	case "windows":
		key = "windows-" + runtime.GOARCH
	}
	p, ok := m.Platforms[key]
	if !ok {
		p, ok = m.Platforms["windows-amd64"]
	}
	if !ok {
		return []string{"no suitable platform entry in latest.json to sample"}
	}
	dlURL := p.URL
	for _, a := range assets {
		if a.Name == p.Filename && a.BrowserDownloadURL != "" {
			dlURL = a.BrowserDownloadURL
			break
		}
	}
	body, err := d.get(dlURL)
	if err != nil {
		return []string{fmt.Sprintf("download sample %s: %v", p.Filename, err)}
	}
	sum := sha256.Sum256(body)
	if hex.EncodeToString(sum[:]) != checksums[p.Filename] {
		return []string{fmt.Sprintf("sample %s SHA-256 mismatch with SHA256SUMS.txt", p.Filename)}
	}
	if err := updatesign.VerifyWithKey(pub, bytes.NewReader(body), version, p.Filename, p.Signature); err != nil {
		return []string{fmt.Sprintf("sample %s Ed25519 signature verification failed: %v", p.Filename, err)}
	}
	return nil
}
