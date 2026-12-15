package sftp

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pkg/sftp"
)

const (
	symlinkResolveThreshold = 64
	sftpMetadataWorkers     = 16
	maxTransferWorkers      = 4
)

// ClientOptions sets the same per-file pipeline limits on SSH channels and stdio subsystems.
// MaxPacket stays at 32768 because pkg/sftp v1.13.13 enforces <=32 KiB in MaxPacket and
// its concurrent Read/WriteTo pipeline drops trailing bytes when servers cap replies at 32 KiB.
func ClientOptions() []sftp.ClientOption {
	return []sftp.ClientOption{sftp.UseConcurrentReads(true), sftp.UseConcurrentWrites(true), sftp.MaxConcurrentRequestsPerFile(64), sftp.MaxPacket(32768)}
}

type OpenTransfer func(context.Context) (*sftp.Client, func(), error)

var ErrTransferPaused = errors.New("transfer paused")

type Service struct {
	mu               sync.Mutex
	recent           []string
	progress         map[string]model.TransferProgress
	records          map[string]model.TransferRecord
	children         map[string][]model.TransferRecord
	active           map[string]activeTransfer
	pendingConflicts map[string]pendingConflict
	serialStates     map[*sftp.Client]*clientSerialState
	defaultConflict  string
	dataDir          string
	emit             func(string, any)
}

func New(emit func(string, any)) *Service {
	if emit == nil {
		emit = func(string, any) {}
	}
	return &Service{
		progress:         make(map[string]model.TransferProgress),
		records:          make(map[string]model.TransferRecord),
		children:         make(map[string][]model.TransferRecord),
		active:           make(map[string]activeTransfer),
		pendingConflicts: make(map[string]pendingConflict),
		serialStates:     make(map[*sftp.Client]*clientSerialState),
		emit:             emit,
	}
}

func isASCIIDriveLetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isWindowsDriveRoot(raw string) bool {
	s := strings.TrimSpace(strings.ReplaceAll(raw, `\`, "/"))
	s = strings.TrimRight(s, "/")
	if len(s) == 3 && s[0] == '/' && isASCIIDriveLetter(s[1]) && s[2] == ':' {
		return true
	}
	if len(s) == 2 && isASCIIDriveLetter(s[0]) && s[1] == ':' {
		return true
	}
	return false
}

func normalizeRemoteSftpPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, `\`, "/")
	var drive, rest string
	switch {
	case len(s) >= 3 && s[0] == '/' && isASCIIDriveLetter(s[1]) && s[2] == ':' && (len(s) == 3 || s[3] == '/'):
		drive = strings.ToUpper(s[1:2])
		rest = s[3:]
	case len(s) >= 2 && isASCIIDriveLetter(s[0]) && s[1] == ':' && (len(s) == 2 || s[2] == '/'):
		drive = strings.ToUpper(s[0:1])
		rest = s[2:]
	default:
		return path.Clean(s)
	}
	sub := path.Clean("/" + rest)
	if sub == "/" || sub == "" || sub == "." {
		return "/" + drive + ":/"
	}
	return "/" + drive + ":" + sub
}

func joinRemoteSftpPath(dir, name string) string {
	norm := normalizeRemoteSftpPath(dir)
	cleanName := strings.ReplaceAll(strings.TrimSpace(name), `\`, "/")
	if cleanName == "" || cleanName == "." {
		return norm
	}
	return normalizeRemoteSftpPath(path.Join(norm, cleanName))
}

func formatOctalPerm(mode os.FileMode) string {
	perm := octalPerm(mode)
	switch perm {
	case 0644:
		return "0644"
	case 0755:
		return "0755"
	case 0600:
		return "0600"
	case 0700:
		return "0700"
	case 0777:
		return "0777"
	case 0664:
		return "0664"
	case 0666:
		return "0666"
	case 0775:
		return "0775"
	case 0444:
		return "0444"
	case 0640:
		return "0640"
	case 0750:
		return "0750"
	case 0400:
		return "0400"
	case 0555:
		return "0555"
	case 0711:
		return "0711"
	}
	var buf [4]byte
	buf[0] = '0' + byte((perm>>9)&7)
	buf[1] = '0' + byte((perm>>6)&7)
	buf[2] = '0' + byte((perm>>3)&7)
	buf[3] = '0' + byte(perm&7)
	return string(buf[:])
}

func fastJoinCleanDir(cleanDir, prefix, name string) string {
	n := len(name)
	if n > 0 && name != "." && name != ".." && name[0] > ' ' && name[n-1] > ' ' && !strings.ContainsAny(name, `/\`) {
		return prefix + name
	}
	return joinRemoteSftpPath(cleanDir, name)
}

func resolveSymlinksConcurrent(c *sftp.Client, result []model.SftpEntry, rawPaths []string, symlinkIndices []int, decodeLink func(string) string) {
	n := len(symlinkIndices)
	if n == 0 || n > symlinkResolveThreshold {
		return
	}
	linkTargets := make([]string, n)
	isDirs := make([]bool, n)
	totalTasks := n * 2
	workerCount := min(sftpMetadataWorkers*2, totalTasks)
	var nextTask atomic.Int64
	var wg sync.WaitGroup
	for range workerCount {
		wg.Go(func() {
			for {
				task := int(nextTask.Add(1) - 1)
				if task >= totalTasks {
					return
				}
				slot := task / 2
				idx := symlinkIndices[slot]
				target := result[idx].Path
				if rawPaths != nil {
					target = rawPaths[idx]
				}
				if task&1 == 0 {
					if link, err := c.ReadLink(target); err == nil {
						if decodeLink != nil {
							link = decodeLink(link)
						}
						linkTargets[slot] = link
					}
				} else {
					resolved, statErr := c.Stat(target)
					isDirs[slot] = statErr == nil && resolved.IsDir()
				}
			}
		})
	}
	wg.Wait()
	for slot, idx := range symlinkIndices {
		if linkTargets[slot] != "" {
			result[idx].LinkTarget = linkTargets[slot]
		}
		result[idx].IsDir = isDirs[slot]
	}
}

func entryFromInfo(target string, item os.FileInfo) model.SftpEntry {
	isLink := item.Mode()&os.ModeSymlink != 0
	return model.SftpEntry{
		Name:      item.Name(),
		Path:      target,
		RawPath:   target,
		IsDir:     item.IsDir(),
		IsSymlink: isLink,
		Size:      item.Size(),
		Mode:      item.Mode().String(),
		PermOctal: formatOctalPerm(item.Mode()),
		ModTime:   item.ModTime().UnixMilli(),
	}
}

func sortSftpEntries(entries []model.SftpEntry) {
	slices.SortFunc(entries, func(a, b model.SftpEntry) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Name, b.Name)
	})
}

// FilterHiddenEntries returns a safe copy of entries filtered by showHidden visibility.
func FilterHiddenEntries(entries []model.SftpEntry, showHidden bool) []model.SftpEntry {
	if len(entries) == 0 {
		return []model.SftpEntry{}
	}
	if showHidden {
		return slices.Clone(entries)
	}
	hasHidden := false
	for i := range entries {
		if strings.HasPrefix(entries[i].Name, ".") {
			hasHidden = true
			break
		}
	}
	if !hasHidden {
		return slices.Clone(entries)
	}
	out := make([]model.SftpEntry, 0, len(entries))
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name, ".") {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// ListAll lists all entries (including dot-files) in dir over UTF-8 SFTP.
func ListAll(c *sftp.Client, dir string) ([]model.SftpEntry, error) {
	return List(c, dir, true)
}

func List(c *sftp.Client, dir string, showHidden bool) ([]model.SftpEntry, error) {
	return listWithEncodingCore(c, dir, showHidden, "utf-8")
}

func listBaseEntries(c *sftp.Client, dir string, showHidden bool, enc string) ([]model.SftpEntry, []int, error) {
	normDir := normalizeRemoteSftpPath(dir)
	rawDir := normDir
	isUTF8 := enc == "utf-8"
	if !isUTF8 {
		rawDir = EncodeRemoteFilename(normDir, enc)
	}
	entries, err := c.ReadDir(rawDir)
	if err != nil {
		return nil, nil, err
	}
	displayPrefix := normDir
	if !isUTF8 {
		displayPrefix = DecodeRemoteFilename(rawDir, enc)
	}
	if !strings.HasSuffix(displayPrefix, "/") {
		displayPrefix += "/"
	}
	displayDir := strings.TrimSuffix(displayPrefix, "/")
	if displayDir == "" {
		displayDir = "/"
	}
	rawPrefix := rawDir
	if !strings.HasSuffix(rawPrefix, "/") {
		rawPrefix += "/"
	}
	result := make([]model.SftpEntry, 0, len(entries))
	symlinkIndices := make([]int, 0, 16)
	for _, item := range entries {
		rawName := item.Name()
		displayName := rawName
		if !isUTF8 {
			displayName = DecodeRemoteFilename(rawName, enc)
		}
		if !showHidden && strings.HasPrefix(displayName, ".") {
			continue
		}
		target := fastJoinCleanDir(displayDir, displayPrefix, displayName)
		rawEntryPath := fastJoinCleanDir(rawDir, rawPrefix, rawName)
		row := entryFromInfo(target, item)
		row.Name = displayName
		row.RawPath = rawEntryPath
		if row.IsSymlink {
			symlinkIndices = append(symlinkIndices, len(result))
		}
		result = append(result, row)
	}
	return result, symlinkIndices, nil
}

func listWithEncodingCore(c *sftp.Client, dir string, showHidden bool, enc string) ([]model.SftpEntry, error) {
	result, symlinkIndices, err := listBaseEntries(c, dir, showHidden, enc)
	if err != nil {
		return nil, err
	}
	isUTF8 := enc == "utf-8"
	var rawPaths []string
	if !isUTF8 {
		rawPaths = make([]string, len(result))
		for i := range result {
			rawPaths[i] = result[i].RawPath
		}
	}
	var decodeLink func(string) string
	if !isUTF8 {
		decodeLink = func(link string) string { return DecodeRemoteFilename(link, enc) }
	}
	resolveSymlinksConcurrent(c, result, rawPaths, symlinkIndices, decodeLink)
	sortSftpEntries(result)
	return result, nil
}

// Stat resolves a single remote path, including symlink target and resolved directory status.
func Stat(c *sftp.Client, target string) (model.SftpEntry, error) {
	return StatWithEncoding(c, target, "utf-8")
}

// StatWithEncoding resolves a single remote path while populating RawPath and decoding
// display fields when a legacy filename encoding is configured.
func StatWithEncoding(c *sftp.Client, target, filenameEncoding string) (model.SftpEntry, error) {
	enc := NormalizeFilenameEncoding(filenameEncoding)
	isUTF8 := enc == "utf-8"
	normTarget := normalizeRemoteSftpPath(target)
	rawTarget := normTarget
	if !isUTF8 {
		rawTarget = EncodeRemoteFilename(normTarget, enc)
	}
	info, err := c.Lstat(rawTarget)
	if err != nil {
		return model.SftpEntry{}, err
	}
	displayTarget := normTarget
	if !isUTF8 {
		displayTarget = DecodeRemoteFilename(rawTarget, enc)
	}
	row := entryFromInfo(displayTarget, info)
	row.RawPath = rawTarget
	if !isUTF8 {
		row.Name = DecodeRemoteFilename(info.Name(), enc)
	}
	if row.Name == "" || row.Name == "." {
		if isWindowsDriveRoot(displayTarget) && len(displayTarget) >= 3 {
			row.Name = displayTarget[1:3]
		} else {
			row.Name = path.Base(displayTarget)
		}
	}
	if row.IsSymlink {
		if link, err := c.ReadLink(rawTarget); err == nil {
			if !isUTF8 {
				link = DecodeRemoteFilename(link, enc)
			}
			row.LinkTarget = link
		}
		if resolved, statErr := c.Stat(rawTarget); statErr == nil {
			row.IsDir = resolved.IsDir()
			if !resolved.IsDir() {
				row.Size = resolved.Size()
			}
		}
	}
	return row, nil
}

func octalPerm(mode os.FileMode) uint32 {
	perm := uint32(mode.Perm())
	if mode&os.ModeSetuid != 0 {
		perm |= 04000
	}
	if mode&os.ModeSetgid != 0 {
		perm |= 02000
	}
	if mode&os.ModeSticky != 0 {
		perm |= 01000
	}
	return perm
}

func CreateFile(c *sftp.Client, target string) error {
	f, err := c.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	return f.Close()
}

func resolveDeletableTarget(c *sftp.Client, cwd, target string) (string, error) {
	rawSlash := strings.TrimSpace(strings.ReplaceAll(target, `\`, "/"))
	if rawSlash == "" || rawSlash == "/" || isWindowsDriveRoot(rawSlash) {
		return "", errors.New("cannot delete root or current directory")
	}
	normTarget := normalizeRemoteSftpPath(rawSlash)
	if normTarget == "" || normTarget == "/" || isWindowsDriveRoot(normTarget) {
		return "", errors.New("cannot delete root or current directory")
	}
	normCwd := normalizeRemoteSftpPath(cwd)

	parent, leaf := path.Split(strings.TrimRight(normTarget, "/"))
	if leaf == "" || leaf == "." || leaf == ".." {
		return "", errors.New("cannot delete root or current directory")
	}
	if parent == "" {
		parent = "."
	} else if isWindowsDriveRoot(parent) {
		parent = normalizeRemoteSftpPath(parent)
	}
	resolved, err := c.RealPath(parent)
	if err != nil {
		return "", err
	}
	resolved = normalizeRemoteSftpPath(resolved)
	full := joinRemoteSftpPath(resolved, leaf)
	fullTrim := strings.TrimRight(full, "/")
	if full == "/" || isWindowsDriveRoot(full) || full == normCwd || (fullTrim != "" && strings.HasPrefix(normCwd, fullTrim+"/")) {
		return "", errors.New("cannot delete root or current directory")
	}
	return full, nil
}

func Delete(c *sftp.Client, target string) error {
	cwd, err := c.Getwd()
	if err != nil {
		return err
	}
	full, err := resolveDeletableTarget(c, cwd, target)
	if err != nil {
		return err
	}
	info, err := c.Lstat(full)
	if err != nil {
		return err
	}
	return deleteTreeKnown(c, full, info)
}

func DeletePaths(c *sftp.Client, targets []string) error {
	if len(targets) == 0 {
		return nil
	}
	cwd, err := c.Getwd()
	if err != nil {
		return err
	}
	resolved := make([]string, 0, len(targets))
	seen := make(map[string]struct{}, len(targets))
	for _, target := range targets {
		full, err := resolveDeletableTarget(c, cwd, target)
		if err != nil {
			return err
		}
		if _, dup := seen[full]; dup {
			continue
		}
		seen[full] = struct{}{}
		resolved = append(resolved, full)
	}
	for _, full := range resolved {
		info, err := c.Lstat(full)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return err
		}
		if err := deleteTreeKnown(c, full, info); err != nil {
			return err
		}
	}
	return nil
}

func runConcurrent[T any](ctx context.Context, items []T, workers int, fn func(T) error) error {
	if len(items) == 0 {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(items) == 1 || workers <= 1 {
		for _, item := range items {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := fn(item); err != nil {
				return err
			}
		}
		return nil
	}
	workCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	n := min(workers, len(items))
	var (
		nextIdx  atomic.Int64
		wg       sync.WaitGroup
		errMu    sync.Mutex
		firstErr error
		failed   atomic.Bool
	)
	for range n {
		wg.Go(func() {
			for {
				if failed.Load() || workCtx.Err() != nil {
					return
				}
				idx := int(nextIdx.Add(1) - 1)
				if idx >= len(items) {
					return
				}
				if err := fn(items[idx]); err != nil {
					if failed.CompareAndSwap(false, true) {
						errMu.Lock()
						firstErr = err
						errMu.Unlock()
						cancel()
					}
					return
				}
			}
		})
	}
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	return ctx.Err()
}

func deleteTreeKnown(c *sftp.Client, target string, info os.FileInfo) error {
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return c.Remove(target)
	}
	rows, err := c.ReadDir(target)
	if err != nil {
		return err
	}
	if err := validateDeleteChildren(rows); err != nil {
		return err
	}
	files := make([]string, 0, len(rows))
	dirs := make([]os.FileInfo, 0, 4)
	for _, row := range rows {
		if row.Mode()&os.ModeSymlink != 0 || !row.IsDir() {
			files = append(files, path.Join(target, row.Name()))
		} else {
			dirs = append(dirs, row)
		}
	}
	if err := runConcurrent(context.Background(), files, sftpMetadataWorkers, c.Remove); err != nil {
		return err
	}
	for _, dirInfo := range dirs {
		if err := deleteTreeKnown(c, path.Join(target, dirInfo.Name()), dirInfo); err != nil {
			return err
		}
	}
	return c.RemoveDirectory(target)
}

func ChmodRecursive(c *sftp.Client, target string, perm os.FileMode, recursive bool) error {
	if !recursive {
		return c.Chmod(target, perm)
	}
	info, err := c.Lstat(target)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil
	}
	return chmodTreeKnown(c, target, info, perm)
}

func chmodTreeKnown(c *sftp.Client, target string, info os.FileInfo, perm os.FileMode) error {
	if info.Mode()&os.ModeSymlink != 0 {
		return nil
	}
	if !info.IsDir() {
		return c.Chmod(target, perm)
	}
	rows, err := c.ReadDir(target)
	if err != nil {
		return err
	}
	if err := validateDeleteChildren(rows); err != nil {
		return err
	}
	files := make([]string, 0, len(rows))
	dirs := make([]os.FileInfo, 0, 4)
	for _, row := range rows {
		if row.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if row.IsDir() {
			dirs = append(dirs, row)
		} else {
			files = append(files, path.Join(target, row.Name()))
		}
	}
	if err := runConcurrent(context.Background(), files, sftpMetadataWorkers, func(p string) error {
		return c.Chmod(p, perm)
	}); err != nil {
		return err
	}
	for _, dirInfo := range dirs {
		if err := chmodTreeKnown(c, path.Join(target, dirInfo.Name()), dirInfo, perm); err != nil {
			return err
		}
	}
	return c.Chmod(target, perm)
}

func validateDeleteChildren(rows []os.FileInfo) error {
	for _, row := range rows {
		name := row.Name()
		if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') {
			return fmt.Errorf("invalid directory entry %q", name)
		}
	}
	return nil
}

func replace(c *sftp.Client, source, target string) error {
	return replaceWithExistHint(c, source, target, false)
}

func (s *Service) Cancel(id string) error {
	s.mu.Lock()
	t, ok := s.active[id]
	s.mu.Unlock()
	if !ok {
		return fmt.Errorf("transfer %q not active", id)
	}
	t.cancel()
	return nil
}

func (s *Service) transfer(parent context.Context, p model.TransferProgress, action func(context.Context, *model.TransferProgress) error) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	p = s.register(p, cancel)
	s.emit("sftp:progress", p)
	err := action(ctx, &p)
	return s.complete(ctx, p, err)
}

type activeTransfer struct {
	cancel  context.CancelFunc
	started time.Time
	paused  *atomic.Bool
}

type progressMeter struct {
	service    *Service
	bytesDone  atomic.Int64
	lastEmitNs atomic.Int64
	mu         sync.Mutex
	p          model.TransferProgress
	started    time.Time
	lastEmit   time.Time
	lastBytes  int64
}

func newProgressMeter(s *Service, p model.TransferProgress) *progressMeter {
	s.mu.Lock()
	started := s.active[p.TransferID].started
	s.mu.Unlock()
	if started.IsZero() {
		started = time.Now()
	}
	m := &progressMeter{
		service: s,
		p:       p,
		started: started,
	}
	if p.BytesDone > 0 {
		m.bytesDone.Store(p.BytesDone)
		m.lastBytes = p.BytesDone
	}
	return m
}

func (m *progressMeter) addInitial(offset int64) {
	if offset <= 0 {
		return
	}
	done := m.bytesDone.Add(offset)
	m.mu.Lock()
	m.lastBytes = done
	m.p.BytesDone = done
	m.mu.Unlock()
}

func (m *progressMeter) snapshotBytesDone() int64 {
	return m.bytesDone.Load()
}

func (m *progressMeter) emitLocked(now time.Time, done int64) model.TransferProgress {
	base := m.lastEmit
	if base.IsZero() {
		base = m.started
	}
	if now.After(base) && done >= m.lastBytes {
		rate := int64(float64(done-m.lastBytes) / now.Sub(base).Seconds())
		if m.p.BytesPerSec == 0 {
			m.p.BytesPerSec = rate
		} else {
			m.p.BytesPerSec = (m.p.BytesPerSec*3 + rate) / 4
		}
	}
	m.lastEmit = now
	m.lastEmitNs.Store(now.UnixNano())
	m.lastBytes = done
	m.p.BytesDone = done
	m.p.EtaSec = computeEtaSec(done, m.p.BytesTotal, m.p.BytesPerSec)
	m.p.UpdatedAt = now.UnixMilli()
	snap := m.p
	m.service.mu.Lock()
	m.service.progress[snap.TransferID] = snap
	m.service.records[snap.TransferID] = progressToRecord(snap)
	m.service.mu.Unlock()
	return snap
}

func (m *progressMeter) advance(n int) {
	if n <= 0 {
		return
	}
	done := m.bytesDone.Add(int64(n))
	nowNs := time.Now().UnixNano()
	if prev := m.lastEmitNs.Load(); prev != 0 && nowNs-prev < int64(100*time.Millisecond) {
		return
	}
	m.mu.Lock()
	now := time.Now()
	if !m.lastEmit.IsZero() && now.Sub(m.lastEmit) < 100*time.Millisecond {
		m.mu.Unlock()
		return
	}
	snap := m.emitLocked(now, done)
	m.mu.Unlock()
	m.service.emit("sftp:progress", snap)
}

func (m *progressMeter) updateLabel(name string, force bool) {
	m.mu.Lock()
	m.p.FileName = name
	now := time.Now()
	if !force && !m.lastEmit.IsZero() && now.Sub(m.lastEmit) < 100*time.Millisecond {
		m.service.mu.Lock()
		snap := m.p
		snap.BytesDone = m.bytesDone.Load()
		m.service.progress[snap.TransferID] = snap
		m.service.mu.Unlock()
		m.mu.Unlock()
		return
	}
	snap := m.emitLocked(now, m.bytesDone.Load())
	m.mu.Unlock()
	m.service.emit("sftp:progress", snap)
}

type progressReader struct {
	io.Reader
	meter *progressMeter
	size  int64
}

// ReadFrom uses Size to choose the number of in-flight SFTP write requests.
func (r progressReader) Size() int64 { return r.size }
func (r progressReader) Read(b []byte) (int, error) {
	n, err := r.Reader.Read(b)
	r.meter.advance(n)
	return n, err
}

type progressWriter struct {
	io.Writer
	meter *progressMeter
}

func (w progressWriter) Write(b []byte) (int, error) {
	n, err := w.Writer.Write(b)
	w.meter.advance(n)
	return n, err
}

type plannedUpload struct {
	index      int
	localPath  string
	remotePath string
	fileName   string
	size       int64
}

type uploadPlan struct {
	baseName   string
	remoteRoot string
	localRoot  string
	dirs       []string
	files      []plannedUpload
	totalBytes int64
}

func pathDepth(p string) int {
	trimmed := strings.Trim(path.Clean(p), "/")
	if trimmed == "" || trimmed == "." {
		return 0
	}
	return strings.Count(trimmed, "/") + 1
}

func collectUploadPlan(paths []string, remoteDir string, singleFolder bool) (uploadPlan, error) {
	remoteDir = normalizeRemoteSftpPath(remoteDir)
	var plan uploadPlan
	dirSet := make(map[string]struct{})
	addDir := func(d string) {
		clean := normalizeRemoteSftpPath(d)
		if clean == "" || clean == "." || clean == "/" || isWindowsDriveRoot(clean) {
			return
		}
		dirSet[clean] = struct{}{}
	}
	for _, rawLocal := range paths {
		local := filepath.Clean(strings.TrimSpace(rawLocal))
		if singleFolder {
			if local == "" || local == "." {
				return uploadPlan{}, errors.New("local directory path is required")
			}
			info, err := os.Stat(local)
			if err != nil {
				return uploadPlan{}, err
			}
			if !info.IsDir() {
				return uploadPlan{}, fmt.Errorf("%q is not a directory", local)
			}
			baseName := filepath.Base(local)
			if baseName == "" || baseName == "." || baseName == ".." || baseName == string(filepath.Separator) || strings.ContainsAny(baseName, `/\`) {
				return uploadPlan{}, fmt.Errorf("invalid directory name %q", baseName)
			}
			plan.baseName = baseName
			plan.localRoot = local
			plan.remoteRoot = joinRemoteSftpPath(remoteDir, baseName)
		}
		root := joinRemoteSftpPath(remoteDir, filepath.Base(local))
		err := filepath.WalkDir(local, func(name string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if singleFolder && name != local && entry.Type()&os.ModeSymlink != 0 {
				return nil
			}
			rel, err := filepath.Rel(local, name)
			if err != nil {
				return err
			}
			remote := joinRemoteSftpPath(root, filepath.ToSlash(rel))
			if entry.IsDir() {
				addDir(remote)
				return nil
			}
			if !entry.Type().IsRegular() {
				return nil
			}
			info, err := entry.Info()
			if err != nil {
				return err
			}
			plan.files = append(plan.files, plannedUpload{
				index:      len(plan.files),
				localPath:  name,
				remotePath: remote,
				fileName:   entry.Name(),
				size:       info.Size(),
			})
			plan.totalBytes += info.Size()
			return nil
		})
		if err != nil {
			return uploadPlan{}, err
		}
	}
	plan.dirs = make([]string, 0, len(dirSet))
	for d := range dirSet {
		plan.dirs = append(plan.dirs, d)
	}
	sort.Slice(plan.dirs, func(i, j int) bool {
		di, dj := pathDepth(plan.dirs[i]), pathDepth(plan.dirs[j])
		if di != dj {
			return di < dj
		}
		return plan.dirs[i] < plan.dirs[j]
	})
	return plan, nil
}

func ensureRemoteDirs(ctx context.Context, c *sftp.Client, dirs []string) error {
	_, err := ensureRemoteDirsTracked(ctx, c, dirs)
	return err
}

func formatFolderTaskName(baseName string, doneFiles, totalFiles int) string {
	if totalFiles == 0 {
		return fmt.Sprintf("%s (空目录)", baseName)
	}
	return fmt.Sprintf("%s (%d/%d 个文件)", baseName, doneFiles, totalFiles)
}

func (s *Service) UploadPaths(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, dir string, paths []string) ([]string, error) {
	return s.UploadPathsWithPolicy(ctx, open, cleanup, id, dir, paths, "")
}

// UploadPathsWithPolicy uploads local files/directories with optional conflict resolution policy and resume support.
func (s *Service) UploadPathsWithPolicy(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, dir string, paths []string, conflictPolicy string) ([]string, error) {
	if len(paths) == 0 {
		return []string{}, nil
	}
	plan, err := collectUploadPlan(paths, dir, false)
	if err != nil {
		return nil, err
	}
	batch, cancel := context.WithCancel(ctx)
	defer cancel()
	client, finish, err := open(batch)
	if err != nil {
		return nil, err
	}
	defer finish()
	createdDirs, err := ensureRemoteDirsTracked(batch, client, plan.dirs)
	if err != nil {
		return nil, err
	}
	dirCache := newRemoteDirCache(createdDirs)
	parentDirs := make([]string, 0, len(plan.files))
	for _, item := range plan.files {
		parentDirs = append(parentDirs, path.Dir(item.remotePath))
	}
	dirCache.preload(batch, client, parentDirs)

	conflicts := newBatchConflictState(s, conflictPolicy)
	uploaded := make([]string, len(plan.files))
	uploadErr := s.runAdaptive(batch, client, len(plan.files), maxTransferWorkers, func(idx int) error {
		item := plan.files[idx]
		targetPath := item.remotePath
		existingInfo, exists := dirCache.lookup(client, targetPath)
		if exists && existingInfo != nil {
			action, cErr := conflicts.resolve(batch, model.SftpConflictItem{
				TransferID: fmt.Sprintf("up-%s-%d", id, item.index),
				Direction:  "upload",
				SrcPath:    item.localPath,
				DstPath:    targetPath,
				IsDir:      existingInfo.IsDir(),
				SrcSize:    item.size,
				DstSize:    existingInfo.Size(),
				DstMtime:   existingInfo.ModTime().UnixMilli(),
			})
			if cErr != nil {
				return cErr
			}
			switch action {
			case ConflictSkip:
				return nil
			case ConflictCancel:
				return ErrConflictCancelled
			case ConflictKeepBoth:
				targetPath = NextCopyPathRemote(targetPath, func(p string) bool {
					_, hit := dirCache.lookup(client, p)
					return hit
				})
				dirCache.markReserved(targetPath)
				existingInfo = nil
			}
		}
		p := model.TransferProgress{
			SessionID:  id,
			Direction:  "upload",
			FileName:   path.Base(targetPath),
			LocalPath:  item.localPath,
			RemotePath: targetPath,
			BytesTotal: item.size,
			Resumable:  true,
		}
		err := s.transfer(batch, p, func(fileCtx context.Context, tp *model.TransferProgress) error {
			stop := context.AfterFunc(fileCtx, cancel)
			defer stop()
			meter := newProgressMeter(s, *tp)
			err := s.uploadFileResumableWithMeta(fileCtx, client, cleanup, item.localPath, tp.RemotePath, item.size, tp.TransferID, meter, existingInfo, true)
			tp.BytesDone = meter.snapshotBytesDone()
			return err
		})
		if err == nil {
			uploaded[item.index] = targetPath
		}
		return err
	})
	result := make([]string, 0, len(plan.files))
	for _, r := range uploaded {
		if r != "" {
			result = append(result, r)
		}
	}
	return result, uploadErr
}

// UploadDirectory recursively uploads localDir into remoteDir as a single aggregated task using up to 4 workers.
func (s *Service) UploadDirectory(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, remoteDir, localDir string) ([]string, error) {
	return s.UploadDirectoryWithPolicy(ctx, open, cleanup, id, remoteDir, localDir, "")
}

// UploadDirectoryWithPolicy uploads localDir as a single aggregated parent task with child records, conflict handling, and resume.
func (s *Service) UploadDirectoryWithPolicy(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, remoteDir, localDir, conflictPolicy string) ([]string, error) {
	plan, err := collectUploadPlan([]string{localDir}, remoteDir, true)
	if err != nil {
		return nil, err
	}
	uploadCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	client, finish, err := open(uploadCtx)
	if err != nil {
		return nil, err
	}
	defer finish()

	conflicts := newBatchConflictState(s, conflictPolicy)
	if info, statErr := client.Lstat(plan.remoteRoot); statErr == nil && info.IsDir() {
		action, cErr := conflicts.resolve(uploadCtx, model.SftpConflictItem{
			TransferID: "updir-" + id + "-" + plan.baseName,
			Direction:  "upload",
			SrcPath:    plan.localRoot,
			DstPath:    plan.remoteRoot,
			IsDir:      true,
			SrcSize:    plan.totalBytes,
			DstSize:    info.Size(),
			DstMtime:   info.ModTime().UnixMilli(),
		})
		if cErr != nil {
			return nil, cErr
		}
		switch action {
		case ConflictSkip:
			return []string{}, nil
		case ConflictCancel:
			return nil, ErrConflictCancelled
		case ConflictKeepBoth:
			newRoot := NextCopyPathRemote(plan.remoteRoot, func(p string) bool {
				_, e := client.Lstat(p)
				return e == nil
			})
			oldRoot := plan.remoteRoot
			plan.remoteRoot = newRoot
			plan.baseName = path.Base(newRoot)
			for i := range plan.dirs {
				plan.dirs[i] = strings.Replace(plan.dirs[i], oldRoot, newRoot, 1)
			}
			for i := range plan.files {
				plan.files[i].remotePath = strings.Replace(plan.files[i].remotePath, oldRoot, newRoot, 1)
			}
		case ConflictOverwrite:
			_ = Delete(client, plan.remoteRoot)
		case ConflictMerge:
			// Merge into existing remote directory; per-file conflicts still honored.
		}
	}

	totalFiles := len(plan.files)
	progress := s.register(model.TransferProgress{
		SessionID:     id,
		Direction:     "upload",
		FileName:      formatFolderTaskName(plan.baseName, 0, totalFiles),
		RemotePath:    plan.remoteRoot,
		LocalPath:     plan.localRoot,
		BytesTotal:    plan.totalBytes,
		Resumable:     true,
		ChildrenCount: totalFiles,
	}, cancel)
	s.emit("sftp:progress", progress)
	meter := newProgressMeter(s, progress)

	uploaded := make([]string, totalFiles)
	var completed atomic.Int64
	createdDirs, runErr := ensureRemoteDirsTracked(uploadCtx, client, plan.dirs)
	if runErr == nil {
		dirCache := newRemoteDirCache(createdDirs)
		parentDirs := make([]string, 0, len(plan.files))
		for _, item := range plan.files {
			parentDirs = append(parentDirs, path.Dir(item.remotePath))
		}
		dirCache.preload(uploadCtx, client, parentDirs)

		runErr = s.runAdaptive(uploadCtx, client, len(plan.files), maxTransferWorkers, func(idx int) error {
			item := plan.files[idx]
			childID := fmt.Sprintf("%s#%d", progress.TransferID, item.index)
			targetPath := item.remotePath
			existingInfo, exists := dirCache.lookup(client, targetPath)
			if exists && existingInfo != nil {
				action, cErr := conflicts.resolve(uploadCtx, model.SftpConflictItem{
					TransferID: childID,
					Direction:  "upload",
					SrcPath:    item.localPath,
					DstPath:    targetPath,
					IsDir:      existingInfo.IsDir(),
					SrcSize:    item.size,
					DstSize:    existingInfo.Size(),
					DstMtime:   existingInfo.ModTime().UnixMilli(),
				})
				if cErr != nil {
					return cErr
				}
				switch action {
				case ConflictSkip:
					s.upsertChildRecord(progress.TransferID, model.TransferRecord{
						TransferID: childID,
						SessionID:  id,
						Direction:  "upload",
						FileName:   item.fileName,
						LocalPath:  item.localPath,
						RemotePath: targetPath,
						BytesTotal: item.size,
						Status:     "done",
					})
					done := int(completed.Add(1))
					meter.updateLabel(formatFolderTaskName(plan.baseName, done, totalFiles), done == totalFiles || totalFiles <= 16)
					return nil
				case ConflictCancel:
					return ErrConflictCancelled
				case ConflictKeepBoth:
					targetPath = NextCopyPathRemote(targetPath, func(p string) bool {
						_, hit := dirCache.lookup(client, p)
						return hit
					})
					dirCache.markReserved(targetPath)
					existingInfo = nil
				}
			}
			s.upsertChildRecord(progress.TransferID, model.TransferRecord{
				TransferID: childID,
				SessionID:  id,
				Direction:  "upload",
				FileName:   path.Base(targetPath),
				LocalPath:  item.localPath,
				RemotePath: targetPath,
				BytesTotal: item.size,
				Status:     "running",
			})
			err := s.uploadFileResumableWithMeta(uploadCtx, client, cleanup, item.localPath, targetPath, item.size, progress.TransferID, meter, existingInfo, true)
			childStatus := "done"
			childErr := ""
			childDone := item.size
			if err != nil {
				childStatus = "error"
				if s.isPaused(progress.TransferID) {
					childStatus = "paused"
				} else if uploadCtx.Err() != nil {
					childStatus = "cancelled"
				}
				childErr = err.Error()
				childDone = 0
			}
			s.upsertChildRecord(progress.TransferID, model.TransferRecord{
				TransferID: childID,
				SessionID:  id,
				Direction:  "upload",
				FileName:   path.Base(targetPath),
				LocalPath:  item.localPath,
				RemotePath: targetPath,
				BytesDone:  childDone,
				BytesTotal: item.size,
				Status:     childStatus,
				Error:      childErr,
			})
			if err == nil {
				uploaded[item.index] = targetPath
				done := int(completed.Add(1))
				meter.updateLabel(formatFolderTaskName(plan.baseName, done, totalFiles), done == totalFiles || totalFiles <= 16)
			}
			return err
		})
	}
	progress.BytesDone = meter.snapshotBytesDone()
	if runErr == nil {
		progress.FileName = formatFolderTaskName(plan.baseName, totalFiles, totalFiles)
	} else {
		progress.FileName = formatFolderTaskName(plan.baseName, int(completed.Load()), totalFiles)
	}
	finalErr := s.complete(uploadCtx, progress, runErr)
	result := make([]string, 0, totalFiles)
	for _, r := range uploaded {
		if r != "" {
			result = append(result, r)
		}
	}
	return result, finalErr
}

func (s *Service) UploadBytes(ctx context.Context, open OpenTransfer, cleanup func(string) error, id, remote string, from io.Reader, size int64) error {
	return s.transfer(ctx, model.TransferProgress{SessionID: id, Direction: "upload", FileName: path.Base(remote), RemotePath: remote, BytesTotal: size}, func(ctx context.Context, p *model.TransferProgress) error {
		c, finish, err := open(ctx)
		if err != nil {
			return err
		}
		defer finish()
		return s.upload(ctx, c, cleanup, from, p)
	})
}

func (s *Service) upload(ctx context.Context, c *sftp.Client, cleanup func(string) error, from io.Reader, p *model.TransferProgress) error {
	meter := newProgressMeter(s, *p)
	temp := path.Join(path.Dir(p.RemotePath), ".arcssh-"+p.TransferID)
	err := s.uploadWithMeter(ctx, c, cleanup, from, temp, p.RemotePath, p.BytesTotal, meter)
	p.BytesDone = meter.snapshotBytesDone()
	return err
}

func (s *Service) uploadFileResumable(ctx context.Context, c *sftp.Client, cleanup func(string) error, localPath, remotePath string, size int64, transferID string, meter *progressMeter) error {
	return s.uploadFileResumableWithMeta(ctx, c, cleanup, localPath, remotePath, size, transferID, meter, nil, false)
}

// uploadFileResumableWithMeta uploads localPath to remotePath using deterministic .arcssh-part-*
// staging with 64 KiB tail SHA-256 verification for safe resume, preserves target file permissions,
// falls back to replaceRemoteAside (.old staging + rollback) when posix-rename is unavailable,
// and performs confirmRemoteCommit verification on commit timeout/replay errors.
func (s *Service) uploadFileResumableWithMeta(ctx context.Context, c *sftp.Client, cleanup func(string) error, localPath, remotePath string, size int64, transferID string, meter *progressMeter, existingInfo os.FileInfo, targetChecked bool) (err error) {
	srcFile, err := os.Open(localPath)
	if err != nil {
		return err
	}
	defer srcFile.Close()

	targetExists := existingInfo != nil
	if !targetChecked && existingInfo == nil {
		if info, statErr := c.Lstat(remotePath); statErr == nil {
			existingInfo = info
			targetExists = true
		}
	}

	partPath := DeterministicRemotePartPath(localPath, remotePath)
	resumeOffset := VerifyUploadResumeOffset(c, localPath, partPath, size)

	var rf *sftp.File
	if resumeOffset > 0 {
		if _, seekErr := srcFile.Seek(resumeOffset, io.SeekStart); seekErr == nil {
			rf, err = c.OpenFile(partPath, os.O_WRONLY)
			if err == nil {
				if _, rSeekErr := rf.Seek(resumeOffset, io.SeekStart); rSeekErr == nil {
					meter.addInitial(resumeOffset)
				} else {
					_ = rf.Close()
					rf = nil
					resumeOffset = 0
					_, _ = srcFile.Seek(0, io.SeekStart)
				}
			} else {
				resumeOffset = 0
				_, _ = srcFile.Seek(0, io.SeekStart)
			}
		} else {
			resumeOffset = 0
		}
	}

	if rf == nil {
		rf, err = c.OpenFile(partPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
		if err != nil {
			return err
		}
	}

	defer func() {
		if err != nil && !s.isPaused(transferID) && cleanup != nil {
			if cleanupErr := cleanup(partPath); cleanupErr != nil {
				err = errors.Join(err, fmt.Errorf("remove temporary upload: %w", cleanupErr))
			}
		}
	}()

	remaining := max(int64(0), size-resumeOffset)
	_, copyErr := rf.ReadFrom(progressReader{srcFile, meter, remaining})
	if err = errors.Join(copyErr, rf.Close(), ctx.Err()); err != nil {
		return err
	}
	if targetExists {
		if chmodErr := preserveRemoteFileMode(c, partPath, remotePath, existingInfo); chmodErr != nil {
			return chmodErr
		}
	}
	return commitRemoteWithConfirm(ctx, c, partPath, remotePath, size, targetExists, 0, defaultCommitConfirmWindow)
}

func (s *Service) uploadWithMeter(ctx context.Context, c *sftp.Client, cleanup func(string) error, from io.Reader, temp, remotePath string, size int64, meter *progressMeter) (err error) {
	var existingInfo os.FileInfo
	targetExists := false
	if info, statErr := c.Lstat(remotePath); statErr == nil {
		existingInfo = info
		targetExists = true
	}
	f, err := c.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil && cleanup != nil {
			if cleanupErr := cleanup(temp); cleanupErr != nil {
				err = errors.Join(err, fmt.Errorf("remove temporary upload: %w", cleanupErr))
			}
		}
	}()
	_, copyErr := f.ReadFrom(progressReader{from, meter, size})
	if err := errors.Join(copyErr, f.Close(), ctx.Err()); err != nil {
		return err
	}
	if targetExists {
		if chmodErr := preserveRemoteFileMode(c, temp, remotePath, existingInfo); chmodErr != nil {
			return chmodErr
		}
	}
	return commitRemoteWithConfirm(ctx, c, temp, remotePath, size, targetExists, 0, defaultCommitConfirmWindow)
}

func (s *Service) downloadFile(ctx context.Context, c *sftp.Client, remote, local string, p *model.TransferProgress) error {
	meter := newProgressMeter(s, *p)
	err := s.downloadFileResumable(ctx, c, remote, local, p.TransferID, &p.BytesTotal, meter)
	p.BytesDone = meter.snapshotBytesDone()
	return err
}

// downloadFileResumable downloads remote into local using deterministic .arcssh-part-*
// staging with 64 KiB tail SHA-256 verification and pause preservation.
func (s *Service) downloadFileResumable(ctx context.Context, c *sftp.Client, remote, local, transferID string, totalSize *int64, meter *progressMeter) (err error) {
	source, err := c.Open(remote)
	if err != nil {
		return err
	}
	defer source.Close()

	remoteSize := int64(0)
	if totalSize != nil && *totalSize > 0 {
		remoteSize = *totalSize
	} else if info, statErr := source.Stat(); statErr == nil {
		remoteSize = info.Size()
		if totalSize != nil {
			*totalSize = remoteSize
		}
	}
	if err := os.MkdirAll(filepath.Dir(local), 0755); err != nil {
		return err
	}

	partPath := DeterministicLocalPartPath(remote, local)
	resumeOffset := VerifyDownloadResumeOffset(c, remote, partPath, remoteSize)

	var target *os.File
	if resumeOffset > 0 {
		if _, sErr := source.Seek(resumeOffset, io.SeekStart); sErr == nil {
			target, err = os.OpenFile(partPath, os.O_WRONLY, 0644)
			if err == nil {
				if _, tErr := target.Seek(resumeOffset, io.SeekStart); tErr == nil {
					meter.addInitial(resumeOffset)
				} else {
					_ = target.Close()
					target = nil
					resumeOffset = 0
					_, _ = source.Seek(0, io.SeekStart)
				}
			} else {
				resumeOffset = 0
				_, _ = source.Seek(0, io.SeekStart)
			}
		} else {
			resumeOffset = 0
		}
	}

	if target == nil {
		target, err = os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0644)
		if err != nil {
			return err
		}
	}

	defer func() {
		if err != nil && !s.isPaused(transferID) {
			_ = os.Remove(partPath)
		}
	}()

	_, copyErr := source.WriteTo(progressWriter{target, meter})
	if err = errors.Join(copyErr, target.Close()); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	return os.Rename(partPath, local)
}

func (s *Service) DownloadToPath(ctx context.Context, open OpenTransfer, id, remote, local string) error {
	return s.DownloadToPathWithPolicy(ctx, open, id, remote, local, "")
}

func (s *Service) DownloadToPathWithPolicy(ctx context.Context, open OpenTransfer, id, remote, local, conflictPolicy string) error {
	conflicts := newBatchConflictState(s, conflictPolicy)
	return s.transfer(ctx, model.TransferProgress{SessionID: id, Direction: "download", FileName: path.Base(remote), RemotePath: remote, LocalPath: local, Resumable: true}, func(ctx context.Context, p *model.TransferProgress) error {
		c, finish, err := open(ctx)
		if err != nil {
			return err
		}
		defer finish()
		dstLocal := local
		if info, statErr := os.Lstat(dstLocal); statErr == nil {
			var srcSize int64
			if rInfo, rErr := c.Stat(remote); rErr == nil {
				srcSize = rInfo.Size()
				p.BytesTotal = srcSize
			}
			action, cErr := conflicts.resolve(ctx, model.SftpConflictItem{
				TransferID: p.TransferID,
				Direction:  "download",
				SrcPath:    remote,
				DstPath:    dstLocal,
				IsDir:      info.IsDir(),
				SrcSize:    srcSize,
				DstSize:    info.Size(),
				DstMtime:   info.ModTime().UnixMilli(),
			})
			if cErr != nil {
				return cErr
			}
			switch action {
			case ConflictSkip:
				return nil
			case ConflictCancel:
				return ErrConflictCancelled
			case ConflictKeepBoth:
				dstLocal = NextCopyPathLocal(dstLocal, func(cand string) bool {
					_, e := os.Lstat(cand)
					return e == nil
				})
				p.LocalPath = dstLocal
				p.FileName = filepath.Base(dstLocal)
			}
		}
		return s.downloadFile(ctx, c, remote, dstLocal, p)
	})
}

func safeLocalChild(parent, name string) (string, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) {
		return "", fmt.Errorf("invalid remote file name %q", name)
	}
	return filepath.Join(parent, name), nil
}

type plannedDownload struct {
	remote string
	local  string
	name   string
	size   int64
}

type downloadDirScan struct {
	remote string
	local  string
}

// DownloadPaths recursively downloads remote files and directories into localDir using concurrent workers.
// Multi-file or directory downloads aggregate under a single parent task to avoid flooding the queue.
func (s *Service) DownloadPaths(ctx context.Context, open OpenTransfer, id string, remotePaths []string, localDir string) error {
	return s.DownloadPathsWithPolicy(ctx, open, id, remotePaths, localDir, "")
}

func (s *Service) DownloadPathsWithPolicy(ctx context.Context, open OpenTransfer, id string, remotePaths []string, localDir, conflictPolicy string) error {
	if len(remotePaths) == 0 {
		return nil
	}
	localDir = filepath.Clean(localDir)
	if err := os.MkdirAll(localDir, 0755); err != nil {
		return err
	}
	batch, cancel := context.WithCancel(ctx)
	defer cancel()
	c, finish, err := open(batch)
	if err != nil {
		return err
	}
	defer finish()

	conflicts := newBatchConflictState(s, conflictPolicy)
	var (
		mu        sync.Mutex
		localDirs = make(map[string]struct{})
		jobs      []plannedDownload
		pending   []downloadDirScan
		hasDir    bool
		rootLabel string
	)
	for _, remote := range remotePaths {
		if err := batch.Err(); err != nil {
			return err
		}
		cleaned := normalizeRemoteSftpPath(remote)
		if cleaned == "" || cleaned == "/" || isWindowsDriveRoot(cleaned) {
			return errors.New("cannot download filesystem root")
		}
		info, err := c.Stat(cleaned)
		if err != nil {
			return err
		}
		base := path.Base(cleaned)
		if rootLabel == "" {
			rootLabel = base
		}
		dest, err := safeLocalChild(localDir, base)
		if err != nil {
			return err
		}
		if info.IsDir() {
			hasDir = true
			if existInfo, lErr := os.Lstat(dest); lErr == nil && existInfo.IsDir() {
				action, cErr := conflicts.resolve(batch, model.SftpConflictItem{
					TransferID: "dldir-" + id + "-" + base,
					Direction:  "download",
					SrcPath:    cleaned,
					DstPath:    dest,
					IsDir:      true,
					SrcSize:    info.Size(),
					DstSize:    existInfo.Size(),
					DstMtime:   existInfo.ModTime().UnixMilli(),
				})
				if cErr != nil {
					return cErr
				}
				switch action {
				case ConflictSkip:
					continue
				case ConflictCancel:
					return ErrConflictCancelled
				case ConflictKeepBoth:
					dest = NextCopyPathLocal(dest, func(cand string) bool {
						_, e := os.Lstat(cand)
						return e == nil
					})
				case ConflictOverwrite:
					_ = os.RemoveAll(dest)
				case ConflictMerge:
				}
			}
			localDirs[dest] = struct{}{}
			pending = append(pending, downloadDirScan{remote: cleaned, local: dest})
		} else if info.Mode().IsRegular() {
			jobs = append(jobs, plannedDownload{remote: cleaned, local: dest, name: info.Name(), size: info.Size()})
		}
	}

	for len(pending) > 0 {
		var next []downloadDirScan
		err := runConcurrent(batch, pending, sftpMetadataWorkers, func(d downloadDirScan) error {
			rows, err := c.ReadDir(d.remote)
			if err != nil {
				return err
			}
			if err := validateDeleteChildren(rows); err != nil {
				return err
			}
			var subDirs []downloadDirScan
			var fileJobs []plannedDownload
			for _, row := range rows {
				if row.Mode()&os.ModeSymlink != 0 {
					continue
				}
				childLocal, err := safeLocalChild(d.local, row.Name())
				if err != nil {
					return err
				}
				childRemote := path.Join(d.remote, row.Name())
				if row.IsDir() {
					subDirs = append(subDirs, downloadDirScan{remote: childRemote, local: childLocal})
				} else if row.Mode().IsRegular() {
					fileJobs = append(fileJobs, plannedDownload{
						remote: childRemote,
						local:  childLocal,
						name:   row.Name(),
						size:   row.Size(),
					})
				}
			}
			mu.Lock()
			for _, sd := range subDirs {
				localDirs[sd.local] = struct{}{}
				next = append(next, sd)
			}
			jobs = append(jobs, fileJobs...)
			mu.Unlock()
			return nil
		})
		if err != nil {
			return err
		}
		pending = next
	}

	for d := range localDirs {
		if err := os.MkdirAll(d, 0755); err != nil {
			return err
		}
	}

	// Single regular file keeps a clean single-item transfer task.
	if !hasDir && len(jobs) == 1 {
		job := jobs[0]
		dstLocal := job.local
		if existInfo, lErr := os.Lstat(dstLocal); lErr == nil {
			action, cErr := conflicts.resolve(batch, model.SftpConflictItem{
				TransferID: "dl-" + id + "-" + job.name,
				Direction:  "download",
				SrcPath:    job.remote,
				DstPath:    dstLocal,
				IsDir:      existInfo.IsDir(),
				SrcSize:    job.size,
				DstSize:    existInfo.Size(),
				DstMtime:   existInfo.ModTime().UnixMilli(),
			})
			if cErr != nil {
				return cErr
			}
			switch action {
			case ConflictSkip:
				return nil
			case ConflictCancel:
				return ErrConflictCancelled
			case ConflictKeepBoth:
				dstLocal = NextCopyPathLocal(dstLocal, func(cand string) bool {
					_, e := os.Lstat(cand)
					return e == nil
				})
			}
		}
		p := model.TransferProgress{
			SessionID:  id,
			Direction:  "download",
			FileName:   filepath.Base(dstLocal),
			RemotePath: job.remote,
			LocalPath:  dstLocal,
			BytesTotal: job.size,
			Resumable:  true,
		}
		return s.transfer(batch, p, func(fileCtx context.Context, tp *model.TransferProgress) error {
			stop := context.AfterFunc(fileCtx, cancel)
			defer stop()
			return s.downloadFile(fileCtx, c, job.remote, dstLocal, tp)
		})
	}

	// Aggregated parent task for directories or multi-file batches.
	var totalBytes int64
	for _, j := range jobs {
		totalBytes += j.size
	}
	totalFiles := len(jobs)
	if rootLabel == "" {
		rootLabel = "download"
	}
	if len(remotePaths) > 1 {
		rootLabel = fmt.Sprintf("%s 等 %d 项", rootLabel, len(remotePaths))
	}
	progress := s.register(model.TransferProgress{
		SessionID:     id,
		Direction:     "download",
		FileName:      formatFolderTaskName(rootLabel, 0, totalFiles),
		RemotePath:    remotePaths[0],
		LocalPath:     localDir,
		BytesTotal:    totalBytes,
		Resumable:     true,
		ChildrenCount: totalFiles,
	}, cancel)
	s.emit("sftp:progress", progress)
	meter := newProgressMeter(s, progress)

	var completed atomic.Int64
	type indexedDownload struct {
		idx int
		job plannedDownload
	}
	indexed := make([]indexedDownload, len(jobs))
	for i, j := range jobs {
		indexed[i] = indexedDownload{idx: i, job: j}
	}

	runErr := s.runAdaptive(batch, c, len(indexed), maxTransferWorkers, func(idx int) error {
		item := indexed[idx]
		job := item.job
		childID := fmt.Sprintf("%s#%d", progress.TransferID, item.idx)
		dstLocal := job.local
		if existInfo, lErr := os.Lstat(dstLocal); lErr == nil {
			action, cErr := conflicts.resolve(batch, model.SftpConflictItem{
				TransferID: childID,
				Direction:  "download",
				SrcPath:    job.remote,
				DstPath:    dstLocal,
				IsDir:      existInfo.IsDir(),
				SrcSize:    job.size,
				DstSize:    existInfo.Size(),
				DstMtime:   existInfo.ModTime().UnixMilli(),
			})
			if cErr != nil {
				return cErr
			}
			switch action {
			case ConflictSkip:
				s.upsertChildRecord(progress.TransferID, model.TransferRecord{
					TransferID: childID,
					SessionID:  id,
					Direction:  "download",
					FileName:   job.name,
					RemotePath: job.remote,
					LocalPath:  dstLocal,
					BytesTotal: job.size,
					Status:     "done",
				})
				done := int(completed.Add(1))
				meter.updateLabel(formatFolderTaskName(rootLabel, done, totalFiles), done == totalFiles || totalFiles <= 16)
				return nil
			case ConflictCancel:
				return ErrConflictCancelled
			case ConflictKeepBoth:
				dstLocal = NextCopyPathLocal(dstLocal, func(cand string) bool {
					_, e := os.Lstat(cand)
					return e == nil
				})
			}
		}

		s.upsertChildRecord(progress.TransferID, model.TransferRecord{
			TransferID: childID,
			SessionID:  id,
			Direction:  "download",
			FileName:   filepath.Base(dstLocal),
			RemotePath: job.remote,
			LocalPath:  dstLocal,
			BytesTotal: job.size,
			Status:     "running",
		})
		sz := job.size
		err := s.downloadFileResumable(batch, c, job.remote, dstLocal, progress.TransferID, &sz, meter)
		childStatus := "done"
		childErr := ""
		childDone := job.size
		if err != nil {
			childStatus = "error"
			if s.isPaused(progress.TransferID) {
				childStatus = "paused"
			} else if batch.Err() != nil {
				childStatus = "cancelled"
			}
			childErr = err.Error()
			childDone = 0
		}
		s.upsertChildRecord(progress.TransferID, model.TransferRecord{
			TransferID: childID,
			SessionID:  id,
			Direction:  "download",
			FileName:   filepath.Base(dstLocal),
			RemotePath: job.remote,
			LocalPath:  dstLocal,
			BytesDone:  childDone,
			BytesTotal: job.size,
			Status:     childStatus,
			Error:      childErr,
		})
		if err == nil {
			done := int(completed.Add(1))
			meter.updateLabel(formatFolderTaskName(rootLabel, done, totalFiles), done == totalFiles || totalFiles <= 16)
		}
		return err
	})

	progress.BytesDone = meter.snapshotBytesDone()
	if runErr == nil {
		progress.FileName = formatFolderTaskName(rootLabel, totalFiles, totalFiles)
	} else {
		progress.FileName = formatFolderTaskName(rootLabel, int(completed.Load()), totalFiles)
	}
	return s.complete(batch, progress, runErr)
}

// ResumeTransfer resumes a previously paused upload or download transfer by ID.
func (s *Service) ResumeTransfer(ctx context.Context, open OpenTransfer, cleanup func(string) error, transferID string) error {
	rec, err := s.GetTransferRecord(transferID)
	if err != nil {
		return err
	}
	if rec.Status == "running" {
		return fmt.Errorf("transfer %q is already running", transferID)
	}
	if rec.Status != "paused" && rec.Status != "error" {
		return fmt.Errorf("transfer %q in status %q is not resumable", transferID, rec.Status)
	}
	switch rec.Direction {
	case "upload":
		if rec.LocalPath == "" || rec.RemotePath == "" {
			return errors.New("incomplete upload metadata for resume")
		}
		info, statErr := os.Stat(rec.LocalPath)
		if statErr != nil {
			return statErr
		}
		if info.IsDir() {
			_, err := s.UploadDirectoryWithPolicy(ctx, open, cleanup, rec.SessionID, path.Dir(rec.RemotePath), rec.LocalPath, ConflictMerge)
			return err
		}
		p := model.TransferProgress{
			TransferID: rec.TransferID,
			SessionID:  rec.SessionID,
			Direction:  "upload",
			FileName:   rec.FileName,
			LocalPath:  rec.LocalPath,
			RemotePath: rec.RemotePath,
			BytesTotal: info.Size(),
			Resumable:  true,
		}
		return s.transfer(ctx, p, func(fileCtx context.Context, tp *model.TransferProgress) error {
			c, finish, err := open(fileCtx)
			if err != nil {
				return err
			}
			defer finish()
			meter := newProgressMeter(s, *tp)
			err = s.uploadFileResumable(fileCtx, c, cleanup, rec.LocalPath, rec.RemotePath, info.Size(), tp.TransferID, meter)
			tp.BytesDone = meter.snapshotBytesDone()
			return err
		})
	case "download":
		if rec.LocalPath == "" || rec.RemotePath == "" {
			return errors.New("incomplete download metadata for resume")
		}
		if rec.ChildrenCount > 0 {
			return s.DownloadPathsWithPolicy(ctx, open, rec.SessionID, []string{rec.RemotePath}, rec.LocalPath, ConflictMerge)
		}
		p := model.TransferProgress{
			TransferID: rec.TransferID,
			SessionID:  rec.SessionID,
			Direction:  "download",
			FileName:   rec.FileName,
			LocalPath:  rec.LocalPath,
			RemotePath: rec.RemotePath,
			BytesTotal: rec.BytesTotal,
			Resumable:  true,
		}
		return s.transfer(ctx, p, func(fileCtx context.Context, tp *model.TransferProgress) error {
			c, finish, err := open(fileCtx)
			if err != nil {
				return err
			}
			defer finish()
			return s.downloadFile(fileCtx, c, rec.RemotePath, rec.LocalPath, tp)
		})
	default:
		return fmt.Errorf("resume is not supported for direction %q", rec.Direction)
	}
}
