package mcpcore

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"
)

const MaxToolOutputBytes = 256 * 1024

var (
	privateKeyBlockRe  = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	privateKeyHeaderRe = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	flatPEMRe          = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)`)

	bearerHeaderRe = regexp.MustCompile(`(?i)(Authorization\s*:\s*Bearer\s+)([^\s'"` + "`" + `]+)`)
	bearerTokenRe  = regexp.MustCompile(`(?i)(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})`)
	basicAuthRe    = regexp.MustCompile(`(?i)(Authorization\s*:\s*Basic\s+)\S+`)

	secretAssignRe = regexp.MustCompile(`(?i)(--?(?:password|passwd|passphrase|token|secret|api[-_]?key)|-D[^\s=]*password|-D[^\s=]*secret|\b(?:password|passwd|passphrase|pwd|secret|token|api[-_]?key|apikey|access[-_]?key|access_token|secret_key|private[-_]?key))(["']?[^\S\n]*[=:][^\S\n]*|\s+)("[^"\n]*"|'[^'\n]*'|[^\s'"` + "`" + `&;|,]+)`)

	awsKeyRe      = regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)
	jwtTokenRe    = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*`)
	urlPasswordRe = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://[^\s/@:]+):[^\s/@]+@`)
	urlUserRe     = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)[^\s/@:]+@`)
	vendorTokenRe = regexp.MustCompile(`\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|sk_(?:live|test|proj)_[A-Za-z0-9]{16,}|pk_(?:live|test)_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,})`)
)

var vendorTokenPrefixes = []string{
	"ghp_", "github_pat_", "xox", "AIza", "sk_live_", "sk_test_", "sk_proj_",
	"pk_live_", "pk_test_", "glpat-",
}

// hasFold reports whether s contains the lowercase ASCII word sub, ignoring ASCII case without allocations.
func hasFold(s, sub string) bool {
	if len(sub) == 0 {
		return true
	}
	c0, c1 := sub[0], sub[0]
	if c0 >= 'a' && c0 <= 'z' {
		c1 = c0 - 'a' + 'A'
	}
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i] != c0 && s[i] != c1 {
			continue
		}
		if strings.EqualFold(s[i:i+len(sub)], sub) {
			return true
		}
	}
	return false
}

// RedactText masks private keys, flattened PEM blocks, AWS/JWT/URL/vendor tokens,
// Bearer/Basic credentials, password/secret assignments, and any known literal host
// secrets before returning output or writing audit logs.
func RedactText(input string, knownSecrets []string) string {
	if input == "" {
		return ""
	}
	out := input
	for _, secret := range knownSecrets {
		if len(secret) >= 4 && strings.Contains(out, secret) {
			out = strings.ReplaceAll(out, secret, "[REDACTED]")
		}
	}
	if strings.Contains(out, "PRIVATE KEY-----") {
		if strings.Contains(out, "\\n") && !strings.Contains(out, "\n") {
			out = flatPEMRe.ReplaceAllString(out, "[REDACTED PRIVATE KEY]")
		} else {
			out = privateKeyBlockRe.ReplaceAllString(out, "[REDACTED PRIVATE KEY]")
			out = privateKeyHeaderRe.ReplaceAllString(out, "[REDACTED PRIVATE KEY]")
		}
	}

	var b strings.Builder
	changed := false
	for rest := out; rest != ""; {
		line := rest
		if i := strings.IndexByte(rest, '\n'); i >= 0 {
			line, rest = rest[:i+1], rest[i+1:]
		} else {
			rest = ""
		}
		red := redactLine(line)
		if red != line && !changed {
			changed = true
			b.Grow(len(out))
			b.WriteString(out[:len(out)-len(rest)-len(line)])
		}
		if changed {
			b.WriteString(red)
		}
	}
	if changed {
		return b.String()
	}
	return out
}

func redactLine(l string) string {
	if strings.Contains(l, "PRIVATE KEY-----") && strings.Contains(l, "\\n") {
		l = flatPEMRe.ReplaceAllString(l, "[REDACTED PRIVATE KEY]")
	}
	if hasFold(l, "pass") || hasFold(l, "pwd") || hasFold(l, "secret") || hasFold(l, "token") || hasFold(l, "key") {
		l = secretAssignRe.ReplaceAllStringFunc(l, func(match string) string {
			sub := secretAssignRe.FindStringSubmatchIndex(match)
			if len(sub) < 8 {
				return match
			}
			// Keep keyword and delimiter (groups 1 & 2) intact when delimiter is '=' or ':';
			// only treat whitespace separator as secret flag if the keyword starts with '-' or '-D'.
			kw := match[sub[2]:sub[3]]
			sep := match[sub[4]:sub[5]]
			if !strings.ContainsAny(sep, "=:") && !strings.HasPrefix(kw, "-") {
				return match
			}
			return match[:sub[5]] + "[REDACTED]"
		})
	}
	if hasFold(l, "bearer") {
		l = bearerHeaderRe.ReplaceAllString(l, "${1}[REDACTED]")
		l = bearerTokenRe.ReplaceAllString(l, "${1}[REDACTED]")
	}
	if hasFold(l, "basic") {
		l = basicAuthRe.ReplaceAllString(l, "${1}[REDACTED]")
	}
	if strings.Contains(l, "AKIA") || strings.Contains(l, "ASIA") {
		l = awsKeyRe.ReplaceAllStringFunc(l, func(m string) string {
			return m[:4] + "[REDACTED]"
		})
	}
	if strings.Contains(l, "eyJ") {
		l = jwtTokenRe.ReplaceAllString(l, "[REDACTED]")
	}
	if strings.Contains(l, "://") && strings.ContainsRune(l, '@') {
		l = urlPasswordRe.ReplaceAllString(l, "${1}:[REDACTED]@")
		l = urlUserRe.ReplaceAllString(l, "${1}[REDACTED]@")
	}
	for _, prefix := range vendorTokenPrefixes {
		if strings.Contains(l, prefix) {
			l = vendorTokenRe.ReplaceAllString(l, "[REDACTED]")
			break
		}
	}
	return l
}

// TruncateUTF8 caps text to at most maxBytes on a valid UTF-8 rune boundary.
func TruncateUTF8(s string, maxBytes int) (text string, truncated bool, totalBytes int) {
	totalBytes = len(s)
	if maxBytes <= 0 || totalBytes <= maxBytes {
		return s, false, totalBytes
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut], true, totalBytes
}

func redactNested(v any, knownSecrets []string) any {
	switch val := v.(type) {
	case nil, bool, json.Number, int, int64, uint64, float64:
		return val
	case string:
		return RedactText(val, knownSecrets)
	case map[string]any:
		cp := make(map[string]any, len(val)+2)
		maxTruncatedTotal := 0
		didTruncate := false
		for k, item := range val {
			if s, ok := item.(string); ok {
				redacted := RedactText(s, knownSecrets)
				if k == "stdout" || k == "stderr" || k == "content" || k == "text" {
					text, truncated, total := TruncateUTF8(redacted, MaxToolOutputBytes)
					cp[k] = text
					if truncated {
						didTruncate = true
						if total > maxTruncatedTotal {
							maxTruncatedTotal = total
						}
					}
					continue
				}
				cp[k] = redacted
				continue
			}
			cp[k] = redactNested(item, knownSecrets)
		}
		if didTruncate {
			cp["truncated"] = true
			if prev, ok := cp["totalBytes"]; !ok {
				cp["totalBytes"] = maxTruncatedTotal
			} else if n, ok := prev.(json.Number); ok {
				if parsed, err := n.Int64(); err != nil || int(parsed) < maxTruncatedTotal {
					cp["totalBytes"] = maxTruncatedTotal
				}
			} else {
				cp["totalBytes"] = maxTruncatedTotal
			}
		}
		return cp
	case []any:
		out := make([]any, len(val))
		for i, item := range val {
			out[i] = redactNested(item, knownSecrets)
		}
		return out
	default:
		// Normalize named structs and typed slices (e.g., sshclient.ExecResult, sftp.TailResult)
		// through JSON with UseNumber so every nested string field is scrubbed and capped.
		raw, err := json.Marshal(v)
		if err != nil {
			return v
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var normalized any
		if err := dec.Decode(&normalized); err != nil {
			return v
		}
		return redactNested(normalized, knownSecrets)
	}
}

// RedactAndCapResult sanitizes strings, maps, slices, and named structs (including
// sshclient.ExecResult and sftp.TailResult) and enforces the 256 KiB output cap.
func RedactAndCapResult(v any, knownSecrets []string) any {
	if s, ok := v.(string); ok {
		redacted := RedactText(s, knownSecrets)
		text, truncated, total := TruncateUTF8(redacted, MaxToolOutputBytes)
		if truncated {
			return map[string]any{
				"content":    text,
				"truncated":  true,
				"totalBytes": total,
			}
		}
		return text
	}
	return redactNested(v, knownSecrets)
}
