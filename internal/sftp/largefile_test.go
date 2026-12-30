package sftp

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	"github.com/pkg/sftp"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func writeRemoteBytes(t *testing.T, c *sftp.Client, remotePath string, data []byte) {
	t.Helper()
	f, err := c.Create(remotePath)
	require(t, err)
	_, wErr := f.Write(data)
	require(t, wErr)
	require(t, f.Close())
}

func TestLargeFileInspectAndBinaryDetection(t *testing.T) {
	var fetched atomic.Int64
	c := sftpFixture(t, func(h *sftp.Handlers) {
		h.FileGet = countedReads{h.FileGet, &fetched}
	})

	// 1) Verify IsLikelyLogPath across extensions, names, directories, and non-logs.
	logPaths := []string{
		"/var/log/syslog",
		"/var/log/messages",
		"/var/log/dmesg",
		"/opt/tomcat/catalina.out",
		"/opt/app/service.LOG",
		"/opt/app/stdout.out",
		"/opt/app/stderr.err",
		"/opt/app/app.log.1",
		"/opt/app/app.log.2026-12-14",
		"/data/log/worker.txt",
		"/data/logs/runtime.txt",
		`C:\Logs\gateway.txt`,
	}
	for _, p := range logPaths {
		if !IsLikelyLogPath(p) {
			t.Fatalf("expected IsLikelyLogPath(%q) = true", p)
		}
	}
	nonLogPaths := []string{
		"/opt/app/main.go",
		"/opt/app/catalog.json",
		"/opt/app/dialog.tsx",
		"/opt/app/README.md",
	}
	for _, p := range nonLogPaths {
		if IsLikelyLogPath(p) {
			t.Fatalf("expected IsLikelyLogPath(%q) = false", p)
		}
	}

	// 2) Inspect reads at most 8192 bytes even on a 100KB file, and splits UTF-8 rune right across byte 8192 without misdetecting GBK.
	// 2730 * 3 = 8190 bytes of '中', followed by '文' (bytes 8190..8192) -> split across 8192!
	utf8Payload := bytes.Repeat([]byte("中"), 35000) // > 100KB
	utf8Path := testCwd + "/utf8-boundary.log"
	writeRemoteBytes(t, c, utf8Path, utf8Payload)

	fetched.Store(0)
	meta, err := InspectLargeFile(c, utf8Path, 5<<20)
	require(t, err)
	if fetched.Load() != LargeFileProbeBytes {
		t.Fatalf("expected exactly %d probe bytes read, got %d", LargeFileProbeBytes, fetched.Load())
	}
	if meta.IsBinary || meta.Encoding != "utf-8" || !meta.IsLikelyLog || meta.RecommendLargeMode {
		t.Fatalf("unexpected utf8 inspect meta: %+v", meta)
	}
	if meta.Size != int64(len(utf8Payload)) || meta.EditableLimitBytes != 5<<20 || meta.PermOctal == "" || meta.ModTime <= 0 {
		t.Fatalf("missing inspect fields: %+v", meta)
	}

	// 3) Large log (>2MB) recommends large mode even below 5MB editableLimitBytes.
	largeLogPath := testCwd + "/big.log"
	writeRemoteBytes(t, c, largeLogPath, bytes.Repeat([]byte("INFO line\n"), 220000)) // ~2.2MB
	metaBigLog, err := InspectLargeFile(c, largeLogPath, 5<<20)
	require(t, err)
	if !metaBigLog.IsLikelyLog || !metaBigLog.RecommendLargeMode {
		t.Fatalf("expected >2MB log to recommend large mode: %+v", metaBigLog)
	}

	// 4) Non-log file over editableLimitBytes recommends large mode.
	plainBigPath := testCwd + "/dump.txt"
	writeRemoteBytes(t, c, plainBigPath, bytes.Repeat([]byte("a"), 200))
	metaSmallLimit, err := InspectLargeFile(c, plainBigPath, 100)
	require(t, err)
	if metaSmallLimit.IsLikelyLog || !metaSmallLimit.RecommendLargeMode {
		t.Fatalf("expected >editableLimitBytes to recommend large mode: %+v", metaSmallLimit)
	}

	// 5) GBK encoded file detection (split across 8192 bytes as well).
	gbText := strings.Repeat("中文日志测试123\n", 1000)
	gbBytes, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(gbText))
	require(t, err)
	gbPath := testCwd + "/legacy-gbk.log"
	writeRemoteBytes(t, c, gbPath, gbBytes)
	metaGBK, err := InspectLargeFile(c, gbPath, 5<<20)
	require(t, err)
	if metaGBK.IsBinary || metaGBK.Encoding != "gbk" {
		t.Fatalf("expected gbk detection, got %+v", metaGBK)
	}

	// 6) Binary file detection.
	binPath := testCwd + "/data.bin"
	writeRemoteBytes(t, c, binPath, append([]byte("ELF\x00\x01\x02"), bytes.Repeat([]byte("x"), 9000)...))
	fetched.Store(0)
	metaBin, err := InspectLargeFile(c, binPath, 5<<20)
	require(t, err)
	if !metaBin.IsBinary || fetched.Load() != LargeFileProbeBytes {
		t.Fatalf("expected binary file and 8192 probe read, meta=%+v read=%d", metaBin, fetched.Load())
	}

	// 7) Directory must fail regular file check.
	if _, err := InspectLargeFile(c, testCwd, 5<<20); err == nil {
		t.Fatal("expected error when inspecting a directory")
	}
}

