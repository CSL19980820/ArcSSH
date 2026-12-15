package sftp

import (
	"arcssh/internal/model"
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/ssh"
)

const (
	packedProbeTimeout   = 4 * time.Second
	maxArchiveEntries    = 200000
	maxArchiveTotalBytes = 64 << 30 // 64 GiB safety cap
)

var windowsReservedNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {}, "COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {}, "LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

// ShellQuote wraps s in strict POSIX single quotes so metacharacters cannot execute.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// PackedCapabilities reports remote command availability for streaming archive transfers.
type PackedCapabilities struct {
	HasTar  bool
	HasGzip bool
}

// ProbePackedTransfer checks whether the remote host has tar and gzip available.
func ProbePackedTransfer(ctx context.Context, client *ssh.Client) PackedCapabilities {
	if client == nil {
		return PackedCapabilities{}
	}
	probeCtx, cancel := context.WithTimeout(ctx, packedProbeTimeout)
	defer cancel()

	sess, err := client.NewSession()
	if err != nil {
		return PackedCapabilities{}
	}
	defer sess.Close()
	stop := context.AfterFunc(probeCtx, func() { sess.Close() })
	defer stop()

	var out bytes.Buffer
	sess.Stdout = &out
	sess.Stderr = io.Discard
	_ = sess.Run(`command -v tar >/dev/null 2>&1 && echo HAS_TAR; command -v gzip >/dev/null 2>&1 && echo HAS_GZIP`)
	text := out.String()
	return PackedCapabilities{
		HasTar:  strings.Contains(text, "HAS_TAR"),
		HasGzip: strings.Contains(text, "HAS_GZIP"),
	}
}

// ValidateArchiveEntryPath validates and normalizes a tar header path to prevent
// path traversal, absolute writes, control characters, and Windows reserved device names.
func ValidateArchiveEntryPath(raw string) (string, error) {
	if raw == "" || strings.ContainsRune(raw, 0) {
		return "", errors.New("empty or NUL archive entry path")
	}
	normalized := strings.ReplaceAll(raw, "\\", "/")
	for strings.HasPrefix(normalized, "./") {
		normalized = strings.TrimPrefix(normalized, "./")
	}
	normalized = strings.TrimSuffix(normalized, "/")
	if normalized == "" || normalized == "." {
		return "", nil
	}
	if strings.HasPrefix(normalized, "/") {
		return "", fmt.Errorf("archive entry %q is an absolute path", raw)
	}
	if len(normalized) >= 2 && normalized[1] == ':' && ((normalized[0] >= 'a' && normalized[0] <= 'z') || (normalized[0] >= 'A' && normalized[0] <= 'Z')) {
		return "", fmt.Errorf("archive entry %q contains a drive prefix", raw)
	}
	parts := strings.Split(normalized, "/")
	cleanParts := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", fmt.Errorf("archive entry %q escapes destination directory", raw)
		}
		if strings.ContainsAny(seg, "\r\n\x00<>:\"|?*") {
			return "", fmt.Errorf("archive entry %q contains unsafe characters", raw)
		}
		if strings.HasSuffix(seg, " ") || strings.HasSuffix(seg, ".") {
			return "", fmt.Errorf("archive entry %q has unsafe trailing space or dot", raw)
		}
		base := seg
		if dot := strings.IndexByte(base, '.'); dot >= 0 {
			base = base[:dot]
		}
		if _, reserved := windowsReservedNames[strings.ToUpper(base)]; reserved {
			return "", fmt.Errorf("archive entry %q uses reserved Windows device name", raw)
		}
		cleanParts = append(cleanParts, seg)
	}
	if len(cleanParts) == 0 {
		return "", nil
	}
	return strings.Join(cleanParts, "/"), nil
}

