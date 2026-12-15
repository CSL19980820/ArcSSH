package sftp

import (
	"arcssh/internal/model"
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/pkg/sftp"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func TestParseLsOutputFullTimeAndClassic(t *testing.T) {
	raw := strings.Join([]string{
		"total 24",
		"drwxr-xr-x 2 root root 4096 2025-05-10 14:22:31.000000000 +0800 .",
		"drwxr-xr-x 5 root root 4096 2025-05-10 14:22:31.000000000 +0800 ..",
		"-rw-r--r-- 1 root root 1024 2025-05-10 14:22:31.000000000 +0800 .env",
		"drwxr-xr-x 3 root root 4096 2025-05-10 14:22:31.000000000 +0800 my folder",
		"-rwsr-xr-t 1 root root 2048 Jan  5 2024 app server.bin",
		"lrwxrwxrwx 1 root root   11 May 10 12:30 latest -> release-1.0",
	}, "\n")

	visible := ParseLsOutput("/opt", raw, false)
	if len(visible) != 3 {
		t.Fatalf("expected 3 visible entries, got %d: %+v", len(visible), visible)
	}
	if !visible[0].IsDir || visible[0].Name != "my folder" || visible[0].Path != "/opt/my folder" {
		t.Fatalf("unexpected dir entry: %+v", visible[0])
	}
	if visible[1].Name != "app server.bin" || visible[1].PermOctal != "5755" || visible[1].Size != 2048 {
		t.Fatalf("unexpected file entry: %+v", visible[1])
	}
	if !visible[2].IsSymlink || visible[2].Name != "latest" || visible[2].LinkTarget != "release-1.0" {
		t.Fatalf("unexpected symlink entry: %+v", visible[2])
	}

	withHidden := ParseLsOutput("/opt", raw, true)
	if len(withHidden) != 4 {
		t.Fatalf("expected 4 entries with hidden enabled, got %d", len(withHidden))
	}
}

func TestScpSendAndReceiveStreams(t *testing.T) {
	payload := bytes.Repeat([]byte("scp-stream-payload-0123456789\n"), 200)

	// Simulate remote `scp -t` receiver for ScpSendStream.
	c2sR, c2sW := io.Pipe()
	s2cR, s2cW := io.Pipe()
	var received bytes.Buffer
	var recvHeader string
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer c2sR.Close()
		defer s2cW.Close()
		br := bufio.NewReader(c2sR)
		_, _ = s2cW.Write([]byte{0}) // initial ready
		hdr, err := br.ReadString('\n')
		if err != nil {
			return
		}
		recvHeader = strings.TrimSpace(hdr)
		_, _ = s2cW.Write([]byte{0}) // header ack
		parts := strings.SplitN(recvHeader, " ", 3)
		sz, _ := strconv.ParseInt(parts[1], 10, 64)
		_, _ = io.CopyN(&received, br, sz)
		_, _ = br.ReadByte()         // trailing 0 byte
		_, _ = s2cW.Write([]byte{0}) // done ack
	}()

	var sentBytes int64
	err := ScpSendStream(context.Background(), c2sW, s2cR, "config.yml", 0640, int64(len(payload)), bytes.NewReader(payload), func(n int64) {
		sentBytes += n
	})
	_ = c2sW.Close()
	_ = s2cR.Close()
	wg.Wait()
	require(t, err)
	if sentBytes != int64(len(payload)) || !bytes.Equal(received.Bytes(), payload) {
		t.Fatalf("SCP send mismatch: sent=%d recv=%d", sentBytes, received.Len())
	}
	if recvHeader != fmt.Sprintf("C0640 %d config.yml", len(payload)) {
		t.Fatalf("unexpected SCP header: %q", recvHeader)
	}

	// Simulate remote `scp -f` sender for ScpReceiveStream.
	c2sR2, c2sW2 := io.Pipe()
	s2cR2, s2cW2 := io.Pipe()
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer c2sR2.Close()
		defer s2cW2.Close()
		br := bufio.NewReader(c2sR2)
		_, _ = br.ReadByte() // client ready
		_, _ = io.WriteString(s2cW2, fmt.Sprintf("C0644 %d remote.log\n", len(payload)))
		_, _ = br.ReadByte() // header ack
		_, _ = s2cW2.Write(payload)
		_, _ = s2cW2.Write([]byte{0}) // eof byte
		_, _ = br.ReadByte()          // final ack
	}()

	var dst bytes.Buffer
	name, gotSize, err := ScpReceiveStream(context.Background(), c2sW2, s2cR2, &dst, nil)
	_ = c2sW2.Close()
	_ = s2cR2.Close()
	wg.Wait()
	require(t, err)
	if name != "remote.log" || gotSize != int64(len(payload)) || !bytes.Equal(dst.Bytes(), payload) {
		t.Fatalf("SCP receive mismatch: name=%q size=%d", name, gotSize)
	}
}