func TestLargeFileReadChunkModesAndPaging(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})

	// Empty file.
	emptyPath := testCwd + "/empty.log"
	writeRemoteBytes(t, c, emptyPath, nil)
	emptyResp, err := ReadLargeFileChunk(c, emptyPath, FileChunkRequest{Mode: "head"})
	require(t, err)
	if emptyResp.FileSize != 0 || emptyResp.Content != "" || emptyResp.StartLine != 1 || !emptyResp.LineNumberExact || emptyResp.HasPrev || emptyResp.HasNext {
		t.Fatalf("unexpected empty response: %+v", emptyResp)
	}

	// Build a ~120KB multi-line log file (> 32KB min window so paging spans multiple chunks).
	var sb strings.Builder
	for i := 1; i <= 2000; i++ {
		fmt.Fprintf(&sb, "line-%04d: service health check payload data alpha beta gamma\n", i)
	}
	fullText := sb.String()
	logPath := testCwd + "/paging.log"
	writeRemoteBytes(t, c, logPath, []byte(fullText))

	// Forward paging from head with clamped min window (request 100 bytes -> clamped to 32KiB).
	var forwardJoined strings.Builder
	cursor := int64(0)
	pages := 0
	for {
		mode := "offset"
		if pages == 0 {
			mode = "head"
		}
		chunk, err := ReadLargeFileChunk(c, logPath, FileChunkRequest{
			Mode:        mode,
			Offset:      cursor,
			WindowBytes: 100, // Clamped to 32KiB
			Direction:   "forward",
		})
		require(t, err)
		if pages == 0 && (chunk.StartLine != 1 || !chunk.LineNumberExact || chunk.HasPrev) {
			t.Fatalf("unexpected first head chunk: %+v", chunk)
		}
		if chunk.EndOffset < int64(len(fullText)) && !strings.HasSuffix(chunk.Content, "\n") {
			t.Fatalf("chunk %d did not end on newline boundary: tail=%q", pages, chunk.Content[max(0, len(chunk.Content)-20):])
		}
		forwardJoined.WriteString(chunk.Content)
		pages++
		if !chunk.HasNext {
			break
		}
		if chunk.EndOffset <= cursor {
			t.Fatalf("forward cursor did not advance: cursor=%d end=%d", cursor, chunk.EndOffset)
		}
		cursor = chunk.EndOffset
	}
	if pages < 3 {
		t.Fatalf("expected >= 3 pages with 32KiB window on %d byte file, got %d", len(fullText), pages)
	}
	if forwardJoined.String() != fullText {
		t.Fatalf("forward paging reassembly mismatch: got %d bytes want %d bytes", forwardJoined.Len(), len(fullText))
	}

	// Backward paging starting from tail.
	tailChunk, err := ReadLargeFileChunk(c, logPath, FileChunkRequest{
		Mode:        "tail",
		WindowBytes: 32 * 1024,
	})
	require(t, err)
	if tailChunk.HasNext || !tailChunk.HasPrev || tailChunk.EndOffset != int64(len(fullText)) {
		t.Fatalf("unexpected tail chunk: %+v", tailChunk)
	}
	if !strings.HasSuffix(tailChunk.Content, "line-2000: service health check payload data alpha beta gamma\n") {
		t.Fatalf("tail missing final line: %q", tailChunk.Content[max(0, len(tailChunk.Content)-80):])
	}
	parts := []string{tailChunk.Content}
	backCursor := tailChunk.StartOffset
	for backCursor > 0 {
		prev, err := ReadLargeFileChunk(c, logPath, FileChunkRequest{
			Mode:        "offset",
			Offset:      backCursor,
			WindowBytes: 32 * 1024,
			Direction:   "backward",
		})
		require(t, err)
		if prev.EndOffset != backCursor {
			t.Fatalf("backward chunk endOffset=%d != prev startOffset=%d", prev.EndOffset, backCursor)
		}
		parts = append(parts, prev.Content)
		if prev.StartOffset >= backCursor {
			t.Fatalf("backward cursor did not retreat: start=%d cursor=%d", prev.StartOffset, backCursor)
		}
		backCursor = prev.StartOffset
	}
	var backwardJoined strings.Builder
	for i := len(parts) - 1; i >= 0; i-- {
		backwardJoined.WriteString(parts[i])
	}
	if backwardJoined.String() != fullText {
		t.Fatalf("backward paging reassembly mismatch: got %d bytes want %d bytes", backwardJoined.Len(), len(fullText))
	}

	// Around & Percent modes.
	aroundChunk, err := ReadLargeFileChunk(c, logPath, FileChunkRequest{
		Mode:        "offset",
		Offset:      int64(len(fullText) / 2),
		WindowBytes: 32 * 1024,
		Direction:   "around",
	})
	require(t, err)
	if !aroundChunk.HasPrev || !aroundChunk.HasNext || aroundChunk.StartOffset >= int64(len(fullText)/2) || aroundChunk.EndOffset <= int64(len(fullText)/2) {
		t.Fatalf("unexpected around chunk: %+v", aroundChunk)
	}

	pctChunk, err := ReadLargeFileChunk(c, logPath, FileChunkRequest{
		Mode:        "percent",
		Percent:     50,
		WindowBytes: 32 * 1024,
	})
	require(t, err)
	if !pctChunk.HasPrev || !pctChunk.HasNext || pctChunk.BytesRead == 0 {
		t.Fatalf("unexpected percent 50 chunk: %+v", pctChunk)
	}
	pct100, err := ReadLargeFileChunk(c, logPath, FileChunkRequest{
		Mode:        "percent",
		Percent:     150, // clamped to 100
		WindowBytes: 32 * 1024,
	})
	require(t, err)
	if pct100.HasNext || pct100.EndOffset != int64(len(fullText)) {
		t.Fatalf("expected percent 150 clamped to tail: %+v", pct100)
	}

	// Live Tail no-new-bytes vs rotation detection.
	eofResp, err := ReadLargeFileChunk(c, logPath, FileChunkRequest{
		Mode:      "offset",
		Offset:    int64(len(fullText)),
		Direction: "forward",
	})
	require(t, err)
	if eofResp.BytesRead != 0 || eofResp.Rotated || eofResp.HasNext {
		t.Fatalf("expected empty non-rotated response at EOF: %+v", eofResp)
	}

	// Simulate log rotation (old offset > new smaller fileSize).
	rotatedResp, err := ReadLargeFileChunk(c, logPath, FileChunkRequest{
		Mode:      "offset",
		Offset:    int64(len(fullText)) + 4096,
		Direction: "forward",
	})
	require(t, err)
	if !rotatedResp.Rotated || rotatedResp.BytesRead == 0 || rotatedResp.EndOffset != int64(len(fullText)) {
		t.Fatalf("expected rotated=true with fresh tail chunk: %+v", rotatedResp)
	}
}

