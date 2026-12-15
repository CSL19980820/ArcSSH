package sftp

import (
	"arcssh/internal/charset"
	"arcssh/internal/model"
	"strings"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

// NormalizeFilenameEncoding normalizes a remote filename encoding preference.
// Supports UTF-8 and all 11 legacy encodings from internal/charset, falling back to "utf-8".
func NormalizeFilenameEncoding(enc string) string {
	norm, ok := charset.Normalize(enc)
	if !ok || norm == charset.UTF8 {
		return "utf-8"
	}
	return strings.ToLower(norm)
}

// DecodeRemoteFilename decodes a raw remote filename/path into UTF-8 using segment-by-segment
// round-trip verification so unrepresentable or mixed UTF-8 segments keep their exact raw bytes.
func DecodeRemoteFilename(raw, encoding string) string {
	if raw == "" {
		return raw
	}
	norm := NormalizeFilenameEncoding(encoding)
	if norm == "utf-8" {
		return raw
	}
	return charset.DecodeFilename(raw, norm)
}

// EncodeRemoteFilename converts a UTF-8 display path/name back to raw server bytes
// for legacy encodings. If displayPath already holds non-UTF-8 raw bytes (such as RawPath)
// or contains characters unrepresentable in encoding, it returns displayPath unchanged.
func EncodeRemoteFilename(displayPath, encoding string) string {
	if displayPath == "" {
		return displayPath
	}
	norm := NormalizeFilenameEncoding(encoding)
	if norm == "utf-8" || !utf8.ValidString(displayPath) {
		return displayPath
	}
	asciiOnly := true
	for i := 0; i < len(displayPath); i++ {
		if displayPath[i] >= 0x80 {
			asciiOnly = false
			break
		}
	}
	if asciiOnly {
		return displayPath
	}
	encoded, err := charset.EncodeFilename(displayPath, norm)
	if err != nil {
		return displayPath
	}
	return encoded
}

// EncodeRemoteFilenameStrict encodes a UTF-8 display name/path to the configured server
// encoding and returns an error when any character cannot round-trip faithfully.
// Raw non-UTF-8 server paths (RawPath) pass through unchanged.
func EncodeRemoteFilenameStrict(displayPath, encoding string) (string, error) {
	if displayPath == "" {
		return displayPath, nil
	}
	norm := NormalizeFilenameEncoding(encoding)
	if norm == "utf-8" || !utf8.ValidString(displayPath) {
		return displayPath, nil
	}
	return charset.EncodeFilename(displayPath, norm)
}

// ListAllWithEncoding lists all entries (including dot-files) while applying optional filename decoding
// and populating RawPath with the exact raw server byte path.
func ListAllWithEncoding(c *sftp.Client, dir, filenameEncoding string) ([]model.SftpEntry, error) {
	return ListWithEncoding(c, dir, true, filenameEncoding)
}

// ListWithEncoding lists a remote directory while applying optional filename decoding
// and populating RawPath with the exact raw server byte path.
func ListWithEncoding(c *sftp.Client, dir string, showHidden bool, filenameEncoding string) ([]model.SftpEntry, error) {
	enc := NormalizeFilenameEncoding(filenameEncoding)
	return listWithEncodingCore(c, dir, showHidden, enc)
}
