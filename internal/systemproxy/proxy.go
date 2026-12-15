// Package systemproxy reads the proxy this computer's network settings name and
// turns it into the environment variables command-line programs read or into a
// dialer proxy configuration.
package systemproxy

import (
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// lookupTimeout bounds the settings tools Lookup runs, so a stuck desktop
// service never holds up a connection or terminal.
const lookupTimeout = 2 * time.Second

// Settings is a system proxy as URLs, with the hosts that bypass it as a
// NO_PROXY list. An empty field is no proxy for that protocol.
type Settings struct {
	HTTP   string
	HTTPS  string
	All    string
	Bypass string
}

// Enabled reports whether settings names any proxy server.
func (settings Settings) Enabled() bool {
	return settings.HTTP != "" || settings.HTTPS != "" || settings.All != ""
}

// Environment is settings as proxy variables, each in both spellings and empty
// where settings has none, so that no inherited value mixes with them.
func Environment(settings Settings) []string {
	values := []struct {
		name  string
		value string
	}{
		{"HTTP_PROXY", settings.HTTP},
		{"HTTPS_PROXY", settings.HTTPS},
		{"ALL_PROXY", settings.All},
		{"NO_PROXY", settings.Bypass},
	}
	environment := make([]string, 0, 2*len(values))
	for _, value := range values {
		environment = append(environment, value.name+"="+value.value, strings.ToLower(value.name)+"="+value.value)
	}
	return environment
}

// ParseBypass splits a bypass string (comma, semicolon, or whitespace separated)
// and normalizes entries (<local>, *.suffix, 192.168.*, CIDR, literal IPs).
func ParseBypass(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == ';' || r == '\n' || r == '\r' || r == '\t' || r == ' '
	})
	var out []string
	seen := make(map[string]bool, len(parts))
	for _, entry := range parts {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if strings.EqualFold(entry, "<local>") {
			entry = "<local>"
		} else {
			if strings.HasPrefix(entry, "*.") {
				entry = entry[1:]
			}
			if network, ok := ipv4PrefixNetwork(entry); ok {
				entry = network
			}
			if entry != "*" && strings.Contains(entry, "*") {
				continue
			}
		}
		key := strings.ToLower(entry)
		if !seen[key] {
			seen[key] = true
			out = append(out, entry)
		}
	}
	return out
}

// ShouldBypass reports whether targetHost matches any entry in bypassEntries.
// Supports exact hosts, <local>, IP addresses, CIDR ranges, .suffix and *.suffix.
func ShouldBypass(targetHost string, bypassEntries []string) bool {
	host := strings.ToLower(strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(targetHost), "["), "]"))
	if host == "" {
		return false
	}
	// Strip IPv6 zone identifier if present.
	if zone := strings.IndexByte(host, '%'); zone > 0 {
		host = host[:zone]
	}
	addr, addrErr := netip.ParseAddr(host)
	isAddr := addrErr == nil

	for _, entry := range bypassEntries {
		entry = strings.ToLower(strings.TrimSpace(entry))
		if entry == "" {
			continue
		}
		if entry == "*" {
			return true
		}
		if entry == "<local>" {
			if host == "localhost" || (isAddr && addr.IsLoopback()) || !strings.Contains(host, ".") {
				return true
			}
			continue
		}
		if strings.Contains(entry, "/") {
			if prefix, err := netip.ParsePrefix(entry); err == nil && isAddr && prefix.Contains(addr.Unmap()) {
				return true
			}
			continue
		}
		if strings.HasPrefix(entry, "*.") || strings.HasPrefix(entry, ".") {
			suffix := strings.TrimPrefix(strings.TrimPrefix(entry, "*"), ".")
			if suffix != "" && (host == suffix || strings.HasSuffix(host, "."+suffix)) {
				return true
			}
			continue
		}
		if entry == host {
			return true
		}
		if bypassAddr, err := netip.ParseAddr(entry); err == nil && isAddr && bypassAddr.Unmap() == addr.Unmap() {
			return true
		}
	}
	return false
}

