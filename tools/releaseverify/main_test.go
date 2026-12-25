package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"arcssh/internal/updatesign"
)

type releaseFixture struct {
	pub       ed25519.PublicKey
	priv      ed25519.PrivateKey
	version   string
	tag       string
	rel       githubRelease
	sumsText  []byte
	sigsText  []byte
	latestRaw []byte
	payloads  map[string][]byte
}

func makeFixture(t *testing.T, draft bool) *releaseFixture {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	const version = "0.12.0"
	const tag = "v0.12.0"
	now := time.Date(2026, 12, 15, 6, 0, 0, 0, time.UTC)

	payloads := make(map[string][]byte)
	sigs := make(map[string]string)
	sums := make(map[string]string)
	var assets []githubAsset

	for _, name := range expectedPackageAssets(version) {
		data := []byte("payload-for-" + name)
		payloads[name] = data
		h := sha256.Sum256(data)
		shaHex := hex.EncodeToString(h[:])
		sums[name] = shaHex

		sig, err := updatesign.Sign(priv, bytes.NewReader(data), version, name, now)
		if err != nil {
			t.Fatal(err)
		}
		sigs[name] = sig
		assets = append(assets, githubAsset{
			Name:               name,
			Size:               int64(len(data)),
			Digest:             "sha256:" + shaHex,
			BrowserDownloadURL: "https://github.com/" + defaultRepo + "/releases/download/" + tag + "/" + name,
		})
	}

	classify := func(name string) string {
		switch name {
		case "ArcSSH-" + version + "-windows-amd64.zip":
			return "windows-amd64"
		case "ArcSSH-" + version + "-windows-arm64.zip":
			return "windows-arm64"
		case "ArcSSH-" + version + "-macos-universal.zip":
			return "darwin-universal"
		case "ArcSSH-" + version + "-linux-amd64.AppImage":
			return "linux-amd64-appimage"
		case "ArcSSH-" + version + "-linux-amd64.deb":
			return "linux-amd64-deb"
		case "ArcSSH-" + version + "-linux-amd64.rpm":
			return "linux-amd64-rpm"
		case "ArcSSH-" + version + "-linux-arm64.AppImage":
			return "linux-arm64-appimage"
		case "ArcSSH-" + version + "-linux-arm64.deb":
			return "linux-arm64-deb"
		case "ArcSSH-" + version + "-linux-arm64.rpm":
			return "linux-arm64-rpm"
		case "ArcSSH-" + version + "-android-universal.apk":
			return "android-universal"
		default:
			return ""
		}
	}

	manifest := latestManifest{
		Version:      version,
		Tag:          tag,
		PubDate:      "2026-12-15T06:00:00Z",
		ReleaseURL:   "https://github.com/" + defaultRepo + "/releases/tag/" + tag,
		ChecksumsURL: "https://github.com/" + defaultRepo + "/releases/download/" + tag + "/SHA256SUMS.txt",
		Platforms:    make(map[string]platformAsset),
	}
	for _, name := range expectedPackageAssets(version) {
		if k := classify(name); k != "" {
			manifest.Platforms[k] = platformAsset{
				Filename:  name,
				URL:       "https://github.com/" + defaultRepo + "/releases/download/" + tag + "/" + name,
				SHA256:    sums[name],
				Size:      int64(len(payloads[name])),
				Signature: sigs[name],
			}
		}
	}
	latestRaw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	latestSum := sha256.Sum256(latestRaw)
	sums["latest.json"] = hex.EncodeToString(latestSum[:])
	sigs["latest.json"], err = updatesign.Sign(priv, bytes.NewReader(latestRaw), version, "latest.json", now)
	if err != nil {
		t.Fatal(err)
	}

	var sumsBuf strings.Builder
	for _, name := range append(expectedPackageAssets(version), "latest.json") {
		fmt.Fprintf(&sumsBuf, "%s  %s\n", sums[name], name)
	}
	sumsText := []byte(sumsBuf.String())
	sigs["SHA256SUMS.txt"], err = updatesign.Sign(priv, bytes.NewReader(sumsText), version, "SHA256SUMS.txt", now)
	if err != nil {
		t.Fatal(err)
	}

	var sigsBuf strings.Builder
	for _, name := range append(expectedPackageAssets(version), "latest.json", "SHA256SUMS.txt") {
		fmt.Fprintf(&sigsBuf, "%s\t%s\n", name, sigs[name])
	}
	sigsText := []byte(sigsBuf.String())

	assets = append(assets,
		githubAsset{Name: "SHA256SUMS.txt", Size: int64(len(sumsText))},
		githubAsset{Name: "SIGNATURES", Size: int64(len(sigsText))},
		githubAsset{Name: "latest.json", Size: int64(len(latestRaw)), Digest: "sha256:" + sums["latest.json"]},
	)

	return &releaseFixture{
		pub:       pub,
		priv:      priv,
		version:   version,
		tag:       tag,
		sumsText:  sumsText,
		sigsText:  sigsText,
		latestRaw: latestRaw,
		payloads:  payloads,
		rel: githubRelease{
			Draft:   draft,
			Name:    "ArcSSH " + tag,
			TagName: tag,
			Body:    "Release notes for " + tag,
			Assets:  assets,
		},
	}
}