func TestLargeFileReadChunkLongLineAndMultibyteProtection(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})

	// 1) 160KiB single-line UTF-8 text (zero newlines) with 3-byte Chinese + 4-byte supplementary runes.
	unit := "日志数据𠀀中文拼接边界"
	var sb strings.Builder
	for sb.Len() < 160*1024 {
		sb.WriteString(unit)
	}
	longUTF8 := sb.String()
	longUTF8Path := testCwd + "/single-line-utf8.log"
	writeRemoteBytes(t, c, longUTF8Path, []byte(longUTF8))

	// Read head, middle at unaligned odd offset (inside a 4-byte rune), and tail.
	headChunk, err := ReadLargeFileChunk(c, longUTF8Path, FileChunkRequest{
		Mode:        "head",
		WindowBytes: 32 * 1024,
	})
	require(t, err)
	if headChunk.BytesRead == 0 || !utf8.ValidString(headChunk.Content) || strings.ContainsRune(headChunk.Content, '\uFFFD') {
		t.Fatalf("head single-line UTF-8 produced invalid runes: bytes=%d", headChunk.BytesRead)
	}

	midChunk, err := ReadLargeFileChunk(c, longUTF8Path, FileChunkRequest{
		Mode:        "offset",
		Offset:      32*1024 + 1, // mid-multibyte char
		WindowBytes: 32 * 1024,
		Direction:   "around",
	})
	require(t, err)
	if midChunk.BytesRead == 0 || !utf8.ValidString(midChunk.Content) || strings.ContainsRune(midChunk.Content, '\uFFFD') {
		t.Fatalf("middle single-line UTF-8 produced replacement chars")
	}

	tailChunk, err := ReadLargeFileChunk(c, longUTF8Path, FileChunkRequest{
		Mode:        "tail",
		WindowBytes: 32 * 1024,
	})
	require(t, err)
	if tailChunk.BytesRead == 0 || !utf8.ValidString(tailChunk.Content) || strings.ContainsRune(tailChunk.Content, '\uFFFD') {
		t.Fatalf("tail single-line UTF-8 produced replacement chars")
	}

	// 2) 100KiB single-line GBK/GB18030 text with spaces and Chinese characters, read mid-boundary.
	gbUnit := "2026-12-14 中文大文件测试边界保护 字段值=成功 "
	var gbs strings.Builder
	for gbs.Len() < 100*1024 {
		gbs.WriteString(gbUnit)
	}
	gbRaw, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(gbs.String()))
	require(t, err)
	longGBKPath := testCwd + "/single-line-gbk.log"
	writeRemoteBytes(t, c, longGBKPath, gbRaw)

	// Pick an offset right inside a Chinese GBK character.
	midOffset := int64(32*1024 + 13)
	gbMid, err := ReadLargeFileChunk(c, longGBKPath, FileChunkRequest{
		Mode:        "offset",
		Offset:      midOffset,
		WindowBytes: 32 * 1024,
		Encoding:    "gbk",
		Direction:   "around",
	})
	require(t, err)
	if gbMid.Encoding != "gbk" || gbMid.BytesRead == 0 || strings.ContainsRune(gbMid.Content, '\uFFFD') {
		t.Fatalf("GBK single-line boundary produced replacement chars: enc=%s bytes=%d", gbMid.Encoding, gbMid.BytesRead)
	}

	// Sequential forward paging across the long single-line UTF-8 file must reconstruct every byte losslessly.
	var rebuilt strings.Builder
	off := int64(0)
	for {
		part, err := ReadLargeFileChunk(c, longUTF8Path, FileChunkRequest{
			Mode:        "offset",
			Offset:      off,
			WindowBytes: 32 * 1024,
			Direction:   "forward",
		})
		require(t, err)
		if strings.ContainsRune(part.Content, '\uFFFD') {
			t.Fatalf("corrupted rune during forward paging at offset %d", off)
		}
		rebuilt.WriteString(part.Content)
		if !part.HasNext {
			break
		}
		off = part.EndOffset
	}
	if rebuilt.String() != longUTF8 {
		t.Fatalf("single-line UTF-8 forward reassembly mismatch: got %d want %d", rebuilt.Len(), len(longUTF8))
	}
}

func TestLargeFileAutoEncodingOn256KBChunks(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})

	// 100,000 * 3 bytes = 300,000 bytes (> 256KiB).
	// Both byte 8192 (8192 % 3 == 2) and byte 262144 (262144 % 3 == 1) cut straight through 3-byte UTF-8 '中'.
	pureUTF8 := strings.Repeat("中", 100000)
	pureUTF8Path := testCwd + "/pure-chinese-utf8.log"
	writeRemoteBytes(t, c, pureUTF8Path, []byte(pureUTF8))

	// Head read with 256KiB window and empty encoding must stay utf-8 (not misdetected as gbk at byte 8192).
	headRes, err := ReadLargeFileChunk(c, pureUTF8Path, FileChunkRequest{
		Mode:        "head",
		WindowBytes: LargeFileDefaultWindowBytes,
	})
	require(t, err)
	if headRes.Encoding != "utf-8" || headRes.BytesRead != 262143 || strings.ContainsRune(headRes.Content, '\uFFFD') {
		t.Fatalf("head 256KiB UTF-8 auto-detect failed: enc=%q bytes=%d valid=%v", headRes.Encoding, headRes.BytesRead, utf8.ValidString(headRes.Content))
	}

	// Forward read starting directly on a UTF-8 continuation byte (offset=8191, 8191 % 3 == 1) with empty encoding.
	midContRes, err := ReadLargeFileChunk(c, pureUTF8Path, FileChunkRequest{
		Mode:        "offset",
		Offset:      8191, // byte 1 of '中', continuation byte 0xB8
		Direction:   "forward",
		WindowBytes: LargeFileDefaultWindowBytes,
	})
	require(t, err)
	if midContRes.Encoding != "utf-8" || midContRes.StartOffset != 8193 || strings.ContainsRune(midContRes.Content, '\uFFFD') {
		t.Fatalf("mid-continuation UTF-8 auto-detect failed: enc=%q start=%d bytes=%d", midContRes.Encoding, midContRes.StartOffset, midContRes.BytesRead)
	}
	if !strings.HasPrefix(midContRes.Content, "中中中") {
		t.Fatalf("unexpected decoded prefix after continuation trim: %q", midContRes.Content[:min(len(midContRes.Content), 18)])
	}

	// Tail read with 256KiB window and empty encoding.
	tailRes, err := ReadLargeFileChunk(c, pureUTF8Path, FileChunkRequest{
		Mode:        "tail",
		WindowBytes: LargeFileDefaultWindowBytes,
	})
	require(t, err)
	if tailRes.Encoding != "utf-8" || strings.ContainsRune(tailRes.Content, '\uFFFD') || tailRes.BytesRead == 0 {
		t.Fatalf("tail 256KiB UTF-8 auto-detect failed: enc=%q bytes=%d", tailRes.Encoding, tailRes.BytesRead)
	}

	// Search stream on >8192 pure UTF-8 + target line with empty encoding must detect utf-8 properly.
	searchUTF8Path := testCwd + "/pure-chinese-utf8-search.log"
	searchUTF8Data := strings.Repeat("中", 4000) + "\nERROR: 中文错误定位\n"
	writeRemoteBytes(t, c, searchUTF8Path, []byte(searchUTF8Data))
	sRes, err := SearchLargeFileStream(t.Context(), c, searchUTF8Path, LargeFileSearchRequest{
		Query:         "中文错误定位",
		CaseSensitive: true,
	})
	require(t, err)
	if sRes.TotalHits != 1 || sRes.Hits[0].LineNumber != 2 {
		t.Fatalf("UTF-8 stream search misdetected encoding on >8192 file: %+v", sRes)
	}

	// True GBK file > 256KiB with empty encoding must still auto-detect gbk accurately.
	pureGBKSource := strings.Repeat("汉", 150000) // 300,000 bytes in GB18030
	pureGBKBytes, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(pureGBKSource))
	require(t, err)
	pureGBKPath := testCwd + "/pure-chinese-gbk.log"
	writeRemoteBytes(t, c, pureGBKPath, pureGBKBytes)
	gbHead, err := ReadLargeFileChunk(c, pureGBKPath, FileChunkRequest{
		Mode:        "head",
		WindowBytes: LargeFileDefaultWindowBytes,
	})
	require(t, err)
	if gbHead.Encoding != "gbk" || strings.ContainsRune(gbHead.Content, '\uFFFD') || gbHead.BytesRead == 0 {
		t.Fatalf("GBK 256KiB auto-detect failed: enc=%q bytes=%d", gbHead.Encoding, gbHead.BytesRead)
	}

	// GBK char '。' (0xA1 0xA3, both in 0x80..0xBF) at midLineStart followed by pure ASCII must not be skipped as UTF-8.
	gbkAsciiRaw, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(strings.Repeat("A", 32768) + "。" + strings.Repeat("A", 40000)))
	require(t, err)
	gbkAsciiPath := testCwd + "/gbk-ascii-edge.log"
	writeRemoteBytes(t, c, gbkAsciiPath, gbkAsciiRaw)
	gbkEdgeRes, err := ReadLargeFileChunk(c, gbkAsciiPath, FileChunkRequest{
		Mode:        "offset",
		Offset:      32768,
		Direction:   "forward",
		WindowBytes: 32 * 1024,
	})
	require(t, err)
	if gbkEdgeRes.Encoding != "gbk" || !strings.HasPrefix(gbkEdgeRes.Content, "。AAAA") {
		t.Fatalf("GBK+ASCII edge misdetected: enc=%q prefix=%q", gbkEdgeRes.Encoding, gbkEdgeRes.Content[:min(len(gbkEdgeRes.Content), 16)])
	}
}

