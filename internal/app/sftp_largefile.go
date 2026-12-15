package app

import (
	fileops "arcssh/internal/sftp"
	"arcssh/internal/sshclient"
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/pkg/sftp"
)

const largeFileJumpExecTimeout = 15 * time.Second

func (a *App) isSudoSftpSession(sessionID string) bool {
	h, ok := a.sessionHostConfig(sessionID)
	return ok && h.SudoSftp
}

func (a *App) withFilesIdempotentCtx(id string, action func(context.Context, *sftp.Client) error) error {
	return a.withSession(id, func(ctx context.Context, session *sshclient.Session) error {
		if h, ok := a.sessionHostConfig(id); ok && h.SudoSftp {
			c, err := a.openSudoClient(ctx, id, h)
			if err != nil {
				return err
			}
			err = action(ctx, c)
			if err != nil && ctx.Err() == nil && isStaleSftpChannelErr(err) {
				a.resetSudoClient(id)
				fresh, reopenErr := a.openSudoClient(ctx, id, h)
				if reopenErr != nil {
					return err
				}
				return action(ctx, fresh)
			}
			return err
		}
		files, err := session.SFTP()
		if err != nil {
			return err
		}
		err = action(ctx, files)
		if err != nil && ctx.Err() == nil && isStaleSftpChannelErr(err) {
			fileops.CloseClientLargeFileHandles(files)
			session.ResetSFTP(files)
			fresh, reopenErr := session.SFTP()
			if reopenErr != nil {
				return err
			}
			return action(ctx, fresh)
		}
		return err
	})
}

// SftpInspectFile inspects remote file metadata and reads at most 8192 bytes to infer binary status and encoding.
func (a *App) SftpInspectFile(sessionId, remotePath string) (fileops.LargeFileMeta, error) {
	var result fileops.LargeFileMeta
	if err := validRemote(remotePath); err != nil {
		return result, err
	}
	rawPath := fileops.EncodeRemoteFilename(remotePath, a.effectiveFilenameEncoding(sessionId))
	editableLimitBytes := int64(a.store.AppPrefs().MaxEditFileSizeMB) << 20
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		meta, err := fileops.InspectLargeFile(c, rawPath, editableLimitBytes)
		if err != nil {
			return err
		}
		meta.Path = remotePath
		meta.IsLikelyLog = fileops.IsLikelyLogPath(remotePath)
		meta.RecommendLargeMode = meta.Size > meta.EditableLimitBytes || (meta.IsLikelyLog && meta.Size > 2*1024*1024)
		result = meta
		return nil
	})
	return result, err
}

// SftpOpenFileSmart opens a remote file in one SFTP round trip by reading the initial probe/window chunk alongside metadata.
func (a *App) SftpOpenFileSmart(sessionId, remotePath string, req fileops.SmartOpenFileRequest) (fileops.SmartOpenFileResponse, error) {
	var result fileops.SmartOpenFileResponse
	if err := validRemote(remotePath); err != nil {
		return result, err
	}
	rawPath := fileops.EncodeRemoteFilename(remotePath, a.effectiveFilenameEncoding(sessionId))
	editableLimitBytes := int64(a.store.AppPrefs().MaxEditFileSizeMB) << 20
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		resp, openErr := fileops.OpenFileSmart(c, rawPath, editableLimitBytes, req)
		if openErr != nil {
			return openErr
		}
		resp.Meta.Path = remotePath
		resp.Meta.IsLikelyLog = fileops.IsLikelyLogPath(remotePath)
		resp.Meta.RecommendLargeMode = resp.Meta.Size > resp.Meta.EditableLimitBytes || (resp.Meta.IsLikelyLog && resp.Meta.Size > 2*1024*1024)
		if resp.Editable != nil {
			resp.Editable.Path = remotePath
		}
		if resp.Chunk != nil {
			resp.Chunk.Path = remotePath
		}
		result = resp
		return nil
	})
	return result, err
}

