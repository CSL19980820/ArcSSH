package selfupdate

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestDetectInstallFormsAllPlatforms(t *testing.T) {
	// 1. Windows per-user HKCU setup
	inst, reason := Detect(`C:\Users\me\AppData\Local\Programs\ArcSSH\arcssh.exe`, Env{
		GOOS:           "windows",
		LocalAppData:   `C:\Users\me\AppData\Local`,
		WindowsUserDir: `C:\Users\me\AppData\Local\Programs\ArcSSH`,
		Exists: func(p string) bool {
			return strings.EqualFold(p, `C:\Users\me\AppData\Local\Programs\ArcSSH\Uninstall.exe`)
		},
		Writable: func(string) bool { return true },
	})
	if reason != ReasonNone || inst.Kind != KindWindowsSetup {
		t.Fatalf("expected KindWindowsSetup, got kind=%v reason=%v", inst.Kind, reason)
	}

	// 2. Windows per-machine HKLM / Program Files -> ReasonSystemInstall
	_, reason = Detect(`C:\Program Files\ArcSSH\arcssh.exe`, Env{
		GOOS:              "windows",
		ProgramFiles:      []string{`C:\Program Files`},
		WindowsMachineDir: `C:\Program Files\ArcSSH`,
		Exists: func(p string) bool {
			return strings.EqualFold(p, `C:\Program Files\ArcSSH\Uninstall.exe`)
		},
		Writable: func(string) bool { return true },
	})
	if reason != ReasonSystemInstall {
		t.Fatalf("expected ReasonSystemInstall for HKLM install, got %v", reason)
	}

	// 3. Windows Scoop -> ReasonExternalManager
	inst, reason = Detect(`C:\Users\me\scoop\apps\arcssh\current\arcssh.exe`, Env{
		GOOS:       "windows",
		ScoopRoots: []string{`C:\Users\me\scoop`},
		Exists:     func(string) bool { return true },
		Writable:   func(string) bool { return true },
	})
	if reason != ReasonExternalManager {
		t.Fatalf("expected ReasonExternalManager for Scoop, got %v", reason)
	}
	if capInfo := Capability(inst, reason); capInfo.Supported || capInfo.PackageManager != "scoop" {
		t.Fatalf("unexpected Scoop Capability: %+v", capInfo)
	}

	// 4. Windows Portable with portable.arcssh marker
	inst, reason = Detect(`D:\Tools\ArcSSH\arcssh.exe`, Env{
		GOOS: "windows",
		Exists: func(p string) bool {
			return strings.EqualFold(p, `D:\Tools\ArcSSH\portable.arcssh`)
		},
		Writable: func(string) bool { return true },
	})
	if reason != ReasonNone || inst.Kind != KindWindowsPortable {
		t.Fatalf("expected KindWindowsPortable, got kind=%v reason=%v", inst.Kind, reason)
	}

	// 5. macOS .app vs AppTranslocation
	inst, reason = Detect(`/Applications/ArcSSH.app/Contents/MacOS/arcssh`, Env{
		GOOS:     "darwin",
		Writable: func(string) bool { return true },
	})
	if reason != ReasonNone || inst.Kind != KindMacApp {
		t.Fatalf("expected KindMacApp, got kind=%v reason=%v", inst.Kind, reason)
	}
	_, reason = Detect(`/private/var/folders/xx/AppTranslocation/ABC/d/ArcSSH.app/Contents/MacOS/arcssh`, Env{
		GOOS:     "darwin",
		Writable: func(string) bool { return true },
	})
	if reason != ReasonTranslocated {
		t.Fatalf("expected ReasonTranslocated, got %v", reason)
	}

	// 6. Linux dpkg, AppImage, and system read-only (/opt)
	inst, reason = Detect(`/usr/bin/arcssh`, Env{
		GOOS:            "linux",
		DebInstalled:    func(string) bool { return true },
		PolkitAvailable: func() bool { return true },
	})
	if reason != ReasonNone || inst.Kind != KindLinuxDeb {
		t.Fatalf("expected KindLinuxDeb, got kind=%v reason=%v", inst.Kind, reason)
	}
	inst, reason = Detect(`/tmp/.mount_ArcSSH/usr/bin/arcssh`, Env{
		GOOS:     "linux",
		AppImage: `/home/alice/Applications/ArcSSH.AppImage`,
		Writable: func(string) bool { return true },
	})
	if reason != ReasonNone || inst.Kind != KindLinuxAppImage {
		t.Fatalf("expected KindLinuxAppImage, got kind=%v reason=%v", inst.Kind, reason)
	}
	_, reason = Detect(`/opt/arcssh/arcssh`, Env{
		GOOS:     "linux",
		Writable: func(string) bool { return true },
	})
	if reason != ReasonSystemInstall {
		t.Fatalf("expected ReasonSystemInstall for /opt binary, got %v", reason)
	}
}