func TestLargeFileFollowRotatedPath(t *testing.T) {
	var opens atomic.Int64
	stats := &countingSymlinkLister{}
	c := sftpFixture(t, func(h *sftp.Handlers) {
		h.FileGet = openCountingFileReader{h.FileGet, &opens}
		stats.FileLister = h.FileList
		h.FileList = stats
	})
	defer CloseClientLargeFileHandles(c)
	target := testCwd + "/live.log"
	const original = "old file still open\n"
	writeRemoteBytes(t, c, target, []byte(original))
	tail, err := ReadLargeFileChunk(c, target, FileChunkRequest{Mode: "tail"})
	require(t, err)
	poll := FileChunkRequest{Mode: "offset", Direction: "forward", Offset: tail.EndOffset}
	before := stats.stats.Load()
	unchanged, err := ReadLargeFileChunk(c, target, poll)
	require(t, err)
	if calls := stats.stats.Load() - before; calls != 1 {
		t.Fatalf("idle poll did %d stats, want 1", calls)
	}
	if unchanged.Rotated || unchanged.BytesRead != 0 || opens.Load() != 1 {
		t.Fatalf("unexpected idle poll: %+v, opens=%d", unchanged, opens.Load())
	}
	// A concurrent read may still own the old descriptor when the log rotates.
	old, oldFile, _, err := acquireLargeReadHandle(c, target)
	require(t, err)
	defer releaseLargeReadHandle(old, false)
	require(t, c.Rename(target, target+".1"))
	const fresh = "fresh\n"
	writeRemoteBytes(t, c, target, []byte(fresh))
	rotated, err := ReadLargeFileChunk(c, target, poll)
	require(t, err)
	if !rotated.Rotated || rotated.Content != fresh || rotated.EndOffset != int64(len(fresh)) {
		t.Fatalf("expected replacement file, got %+v", rotated)
	}
	before = stats.stats.Load()
	again, err := ReadLargeFileChunk(c, target, FileChunkRequest{Mode: "offset", SkipStat: true, KnownFileSize: rotated.FileSize})
	require(t, err)
	if calls := stats.stats.Load() - before; calls != 0 {
		t.Fatalf("known-size paging did %d stats, want 0", calls)
	}
	if again.Content != fresh || opens.Load() != 2 {
		t.Fatalf("expected replacement handle to be reused: %+v, opens=%d", again, opens.Load())
	}
	oldBytes, err := readFileRangeAt(oldFile, 0, len(original))
	require(t, err)
	if string(oldBytes) != original {
		t.Fatalf("concurrent reader lost old file: %q", oldBytes)
	}
	require(t, c.Rename(target, target+".2"))
	const larger = "second replacement already past EOF\n"
	writeRemoteBytes(t, c, target, []byte(larger))
	poll.Offset = rotated.EndOffset
	newer, err := ReadLargeFileChunk(c, target, poll)
	require(t, err)
	if !newer.Rotated || newer.Content != larger || opens.Load() != 3 {
		t.Fatalf("expected larger replacement file, got %+v, opens=%d", newer, opens.Load())
	}
	f, err := c.OpenFile(target, os.O_WRONLY)
	require(t, err)
	_, err = f.WriteAt([]byte("extra\n"), newer.EndOffset)
	require(t, err)
	require(t, f.Close())
	poll.Offset = newer.EndOffset
	appended, err := ReadLargeFileChunk(c, target, poll)
	require(t, err)
	if appended.Rotated || appended.Content != "extra\n" || opens.Load() != 3 {
		t.Fatalf("expected appended data only, got %+v, opens=%d", appended, opens.Load())
	}
}

func TestIndexASCIIFold(t *testing.T) {
	for _, tc := range []struct {
		text, query string
		want        int
	}{
		{"", "", 0},
		{"a", "Ab", -1},
		{"xXx", "X", 0},
		{"xXab", "xa", 1},
		{"XxaB", "XAB", 1},
		{"_x_A", "_a", 2},
		{"[ab", "{ab", -1},
		{"中文😀aAB", "Ab", len("中文😀a")},
		{strings.Repeat("a", 32<<10) + "b", strings.Repeat("A", 512) + "B", (32 << 10) - 512},
	} {
		if got := indexASCIIFold([]byte(tc.text), []byte(tc.query)); got != tc.want {
			t.Errorf("lengths %d/%d: index=%d, want %d", len(tc.text), len(tc.query), got, tc.want)
		}
	}
}

