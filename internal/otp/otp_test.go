package otp

import (
	"strings"
	"testing"
	"time"
)

func TestHOTPRFC4226Vectors(t *testing.T) {
	// RFC 4226 Appendix D test secret: "12345678901234567890" (Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ).
	secret, err := Parse("otpauth://hotp/ACME:alice@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&counter=0")
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	want := []string{
		"755224", "287082", "359152", "969429", "338314",
		"254676", "287922", "162583", "399871", "520489",
	}
	for i, w := range want {
		got := secret.Code(time.Unix(0, 0))
		if got != w {
			t.Fatalf("counter=%d: got %s, want %s", i, got, w)
		}
		secret = secret.Next()
	}
	if secret.Counter != 10 {
		t.Fatalf("expected counter=10, got %d", secret.Counter)
	}
	if roundTrip, err := Parse(secret.String()); err != nil || roundTrip.Counter != 10 || roundTrip.Issuer != "ACME" {
		t.Fatalf("round-trip failed: %+v, err=%v", roundTrip, err)
	}
}

func TestTOTPRFC6238Vectors(t *testing.T) {
	// RFC 6238 Appendix B test vectors (8-digit SHA1, SHA256, SHA512).
	// Base32 seeds matching ASCII "12345678901234567890", "...32 bytes...", "...64 bytes...".
	const (
		seed20 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
		seed32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA"
		seed64 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA"
	)

	cases := []struct {
		name string
		uri  string
		ts   int64
		want string
	}{
		{"sha1-59", "otpauth://totp/test?secret=" + seed20 + "&algorithm=SHA1&digits=8&period=30", 59, "94287082"},
		{"sha256-59", "otpauth://totp/test?secret=" + seed32 + "&algorithm=SHA256&digits=8&period=30", 59, "46119246"},
		{"sha512-59", "otpauth://totp/test?secret=" + seed64 + "&algorithm=SHA512&digits=8&period=30", 59, "90693936"},
		{"sha1-1111111109", "otpauth://totp/test?secret=" + seed20 + "&algorithm=SHA1&digits=8&period=30", 1111111109, "07081804"},
		{"sha256-1111111109", "otpauth://totp/test?secret=" + seed32 + "&algorithm=SHA256&digits=8&period=30", 1111111109, "68084774"},
		{"sha512-1111111109", "otpauth://totp/test?secret=" + seed64 + "&algorithm=SHA512&digits=8&period=30", 1111111109, "25091201"},
		{"sha1-2000000000", "otpauth://totp/test?secret=" + seed20 + "&algorithm=SHA1&digits=8&period=30", 2000000000, "69279037"},
		{"sha256-2000000000", "otpauth://totp/test?secret=" + seed32 + "&algorithm=SHA256&digits=8&period=30", 2000000000, "90698825"},
		{"sha512-2000000000", "otpauth://totp/test?secret=" + seed64 + "&algorithm=SHA512&digits=8&period=30", 2000000000, "38618901"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, err := Parse(tc.uri)
			if err != nil {
				t.Fatalf("Parse failed: %v", err)
			}
			got := s.Code(time.Unix(tc.ts, 0))
			if got != tc.want {
				t.Fatalf("Code(%d) = %s, want %s", tc.ts, got, tc.want)
			}
		})
	}
}

func TestBareBase32AndErrors(t *testing.T) {
	// Spaced lowercase unpadded base32
	s, err := Parse("gezd gnbv gy3t qojq gezd gnbv gy3t qojq")
	if err != nil {
		t.Fatalf("bare base32 failed: %v", err)
	}
	if s.Kind != TOTP || s.Digits != 6 || s.Period != 30 || s.Algorithm != "SHA1" {
		t.Fatalf("unexpected defaults: %+v", s)
	}
	if code := s.Code(time.Unix(59, 0)); code != "287082" {
		t.Fatalf("bare 6-digit code(59) = %s, want 287082", code)
	}
	if rem := s.Remaining(time.Unix(25, 0)); rem != 5*time.Second {
		t.Fatalf("Remaining = %v, want 5s", rem)
	}

	if _, err := Parse("   "); err != ErrEmpty {
		t.Fatalf("expected ErrEmpty, got %v", err)
	}
	if _, err := Parse("otpauth://ftp/alice?secret=MFRGGZDFMZTWQ2LK"); err != ErrScheme {
		t.Fatalf("expected ErrScheme, got %v", err)
	}
	if _, err := Parse("otpauth://totp/alice"); err != ErrNoSecretKey {
		t.Fatalf("expected ErrNoSecretKey, got %v", err)
	}
	if _, err := Parse("otpauth://totp/a?secret=MFRGGZDFMZTWQ2LK&digits=9"); err != ErrParameter {
		t.Fatalf("expected ErrParameter for digits=9, got %v", err)
	}
	if _, err := Parse("otpauth://totp/a?secret=MFRGGZDFMZTWQ2LK&algorithm=MD5"); err != ErrParameter {
		t.Fatalf("expected ErrParameter for MD5, got %v", err)
	}
	if _, err := Parse("otpauth://totp/a?secret=" + strings.Repeat("A", 3000)); err != ErrSecret {
		t.Fatalf("expected ErrSecret for huge secret, got %v", err)
	}
}

func TestLooksLikeQuestion(t *testing.T) {
	positives := []string{
		"Verification code:",
		"Enter OTP:",
		"Google Authenticator Token:",
		"请输入动态口令：",
		"请输入验证码：",
		"動態密碼：",
		"認証コード：",
	}
	for _, p := range positives {
		if !LooksLikeQuestion(p) {
			t.Fatalf("expected LooksLikeQuestion(%q) to be true", p)
		}
	}
	negatives := []string{
		"Password:",
		"ops@host's password:",
		"Passphrase for key:",
	}
	for _, n := range negatives {
		if LooksLikeQuestion(n) {
			t.Fatalf("expected LooksLikeQuestion(%q) to be false", n)
		}
	}
}
