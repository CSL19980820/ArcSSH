package main

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func sampleDownloads() downloads {
	return downloads{
		dmgUniversal: asset{"ArcSSH-0.12.0-macos-universal.dmg", strings.Repeat("a", 64)},
		zipAMD64:     asset{"ArcSSH-0.12.0-windows-amd64.zip", strings.Repeat("b", 64)},
		zipARM64:     asset{"ArcSSH-0.12.0-windows-arm64.zip", strings.Repeat("c", 64)},
	}
}

func TestRenderAndValidateCask(t *testing.T) {
	cask := renderCask("0.12.0", sampleDownloads())
	if err := validateCask(cask, "0.12.0"); err != nil {
		t.Fatalf("validateCask failed: %v", err)
	}
	for _, want := range []string{
		`cask "arcssh" do`,
		`version "0.12.0"`,
		`sha256 "` + strings.Repeat("a", 64) + `"`,
		`https://github.com/CSL19980820/ArcSSH/releases/download/v#{version}/ArcSSH-#{version}-macos-universal.dmg`,
		`app "ArcSSH.app"`,
		`arcssh-mcp`,
	} {
		if !strings.Contains(cask, want) {
			t.Errorf("cask missing %q:\n%s", want, cask)
		}
	}
}

func TestRenderAndValidateScoopManifest(t *testing.T) {
	body, err := renderManifest("0.12.0", sampleDownloads())
	if err != nil {
		t.Fatal(err)
	}
	if err := validateManifest(body, "0.12.0"); err != nil {
		t.Fatalf("validateManifest failed: %v", err)
	}
	var m scoopManifest
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatal(err)
	}
	if m.Persist != "data" {
		t.Fatalf("persist = %q, want data", m.Persist)
	}
	if m.Autoupdate.Hash.URL != "https://github.com/CSL19980820/ArcSSH/releases/download/v$version/SHA256SUMS.txt" {
		t.Fatalf("unexpected autoupdate hash url: %s", m.Autoupdate.Hash.URL)
	}
}

func TestAntiRollbackComparatorAndExistingOutputs(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want int
	}{
		{"0.12.0", "0.11.0", 1},
		{"0.12.0", "0.12.0", 0},
		{"0.9.9", "0.10.0", -1},
		{"1.0.0", "0.99.99", 1},
	} {
		if got := compareVersions(tc.a, tc.b); got != tc.want {
			t.Fatalf("compareVersions(%s, %s) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}

	dir := t.TempDir()
	sumsPath := filepath.Join(dir, "SHA256SUMS.txt")
	var sums strings.Builder
	for _, f := range sampleDownloads().all() {
		sums.WriteString(f.sum + "  " + f.name + "\n")
	}
	if err := os.WriteFile(sumsPath, []byte(sums.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(dir, "pkg")
	if err := run([]string{"-version", "v0.12.0", "-sums", sumsPath, "-out", out}, io.Discard); err != nil {
		t.Fatalf("initial run failed: %v", err)
	}

	// Attempting to render older version into same output directory must fail anti-rollback check.
	olderSumsPath := filepath.Join(dir, "SHA256SUMS-old.txt")
	oldContent := strings.ReplaceAll(sums.String(), "0.12.0", "0.11.0")
	_ = os.WriteFile(olderSumsPath, []byte(oldContent), 0o644)
	if err := run([]string{"-version", "0.11.0", "-sums", olderSumsPath, "-out", out}, io.Discard); err == nil {
		t.Fatal("expected anti-rollback to reject downgrade 0.12.0 -> 0.11.0")
	}

	// Explicit -prev-version downgrade check also rejects.
	if err := run([]string{"-version", "0.12.0", "-prev-version", "0.13.0", "-sums", sumsPath, "-out", t.TempDir()}, io.Discard); err == nil {
		t.Fatal("expected -prev-version rollback check to reject")
	}
}

func TestPackagesOfRequiresAllAssets(t *testing.T) {
	_, err := packagesOf("0.12.0", map[string]string{
		"ArcSSH-0.12.0-macos-universal.dmg": strings.Repeat("a", 64),
	})
	if err == nil || !strings.Contains(err.Error(), "ArcSSH-0.12.0-windows-amd64.zip") {
		t.Fatalf("expected missing windows zip error, got %v", err)
	}
}
