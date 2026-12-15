package app

import (
	"arcssh/internal/demo"
	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func TestLargeFileCommandSafetyAndOutputParsing(t *testing.T) {
	// 1) Injection payloads in both remotePath and query must remain strictly single-quoted and guarded by -e / --.
	maliciousPath := "/var/log/a'; rm -rf /; $(whoami) `id` $HOME.log"
	maliciousQuery := "-v --help '; cat /etc/passwd; $(touch /tmp/pwned) #"
	cmd, err := buildRemoteLargeSearchCommand(maliciousPath, fileops.LargeFileSearchRequest{
		Query:         maliciousQuery,
		IsRegex:       false,
		CaseSensitive: true,
		WholeWord:     true,
		MaxHits:       100,
	}, 100)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(cmd, "command -v rg") ||
		!strings.Contains(cmd, "rg --no-heading --no-filename --color=never -n -b -m 101 -F -w -e "+shellQuote(maliciousQuery)+" -- "+shellQuote(maliciousPath)) ||
		!strings.Contains(cmd, "LC_ALL=C grep -F -a -n -b -m 101 -w -e "+shellQuote(maliciousQuery)+" -- "+shellQuote(maliciousPath)) {
		t.Fatalf("unexpected generated command: %s", cmd)
	}

	// Regex mode must pass -E to grep and omit -F on rg; case-insensitive passes -i.
	regexCmd, err := buildRemoteLargeSearchCommand("/var/log/-dash.log", fileops.LargeFileSearchRequest{
		Query:         `ERROR\s+\d+`,
		IsRegex:       true,
		CaseSensitive: false,
		MaxHits:       5000, // Clamped to 2000 -> -m 2001
	}, 5000)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(regexCmd, "-m 2001 -i -e ") || !strings.Contains(regexCmd, "grep -E -a -n -b -m 2001 -i -e ") {
		t.Fatalf("unexpected regex command: %s", regexCmd)
	}

	// NUL byte rejection.
	if _, err := buildRemoteLargeSearchCommand("/tmp/a\x00b.log", fileops.LargeFileSearchRequest{Query: "ok"}, 10); err == nil {
		t.Fatal("accepted NUL byte in path")
	}
	if _, err := buildRemoteLargeSearchCommand("/tmp/a.log", fileops.LargeFileSearchRequest{Query: "a\x00b"}, 10); err == nil {
		t.Fatal("accepted NUL byte in query")
	}

	// 2) Output parsing for rg / grep, exitCode 1, exitCode >= 2, long line truncation, and maxHits overflow.
	longLine := strings.Repeat("前", 240) + "ERR_HIT" + strings.Repeat("后", 240)
	rgOut := "__ARCSSH_ENGINE__:rg\n" +
		"12:1024:2026-12-14 10:00:00 ERR_HIT: first failure\n" +
		"48:4096:" + longLine + "\n" +
		"99:8192:extra hit beyond maxHits\n"
	parsedRG, err := parseRemoteLargeSearchOutput(rgOut, 0, false, fileops.LargeFileSearchRequest{
		Query:         "ERR_HIT",
		CaseSensitive: true,
	}, "/var/log/app.log", 16384, 2, 11)
	if err != nil {
		t.Fatal(err)
	}
	if parsedRG.Engine != "rg" || !parsedRG.Truncated || parsedRG.TotalHits != 2 || len(parsedRG.Hits) != 2 || parsedRG.FileSize != 16384 {
		t.Fatalf("unexpected parsed rg output: %+v", parsedRG)
	}
	if parsedRG.Hits[0].LineNumber != 12 || parsedRG.Hits[0].ByteOffset != 1024 || parsedRG.Hits[0].MatchStart != 20 || parsedRG.Hits[0].MatchLength != 7 {
		t.Fatalf("unexpected hit[0]: %+v", parsedRG.Hits[0])
	}
	h1Runes := []rune(parsedRG.Hits[1].Text)
	if len(h1Runes) != fileops.LargeFileMaxHitTextRunes || string(h1Runes[parsedRG.Hits[1].MatchStart:parsedRG.Hits[1].MatchStart+parsedRG.Hits[1].MatchLength]) != "ERR_HIT" {
		t.Fatalf("unexpected centered hit[1]: len=%d hit=%+v", len(h1Runes), parsedRG.Hits[1])
	}

	// Single-exec output carrying __ARCSSH_SIZE__ must populate FileSize on both hit and exitCode 1.
	sizedRG, err := parseRemoteLargeSearchOutput(
		"__ARCSSH_ENGINE__:rg\n__ARCSSH_SIZE__:32768\n12:1024:2026-12-14 10:00:00 ERR_HIT: sized hit\n",
		0, false, fileops.LargeFileSearchRequest{Query: "ERR_HIT", CaseSensitive: true}, "/var/log/app.log", 0, 10, 5,
	)
	if err != nil || sizedRG.FileSize != 32768 || sizedRG.TotalHits != 1 {
		t.Fatalf("unexpected sized rg output: res=%+v err=%v", sizedRG, err)
	}
	sizedEmpty, err := parseRemoteLargeSearchOutput(
		"__ARCSSH_ENGINE__:grep\n__ARCSSH_SIZE__:32768\n",
		1, false, fileops.LargeFileSearchRequest{Query: "MISS"}, "/var/log/app.log", 0, 10, 2,
	)
	if err != nil || sizedEmpty.FileSize != 32768 || sizedEmpty.TotalHits != 0 || sizedEmpty.Engine != "grep" {
		t.Fatalf("unexpected sized empty grep output: res=%+v err=%v", sizedEmpty, err)
	}

	// Exit code 1 means zero matches (not an error).
	emptyGrep, err := parseRemoteLargeSearchOutput("__ARCSSH_ENGINE__:grep\n", 1, false, fileops.LargeFileSearchRequest{Query: "nope"}, "/var/log/app.log", 500, 100, 3)
	if err != nil {
		t.Fatal(err)
	}
	if emptyGrep.Engine != "grep" || emptyGrep.TotalHits != 0 || emptyGrep.Truncated || len(emptyGrep.Hits) != 0 {
		t.Fatalf("unexpected exitCode 1 parse: %+v", emptyGrep)
	}

	// Exit code >= 2 must return error to trigger sftp-stream fallback.
	if _, err := parseRemoteLargeSearchOutput("__ARCSSH_ENGINE__:grep\n", 2, false, fileops.LargeFileSearchRequest{Query: "x"}, "/var/log/app.log", 500, 100, 3); err == nil {
		t.Fatal("expected error on exitCode 2")
	}

	// Truncated exec output before reaching maxHits triggers fallback.
	if _, err := parseRemoteLargeSearchOutput("__ARCSSH_ENGINE__:rg\n1:0:partial", 0, true, fileops.LargeFileSearchRequest{Query: "partial"}, "/var/log/app.log", 500, 10, 3); err == nil {
		t.Fatal("expected error when exec stdout truncated before maxHits")
	}

	// 3) Jump-to-line awk command safety & parser.
	jumpCmd, err := buildRemoteJumpLineOffsetCommand("/var/log/a=1;rm -rf /'b.log", -3)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(jumpCmd, "-v target=1") || !strings.Contains(jumpCmd, "< '/var/log/a=1;rm -rf /'\\''b.log'") {
		t.Fatalf("unsafe jump command: %s", jumpCmd)
	}
	if ln, off, ok := parseRemoteJumpLineOffsetOutput("OK:42:2048\n"); !ok || ln != 42 || off != 2048 {
		t.Fatalf("unexpected OK jump parse: %d %d %v", ln, off, ok)
	}
	if ln, off, ok := parseRemoteJumpLineOffsetOutput("EOF:15:900\n"); !ok || ln != 15 || off != 900 {
		t.Fatalf("unexpected EOF jump parse: %d %d %v", ln, off, ok)
	}
	if ln, off, ok := parseRemoteJumpLineOffsetOutput("EOF:0:0\n"); !ok || ln != 1 || off != 0 {
		t.Fatalf("unexpected empty-file jump parse: %d %d %v", ln, off, ok)
	}
	if _, _, ok := parseRemoteJumpLineOffsetOutput("garbage"); ok {
		t.Fatal("accepted malformed jump output")
	}
}

type mockExecSftpServer struct {
	listener net.Listener
	port     int
	handlers sftp.Handlers
	execFn   func(cmd string) (stdout, stderr string, exitCode uint32)
	wg       sync.WaitGroup
	mu       sync.Mutex
	conns    map[net.Conn]struct{}
	closing  bool
}

func startMockExecSftpServer(t *testing.T, execFn func(cmd string) (string, string, uint32)) (*mockExecSftpServer, model.HostConfig) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &ssh.ServerConfig{
		PasswordCallback: func(meta ssh.ConnMetadata, pw []byte) (*ssh.Permissions, error) {
			if meta.User() == "ops" && string(pw) == "secret" {
				return nil, nil
			}
			return nil, errors.New("bad auth")
		},
	}
	cfg.AddHostKey(signer)

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &mockExecSftpServer{
		listener: ln,
		port:     ln.Addr().(*net.TCPAddr).Port,
		handlers: sftp.InMemHandler(),
		execFn:   execFn,
		conns:    make(map[net.Conn]struct{}),
	}
	srv.wg.Go(func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			srv.mu.Lock()
			if srv.closing {
				srv.mu.Unlock()
				_ = c.Close()
				return
			}
			srv.conns[c] = struct{}{}
			srv.mu.Unlock()

			srv.wg.Go(func() {
				defer c.Close()
				defer func() {
					srv.mu.Lock()
					delete(srv.conns, c)
					srv.mu.Unlock()
				}()
				_, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					if nc.ChannelType() != "session" {
						_ = nc.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					ch, chReqs, err := nc.Accept()
					if err != nil {
						continue
					}
					srv.wg.Go(func() {
						defer ch.Close()
						for req := range chReqs {
							switch req.Type {
							case "pty-req", "env", "window-change":
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
							case "shell":
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
								go func() { _, _ = io.Copy(io.Discard, ch) }()
							case "subsystem":
								var sub struct{ Value string }
								_ = ssh.Unmarshal(req.Payload, &sub)
								ok := sub.Value == "sftp"
								if req.WantReply {
									_ = req.Reply(ok, nil)
								}
								if ok {
									go func() {
										rs := sftp.NewRequestServer(ch, srv.handlers, sftp.WithStartDirectory("/work"))
										_ = rs.Serve()
										_ = rs.Close()
									}()
								}
							case "exec":
								var p struct{ Value string }
								_ = ssh.Unmarshal(req.Payload, &p)
								if req.WantReply {
									_ = req.Reply(true, nil)
								}
								go func(cmd string) {
									defer ch.Close()
									var stdout, stderr string
									var code uint32
									if srv.execFn != nil {
										stdout, stderr, code = srv.execFn(cmd)
									} else {
										code = 127
									}
									if stdout != "" {
										_, _ = io.WriteString(ch, stdout)
									}
									if stderr != "" {
										_, _ = io.WriteString(ch.Stderr(), stderr)
									}
									_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Code uint32 }{code}))
								}(p.Value)
							default:
								if req.WantReply {
									_ = req.Reply(false, nil)
								}
							}
						}
					})
				}
			})
		}
	})
	t.Cleanup(func() {
		srv.mu.Lock()
		srv.closing = true
		_ = srv.listener.Close()
		for c := range srv.conns {
			_ = c.Close()
		}
		srv.mu.Unlock()
		srv.wg.Wait()
	})

	host := model.HostConfig{
		Name: "mock-largefile-host",
		Host: "127.0.0.1",
		Port: srv.port,
		Auth: model.AuthConfig{
			Method:    "password",
			Username:  "ops",
			Password:  "secret",
			AuthOrder: []string{"password"},
		},
		Proxy: model.ProxyConfig{Type: "none"},
		Prefs: model.HostPrefs{
			TimeoutMs:  3000,
			TermType:   "xterm-256color",
			Encoding:   "utf-8",
			FollowCwd:  true,
		},
	}
	return srv, host
}