// SftpReadFileChunk reads a line- and character-boundary-aligned window from a remote file.
func (a *App) SftpReadFileChunk(sessionId, remotePath string, req fileops.FileChunkRequest) (fileops.FileChunkResponse, error) {
	var result fileops.FileChunkResponse
	if err := validRemote(remotePath); err != nil {
		return result, err
	}
	rawPath := fileops.EncodeRemoteFilename(remotePath, a.effectiveFilenameEncoding(sessionId))
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		chunk, err := fileops.ReadLargeFileChunk(c, rawPath, req)
		if err != nil {
			return err
		}
		chunk.Path = remotePath
		result = chunk
		return nil
	})
	return result, err
}

// buildRemoteLargeSearchCommand builds a shell-injection-proof command preferring rg and falling back to grep.
func buildRemoteLargeSearchCommand(remotePath string, req fileops.LargeFileSearchRequest, maxHits int) (string, error) {
	if remotePath == "" || strings.ContainsRune(remotePath, 0) {
		return "", errors.New("remote path is required")
	}
	if req.Query == "" {
		return "", errors.New("search query is required")
	}
	if strings.ContainsRune(req.Query, 0) {
		return "", errors.New("search query contains invalid NUL byte")
	}
	maxHits = fileops.ClampSearchMaxHits(maxHits)
	limitArg := strconv.Itoa(maxHits + 1)
	quotedQuery := shellQuote(req.Query)
	quotedPath := shellQuote(remotePath)

	var rgFlags strings.Builder
	rgFlags.WriteString("rg --no-heading --no-filename --color=never -n -b -m ")
	rgFlags.WriteString(limitArg)
	if !req.IsRegex {
		rgFlags.WriteString(" -F")
	}
	if !req.CaseSensitive {
		rgFlags.WriteString(" -i")
	}
	if req.WholeWord {
		rgFlags.WriteString(" -w")
	}
	rgFlags.WriteString(" -e ")
	rgFlags.WriteString(quotedQuery)
	rgFlags.WriteString(" -- ")
	rgFlags.WriteString(quotedPath)

	var grepFlags strings.Builder
	grepFlags.WriteString("LC_ALL=C grep")
	if req.IsRegex {
		grepFlags.WriteString(" -E")
	} else {
		grepFlags.WriteString(" -F")
	}
	grepFlags.WriteString(" -a -n -b -m ")
	grepFlags.WriteString(limitArg)
	if !req.CaseSensitive {
		grepFlags.WriteString(" -i")
	}
	if req.WholeWord {
		grepFlags.WriteString(" -w")
	}
	grepFlags.WriteString(" -e ")
	grepFlags.WriteString(quotedQuery)
	grepFlags.WriteString(" -- ")
	grepFlags.WriteString(quotedPath)

	return fmt.Sprintf(
		"if [ ! -f %s ]; then exit 2; fi; __s=$(stat -c %%s %s 2>/dev/null || stat -f %%z %s 2>/dev/null || printf 0); if command -v rg >/dev/null 2>&1; then printf '__ARCSSH_ENGINE__:rg\\n__ARCSSH_SIZE__:%%s\\n' \"$__s\"; %s; else printf '__ARCSSH_ENGINE__:grep\\n__ARCSSH_SIZE__:%%s\\n' \"$__s\"; %s; fi",
		quotedPath,
		quotedPath,
		quotedPath,
		rgFlags.String(),
		grepFlags.String(),
	), nil
}

