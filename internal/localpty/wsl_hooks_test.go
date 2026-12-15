package localpty

import (
	"encoding/base64"
	"errors"
	"slices"
	"strings"
	"testing"
	"unicode/utf16"
)

func decodeUTF16LEBase64(t *testing.T, b64 string) string {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		t.Fatalf("base64 decode failed: %v", err)
	}
	if len(raw)%2 != 0 {
		t.Fatalf("UTF-16LE byte length must be even, got %d", len(raw))
	}
	u16 := make([]uint16, len(raw)/2)
	for i := range u16 {
		u16[i] = uint16(raw[i*2]) | uint16(raw[i*2+1])<<8
	}
	return string(utf16.Decode(u16))
}

func TestWSLBidirectionalPathConversionAndUNCStatGuard(t *testing.T) {
	// Linux -> Windows UNC & Drive letters
	casesL2W := []struct {
		distro string
		linux  string
		want   string
		ok     bool
	}{
		{"Ubuntu", "/home/alice/project", `\\wsl.localhost\Ubuntu\home\alice\project`, true},
		{"Ubuntu-24.04", "/", `\\wsl.localhost\Ubuntu-24.04\`, true},
		{"Debian", "/mnt/c/Users/dev", `C:\Users\dev`, true},
		{"Debian", "/mnt/d", `D:\`, true},
		{"Ubuntu", "/home/bad\\slash", "", false},
		{"bad distro", "/home/a", "", false},
		{"Ubuntu", "relative/path", "", false},
	}
	for _, tc := range casesL2W {
		got, ok := WSLToWindowsPath(tc.linux, tc.distro)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("WSLToWindowsPath(%q, %q) = (%q, %v), want (%q, %v)", tc.linux, tc.distro, got, ok, tc.want, tc.ok)
		}
	}

	// Windows -> Linux inside WSL
	casesW2L := []struct {
		win    string
		distro string
		want   string
		ok     bool
	}{
		{`\\wsl.localhost\Ubuntu\home\alice\src`, "Ubuntu", "/home/alice/src", true},
		{`\\wsl$\Ubuntu\var\log`, "ubuntu", "/var/log", true},
		{`\\wsl.localhost\Debian\etc`, "Ubuntu", "", false},
		{`C:\Users\dev\repo`, "Ubuntu", "/mnt/c/Users/dev/repo", true},
		{`D:/`, "Ubuntu", "/mnt/d", true},
		{`relative\dir`, "Ubuntu", "", false},
	}
	for _, tc := range casesW2L {
		got, ok := WindowsToWSLPath(tc.win, tc.distro)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("WindowsToWSLPath(%q, %q) = (%q, %v), want (%q, %v)", tc.win, tc.distro, got, ok, tc.want, tc.ok)
		}
	}

	// Non-blocking UNC / WSL guard must refuse os.Stat on main thread
	for _, unc := range []string{
		`\\wsl.localhost\Ubuntu\home\me`,
		`\\wsl$\Debian\tmp`,
		`\\fileserver\share\dir`,
		`//wsl.localhost/Ubuntu/etc`,
	} {
		if !IsUNCPath(unc) {
			t.Fatalf("IsUNCPath(%q) = false, want true", unc)
		}
		if _, err := SafeStatNonBlocking(unc); !errors.Is(err, ErrUNCStatBlocked) {
			t.Fatalf("SafeStatNonBlocking(%q) = %v, want ErrUNCStatBlocked", unc, err)
		}
	}

	// SafeStatNonBlocking works normally on local directory paths and resolveWorkingDir avoids UNC hangs
	localTmp := t.TempDir()
	if info, err := SafeStatNonBlocking(localTmp); err != nil || !info.IsDir() {
		t.Fatalf("SafeStatNonBlocking on local dir failed: info=%v err=%v", info, err)
	}
	resolved := resolveWorkingDir(`\\wsl.localhost\NonExistentDistro\should\not\hang`)
	if IsUNCPath(resolved) {
		t.Fatalf("resolveWorkingDir must not retain UNC path or call os.Stat on it: %q", resolved)
	}
}

func TestWSLMonitorArgsAndDistroParsing(t *testing.T) {
	args, err := WSLMonitorExecArgs("Ubuntu-24.04", "while :; do cat /proc/stat; sleep 1; done")
	if err != nil {
		t.Fatalf("WSLMonitorExecArgs failed: %v", err)
	}
	want := []string{"-d", "Ubuntu-24.04", "--exec", "/bin/sh", "-c", "while :; do cat /proc/stat; sleep 1; done"}
	if !slices.Equal(args, want) {
		t.Fatalf("WSLMonitorExecArgs = %v, want %v", args, want)
	}
	if _, err := WSLMonitorExecArgs("../bad", "id"); err == nil {
		t.Fatal("expected invalid distro name rejection")
	}

	// Simulate UTF-16LE output from wsl.exe --list --quiet
	text := "Ubuntu\r\ndocker-desktop\r\ndocker-desktop-data\r\nDebian\r\n"
	u16 := utf16.Encode([]rune(text))
	raw := []byte{0xff, 0xfe}
	for _, u := range u16 {
		raw = append(raw, byte(u), byte(u>>8))
	}
	distros := ParseWSLDistros(raw)
	if !slices.Equal(distros, []string{"Ubuntu", "Debian"}) {
		t.Fatalf("ParseWSLDistros = %v, want [Ubuntu Debian]", distros)
	}
}

func TestPowerShellAndCMDHooksLaunchConstruction(t *testing.T) {
	// PowerShell interactive launch uses -NoExit -EncodedCommand, checks FullLanguage, preserves $? and $LASTEXITCODE
	args, _, ok := PrepareShellLaunch(`C:\Program Files\PowerShell\7\pwsh.exe`, []string{"-NoLogo"}, nil, "tok42")
	if !ok {
		t.Fatal("expected PowerShell interactive hook to activate")
	}
	if len(args) != 4 || args[0] != "-NoLogo" || args[1] != "-NoExit" || args[2] != "-EncodedCommand" {
		t.Fatalf("unexpected pwsh args: %v", args)
	}
	decoded := decodeUTF16LEBase64(t, args[3])
	for _, fragment := range []string{
		"LanguageMode -eq 'FullLanguage'",
		"$failed = -not $global:?",
		"Write-Error 'arcssh-prompt-status' -ErrorAction Ignore",
		"arcssh=tok42",
		"9;9;$($pwd.ProviderPath)",
	} {
		if !strings.Contains(decoded, fragment) {
			t.Fatalf("PowerShell hook missing %q in script:\n%s", fragment, decoded)
		}
	}
	// Verify LASTEXITCODE is never written/reset inside the prompt hook
	if strings.Contains(strings.ToLower(decoded), "$lastexitcode =") || strings.Contains(strings.ToLower(decoded), "$global:lastexitcode =") {
		t.Fatalf("PowerShell prompt hook must never clobber $LASTEXITCODE")
	}

	// Non-interactive PowerShell arguments (-Command, -File, -EncodedCommand) must NOT be altered
	for _, nonInter := range [][]string{
		{"-Command", "Get-Process"},
		{"-File", "script.ps1"},
		{"-NonInteractive"},
	} {
		outArgs, _, integrated := PrepareShellLaunch("powershell.exe", nonInter, nil, "tok42")
		if integrated || !slices.Equal(outArgs, nonInter) {
			t.Fatalf("non-interactive args %v unexpectedly integrated: %v", nonInter, outArgs)
		}
	}

	// CMD PROMPT hook preserves inherited prompt without /K
	cmdArgs, cmdEnv, ok := PrepareShellLaunch(`C:\Windows\System32\cmd.exe`, nil, []string{"FOO=bar", "PROMPT=$P$G "}, "tok99")
	if !ok || len(cmdArgs) != 0 {
		t.Fatalf("expected CMD PROMPT-only env integration without modifying args: ok=%v args=%v", ok, cmdArgs)
	}
	var promptVal string
	for _, kv := range cmdEnv {
		if strings.HasPrefix(kv, "PROMPT=") {
			promptVal = kv
		}
	}
	if !strings.Contains(promptVal, "$e]9;9;$P$e\\") || !strings.Contains(promptVal, "$P$G ") || !strings.Contains(promptVal, "arcssh=tok99") {
		t.Fatalf("unexpected CMD PROMPT value: %q", promptVal)
	}
}
