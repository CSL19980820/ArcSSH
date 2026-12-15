package charset

import (
	"bytes"
	"strings"
	"testing"
	"unicode/utf8"

	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

func TestEncodingsListAndNormalize(t *testing.T) {
	if len(Encodings) != 12 {
		t.Fatalf("expected 12 supported encodings (UTF-8 + 11 legacy), got %d", len(Encodings))
	}
	cases := map[string]string{
		"":             UTF8,
		"utf-8":        UTF8,
		"utf8":         UTF8,
		"gb18030":      "GB18030",
		"gbk":          "GBK",
		"cp936":        "GBK",
		"gb2312":       "GB2312",
		"big5":         "Big5",
		"shift_jis":    "Shift_JIS",
		"sjis":         "Shift_JIS",
		"euc-jp":       "EUC-JP",
		"euc-kr":       "EUC-KR",
		"iso-8859-1":   "ISO-8859-1",
		"latin1":       "ISO-8859-1",
		"iso-8859-15":  "ISO-8859-15",
		"latin9":       "ISO-8859-15",
		"windows-1252": "Windows-1252",
		"cp1252":       "Windows-1252",
		"koi8-r":       "KOI8-R",
	}
	for raw, want := range cases {
		got, ok := Normalize(raw)
		if !ok || got != want {
			t.Fatalf("Normalize(%q) = (%q, %v), want (%q, true)", raw, got, ok, want)
		}
		if !Valid(raw) {
			t.Fatalf("Valid(%q) = false, want true", raw)
		}
		if Search(got) == "" {
			t.Fatalf("Search(%q) returned empty string", got)
		}
	}
	if _, ok := Normalize("unknown-charset"); ok || Valid("unknown-charset") {
		t.Fatal("expected unknown charset to be rejected")
	}
}

func TestStreamingDecoderAll12EncodingsSplitBoundaries(t *testing.T) {
	samples := []struct {
		enc  string
		text string
		raw  func() []byte
	}{
		{UTF8, "hello 世界 😀", func() []byte { return []byte("hello 世界 😀") }},
		{
			"GB18030", "服务器日志𠀀配置",
			func() []byte {
				b, _ := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte("服务器日志𠀀配置"))
				return b
			},
		},
		{
			"GBK", "中文路径测试",
			func() []byte {
				b, _ := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("中文路径测试"))
				return b
			},
		},
		{
			"GB2312", "简体中文测试",
			func() []byte {
				b, _ := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("简体中文测试"))
				return b
			},
		},
		{
			"Big5", "繁體中文測試",
			func() []byte {
				b, _ := traditionalchinese.Big5.NewEncoder().Bytes([]byte("繁體中文測試"))
				return b
			},
		},
		{
			"Shift_JIS", "日本語テストｶﾀｶﾅ",
			func() []byte {
				b, _ := japanese.ShiftJIS.NewEncoder().Bytes([]byte("日本語テストｶﾀｶﾅ"))
				return b
			},
		},
		{
			"EUC-JP", "日本語ファイル名",
			func() []byte { b, _ := japanese.EUCJP.NewEncoder().Bytes([]byte("日本語ファイル名")); return b },
		},
		{
			"EUC-KR", "한국어파일이름",
			func() []byte { b, _ := korean.EUCKR.NewEncoder().Bytes([]byte("한국어파일이름")); return b },
		},
		{
			"ISO-8859-1", "café naïve résumé",
			func() []byte { b, _ := charmap.ISO8859_1.NewEncoder().Bytes([]byte("café naïve résumé")); return b },
		},
		{
			"ISO-8859-15", "euro € œuvre",
			func() []byte { b, _ := charmap.ISO8859_15.NewEncoder().Bytes([]byte("euro € œuvre")); return b },
		},
		{
			"Windows-1252", "“smart” — €100",
			func() []byte {
				b, _ := charmap.Windows1252.NewEncoder().Bytes([]byte("“smart” — €100"))
				return b
			},
		},
		{
			"KOI8-R", "Привет мир",
			func() []byte { b, _ := charmap.KOI8R.NewEncoder().Bytes([]byte("Привет мир")); return b },
		},
	}

	for _, tc := range samples {
		t.Run(tc.enc, func(t *testing.T) {
			raw := tc.raw()
			if len(raw) == 0 {
				t.Fatalf("empty encoded sample for %s", tc.enc)
			}
			// Feed one byte at a time to stress-test cross-packet multibyte tail buffering.
			dec := NewDecoder(tc.enc)
			if tc.enc == UTF8 && dec.Active() {
				t.Fatal("UTF-8 decoder should be inactive passthrough")
			}
			if tc.enc != UTF8 && !dec.Active() {
				t.Fatalf("%s decoder should be active", tc.enc)
			}
			var out []byte
			for i := 0; i < len(raw); i++ {
				out = dec.Append(out, raw[i:i+1])
			}
			out = dec.Flush(out)
			if string(out) != tc.text {
				t.Fatalf("%s byte-by-byte decode mismatch: got %q want %q", tc.enc, string(out), tc.text)
			}
			// Reset must clear buffered trailing incomplete bytes cleanly.
			dec.Reset()
			half := raw[:max(1, len(raw)-1)]
			_ = dec.Append(nil, half)
			dec.Reset()
			full := dec.Append(nil, raw)
			full = dec.Flush(full)
			if string(full) != tc.text {
				t.Fatalf("%s decode after Reset mismatch: got %q want %q", tc.enc, string(full), tc.text)
			}
		})
	}
}

