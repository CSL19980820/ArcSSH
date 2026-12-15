package paths

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestResolveDataDirPrecedence(t *testing.T) {
	stdDir := filepath.Join(t.TempDir(), "standard")

	// 1. ARCSSH_DATA_DIR always wins.
	envTarget := filepath.Join(t.TempDir(), "explicit")
	res := resolveWithInputs("windows", envTarget, t.TempDir(), "", stdDir, nil)
	if res.Mode != ModeEnv || res.Dir != filepath.Clean(envTarget) {
		t.Fatalf("expected env mode %q, got %+v", envTarget, res)
	}

	// 2. Protected install dirs ignore portable markers and force standard mode.
	progDir := filepath.Join(t.TempDir(), "Program Files", "ArcSSH")
	if err := os.MkdirAll(progDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(progDir, portableMarkerFile), []byte("1"), 0600); err != nil {
		t.Fatal(err)
	}
	res = resolveWithInputs("windows", "", progDir, "", stdDir, []string{filepath.Dir(progDir)})
	if res.Mode != ModeStandard || res.Dir != filepath.Clean(stdDir) {
		t.Fatalf("protected Windows dir must use standard mode, got %+v", res)
	}

	// macOS .app bundle forces standard mode.
	res = resolveWithInputs("darwin", "", "/Applications/ArcSSH.app/Contents/MacOS", "", stdDir, nil)
	if res.Mode != ModeStandard {
		t.Fatalf("macOS app bundle must use standard mode, got %+v", res)
	}

	// Linux AppImage forces standard mode.
	res = resolveWithInputs("linux", "", t.TempDir(), "/tmp/ArcSSH.AppImage", stdDir, nil)
	if res.Mode != ModeStandard {
		t.Fatalf("Linux AppImage must use standard mode, got %+v", res)
	}

	// 3. Explicit portable marker outside protected dir selects <exeDir>/data.
	portableRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(portableRoot, portableMarkerFile), []byte{}, 0600); err != nil {
		t.Fatal(err)
	}
	res = resolveWithInputs("windows", "", portableRoot, "", stdDir, nil)
	wantPortable := filepath.Join(portableRoot, "data")
	if res.Mode != ModePortable || res.Dir != wantPortable {
		t.Fatalf("expected portable %q, got %+v", wantPortable, res)
	}

	// 4. Legacy writable data/vault.json without uninstall.exe stays portable.
	legacyRoot := t.TempDir()
	legacyData := filepath.Join(legacyRoot, "data")
	if err := os.MkdirAll(legacyData, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyData, "vault.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	res = resolveWithInputs("windows", "", legacyRoot, "", stdDir, nil)
	if res.Mode != ModePortable || res.Dir != legacyData {
		t.Fatalf("expected legacy portable %q, got %+v", legacyData, res)
	}

	// Presence of uninstall.exe switches installed copy to standard mode.
	if err := os.WriteFile(filepath.Join(legacyRoot, "uninstall.exe"), []byte{}, 0600); err != nil {
		t.Fatal(err)
	}
	res = resolveWithInputs("windows", "", legacyRoot, "", stdDir, nil)
	if res.Mode != ModeStandard || res.Dir != filepath.Clean(stdDir) {
		t.Fatalf("uninstall.exe install must use standard mode, got %+v", res)
	}

	// 5. Clean directory with no marker or legacy data uses standard mode.
	res = resolveWithInputs("linux", "", t.TempDir(), "", stdDir, nil)
	if res.Mode != ModeStandard || res.Dir != filepath.Clean(stdDir) {
		t.Fatalf("default clean install must use standard mode, got %+v", res)
	}
}

func TestSingleInstanceIDDeterministic(t *testing.T) {
	dirA := filepath.Join(t.TempDir(), "alpha")
	dirB := filepath.Join(t.TempDir(), "beta")
	id1 := SingleInstanceID(dirA)
	id2 := SingleInstanceID(dirA + string(os.PathSeparator) + ".")
	id3 := SingleInstanceID(dirB)
	if !strings.HasPrefix(id1, "com.arcssh.desktop.") || len(id1) != len("com.arcssh.desktop.")+32 {
		t.Fatalf("unexpected SingleInstanceID format: %q", id1)
	}
	if id1 != id2 {
		t.Fatalf("normalized paths produced different IDs: %q vs %q", id1, id2)
	}
	if id1 == id3 {
		t.Fatalf("distinct data dirs collided: %q", id1)
	}
	elevated := SingleInstanceIDWithOptions(dirA, true)
	if elevated != id1+ElevatedInstanceSuffix {
		t.Fatalf("expected elevated suffix %q, got %q", id1+ElevatedInstanceSuffix, elevated)
	}
	if SingleInstanceIDWithOptions(dirA, false) != id1 {
		t.Fatalf("expected non-elevated ID to match SingleInstanceID")
	}
}

func TestSingleInstanceIDCanonicalizesCaseAndSymlinks(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "MixedCaseDir")
	if err := os.MkdirAll(realDir, 0700); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		upper := filepath.Join(root, "MIXEDCASEDIR", "sub")
		lower := filepath.Join(root, "mixedcasedir", "SUB")
		if got1, got2 := SingleInstanceID(upper), SingleInstanceID(lower); got1 != got2 {
			t.Fatalf("Windows case-insensitive paths produced different IDs: %q vs %q", got1, got2)
		}
	}

	// Verify layer-by-layer symlink resolution even when tail directories do not exist yet.
	resolvedRealDir := realDir
	if evaled, evalErr := filepath.EvalSymlinks(realDir); evalErr == nil {
		resolvedRealDir = evaled
	}
	aliasDir := filepath.Join(root, "symlink-alias")
	got, err := canonicalPathWith(filepath.Join(aliasDir, "nested", "future"), func(p string) (string, error) {
		if filepath.Clean(p) == filepath.Clean(aliasDir) {
			return resolvedRealDir, nil
		}
		if strings.HasPrefix(p, aliasDir) {
			return "", os.ErrNotExist
		}
		return filepath.EvalSymlinks(p)
	})
	if err != nil {
		t.Fatalf("canonicalPathWith symlink tail: %v", err)
	}
	wantReal, err := canonicalPathWith(filepath.Join(realDir, "nested", "future"), filepath.EvalSymlinks)
	if err != nil {
		t.Fatal(err)
	}
	if got != wantReal {
		t.Fatalf("canonicalPathWith mismatch: got=%q want=%q", got, wantReal)
	}

	// A path whose existing ancestor is a regular file (not a directory) must fail canonicalPathWith.
	regularFile := filepath.Join(root, "not-a-dir")
	if err := os.WriteFile(regularFile, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := canonicalPathWith(filepath.Join(regularFile, "child"), func(p string) (string, error) {
		if filepath.Clean(p) == filepath.Clean(regularFile) {
			return regularFile, nil
		}
		if strings.HasPrefix(p, regularFile+string(os.PathSeparator)) {
			return "", os.ErrNotExist
		}
		return filepath.EvalSymlinks(p)
	}); err == nil || errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected non-directory error below file, got %v", err)
	}
}
