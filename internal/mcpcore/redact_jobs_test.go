package mcpcore

import (
	"context"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestRedactExpandedPatternsAndCleanFastPath(t *testing.T) {
	cases := []struct {
		name string
		in   string
		leak []string
		keep []string
	}{
		{
			name: "aws_akia_asia",
			in:   "aws=AKIAIOSFODNN7EXAMPLE backup=ASIA1234567890ABCDEF ok",
			leak: []string{"AKIAIOSFODNN7EXAMPLE", "ASIA1234567890ABCDEF"},
			keep: []string{"AKIA[REDACTED]", "ASIA[REDACTED]"},
		},
		{
			name: "jwt_token",
			in:   "token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U done",
			leak: []string{"eyJhbGciOiJIUzI1NiJ9", "dozjgNryP4J3jVmNHl0w5N"},
		},
		{
			name: "url_credentials",
			in:   "postgres://deploy:hunter2@db.internal:5432/prod https://glpat-abcdefghijklmnopqrst@gitlab.com/r.git https://public.example.com/path",
			leak: []string{"hunter2", "glpat-abcdefghijklmnopqrst"},
			keep: []string{"postgres://deploy:[REDACTED]@db.internal:5432/prod", "https://[REDACTED]@gitlab.com/r.git", "https://public.example.com/path"},
		},
		{
			name: "flat_pem",
			in:   `{"key":"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9\n-----END PRIVATE KEY-----\n","n":1}`,
			leak: []string{"MIIEvQIBADANBgkqhkiG9", "BEGIN PRIVATE KEY"},
			keep: []string{"[REDACTED PRIVATE KEY]", `"n":1`},
		},
		{
			name: "github_slack_stripe_gitlab_google",
			in:   "gh=ghp_abcdefghijklmnopqrstuvwxyz1234 pat=github_pat_11AAAAAA_bbbbbbbbbbbbbbbb xox=xoxb-123456789-987654321-abcdef st=sk_live_abcdefghijklmnopqrst12 sp=sk_proj_abcdefghijklmnopqrst12 stt=sk_test_abcdefghijklmnopqrst12 gl=glpat-abcdefghijklmnopqrst gg=AIzaSyA1234567890abcdefghijklmnopqrstuv",
			leak: []string{"ghp_", "github_pat_", "xoxb-", "sk_live_", "sk_proj_", "sk_test_", "glpat-", "AIzaSyA"},
		},
		{
			name: "known_host_secret_preserved",
			in:   "connecting 10.1.2.3 with RawSecretXYZ987 and Authorization: Bearer myBearerToken123456",
			leak: []string{"RawSecretXYZ987", "myBearerToken123456"},
		},
		{
			name: "clean_text_untouched",
			in:   "The token is valid. max_tokens: 100\nkeys: 3\n-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
			keep: []string{"The token is valid.", "max_tokens: 100", "BEGIN CERTIFICATE"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := RedactText(tc.in, []string{"RawSecretXYZ987"})
			for _, l := range tc.leak {
				if strings.Contains(got, l) {
					t.Fatalf("leaked %q in %q", l, got)
				}
			}
			for _, k := range tc.keep {
				if !strings.Contains(got, k) {
					t.Fatalf("expected %q preserved in %q", k, got)
				}
			}
		})
	}
}

func TestJobsPollChineseUTF8BoundaryPagination(t *testing.T) {
	mgr := NewExecJobManager()
	defer mgr.StopAll()

	// Mix ASCII, 3-byte Chinese characters, and 4-byte emoji runes.
	expected := strings.Repeat("日志检查：核心服务运行正常✅，耗时12ms；", 45)
	started, err := mgr.Start(context.Background(), "test-src", "h1", "srv", "tail", 0, func(_ context.Context, emit func(string)) (int, error) {
		// Split across awkward byte sizes intentionally to stress multi-byte alignment.
		for i := 0; i < len(expected); i += 17 {
			end := i + 17
			if end > len(expected) {
				end = len(expected)
			}
			emit(expected[i:end])
		}
		return 0, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	jobID := started["jobId"].(string)

	// Wait for completion.
	for {
		res, _, err := mgr.Poll("test-src", jobID, 0, 1)
		if err != nil {
			t.Fatal(err)
		}
		if res["completed"] == true {
			break
		}
	}

	// Test multiple awkward page sizes (not multiples of 3 or 4).
	for _, pageSize := range []int{1, 2, 7, 10, 13, 64} {
		var rebuilt strings.Builder
		var offset int64
		for {
			res, _, err := mgr.Poll("test-src", jobID, offset, pageSize)
			if err != nil {
				t.Fatalf("pageSize=%d poll err: %v", pageSize, err)
			}
			chunk := res["output"].(string)
			if !utf8.ValidString(chunk) {
				t.Fatalf("pageSize=%d produced invalid UTF-8 chunk at offset=%d: %q (%x)", pageSize, offset, chunk, []byte(chunk))
			}
			if strings.ContainsRune(chunk, utf8.RuneError) {
				t.Fatalf("pageSize=%d produced replacement character U+FFFD at offset=%d: %q", pageSize, offset, chunk)
			}
			rebuilt.WriteString(chunk)
			nextOffset := res["nextOffset"].(int64)
			if nextOffset <= offset && res["hasMore"] == true {
				t.Fatalf("pageSize=%d stalled at offset %d", pageSize, offset)
			}
			offset = nextOffset
			if res["hasMore"] != true {
				break
			}
		}
		if rebuilt.String() != expected {
			t.Fatalf("pageSize=%d reassembled output mismatch: got len=%d want len=%d", pageSize, rebuilt.Len(), len(expected))
		}
	}

	// Also verify mid-rune caller offset advances cleanly without producing invalid UTF-8.
	resMid, _, err := mgr.Poll("test-src", jobID, 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	if !utf8.ValidString(resMid["output"].(string)) {
		t.Fatalf("mid-rune offset produced invalid UTF-8: %x", []byte(resMid["output"].(string)))
	}
}
