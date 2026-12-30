package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/pkg/sftp"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/transform"
)

const (
	LargeFileProbeBytes            = 8192
	LargeFileLineBoundaryLimit     = 64 * 1024
	LargeFileInitialWindowBytes    = 96 * 1024
	LargeFileDefaultWindowBytes    = 256 * 1024
	LargeFileMinWindowBytes        = 32 * 1024
	LargeFileMaxWindowBytes        = 1024 * 1024
	LargeFileStreamBufferBytes     = 1024 * 1024
	LargeFileMaxHitTextRunes       = 320
	largeFileMaxLineCarryBytes     = 4 * 1024 * 1024
	largeFileMaxSingleLineBytes    = 16 * 1024 * 1024
	largeFileRecommendLogThreshold = 2 * 1024 * 1024
	largeFilePoolPerClientMax      = 8
	largeFilePoolGlobalMax         = 32
	largeFilePoolIdleTTL           = 30 * time.Second
)

// ErrLineOffsetMismatch indicates a precomputed line byte offset did not align on a newline boundary.
var ErrLineOffsetMismatch = errors.New("line byte offset does not align to line start")

var (
	errStreamSearchStop = errors.New("stream search stop")
	errLineFound        = errors.New("stream target line found")
)

type handleKey struct {
	client *sftp.Client
	target string
}

type pooledReadHandle struct {
	key      handleKey
	file     *sftp.File
	lastUsed time.Time
	inUse    int
	evicted  bool
	// Last observed size and timestamp. Protected by largeReadPool.mu.
	size    int64
	modTime int64
	hasInfo bool
}

type readHandlePool struct {
	mu        sync.Mutex
	entries   map[handleKey]*pooledReadHandle
	reapTimer *time.Timer
}

var largeReadPool = &readHandlePool{
	entries: make(map[handleKey]*pooledReadHandle),
}

func (p *readHandlePool) scheduleReapLocked() {
	if len(p.entries) == 0 {
		if p.reapTimer != nil {
			p.reapTimer.Stop()
			p.reapTimer = nil
		}
		return
	}
	if p.reapTimer != nil {
		return
	}
	p.reapTimer = time.AfterFunc(largeFilePoolIdleTTL, p.reapExpired)
}

func (p *readHandlePool) reapExpired() {
	now := time.Now()
	var toClose []*sftp.File

	p.mu.Lock()
	p.reapTimer = nil
	for key, entry := range p.entries {
		if entry.inUse == 0 && now.Sub(entry.lastUsed) >= largeFilePoolIdleTTL {
			delete(p.entries, key)
			entry.evicted = true
			toClose = append(toClose, entry.file)
		}
	}
	p.scheduleReapLocked()
	p.mu.Unlock()

	for _, f := range toClose {
		_ = f.Close()
	}
}

func (p *readHandlePool) evictOverflowLocked(c *sftp.Client) []*sftp.File {
	var toClose []*sftp.File
	var clientEntries []*pooledReadHandle
	for _, entry := range p.entries {
		if entry.key.client == c {
			clientEntries = append(clientEntries, entry)
		}
	}
	for len(clientEntries) > largeFilePoolPerClientMax {
		victimIdx := -1
		for i, entry := range clientEntries {
			if entry.inUse == 0 && (victimIdx < 0 || entry.lastUsed.Before(clientEntries[victimIdx].lastUsed)) {
				victimIdx = i
			}
		}
		if victimIdx < 0 {
			for i, entry := range clientEntries {
				if victimIdx < 0 || entry.lastUsed.Before(clientEntries[victimIdx].lastUsed) {
					victimIdx = i
				}
			}
		}
		victim := clientEntries[victimIdx]
		delete(p.entries, victim.key)
		victim.evicted = true
		if victim.inUse == 0 {
			toClose = append(toClose, victim.file)
		}
		clientEntries = append(clientEntries[:victimIdx], clientEntries[victimIdx+1:]...)
	}

	for len(p.entries) > largeFilePoolGlobalMax {
		var victim *pooledReadHandle
		for _, entry := range p.entries {
			if entry.inUse == 0 && (victim == nil || entry.lastUsed.Before(victim.lastUsed)) {
				victim = entry
			}
		}
		if victim == nil {
			for _, entry := range p.entries {
				if victim == nil || entry.lastUsed.Before(victim.lastUsed) {
					victim = entry
				}
			}
		}
		if victim == nil {
			break
		}
		delete(p.entries, victim.key)
		victim.evicted = true
		if victim.inUse == 0 {
			toClose = append(toClose, victim.file)
		}
	}
	return toClose
}

func acquireLargeReadHandle(c *sftp.Client, target string) (entry *pooledReadHandle, f *sftp.File, pooled bool, err error) {
	now := time.Now()
	key := handleKey{client: c, target: target}

	var staleFile *sftp.File
	largeReadPool.mu.Lock()
	if existing, ok := largeReadPool.entries[key]; ok {
		if existing.inUse == 0 && now.Sub(existing.lastUsed) >= largeFilePoolIdleTTL {
			delete(largeReadPool.entries, key)
			existing.evicted = true
			staleFile = existing.file
		} else {
			existing.inUse++
			existing.lastUsed = now
			largeReadPool.mu.Unlock()
			return existing, existing.file, true, nil
		}
	}
	largeReadPool.mu.Unlock()

	if staleFile != nil {
		_ = staleFile.Close()
	}

	entry, f, err = openLargeReadHandle(c, target)
	return entry, f, false, err
}

func cachedLargeReadHandle(c *sftp.Client, target string) *pooledReadHandle {
	largeReadPool.mu.Lock()
	defer largeReadPool.mu.Unlock()
	return largeReadPool.entries[handleKey{client: c, target: target}]
}

// Explicit opens and jumps must resolve the name again, even if the old file
// was replaced in the same second with one of exactly the same size.
func openLargeReadHandle(c *sftp.Client, target string) (*pooledReadHandle, *sftp.File, error) {
	previous := cachedLargeReadHandle(c, target)
	opened, err := c.Open(target)
	if err != nil {
		return nil, nil, err
	}
	return cacheLargeReadHandle(c, target, opened, previous), opened, nil
}

func cacheLargeReadHandle(c *sftp.Client, target string, opened *sftp.File, previous *pooledReadHandle) *pooledReadHandle {
	now := time.Now()
	key := handleKey{client: c, target: target}
	newEntry := &pooledReadHandle{
		key:      key,
		file:     opened,
		lastUsed: now,
		inUse:    1,
	}

	var replacedFile *sftp.File
	largeReadPool.mu.Lock()
	// A concurrent refresh or invalidation wins over an older, slower scan.
	if existing := largeReadPool.entries[key]; existing != previous {
		newEntry.evicted = true
		largeReadPool.mu.Unlock()
		return newEntry
	} else if existing != nil {
		// Readers already using the old descriptor close it on last release.
		existing.evicted = true
		if existing.inUse == 0 {
			replacedFile = existing.file
		}
	}
	largeReadPool.entries[key] = newEntry
	evictedFiles := largeReadPool.evictOverflowLocked(c)
	largeReadPool.scheduleReapLocked()
	largeReadPool.mu.Unlock()

	if replacedFile != nil {
		_ = replacedFile.Close()
	}
	for _, ef := range evictedFiles {
		_ = ef.Close()
	}
	return newEntry
}

func (entry *pooledReadHandle) rememberInfo(size, modTime int64) {
	largeReadPool.mu.Lock()
	entry.size, entry.modTime, entry.hasInfo = size, modTime, true
	largeReadPool.mu.Unlock()
}

func (entry *pooledReadHandle) replaced(info os.FileInfo) bool {
	largeReadPool.mu.Lock()
	defer largeReadPool.mu.Unlock()
	return entry.hasInfo && (info.Size() < entry.size ||
		(info.Size() == entry.size && info.ModTime().UnixMilli() != entry.modTime))
}

func releaseLargeReadHandle(entry *pooledReadHandle, broken bool) {
	if entry == nil {
		return
	}
	var toClose *sftp.File
	largeReadPool.mu.Lock()
	if broken && !entry.evicted {
		if cur, ok := largeReadPool.entries[entry.key]; ok && cur == entry {
			delete(largeReadPool.entries, entry.key)
		}
		entry.evicted = true
	}
	if entry.inUse > 0 {
		entry.inUse--
	}
	entry.lastUsed = time.Now()
	if entry.evicted && entry.inUse == 0 {
		toClose = entry.file
	}
	largeReadPool.scheduleReapLocked()
	largeReadPool.mu.Unlock()

	if toClose != nil {
		_ = toClose.Close()
	}
}

// InvalidateLargeFileHandle evicts any cached read-only handle for (c, target) so writes/deletes never serve stale bytes.
func InvalidateLargeFileHandle(c *sftp.Client, target string) {
	if c == nil || target == "" {
		return
	}
	key := handleKey{client: c, target: target}
	var toClose *sftp.File
	largeReadPool.mu.Lock()
	if entry, ok := largeReadPool.entries[key]; ok {
		delete(largeReadPool.entries, key)
		entry.evicted = true
		if entry.inUse == 0 {
			toClose = entry.file
		}
	}
	largeReadPool.scheduleReapLocked()
	largeReadPool.mu.Unlock()
	if toClose != nil {
		_ = toClose.Close()
	}
}