func parseRemoteLargeSearchOutput(
	stdout string,
	exitCode int,
	execTruncated bool,
	req fileops.LargeFileSearchRequest,
	remotePath string,
	fileSize int64,
	maxHits int,
	durationMs int64,
) (fileops.LargeFileSearchResponse, error) {
	if exitCode >= 2 {
		return fileops.LargeFileSearchResponse{}, fmt.Errorf("remote search exited with code %d", exitCode)
	}
	nl := strings.IndexByte(stdout, '\n')
	if nl < 0 {
		return fileops.LargeFileSearchResponse{}, errors.New("missing remote search engine header")
	}
	header := strings.TrimSuffix(stdout[:nl], "\r")
	var engine string
	switch header {
	case "__ARCSSH_ENGINE__:rg":
		engine = "rg"
	case "__ARCSSH_ENGINE__:grep":
		engine = "grep"
	default:
		return fileops.LargeFileSearchResponse{}, fmt.Errorf("unexpected search engine header %q", header)
	}

	body := stdout[nl+1:]
	if strings.HasPrefix(body, "__ARCSSH_SIZE__:") {
		nextNL := strings.IndexByte(body, '\n')
		var sizeLine string
		if nextNL >= 0 {
			sizeLine = strings.TrimSuffix(body[:nextNL], "\r")
			body = body[nextNL+1:]
		} else {
			sizeLine = strings.TrimSuffix(body, "\r")
			body = ""
		}
		rawSize := strings.TrimPrefix(sizeLine, "__ARCSSH_SIZE__:")
		if parsedSize, parseErr := strconv.ParseInt(strings.TrimSpace(rawSize), 10, 64); parseErr == nil && parsedSize >= 0 {
			if fileSize <= 0 || parsedSize > 0 {
				fileSize = parsedSize
			}
		}
	}

	if exitCode == 1 {
		return fileops.LargeFileSearchResponse{
			Path:       remotePath,
			Engine:     engine,
			DurationMs: durationMs,
			TotalHits:  0,
			Truncated:  false,
			FileSize:   fileSize,
			Hits:       []fileops.LargeFileHit{},
		}, nil
	}

	matcher, err := fileops.CompileLineMatcher(req)
	if err != nil {
		return fileops.LargeFileSearchResponse{}, err
	}

	lines := strings.Split(body, "\n")
	if execTruncated && len(lines) > 0 {
		// Drop the potentially incomplete final line when SSH ExecResult hit the 256KiB cap.
		lines = lines[:len(lines)-1]
	}

	hits := make([]fileops.LargeFileHit, 0, min(maxHits, len(lines)))
	truncated := false
	for _, rawLine := range lines {
		line := strings.TrimSuffix(rawLine, "\r")
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, ":", 3)
		if len(parts) != 3 {
			return fileops.LargeFileSearchResponse{}, fmt.Errorf("malformed remote search line %q", line)
		}
		lineNum, err := strconv.ParseInt(parts[0], 10, 64)
		if err != nil || lineNum < 1 {
			return fileops.LargeFileSearchResponse{}, fmt.Errorf("invalid line number in %q", line)
		}
		byteOff, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil || byteOff < 0 {
			return fileops.LargeFileSearchResponse{}, fmt.Errorf("invalid byte offset in %q", line)
		}
		if len(hits) >= maxHits {
			truncated = true
			break
		}
		text := parts[2]
		matched, matchStart, matchLen := matcher.MatchLine(text)
		if !matched {
			matchStart, matchLen = 0, 0
		}
		normText, normStart, normLen := fileops.NormalizeSearchHitText(text, matchStart, matchLen)
		hits = append(hits, fileops.LargeFileHit{
			LineNumber:  lineNum,
			ByteOffset:  byteOff,
			Text:        normText,
			MatchStart:  normStart,
			MatchLength: normLen,
		})
	}

	if execTruncated && !truncated && len(hits) < maxHits {
		return fileops.LargeFileSearchResponse{}, errors.New("remote search output truncated before maxHits")
	}

	return fileops.LargeFileSearchResponse{
		Path:       remotePath,
		Engine:     engine,
		DurationMs: durationMs,
		TotalHits:  len(hits),
		Truncated:  truncated,
		FileSize:   fileSize,
		Hits:       hits,
	}, nil
}