func TestFilenameGB18030RoundTrip(t *testing.T) {
	original := "/数据目录/中文配置.conf"
	encoded := EncodeRemoteFilename(original, "gb18030")
	wantGBK, err := simplifiedchinese.GB18030.NewEncoder().String(original)
	require(t, err)
	if encoded != wantGBK {
		t.Fatalf("GB18030 encode mismatch")
	}
	decoded := DecodeRemoteFilename(encoded, "gb18030")
	if decoded != original {
		t.Fatalf("GB18030 decode mismatch: got %q want %q", decoded, original)
	}
}

func TestUploadAndDownloadTailSHA256Resume(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	svc := New(func(string, any) {})
	dataDir := t.TempDir()
	svc.SetDataDir(dataDir)

	localDir := t.TempDir()
	localSrc := filepath.Join(localDir, "large.bin")
	fullData := make([]byte, 256<<10) // 256 KiB
	for i := range fullData {
		fullData[i] = byte((i*31 + 17) & 0xff)
	}
	require(t, os.WriteFile(localSrc, fullData, 0644))

	remoteDst := path.Join(testCwd, "large.bin")
	remotePart := DeterministicRemotePartPath(localSrc, remoteDst)

	// Pre-seed a valid 100 KiB partial file on the remote side.
	partLen := int64(100 << 10)
	rf, err := c.Create(remotePart)
	require(t, err)
	_, err = rf.Write(fullData[:partLen])
	require(t, err)
	require(t, rf.Close())

	if off := VerifyUploadResumeOffset(c, localSrc, remotePart, int64(len(fullData))); off != partLen {
		t.Fatalf("expected verified upload resume offset %d, got %d", partLen, off)
	}

	open := func(context.Context) (*sftp.Client, func(), error) { return c, func() {}, nil }
	uploaded, err := svc.UploadPaths(context.Background(), open, c.Remove, "sess-1", testCwd, []string{localSrc})
	require(t, err)
	if len(uploaded) != 1 || uploaded[0] != remoteDst {
		t.Fatalf("unexpected uploaded list: %v", uploaded)
	}
	gotRemote, err := c.Open(remoteDst)
	require(t, err)
	remoteBytes, err := io.ReadAll(gotRemote)
	require(t, gotRemote.Close())
	require(t, err)
	if !bytes.Equal(remoteBytes, fullData) {
		t.Fatalf("resumed upload corrupted data: len=%d", len(remoteBytes))
	}

	// Corrupt partial local file must be rejected by 64 KiB SHA-256 verification and restarted cleanly.
	localDst := filepath.Join(localDir, "downloaded.bin")
	localPart := DeterministicLocalPartPath(remoteDst, localDst)
	corruptPrefix := append([]byte(nil), fullData[:partLen]...)
	corruptPrefix[len(corruptPrefix)-10] ^= 0xff
	require(t, os.WriteFile(localPart, corruptPrefix, 0644))
	if off := VerifyDownloadResumeOffset(c, remoteDst, localPart, int64(len(fullData))); off != 0 {
		t.Fatalf("corrupted partial file must not resume, got offset %d", off)
	}

	// Valid local partial file must verify and resume cleanly.
	require(t, os.WriteFile(localPart, fullData[:partLen], 0644))
	if off := VerifyDownloadResumeOffset(c, remoteDst, localPart, int64(len(fullData))); off != partLen {
		t.Fatalf("expected verified download resume offset %d, got %d", partLen, off)
	}
	require(t, svc.DownloadToPath(context.Background(), open, "sess-1", remoteDst, localDst))
	gotLocal, err := os.ReadFile(localDst)
	require(t, err)
	if !bytes.Equal(gotLocal, fullData) {
		t.Fatalf("resumed download corrupted data: len=%d", len(gotLocal))
	}

	// Verify transfers.json was persisted inside <dataDir>.
	if _, err := os.Stat(filepath.Join(dataDir, "transfers.json")); err != nil {
		t.Fatalf("expected persisted transfers.json: %v", err)
	}
}