func TestLargeFileFoldAcrossBlocks(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	target := testCwd + "/split.log"
	prefix := "中文😀\r\n"
	line := "error_code " + strings.Repeat("a", (32<<10)-len(prefix)-len("error_code ")-3) + " ErRoR"
	writeRemoteBytes(t, c, target, []byte(prefix+line+"\r\nERROR2\n"))
	res, err := SearchLargeFileStream(t.Context(), c, target, LargeFileSearchRequest{Query: "error", WholeWord: true})
	require(t, err)
	if len(res.Hits) != 1 {
		t.Fatalf("expected one whole-word hit, got %+v", res.Hits)
	}
	hit := res.Hits[0]
	if hit.LineNumber != 2 || hit.ByteOffset != int64(len(prefix)) || hit.MatchLength != 5 ||
		hit.MatchStart != LargeFileMaxHitTextRunes-5 || !strings.HasSuffix(hit.Text, "ErRoR") {
		t.Fatalf("wrong hit offsets or text: %+v", hit)
	}
}

func TestLargeFileSearchStreamModesAndTruncation(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})

	longPrefix := strings.Repeat("甲", 260)
	longSuffix := strings.Repeat("乙", 260)
	lines := []string{
		"2026-01-01 INFO startup complete",
		"2026-01-01 error minor glitch",
		"2026-01-01 ERROR connection timeout to db",
		"2026-01-01 WARN err_code=500 but err found here",
		longPrefix + "NEEDLE_TARGET" + longSuffix,
		"2026-01-01 DEBUG Error: final lowercase-mixed match",
	}
	content := strings.Join(lines, "\n") + "\n"
	searchPath := testCwd + "/search.log"
	writeRemoteBytes(t, c, searchPath, []byte(content))

	// Empty query returns empty hits without error.
	emptyRes, err := SearchLargeFileStream(t.Context(), c, searchPath, LargeFileSearchRequest{Query: ""})
	require(t, err)
	if emptyRes.TotalHits != 0 || len(emptyRes.Hits) != 0 || emptyRes.Engine != "sftp-stream" {
		t.Fatalf("unexpected empty search res: %+v", emptyRes)
	}

	// Invalid regex returns error.
	if _, err := SearchLargeFileStream(t.Context(), c, searchPath, LargeFileSearchRequest{Query: "[unclosed", IsRegex: true}); err == nil {
		t.Fatal("expected invalid regex error")
	}

	// Case-insensitive literal search.
	ciRes, err := SearchLargeFileStream(t.Context(), c, searchPath, LargeFileSearchRequest{
		Query:         "error",
		CaseSensitive: false,
	})
	require(t, err)
	if ciRes.TotalHits != 3 || ciRes.Hits[0].LineNumber != 2 || ciRes.Hits[1].LineNumber != 3 || ciRes.Hits[2].LineNumber != 6 {
		t.Fatalf("unexpected case-insensitive hits: %+v", ciRes)
	}

	// Case-sensitive literal search.
	csRes, err := SearchLargeFileStream(t.Context(), c, searchPath, LargeFileSearchRequest{
		Query:         "ERROR",
		CaseSensitive: true,
	})
	require(t, err)
	if csRes.TotalHits != 1 || csRes.Hits[0].LineNumber != 3 {
		t.Fatalf("unexpected case-sensitive hits: %+v", csRes)
	}
	wantOff := int64(len(lines[0]) + 1 + len(lines[1]) + 1)
	if csRes.Hits[0].ByteOffset != wantOff || csRes.Hits[0].MatchStart != 11 || csRes.Hits[0].MatchLength != 5 {
		t.Fatalf("unexpected hit offsets: %+v wantOff=%d", csRes.Hits[0], wantOff)
	}

	// Whole-word matching: "err" must skip "error" and "err_code", matching only standalone "err" on line 4.
	wwRes, err := SearchLargeFileStream(t.Context(), c, searchPath, LargeFileSearchRequest{
		Query:         "err",
		CaseSensitive: true,
		WholeWord:     true,
	})
	require(t, err)
	if wwRes.TotalHits != 1 || wwRes.Hits[0].LineNumber != 4 {
		t.Fatalf("unexpected whole-word hits: %+v", wwRes)
	}
	gotSlice := string([]rune(wwRes.Hits[0].Text)[wwRes.Hits[0].MatchStart : wwRes.Hits[0].MatchStart+wwRes.Hits[0].MatchLength])
	if gotSlice != "err" {
		t.Fatalf("whole-word match slice=%q want %q", gotSlice, "err")
	}

	// Regex search.
	reRes, err := SearchLargeFileStream(t.Context(), c, searchPath, LargeFileSearchRequest{
		Query:         `ERROR\s+connection.*db$`,
		IsRegex:       true,
		CaseSensitive: true,
	})
	require(t, err)
	if reRes.TotalHits != 1 || reRes.Hits[0].LineNumber != 3 {
		t.Fatalf("unexpected regex hits: %+v", reRes)
	}

	// Long line centering & truncation <= 320 runes with accurate matchStart.
	truncRes, err := SearchLargeFileStream(t.Context(), c, searchPath, LargeFileSearchRequest{
		Query:         "NEEDLE_TARGET",
		CaseSensitive: true,
	})
	require(t, err)
	if truncRes.TotalHits != 1 {
		t.Fatalf("expected 1 truncated hit, got %+v", truncRes)
	}
	hit := truncRes.Hits[0]
	hitRunes := []rune(hit.Text)
	if len(hitRunes) != LargeFileMaxHitTextRunes {
		t.Fatalf("expected truncated rune length %d, got %d", LargeFileMaxHitTextRunes, len(hitRunes))
	}
	if string(hitRunes[hit.MatchStart:hit.MatchStart+hit.MatchLength]) != "NEEDLE_TARGET" {
		t.Fatalf("centered slice mismatch: start=%d len=%d text=%q", hit.MatchStart, hit.MatchLength, hit.Text)
	}
	if hit.MatchStart < 100 || hit.MatchStart > 200 {
		t.Fatalf("expected NEEDLE_TARGET centered around middle, got MatchStart=%d", hit.MatchStart)
	}

	// MaxHits truncation flag.
	max1Res, err := SearchLargeFileStream(t.Context(), c, searchPath, LargeFileSearchRequest{
		Query:         "2026",
		CaseSensitive: true,
		MaxHits:       1,
	})
	require(t, err)
	if !max1Res.Truncated || max1Res.TotalHits != 1 || len(max1Res.Hits) != 1 {
		t.Fatalf("expected truncated=true for maxHits=1: %+v", max1Res)
	}

	// GBK encoded file search.
	gbText := "第一行正常\n错误: 数据库连接超时\n第三行恢复\n"
	gbBytes, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(gbText))
	require(t, err)
	gbSearchPath := testCwd + "/search-gbk.log"
	writeRemoteBytes(t, c, gbSearchPath, gbBytes)
	gbRes, err := SearchLargeFileStream(t.Context(), c, gbSearchPath, LargeFileSearchRequest{
		Query:         "数据库连接",
		CaseSensitive: true,
		Encoding:      "gbk",
	})
	require(t, err)
	if gbRes.TotalHits != 1 || gbRes.Hits[0].LineNumber != 2 {
		t.Fatalf("unexpected GBK search result: %+v", gbRes)
	}
	gbHitRunes := []rune(gbRes.Hits[0].Text)
	if string(gbHitRunes[gbRes.Hits[0].MatchStart:gbRes.Hits[0].MatchStart+gbRes.Hits[0].MatchLength]) != "数据库连接" {
		t.Fatalf("GBK rune slice mismatch: %+v", gbRes.Hits[0])
	}

	// Context cancellation.
	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := SearchLargeFileStream(canceledCtx, c, searchPath, LargeFileSearchRequest{Query: "INFO"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}

func TestLargeFileJumpToLineAndBounds(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})

	var sb strings.Builder
	for i := 1; i <= 1500; i++ {
		fmt.Fprintf(&sb, "row-%04d: telemetry sample payload value=%d\n", i, i*7)
	}
	content := sb.String()
	jumpPath := testCwd + "/jump.log"
	writeRemoteBytes(t, c, jumpPath, []byte(content))

	// Line <= 0 clamps to 1.
	j1, err := JumpToLineStream(t.Context(), c, jumpPath, -10, 32*1024, "")
	require(t, err)
	if j1.TargetLineNumber != 1 || j1.TargetByteOffset != 0 || j1.StartLine != 1 || !j1.LineNumberExact {
		t.Fatalf("unexpected jump to line 1: %+v", j1)
	}

	// Middle line 750.
	wantMarker := "row-0750: telemetry sample payload value=5250\n"
	wantOff := int64(strings.Index(content, wantMarker))
	jMid, err := JumpToLineStream(t.Context(), c, jumpPath, 750, 32*1024, "")
	require(t, err)
	if jMid.TargetLineNumber != 750 || jMid.TargetByteOffset != wantOff || !jMid.LineNumberExact {
		t.Fatalf("unexpected jump 750 metadata: %+v wantOff=%d", jMid, wantOff)
	}
	if !strings.Contains(jMid.Content, wantMarker) {
		t.Fatalf("target line missing from jump chunk")
	}
	// Verify StartLine accuracy by checking the actual first line in Content.
	firstNL := strings.IndexByte(jMid.Content, '\n')
	firstLine := jMid.Content[:firstNL]
	expectedFirst := fmt.Sprintf("row-%04d:", jMid.StartLine)
	if !strings.HasPrefix(firstLine, expectedFirst) {
		t.Fatalf("startLine=%d mismatch with actual first line %q", jMid.StartLine, firstLine)
	}

	// Out-of-bounds line clamps cleanly to last valid line (1500).
	jEnd, err := JumpToLineStream(t.Context(), c, jumpPath, 999999, 32*1024, "")
	require(t, err)
	if jEnd.TargetLineNumber != 1500 || !jEnd.LineNumberExact || !strings.Contains(jEnd.Content, "row-1500:") {
		t.Fatalf("unexpected out-of-bounds jump: %+v", jEnd)
	}

	// Verify ReadLargeFileChunkAtLineOffset rejects misaligned byte offset.
	if _, err := ReadLargeFileChunkAtLineOffset(c, jumpPath, 750, wantOff+3, 32*1024, ""); !errors.Is(err, ErrLineOffsetMismatch) {
		t.Fatalf("expected ErrLineOffsetMismatch, got %v", err)
	}
}