func TestStreamingDecoderFlushTrailingIncomplete(t *testing.T) {
	dec := NewDecoder("GB18030")
	// 0x81 is a leading byte of a GB18030 multibyte sequence with no continuation.
	out := dec.Append(nil, []byte{'a', 0x81})
	if string(out) != "a" {
		t.Fatalf("expected buffered incomplete byte not to emit yet, got %q", string(out))
	}
	flushed := dec.Flush(out)
	if !strings.HasPrefix(string(flushed), "a") || !utf8.Valid(flushed) || len(flushed) <= 1 {
		t.Fatalf("expected Flush to emit replacement rune for incomplete tail, got %q", string(flushed))
	}
}

func TestEncodeInputControlSequencePreservationAndFallback(t *testing.T) {
	// Bracketed paste + ESC arrow sequence + C0 Ctrl+C + representable CJK + unrepresentable emoji
	input := []byte("\x1b[200~中文输入😀\x1b[201~\x1b[A\x03\x7f")
	encoded := EncodeInput(input, "GBK")

	if !bytes.HasPrefix(encoded, []byte("\x1b[200~")) {
		t.Fatalf("bracketed paste prefix altered: %q", encoded)
	}
	if !bytes.HasSuffix(encoded, []byte("\x1b[201~\x1b[A\x03\x7f")) {
		t.Fatalf("control trailer altered: %q", encoded)
	}
	wantGBK, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("中文输入"))
	if err != nil {
		t.Fatal(err)
	}
	want := make([]byte, 0, len(input))
	want = append(want, "\x1b[200~"...)
	want = append(want, wantGBK...)
	want = append(want, "😀"...) // unrepresentable in GBK -> falls back to original UTF-8 bytes
	want = append(want, "\x1b[201~\x1b[A\x03\x7f"...)

	if !bytes.Equal(encoded, want) {
		t.Fatalf("EncodeInput mismatch:\n got: %x\nwant: %x", encoded, want)
	}
}

func TestFilenameSegmentRoundTripDecodeAndEncode(t *testing.T) {
	dirRaw, _ := simplifiedchinese.GBK.NewEncoder().String("资料")
	fileRaw, _ := simplifiedchinese.GBK.NewEncoder().String("报告.txt")
	mixedRaw := dirRaw + "/utf8-新文件/" + fileRaw

	decoded := DecodeFilename(mixedRaw, "GBK")
	if decoded != "资料/utf8-新文件/报告.txt" {
		t.Fatalf("DecodeFilename mixed path got %q", decoded)
	}

	// Non-round-trip or invalid bytes must remain intact so RawPath/segment bytes stay exact.
	corruptRaw := "\xff\xfe/合法"
	if got := DecodeFilename(corruptRaw, "GBK"); got != corruptRaw {
		t.Fatalf("expected unroundtrippable raw bytes preserved, got %x vs %x", got, corruptRaw)
	}

	// EncodeFilename rejects characters that cannot be represented in GBK.
	if _, err := EncodeFilename("报告😀.txt", "GBK"); err == nil {
		t.Fatal("expected EncodeFilename to reject unrepresentable emoji in GBK")
	}
	enc, err := EncodeFilename("资料/报告.txt", "GBK")
	if err != nil {
		t.Fatalf("EncodeFilename failed: %v", err)
	}
	if enc != dirRaw+"/"+fileRaw {
		t.Fatalf("EncodeFilename mismatch: %x vs %x", enc, dirRaw+"/"+fileRaw)
	}
}
