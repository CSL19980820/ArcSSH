// Package charset lists supported remote terminal and filename character encodings
// and provides streaming, control-sequence-safe, and round-trip-verified codecs.
package charset

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	"golang.org/x/text/transform"
)

// UTF8 is the default encoding name where no byte transcoding is required.
const UTF8 = "UTF-8"

// Encodings lists UTF-8 and the 11 supported legacy encodings.
var Encodings = []string{
	UTF8,
	"GB18030",
	"GBK",
	"GB2312",
	"Big5",
	"Shift_JIS",
	"EUC-JP",
	"EUC-KR",
	"ISO-8859-1",
	"ISO-8859-15",
	"Windows-1252",
	"KOI8-R",
}

// Search returns search keywords/aliases for an encoding picker.
func Search(name string) string {
	norm, ok := Normalize(name)
	if !ok {
		norm = UTF8
	}
	switch norm {
	case "GB18030":
		return "gb chinese simplified gb18030 gbk cp936 中文 简体"
	case "GBK":
		return "gb chinese simplified gbk cp936 中文 简体"
	case "GB2312":
		return "gb chinese simplified gb2312 中文 简体"
	case "Big5":
		return "big5 chinese traditional cp950 中文 繁體"
	case "Shift_JIS":
		return "shift_jis sjis japanese cp932 日本語"
	case "EUC-JP":
		return "euc-jp eucjp japanese 日本語"
	case "EUC-KR":
		return "euc-kr euckr korean cp949 한국어"
	case "ISO-8859-1":
		return "iso-8859-1 latin1 latin-1 western"
	case "ISO-8859-15":
		return "iso-8859-15 latin9 latin-9 western euro"
	case "Windows-1252":
		return "windows-1252 cp1252 western"
	case "KOI8-R":
		return "koi8-r cyrillic russian русский"
	default:
		return "utf-8 utf8 unicode"
	}
}

// Normalize canonicalizes an encoding name or common alias. Empty string maps to UTF-8.
func Normalize(name string) (string, bool) {
	key := strings.ToLower(strings.TrimSpace(name))
	switch key {
	case "", "utf-8", "utf8":
		return UTF8, true
	case "gb18030":
		return "GB18030", true
	case "gbk", "cp936":
		return "GBK", true
	case "gb2312":
		return "GB2312", true
	case "big5", "cp950":
		return "Big5", true
	case "shift_jis", "shift-jis", "sjis", "cp932":
		return "Shift_JIS", true
	case "euc-jp", "eucjp":
		return "EUC-JP", true
	case "euc-kr", "euckr", "cp949":
		return "EUC-KR", true
	case "iso-8859-1", "iso8859-1", "latin1", "latin-1":
		return "ISO-8859-1", true
	case "iso-8859-15", "iso8859-15", "latin9", "latin-9":
		return "ISO-8859-15", true
	case "windows-1252", "cp1252":
		return "Windows-1252", true
	case "koi8-r", "koi8r":
		return "KOI8-R", true
	default:
		return "", false
	}
}

// Valid reports whether name is a supported encoding (empty maps to UTF-8).
func Valid(name string) bool {
	_, ok := Normalize(name)
	return ok
}

func codec(name string) encoding.Encoding {
	norm, ok := Normalize(name)
	if !ok {
		return nil
	}
	switch norm {
	case "", UTF8:
		return nil
	case "GB18030":
		return simplifiedchinese.GB18030
	case "GBK":
		return simplifiedchinese.GBK
	case "GB2312":
		// GB2312 is a strict subset of GBK; x/text decodes/encodes via GBK.
		return simplifiedchinese.GBK
	case "Big5":
		return traditionalchinese.Big5
	case "Shift_JIS":
		return japanese.ShiftJIS
	case "EUC-JP":
		return japanese.EUCJP
	case "EUC-KR":
		return korean.EUCKR
	case "ISO-8859-1":
		return charmap.ISO8859_1
	case "ISO-8859-15":
		return charmap.ISO8859_15
	case "Windows-1252":
		return charmap.Windows1252
	case "KOI8-R":
		return charmap.KOI8R
	default:
		return nil
	}
}

// DecodeFilename decodes a raw server filename or slash-separated path segment-by-segment
// with round-trip verification. Segments that are already valid UTF-8 or fail round-trip
// verification are preserved byte-for-byte so server path identity is never corrupted.
func DecodeFilename(raw, name string) string {
	enc := codec(name)
	if enc == nil || raw == "" || utf8.ValidString(raw) {
		return raw
	}
	if !strings.Contains(raw, "/") {
		return decodeName(raw, enc)
	}
	parts := strings.Split(raw, "/")
	for i, part := range parts {
		parts[i] = decodeName(part, enc)
	}
	return strings.Join(parts, "/")
}

func decodeName(raw string, enc encoding.Encoding) string {
	if raw == "" || utf8.ValidString(raw) {
		return raw
	}
	decoded, err := enc.NewDecoder().String(raw)
	if err != nil || strings.ContainsRune(decoded, utf8.RuneError) {
		return raw
	}
	if back, err := enc.NewEncoder().String(decoded); err != nil || back != raw {
		return raw
	}
	return decoded
}