func makeTestZip(t *testing.T, entries map[string][]byte, linkName string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "test.zip")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, body := range entries {
		hdr := &zip.FileHeader{Name: name, Method: zip.Deflate}
		hdr.SetMode(0o755)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if linkName != "" {
		hdr := &zip.FileHeader{Name: linkName}
		hdr.SetMode(os.ModeSymlink | 0o777)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte("/etc/passwd"))
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	return p
}

func TestSafeExtractionBlocksZipSlipSymlinksAndBombs(t *testing.T) {
	// Valid zip succeeds.
	goodZip := makeTestZip(t, map[string][]byte{"bin/arcssh": []byte("ELF-OK")}, "")
	outGood := filepath.Join(t.TempDir(), "out")
	if err := ExtractZip(goodZip, outGood); err != nil {
		t.Fatalf("valid ExtractZip failed: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(outGood, "bin", "arcssh"))
	if err != nil || string(got) != "ELF-OK" {
		t.Fatalf("unexpected extracted payload: %q err=%v", got, err)
	}

	// Zip slip path traversal rejected.
	slipZip := makeTestZip(t, map[string][]byte{"../evil.exe": []byte("pwn")}, "")
	if err := ExtractZip(slipZip, filepath.Join(t.TempDir(), "slip")); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("expected ErrUnsafePath for zip slip, got %v", err)
	}

	// Symlink entry rejected.
	symZip := makeTestZip(t, nil, "escape-link")
	if err := ExtractZip(symZip, filepath.Join(t.TempDir(), "sym")); !errors.Is(err, ErrBadEntry) {
		t.Fatalf("expected ErrBadEntry for symlink entry, got %v", err)
	}

	// Zip bomb byte budget enforcement.
	bombZip := makeTestZip(t, map[string][]byte{"huge.bin": bytes.Repeat([]byte("Z"), 2048)}, "")
	if err := extractZipWithBudget(bombZip, filepath.Join(t.TempDir(), "bomb"), 10, 512); !errors.Is(err, ErrBombLimit) {
		t.Fatalf("expected ErrBombLimit for oversized payload, got %v", err)
	}

	// Tar.gz path traversal rejection.
	tarPath := filepath.Join(t.TempDir(), "bad.tar.gz")
	tf, _ := os.Create(tarPath)
	gw := gzip.NewWriter(tf)
	tw := tar.NewWriter(gw)
	_ = tw.WriteHeader(&tar.Header{Name: "../../outside", Mode: 0o644, Size: 3, Typeflag: tar.TypeReg})
	_, _ = tw.Write([]byte("bad"))
	_ = tw.Close()
	_ = gw.Close()
	_ = tf.Close()
	if err := ExtractTarGz(tarPath, filepath.Join(t.TempDir(), "tardest")); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("expected ErrUnsafePath for tar traversal, got %v", err)
	}
}

func TestSameVolumeReplaceAndRollback(t *testing.T) {
	root := t.TempDir()
	exe := filepath.Join(root, "arcssh.exe")
	if err := os.WriteFile(exe, []byte("old-binary-v1"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Failing install rolls back original image intact.
	err := ReplaceWindowsExecutable(root, "arcssh.exe", func() error {
		_ = os.WriteFile(exe, []byte("half-broken"), 0o755)
		return errors.New("simulated installer crash")
	})
	if err == nil {
		t.Fatal("expected error from failed install")
	}
	got, readErr := os.ReadFile(exe)
	if readErr != nil || string(got) != "old-binary-v1" {
		t.Fatalf("rollback failed: got=%q err=%v", got, readErr)
	}

	// 2. Successful portable apply swaps binary and cleans up retired backups.
	staged := filepath.Join(t.TempDir(), "arcssh.exe")
	if err := os.WriteFile(staged, []byte("new-binary-v2"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ApplyPortableExecutable(root, "arcssh.exe", staged); err != nil {
		t.Fatalf("ApplyPortableExecutable failed: %v", err)
	}
	gotNew, _ := os.ReadFile(exe)
	if string(gotNew) != "new-binary-v2" {
		t.Fatalf("updated binary mismatch: %q", gotNew)
	}
	entries, _ := os.ReadDir(root)
	if len(entries) != 1 || entries[0].Name() != "arcssh.exe" {
		t.Fatalf("expected clean install dir after retirement cleanup, got %+v", entries)
	}
}

func TestDetachProcessAndWaitExit(t *testing.T) {
	cmd := exec.Command("noop")
	DetachProcess(cmd)
	if cmd.SysProcAttr == nil {
		t.Fatal("expected DetachProcess to configure SysProcAttr")
	}
	if runtime.GOOS == "windows" {
		if cmd.SysProcAttr.CreationFlags != detachedProcessFlag || cmd.SysProcAttr.HideWindow {
			t.Fatalf("Windows DetachProcess flags mismatch: %+v", cmd.SysProcAttr)
		}
	}
	// Waiting on non-existent PID returns immediately without error.
	if err := WaitExit(t.Context(), 99999999); err != nil {
		t.Fatalf("WaitExit on exited/absent pid returned error: %v", err)
	}
}