func TestConflictPromptKeepBothAndSkip(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	var svc *Service
	svc = New(func(event string, payload any) {
		if event == "sftp:conflict" {
			item := payload.(model.SftpConflictItem)
			go func() {
				_ = svc.ResolveConflict(item.TransferID, ConflictKeepBoth, false)
			}()
		}
	})
	svc.SetDefaultConflictPolicy(ConflictAsk)

	existing := path.Join(testCwd, "notes.txt")
	f, err := c.Create(existing)
	require(t, err)
	_, err = f.Write([]byte("old"))
	require(t, err)
	require(t, f.Close())

	localFile := filepath.Join(t.TempDir(), "notes.txt")
	require(t, os.WriteFile(localFile, []byte("new"), 0644))

	open := func(context.Context) (*sftp.Client, func(), error) { return c, func() {}, nil }
	uploaded, err := svc.UploadPaths(context.Background(), open, c.Remove, "sess-conflict", testCwd, []string{localFile})
	require(t, err)
	wantCopy := path.Join(testCwd, "notes (1).txt")
	if len(uploaded) != 1 || uploaded[0] != wantCopy {
		t.Fatalf("expected keep-both target %q, got %v", wantCopy, uploaded)
	}
	oldText, err := ReadText(c, existing, 1)
	require(t, err)
	newText, err := ReadText(c, wantCopy, 1)
	require(t, err)
	if oldText != "old" || newText != "new" {
		t.Fatalf("keep-both contents unexpected: old=%q new=%q", oldText, newText)
	}
}

func TestDownloadDirectoryAggregatesUnderSingleParent(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	remoteDir := path.Join(testCwd, "logs")
	require(t, c.MkdirAll(remoteDir))
	for i := range 5 {
		f, err := c.Create(path.Join(remoteDir, fmt.Sprintf("f%d.log", i)))
		require(t, err)
		_, err = f.Write([]byte("line\n"))
		require(t, err)
		require(t, f.Close())
	}

	svc := New(func(string, any) {})
	open := func(context.Context) (*sftp.Client, func(), error) { return c, func() {}, nil }
	outDir := t.TempDir()
	require(t, svc.DownloadPaths(context.Background(), open, "sess-agg", []string{remoteDir}, outDir))

	top := svc.ListTransfers()
	if len(top) != 1 {
		t.Fatalf("expected 1 aggregated top-level transfer, got %d", len(top))
	}
	if top[0].ChildrenCount != 5 || top[0].Status != "done" {
		t.Fatalf("unexpected parent record: %+v", top[0])
	}
	children := svc.ListTransferChildren(top[0].TransferID)
	if len(children) != 5 {
		t.Fatalf("expected 5 child records, got %d", len(children))
	}
}