// ResolveForTarget selects the effective proxy (kind "socks5" or "http", host, port)
// from settings for targetHost unless bypassed by settings.Bypass or extraBypass.
func (settings Settings) ResolveForTarget(targetHost, extraBypass string) (kind, host string, port int, ok bool) {
	if !settings.Enabled() {
		return "", "", 0, false
	}
	var bypass []string
	if settings.Bypass != "" {
		bypass = append(bypass, ParseBypass(settings.Bypass)...)
	}
	if extraBypass != "" {
		bypass = append(bypass, ParseBypass(extraBypass)...)
	}
	if ShouldBypass(targetHost, bypass) {
		return "", "", 0, false
	}
	// Prefer SOCKS5 (All) for SSH TCP streams, then HTTPS, then HTTP.
	for _, candidate := range []struct {
		raw      string
		fallback string
	}{
		{settings.All, "socks5"},
		{settings.HTTPS, "http"},
		{settings.HTTP, "http"},
	} {
		if candidate.raw == "" {
			continue
		}
		parsedKind, parsedHost, parsedPort, valid := parseProxyURL(candidate.raw, candidate.fallback)
		if valid {
			return parsedKind, parsedHost, parsedPort, true
		}
	}
	return "", "", 0, false
}

func parseProxyURL(raw, fallbackScheme string) (kind, host string, port int, ok bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", 0, false
	}
	if !strings.Contains(raw, "://") {
		raw = fallbackScheme + "://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "", "", 0, false
	}
	scheme := strings.ToLower(u.Scheme)
	switch {
	case strings.HasPrefix(scheme, "socks"):
		kind = "socks5"
	case scheme == "http" || scheme == "https":
		kind = "http"
	default:
		return "", "", 0, false
	}
	h, pStr, err := net.SplitHostPort(u.Host)
	if err != nil {
		return "", "", 0, false
	}
	p, err := strconv.Atoi(pStr)
	if err != nil || p < 1 || p > 65535 || h == "" {
		return "", "", 0, false
	}
	return kind, strings.Trim(h, "[]"), p, true
}

func proxyURL(address, scheme string) string {
	address = strings.TrimSpace(address)
	if address == "" {
		return ""
	}
	if strings.Contains(address, "://") {
		return address
	}
	return scheme + "://" + address
}

func bypassList(entries []string) string {
	seen := map[string]bool{}
	var list []string
	for _, entry := range entries {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if strings.EqualFold(entry, "<local>") {
			for _, local := range []string{"localhost", "127.0.0.1", "::1"} {
				if !seen[local] {
					seen[local] = true
					list = append(list, local)
				}
			}
			continue
		}
		if strings.HasPrefix(entry, "*.") {
			entry = entry[1:]
		}
		if network, ok := ipv4PrefixNetwork(entry); ok {
			entry = network
		}
		// NO_PROXY matches domain suffixes and networks, not other patterns.
		if entry != "*" && strings.Contains(entry, "*") {
			continue
		}
		if !seen[entry] {
			seen[entry] = true
			list = append(list, entry)
		}
	}
	return strings.Join(list, ",")
}

// ipv4PrefixNetwork is an address pattern such as 192.168.* as the network it
// covers, 192.168.0.0/16: the form NO_PROXY readers such as curl and Go take.
func ipv4PrefixNetwork(pattern string) (string, bool) {
	prefix, ok := strings.CutSuffix(pattern, ".*")
	if !ok {
		return "", false
	}
	octets := strings.Split(prefix, ".")
	if len(octets) > 3 {
		return "", false
	}
	for _, octet := range octets {
		value, err := strconv.Atoi(octet)
		if err != nil || value < 0 || value > 255 || strconv.Itoa(value) != octet {
			return "", false
		}
	}
	bits := 8 * len(octets)
	for len(octets) < 4 {
		octets = append(octets, "0")
	}
	return strings.Join(octets, ".") + "/" + strconv.Itoa(bits), true
}
