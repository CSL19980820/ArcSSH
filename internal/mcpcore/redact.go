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
	bearerHeaderRe     = regexp.MustCompile(`(?i)(Authorization\s*:\s*Bearer\s+)([^\s'"` + "`" + `]+)`)
	bearerTokenRe      = regexp.MustCompile(`(?i)(\bBearer\s+)([A-Za-z0-9._\-+/=]{16,})`)
	secretAssignRe     = regexp.MustCompile(`(?i)((?:--?password|--?passwd|--?passphrase|--?token|--?secret|--?api[-_]?key|-D[^\s=]*password|-D[^\s=]*secret|\bpassword|\bpasswd|\bapi_key|\baccess_token|\bsecret_key)\s*[=:]\s*)([^\s'"` + "`" + `&;|,]+)`)
)

// RedactText masks private keys, Bearer tokens, password/secret assignments,
// and any known literal host secrets before returning output or writing audit logs.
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
		out = privateKeyBlockRe.ReplaceAllString(out, "[REDACTED PRIVATE KEY]")
		out = privateKeyHeaderRe.ReplaceAllString(out, "[REDACTED PRIVATE KEY]")
	}
	out = bearerHeaderRe.ReplaceAllString(out, "${1}[REDACTED]")
	out = bearerTokenRe.ReplaceAllString(out, "${1}[REDACTED]")
	out = secretAssignRe.ReplaceAllString(out, "${1}[REDACTED]")
	return out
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