// EncodeFilename encodes a UTF-8 display filename or slash-separated path into
// the legacy server encoding, verifying round-trip fidelity so unrepresentable
// characters never silently create a different file on the server.
func EncodeFilename(text, name string) (string, error) {
	enc := codec(name)
	if enc == nil {
		return text, nil
	}
	if !utf8.ValidString(text) {
		return "", fmt.Errorf("%q is not valid UTF-8 text for %s", text, name)
	}
	encoded, err := enc.NewEncoder().String(text)
	if err != nil {
		return "", fmt.Errorf("%q contains characters unrepresentable in %s", text, name)
	}
	if back, err := enc.NewDecoder().String(encoded); err != nil || back != text {
		return "", fmt.Errorf("%q failed round-trip verification in %s", text, name)
	}
	return encoded, nil
}

// Decoder converts a remote byte stream into UTF-8 across packet boundaries,
// holding incomplete trailing multibyte bytes until the next Append or Flush.
type Decoder struct {
	name        string
	transformer transform.Transformer
	pending     []byte
	active      bool
}

// NewDecoder constructs a streaming decoder for name (empty or UTF-8 returns a passthrough decoder).
func NewDecoder(name string) *Decoder {
	norm, ok := Normalize(name)
	if !ok {
		norm = UTF8
	}
	enc := codec(norm)
	d := &Decoder{name: norm}
	if enc != nil {
		d.transformer = enc.NewDecoder()
		d.active = true
	}
	return d
}

// Name returns the normalized encoding name this decoder uses.
func (d *Decoder) Name() string { return d.name }

// Active reports whether byte transcoding is active (false for UTF-8).
func (d *Decoder) Active() bool { return d.active }

// Append decodes src to UTF-8 and appends the decoded bytes to dst.
// Incomplete trailing multibyte bytes are retained internally for the next Append.
func (d *Decoder) Append(dst, src []byte) []byte {
	if !d.active {
		return append(dst, src...)
	}
	if len(d.pending) > 0 {
		combined := make([]byte, 0, len(d.pending)+len(src))
		combined = append(combined, d.pending...)
		combined = append(combined, src...)
		src = combined
		d.pending = d.pending[:0]
	}
	if len(src) == 0 {
		return dst
	}
	buf := make([]byte, 0, len(src)*2+8)
	for len(src) > 0 {
		nDst, nSrc, err := d.transformer.Transform(buf[len(buf):cap(buf)], src, false)
		buf = buf[:len(buf)+nDst]
		src = src[nSrc:]
		switch err {
		case transform.ErrShortDst:
			grown := make([]byte, len(buf), max(cap(buf)*2, len(buf)+64))
			copy(grown, buf)
			buf = grown
		case transform.ErrShortSrc:
			d.pending = append(d.pending[:0], src...)
			return append(dst, buf...)
		case nil:
			return append(dst, buf...)
		default:
			if nSrc == 0 && len(src) > 0 {
				buf = utf8.AppendRune(buf, utf8.RuneError)
				src = src[1:]
			}
		}
	}
	return append(dst, buf...)
}

// Flush finishes any buffered incomplete trailing bytes at EOF (emitting replacement runes if needed).
func (d *Decoder) Flush(dst []byte) []byte {
	if !d.active || len(d.pending) == 0 {
		return dst
	}
	buf := make([]byte, len(d.pending)*4+8)
	nDst, _, _ := d.transformer.Transform(buf, d.pending, true)
	d.pending = d.pending[:0]
	return append(dst, buf[:nDst]...)
}

// Reset discards any buffered incomplete suffix and resets transformer state.
func (d *Decoder) Reset() {
	d.pending = d.pending[:0]
	if d.transformer != nil {
		d.transformer.Reset()
	}
}

// EncodeInput converts UTF-8 terminal input into the remote encoding while leaving
// C0 control bytes, DEL (0x7f), and ESC (0x1b) control sequences untouched.
// Any character unrepresentable in the target encoding falls back to its original UTF-8
// bytes instead of failing or dropping input.
func EncodeInput(p []byte, name string) []byte {
	enc := codec(name)
	if enc == nil || len(p) == 0 {
		return p
	}
	out := make([]byte, 0, len(p))
	start := 0
	flush := func(end int) {
		if end <= start {
			return
		}
		seg := p[start:end]
		converted, err := enc.NewEncoder().Bytes(seg)
		if err == nil {
			out = append(out, converted...)
			return
		}
		// Fallback rune-by-rune so representable characters still transcode while
		// unrepresentable characters retain their original UTF-8 bytes.
		encoder := enc.NewEncoder()
		for len(seg) > 0 {
			r, size := utf8.DecodeRune(seg)
			if r == utf8.RuneError && size <= 1 {
				out = append(out, seg[0])
				seg = seg[1:]
				continue
			}
			encoder.Reset()
			if c, rErr := encoder.Bytes(seg[:size]); rErr == nil {
				out = append(out, c...)
			} else {
				out = append(out, seg[:size]...)
			}
			seg = seg[size:]
		}
	}
	for i, b := range p {
		if b < 0x20 || b == 0x7f || b == 0x1b {
			flush(i)
			out = append(out, b)
			start = i + 1
		}
	}
	flush(len(p))
	return out
}