// SftpSearchLargeFile searches a remote file using remote rg/grep fast path when supported,
// seamlessly falling back to the 1MiB SFTP streaming engine on GBK or unsupported environments.
func (a *App) SftpSearchLargeFile(sessionId, remotePath string, req fileops.LargeFileSearchRequest) (fileops.LargeFileSearchResponse, error) {
	started := time.Now()
	if err := validRemote(remotePath); err != nil {
		return fileops.LargeFileSearchResponse{}, err
	}
	explicitEnc, err := fileops.NormalizeLargeFileEncoding(req.Encoding)
	if err != nil {
		return fileops.LargeFileSearchResponse{}, err
	}
	if req.Query == "" {
		return fileops.LargeFileSearchResponse{
			Path:   remotePath,
			Engine: "sftp-stream",
			Hits:   []fileops.LargeFileHit{},
		}, nil
	}
	if strings.ContainsRune(req.Query, 0) {
		return fileops.LargeFileSearchResponse{}, errors.New("search query contains invalid NUL byte")
	}
	if _, err := fileops.CompileLineMatcher(req); err != nil {
		return fileops.LargeFileSearchResponse{}, err
	}

	maxHits := fileops.ClampSearchMaxHits(req.MaxHits)
	timeoutMs := fileops.ClampSearchTimeoutMs(req.TimeoutMs)
	totalBudget := time.Duration(timeoutMs) * time.Millisecond
	rawPath := fileops.EncodeRemoteFilename(remotePath, a.effectiveFilenameEncoding(sessionId))

	canTryFastPath := explicitEnc != "gbk" && !a.isSudoSftpSession(sessionId) && !strings.ContainsAny(req.Query, "\r\n")
	if canTryFastPath {
		if cmd, cmdErr := buildRemoteLargeSearchCommand(rawPath, req, maxHits); cmdErr == nil {
			var execRes sshclient.ExecResult
			execErr := a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
				execCtx, cancel := context.WithTimeout(ctx, totalBudget)
				defer cancel()
				res, err := session.ExecCommand(execCtx, cmd)
				execRes = res
				return err
			})
			if execErr == nil {
				parsed, parseErr := parseRemoteLargeSearchOutput(
					execRes.Stdout,
					execRes.ExitCode,
					execRes.Truncated,
					req,
					remotePath,
					0,
					maxHits,
					time.Since(started).Milliseconds(),
				)
				if parseErr == nil {
					if parsed.FileSize == 0 && len(parsed.Hits) > 0 {
						_ = a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
							if info, statErr := c.Stat(rawPath); statErr == nil && info.Mode().IsRegular() {
								parsed.FileSize = info.Size()
							}
							return nil
						})
					}
					parsed.DurationMs = time.Since(started).Milliseconds()
					return parsed, nil
				}
			} else if errors.Is(execErr, context.DeadlineExceeded) && time.Since(started) >= totalBudget {
				return fileops.LargeFileSearchResponse{}, execErr
			}
		}
	}

	remaining := totalBudget - time.Since(started)
	if remaining <= 0 {
		return fileops.LargeFileSearchResponse{}, context.DeadlineExceeded
	}
	var streamRes fileops.LargeFileSearchResponse
	err = a.withFilesIdempotentCtx(sessionId, func(ctx context.Context, c *sftp.Client) error {
		streamCtx, cancel := context.WithTimeout(ctx, remaining)
		defer cancel()
		res, sErr := fileops.SearchLargeFileStream(streamCtx, c, rawPath, req)
		if sErr != nil {
			return sErr
		}
		res.Path = remotePath
		res.DurationMs = time.Since(started).Milliseconds()
		streamRes = res
		return nil
	})
	return streamRes, err
}

