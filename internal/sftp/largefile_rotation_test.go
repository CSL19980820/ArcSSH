package sftp

import (
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

// InMemHandler ignores Setstat for mtime. Give the two generations distinct
// whole-second timestamps without making these tests wait for the next second.
type logFileInfo struct {
	os.FileInfo
	mtime time.Time
}

func (f logFileInfo) ModTime() time.Time { return f.mtime }

type logFileLister struct {
	sftp.FileLister
	mtime atomic.Int64
	stats atomic.Int64
}

func (l *logFileLister) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	list, err := l.FileLister.Filelist(req)
	if err != nil || req.Method != "Stat" {
		return list, err
	}
	l.stats.Add(1)
	var items [1]os.FileInfo
	if _, err := list.ListAt(items[:], 0); err != nil {
		return nil, err
	}
	return infoLister{logFileInfo{items[0], time.Unix(l.mtime.Load(), 0)}}, nil
}

func TestLargeFileReplacement(t *testing.T) {
	const target = testCwd + "/app.log"
	const original = "old\nold\n"
	for _, action := range []string{"open", "head", "tail", "jump", "offset", "same-size", "old-suffix", "page-short"} {
		t.Run(action, func(t *testing.T) {
			var opens, fetched atomic.Int64
			list := &logFileLister{}
			list.mtime.Store(100)
			c := sftpFixture(t, func(h *sftp.Handlers) {
				h.FileGet = openCountingFileReader{countedReads{h.FileGet, &fetched}, &opens}
				list.FileLister = h.FileList
				h.FileList = list
			})
			defer CloseClientLargeFileHandles(c)
			writeRemoteBytes(t, c, target, []byte(original))
			first, err := OpenFileSmart(c, target, 1, SmartOpenFileRequest{ModeHint: "large"})
			require(t, err)
			replacement := "new\nnew\n"
			if action == "old-suffix" {
				// The old logger wrote a last line between our poll and rename.
				f, err := c.OpenFile(target, os.O_WRONLY)
				require(t, err)
				_, err = f.WriteAt([]byte("old!\n"), first.Meta.Size)
				require(t, err)
				require(t, f.Close())
				replacement += "fresh data\n"
			}
			if action == "page-short" {
				replacement = "new\n"
			}
			require(t, c.Rename(target, target+".1"))
			writeRemoteBytes(t, c, target, []byte(replacement))
			if action == "same-size" {
				list.mtime.Store(101)
			}
			before := list.stats.Load()
			fetched.Store(0)
			var got FileChunkResponse
			switch action {
			case "open":
				res, err := OpenFileSmart(c, target, 1, SmartOpenFileRequest{})
				require(t, err)
				got = *res.Chunk
			case "head", "tail":
				got, err = ReadLargeFileChunk(c, target, FileChunkRequest{Mode: action})
			case "jump":
				got, err = JumpToLineStream(t.Context(), c, target, 2, 0, "")
			case "offset":
				got, err = ReadLargeFileChunkAtLineOffset(c, target, 2, 4, 0, "")
			case "page-short":
				InvalidateLargeFileHandle(c, target)
				got, err = ReadLargeFileChunk(c, target, FileChunkRequest{Mode: "offset", KnownFileSize: first.Meta.Size, SkipStat: true})
			default:
				got, err = ReadLargeFileChunk(c, target, FileChunkRequest{Mode: "offset", Direction: "forward", Offset: first.Meta.Size})
				if !got.Rotated {
					t.Errorf("log replacement not reported")
				}
			}
			require(t, err)
			if action == "offset" && fetched.Load() != int64(len(replacement)) {
				t.Fatalf("line boundary check read extra bytes: %d", fetched.Load())
			}
			if action != "page-short" && opens.Load() != 2 {
				t.Fatalf("replacement should open once, total opens=%d", opens.Load())
			}
			t.Logf("opens=%d stats=%d fetched=%d", opens.Load()-1, list.stats.Load()-before, fetched.Load())
			if got.Content != replacement || got.FileSize != int64(len(replacement)) || got.HasNext {
				t.Fatalf("want only current file %q, got %+v", replacement, got)
			}
			before = list.stats.Load()
			beforeOpens := opens.Load()
			again, err := ReadLargeFileChunk(c, target, FileChunkRequest{Mode: "offset", KnownFileSize: got.FileSize, SkipStat: true})
			require(t, err)
			if again.Content != replacement || list.stats.Load() != before || opens.Load() != beforeOpens {
				t.Fatalf("paging did not reuse replacement: %q", again.Content)
			}
			fetched.Store(0)
			poll, err := ReadLargeFileChunk(c, target, FileChunkRequest{Mode: "offset", Offset: got.FileSize})
			require(t, err)
			if poll.Rotated || poll.BytesRead != 0 || list.stats.Load() != before+1 || opens.Load() != beforeOpens || fetched.Load() != 0 {
				t.Fatalf("idle poll should only stat once, got %+v", poll)
			}
		})
	}
}

func TestLargeFileJumpOpenCount(t *testing.T) {
	const target = testCwd + "/jump.log"
	var opens atomic.Int64
	c := sftpFixture(t, func(h *sftp.Handlers) {
		h.FileGet = openCountingFileReader{h.FileGet, &opens}
	})
	defer CloseClientLargeFileHandles(c)
	writeRemoteBytes(t, c, target, []byte("one\ntwo\n"))
	got, err := JumpToLineStream(t.Context(), c, target, 2, 0, "")
	require(t, err)
	if got.TargetByteOffset != 4 || opens.Load() != 1 {
		t.Fatalf("jump opened %d files, want one scan and read on the same file, result=%+v", opens.Load(), got)
	}
}

func TestLargeFileJumpDoesNotBlockPaging(t *testing.T) {
	const target = testCwd + "/paging.log"
	const body = "one\ntwo\n"
	gate := &overlapGate{ready: make(chan struct{})}
	c := sftpFixture(t, func(h *sftp.Handlers) {
		h.FileGet = gatedFiles{FileReader: h.FileGet, reads: gate}
	})
	defer CloseClientLargeFileHandles(c)
	writeRemoteBytes(t, c, target, []byte(body))
	entry, _, _, err := acquireLargeReadHandle(c, target)
	require(t, err)
	releaseLargeReadHandle(entry, false)
	done := make(chan error, 1)
	go func() {
		_, err := JumpToLineStream(t.Context(), c, target, 2, 0, "")
		done <- err
	}()
	deadline := time.Now().Add(time.Second)
	for gate.started.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("scan did not start")
		}
		time.Sleep(time.Millisecond)
	}
	page, err := ReadLargeFileChunk(c, target, FileChunkRequest{Mode: "offset", SkipStat: true, KnownFileSize: int64(len(body))})
	require(t, err)
	require(t, <-done)
	if page.Content != body {
		t.Fatalf("paging during jump returned %q", page.Content)
	}
}
