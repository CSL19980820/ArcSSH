package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/pkg/sftp"
	"golang.org/x/text/encoding/simplifiedchinese"
)

var errFileTooLarge = errors.New("file exceeds configured edit size limit")

type sizedStringReader struct {
	*strings.Reader
	size int64
}

// Size lets pkg/sftp's File.ReadFrom issue up to 64 concurrent write packets.
func (r sizedStringReader) Size() int64 { return r.size }

type cappedBufferWriter struct {
	buf     *bytes.Buffer
	maxSize int64
	written int64
}

func (w *cappedBufferWriter) Write(p []byte) (int, error) {
	if int64(len(p)) > w.maxSize-w.written {
		return 0, errFileTooLarge
	}
	n, err := w.buf.Write(p)
	w.written += int64(n)
	return n, err
}

func checkSize(size int64, maxMB int) error {
	if size > int64(maxMB)<<20 {
		return fmt.Errorf("file is %d bytes, configured limit is %d MiB", size, maxMB)
	}
	return nil
}

func fillEditableStat(v *model.EditableFile, info os.FileInfo) {
	v.Size = info.Size()
	v.ModTime = info.ModTime().UnixMilli()
	v.Mode = info.Mode().String()
	v.PermOctal = fmt.Sprintf("%04o", octalPerm(info.Mode()))
}

func readFile(c *sftp.Client, target string, maxMB int, stopOnBinary bool) (v model.EditableFile, data []byte, err error) {
	v = model.EditableFile{Path: target, MaxSizeMB: maxMB}
	info, err := c.Stat(target)
	if err != nil {
		return v, nil, err
	}
	fillEditableStat(&v, info)
	if err := checkSize(v.Size, maxMB); err != nil {
		return v, nil, err
	}
	if !info.Mode().IsRegular() {
		return v, nil, fmt.Errorf("%q is not a regular file", target)
	}
	f, err := c.Open(target)
	if err != nil {
		return v, nil, err
	}
	defer func() { err = errors.Join(err, f.Close()) }()

	const probeLimit = 8192
	maxBytes := int64(maxMB) << 20
	var raw []byte
	if v.Size < probeLimit {
		probeLen := min(max(int(v.Size)+1, 512), probeLimit)
		raw = make([]byte, probeLen)
	} else {
		bufCap := int(min(v.Size+bytes.MinRead, maxBytes+bytes.MinRead))
		raw = make([]byte, probeLimit, max(bufCap, probeLimit))
	}
	n, err := io.ReadFull(f, raw)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		return v, nil, err
	}
	v.IsBinary = bytes.IndexByte(raw[:n], 0) >= 0
	if stopOnBinary && v.IsBinary {
		return v, nil, nil
	}
	if n < len(raw) {
		v.Size = int64(n)
		return v, raw[:n], nil
	}
	buf := bytes.NewBuffer(raw[:n])
	// Use sftp.File.WriteTo directly (without LimitReader wrapper) so pkg/sftp
	// runs its 64-request concurrent read pipeline for the remainder of the file.
	cw := &cappedBufferWriter{buf: buf, maxSize: maxBytes - int64(n)}
	if _, err = f.WriteTo(cw); err != nil {
		if errors.Is(err, errFileTooLarge) {
			return v, nil, checkSize(maxBytes+1, maxMB)
		}
		return v, nil, err
	}
	out := buf.Bytes()
	if len(raw) < probeLimit {
		v.IsBinary = bytes.IndexByte(out[:min(len(out), probeLimit)], 0) >= 0
		if stopOnBinary && v.IsBinary {
			return v, nil, nil
		}
	}
	v.Size = int64(len(out))
	return v, out, checkSize(v.Size, maxMB)
}

func ReadText(c *sftp.Client, target string, maxMB int) (string, error) {
	_, data, err := readFile(c, target, maxMB, false)
	if err != nil {
		return "", err
	}
	if !utf8.Valid(data) {
		return "", errors.New("file is not valid UTF-8 text")
	}
	return string(data), nil
}

func ReadEditable(c *sftp.Client, target string, force bool, maxMB int) (model.EditableFile, error) {
	return ReadEditableWithEncoding(c, target, force, "", maxMB)
}

// ReadEditableWithEncoding decodes a remote file using an explicit encoding ("utf-8" or "gbk")
// or auto-detects UTF-8 vs GB18030 when encoding is empty.
func ReadEditableWithEncoding(c *sftp.Client, target string, force bool, encoding string, maxMB int) (model.EditableFile, error) {
	enc := strings.ToLower(strings.TrimSpace(encoding))
	switch enc {
	case "", "utf-8", "utf8", "gbk", "gb18030":
	default:
		return model.EditableFile{Path: target, MaxSizeMB: maxMB}, fmt.Errorf("unknown encoding %q", encoding)
	}
	v, data, err := readFile(c, target, maxMB, !force)
	if err != nil || v.IsBinary && !force {
		return v, err
	}
	switch enc {
	case "utf-8", "utf8":
		v.Encoding = "utf-8"
		if utf8.Valid(data) {
			v.Content = string(data)
		} else {
			v.Content = strings.ToValidUTF8(string(data), "\uFFFD")
		}
		return v, nil
	case "gbk", "gb18030":
		decoded, decErr := simplifiedchinese.GB18030.NewDecoder().Bytes(data)
		if decErr != nil {
			return v, decErr
		}
		v.Encoding = "gbk"
		v.Content = string(decoded)
		return v, nil
	default:
		v.Encoding = "utf-8"
		if !utf8.Valid(data) {
			data, err = simplifiedchinese.GB18030.NewDecoder().Bytes(data)
			if err != nil {
				return v, err
			}
			v.Encoding = "gbk"
		}
		v.Content = string(data)
		return v, nil
	}
}