func buildRemoteJumpLineOffsetCommand(remotePath string, lineNumber int64) (string, error) {
	if remotePath == "" || strings.ContainsRune(remotePath, 0) {
		return "", errors.New("remote path is required")
	}
	if lineNumber < 1 {
		lineNumber = 1
	}
	quotedPath := shellQuote(remotePath)
	return fmt.Sprintf(
		"if command -v awk >/dev/null 2>&1; then LC_ALL=C awk -v target=%d 'BEGIN{off=0;prev=0;found=0} NR==target{print \"OK:\" NR \":\" off; found=1; exit 0} {prev=off; off+=length($0)+1} END{if(!found) print \"EOF:\" NR \":\" prev}' < %s; else exit 127; fi",
		lineNumber,
		quotedPath,
	), nil
}

func parseRemoteJumpLineOffsetOutput(stdout string) (resolvedLine int64, offset int64, ok bool) {
	line := strings.TrimSpace(stdout)
	if line == "" {
		return 0, 0, false
	}
	parts := strings.Split(line, ":")
	if len(parts) != 3 {
		return 0, 0, false
	}
	switch parts[0] {
	case "OK", "EOF":
	default:
		return 0, 0, false
	}
	ln, err1 := strconv.ParseInt(parts[1], 10, 64)
	off, err2 := strconv.ParseInt(parts[2], 10, 64)
	if err1 != nil || err2 != nil || off < 0 {
		return 0, 0, false
	}
	if parts[0] == "EOF" && ln == 0 {
		return 1, 0, true
	}
	if ln < 1 {
		return 0, 0, false
	}
	return ln, off, true
}

// SftpJumpToLine locates lineNumber (clamped >= 1) and returns a centered window with exact startLine.
func (a *App) SftpJumpToLine(sessionId, remotePath string, lineNumber int64, windowBytes int, encoding string) (fileops.FileChunkResponse, error) {
	var result fileops.FileChunkResponse
	if err := validRemote(remotePath); err != nil {
		return result, err
	}
	if lineNumber < 1 {
		lineNumber = 1
	}
	explicitEnc, err := fileops.NormalizeLargeFileEncoding(encoding)
	if err != nil {
		return result, err
	}
	rawPath := fileops.EncodeRemoteFilename(remotePath, a.effectiveFilenameEncoding(sessionId))

	if lineNumber > 1 && explicitEnc != "gbk" && !a.isSudoSftpSession(sessionId) {
		if cmd, cmdErr := buildRemoteJumpLineOffsetCommand(rawPath, lineNumber); cmdErr == nil {
			var execRes sshclient.ExecResult
			execErr := a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
				execCtx, cancel := context.WithTimeout(ctx, largeFileJumpExecTimeout)
				defer cancel()
				res, err := session.ExecCommand(execCtx, cmd)
				execRes = res
				return err
			})
			if execErr == nil && execRes.ExitCode == 0 {
				if resolvedLine, byteOffset, ok := parseRemoteJumpLineOffsetOutput(execRes.Stdout); ok {
					err = a.withFilesIdempotentCtx(sessionId, func(ctx context.Context, c *sftp.Client) error {
						chunk, readErr := fileops.ReadLargeFileChunkAtLineOffset(c, rawPath, resolvedLine, byteOffset, windowBytes, encoding)
						if errors.Is(readErr, fileops.ErrLineOffsetMismatch) {
							chunk, readErr = fileops.JumpToLineStream(ctx, c, rawPath, lineNumber, windowBytes, encoding)
						}
						if readErr != nil {
							return readErr
						}
						chunk.Path = remotePath
						result = chunk
						return nil
					})
					return result, err
				}
			}
		}
	}

	err = a.withFilesIdempotentCtx(sessionId, func(ctx context.Context, c *sftp.Client) error {
		chunk, jErr := fileops.JumpToLineStream(ctx, c, rawPath, lineNumber, windowBytes, encoding)
		if jErr != nil {
			return jErr
		}
		chunk.Path = remotePath
		result = chunk
		return nil
	})
	return result, err
}