func (rf *releaseFixture) deps(t *testing.T) deps {
	t.Helper()
	return deps{
		gh: func(args ...string) (string, error) {
			raw, _ := json.Marshal(rf.rel)
			return string(raw), nil
		},
		download: func(tag, dir string, patterns ...string) error {
			_ = os.WriteFile(filepath.Join(dir, "SHA256SUMS.txt"), rf.sumsText, 0o644)
			_ = os.WriteFile(filepath.Join(dir, "SIGNATURES"), rf.sigsText, 0o644)
			_ = os.WriteFile(filepath.Join(dir, "latest.json"), rf.latestRaw, 0o644)
			return nil
		},
		get: func(url string) ([]byte, error) {
			if strings.HasSuffix(url, "/latest.json") {
				return rf.latestRaw, nil
			}
			for name, body := range rf.payloads {
				if strings.HasSuffix(url, "/"+name) {
					return body, nil
				}
			}
			return nil, fmt.Errorf("not found: %s", url)
		},
		tempDir: func() (string, error) { return t.TempDir(), nil },
		read:    os.ReadFile,
	}
}

func TestVerifyCompleteSignedReleaseAndSample(t *testing.T) {
	rf := makeFixture(t, false)
	opts := options{
		tag:        rf.tag,
		repo:       defaultRepo,
		feed:       "https://github.com/" + defaultRepo + "/releases/download/" + rf.tag + "/latest.json",
		pubkeySpec: hex.EncodeToString(rf.pub),
		sample:     true,
	}
	var out bytes.Buffer
	if err := verify(opts, rf.deps(t), &out); err != nil {
		t.Fatalf("verify failed: %v\n%s", err, out.String())
	}
	if !strings.Contains(out.String(), "all release checks passed") {
		t.Fatalf("unexpected output:\n%s", out.String())
	}
}

func TestVerifyDraftHandlingAndTamperRejection(t *testing.T) {
	t.Run("rejects draft by default, accepts with allowDraft", func(t *testing.T) {
		rf := makeFixture(t, true)
		opts := options{tag: rf.tag, repo: defaultRepo, pubkeySpec: hex.EncodeToString(rf.pub), sample: false}
		if err := verify(opts, rf.deps(t), &bytes.Buffer{}); err == nil {
			t.Fatal("expected draft release to be rejected")
		}
		opts.allowDraft = true
		if err := verify(opts, rf.deps(t), &bytes.Buffer{}); err != nil {
			t.Fatalf("expected allowDraft to pass, got %v", err)
		}
	})

	t.Run("rejects missing asset", func(t *testing.T) {
		rf := makeFixture(t, false)
		rf.rel.Assets = rf.rel.Assets[1:]
		opts := options{tag: rf.tag, repo: defaultRepo, pubkeySpec: hex.EncodeToString(rf.pub), sample: false}
		if err := verify(opts, rf.deps(t), &bytes.Buffer{}); err == nil {
			t.Fatal("expected missing asset to fail")
		}
	})

	t.Run("rejects tampered SHA256SUMS.txt signature", func(t *testing.T) {
		rf := makeFixture(t, false)
		rf.sumsText = append(rf.sumsText, []byte("# tampered\n")...)
		opts := options{tag: rf.tag, repo: defaultRepo, pubkeySpec: hex.EncodeToString(rf.pub), sample: false}
		if err := verify(opts, rf.deps(t), &bytes.Buffer{}); err == nil {
			t.Fatal("expected tampered SHA256SUMS.txt to fail signature verification")
		}
	})

	t.Run("rejects latest.json hash mismatch", func(t *testing.T) {
		rf := makeFixture(t, false)
		var m latestManifest
		_ = json.Unmarshal(rf.latestRaw, &m)
		entry := m.Platforms["windows-amd64"]
		entry.SHA256 = strings.Repeat("0", 64)
		m.Platforms["windows-amd64"] = entry
		rf.latestRaw, _ = json.Marshal(m)
		opts := options{tag: rf.tag, repo: defaultRepo, pubkeySpec: hex.EncodeToString(rf.pub), sample: false}
		if err := verify(opts, rf.deps(t), &bytes.Buffer{}); err == nil {
			t.Fatal("expected latest.json mismatch to fail")
		}
	})

	t.Run("rejects tampered downloaded sample payload", func(t *testing.T) {
		rf := makeFixture(t, false)
		for name := range rf.payloads {
			rf.payloads[name] = []byte("corrupted-bytes")
		}
		opts := options{tag: rf.tag, repo: defaultRepo, pubkeySpec: hex.EncodeToString(rf.pub), sample: true}
		if err := verify(opts, rf.deps(t), &bytes.Buffer{}); err == nil {
			t.Fatal("expected tampered sample download to fail")
		}
	})
}

func TestVerifyDraftFallbackWhenTagEndpointReturns404(t *testing.T) {
	rf := makeFixture(t, true)
	d := rf.deps(t)
	d.gh = func(args ...string) (string, error) {
		if len(args) >= 2 && strings.Contains(args[1], "/releases/tags/") {
			return "", errors.New("gh api: HTTP 404 Not Found")
		}
		if len(args) >= 2 && strings.Contains(args[1], "/releases?per_page=100") {
			other := githubRelease{TagName: "v0.0.1", Draft: false, Name: "Old", Body: "notes"}
			raw, _ := json.Marshal([]githubRelease{other, rf.rel})
			return string(raw), nil
		}
		return "", fmt.Errorf("unexpected gh args: %v", args)
	}

	opts := options{tag: rf.tag, repo: defaultRepo, pubkeySpec: hex.EncodeToString(rf.pub), allowDraft: false, sample: false}
	if err := verify(opts, d, &bytes.Buffer{}); err == nil {
		t.Fatal("expected allowDraft=false to fail on HTTP 404")
	}

	opts.allowDraft = true
	var out bytes.Buffer
	if err := verify(opts, d, &out); err != nil {
		t.Fatalf("expected allowDraft=true to succeed via releases list fallback, got %v\n%s", err, out.String())
	}
	if !strings.Contains(out.String(), "all release checks passed") {
		t.Fatalf("unexpected output:\n%s", out.String())
	}
}