func encodeEditableContent(content, encoding string, maxMB int) (string, error) {
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "gbk", "gb18030":
		value, err := simplifiedchinese.GB18030.NewEncoder().String(content)
		if err != nil {
			return "", err
		}
		content = value
	case "utf8", "utf-8", "":
		if !utf8.ValidString(content) {
			return "", errors.New("content is not valid UTF-8 text")
		}
	default:
		return "", fmt.Errorf("unknown encoding %q", encoding)
	}
	if err := checkSize(int64(len(content)), maxMB); err != nil {
		return "", err
	}
	return content, nil
}

func WriteEditable(c *sftp.Client, target, content, encoding string, maxMB int) error {
	encoded, err := encodeEditableContent(content, encoding, maxMB)
	if err != nil {
		return err
	}
	return writeFile(c, target, encoded, true)
}

func saveResultFromInfo(saved, conflict bool, info os.FileInfo) model.SftpSaveResult {
	return model.SftpSaveResult{
		Saved:     saved,
		Conflict:  conflict,
		ModTime:   info.ModTime().UnixMilli(),
		Size:      info.Size(),
		Mode:      info.Mode().String(),
		PermOctal: fmt.Sprintf("%04o", octalPerm(info.Mode())),
	}
}

// WriteEditableChecked performs baseline conflict detection, atomic write, and metadata refresh
// in a single Stat -> write -> Stat round-trip sequence.
func WriteEditableChecked(c *sftp.Client, target, content, encoding string, maxMB int, expectedModTime, expectedSize int64) (model.SftpSaveResult, error) {
	encoded, err := encodeEditableContent(content, encoding, maxMB)
	if err != nil {
		return model.SftpSaveResult{}, err
	}
	info, statErr := c.Stat(target)
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return model.SftpSaveResult{}, statErr
	}
	if expectedModTime > 0 || expectedSize >= 0 {
		if errors.Is(statErr, os.ErrNotExist) {
			return model.SftpSaveResult{Saved: false, Conflict: true}, nil
		}
		if info != nil {
			actualModTime := info.ModTime().UnixMilli()
			actualSize := info.Size()
			if (expectedModTime > 0 && actualModTime != expectedModTime) || (expectedSize >= 0 && actualSize != expectedSize) {
				return saveResultFromInfo(false, true, info), nil
			}
		}
	}
	if err := writeFileWithStat(c, target, encoded, true, info, statErr); err != nil {
		return model.SftpSaveResult{}, err
	}
	afterInfo, err := c.Stat(target)
	if err != nil {
		return model.SftpSaveResult{}, err
	}
	return saveResultFromInfo(true, false, afterInfo), nil
}

func WriteText(c *sftp.Client, target, content string, maxMB int) error {
	if err := checkSize(int64(len(content)), maxMB); err != nil {
		return err
	}
	if !utf8.ValidString(content) {
		return errors.New("content is not valid UTF-8 text")
	}
	return writeFile(c, target, content, false)
}

func writeStringConcurrent(f *sftp.File, content string) error {
	if len(content) == 0 {
		return nil
	}
	_, err := f.ReadFrom(sizedStringReader{Reader: strings.NewReader(content), size: int64(len(content))})
	return err
}

func writeFile(c *sftp.Client, target, content string, direct bool) error {
	info, statErr := c.Stat(target)
	return writeFileWithStat(c, target, content, direct, info, statErr)
}

func writeFileWithStat(c *sftp.Client, target, content string, direct bool, info os.FileInfo, statErr error) (err error) {
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}
	temp := path.Join(path.Dir(target), ".arcssh-"+uuid.NewString())
	f, err := c.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		var status *sftp.StatusError
		denied := errors.Is(err, os.ErrPermission) || errors.As(err, &status) && status.FxCode() == sftp.ErrSSHFxFailure && strings.Contains(strings.ToLower(status.Error()), "permission denied")
		if !direct || !denied || info == nil || !info.Mode().IsRegular() {
			return err
		}
		f, err = c.OpenFile(target, os.O_WRONLY|os.O_TRUNC)
		if err != nil {
			return err
		}
		err = writeStringConcurrent(f, content)
		return errors.Join(err, f.Close())
	}
	defer func() {
		if err != nil {
			if cleanupErr := c.Remove(temp); cleanupErr != nil && !errors.Is(cleanupErr, os.ErrNotExist) {
				err = errors.Join(err, fmt.Errorf("remove temporary file: %w", cleanupErr))
			}
		}
	}()
	writeErr := writeStringConcurrent(f, content)
	if err = errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	if info != nil {
		mode := info.Mode() & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky)
		if err = c.Chmod(temp, mode); err != nil {
			return err
		}
	}
	return replace(c, temp, target)
}

