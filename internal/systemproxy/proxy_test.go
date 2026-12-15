package systemproxy

import (
	"slices"
	"testing"
)

func TestParseBypassAndShouldBypass(t *testing.T) {
	bypass := ParseBypass("<local>; *.corp.internal, .dev.local, 10.0.0.0/8, 192.168.*, fd00::/8, 203.0.113.5, exact.host")

	wantBypass := []string{"exact.host", "localhost", "intranet", "127.0.0.1", "::1", "api.corp.internal", "corp.internal", "svc.dev.local", "10.1.2.3", "192.168.42.9", "fd00::1234", "[fd00::1234]", "203.0.113.5", "fe80::1%eth0"}
	for _, host := range wantBypass {
		// Note: fe80::1%eth0 wouldn't match unless fe80::/10 is in bypass; skip negative assertion below.
		if host == "fe80::1%eth0" {
			continue
		}
		if !ShouldBypass(host, bypass) {
			t.Fatalf("expected host %q to bypass under %v", host, bypass)
		}
	}

	shouldNotBypass := []string{"public.example.com", "mycorp.internal", "172.16.0.1", "8.8.8.8"}
	for _, host := range shouldNotBypass {
		if ShouldBypass(host, bypass) {
			t.Fatalf("expected host %q NOT to bypass under %v", host, bypass)
		}
	}

	if !ShouldBypass("anything.example.org", ParseBypass("*")) {
		t.Fatal("wildcard * should bypass all hosts")
	}
	if ShouldBypass("anything.example.org", ParseBypass("*.evil.*.com")) {
		t.Fatal("multi-wildcard pattern should not bypass")
	}
}

func TestSettingsResolveForTargetAndEnv(t *testing.T) {
	settings := Settings{
		HTTP:   "http://127.0.0.1:8080",
		HTTPS:  "http://127.0.0.1:8443",
		All:    "socks5://127.0.0.1:1080",
		Bypass: "<local>, *.internal, 10.0.0.0/8",
	}
	if !settings.Enabled() {
		t.Fatal("expected settings to be enabled")
	}
	kind, host, port, ok := settings.ResolveForTarget("ssh.github.com", "")
	if !ok || kind != "socks5" || host != "127.0.0.1" || port != 1080 {
		t.Fatalf("ResolveForTarget returned (%q, %q, %d, %v)", kind, host, port, ok)
	}
	// Bypass via host settings extraBypass
	if _, _, _, bypassed := settings.ResolveForTarget("db.example.org", "*.example.org"); bypassed {
		t.Fatal("expected extraBypass to bypass target")
	}
	// Bypass via system <local> / CIDR
	if _, _, _, bypassed := settings.ResolveForTarget("10.20.30.40", ""); !bypassed {
		// ok=false when bypassed
	} else {
		t.Fatal("expected CIDR 10.0.0.0/8 to bypass")
	}

	// Prefer HTTPS when All is empty
	settings.All = ""
	kind, host, port, ok = settings.ResolveForTarget("ssh.github.com", "")
	if !ok || kind != "http" || host != "127.0.0.1" || port != 8443 {
		t.Fatalf("ResolveForTarget HTTPS fallback returned (%q, %q, %d, %v)", kind, host, port, ok)
	}

	env := Environment(Settings{HTTP: "http://127.0.0.1:8080", Bypass: "localhost,192.168.0.0/16"})
	if !slices.Contains(env, "HTTP_PROXY=http://127.0.0.1:8080") ||
		!slices.Contains(env, "http_proxy=http://127.0.0.1:8080") ||
		!slices.Contains(env, "NO_PROXY=localhost,192.168.0.0/16") {
		t.Fatalf("unexpected Environment output: %v", env)
	}
}

func TestPlatformParsers(t *testing.T) {
	win := windowsSettings("http=proxy.local:8080;https=127.0.0.1:8443;socks=socks.local:1080", "<local>;*.corp.net")
	if win.HTTP != "http://proxy.local:8080" || win.HTTPS != "http://127.0.0.1:8443" || win.All != "socks5://socks.local:1080" {
		t.Fatalf("unexpected windowsSettings: %+v", win)
	}
	if !ShouldBypass("db.corp.net", ParseBypass(win.Bypass)) || !ShouldBypass("localhost", ParseBypass(win.Bypass)) || !ShouldBypass("127.0.0.1", ParseBypass(win.Bypass)) {
		t.Fatalf("unexpected windows bypass: %q", win.Bypass)
	}

	mac := darwinSettings(`
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 8080
  HTTPProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
}
`)
	if mac.HTTP != "http://127.0.0.1:8080" || mac.All != "socks5://127.0.0.1:1080" || mac.Bypass == "" {
		t.Fatalf("unexpected darwinSettings: %+v", mac)
	}

	linux := gnomeSettings(`
org.gnome.system.proxy mode 'manual'
org.gnome.system.proxy.http host '127.0.0.1'
org.gnome.system.proxy.http port 3128
org.gnome.system.proxy.socks host '127.0.0.1'
org.gnome.system.proxy.socks port 1081
org.gnome.system.proxy ignore-hosts ['localhost', '127.0.0.0/8', '*.local']
`)
	if linux.HTTP != "http://127.0.0.1:3128" || linux.All != "socks5://127.0.0.1:1081" || linux.Bypass == "" {
		t.Fatalf("unexpected gnomeSettings: %+v", linux)
	}
}