// ValidateSymlinkTarget ensures an extracted symlink target stays strictly inside stageRoot.
func ValidateSymlinkTarget(stageRoot, linkPath, target string) error {
	if target == "" || strings.ContainsRune(target, 0) {
		return errors.New("invalid symlink target")
	}
	slashTarget := strings.ReplaceAll(target, "\\", "/")
	if strings.HasPrefix(slashTarget, "/") || filepath.IsAbs(target) {
		return fmt.Errorf("symlink %q points to absolute path %q", linkPath, target)
	}
	if len(slashTarget) >= 2 && slashTarget[1] == ':' {
		return fmt.Errorf("symlink %q points to drive path %q", linkPath, target)
	}
	rootAbs, err := filepath.Abs(filepath.Clean(stageRoot))
	if err != nil {
		return err
	}
	resolved := filepath.Clean(filepath.Join(filepath.Dir(linkPath), filepath.FromSlash(slashTarget)))
	resolvedAbs, err := filepath.Abs(resolved)
	if err != nil {
		return err
	}
	rel, err := filepath.Rel(rootAbs, resolvedAbs)
	if err != nil {
		return err
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return fmt.Errorf("symlink %q target %q escapes staging root", linkPath, target)
	}
	return nil
}

// StreamLocalDirToTar streams localDir as a tar (or tar.gz) archive directly into out
// with zero local temp archive file on disk.
func StreamLocalDirToTar(ctx context.Context, localDir string, useGzip bool, out io.Writer, onProgress func(fileName string, delta int64)) error {
	cleanLocal := filepath.Clean(strings.TrimSpace(localDir))
	info, err := os.Stat(cleanLocal)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("%q is not a directory", cleanLocal)
	}
	baseName := filepath.Base(cleanLocal)
	if baseName == "" || baseName == "." || baseName == ".." || strings.ContainsAny(baseName, `/\`) {
		return fmt.Errorf("invalid directory name %q", baseName)
	}

	var (
		tw *tar.Writer
		gw *gzip.Writer
	)
	if useGzip {
		gw, err = gzip.NewWriterLevel(out, gzip.BestSpeed)
		if err != nil {
			return err
		}
		tw = tar.NewWriter(gw)
	} else {
		tw = tar.NewWriter(out)
	}

	buf := make([]byte, 128<<10)
	walkErr := filepath.WalkDir(cleanLocal, func(current string, entry fs.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if current != cleanLocal && entry.Type()&os.ModeSymlink != 0 {
			return nil
		}
		rel, err := filepath.Rel(cleanLocal, current)
		if err != nil {
			return err
		}
		var archiveName string
		if rel == "." {
			archiveName = baseName
		} else {
			archiveName = path.Join(baseName, filepath.ToSlash(rel))
		}
		fi, err := entry.Info()
		if err != nil {
			return err
		}
		if entry.IsDir() {
			hdr := &tar.Header{
				Name:     archiveName + "/",
				Mode:     int64(fi.Mode().Perm() | 0700),
				ModTime:  fi.ModTime(),
				Typeflag: tar.TypeDir,
			}
			return tw.WriteHeader(hdr)
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		hdr := &tar.Header{
			Name:     archiveName,
			Mode:     int64(fi.Mode().Perm()),
			Size:     fi.Size(),
			ModTime:  fi.ModTime(),
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		f, err := os.Open(current)
		if err != nil {
			return err
		}
		defer f.Close()
		var written int64
		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			n, rErr := f.Read(buf)
			if n > 0 {
				if _, wErr := tw.Write(buf[:n]); wErr != nil {
					return wErr
				}
				written += int64(n)
				if onProgress != nil {
					onProgress(entry.Name(), int64(n))
				}
			}
			if rErr == io.EOF {
				break
			}
			if rErr != nil {
				return rErr
			}
		}
		if written != fi.Size() {
			return fmt.Errorf("file %q size changed during archive upload", current)
		}
		return nil
	})
	closeTarErr := tw.Close()
	var closeGzipErr error
	if gw != nil {
		closeGzipErr = gw.Close()
	}
	return errors.Join(walkErr, closeTarErr, closeGzipErr)
}

// ExtractTarStreamAtomic extracts a tar (or tar.gz) stream directly into a managed
// staging directory inside stageParent, validates every entry and stream EOF integrity,
// and only then publishes top-level results atomically into destDir.
func ExtractTarStreamAtomic(
	ctx context.Context,
	reader io.Reader,
	useGzip bool,
	stageParent string,
	destDir string,
	onProgress func(entryName string, delta int64),
) ([]string, error) {
	if err := os.MkdirAll(stageParent, 0700); err != nil {
		return nil, fmt.Errorf("create staging parent: %w", err)
	}
	if err := os.MkdirAll(destDir, 0755); err != nil {
		return nil, fmt.Errorf("create destination directory: %w", err)
	}
	stageDir := filepath.Join(stageParent, "packed-"+uuid.NewString())
	if err := os.MkdirAll(stageDir, 0700); err != nil {
		return nil, fmt.Errorf("create staging dir: %w", err)
	}
	defer os.RemoveAll(stageDir)

	var (
		tr *tar.Reader
		gr *gzip.Reader
	)
	if useGzip {
		var err error
		gr, err = gzip.NewReader(reader)
		if err != nil {
			return nil, fmt.Errorf("open gzip stream: %w", err)
		}
		defer gr.Close()
		tr = tar.NewReader(gr)
	} else {
		tr = tar.NewReader(reader)
	}

	buf := make([]byte, 128<<10)
	var (
		entriesCount int
		totalBytes   int64
		topLevels    = make(map[string]struct{})
		topOrder     []string
		deferredDirs []struct {
			path    string
			modTime time.Time
		}
	)
	recordTop := func(rel string) {
		head := rel
		if idx := strings.IndexByte(head, '/'); idx >= 0 {
			head = head[:idx]
		}
		if head == "" {
			return
		}
		if _, ok := topLevels[head]; !ok {
			topLevels[head] = struct{}{}
			topOrder = append(topOrder, head)
		}
	}

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read tar stream: %w", err)
		}
		if hdr.Typeflag == tar.TypeXHeader || hdr.Typeflag == tar.TypeXGlobalHeader || hdr.Typeflag == tar.TypeGNULongName || hdr.Typeflag == tar.TypeGNULongLink {
			continue
		}
		entriesCount++
		if entriesCount > maxArchiveEntries {
			return nil, fmt.Errorf("archive exceeds safety entry limit (%d)", maxArchiveEntries)
		}
		rel, err := ValidateArchiveEntryPath(hdr.Name)
		if err != nil {
			return nil, err
		}
		if rel == "" {
			continue
		}
		recordTop(rel)
		target := filepath.Join(stageDir, filepath.FromSlash(rel))
		if !isWithinRoot(stageDir, target) {
			return nil, fmt.Errorf("archive entry %q resolved outside staging directory", hdr.Name)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0755); err != nil {
				return nil, err
			}
			deferredDirs = append(deferredDirs, struct {
				path    string
				modTime time.Time
			}{path: target, modTime: hdr.ModTime})

		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 || totalBytes+hdr.Size > maxArchiveTotalBytes {
				return nil, fmt.Errorf("archive entry %q exceeds size safety limit", hdr.Name)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
				return nil, err
			}
			mode := os.FileMode(hdr.Mode) & 0777
			if mode == 0 {
				mode = 0644
			}
			f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return nil, err
			}
			var written int64
			var copyErr error
			for {
				if err := ctx.Err(); err != nil {
					copyErr = err
					break
				}
				n, rErr := tr.Read(buf)
				if n > 0 {
					if _, wErr := f.Write(buf[:n]); wErr != nil {
						copyErr = wErr
						break
					}
					written += int64(n)
					totalBytes += int64(n)
					if totalBytes > maxArchiveTotalBytes {
						copyErr = errors.New("archive exceeded total extracted bytes safety limit")
						break
					}
					if onProgress != nil {
						onProgress(path.Base(rel), int64(n))
					}
				}
				if rErr == io.EOF {
					break
				}
				if rErr != nil {
					copyErr = rErr
					break
				}
			}
			closeErr := f.Close()
			if err := errors.Join(copyErr, closeErr); err != nil {
				return nil, err
			}
			if written != hdr.Size {
				return nil, fmt.Errorf("truncated archive entry %q: got %d of %d bytes", hdr.Name, written, hdr.Size)
			}
			if !hdr.ModTime.IsZero() {
				_ = os.Chtimes(target, hdr.ModTime, hdr.ModTime)
			}

		case tar.TypeSymlink:
			if err := ValidateSymlinkTarget(stageDir, target, hdr.Linkname); err != nil {
				return nil, err
			}
			if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
				return nil, err
			}
			// Best-effort symlink creation (Windows without developer mode may deny symlinks).
			if err := os.Symlink(filepath.FromSlash(hdr.Linkname), target); err != nil {
				continue
			}

		default:
			// Reject device nodes, FIFOs, hard links, or other unsafe special types.
			return nil, fmt.Errorf("unsupported archive entry type %q for %q", hdr.Typeflag, hdr.Name)
		}
	}

	// Ensure trailing gzip checksum and trailer are completely validated.
	if gr != nil {
		if _, err := io.Copy(io.Discard, gr); err != nil {
			return nil, fmt.Errorf("verify gzip stream integrity: %w", err)
		}
	}

	for i := len(deferredDirs) - 1; i >= 0; i-- {
		d := deferredDirs[i]
		if !d.modTime.IsZero() {
			_ = os.Chtimes(d.path, d.modTime, d.modTime)
		}
	}

	published := make([]string, 0, len(topOrder))
	for _, name := range topOrder {
		if err := ctx.Err(); err != nil {
			return published, err
		}
		src := filepath.Join(stageDir, name)
		dst := filepath.Join(destDir, name)
		if err := publishStagedEntry(src, dst); err != nil {
			return published, err
		}
		published = append(published, dst)
	}
	return published, nil
}

func isWithinRoot(root, target string) bool {
	rootAbs, err1 := filepath.Abs(filepath.Clean(root))
	targetAbs, err2 := filepath.Abs(filepath.Clean(target))
	if err1 != nil || err2 != nil {
		return false
	}
	rel, err := filepath.Rel(rootAbs, targetAbs)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

func publishStagedEntry(src, dst string) error {
	srcInfo, err := os.Lstat(src)
	if err != nil {
		return err
	}
	if existing, err := os.Lstat(dst); err == nil {
		if existing.IsDir() && srcInfo.IsDir() {
			return mergeMoveDir(src, dst)
		}
		if err := os.RemoveAll(dst); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	// Cross-device fallback: copy cleanly into destination then remove source.
	if err := copyEntryFallback(src, dst); err != nil {
		return err
	}
	return os.RemoveAll(src)
}

func mergeMoveDir(srcDir, dstDir string) error {
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := publishStagedEntry(filepath.Join(srcDir, entry.Name()), filepath.Join(dstDir, entry.Name())); err != nil {
			return err
		}
	}
	return os.RemoveAll(srcDir)
}

func copyEntryFallback(src, dst string) error {
	info, err := os.Lstat(src)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(src)
		if err != nil {
			return err
		}
		return os.Symlink(target, dst)
	}
	if info.IsDir() {
		if err := os.MkdirAll(dst, info.Mode().Perm()|0700); err != nil {
			return err
		}
		entries, err := os.ReadDir(src)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if err := copyEntryFallback(filepath.Join(src, entry.Name()), filepath.Join(dst, entry.Name())); err != nil {
				return err
			}
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".arcssh-pub-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := io.Copy(tmp, in); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	_ = os.Chmod(tmpName, info.Mode().Perm())
	if err := os.Rename(tmpName, dst); err != nil {
		return err
	}
	cleanupTmp = false
	if !info.ModTime().IsZero() {
		_ = os.Chtimes(dst, info.ModTime(), info.ModTime())
	}
	return nil
}

// PackedUploadDirectory streams a local folder as tar(.gz) directly to remote tar stdin
// with zero temporary archive files on either side. Falls back seamlessly to standard
// 4-channel SFTP UploadDirectory when remote tar is unavailable.
func (s *Service) PackedUploadDirectory(
	ctx context.Context,
	sshClient *ssh.Client,
	open OpenTransfer,
	cleanup func(string) error,
	sessionID, remoteDir, localDir string,
) ([]string, error) {
	caps := ProbePackedTransfer(ctx, sshClient)
	if !caps.HasTar {
		return s.UploadDirectory(ctx, open, cleanup, sessionID, remoteDir, localDir)
	}
	plan, err := collectUploadPlan([]string{localDir}, remoteDir, true)
	if err != nil {
		return nil, err
	}
	if len(plan.files) == 0 {
		return s.UploadDirectory(ctx, open, cleanup, sessionID, remoteDir, localDir)
	}

	uploadCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	progress := s.register(model.TransferProgress{
		SessionID:  sessionID,
		Direction:  "upload",
		FileName:   fmt.Sprintf("%s (流式打包 %d 个文件)", plan.baseName, len(plan.files)),
		RemotePath: plan.remoteRoot,
		LocalPath:  plan.localRoot,
		BytesTotal: plan.totalBytes,
	}, cancel)
	s.emit("sftp:progress", progress)
	meter := newProgressMeter(s, progress)

	sess, err := sshClient.NewSession()
	if err != nil {
		_ = s.complete(uploadCtx, progress, err)
		return nil, err
	}
	defer sess.Close()
	stopCancel := context.AfterFunc(uploadCtx, func() { sess.Close() })
	defer stopCancel()

	tarFlag := "-xf"
	if caps.HasGzip {
		tarFlag = "-xzf"
	}
	cmd := fmt.Sprintf("mkdir -p %s && tar %s - -C %s", ShellQuote(remoteDir), tarFlag, ShellQuote(remoteDir))

	stdinPipe, err := sess.StdinPipe()
	if err != nil {
		_ = s.complete(uploadCtx, progress, err)
		return nil, err
	}
	var stderrBuf bytes.Buffer
	sess.Stdout = io.Discard
	sess.Stderr = &stderrBuf

	if err := sess.Start(cmd); err != nil {
		_ = stdinPipe.Close()
		_ = s.complete(uploadCtx, progress, err)
		return nil, err
	}

	var streamErr error
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		streamErr = StreamLocalDirToTar(uploadCtx, localDir, caps.HasGzip, stdinPipe, func(_ string, delta int64) {
			meter.advance(int(delta))
		})
		_ = stdinPipe.Close()
	}()

	waitErr := sess.Wait()
	wg.Wait()

	runErr := errors.Join(streamErr, waitErr)
	if runErr != nil && stderrBuf.Len() > 0 {
		runErr = fmt.Errorf("%w: %s", runErr, strings.TrimSpace(stderrBuf.String()))
	}
	progress.BytesDone = meter.snapshotBytesDone()
	finalErr := s.complete(uploadCtx, progress, runErr)
	if finalErr != nil {
		return nil, finalErr
	}
	uploaded := make([]string, len(plan.files))
	for i, item := range plan.files {
		uploaded[i] = item.remotePath
	}
	return uploaded, nil
}

// computeCommonRemoteParent validates absolute remote paths and finds their deepest shared parent.
func computeCommonRemoteParent(remotePaths []string) (string, []string, error) {
	if len(remotePaths) == 0 {
		return "", nil, errors.New("at least one remote path is required")
	}
	cleaned := make([]string, len(remotePaths))
	for i, raw := range remotePaths {
		if strings.ContainsAny(raw, "\x00\r\n") {
			return "", nil, errors.New("remote path contains invalid control characters")
		}
		c := path.Clean(strings.TrimRight(raw, "/"))
		if c == "" || c == "/" || c == "." || !strings.HasPrefix(c, "/") {
			return "", nil, fmt.Errorf("invalid remote path %q", raw)
		}
		cleaned[i] = c
	}
	parent := path.Dir(cleaned[0])
	for _, c := range cleaned[1:] {
		for !isPathAncestor(parent, c) {
			next := path.Dir(parent)
			if next == parent {
				break
			}
			parent = next
		}
	}
	prefix := parent
	if !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	rels := make([]string, len(cleaned))
	for i, c := range cleaned {
		rel := strings.TrimPrefix(c, prefix)
		if rel == "" || rel == "." || rel == ".." || strings.HasPrefix(rel, "../") || strings.Contains(rel, "/../") || path.IsAbs(rel) {
			return "", nil, fmt.Errorf("cannot compute relative path for %q", c)
		}
		rels[i] = rel
	}
	return parent, rels, nil
}

func isPathAncestor(ancestor, child string) bool {
	if ancestor == "/" {
		return strings.HasPrefix(child, "/") && child != "/"
	}
	return strings.HasPrefix(child, ancestor+"/")
}

// PackedDownloadPaths streams remote files/directories through remote tar stdout directly
// into a local managed staging directory under <dataDir>/tmp, verifies integrity & safety,
// and atomically publishes into localDir with zero residual archive files on the remote host.
// Falls back seamlessly to standard 4-channel SFTP DownloadPaths if tar is unavailable.
func (s *Service) PackedDownloadPaths(
	ctx context.Context,
	sshClient *ssh.Client,
	open OpenTransfer,
	dataDir, sessionID string,
	remotePaths []string,
	localDir string,
) error {
	if len(remotePaths) == 0 {
		return nil
	}
	caps := ProbePackedTransfer(ctx, sshClient)
	if !caps.HasTar {
		return s.DownloadPaths(ctx, open, sessionID, remotePaths, localDir)
	}
	parent, rels, err := computeCommonRemoteParent(remotePaths)
	if err != nil {
		return err
	}
	localDir = filepath.Clean(localDir)
	stageParent := filepath.Join(dataDir, "tmp")
	if strings.TrimSpace(dataDir) == "" {
		stageParent = filepath.Join(os.TempDir(), "arcssh-tmp")
	}

	dlCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	label := path.Base(rels[0])
	if len(rels) > 1 {
		label = fmt.Sprintf("%s 等 %d 项 (流式打包下载)", label, len(rels))
	} else {
		label = fmt.Sprintf("%s (流式打包下载)", label)
	}
	progress := s.register(model.TransferProgress{
		SessionID:  sessionID,
		Direction:  "download",
		FileName:   label,
		RemotePath: remotePaths[0],
		LocalPath:  localDir,
	}, cancel)
	s.emit("sftp:progress", progress)
	meter := newProgressMeter(s, progress)

	sess, err := sshClient.NewSession()
	if err != nil {
		_ = s.complete(dlCtx, progress, err)
		return err
	}
	defer sess.Close()
	stopCancel := context.AfterFunc(dlCtx, func() { sess.Close() })
	defer stopCancel()

	var cmdBuf strings.Builder
	if caps.HasGzip {
		cmdBuf.WriteString("tar -czf - -C ")
	} else {
		cmdBuf.WriteString("tar -cf - -C ")
	}
	cmdBuf.WriteString(ShellQuote(parent))
	cmdBuf.WriteString(" --")
	for _, rel := range rels {
		cmdBuf.WriteByte(' ')
		cmdBuf.WriteString(ShellQuote(rel))
	}

	stdoutPipe, err := sess.StdoutPipe()
	if err != nil {
		_ = s.complete(dlCtx, progress, err)
		return err
	}
	var stderrBuf bytes.Buffer
	sess.Stderr = &stderrBuf

	if err := sess.Start(cmdBuf.String()); err != nil {
		_ = s.complete(dlCtx, progress, err)
		return err
	}

	var extractErr error
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, extractErr = ExtractTarStreamAtomic(dlCtx, stdoutPipe, caps.HasGzip, stageParent, localDir, func(_ string, delta int64) {
			meter.advance(int(delta))
		})
		if extractErr != nil {
			cancel()
			_, _ = io.Copy(io.Discard, stdoutPipe)
		}
	}()

	waitErr := sess.Wait()
	wg.Wait()

	runErr := errors.Join(extractErr, waitErr)
	if runErr != nil && stderrBuf.Len() > 0 {
		runErr = fmt.Errorf("%w: %s", runErr, strings.TrimSpace(stderrBuf.String()))
	}
	progress.BytesDone = meter.snapshotBytesDone()
	return s.complete(dlCtx, progress, runErr)
}
