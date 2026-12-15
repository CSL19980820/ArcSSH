// Command packages renders and validates the Homebrew Cask (arcssh.rb) and
// Scoop manifest (arcssh.json) for an ArcSSH release from its SHA256SUMS.txt,
// enforcing version anti-rollback comparisons.
package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const (
	repository  = "CSL19980820/ArcSSH"
	homepage    = "https://github.com/CSL19980820/ArcSSH"
	appName     = "ArcSSH"
	description = "Cross-platform lightweight SSH, SFTP & governed MCP workbench"
	license     = "Apache-2.0"

	macOSMinimum = ":monterey"

	caskFile     = "Casks/arcssh.rb"
	manifestFile = "arcssh.json"
)

var (
	versionPattern = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)
	caskVerRegex   = regexp.MustCompile(`(?m)^\s*version\s+"([^"]+)"`)
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "packages:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("packages", flag.ContinueOnError)
	version := flags.String("version", "", "release version (e.g. 0.12.0 or v0.12.0)")
	sumsPath := flags.String("sums", "", "path to SHA256SUMS.txt")
	outDir := flags.String("out", "", "directory to write Casks/arcssh.rb and arcssh.json")
	prevVersion := flags.String("prev-version", "", "optional existing version to reject downgrades against")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *version == "" || *sumsPath == "" || *outDir == "" || flags.NArg() != 0 {
		return errors.New("usage: packages -version X.Y.Z -sums SHA256SUMS.txt -out DIR [-prev-version X.Y.Z]")
	}
	ver := strings.TrimPrefix(strings.TrimSpace(*version), "v")
	if !versionPattern.MatchString(ver) {
		return fmt.Errorf("%q is not a valid semantic X.Y.Z version", *version)
	}
	if *prevVersion != "" {
		if err := ensureNotDowngrade(strings.TrimPrefix(strings.TrimSpace(*prevVersion), "v"), ver); err != nil {
			return err
		}
	}

	sums, err := readSums(*sumsPath)
	if err != nil {
		return err
	}
	files, err := packagesOf(ver, sums)
	if err != nil {
		return err
	}

	cask := renderCask(ver, files)
	if err := validateCask(cask, ver); err != nil {
		return err
	}
	manifest, err := renderManifest(ver, files)
	if err != nil {
		return err
	}
	if err := validateManifest(manifest, ver); err != nil {
		return err
	}

	root, err := filepath.Abs(*outDir)
	if err != nil {
		return err
	}
	if err := checkExistingOut(root, ver); err != nil {
		return err
	}

	outputs := []struct {
		rel  string
		body []byte
	}{
		{caskFile, []byte(cask)},
		{manifestFile, manifest},
	}
	for _, item := range outputs {
		target := filepath.Join(root, item.rel)
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(target, item.body, 0o644); err != nil {
			return err
		}
	}
	fmt.Fprintf(out, "wrote %s and %s for %s\n", caskFile, manifestFile, ver)
	return nil
}

// compareVersions returns -1 if a < b, 0 if a == b, 1 if a > b.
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

func ensureNotDowngrade(existing, next string) error {
	if existing == "" {
		return nil
	}
	if !versionPattern.MatchString(existing) {
		return fmt.Errorf("invalid existing version %q", existing)
	}
	if compareVersions(next, existing) < 0 {
		return fmt.Errorf("refusing version rollback: existing %s > target %s", existing, next)
	}
	return nil
}

func checkExistingOut(root, nextVersion string) error {
	if raw, err := os.ReadFile(filepath.Join(root, caskFile)); err == nil {
		if m := caskVerRegex.FindSubmatch(raw); m != nil {
			if err := ensureNotDowngrade(string(m[1]), nextVersion); err != nil {
				return fmt.Errorf("existing %s: %w", caskFile, err)
			}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(root, manifestFile)); err == nil {
		var doc struct {
			Version string `json:"version"`
		}
		if json.Unmarshal(raw, &doc) == nil && doc.Version != "" {
			if err := ensureNotDowngrade(doc.Version, nextVersion); err != nil {
				return fmt.Errorf("existing %s: %w", manifestFile, err)
			}
		}
	}
	return nil
}

func readSums(path string) (map[string]string, error) {
	body, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	sums := make(map[string]string)
	for idx, rawLine := range strings.Split(strings.TrimPrefix(string(body), "\ufeff"), "\n") {
		fields := strings.Fields(rawLine)
		if len(fields) == 0 {
			continue
		}
		if len(fields) != 2 || len(fields[0]) != 64 {
			return nil, fmt.Errorf("%s:%d: malformed checksum line", path, idx+1)
		}
		if _, err := hex.DecodeString(fields[0]); err != nil {
			return nil, fmt.Errorf("%s:%d: %w", path, idx+1, err)
		}
		sums[strings.TrimPrefix(fields[1], "*")] = strings.ToLower(fields[0])
	}
	return sums, nil
}

type asset struct {
	name string
	sum  string
}

type downloads struct {
	dmgUniversal asset
	zipAMD64     asset
	zipARM64     asset
}

func (d downloads) all() []asset {
	return []asset{d.dmgUniversal, d.zipAMD64, d.zipARM64}
}

func packagesOf(version string, sums map[string]string) (downloads, error) {
	files := downloads{
		dmgUniversal: asset{"ArcSSH-" + version + "-macos-universal.dmg", sums["ArcSSH-"+version+"-macos-universal.dmg"]},
		zipAMD64:     asset{"ArcSSH-" + version + "-windows-amd64.zip", sums["ArcSSH-"+version+"-windows-amd64.zip"]},
		zipARM64:     asset{"ArcSSH-" + version + "-windows-arm64.zip", sums["ArcSSH-"+version+"-windows-arm64.zip"]},
	}
	var missing []string
	for _, f := range files.all() {
		if f.sum == "" {
			missing = append(missing, f.name)
		}
	}
	if len(missing) != 0 {
		return downloads{}, fmt.Errorf("SHA256SUMS.txt missing required package(s): %s", strings.Join(missing, ", "))
	}
	return files, nil
}
