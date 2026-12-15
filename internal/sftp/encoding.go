package sftp

import (
	"arcssh/internal/model"
	"strings"
	"unicode/utf8"

	"github.com/pkg/sftp"
	"golang.org/x/text/encoding/simplifiedchinese"
)

// NormalizeFilenameEncoding normalizes a remote filename encoding preference.
func NormalizeFilenameEncoding(enc string) string {
	switch strings.ToLower(strings.TrimSpace(enc)) {
	case "gbk", "gb18030", "gb2312":
		return "gb18030"
	default:
		return "utf-8"
	}
}

// DecodeRemoteFilename converts a raw remote filename/path encoded in GB18030 into UTF-8.
// Valid UTF-8 or non-GB18030 settings are returned unchanged.
func DecodeRemoteFilename(raw, encoding string) string {
	if raw == "" || NormalizeFilenameEncoding(encoding) != "gb18030" {
		return raw
	}
	if utf8.ValidString(raw) {
		return raw
	}
	decoded, err := simplifiedchinese.GB18030.NewDecoder().String(raw)
	if err != nil {
		return strings.ToValidUTF8(raw, "\uFFFD")
	}
	return decoded
}

// EncodeRemoteFilename converts a UTF-8 display path/name back to raw GB18030 bytes
// when communicating with legacy GBK/GB18030 remote servers.
func EncodeRemoteFilename(displayPath, encoding string) string {
	if displayPath == "" || NormalizeFilenameEncoding(encoding) != "gb18030" {
		return displayPath
	}
	// Pure ASCII paths are identical in UTF-8 and GB18030.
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
	encoded, err := simplifiedchinese.GB18030.NewEncoder().String(displayPath)
	if err != nil {
		return displayPath
	}
	return encoded
}

// ListAllWithEncoding lists all entries (including dot-files) while applying optional GB18030 filename decoding.
func ListAllWithEncoding(c *sftp.Client, dir, filenameEncoding string) ([]model.SftpEntry, error) {
	return ListWithEncoding(c, dir, true, filenameEncoding)
}

// ListWithEncoding lists a remote directory while applying optional GB18030 filename decoding.
func ListWithEncoding(c *sftp.Client, dir string, showHidden bool, filenameEncoding string) ([]model.SftpEntry, error) {
	enc := NormalizeFilenameEncoding(filenameEncoding)
	return listWithEncodingCore(c, dir, showHidden, enc)
}