func setupTestApp(t *testing.T) (*App, chan model.HostKeyChallenge) {
	t.Helper()
	keys := make(chan model.HostKeyChallenge, 16)
	a, err := New(t.TempDir(), EmitterFunc(func(name string, v any) {
		if name == "hostkey:challenge" {
			keys <- v.(model.HostKeyChallenge)
		}
	}), Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := Shutdown(ctx, a); err != nil {
			t.Error(err)
		}
	})
	return a, keys
}

func connectTrustedMock(t *testing.T, a *App, keys chan model.HostKeyChallenge, cfg model.HostConfig) string {
	t.Helper()
	saved, err := a.SaveHost(cfg)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ID = saved.ID
	pending, err := a.TestConnection(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if pending.HostKeyPending != nil {
		ch := <-keys
		if err := a.RespondHostKey(ch.ChallengeID, true); err != nil {
			t.Fatal(err)
		}
	}
	sess, err := a.ConnectHost(saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	return sess.SessionID
}

func TestLargeFileAppEndToEnd(t *testing.T) {
	// Part A: Demo server E2E (exec returns 127 -> seamless fallback to SFTP streaming engine).
	dSrv, err := demo.Start(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = dSrv.Close() })

	a, keys := setupTestApp(t)
	cfg := dSrv.Host("demo-largefile", "")
	sessID := connectTrustedMock(t, a, keys, cfg)

	// Set MaxEditFileSizeMB = 1 to verify editableLimitBytes & recommendLargeMode calculation.
	prefs := a.GetAppPrefs()
	prefs.MaxEditFileSizeMB = 1
	if err := a.SaveAppPrefs(prefs); err != nil {
		t.Fatal(err)
	}

	logPath := demo.Home + "/logs/service-app.log"
	var bodyBuilder strings.Builder
	for i := 1; i <= 400; i++ {
		if i == 250 {
			fmt.Fprintf(&bodyBuilder, "2026-12-14 20:00:00 ERROR [line-%03d] database timeout\n", i)
		} else {
			fmt.Fprintf(&bodyBuilder, "2026-12-14 20:00:00 INFO  [line-%03d] ok\n", i)
		}
	}
	logBody := bodyBuilder.String()
	if err := a.SftpWriteText(sessID, logPath, logBody); err != nil {
		t.Fatal(err)
	}

	meta, err := a.SftpInspectFile(sessID, logPath)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Path != logPath || !meta.IsLikelyLog || meta.IsBinary || meta.Encoding != "utf-8" ||
		meta.EditableLimitBytes != 1<<20 || meta.RecommendLargeMode {
		t.Fatalf("unexpected inspect meta: %+v", meta)
	}

	// Read chunk tail & rotated detection.
	tailChunk, err := a.SftpReadFileChunk(sessID, logPath, fileops.FileChunkRequest{Mode: "tail"})
	if err != nil {
		t.Fatal(err)
	}
	if tailChunk.Path != logPath || !strings.Contains(tailChunk.Content, "[line-400]") {
		t.Fatalf("unexpected tail chunk: %+v", tailChunk)
	}
	rotChunk, err := a.SftpReadFileChunk(sessID, logPath, fileops.FileChunkRequest{
		Mode:   "offset",
		Offset: meta.Size + 5000,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !rotChunk.Rotated || rotChunk.BytesRead == 0 {
		t.Fatalf("expected rotated=true: %+v", rotChunk)
	}

	// Demo server returns exitCode 127 for unknown exec -> falls back to sftp-stream.
	searchRes, err := a.SftpSearchLargeFile(sessID, logPath, fileops.LargeFileSearchRequest{
		Query:         "database timeout",
		CaseSensitive: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if searchRes.Engine != "sftp-stream" || searchRes.TotalHits != 1 || searchRes.Hits[0].LineNumber != 250 || searchRes.Path != logPath {
		t.Fatalf("unexpected demo fallback search result: %+v", searchRes)
	}

	// JumpToLine fallback via SFTP 1MB stream.
	jumpRes, err := a.SftpJumpToLine(sessID, logPath, 250, 32*1024, "")
	if err != nil {
		t.Fatal(err)
	}
	if jumpRes.TargetLineNumber != 250 || !jumpRes.LineNumberExact || jumpRes.StartLine != 1 || !strings.Contains(jumpRes.Content, "[line-250]") {
		t.Fatalf("unexpected jump result: %+v", jumpRes)
	}

	// Part B: Mock SSH server supporting rg / grep / awk fast-paths and error fallbacks.
	var execMode string
	var modeMu sync.Mutex
	setExecMode := func(m string) {
		modeMu.Lock()
		execMode = m
		modeMu.Unlock()
	}
	getExecMode := func() string {
		modeMu.Lock()
		defer modeMu.Unlock()
		return execMode
	}

	mockPath := "/work/fast-track.log"
	mockContent := "alpha line 1\nbeta line 2\ngamma TARGET line 3\ndelta line 4\n"
	line3Offset := strings.Index(mockContent, "gamma TARGET line 3")

	_, mockHost := startMockExecSftpServer(t, func(cmd string) (string, string, uint32) {
		switch getExecMode() {
		case "rg-hit":
			if strings.Contains(cmd, "command -v rg") {
				return fmt.Sprintf("__ARCSSH_ENGINE__:rg\n3:%d:gamma TARGET line 3\n", line3Offset), "", 0
			}
		case "grep-empty":
			if strings.Contains(cmd, "command -v rg") {
				return "__ARCSSH_ENGINE__:grep\n", "", 1
			}
		case "exec-error":
			return "__ARCSSH_ENGINE__:grep\n", "grep: invalid option", 2
		case "awk-ok":
			if strings.Contains(cmd, "command -v awk") {
				return fmt.Sprintf("OK:3:%d\n", line3Offset), "", 0
			}
		case "awk-bad-offset":
			if strings.Contains(cmd, "command -v awk") {
				// Deliberately misalign by +2 bytes to verify ErrLineOffsetMismatch triggers exact stream fallback.
				return fmt.Sprintf("OK:3:%d\n", line3Offset+2), "", 0
			}
		}
		return "", "unsupported", 127
	})

	a2, keys2 := setupTestApp(t)
	mockSessID := connectTrustedMock(t, a2, keys2, mockHost)
	if err := a2.SftpWriteText(mockSessID, "/work/.keep", ""); err != nil {
		// Ensure /work exists in InMemHandler before writing target.
		_ = a2.SftpMkdir(mockSessID, "/work")
	}
	if err := a2.SftpWriteText(mockSessID, mockPath, mockContent); err != nil {
		t.Fatal(err)
	}

	// 1) Fast path rg hit.
	setExecMode("rg-hit")
	resRG, err := a2.SftpSearchLargeFile(mockSessID, mockPath, fileops.LargeFileSearchRequest{Query: "TARGET", CaseSensitive: true})
	if err != nil {
		t.Fatal(err)
	}
	if resRG.Engine != "rg" || resRG.TotalHits != 1 || resRG.Hits[0].ByteOffset != int64(line3Offset) || resRG.Hits[0].MatchStart != 6 {
		t.Fatalf("unexpected rg fast-path res: %+v", resRG)
	}

	// 2) Fast path grep exitCode 1 (no matches, no fallback).
	setExecMode("grep-empty")
	resGrepEmpty, err := a2.SftpSearchLargeFile(mockSessID, mockPath, fileops.LargeFileSearchRequest{Query: "MISSING", CaseSensitive: true})
	if err != nil {
		t.Fatal(err)
	}
	if resGrepEmpty.Engine != "grep" || resGrepEmpty.TotalHits != 0 {
		t.Fatalf("unexpected grep empty res: %+v", resGrepEmpty)
	}

	// 3) ExitCode 2 triggers seamless sftp-stream fallback.
	setExecMode("exec-error")
	resFallback, err := a2.SftpSearchLargeFile(mockSessID, mockPath, fileops.LargeFileSearchRequest{Query: "TARGET", CaseSensitive: true})
	if err != nil {
		t.Fatal(err)
	}
	if resFallback.Engine != "sftp-stream" || resFallback.TotalHits != 1 || resFallback.Hits[0].LineNumber != 3 {
		t.Fatalf("unexpected fallback res: %+v", resFallback)
	}

	// 4) GBK encoding bypasses remote exec completely and searches via SFTP stream.
	gbkPath := "/work/gbk-fast.log"
	gbkBytes, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte("第一行\n错误发生在此处\n"))
	if err != nil {
		t.Fatal(err)
	}
	if err := a2.withFiles(mockSessID, func(c *sftp.Client) error {
		f, err := c.Create(gbkPath)
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = bytes.NewReader(gbkBytes).WriteTo(f)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	setExecMode("rg-hit") // Would return rg if called, must be skipped for encoding == "gbk".
	resGBK, err := a2.SftpSearchLargeFile(mockSessID, gbkPath, fileops.LargeFileSearchRequest{
		Query:         "错误发生",
		CaseSensitive: true,
		Encoding:      "gbk",
	})
	if err != nil {
		t.Fatal(err)
	}
	if resGBK.Engine != "sftp-stream" || resGBK.TotalHits != 1 || resGBK.Hits[0].LineNumber != 2 {
		t.Fatalf("expected sftp-stream for GBK, got %+v", resGBK)
	}

	// 5) JumpToLine awk fast-path and misaligned-offset fallback verification.
	setExecMode("awk-ok")
	jFast, err := a2.SftpJumpToLine(mockSessID, mockPath, 3, 32*1024, "")
	if err != nil {
		t.Fatal(err)
	}
	if jFast.TargetLineNumber != 3 || jFast.TargetByteOffset != int64(line3Offset) || jFast.StartLine != 1 || !jFast.LineNumberExact {
		t.Fatalf("unexpected awk jump res: %+v", jFast)
	}

	setExecMode("awk-bad-offset")
	jRecover, err := a2.SftpJumpToLine(mockSessID, mockPath, 3, 32*1024, "")
	if err != nil {
		t.Fatal(err)
	}
	if jRecover.TargetLineNumber != 3 || jRecover.TargetByteOffset != int64(line3Offset) || !jRecover.LineNumberExact {
		t.Fatalf("expected misaligned awk offset to recover via stream, got %+v", jRecover)
	}

	// 6) SftpOpenFileSmart single-call edit & large modes plus handle invalidation on SftpWriteText.
	smallCfgPath := "/work/smart-app.conf"
	smallCfgBody := "listen = 127.0.0.1:8080\nmode = fast\n"
	if err := a2.SftpWriteText(mockSessID, smallCfgPath, smallCfgBody); err != nil {
		t.Fatal(err)
	}
	smartEdit, err := a2.SftpOpenFileSmart(mockSessID, smallCfgPath, fileops.SmartOpenFileRequest{ModeHint: "auto"})
	if err != nil {
		t.Fatal(err)
	}
	if smartEdit.Mode != "edit" || smartEdit.Editable == nil || smartEdit.Editable.Path != smallCfgPath || smartEdit.Editable.Content != smallCfgBody {
		t.Fatalf("unexpected SftpOpenFileSmart edit res: %+v", smartEdit)
	}

	smartLarge, err := a2.SftpOpenFileSmart(mockSessID, mockPath, fileops.SmartOpenFileRequest{
		ModeHint:           "large",
		InitialWindowBytes: fileops.LargeFileInitialWindowBytes,
	})
	if err != nil {
		t.Fatal(err)
	}
	if smartLarge.Mode != "large" || smartLarge.Chunk == nil || smartLarge.Chunk.Path != mockPath || !smartLarge.Meta.IsLikelyLog {
		t.Fatalf("unexpected SftpOpenFileSmart large res: %+v", smartLarge)
	}

	updatedMockBody := "alpha line 1\nbeta line 2\nupdated line 3 AFTER INVALIDATE\n"
	if err := a2.SftpWriteText(mockSessID, mockPath, updatedMockBody); err != nil {
		t.Fatal(err)
	}
	reread, err := a2.SftpReadFileChunk(mockSessID, mockPath, fileops.FileChunkRequest{Mode: "head", WindowBytes: 32 * 1024})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(reread.Content, "AFTER INVALIDATE") {
		t.Fatalf("expected SftpWriteText to invalidate pooled handle, got %+v", reread)
	}
}

func assertJSONKeys(t *testing.T, v any, wantKeys ...string) {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if len(m) != len(wantKeys) {
		t.Fatalf("JSON key count mismatch for %T: got %d (%v), want %d (%v)", v, len(m), m, len(wantKeys), wantKeys)
	}
	for _, k := range wantKeys {
		if _, ok := m[k]; !ok {
			t.Fatalf("missing JSON key %q in %T (%s)", k, v, string(raw))
		}
	}
}

func TestLargeFileJSONContract(t *testing.T) {
	assertJSONKeys(t, fileops.LargeFileMeta{},
		"path", "size", "modTime", "mode", "permOctal",
		"isBinary", "encoding", "isLikelyLog", "recommendLargeMode", "editableLimitBytes",
	)
	assertJSONKeys(t, fileops.FileChunkRequest{},
		"mode", "offset", "percent", "windowBytes", "encoding", "direction",
	)
	assertJSONKeys(t, fileops.FileChunkRequest{KnownFileSize: 1024, SkipStat: true},
		"mode", "offset", "percent", "windowBytes", "encoding", "direction", "knownFileSize", "skipStat",
	)
	assertJSONKeys(t, fileops.SmartOpenFileRequest{
		ModeHint:           "auto",
		Encoding:           "utf-8",
		ForceBinary:        true,
		InitialWindowBytes: fileops.LargeFileInitialWindowBytes,
	},
		"modeHint", "encoding", "forceBinary", "initialWindowBytes",
	)
	assertJSONKeys(t, fileops.SmartOpenFileResponse{
		Editable: &model.EditableFile{},
		Chunk:    &fileops.FileChunkResponse{},
	},
		"mode", "meta", "editable", "chunk", "durationMs",
	)
	assertJSONKeys(t, fileops.FileChunkResponse{},
		"path", "content", "fileSize", "modTime", "encoding", "isBinary",
		"startOffset", "endOffset", "bytesRead", "lineCount", "startLine", "lineNumberExact",
		"hasPrev", "hasNext", "rotated", "durationMs", "targetByteOffset", "targetLineNumber",
	)
	assertJSONKeys(t, fileops.LargeFileSearchRequest{},
		"query", "isRegex", "caseSensitive", "wholeWord", "maxHits", "encoding", "timeoutMs",
	)
	assertJSONKeys(t, fileops.LargeFileSearchResponse{Hits: []fileops.LargeFileHit{}},
		"path", "engine", "durationMs", "totalHits", "truncated", "fileSize", "hits",
	)
	assertJSONKeys(t, fileops.LargeFileHit{},
		"lineNumber", "byteOffset", "text", "matchStart", "matchLength",
	)
}