// localBenchFS serves a real temporary local file directly over pkg/sftp for high-throughput 50MB benchmarks.
type localBenchFS struct {
	file *os.File
	info os.FileInfo
	name string
}

func (h *localBenchFS) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	if req.Filepath != h.name {
		return nil, os.ErrNotExist
	}
	return struct{ io.ReaderAt }{h.file}, nil
}

type infoLister []os.FileInfo

func (l infoLister) ListAt(ls []os.FileInfo, offset int64) (int, error) {
	if offset >= int64(len(l)) {
		return 0, io.EOF
	}
	n := copy(ls, l[offset:])
	if n < len(ls) {
		return n, io.EOF
	}
	return n, nil
}

func (h *localBenchFS) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	if req.Filepath != h.name {
		return nil, os.ErrNotExist
	}
	return infoLister{h.info}, nil
}

func bench50MBFixture(b *testing.B) (*sftp.Client, string, int64) {
	b.Helper()
	tmpPath := filepath.Join(b.TempDir(), "bench-50mb.log")
	f, err := os.Create(tmpPath)
	if err != nil {
		b.Fatal(err)
	}
	bw := bufio.NewWriterSize(f, 1<<20)
	const targetSize = 50 * 1024 * 1024
	var totalBytes int64
	var lineIdx int64
	for totalBytes < targetSize {
		lineIdx++
		var line string
		switch {
		case lineIdx == 450000:
			line = fmt.Sprintf("2026-12-14 20:00:00 INFO [line-%07d] BENCH_MIDDLE_NEEDLE gateway ok latency=3ms\n", lineIdx)
		case lineIdx%250000 == 0:
			line = fmt.Sprintf("2026-12-14 20:00:00 ERROR [line-%07d] BENCH_SPARSE_HIT upstream timeout code=504\n", lineIdx)
		default:
			line = fmt.Sprintf("2026-12-14 20:00:00 INFO [line-%07d] normal request path=/api/v1/health status=200 ok\n", lineIdx)
		}
		n, err := bw.WriteString(line)
		if err != nil {
			b.Fatal(err)
		}
		totalBytes += int64(n)
	}
	if err := bw.Flush(); err != nil {
		b.Fatal(err)
	}
	if err := f.Close(); err != nil {
		b.Fatal(err)
	}

	roFile, err := os.Open(tmpPath)
	if err != nil {
		b.Fatal(err)
	}
	info, err := roFile.Stat()
	if err != nil {
		roFile.Close()
		b.Fatal(err)
	}

	remoteName := "/bench-50mb.log"
	fsHandler := &localBenchFS{file: roFile, info: info, name: remoteName}
	left, right := net.Pipe()
	server := sftp.NewRequestServer(right, sftp.Handlers{
		FileGet:  fsHandler,
		FileList: fsHandler,
	})
	done := make(chan struct{})
	go func() { defer close(done); server.Serve() }()

	client, err := sftp.NewClientPipe(left, left, ClientOptions()...)
	if err != nil {
		left.Close()
		right.Close()
		<-done
		roFile.Close()
		b.Fatal(err)
	}
	b.Cleanup(func() {
		_ = client.Close()
		_ = left.Close()
		_ = right.Close()
		<-done
		_ = roFile.Close()
	})
	return client, remoteName, lineIdx
}