// CloseClientLargeFileHandles evicts and closes all cached read-only handles belonging to c.
func CloseClientLargeFileHandles(c *sftp.Client) {
	if c == nil {
		return
	}
	var toClose []*sftp.File
	largeReadPool.mu.Lock()
	for key, entry := range largeReadPool.entries {
		if key.client == c {
			delete(largeReadPool.entries, key)
			entry.evicted = true
			if entry.inUse == 0 {
				toClose = append(toClose, entry.file)
			}
		}
	}
	largeReadPool.scheduleReapLocked()
	largeReadPool.mu.Unlock()
	for _, f := range toClose {
		_ = f.Close()
	}
}

// LargeFileMeta describes metadata and probing hints for a remote file without loading it fully.
type LargeFileMeta struct {
	Path               string `json:"path"`
	Size               int64  `json:"size"`
	ModTime            int64  `json:"modTime"`
	Mode               string `json:"mode"`
	PermOctal          string `json:"permOctal"`
	IsBinary           bool   `json:"isBinary"`
	Encoding           string `json:"encoding"`
	IsLikelyLog        bool   `json:"isLikelyLog"`
	RecommendLargeMode bool   `json:"recommendLargeMode"`
	EditableLimitBytes int64  `json:"editableLimitBytes"`
}

// FileChunkRequest specifies a bounded byte-window read over a remote file.
type FileChunkRequest struct {
	Mode          string  `json:"mode"`
	Offset        int64   `json:"offset"`
	Percent       float64 `json:"percent"`
	WindowBytes   int     `json:"windowBytes"`
	Encoding      string  `json:"encoding"`
	Direction     string  `json:"direction"`
	KnownFileSize int64   `json:"knownFileSize,omitempty"`
	SkipStat      bool    `json:"skipStat,omitempty"`
}

// SmartOpenFileRequest combines probing, mode selection, and initial payload fetching into one round-trip sequence.
type SmartOpenFileRequest struct {
	ModeHint           string `json:"modeHint,omitempty"`
	Encoding           string `json:"encoding,omitempty"`
	ForceBinary        bool   `json:"forceBinary,omitempty"`
	InitialWindowBytes int    `json:"initialWindowBytes,omitempty"`
}

// SmartOpenFileResponse returns either an editable full document or the first large-file window in a single call.
type SmartOpenFileResponse struct {
	Mode       string              `json:"mode"`
	Meta       LargeFileMeta       `json:"meta"`
	Editable   *model.EditableFile `json:"editable,omitempty"`
	Chunk      *FileChunkResponse  `json:"chunk,omitempty"`
	DurationMs int64               `json:"durationMs"`
}

// FileChunkResponse returns a decoded, boundary-aligned window of a remote file.
type FileChunkResponse struct {
	Path             string `json:"path"`
	Content          string `json:"content"`
	FileSize         int64  `json:"fileSize"`
	ModTime          int64  `json:"modTime"`
	Encoding         string `json:"encoding"`
	IsBinary         bool   `json:"isBinary"`
	StartOffset      int64  `json:"startOffset"`
	EndOffset        int64  `json:"endOffset"`
	BytesRead        int    `json:"bytesRead"`
	LineCount        int    `json:"lineCount"`
	StartLine        int64  `json:"startLine"`
	LineNumberExact  bool   `json:"lineNumberExact"`
	HasPrev          bool   `json:"hasPrev"`
	HasNext          bool   `json:"hasNext"`
	Rotated          bool   `json:"rotated"`
	DurationMs       int64  `json:"durationMs"`
	TargetByteOffset int64  `json:"targetByteOffset"`
	TargetLineNumber int64  `json:"targetLineNumber"`
}

// LargeFileSearchRequest configures a remote or SFTP-streamed text/regex search.
type LargeFileSearchRequest struct {
	Query         string `json:"query"`
	IsRegex       bool   `json:"isRegex"`
	CaseSensitive bool   `json:"caseSensitive"`
	WholeWord     bool   `json:"wholeWord"`
	MaxHits       int    `json:"maxHits"`
	Encoding      string `json:"encoding"`
	TimeoutMs     int    `json:"timeoutMs"`
}

// LargeFileHit describes one matched line with rune-indexed match offsets inside truncated Text.
type LargeFileHit struct {
	LineNumber  int64  `json:"lineNumber"`
	ByteOffset  int64  `json:"byteOffset"`
	Text        string `json:"text"`
	MatchStart  int    `json:"matchStart"`
	MatchLength int    `json:"matchLength"`
}

// LargeFileSearchResponse holds search results and execution metadata.
type LargeFileSearchResponse struct {
	Path       string         `json:"path"`
	Engine     string         `json:"engine"`
	DurationMs int64          `json:"durationMs"`
	TotalHits  int            `json:"totalHits"`
	Truncated  bool           `json:"truncated"`
	FileSize   int64          `json:"fileSize"`
	Hits       []LargeFileHit `json:"hits"`
}

// ClampWindowBytes clamps windowBytes into [32KiB, 1MiB], defaulting to 256KiB.
func ClampWindowBytes(windowBytes int) int {
	if windowBytes <= 0 {
		return LargeFileDefaultWindowBytes
	}
	if windowBytes < LargeFileMinWindowBytes {
		return LargeFileMinWindowBytes
	}
	if windowBytes > LargeFileMaxWindowBytes {
		return LargeFileMaxWindowBytes
	}
	return windowBytes
}

// ClampSearchMaxHits clamps maxHits into [1, 2000], defaulting to 500.
func ClampSearchMaxHits(maxHits int) int {
	if maxHits <= 0 {
		return 500
	}
	if maxHits < 1 {
		return 1
	}
	if maxHits > 2000 {
		return 2000
	}
	return maxHits
}

// ClampSearchTimeoutMs clamps timeoutMs into [1000, 30000], defaulting to 8000.
func ClampSearchTimeoutMs(timeoutMs int) int {
	if timeoutMs <= 0 {
		return 8000
	}
	if timeoutMs < 1000 {
		return 1000
	}
	if timeoutMs > 30000 {
		return 30000
	}
	return timeoutMs
}

// NormalizeLargeFileEncoding normalizes explicit encoding requests to "utf-8", "gbk", or "" (auto).
func NormalizeLargeFileEncoding(encoding string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "":
		return "", nil
	case "utf-8", "utf8":
		return "utf-8", nil
	case "gbk", "gb18030", "gb2312":
		return "gbk", nil
	default:
		return "", fmt.Errorf("unknown encoding %q", encoding)
	}
}