// TailResult holds a bounded trailing-line or byte-range excerpt from a remote file.
type TailResult struct {
	Path        string `json:"path"`
	Content     string `json:"content"`
	FileSize    int64  `json:"fileSize"`
	OffsetBytes int64  `json:"offsetBytes"`
	BytesRead   int    `json:"bytesRead"`
	Lines       int    `json:"lines"`
	Truncated   bool   `json:"truncated"`
	HasMore     bool   `json:"hasMore"`
}

const maxTailReadBytes = 256 * 1024

// ReadTail reads either the last N lines or a bounded byte range of a remote file without loading huge logs into memory.
func ReadTail(c *sftp.Client, target string, lines int, offsetBytes int64, maxBytes int) (TailResult, error) {
	info, err := c.Stat(target)
	if err != nil {
		return TailResult{}, err
	}
	if !info.Mode().IsRegular() {
		return TailResult{}, fmt.Errorf("%q is not a regular file", target)
	}
	fileSize := info.Size()
	res := TailResult{Path: target, FileSize: fileSize}
	if fileSize == 0 {
		return res, nil
	}

	f, err := c.Open(target)
	if err != nil {
		return TailResult{}, err
	}
	defer f.Close()

	// Ranged read mode when offsetBytes > 0 or maxBytes > 0 without explicit tail lines.
	if offsetBytes > 0 || (maxBytes > 0 && lines <= 0) {
		if offsetBytes < 0 {
			offsetBytes = 0
		}
		if offsetBytes >= fileSize {
			res.OffsetBytes = fileSize
			return res, nil
		}
		if maxBytes <= 0 {
			maxBytes = 64 * 1024
		}
		maxBytes = min(maxBytes, maxTailReadBytes)
		if _, err := f.Seek(offsetBytes, io.SeekStart); err != nil {
			return TailResult{}, err
		}
		data, err := io.ReadAll(io.LimitReader(f, int64(maxBytes)))
		if err != nil {
			return TailResult{}, err
		}
		if bytes.IndexByte(data[:min(len(data), 8192)], 0) >= 0 {
			return TailResult{}, errors.New("file appears to be binary")
		}
		text := string(data)
		if !utf8.Valid(data) {
			if decoded, decErr := simplifiedchinese.GB18030.NewDecoder().Bytes(data); decErr == nil {
				text = string(decoded)
			} else {
				text = strings.ToValidUTF8(text, "\uFFFD")
			}
		}
		res.Content = text
		res.OffsetBytes = offsetBytes
		res.BytesRead = len(data)
		res.Lines = strings.Count(text, "\n")
		if len(text) > 0 && !strings.HasSuffix(text, "\n") {
			res.Lines++
		}
		res.HasMore = offsetBytes+int64(len(data)) < fileSize
		res.Truncated = res.HasMore
		return res, nil
	}

	// Trailing lines mode (default 100, max 1000).
	if lines <= 0 {
		lines = 100
	}
	lines = min(lines, 1000)
	window := int64(maxTailReadBytes)
	if maxBytes > 0 && int64(maxBytes) < window {
		window = int64(maxBytes)
	}
	start := max(int64(0), fileSize-window)
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return TailResult{}, err
	}
	data, err := io.ReadAll(io.LimitReader(f, window))
	if err != nil {
		return TailResult{}, err
	}
	if bytes.IndexByte(data[:min(len(data), 8192)], 0) >= 0 {
		return TailResult{}, errors.New("file appears to be binary")
	}
	// If we started mid-file, drop the potentially partial first line.
	if start > 0 {
		if nl := bytes.IndexByte(data, '\n'); nl >= 0 && nl+1 < len(data) {
			data = data[nl+1:]
			start += int64(nl + 1)
		}
	}
	// Keep only the last `lines` lines.
	trimmed := bytes.TrimSuffix(data, []byte("\n"))
	parts := bytes.Split(trimmed, []byte("\n"))
	clipped := start > 0
	if len(parts) > lines {
		parts = parts[len(parts)-lines:]
		clipped = true
	}
	joined := bytes.Join(parts, []byte("\n"))
	if bytes.HasSuffix(data, []byte("\n")) && len(joined) > 0 {
		joined = append(joined, '\n')
	}
	text := string(joined)
	if !utf8.Valid(joined) {
		if decoded, decErr := simplifiedchinese.GB18030.NewDecoder().Bytes(joined); decErr == nil {
			text = string(decoded)
		} else {
			text = strings.ToValidUTF8(text, "\uFFFD")
		}
	}
	res.Content = text
	res.OffsetBytes = max(int64(0), fileSize-int64(len(joined)))
	res.BytesRead = len(joined)
	res.Lines = len(parts)
	res.Truncated = clipped
	res.HasMore = start > 0
	return res, nil
}