func BenchmarkLargeFileReadChunkTail50MB(b *testing.B) {
	c, target, _ := bench50MBFixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := ReadLargeFileChunk(c, target, FileChunkRequest{
			Mode:        "tail",
			WindowBytes: LargeFileDefaultWindowBytes,
		})
		if err != nil {
			b.Fatal(err)
		}
		if res.BytesRead == 0 {
			b.Fatal("empty tail chunk")
		}
	}
}

func BenchmarkLargeFileReadChunkMiddle50MB(b *testing.B) {
	c, target, _ := bench50MBFixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := ReadLargeFileChunk(c, target, FileChunkRequest{
			Mode:        "percent",
			Percent:     50,
			WindowBytes: LargeFileDefaultWindowBytes,
			Direction:   "around",
		})
		if err != nil {
			b.Fatal(err)
		}
		if res.BytesRead == 0 {
			b.Fatal("empty middle chunk")
		}
	}
}

func BenchmarkIndexASCIIFold(b *testing.B) {
	const record = "2026-12-14 20:00:00 INFO [line-0000001] normal request path=/api/v1/health status=200 ok\n"
	logs := strings.Repeat(record, 384)
	for _, tc := range []struct {
		name, text, query string
		want              int
	}{
		{"Repeated32K", strings.Repeat("a", 32<<10), "ab", -1},
		{"Repeated256K", strings.Repeat("a", 256<<10), "ab", -1},
		{"LongPrefix", strings.Repeat("a", 32<<10), strings.Repeat("A", 512) + "b", -1},
		{"LogAbsent", logs, "BENCH_SPARSE_HIT", -1},
		{"LogCommonInitial", logs, "error", -1},
		{"LogLate", logs + "Error", "error", len(logs)},
		{"LogEarly", logs, "info", strings.Index(record, "INFO")},
	} {
		b.Run(tc.name, func(b *testing.B) {
			haystack, needle := []byte(tc.text), []byte(tc.query)
			b.ReportAllocs()
			for b.Loop() {
				if got := indexASCIIFold(haystack, needle); got != tc.want {
					b.Fatalf("index=%d, want %d", got, tc.want)
				}
			}
		})
	}
}

func BenchmarkLargeFileSearchStream50MB(b *testing.B) {
	c, target, _ := bench50MBFixture(b)
	req := LargeFileSearchRequest{
		Query:         "BENCH_SPARSE_HIT",
		CaseSensitive: true,
		MaxHits:       100,
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := SearchLargeFileStream(b.Context(), c, target, req)
		if err != nil {
			b.Fatal(err)
		}
		if res.TotalHits == 0 {
			b.Fatal("expected hits in 50MB benchmark")
		}
	}
}

func BenchmarkLargeFileJumpToLine50MB(b *testing.B) {
	c, target, totalLines := bench50MBFixture(b)
	targetLine := totalLines / 2
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := JumpToLineStream(b.Context(), c, target, targetLine, LargeFileDefaultWindowBytes, "")
		if err != nil {
			b.Fatal(err)
		}
		if res.TargetLineNumber != targetLine || !res.LineNumberExact {
			b.Fatalf("unexpected jump result: %+v", res)
		}
	}
}

type openCountingFileReader struct {
	sftp.FileReader
	opens *atomic.Int64
}

func (r openCountingFileReader) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	r.opens.Add(1)
	return r.FileReader.Fileread(req)
}

func TestLargeFileOpenSmartEditAndLargeModes(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})

	// 1) Small UTF-8 text file in auto mode -> single-call Mode="edit" with full Editable payload.
	smallPath := testCwd + "/small.conf"
	smallBody := "server_name = api.internal\nworker_processes = 4\n"
	writeRemoteBytes(t, c, smallPath, []byte(smallBody))
	smartSmall, err := OpenFileSmart(c, smallPath, 1<<20, SmartOpenFileRequest{ModeHint: "auto"})
	require(t, err)
	if smartSmall.Mode != "edit" || smartSmall.Editable == nil || smartSmall.Editable.Content != smallBody || smartSmall.Chunk != nil {
		t.Fatalf("unexpected small edit OpenFileSmart result: %+v", smartSmall)
	}
	if smartSmall.Meta.Size != int64(len(smallBody)) || smartSmall.Editable.Encoding != "utf-8" {
		t.Fatalf("unexpected small meta: %+v", smartSmall.Meta)
	}

	// 2) Small GBK file in auto mode -> decoded to UTF-8 with Encoding="gbk".
	gbkPath := testCwd + "/legacy-smart.conf"
	gbkPlain := "站点=生产网关\n端口=8080\n"
	gbkBytes, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(gbkPlain))
	require(t, err)
	writeRemoteBytes(t, c, gbkPath, gbkBytes)
	smartGBK, err := OpenFileSmart(c, gbkPath, 1<<20, SmartOpenFileRequest{ModeHint: "auto"})
	require(t, err)
	if smartGBK.Mode != "edit" || smartGBK.Editable == nil || smartGBK.Editable.Encoding != "gbk" || smartGBK.Editable.Content != gbkPlain {
		t.Fatalf("unexpected GBK OpenFileSmart result: %+v", smartGBK)
	}

	// 3) Binary file without ForceBinary -> editable mode returns IsBinary metadata without text content.
	binPath := testCwd + "/blob.bin"
	writeRemoteBytes(t, c, binPath, []byte{'E', 'L', 'F', 0, 1, 2, 'A', 'B'})
	smartBin, err := OpenFileSmart(c, binPath, 1<<20, SmartOpenFileRequest{ModeHint: "auto"})
	require(t, err)
	if smartBin.Mode != "edit" || smartBin.Editable == nil || !smartBin.Editable.IsBinary || smartBin.Editable.Content != "" {
		t.Fatalf("unexpected binary OpenFileSmart result: %+v", smartBin)
	}

	// 4) Large log (> editableLimitBytes) in auto mode -> Mode="large" with tail Chunk loaded directly.
	var logBuilder strings.Builder
	for i := 1; i <= 1500; i++ {
		fmt.Fprintf(&logBuilder, "2026-12-14 20:00:00 INFO [row-%04d] smart open large log check payload\n", i)
	}
	bigLogPath := testCwd + "/service-smart.log"
	writeRemoteBytes(t, c, bigLogPath, []byte(logBuilder.String()))
	smartBigLog, err := OpenFileSmart(c, bigLogPath, 4096, SmartOpenFileRequest{
		ModeHint:           "auto",
		InitialWindowBytes: LargeFileInitialWindowBytes,
	})
	require(t, err)
	if smartBigLog.Mode != "large" || smartBigLog.Chunk == nil || smartBigLog.Editable != nil {
		t.Fatalf("unexpected big log OpenFileSmart result: %+v", smartBigLog)
	}
	if !smartBigLog.Meta.IsLikelyLog || !smartBigLog.Meta.RecommendLargeMode || !strings.Contains(smartBigLog.Chunk.Content, "[row-1500]") {
		t.Fatalf("expected tail chunk of big log, got chunk=%+v", smartBigLog.Chunk)
	}

	// 5) Large non-log (> editableLimitBytes) in auto mode -> Mode="large" reading head chunk.
	bigTextPath := testCwd + "/dataset-smart.txt"
	writeRemoteBytes(t, c, bigTextPath, []byte(logBuilder.String()))
	smartBigText, err := OpenFileSmart(c, bigTextPath, 4096, SmartOpenFileRequest{ModeHint: "auto"})
	require(t, err)
	if smartBigText.Mode != "large" || smartBigText.Chunk == nil || !strings.Contains(smartBigText.Chunk.Content, "[row-0001]") {
		t.Fatalf("expected head chunk for non-log file, got chunk=%+v", smartBigText.Chunk)
	}

	// 6) Explicit ModeHint="large" on a small file and ModeHint="edit" override.
	smartForceLarge, err := OpenFileSmart(c, smallPath, 1<<20, SmartOpenFileRequest{ModeHint: "large"})
	require(t, err)
	if smartForceLarge.Mode != "large" || smartForceLarge.Chunk == nil || smartForceLarge.Chunk.Content != smallBody {
		t.Fatalf("unexpected forced large OpenFileSmart result: %+v", smartForceLarge)
	}
	smartForceEdit, err := OpenFileSmart(c, smallPath, 1<<20, SmartOpenFileRequest{ModeHint: "edit"})
	require(t, err)
	if smartForceEdit.Mode != "edit" || smartForceEdit.Editable == nil || smartForceEdit.Editable.Content != smallBody {
		t.Fatalf("unexpected forced edit OpenFileSmart result: %+v", smartForceEdit)
	}
}