// IsLikelyLogPath reports whether a remote path or filename looks like a log file.
func IsLikelyLogPath(remotePath string) bool {
	norm := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(remotePath), `\`, "/"))
	if norm == "" {
		return false
	}
	if strings.Contains(norm, "/log/") || strings.Contains(norm, "/logs/") ||
		strings.HasPrefix(norm, "log/") || strings.HasPrefix(norm, "logs/") {
		return true
	}
	base := path.Base(norm)
	if base == "" || base == "." || base == "/" {
		return false
	}
	if strings.HasSuffix(base, ".log") || strings.HasSuffix(base, ".out") || strings.HasSuffix(base, ".err") {
		return true
	}
	if strings.Contains(base, ".log.") {
		return true
	}
	switch base {
	case "syslog", "messages", "dmesg", "catalina.out":
		return true
	default:
		return false
	}
}

func trimTrailingPartialUTF8(data []byte) []byte {
	if len(data) == 0 {
		return data
	}
	limit := min(3, len(data))
	for drop := 1; drop <= limit; drop++ {
		lead := data[len(data)-drop]
		if (lead & 0xC0) == 0x80 {
			continue
		}
		need := utf8SeqLen(lead)
		if need > drop {
			return data[:len(data)-drop]
		}
		return data
	}
	return data
}

func utf8SeqLen(lead byte) int {
	switch {
	case lead < 0x80:
		return 1
	case (lead & 0xE0) == 0xC0:
		return 2
	case (lead & 0xF0) == 0xE0:
		return 3
	case (lead & 0xF8) == 0xF0:
		return 4
	default:
		return 1
	}
}

func hasNonASCII(data []byte) bool {
	for _, b := range data {
		if b >= 0x80 {
			return true
		}
	}
	return false
}

func detectProbeBinaryAndEncoding(probe []byte, truncatedTail bool, midLineStart bool) (isBinary bool, encoding string) {
	isBinary = bytes.IndexByte(probe, 0) >= 0
	if isBinary || len(probe) == 0 {
		return isBinary, "utf-8"
	}
	utf8Sample := probe
	if truncatedTail {
		utf8Sample = trimTrailingPartialUTF8(utf8Sample)
	}
	if utf8.Valid(utf8Sample) {
		return false, "utf-8"
	}
	if midLineStart {
		if skip := alignUTF8Head(utf8Sample); skip > 0 && skip < len(utf8Sample) {
			trimmed := utf8Sample[skip:]
			if hasNonASCII(trimmed) && utf8.Valid(trimmed) {
				return false, "utf-8"
			}
		}
	}
	gbSample := probe
	if truncatedTail && len(probe) > 1 {
		// Drop up to 3 bytes if probe stopped mid-GB18030 sequence.
		for drop := range 4 {
			if drop >= len(probe) {
				break
			}
			cand := probe[:len(probe)-drop]
			if decoded, err := simplifiedchinese.GB18030.NewDecoder().Bytes(cand); err == nil && !bytes.ContainsRune(decoded, '\uFFFD') {
				return false, "gbk"
			}
		}
	}
	if decoded, err := simplifiedchinese.GB18030.NewDecoder().Bytes(gbSample); err == nil && !bytes.ContainsRune(decoded, '\uFFFD') {
		return false, "gbk"
	}
	return false, "utf-8"
}

// InspectLargeFile inspects remote file attributes and probes up to 8192 bytes for binary/encoding detection.
func InspectLargeFile(c *sftp.Client, target string, editableLimitBytes int64) (LargeFileMeta, error) {
	info, err := c.Stat(target)
	if err != nil {
		return LargeFileMeta{}, err
	}
	if !info.Mode().IsRegular() {
		return LargeFileMeta{}, fmt.Errorf("%q is not a regular file", target)
	}
	size := info.Size()
	var probe []byte
	if size > 0 {
		f, err := c.Open(target)
		if err != nil {
			return LargeFileMeta{}, err
		}
		defer f.Close()

		toRead := min(size, int64(LargeFileProbeBytes))
		buf := make([]byte, toRead)
		n, readErr := io.ReadFull(f, buf)
		if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
			return LargeFileMeta{}, readErr
		}
		probe = buf[:n]
	}

	isBinary, encoding := detectProbeBinaryAndEncoding(probe, size > int64(len(probe)), false)
	likelyLog := IsLikelyLogPath(target)
	recommend := size > editableLimitBytes || (likelyLog && size > largeFileRecommendLogThreshold)

	return LargeFileMeta{
		Path:               target,
		Size:               size,
		ModTime:            info.ModTime().UnixMilli(),
		Mode:               info.Mode().String(),
		PermOctal:          fmt.Sprintf("%04o", octalPerm(info.Mode())),
		IsBinary:           isBinary,
		Encoding:           encoding,
		IsLikelyLog:        likelyLog,
		RecommendLargeMode: recommend,
		EditableLimitBytes: editableLimitBytes,
	}, nil
}

func readFileRangeAt(f *sftp.File, offset int64, length int) ([]byte, error) {
	if length <= 0 {
		return nil, nil
	}
	buf := make([]byte, length)
	n, err := f.ReadAt(buf, offset)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, err
	}
	return buf[:n], nil
}

func statLargeHandle(c *sftp.Client, f *sftp.File, target string) (os.FileInfo, error) {
	info, err := f.Stat()
	if err == nil {
		return info, nil
	}
	if errors.Is(err, sftp.ErrSSHFxOpUnsupported) || strings.Contains(strings.ToLower(err.Error()), "unsupported") {
		return c.Stat(target)
	}
	return nil, err
}

func clampInitialWindowBytes(windowBytes int) int {
	if windowBytes <= 0 {
		return LargeFileInitialWindowBytes
	}
	return ClampWindowBytes(windowBytes)
}

// alignUTF8Head trims leading UTF-8 continuation bytes (10xxxxxx) at chunk start.
func alignUTF8Head(data []byte) int {
	skip := 0
	for skip < 3 && skip < len(data) && (data[skip]&0xC0) == 0x80 {
		skip++
	}
	if skip == len(data) {
		return 0
	}
	return skip
}

// alignUTF8Tail trims an incomplete trailing UTF-8 multibyte sequence.
func alignUTF8Tail(data []byte) int {
	if len(data) == 0 {
		return 0
	}
	limit := min(4, len(data))
	for back := 1; back <= limit; back++ {
		idx := len(data) - back
		b := data[idx]
		if (b & 0xC0) == 0x80 {
			continue
		}
		need := utf8SeqLen(b)
		if back < need {
			return idx
		}
		return len(data)
	}
	return len(data)
}

func alignGBKHead(data []byte) int {
	if len(data) == 0 || data[0] < 0x30 {
		return 0
	}
	// Limit probe to the first safe ASCII delimiter (<0x30) or up to 256 bytes.
	probeEnd := min(len(data), 256)
	for i := 0; i < probeEnd; i++ {
		if data[i] < 0x30 && i > 0 {
			probeEnd = i + 1
			break
		}
	}
	probe := data[:probeEnd]
	dec := simplifiedchinese.GB18030.NewDecoder()
	dst := make([]byte, len(probe)*4+8)
	for skip := 0; skip <= 3 && skip < len(probe); skip++ {
		cand := probe[skip:]
		dec.Reset()
		nDst, _, err := dec.Transform(dst, cand, false)
		if (err == nil || errors.Is(err, transform.ErrShortSrc)) && !bytes.ContainsRune(dst[:nDst], '\uFFFD') {
			return skip
		}
	}
	return 0
}

func alignGBKTail(data []byte) int {
	if len(data) == 0 {
		return 0
	}
	// Find the last safe anchor (<0x30) that cannot appear inside any GB18030 multibyte char.
	anchor := max(0, len(data)-128)
	for i := len(data) - 1; i >= anchor; i-- {
		if data[i] < 0x30 {
			anchor = i + 1
			break
		}
	}
	tail := data[anchor:]
	if len(tail) == 0 {
		return len(data)
	}
	dec := simplifiedchinese.GB18030.NewDecoder()
	dst := make([]byte, len(tail)*4+8)
	dec.Reset()
	_, nSrc, err := dec.Transform(dst, tail, false)
	if errors.Is(err, transform.ErrShortSrc) && nSrc <= len(tail) && len(tail)-nSrc <= 3 {
		return anchor + nSrc
	}
	return len(data)
}

func decodeChunkBytes(data []byte, explicitEnc string, truncatedEnd bool) (content string, resolvedEnc string) {
	if len(data) == 0 {
		if explicitEnc == "gbk" {
			return "", "gbk"
		}
		return "", "utf-8"
	}
	enc := explicitEnc
	if enc == "" {
		_, enc = detectProbeBinaryAndEncoding(data[:min(len(data), LargeFileProbeBytes)], len(data) > LargeFileProbeBytes || truncatedEnd, false)
	}
	if enc == "gbk" {
		if decoded, err := simplifiedchinese.GB18030.NewDecoder().Bytes(data); err == nil {
			return string(decoded), "gbk"
		}
		return strings.ToValidUTF8(string(data), "\uFFFD"), "gbk"
	}
	if utf8.Valid(data) {
		return string(data), "utf-8"
	}
	return strings.ToValidUTF8(string(data), "\uFFFD"), "utf-8"
}

func countTextLines(content string) int {
	if content == "" {
		return 0
	}
	n := strings.Count(content, "\n")
	if !strings.HasSuffix(content, "\n") {
		n++
	}
	return n
}

func clampInt64(v, minVal, maxVal int64) int64 {
	if v < minVal {
		return minVal
	}
	if v > maxVal {
		return maxVal
	}
	return v
}

func computeAroundWindow(anchor, win, fileSize int64) (int64, int64) {
	anchor = clampInt64(anchor, 0, fileSize)
	start := max(int64(0), anchor-win/2)
	end := min(fileSize, start+win)
	if end == fileSize {
		start = max(int64(0), end-win)
	}
	return start, end
}

// OpenFileSmart inspects and loads either full editable content or the initial large-file window
// within a single SFTP open/stat sequence, keeping large-file handles pooled for subsequent 1-RTT paging.
func OpenFileSmart(c *sftp.Client, target string, editableLimitBytes int64, req SmartOpenFileRequest) (SmartOpenFileResponse, error) {
	started := time.Now()
	modeHint := strings.ToLower(strings.TrimSpace(req.ModeHint))
	switch modeHint {
	case "", "auto", "edit", "large":
	default:
		return SmartOpenFileResponse{}, fmt.Errorf("unsupported open mode %q", req.ModeHint)
	}
	explicitEnc, err := NormalizeLargeFileEncoding(req.Encoding)
	if err != nil {
		return SmartOpenFileResponse{}, err
	}

	likelyLog := IsLikelyLogPath(target)
	if modeHint == "edit" {
		return openEditableSmart(c, target, editableLimitBytes, explicitEnc, req.ForceBinary, likelyLog, started)
	}

	entry, f, err := openLargeReadHandle(c, target)
	if err != nil {
		return SmartOpenFileResponse{}, err
	}
	info, statErr := statLargeHandle(c, f, target)
	if statErr != nil {
		releaseLargeReadHandle(entry, true)
		return SmartOpenFileResponse{}, statErr
	}
	if !info.Mode().IsRegular() {
		releaseLargeReadHandle(entry, true)
		return SmartOpenFileResponse{}, fmt.Errorf("%q is not a regular file", target)
	}

	fileSize := info.Size()
	modTime := info.ModTime().UnixMilli()
	modeStr := info.Mode().String()
	permOctal := fmt.Sprintf("%04o", octalPerm(info.Mode()))
	recommendLarge := fileSize > editableLimitBytes || (likelyLog && fileSize > largeFileRecommendLogThreshold)

	if modeHint != "large" && !recommendLarge {
		// Small non-large file: read full editable payload using this already-open handle, then evict from large-file pool.
		res, editErr := finishEditableWithHandle(f, target, info, fileSize, modTime, modeStr, permOctal, editableLimitBytes, explicitEnc, req.ForceBinary, likelyLog, started)
		releaseLargeReadHandle(entry, true)
		return res, editErr
	}

	entry.rememberInfo(fileSize, modTime)
	if fileSize == 0 {
		releaseLargeReadHandle(entry, false)
		encOut := explicitEnc
		if encOut == "" {
			encOut = "utf-8"
		}
		dur := time.Since(started).Milliseconds()
		meta := LargeFileMeta{
			Path:               target,
			Size:               0,
			ModTime:            modTime,
			Mode:               modeStr,
			PermOctal:          permOctal,
			IsBinary:           false,
			Encoding:           encOut,
			IsLikelyLog:        likelyLog,
			RecommendLargeMode: recommendLarge,
			EditableLimitBytes: editableLimitBytes,
		}
		chunk := FileChunkResponse{
			Path:            target,
			Content:         "",
			FileSize:        0,
			ModTime:         modTime,
			Encoding:        encOut,
			IsBinary:        false,
			StartOffset:     0,
			EndOffset:       0,
			BytesRead:       0,
			LineCount:       0,
			StartLine:       1,
			LineNumberExact: true,
			HasPrev:         false,
			HasNext:         false,
			Rotated:         false,
			DurationMs:      dur,
		}
		return SmartOpenFileResponse{
			Mode:       "large",
			Meta:       meta,
			Chunk:      &chunk,
			DurationMs: dur,
		}, nil
	}

	initWin := int64(clampInitialWindowBytes(req.InitialWindowBytes))
	var rawStart, rawEnd int64
	var alignHead, alignTail bool
	var targetOffset int64
	if likelyLog {
		rawEnd = fileSize
		rawStart = max(int64(0), fileSize-initWin)
		alignHead = rawStart > 0
		alignTail = false
		targetOffset = fileSize
	} else {
		rawStart = 0
		rawEnd = min(fileSize, initWin)
		alignHead = false
		alignTail = rawEnd < fileSize
		targetOffset = 0
	}

	chunk, readErr := readAlignedChunk(f, target, fileSize, modTime, rawStart, rawEnd, alignHead, alignTail, false, explicitEnc, targetOffset, 0, -1, started)
	if readErr != nil {
		releaseLargeReadHandle(entry, true)
		return SmartOpenFileResponse{}, readErr
	}
	releaseLargeReadHandle(entry, false)

	meta := LargeFileMeta{
		Path:               target,
		Size:               fileSize,
		ModTime:            modTime,
		Mode:               modeStr,
		PermOctal:          permOctal,
		IsBinary:           chunk.IsBinary,
		Encoding:           chunk.Encoding,
		IsLikelyLog:        likelyLog,
		RecommendLargeMode: recommendLarge,
		EditableLimitBytes: editableLimitBytes,
	}
	dur := time.Since(started).Milliseconds()
	chunk.DurationMs = dur
	if chunk.IsBinary && !req.ForceBinary {
		return SmartOpenFileResponse{
			Mode:       "large",
			Meta:       meta,
			DurationMs: dur,
		}, nil
	}
	return SmartOpenFileResponse{
		Mode:       "large",
		Meta:       meta,
		Chunk:      &chunk,
		DurationMs: dur,
	}, nil
}

func openEditableSmart(c *sftp.Client, target string, editableLimitBytes int64, explicitEnc string, forceBinary bool, likelyLog bool, started time.Time) (SmartOpenFileResponse, error) {
	f, err := c.Open(target)
	if err != nil {
		return SmartOpenFileResponse{}, err
	}
	defer f.Close()

	info, err := statLargeHandle(c, f, target)
	if err != nil {
		return SmartOpenFileResponse{}, err
	}
	if !info.Mode().IsRegular() {
		return SmartOpenFileResponse{}, fmt.Errorf("%q is not a regular file", target)
	}
	return finishEditableWithHandle(
		f,
		target,
		info,
		info.Size(),
		info.ModTime().UnixMilli(),
		info.Mode().String(),
		fmt.Sprintf("%04o", octalPerm(info.Mode())),
		editableLimitBytes,
		explicitEnc,
		forceBinary,
		likelyLog,
		started,
	)
}

func finishEditableWithHandle(
	f *sftp.File,
	target string,
	info os.FileInfo,
	fileSize int64,
	modTime int64,
	modeStr string,
	permOctal string,
	editableLimitBytes int64,
	explicitEnc string,
	forceBinary bool,
	likelyLog bool,
	started time.Time,
) (SmartOpenFileResponse, error) {
	maxMB := max(1, int(editableLimitBytes>>20))
	if editableLimitBytes > 0 && fileSize > editableLimitBytes {
		return SmartOpenFileResponse{}, fmt.Errorf("file is %d bytes, configured limit is %d MiB", fileSize, maxMB)
	}

	var data []byte
	if fileSize > 0 {
		var readErr error
		data, readErr = readFileRangeAt(f, 0, int(fileSize))
		if readErr != nil {
			return SmartOpenFileResponse{}, readErr
		}
		fileSize = int64(len(data))
		if editableLimitBytes > 0 && fileSize > editableLimitBytes {
			return SmartOpenFileResponse{}, fmt.Errorf("file is %d bytes, configured limit is %d MiB", fileSize, maxMB)
		}
	}

	isBinary := bytes.IndexByte(data[:min(len(data), LargeFileProbeBytes)], 0) >= 0
	meta := LargeFileMeta{
		Path:               target,
		Size:               fileSize,
		ModTime:            modTime,
		Mode:               modeStr,
		PermOctal:          permOctal,
		IsBinary:           isBinary,
		Encoding:           "utf-8",
		IsLikelyLog:        likelyLog,
		RecommendLargeMode: fileSize > editableLimitBytes || (likelyLog && fileSize > largeFileRecommendLogThreshold),
		EditableLimitBytes: editableLimitBytes,
	}
	ed := &model.EditableFile{
		Path:      target,
		Size:      fileSize,
		ModTime:   modTime,
		Mode:      modeStr,
		PermOctal: permOctal,
		IsBinary:  isBinary,
		MaxSizeMB: maxMB,
	}
	if isBinary && !forceBinary {
		return SmartOpenFileResponse{
			Mode:       "edit",
			Meta:       meta,
			Editable:   ed,
			DurationMs: time.Since(started).Milliseconds(),
		}, nil
	}

	switch explicitEnc {
	case "utf-8":
		ed.Encoding = "utf-8"
		if utf8.Valid(data) {
			ed.Content = string(data)
		} else {
			ed.Content = strings.ToValidUTF8(string(data), "\uFFFD")
		}
	case "gbk":
		decoded, decErr := simplifiedchinese.GB18030.NewDecoder().Bytes(data)
		if decErr != nil {
			return SmartOpenFileResponse{}, decErr
		}
		ed.Encoding = "gbk"
		ed.Content = string(decoded)
	default:
		ed.Encoding = "utf-8"
		if !utf8.Valid(data) {
			decoded, decErr := simplifiedchinese.GB18030.NewDecoder().Bytes(data)
			if decErr != nil {
				return SmartOpenFileResponse{}, decErr
			}
			ed.Encoding = "gbk"
			ed.Content = string(decoded)
		} else {
			ed.Content = string(data)
		}
	}
	meta.Encoding = ed.Encoding
	return SmartOpenFileResponse{
		Mode:       "edit",
		Meta:       meta,
		Editable:   ed,
		DurationMs: time.Since(started).Milliseconds(),
	}, nil
}

// ReadLargeFileChunk reads a bounded, line- and character-aligned chunk from a remote file.
// Uses pooled read-only handles and optionally skips Stat on known-size offset/percent navigation.
func ReadLargeFileChunk(c *sftp.Client, target string, req FileChunkRequest) (FileChunkResponse, error) {
	started := time.Now()
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "head"
	}
	switch mode {
	case "head", "tail", "offset", "percent":
	default:
		return FileChunkResponse{}, fmt.Errorf("unsupported chunk mode %q", req.Mode)
	}

	dir := strings.ToLower(strings.TrimSpace(req.Direction))
	switch dir {
	case "", "forward", "backward", "around":
	default:
		return FileChunkResponse{}, fmt.Errorf("unsupported direction %q", req.Direction)
	}

	explicitEnc, err := NormalizeLargeFileEncoding(req.Encoding)
	if err != nil {
		return FileChunkResponse{}, err
	}

	winBytes := ClampWindowBytes(req.WindowBytes)
	win := int64(winBytes)

	allowSkipStat := req.SkipStat && req.KnownFileSize > 0 &&
		(mode == "percent" || (mode == "offset" && req.Offset <= req.KnownFileSize))

	resp, needRetryWithStat, err := readLargeFileChunkAttempt(c, target, req, mode, dir, explicitEnc, win, allowSkipStat, started)
	if err == nil && !needRetryWithStat {
		return resp, nil
	}
	if allowSkipStat {
		resp, _, err = readLargeFileChunkAttempt(c, target, req, mode, dir, explicitEnc, win, false, started)
		return resp, err
	}
	return FileChunkResponse{}, err
}

func readLargeFileChunkAttempt(
	c *sftp.Client,
	target string,
	req FileChunkRequest,
	mode string,
	dir string,
	explicitEnc string,
	win int64,
	skipStat bool,
	started time.Time,
) (resp FileChunkResponse, retryWithStat bool, err error) {
	var entry *pooledReadHandle
	var f *sftp.File
	var pooled bool
	if (mode == "head" || mode == "tail") && !req.SkipStat {
		entry, f, err = openLargeReadHandle(c, target)
	} else {
		entry, f, pooled, err = acquireLargeReadHandle(c, target)
	}
	if err != nil {
		return FileChunkResponse{}, false, err
	}

	var fileSize int64
	var modTime int64
	var rotated bool

	// Live tail follows the name, not the old descriptor after a rename.
	// Known-size paging still skips metadata, and idle polls need just one stat.
	followPath := pooled && !skipStat && mode == "offset" && (dir == "" || dir == "forward")
	if skipStat {
		fileSize = req.KnownFileSize
	} else {
		var info os.FileInfo
		var statErr error
		if followPath {
			info, statErr = c.Stat(target)
			if statErr == nil {
				rotated = req.Offset > info.Size() || entry.replaced(info)
			}
		} else {
			info, statErr = statLargeHandle(c, f, target)
		}
		if pooled && (statErr != nil || rotated) {
			releaseLargeReadHandle(entry, true)
			entry, f, err = openLargeReadHandle(c, target)
			if err != nil {
				return FileChunkResponse{}, false, err
			}
			info, statErr = statLargeHandle(c, f, target)
		}
		if statErr != nil {
			releaseLargeReadHandle(entry, true)
			return FileChunkResponse{}, false, statErr
		}
		if !info.Mode().IsRegular() {
			releaseLargeReadHandle(entry, true)
			return FileChunkResponse{}, false, fmt.Errorf("%q is not a regular file", target)
		}
		fileSize = info.Size()
		modTime = info.ModTime().UnixMilli()
		entry.rememberInfo(fileSize, modTime)
	}

	rotated = rotated || mode == "offset" && req.Offset > fileSize

	if fileSize == 0 {
		releaseLargeReadHandle(entry, false)
		encOut := explicitEnc
		if encOut == "" {
			encOut = "utf-8"
		}
		return FileChunkResponse{
			Path:            target,
			Content:         "",
			FileSize:        0,
			ModTime:         modTime,
			Encoding:        encOut,
			IsBinary:        false,
			StartOffset:     0,
			EndOffset:       0,
			BytesRead:       0,
			LineCount:       0,
			StartLine:       1,
			LineNumberExact: true,
			HasPrev:         false,
			HasNext:         false,
			Rotated:         rotated,
			DurationMs:      time.Since(started).Milliseconds(),
		}, false, nil
	}

	var rawStart, rawEnd int64
	var alignHead, alignTail bool
	var targetOffset int64

	switch mode {
	case "head":
		rawStart = 0
		rawEnd = min(fileSize, win)
		alignHead = false
		alignTail = rawEnd < fileSize
		targetOffset = 0

	case "tail":
		rawEnd = fileSize
		rawStart = max(int64(0), fileSize-win)
		alignHead = rawStart > 0
		alignTail = false
		targetOffset = fileSize

	case "percent":
		pct := req.Percent
		if pct < 0 {
			pct = 0
		}
		if pct > 100 {
			pct = 100
		}
		anchor := clampInt64(int64(float64(fileSize)*(pct/100.0)), 0, fileSize)
		targetOffset = anchor
		if dir == "" {
			if pct <= 0 {
				dir = "forward"
			} else if pct >= 100 {
				dir = "backward"
			} else {
				dir = "around"
			}
		}
		switch dir {
		case "backward":
			rawEnd = anchor
			if rawEnd == 0 {
				rawEnd = min(fileSize, win)
			}
			rawStart = max(int64(0), rawEnd-win)
			alignHead = rawStart > 0
			alignTail = rawEnd < fileSize
		case "around":
			rawStart, rawEnd = computeAroundWindow(anchor, win, fileSize)
			alignHead = rawStart > 0
			alignTail = rawEnd < fileSize
		default: // forward
			if anchor >= fileSize {
				rawEnd = fileSize
				rawStart = max(int64(0), fileSize-win)
				alignHead = rawStart > 0
				alignTail = false
			} else {
				rawStart = anchor
				rawEnd = min(fileSize, rawStart+win)
				alignHead = rawStart > 0
				alignTail = rawEnd < fileSize
			}
		}

	case "offset":
		if rotated {
			rawEnd = fileSize
			rawStart = max(int64(0), fileSize-win)
			alignHead = rawStart > 0
			alignTail = false
			targetOffset = fileSize
			break
		}
		off := max(int64(0), req.Offset)
		targetOffset = off
		if dir == "" {
			dir = "forward"
		}
		switch dir {
		case "forward":
			if off >= fileSize {
				releaseLargeReadHandle(entry, false)
				encOut := explicitEnc
				if encOut == "" {
					encOut = "utf-8"
				}
				return FileChunkResponse{
					Path:             target,
					Content:          "",
					FileSize:         fileSize,
					ModTime:          modTime,
					Encoding:         encOut,
					IsBinary:         false,
					StartOffset:      fileSize,
					EndOffset:        fileSize,
					BytesRead:        0,
					LineCount:        0,
					StartLine:        0,
					LineNumberExact:  false,
					HasPrev:          fileSize > 0,
					HasNext:          false,
					Rotated:          false,
					DurationMs:       time.Since(started).Milliseconds(),
					TargetByteOffset: fileSize,
				}, false, nil
			}
			rawStart = off
			rawEnd = min(fileSize, rawStart+win)
			// Forward paging should continue seamlessly from previous endOffset without skipping lines.
			alignHead = false
			alignTail = rawEnd < fileSize
		case "backward":
			if off == 0 {
				releaseLargeReadHandle(entry, false)
				encOut := explicitEnc
				if encOut == "" {
					encOut = "utf-8"
				}
				return FileChunkResponse{
					Path:             target,
					Content:          "",
					FileSize:         fileSize,
					ModTime:          modTime,
					Encoding:         encOut,
					IsBinary:         false,
					StartOffset:      0,
					EndOffset:        0,
					BytesRead:        0,
					LineCount:        0,
					StartLine:        1,
					LineNumberExact:  true,
					HasPrev:          false,
					HasNext:          fileSize > 0,
					Rotated:          false,
					DurationMs:       time.Since(started).Milliseconds(),
					TargetByteOffset: 0,
				}, false, nil
			}
			rawEnd = off
			rawStart = max(int64(0), rawEnd-win)
			alignHead = rawStart > 0
			// Keep previous startOffset intact unless rawEnd was mid-character (checked below).
			alignTail = false
		case "around":
			rawStart, rawEnd = computeAroundWindow(off, win, fileSize)
			alignHead = rawStart > 0
			alignTail = rawEnd < fileSize
		}
	}

	chunk, readErr := readAlignedChunk(f, target, fileSize, modTime, rawStart, rawEnd, alignHead, alignTail, rotated, explicitEnc, targetOffset, 0, -1, started)
	if readErr != nil {
		releaseLargeReadHandle(entry, true)
		if followPath && !rotated && errors.Is(readErr, io.ErrUnexpectedEOF) {
			// The old descriptor can have a final suffix before EOF. Never
			// append a partial range from it to the replacement file.
			tail, _, err := readLargeFileChunkAttempt(c, target, req, "tail", dir, explicitEnc, win, false, started)
			tail.Rotated = true
			return tail, false, err
		}
		return FileChunkResponse{}, skipStat, readErr
	}
	releaseLargeReadHandle(entry, false)
	return chunk, false, nil
}

func readAlignedChunk(
	f *sftp.File,
	target string,
	fileSize int64,
	modTime int64,
	rawStart int64,
	rawEnd int64,
	alignHead bool,
	alignTail bool,
	rotated bool,
	explicitEnc string,
	targetByteOffset int64,
	targetLineNumber int64,
	exactAnchorOffset int64,
	started time.Time,
) (FileChunkResponse, error) {
	readFrom := rawStart
	hasPeekPrev := false
	if rawStart > 0 {
		readFrom = rawStart - 1
		hasPeekPrev = true
	}
	readLen := int(rawEnd - readFrom)
	rawBuf, err := readFileRangeAt(f, readFrom, readLen)
	if err != nil {
		return FileChunkResponse{}, err
	}
	// Check before trimming partial lines or multibyte characters. Only a
	// short raw read indicates the advertised range no longer exists.
	if len(rawBuf) < readLen {
		return FileChunkResponse{}, io.ErrUnexpectedEOF
	}
	if exactAnchorOffset > 0 && rawBuf[exactAnchorOffset-readFrom-1] != '\n' {
		return FileChunkResponse{}, ErrLineOffsetMismatch
	}

	var prevByte byte
	data := rawBuf
	if hasPeekPrev {
		if len(rawBuf) == 0 {
			data = nil
		} else {
			prevByte = rawBuf[0]
			data = rawBuf[1:]
		}
	}

	alignedStart := rawStart
	alignedEnd := rawStart + int64(len(data))

	// Head alignment: if rawStart > 0 and previous byte wasn't '\n', align to next '\n'+1 within 64KiB.
	// When exactAnchorOffset >= 0 (JumpToLine), never advance past exactAnchorOffset so the target line stays inside the chunk.
	headAlignedOnNewline := rawStart == 0 || (hasPeekPrev && prevByte == '\n')
	if alignHead && !headAlignedOnNewline && len(data) > 0 {
		maxScan := min(len(data), LargeFileLineBoundaryLimit)
		if exactAnchorOffset >= rawStart {
			maxScan = min(maxScan, int(exactAnchorOffset-rawStart))
		}
		if maxScan > 0 {
			if nl := bytes.IndexByte(data[:maxScan], '\n'); nl >= 0 && nl+1 < len(data) {
				advance := nl + 1
				data = data[advance:]
				alignedStart += int64(advance)
				headAlignedOnNewline = true
			}
		}
	}

	// Tail alignment: if reading before EOF, snap backwards to the last '\n'+1 within 64KiB.
	tailAlignedOnNewline := alignedEnd >= fileSize || (len(data) > 0 && data[len(data)-1] == '\n')
	if alignTail && alignedEnd < fileSize && len(data) > 0 && !tailAlignedOnNewline {
		scanStart := max(0, len(data)-LargeFileLineBoundaryLimit)
		if exactAnchorOffset >= alignedStart {
			minKeep := int(exactAnchorOffset - alignedStart)
			if minKeep < len(data) {
				if nl := bytes.LastIndexByte(data[scanStart:], '\n'); nl >= 0 {
					cut := scanStart + nl + 1
					if cut > minKeep {
						data = data[:cut]
						alignedEnd = alignedStart + int64(cut)
						tailAlignedOnNewline = true
					}
				}
			}
		} else if nl := bytes.LastIndexByte(data[scanStart:], '\n'); nl >= 0 {
			cut := scanStart + nl + 1
			if cut > 0 {
				data = data[:cut]
				alignedEnd = alignedStart + int64(cut)
				tailAlignedOnNewline = true
			}
		}
	}

	// Resolve encoding after newline alignment using accurate probe truncation & mid-line signals.
	probeSlice := data[:min(len(data), LargeFileProbeBytes)]
	isBinary := bytes.IndexByte(probeSlice, 0) >= 0
	detectedEnc := explicitEnc
	if detectedEnc == "" {
		probeTruncated := len(data) > LargeFileProbeBytes || alignedEnd < fileSize
		midLineStart := alignedStart > 0 && !headAlignedOnNewline
		_, detectedEnc = detectProbeBinaryAndEncoding(probeSlice, probeTruncated, midLineStart)
	}

	// Multibyte character head protection when starting mid-line (e.g. >64KiB single line or offset mid-char).
	if alignedStart > 0 && !headAlignedOnNewline && len(data) > 0 && !isBinary {
		var skip int
		if detectedEnc == "gbk" {
			skip = alignGBKHead(data)
		} else {
			skip = alignUTF8Head(data)
		}
		if skip > 0 && skip < len(data) {
			data = data[skip:]
			alignedStart += int64(skip)
		}
	}

	// Multibyte character tail protection when ending mid-line (e.g. >64KiB single line).
	if alignedEnd < fileSize && !tailAlignedOnNewline && len(data) > 0 && !isBinary {
		var cut int
		if detectedEnc == "gbk" {
			cut = alignGBKTail(data)
		} else {
			cut = alignUTF8Tail(data)
		}
		if cut > 0 && cut < len(data) {
			data = data[:cut]
			alignedEnd = alignedStart + int64(cut)
		}
	}

	content, resolvedEnc := decodeChunkBytes(data, detectedEnc, alignedEnd < fileSize)
	lineCount := countTextLines(content)

	var startLine int64
	var lineExact bool
	switch {
	case exactAnchorOffset >= alignedStart && exactAnchorOffset <= alignedEnd && targetLineNumber >= 1:
		rel := int(exactAnchorOffset - alignedStart)
		linesBefore := bytes.Count(data[:rel], []byte{'\n'})
		startLine = targetLineNumber - int64(linesBefore)
		if startLine < 1 {
			startLine = 1
		}
		lineExact = true
	case alignedStart == 0:
		startLine = 1
		lineExact = true
	}

	return FileChunkResponse{
		Path:             target,
		Content:          content,
		FileSize:         fileSize,
		ModTime:          modTime,
		Encoding:         resolvedEnc,
		IsBinary:         isBinary,
		StartOffset:      alignedStart,
		EndOffset:        alignedEnd,
		BytesRead:        len(data),
		LineCount:        lineCount,
		StartLine:        startLine,
		LineNumberExact:  lineExact,
		HasPrev:          alignedStart > 0,
		HasNext:          alignedEnd < fileSize,
		Rotated:          rotated,
		DurationMs:       time.Since(started).Milliseconds(),
		TargetByteOffset: targetByteOffset,
		TargetLineNumber: targetLineNumber,
	}, nil
}

func isWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

func checkWholeWordBounds(s string, byteStart, byteEnd int) bool {
	if byteStart > 0 {
		prev, _ := utf8.DecodeLastRuneInString(s[:byteStart])
		if isWordRune(prev) {
			return false
		}
	}
	if byteEnd < len(s) {
		next, _ := utf8.DecodeRuneInString(s[byteEnd:])
		if isWordRune(next) {
			return false
		}
	}
	return true
}

func byteRangeToRuneRange(s string, byteStart, byteEnd int) (runeStart, runeLength int) {
	runeStart = utf8.RuneCountInString(s[:byteStart])
	runeLength = utf8.RuneCountInString(s[byteStart:byteEnd])
	return runeStart, runeLength
}

func isASCIIString(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func lowerASCIIByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func upperASCIIByte(b byte) byte {
	if b >= 'a' && b <= 'z' {
		return b - ('a' - 'A')
	}
	return b
}

func matchASCIIFoldBytes(a, b []byte) bool {
	for i := range b {
		if lowerASCIIByte(a[i]) != lowerASCIIByte(b[i]) {
			return false
		}
	}
	return true
}

// containsASCIIFold reports whether needle (which may contain ASCII letters) occurs in haystack case-insensitively.
func containsASCIIFold(haystack, needle []byte) bool {
	return indexASCIIFold(haystack, needle) >= 0
}

func indexASCIIFold(haystack, needle []byte) int {
	nLen := len(needle)
	if nLen == 0 {
		return 0
	}
	if nLen > len(haystack) {
		return -1
	}
	firstLo := lowerASCIIByte(needle[0])
	firstHi := upperASCIIByte(needle[0])
	last := lowerASCIIByte(needle[nLen-1])
	starts := haystack[:len(haystack)-nLen+1]
	// Each case advances independently. In particular, never rescan the suffix
	// for a missing uppercase letter after every lowercase candidate.
	next := func(start int, ch byte) int {
		if i := bytes.IndexByte(starts[start:], ch); i >= 0 {
			return start + i
		}
		return len(starts)
	}
	lo, hi := next(0, firstLo), len(starts)
	if firstHi != firstLo {
		hi = next(0, firstHi)
	}
	for i := min(lo, hi); i < len(starts); {
		if nLen == 1 || lowerASCIIByte(haystack[i+nLen-1]) == last &&
			matchASCIIFoldBytes(haystack[i+1:i+nLen-1], needle[1:nLen-1]) {
			return i
		}
		i++
		if i < len(starts) && lowerASCIIByte(starts[i]) == firstLo {
			continue
		}
		if lo < i {
			lo = next(i, firstLo)
		}
		if hi < i {
			hi = next(i, firstHi)
		}
		i = min(lo, hi)
	}
	return -1
}

type compiledLineMatcher struct {
	req             LargeFileSearchRequest
	re              *regexp.Regexp
	literalBytes    []byte
	literalASCII    bool
	literalFoldFast bool
}

// CompileLineMatcher validates search options and prepares an executable line matcher.
func CompileLineMatcher(req LargeFileSearchRequest) (*compiledLineMatcher, error) {
	if req.Query == "" {
		return &compiledLineMatcher{req: req}, nil
	}
	m := &compiledLineMatcher{req: req}
	if req.IsRegex {
		pat := req.Query
		if !req.CaseSensitive {
			pat = "(?i)" + pat
		}
		re, err := regexp.Compile(pat)
		if err != nil {
			return nil, fmt.Errorf("invalid regular expression: %w", err)
		}
		m.re = re
		return m, nil
	}

	m.literalBytes = []byte(req.Query)
	m.literalASCII = isASCIIString(req.Query)
	if !req.CaseSensitive {
		if m.literalASCII {
			m.literalFoldFast = true
		} else {
			re, err := regexp.Compile("(?i)" + regexp.QuoteMeta(req.Query))
			if err != nil {
				return nil, fmt.Errorf("compile case-insensitive matcher: %w", err)
			}
			m.re = re
		}
	}
	return m, nil
}

// MatchLine tests a UTF-8 line and returns rune-indexed (matchStart, matchLength) on the first valid hit.
func (m *compiledLineMatcher) MatchLine(line string) (matched bool, matchStart int, matchLength int) {
	if m == nil || m.req.Query == "" {
		return false, 0, 0
	}
	if m.re != nil {
		pos := 0
		for pos <= len(line) {
			loc := m.re.FindStringIndex(line[pos:])
			if loc == nil {
				return false, 0, 0
			}
			absStart := pos + loc[0]
			absEnd := pos + loc[1]
			if !m.req.WholeWord || checkWholeWordBounds(line, absStart, absEnd) {
				ms, ml := byteRangeToRuneRange(line, absStart, absEnd)
				return true, ms, ml
			}
			if loc[1] > 0 {
				pos += loc[1]
			} else {
				_, w := utf8.DecodeRuneInString(line[pos:])
				if w <= 0 {
					break
				}
				pos += w
			}
		}
		return false, 0, 0
	}

	if m.literalFoldFast {
		pos := 0
		hay := []byte(line)
		for pos <= len(hay) {
			idx := indexASCIIFold(hay[pos:], m.literalBytes)
			if idx < 0 {
				return false, 0, 0
			}
			absStart := pos + idx
			absEnd := absStart + len(m.literalBytes)
			if !m.req.WholeWord || checkWholeWordBounds(line, absStart, absEnd) {
				ms, ml := byteRangeToRuneRange(line, absStart, absEnd)
				return true, ms, ml
			}
			pos = absStart + max(1, len(m.literalBytes))
		}
		return false, 0, 0
	}

	// Case-sensitive literal match.
	pos := 0
	for pos <= len(line) {
		idx := strings.Index(line[pos:], m.req.Query)
		if idx < 0 {
			return false, 0, 0
		}
		absStart := pos + idx
		absEnd := absStart + len(m.req.Query)
		if !m.req.WholeWord || checkWholeWordBounds(line, absStart, absEnd) {
			ms, ml := byteRangeToRuneRange(line, absStart, absEnd)
			return true, ms, ml
		}
		pos = absStart + max(1, len(m.req.Query))
	}
	return false, 0, 0
}

// NormalizeSearchHitText centers and truncates hit text to at most 320 runes, adjusting matchStart accordingly.
func NormalizeSearchHitText(lineText string, matchStart, matchLength int) (string, int, int) {
	if matchStart < 0 {
		matchStart = 0
	}
	if matchLength < 0 {
		matchLength = 0
	}
	totalRunes := utf8.RuneCountInString(lineText)
	if totalRunes <= LargeFileMaxHitTextRunes {
		if matchStart > totalRunes {
			matchStart = totalRunes
		}
		if matchStart+matchLength > totalRunes {
			matchLength = totalRunes - matchStart
		}
		return lineText, matchStart, matchLength
	}
	runes := []rune(lineText)
	if matchStart > len(runes) {
		matchStart = len(runes)
	}
	if matchStart+matchLength > len(runes) {
		matchLength = len(runes) - matchStart
	}

	visibleMatchLen := min(matchLength, LargeFileMaxHitTextRunes)
	halfContext := (LargeFileMaxHitTextRunes - visibleMatchLen) / 2
	winStart := max(0, matchStart-halfContext)
	winEnd := winStart + LargeFileMaxHitTextRunes
	if winEnd > len(runes) {
		winEnd = len(runes)
		winStart = max(0, winEnd-LargeFileMaxHitTextRunes)
	}
	newMatchStart := matchStart - winStart
	newMatchLen := min(matchLength, winEnd-winStart-newMatchStart)
	return string(runes[winStart:winEnd]), newMatchStart, newMatchLen
}

func decodeSearchLine(rawLine []byte, enc string) string {
	trimmed := bytes.TrimSuffix(rawLine, []byte{'\r'})
	if len(trimmed) == 0 {
		return ""
	}
	if enc == "gbk" {
		if decoded, err := simplifiedchinese.GB18030.NewDecoder().Bytes(trimmed); err == nil {
			return string(decoded)
		}
	}
	if utf8.Valid(trimmed) {
		return string(trimmed)
	}
	return strings.ToValidUTF8(string(trimmed), "\uFFFD")
}

type streamSearchWriter struct {
	ctx              context.Context
	fileSize         int64
	req              LargeFileSearchRequest
	explicitEnc      string
	resolvedEnc      string
	matcher          *compiledLineMatcher
	maxHits          int
	hits             []LargeFileHit
	truncated        bool
	carry            []byte
	carryStartOffset int64
	streamOffset     int64
	lineNumber       int64
	canPrecheckLit   bool
	canBlockSkip     bool
	queryHasNewline  bool
}

func (sw *streamSearchWriter) blockCouldMatch(block []byte) bool {
	if sw.req.CaseSensitive {
		return bytes.Contains(block, sw.matcher.literalBytes)
	}
	return containsASCIIFold(block, sw.matcher.literalBytes)
}

func (sw *streamSearchWriter) processLine(rawLine []byte, lineOffset int64, lineNum int64) bool {
	if len(rawLine) > 0 && sw.canPrecheckLit {
		if sw.req.CaseSensitive {
			if !bytes.Contains(rawLine, sw.matcher.literalBytes) {
				return false
			}
		} else if sw.matcher.literalFoldFast {
			if !containsASCIIFold(rawLine, sw.matcher.literalBytes) {
				return false
			}
		}
	}
	lineText := decodeSearchLine(rawLine, sw.resolvedEnc)
	matched, matchStart, matchLength := sw.matcher.MatchLine(lineText)
	if !matched {
		return false
	}
	if len(sw.hits) >= sw.maxHits {
		sw.truncated = true
		return true
	}
	normText, normStart, normLen := NormalizeSearchHitText(lineText, matchStart, matchLength)
	sw.hits = append(sw.hits, LargeFileHit{
		LineNumber:  lineNum,
		ByteOffset:  lineOffset,
		Text:        normText,
		MatchStart:  normStart,
		MatchLength: normLen,
	})
	return false
}

func (sw *streamSearchWriter) Write(p []byte) (int, error) {
	if err := sw.ctx.Err(); err != nil {
		return 0, err
	}
	n := len(p)
	if n == 0 {
		return 0, nil
	}

	if sw.streamOffset == 0 && sw.resolvedEnc == "" {
		probeN := min(n, LargeFileProbeBytes)
		_, sw.resolvedEnc = detectProbeBinaryAndEncoding(p[:probeN], probeN < n || int64(n) < sw.fileSize, false)
		if sw.resolvedEnc == "gbk" {
			sw.canPrecheckLit = false
			sw.canBlockSkip = false
		}
	}

	pos := 0
	if len(sw.carry) > 0 {
		nlRel := bytes.IndexByte(p, '\n')
		if nlRel < 0 {
			if len(sw.carry) < largeFileMaxSingleLineBytes {
				take := min(n, largeFileMaxSingleLineBytes-len(sw.carry))
				sw.carry = append(sw.carry, p[:take]...)
			}
			if len(sw.carry) >= largeFileMaxSingleLineBytes {
				sw.canPrecheckLit = false
			}
			sw.streamOffset += int64(n)
			return n, nil
		}
		part := p[:nlRel]
		if len(sw.carry) < largeFileMaxSingleLineBytes {
			take := min(len(part), largeFileMaxSingleLineBytes-len(sw.carry))
			sw.carry = append(sw.carry, part[:take]...)
		}
		stop := sw.processLine(sw.carry, sw.carryStartOffset, sw.lineNumber)
		sw.carry = sw.carry[:0]
		sw.lineNumber++
		pos = nlRel + 1
		if stop {
			return n, errStreamSearchStop
		}
	}

	if pos < n && sw.canBlockSkip && !sw.queryHasNewline {
		rest := p[pos:]
		lastNL := bytes.LastIndexByte(rest, '\n')
		if lastNL >= 0 {
			fullPart := rest[:lastNL+1]
			if !sw.blockCouldMatch(fullPart) {
				sw.lineNumber += int64(bytes.Count(fullPart, []byte{'\n'}))
			} else {
				scanPos := 0
				for scanPos < len(fullPart) {
					nlRel := bytes.IndexByte(fullPart[scanPos:], '\n')
					rawLine := fullPart[scanPos : scanPos+nlRel]
					if sw.processLine(rawLine, sw.streamOffset+int64(pos+scanPos), sw.lineNumber) {
						return n, errStreamSearchStop
					}
					sw.lineNumber++
					scanPos += nlRel + 1
				}
			}
			pos += lastNL + 1
		}
		if pos < n {
			rem := p[pos:]
			sw.carryStartOffset = sw.streamOffset + int64(pos)
			take := min(len(rem), largeFileMaxSingleLineBytes)
			sw.carry = append(sw.carry[:0], rem[:take]...)
		}
		sw.streamOffset += int64(n)
		return n, nil
	}

	for pos < n {
		nlRel := bytes.IndexByte(p[pos:], '\n')
		if nlRel < 0 {
			rem := p[pos:]
			sw.carryStartOffset = sw.streamOffset + int64(pos)
			take := min(len(rem), largeFileMaxSingleLineBytes)
			sw.carry = append(sw.carry[:0], rem[:take]...)
			break
		}
		rawLine := p[pos : pos+nlRel]
		if sw.processLine(rawLine, sw.streamOffset+int64(pos), sw.lineNumber) {
			return n, errStreamSearchStop
		}
		sw.lineNumber++
		pos += nlRel + 1
	}

	sw.streamOffset += int64(n)
	return n, nil
}

// SearchLargeFileStream scans a remote file over SFTP using pkg/sftp's 64-request concurrent WriteTo pipeline,
// block-level SIMD prefiltering, and literal/regex/case-insensitive/whole-word matching.
func SearchLargeFileStream(ctx context.Context, c *sftp.Client, target string, req LargeFileSearchRequest) (LargeFileSearchResponse, error) {
	started := time.Now()
	if ctx == nil {
		ctx = context.Background()
	}
	explicitEnc, err := NormalizeLargeFileEncoding(req.Encoding)
	if err != nil {
		return LargeFileSearchResponse{}, err
	}
	if req.Query == "" {
		return LargeFileSearchResponse{
			Path:   target,
			Engine: "sftp-stream",
			Hits:   []LargeFileHit{},
		}, nil
	}

	matcher, err := CompileLineMatcher(req)
	if err != nil {
		return LargeFileSearchResponse{}, err
	}
	maxHits := ClampSearchMaxHits(req.MaxHits)

	f, err := c.Open(target)
	if err != nil {
		return LargeFileSearchResponse{}, err
	}
	defer f.Close()

	info, err := statLargeHandle(c, f, target)
	if err != nil {
		return LargeFileSearchResponse{}, err
	}
	if !info.Mode().IsRegular() {
		return LargeFileSearchResponse{}, fmt.Errorf("%q is not a regular file", target)
	}
	fileSize := info.Size()
	if fileSize == 0 {
		return LargeFileSearchResponse{
			Path:       target,
			Engine:     "sftp-stream",
			DurationMs: time.Since(started).Milliseconds(),
			FileSize:   0,
			Hits:       []LargeFileHit{},
		}, nil
	}

	canPrecheckLiteral := !req.IsRegex && explicitEnc != "gbk"
	if canPrecheckLiteral && explicitEnc == "" && !isASCIIString(req.Query) {
		canPrecheckLiteral = false
	}
	canBlockSkip := canPrecheckLiteral && (req.CaseSensitive || matcher.literalFoldFast)

	sw := &streamSearchWriter{
		ctx:             ctx,
		fileSize:        fileSize,
		req:             req,
		explicitEnc:     explicitEnc,
		resolvedEnc:     explicitEnc,
		matcher:         matcher,
		maxHits:         maxHits,
		hits:            make([]LargeFileHit, 0, min(maxHits, 64)),
		lineNumber:      1,
		canPrecheckLit:  canPrecheckLiteral,
		canBlockSkip:    canBlockSkip,
		queryHasNewline: strings.Contains(req.Query, "\n"),
	}

	_, writeErr := f.WriteTo(sw)
	if writeErr != nil && !errors.Is(writeErr, errStreamSearchStop) {
		return LargeFileSearchResponse{}, writeErr
	}

	if !sw.truncated && len(sw.carry) > 0 {
		if err := ctx.Err(); err != nil {
			return LargeFileSearchResponse{}, err
		}
		if sw.processLine(sw.carry, sw.carryStartOffset, sw.lineNumber) {
			sw.truncated = true
		}
	}

	return LargeFileSearchResponse{
		Path:       target,
		Engine:     "sftp-stream",
		DurationMs: time.Since(started).Milliseconds(),
		TotalHits:  len(sw.hits),
		Truncated:  sw.truncated,
		FileSize:   fileSize,
		Hits:       sw.hits,
	}, nil
}

type streamLineLocator struct {
	ctx            context.Context
	fileSize       int64
	targetLine     int64
	streamOffset   int64
	currentLine    int64
	lastLineOffset int64
}

func (l *streamLineLocator) Write(p []byte) (int, error) {
	if err := l.ctx.Err(); err != nil {
		return 0, err
	}
	n := len(p)
	if n == 0 {
		return 0, nil
	}
	if l.currentLine == l.targetLine {
		return n, errLineFound
	}

	blockEnd := l.streamOffset + int64(n)
	if blockEnd < l.fileSize {
		cnt := int64(bytes.Count(p, []byte{'\n'}))
		if cnt == 0 {
			l.streamOffset = blockEnd
			return n, nil
		}
		if l.currentLine+cnt < l.targetLine {
			l.currentLine += cnt
			if lastNL := bytes.LastIndexByte(p, '\n'); lastNL >= 0 {
				l.lastLineOffset = l.streamOffset + int64(lastNL+1)
			}
			l.streamOffset = blockEnd
			return n, nil
		}
	}

	pos := 0
	for pos < n {
		nlRel := bytes.IndexByte(p[pos:], '\n')
		if nlRel < 0 {
			break
		}
		nextOffset := l.streamOffset + int64(pos+nlRel+1)
		if nextOffset < l.fileSize {
			l.currentLine++
			l.lastLineOffset = nextOffset
			if l.currentLine == l.targetLine {
				l.streamOffset = blockEnd
				return n, errLineFound
			}
		}
		pos += nlRel + 1
	}
	l.streamOffset = blockEnd
	return n, nil
}

// LocateLineOffsetStream scans the file over pkg/sftp's 64-request concurrent WriteTo pipeline
// using vectorized newline counting to locate lineNumber with minimal allocations.
func LocateLineOffsetStream(ctx context.Context, c *sftp.Client, target string, lineNumber int64) (resolvedLine int64, byteOffset int64, fileSize int64, modTime int64, err error) {
	f, err := c.Open(target)
	if err != nil {
		return 0, 0, 0, 0, err
	}
	defer f.Close()
	return locateLineOffsetOnFile(ctx, c, f, target, lineNumber)
}

func locateLineOffsetOnFile(ctx context.Context, c *sftp.Client, f *sftp.File, target string, lineNumber int64) (resolvedLine int64, byteOffset int64, fileSize int64, modTime int64, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if lineNumber < 1 {
		lineNumber = 1
	}
	info, err := statLargeHandle(c, f, target)
	if err != nil {
		return 0, 0, 0, 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, 0, 0, 0, fmt.Errorf("%q is not a regular file", target)
	}
	fileSize = info.Size()
	modTime = info.ModTime().UnixMilli()
	if fileSize == 0 || lineNumber == 1 {
		return 1, 0, fileSize, modTime, nil
	}

	loc := &streamLineLocator{
		ctx:         ctx,
		fileSize:    fileSize,
		targetLine:  lineNumber,
		currentLine: 1,
	}
	_, writeErr := f.WriteTo(loc)
	if writeErr != nil && !errors.Is(writeErr, errLineFound) {
		return 0, 0, 0, 0, writeErr
	}
	return loc.currentLine, loc.lastLineOffset, fileSize, modTime, nil
}

// ReadLargeFileChunkAtLineOffset opens target and reads a window centered on a precomputed line offset.
// It verifies targetByteOffset aligns to a newline boundary when targetByteOffset > 0.
func ReadLargeFileChunkAtLineOffset(c *sftp.Client, target string, targetLineNumber, targetByteOffset int64, windowBytes int, encoding string) (FileChunkResponse, error) {
	started := time.Now()
	explicitEnc, err := NormalizeLargeFileEncoding(encoding)
	if err != nil {
		return FileChunkResponse{}, err
	}
	win := int64(ClampWindowBytes(windowBytes))
	if targetLineNumber < 1 {
		targetLineNumber = 1
	}
	if targetByteOffset < 0 {
		targetByteOffset = 0
	}

	entry, f, err := openLargeReadHandle(c, target)
	if err != nil {
		return FileChunkResponse{}, err
	}
	info, statErr := statLargeHandle(c, f, target)
	if statErr != nil {
		releaseLargeReadHandle(entry, true)
		return FileChunkResponse{}, statErr
	}
	if !info.Mode().IsRegular() {
		releaseLargeReadHandle(entry, true)
		return FileChunkResponse{}, fmt.Errorf("%q is not a regular file", target)
	}
	fileSize := info.Size()
	modTime := info.ModTime().UnixMilli()
	entry.rememberInfo(fileSize, modTime)

	if fileSize == 0 {
		releaseLargeReadHandle(entry, false)
		encOut := explicitEnc
		if encOut == "" {
			encOut = "utf-8"
		}
		return FileChunkResponse{
			Path:             target,
			Content:          "",
			FileSize:         0,
			ModTime:          modTime,
			Encoding:         encOut,
			IsBinary:         false,
			StartOffset:      0,
			EndOffset:        0,
			BytesRead:        0,
			LineCount:        0,
			StartLine:        1,
			LineNumberExact:  true,
			HasPrev:          false,
			HasNext:          false,
			Rotated:          false,
			DurationMs:       time.Since(started).Milliseconds(),
			TargetByteOffset: 0,
			TargetLineNumber: 1,
		}, nil
	}

	if targetByteOffset >= fileSize {
		releaseLargeReadHandle(entry, false)
		return FileChunkResponse{}, ErrLineOffsetMismatch
	}

	// The window includes the previous byte. Validate the boundary in that
	// same read instead of issuing a separate one-byte request.
	rawStart, rawEnd := computeAroundWindow(targetByteOffset, win, fileSize)
	chunk, readErr := readAlignedChunk(
		f,
		target,
		fileSize,
		modTime,
		rawStart,
		rawEnd,
		rawStart > 0,
		rawEnd < fileSize,
		false,
		explicitEnc,
		targetByteOffset,
		targetLineNumber,
		targetByteOffset,
		started,
	)
	releaseLargeReadHandle(entry, readErr != nil)
	return chunk, readErr
}

// JumpToLineStream locates lineNumber using SFTP concurrent streaming and returns a centered FileChunkResponse.
func JumpToLineStream(ctx context.Context, c *sftp.Client, target string, lineNumber int64, windowBytes int, encoding string) (FileChunkResponse, error) {
	started := time.Now()
	if lineNumber < 1 {
		lineNumber = 1
	}
	explicitEnc, err := NormalizeLargeFileEncoding(encoding)
	if err != nil {
		return FileChunkResponse{}, err
	}
	win := int64(ClampWindowBytes(windowBytes))

	// WriteTo locks its file for the whole scan. Keep paging on its current
	// descriptor until the scan has finished, then publish the new one.
	previous := cachedLargeReadHandle(c, target)
	f, err := c.Open(target)
	if err != nil {
		return FileChunkResponse{}, err
	}
	resolvedLine, targetOffset, fileSize, modTime, err := locateLineOffsetOnFile(ctx, c, f, target, lineNumber)
	if err != nil {
		_ = f.Close()
		return FileChunkResponse{}, err
	}
	entry := cacheLargeReadHandle(c, target, f, previous)
	entry.rememberInfo(fileSize, modTime)
	if fileSize == 0 {
		releaseLargeReadHandle(entry, false)
		encOut := explicitEnc
		if encOut == "" {
			encOut = "utf-8"
		}
		return FileChunkResponse{
			Path:             target,
			Content:          "",
			FileSize:         0,
			ModTime:          modTime,
			Encoding:         encOut,
			IsBinary:         false,
			StartOffset:      0,
			EndOffset:        0,
			BytesRead:        0,
			LineCount:        0,
			StartLine:        1,
			LineNumberExact:  true,
			HasPrev:          false,
			HasNext:          false,
			Rotated:          false,
			DurationMs:       time.Since(started).Milliseconds(),
			TargetByteOffset: 0,
			TargetLineNumber: 1,
		}, nil
	}

	rawStart, rawEnd := computeAroundWindow(targetOffset, win, fileSize)
	chunk, readErr := readAlignedChunk(
		f,
		target,
		fileSize,
		modTime,
		rawStart,
		rawEnd,
		rawStart > 0,
		rawEnd < fileSize,
		false,
		explicitEnc,
		targetOffset,
		resolvedLine,
		targetOffset,
		started,
	)
	releaseLargeReadHandle(entry, readErr != nil)
	return chunk, readErr
}
