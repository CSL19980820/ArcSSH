//go:build windows

package crypto

import (
	"strings"
	"testing"
)

func TestDPAPIRoundTrip(t *testing.T) {
	plain := "密钥\u0000字符\n密文"
	protected, err := ProtectString(plain)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(protected, "dpapi:v1:") || strings.Contains(protected, plain) {
		t.Fatal("invalid DPAPI envelope")
	}
	got, err := UnprotectString(protected)
	if err != nil || got != plain {
		t.Fatal("DPAPI round trip failed", err)
	}
	for _, fn := range []func(string) (string, error){ProtectString, UnprotectString} {
		if value, err := fn(""); err != nil || value != "" {
			t.Fatal("empty string was not preserved", err)
		}
	}
	for _, value := range []string{"raw", "dpapi:v2:YWJj", "dpapi:v1:", "dpapi:v1:YWJj", "dpapi:v1:***"} {
		if _, err := UnprotectString(value); err == nil {
			t.Fatal("invalid ciphertext accepted", value)
		}
	}
}