func TestLargeFileHandlePoolReuseAndInvalidation(t *testing.T) {
	var openCount atomic.Int64
	c := sftpFixture(t, func(h *sftp.Handlers) {
		h.FileGet = openCountingFileReader{h.FileGet, &openCount}
	})

	var sb strings.Builder
	for i := 1; i <= 2500; i++ {
		fmt.Fprintf(&sb, "line-%04d: pool reuse verification payload alpha beta gamma delta\n", i)
	}
	target := testCwd + "/pooled.log"
	body := []byte(sb.String())
	writeRemoteBytes(t, c, target, body)

	// 1) Repeated ReadLargeFileChunk calls (including SkipStat+KnownFileSize) reuse 1 pooled handle.
	first, err := OpenFileSmart(c, target, 4096, SmartOpenFileRequest{ModeHint: "large"})
	require(t, err)
	if first.Chunk == nil || openCount.Load() != 1 {
		t.Fatalf("expected 1 Fileread open on OpenFileSmart, got opens=%d chunk=%+v", openCount.Load(), first.Chunk)
	}

	for _, req := range []FileChunkRequest{
		{Mode: "head", WindowBytes: 32 * 1024, KnownFileSize: first.Meta.Size, SkipStat: true},
		{Mode: "percent", Percent: 50, Direction: "around", WindowBytes: 32 * 1024, KnownFileSize: first.Meta.Size, SkipStat: true},
		{Mode: "offset", Offset: 1024, Direction: "forward", WindowBytes: 32 * 1024, KnownFileSize: first.Meta.Size, SkipStat: true},
	} {
		chunk, readErr := ReadLargeFileChunk(c, target, req)
		require(t, readErr)
		if chunk.BytesRead == 0 {
			t.Fatalf("unexpected empty chunk for %+v", req)
		}
	}
	if opens := openCount.Load(); opens != 1 {
		t.Fatalf("expected pooled handle reuse (1 open total), got %d", opens)
	}

	// 2) Truncation with stale large KnownFileSize + SkipStat must evict stale handle, re-stat, and recover cleanly.
	shrunk := "line-0001: truncated new file\nline-0002: still works\n"
	writeRemoteBytes(t, c, target, []byte(shrunk))
	InvalidateLargeFileHandle(c, target)
	recovered, err := ReadLargeFileChunk(c, target, FileChunkRequest{
		Mode:          "offset",
		Offset:        int64(len(body)) - 2048,
		WindowBytes:   32 * 1024,
		KnownFileSize: int64(len(body)),
		SkipStat:      true,
	})
	require(t, err)
	if !recovered.Rotated || !strings.Contains(recovered.Content, "truncated new file") {
		t.Fatalf("expected SkipStat truncation recovery to read shrunk content, got %+v", recovered)
	}

	// 3) Overwrite + InvalidateLargeFileHandle / CloseClientLargeFileHandles forces fresh handle open.
	updated := "line-0001: fresh rewrite content after close\n"
	writeRemoteBytes(t, c, target, []byte(updated))
	opensBeforeClose := openCount.Load()
	CloseClientLargeFileHandles(c)
	afterClose, err := ReadLargeFileChunk(c, target, FileChunkRequest{Mode: "head", WindowBytes: 32 * 1024})
	require(t, err)
	if afterClose.Content != updated || openCount.Load() <= opensBeforeClose {
		t.Fatalf("expected new handle open reading updated content, opens before=%d after=%d chunk=%+v", opensBeforeClose, openCount.Load(), afterClose)
	}
}

func BenchmarkLargeFileOpenSmart50MB(b *testing.B) {
	c, target, _ := bench50MBFixture(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		CloseClientLargeFileHandles(c)
		res, err := OpenFileSmart(c, target, 4<<20, SmartOpenFileRequest{
			ModeHint:           "auto",
			InitialWindowBytes: LargeFileInitialWindowBytes,
		})
		if err != nil {
			b.Fatal(err)
		}
		if res.Mode != "large" || res.Chunk == nil || res.Chunk.BytesRead == 0 {
			b.Fatalf("unexpected OpenFileSmart result: %+v", res)
		}
	}
}

func BenchmarkLargeFileReadChunkCached50MB(b *testing.B) {
	c, target, _ := bench50MBFixture(b)
	warm, err := OpenFileSmart(c, target, 4<<20, SmartOpenFileRequest{
		ModeHint:           "large",
		InitialWindowBytes: LargeFileInitialWindowBytes,
	})
	if err != nil {
		b.Fatal(err)
	}
	fileSize := warm.Meta.Size
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := ReadLargeFileChunk(c, target, FileChunkRequest{
			Mode:          "percent",
			Percent:       50,
			WindowBytes:   LargeFileDefaultWindowBytes,
			Direction:     "around",
			KnownFileSize: fileSize,
			SkipStat:      true,
		})
		if err != nil {
			b.Fatal(err)
		}
		if res.BytesRead == 0 {
			b.Fatal("empty cached middle chunk")
		}
	}
}
