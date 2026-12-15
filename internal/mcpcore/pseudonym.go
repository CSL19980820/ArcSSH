package mcpcore

import (
	"fmt"
	"net/netip"
	"regexp"
	"strings"
	"sync"
)

const maxPseudonymsPerSource = 2048

var (
	// Boundary-capturing RE2 regexes for IPv4, IPv6, and session pseudonym tokens.
	ipv4CandidateRe  = regexp.MustCompile(`(^|[^0-9A-Za-z._])((?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})($|[^0-9A-Za-z.])`)
	ipv6CandidateRe  = regexp.MustCompile(`(^|[^0-9A-Fa-f:])([0-9A-Fa-f]{0,4}:[0-9A-Fa-f:]*:[0-9A-Fa-f]{0,4})($|[^0-9A-Fa-f:])`)
	pseudonymTokenRe = regexp.MustCompile(`\[HOST_IP_(\d{2,4})\]`)
)

type sourcePseudonymTable struct {
	realToAlias map[string]string
	aliasToReal map[string]string
	nextSeq     int
}

// Pseudonymizer maintains per-caller-source reversible session aliases for IP addresses.
// Mapping tables remain strictly in-memory and are cleared whenever policy generation changes.
type Pseudonymizer struct {
	mu     sync.Mutex
	tables map[string]*sourcePseudonymTable
}

func NewPseudonymizer() *Pseudonymizer {
	return &Pseudonymizer{tables: map[string]*sourcePseudonymTable{}}
}

func (p *Pseudonymizer) ResetAll() {
	if p == nil {
		return
	}
	p.mu.Lock()
	clear(p.tables)
	p.mu.Unlock()
}

func (p *Pseudonymizer) ResetSource(source string) {
	if p == nil {
		return
	}
	p.mu.Lock()
	delete(p.tables, source)
	p.mu.Unlock()
}

func shouldPseudonymizeAddr(raw string) (string, bool) {
	addr, err := netip.ParseAddr(raw)
	if err != nil {
		return "", false
	}
	if addr.IsUnspecified() || addr.IsLoopback() || addr.IsMulticast() {
		return "", false
	}
	if raw == "255.255.255.255" {
		return "", false
	}
	return addr.String(), true
}

func (p *Pseudonymizer) aliasForLocked(source, canonical string) string {
	tbl := p.tables[source]
	if tbl == nil {
		tbl = &sourcePseudonymTable{
			realToAlias: map[string]string{},
			aliasToReal: map[string]string{},
		}
		p.tables[source] = tbl
	}
	if existing, ok := tbl.realToAlias[canonical]; ok {
		return existing
	}
	if len(tbl.realToAlias) >= maxPseudonymsPerSource {
		return canonical
	}
	tbl.nextSeq++
	alias := fmt.Sprintf("[HOST_IP_%02d]", tbl.nextSeq)
	tbl.realToAlias[canonical] = alias
	tbl.aliasToReal[alias] = canonical
	return alias
}

// PseudonymizeString replaces non-loopback IPv4/IPv6 addresses with deterministic
// session-scoped aliases like [HOST_IP_01].
func (p *Pseudonymizer) PseudonymizeString(source, input string) string {
	if p == nil || input == "" {
		return input
	}
	if source == "" {
		source = "default"
	}
	p.mu.Lock()
	defer p.mu.Unlock()

	out := replaceIPMatches(input, ipv4CandidateRe, func(candidate string) string {
		canonical, ok := shouldPseudonymizeAddr(candidate)
		if !ok {
			return candidate
		}
		return p.aliasForLocked(source, canonical)
	})
	out = replaceIPMatches(out, ipv6CandidateRe, func(candidate string) string {
		// Reject pure "::" or short non-address colons like "a::b" / timestamps "12:34:56".
		if strings.Count(candidate, ":") == 2 && !strings.Contains(candidate, "::") {
			return candidate
		}
		canonical, ok := shouldPseudonymizeAddr(candidate)
		if !ok {
			return candidate
		}
		return p.aliasForLocked(source, canonical)
	})
	return out
}

func replaceIPMatches(input string, re *regexp.Regexp, fn func(string) string) string {
	var b strings.Builder
	b.Grow(len(input))
	pos := 0
	for pos < len(input) {
		loc := re.FindStringSubmatchIndex(input[pos:])
		if loc == nil {
			b.WriteString(input[pos:])
			break
		}
		// loc[4]:loc[5] is capture group 2 (the IP address itself).
		ipStart := pos + loc[4]
		ipEnd := pos + loc[5]
		b.WriteString(input[pos:ipStart])
		b.WriteString(fn(input[ipStart:ipEnd]))
		pos = ipEnd
	}
	return b.String()
}

// RestoreString converts [HOST_IP_XX] aliases owned by this caller source back to real IPs.
// Aliases unknown to this source are left untouched to preserve cross-session isolation.
func (p *Pseudonymizer) RestoreString(source, input string) string {
	if p == nil || input == "" || !strings.Contains(input, "[HOST_IP_") {
		return input
	}
	if source == "" {
		source = "default"
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	tbl := p.tables[source]
	if tbl == nil || len(tbl.aliasToReal) == 0 {
		return input
	}
	return pseudonymTokenRe.ReplaceAllStringFunc(input, func(tok string) string {
		if realVal, ok := tbl.aliasToReal[tok]; ok {
			return realVal
		}
		return tok
	})
}

// RestoreArgs restores any session IP aliases inside tool call arguments before execution.
func (p *Pseudonymizer) RestoreArgs(source string, args *Args) {
	if p == nil || args == nil {
		return
	}
	args.HostID = p.RestoreString(source, args.HostID)
	args.HostName = p.RestoreString(source, args.HostName)
	args.Command = p.RestoreString(source, args.Command)
	args.Path = p.RestoreString(source, args.Path)
	args.RemoteDir = p.RestoreString(source, args.RemoteDir)
	args.Content = p.RestoreString(source, args.Content)
	args.SrcHostID = p.RestoreString(source, args.SrcHostID)
	args.SrcHostName = p.RestoreString(source, args.SrcHostName)
	args.SrcPath = p.RestoreString(source, args.SrcPath)
	args.DstHostID = p.RestoreString(source, args.DstHostID)
	args.DstHostName = p.RestoreString(source, args.DstHostName)
	args.DstPath = p.RestoreString(source, args.DstPath)
	for i := range args.HostIDs {
		args.HostIDs[i] = p.RestoreString(source, args.HostIDs[i])
	}
	for i := range args.HostNames {
		args.HostNames[i] = p.RestoreString(source, args.HostNames[i])
	}
}

// PseudonymizeValue recursively replaces real IP addresses in already-redacted results.
func (p *Pseudonymizer) PseudonymizeValue(source string, v any) any {
	if p == nil || v == nil {
		return v
	}
	switch val := v.(type) {
	case string:
		return p.PseudonymizeString(source, val)
	case map[string]any:
		out := make(map[string]any, len(val))
		for k, item := range val {
			out[k] = p.PseudonymizeValue(source, item)
		}
		return out
	case []any:
		out := make([]any, len(val))
		for i, item := range val {
			out[i] = p.PseudonymizeValue(source, item)
		}
		return out
	default:
		return v
	}
}
