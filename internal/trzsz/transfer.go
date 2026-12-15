package trzsz

import (
	"bytes"
	"crypto/md5"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	sendChunk   = 64 << 10
	maxChunk    = 1 << 20
	maxMessage  = 64 << 10
	maxEntries  = 10000
	maxFileSize = 16 << 30
)

// SendFile describes a file or directory entry queued for trz upload.
type SendFile struct {
	Path    string
	Rel     []string
	Dir     bool
	Size    int64
	Mode    uint32
	ModTime time.Time
	PathID  int
}

// Progress snapshots the live state of an in-band trzsz transfer.
type Progress struct {
	Name    string
	Size    int64
	Done    int64
	Files   int
	Sending bool
}

type stage uint8

const (
	stageConfig stage = iota
	stageSendNumber
	stageSendName
	stageSendSize
	stageSendData
	stageSendDigest
	stageReceiveNumber
	stageReceiveName
	stageReceiveSize
	stageReceiveData
	stageReceiveDigest
	stageDone
)

// Transfer is a single-threaded pure Go state machine driving one trzsz upload or download.
// Bytes arriving from the remote PTY go into Feed; protocol replies produced are collected
// via TakeOutput; bytes arriving after transfer completion are returned intact via Leftover.
type Transfer struct {
	sending bool
	files   []SendFile
	dir     string

	input    []byte
	output   []byte
	leftover []byte

	dirMode bool

	expect  string
	stage   stage
	pending int64

	index     int
	source    *os.File
	size      int64
	done      int64
	digest    hash.Hash
	chunkSize int

	entriesLeft int
	filesDone   int
	name        string

	topNames    map[int]string
	roots       []string
	current     *os.File
	currentTemp string
	currentDest string

	err      error
	finished bool
	settled  bool
}

// NewSend initializes a trzsz upload state machine responding to a remote trz trigger.
func NewSend(files []SendFile, trigger Trigger) (*Transfer, error) {
	if !trigger.Sending() {
		return nil, errors.New("trzsz: remote is not receiving files")
	}
	if len(files) == 0 {
		return nil, errors.New("trzsz: no files to send")
	}
	for i := range files {
		if len(files[i].Rel) == 0 {
			return nil, errors.New("trzsz: file has empty relative name")
		}
		if !filepath.IsAbs(files[i].Path) {
			return nil, errors.New("trzsz: file paths must be absolute")
		}
		for _, comp := range files[i].Rel {
			if err := checkComponent(comp); err != nil {
				return nil, err
			}
		}
	}
	t := &Transfer{
		sending:   true,
		files:     files,
		expect:    "CFG",
		stage:     stageConfig,
		digest:    md5.New(),
		chunkSize: sendChunk,
	}
	t.declare(true)
	return t, nil
}

// NewReceive initializes a trzsz download state machine saving into dir after verifying
// with os.Lstat that dir is a real directory and not a symbolic link.
func NewReceive(dir string, trigger Trigger) (*Transfer, error) {
	if trigger.Sending() {
		return nil, errors.New("trzsz: remote is not sending files")
	}
	if !filepath.IsAbs(dir) {
		return nil, errors.New("trzsz: download directory must be absolute")
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, errors.New("trzsz: download root must be a real directory, not a symlink")
	}
	t := &Transfer{
		dir:      filepath.Clean(dir),
		expect:   "CFG",
		stage:    stageConfig,
		topNames: make(map[int]string),
	}
	t.declare(true)
	return t, nil
}

// Decline produces a graceful rejection line so the remote trz/tsz exits cleanly.
func Decline(trigger Trigger) ([]byte, error) {
	payload, err := json.Marshal(declarationFor(false))
	if err != nil {
		return nil, err
	}
	return []byte("#ACT:" + EncodeText(payload) + "\n"), nil
}

// Feed consumes bytes from the remote terminal stream. Once finished, any trailing
// terminal output is preserved in Leftover() without losing a single byte.
func (t *Transfer) Feed(data []byte) {
	if t.finished {
		if len(data) > 0 {
			t.leftover = append(t.leftover, data...)
		}
		return
	}
	t.input = append(t.input, data...)
	for len(t.input) > 0 && !t.finished {
		nl := bytes.IndexByte(t.input, '\n')
		if nl < 0 {
			if len(t.input) > maxChunk {
				t.fail(errors.New("trzsz: oversized protocol line"))
			}
			return
		}
		if nl > maxChunk {
			t.fail(errors.New("trzsz: oversized protocol line"))
			return
		}
		line := t.input[:nl]
		t.input = t.input[nl+1:]
		t.handleLine(line)
	}
	if t.finished && len(t.input) > 0 {
		t.leftover = append(t.leftover, t.input...)
		t.input = nil
	}
}

func (t *Transfer) handleLine(line []byte) {
	line = bytes.TrimRight(line, "\r")
	if len(line) == 0 {
		return
	}
	if line[0] != '#' {
		idx := bytes.LastIndexByte(line, '#')
		if idx < 0 || idx == len(line)-1 {
			return
		}
		line = line[idx:]
	}
	colon := bytes.IndexByte(line, ':')
	if colon < 2 {
		return
	}
	kind, payload := string(line[1:colon]), string(line[colon+1:])
	if isRemoteFailure(kind) {
		msg, err := DecodeText(payload, maxMessage)
		if err != nil {
			t.failRemote(fmt.Errorf("trzsz: remote aborted (%s)", kind))
			return
		}
		t.failRemote(fmt.Errorf("%s", msg))
		return
	}
	if t.expect == "" {
		return
	}
	if kind != t.expect {
		t.fail(fmt.Errorf("trzsz: unexpected %s while waiting for %s", kind, t.expect))
		return
	}
	t.expect = ""
	t.handle(kind, payload)
}

func isRemoteFailure(kind string) bool {
	switch kind {
	case "fail", "FAIL", "EXIT":
		return true
	}
	return false
}

func (t *Transfer) handle(_, payload string) {
	switch t.stage {
	case stageConfig:
		t.onConfig(payload)
	case stageSendNumber:
		t.onSendNumber(payload)
	case stageSendName:
		t.onSendName(payload)
	case stageSendSize:
		t.onSendSize(payload)
	case stageSendData:
		t.onSendData(payload)
	case stageSendDigest:
		t.onSendDigest(payload)
	case stageReceiveNumber:
		t.onReceiveNumber(payload)
	case stageReceiveName:
		t.onReceiveName(payload)
	case stageReceiveSize:
		t.onReceiveSize(payload)
	case stageReceiveData:
		t.onReceiveData(payload)
	case stageReceiveDigest:
		t.onReceiveDigest(payload)
	}
}

func (t *Transfer) declare(confirm bool) {
	payload, err := json.Marshal(declarationFor(confirm))
	if err != nil {
		t.fail(err)
		return
	}
	t.sendString("ACT", string(payload))
}

func (t *Transfer) onConfig(payload string) {
	decoded, err := DecodeText(payload, maxMessage)
	if err != nil {
		t.fail(err)
		return
	}
	cfg, err := parseConfig(string(decoded))
	if err != nil {
		t.fail(err)
		return
	}
	if cfg.Binary {
		t.fail(errors.New("trzsz: remote requested unsupported binary stream mode"))
		return
	}
	t.dirMode = cfg.Dir
	if t.sending {
		if !cfg.Dir && t.tree() {
			t.fail(errors.New("trzsz: remote receiver does not support directories"))
			return
		}
		t.pending = int64(len(t.files))
		t.sendInteger("NUM", t.pending)
		t.expect, t.stage = "SUCC", stageSendNumber
		return
	}
	t.expect, t.stage = "NUM", stageReceiveNumber
}

func (t *Transfer) tree() bool {
	for _, f := range t.files {
		if f.Dir || len(f.Rel) > 1 {
			return true
		}
	}
	return false
}

func (t *Transfer) onSendNumber(payload string) {
	num, err := parseCount(payload)
	if err != nil {
		t.fail(err)
		return
	}
	if num != t.pending {
		t.fail(fmt.Errorf("trzsz: remote acknowledged %d files, want %d", num, t.pending))
		return
	}
	t.beginFile()
}

func (t *Transfer) beginFile() {
	if t.index >= len(t.files) {
		t.sendString("EXIT", fmt.Sprintf("Sent %d files", t.filesDone))
		t.doneTransfer()
		return
	}
	f := t.files[t.index]
	t.name = f.Rel[len(f.Rel)-1]
	t.size, t.done = f.Size, 0
	if f.Dir {
		t.size = -1
		t.queueName(f)
		return
	}
	src, err := os.Open(f.Path)
	if err != nil {
		t.fail(err)
		return
	}
	info, err := src.Stat()
	if err != nil {
		src.Close()
		t.fail(err)
		return
	}
	if !info.Mode().IsRegular() || info.Size() != f.Size {
		src.Close()
		t.fail(fmt.Errorf("trzsz: %s changed during transfer", filepath.Base(f.Path)))
		return
	}
	t.source = src
	t.queueName(f)
}

func (t *Transfer) queueName(f SendFile) {
	name := f.Rel[len(f.Rel)-1]
	if t.dirMode {
		payload, err := json.Marshal(sourceFile{
			PathID:   f.PathID,
			PathName: f.Rel,
			IsDir:    f.Dir,
			Size:     f.Size,
			Perm:     permissionPtr(f.Mode),
		})
		if err != nil {
			t.fail(err)
			return
		}
		name = string(payload)
	}
	t.sendString("NAME", name)
	t.expect, t.stage = "SUCC", stageSendName
}

func permissionPtr(mode uint32) *uint32 {
	if mode == 0 {
		return nil
	}
	return &mode
}

func (t *Transfer) onSendName(payload string) {
	if _, err := DecodeText(payload, maxMessage); err != nil {
		t.fail(err)
		return
	}
	if t.files[t.index].Dir {
		t.index++
		t.beginFile()
		return
	}
	t.sendInteger("SIZE", t.size)
	t.expect, t.stage = "SUCC", stageSendSize
}

func (t *Transfer) onSendSize(payload string) {
	sz, err := parseCount(payload)
	if err != nil {
		t.fail(err)
		return
	}
	if sz != t.size {
		t.fail(fmt.Errorf("trzsz: remote acknowledged size %d, want %d", sz, t.size))
		return
	}
	t.digest.Reset()
	t.sendChunk()
}

func (t *Transfer) sendChunk() {
	if t.done >= t.size {
		t.sendBinary("MD5", t.digest.Sum(nil))
		t.expect, t.stage = "SUCC", stageSendDigest
		return
	}
	n := int64(t.chunkSize)
	if rem := t.size - t.done; rem < n {
		n = rem
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(t.source, buf); err != nil {
		t.fail(fmt.Errorf("trzsz: read failed: %w", err))
		return
	}
	t.digest.Write(buf)
	t.sendBinary("DATA", buf)
	t.pending = n
	t.expect, t.stage = "SUCC", stageSendData
}

func (t *Transfer) onSendData(payload string) {
	n, err := parseCount(payload)
	if err != nil {
		t.fail(err)
		return
	}
	if n != t.pending {
		t.fail(fmt.Errorf("trzsz: remote acknowledged %d bytes, want %d", n, t.pending))
		return
	}
	t.done += n
	t.sendChunk()
}

func (t *Transfer) onSendDigest(payload string) {
	remote, err := DecodeText(payload, md5.Size)
	if err != nil {
		t.fail(err)
		return
	}
	if !bytes.Equal(remote, t.digest.Sum(nil)) {
		t.fail(errors.New("trzsz: remote checksum mismatch"))
		return
	}
	t.source.Close()
	t.source = nil
	t.filesDone++
	t.index++
	t.beginFile()
}

func (t *Transfer) onReceiveNumber(payload string) {
	num, err := parseCount(payload)
	if err != nil {
		t.fail(err)
		return
	}
	if num > maxEntries {
		t.fail(errors.New("trzsz: remote offered too many entries"))
		return
	}
	t.entriesLeft = int(num)
	t.sendInteger("SUCC", num)
	if num == 0 {
		t.finishReceive()
		return
	}
	t.expect, t.stage = "NAME", stageReceiveName
}

func (t *Transfer) onReceiveName(payload string) {
	decoded, err := DecodeText(payload, maxMessage)
	if err != nil {
		t.fail(err)
		return
	}
	entry, err := t.createEntry(decoded)
	if err != nil {
		t.fail(err)
		return
	}
	t.name = entry.name
	t.size, t.done = -1, 0
	if entry.dir {
		t.size = 0
	}
	t.sendString("SUCC", entry.local)
	if entry.dir {
		t.entriesLeft--
		if t.entriesLeft == 0 {
			t.finishReceive()
			return
		}
		t.expect, t.stage = "NAME", stageReceiveName
		return
	}
	t.expect, t.stage = "SIZE", stageReceiveSize
}

func (t *Transfer) onReceiveSize(payload string) {
	sz, err := parseCount(payload)
	if err != nil {
		t.fail(err)
		return
	}
	if sz > maxFileSize {
		t.fail(errors.New("trzsz: file size exceeds limit"))
		return
	}
	t.size = sz
	t.sendInteger("SUCC", sz)
	t.digest = md5.New()
	if sz == 0 {
		t.expect, t.stage = "MD5", stageReceiveDigest
		return
	}
	t.expect, t.stage = "DATA", stageReceiveData
}

func (t *Transfer) onReceiveData(payload string) {
	data, err := DecodeText(payload, maxChunk)
	if err != nil {
		t.fail(err)
		return
	}
	if t.current == nil {
		t.fail(errors.New("trzsz: data received before file opened"))
		return
	}
	if t.done+int64(len(data)) > t.size {
		t.fail(errors.New("trzsz: remote sent more bytes than declared"))
		return
	}
	if _, err := t.current.Write(data); err != nil {
		t.fail(err)
		return
	}
	t.digest.Write(data)
	t.done += int64(len(data))
	t.sendInteger("SUCC", int64(len(data)))
	if t.done == t.size {
		t.expect, t.stage = "MD5", stageReceiveDigest
		return
	}
	t.expect, t.stage = "DATA", stageReceiveData
}

func (t *Transfer) onReceiveDigest(payload string) {
	remote, err := DecodeText(payload, md5.Size)
	if err != nil {
		t.fail(err)
		return
	}
	local := t.digest.Sum(nil)
	if !bytes.Equal(remote, local) {
		t.fail(errors.New("trzsz: checksum mismatch"))
		return
	}
	if err := t.commitCurrent(); err != nil {
		t.fail(err)
		return
	}
	t.sendBinary("SUCC", local)
	t.filesDone++
	t.entriesLeft--
	if t.entriesLeft == 0 {
		t.finishReceive()
		return
	}
	t.expect, t.stage = "NAME", stageReceiveName
}

// commitCurrent closes the temporary download file and atomically renames it into place.
func (t *Transfer) commitCurrent() error {
	if t.current == nil {
		return nil
	}
	closeErr := t.current.Close()
	t.current = nil
	tmp := t.currentTemp
	dest := t.currentDest
	t.currentTemp = ""
	t.currentDest = ""
	if closeErr != nil {
		_ = os.Remove(tmp)
		return closeErr
	}
	if tmp != "" && dest != "" {
		if err := os.Rename(tmp, dest); err != nil {
			_ = os.Remove(tmp)
			return err
		}
	}
	return nil
}

func (t *Transfer) finishReceive() {
	t.sendString("EXIT", fmt.Sprintf("Saved %d files to %s", t.filesDone, t.dir))
	t.doneTransfer()
}

func (t *Transfer) doneTransfer() {
	if t.finished {
		return
	}
	t.finished, t.settled = true, true
	t.expect = ""
	t.stage = stageDone
	t.closeFiles()
}

func (t *Transfer) fail(err error) {
	if t.finished {
		return
	}
	t.err = err
	t.finished, t.settled = true, true
	t.expect = ""
	t.stage = stageDone
	t.sendString("fail", err.Error())
	t.closeFiles()
	t.discardReceived()
}

func (t *Transfer) failRemote(err error) {
	if t.finished {
		return
	}
	t.err = err
	t.finished, t.settled = true, true
	t.expect = ""
	t.stage = stageDone
	t.closeFiles()
	t.discardReceived()
}

func (t *Transfer) Cancel() {
	if t.finished {
		return
	}
	t.fail(ErrCancelled)
}

func (t *Transfer) Abort(err error) {
	t.failRemote(err)
}

func (t *Transfer) Timeout() {}

func (t *Transfer) TakeOutput(dst []byte) []byte {
	dst = append(dst, t.output...)
	t.output = t.output[:0]
	return dst
}

func (t *Transfer) Finished() bool { return t.finished }
func (t *Transfer) Settled() bool  { return t.settled }
func (t *Transfer) Err() error     { return t.err }

// Leftover returns bytes that arrived after the transfer finished or cancelled,
// so the caller can return them seamlessly to the terminal emulator.
func (t *Transfer) Leftover() []byte {
	out := t.leftover
	t.leftover = nil
	return out
}

func (t *Transfer) Progress() Progress {
	return Progress{
		Name:    t.name,
		Size:    t.size,
		Done:    t.done,
		Files:   t.filesDone,
		Sending: t.sending,
	}
}

func (t *Transfer) Close() {
	t.closeFiles()
}

func (t *Transfer) closeFiles() {
	if t.source != nil {
		_ = t.source.Close()
		t.source = nil
	}
	if t.current != nil {
		_ = t.current.Close()
		t.current = nil
	}
	if t.currentTemp != "" {
		_ = os.Remove(t.currentTemp)
		t.currentTemp = ""
	}
	if t.currentDest != "" && t.stage != stageDone {
		_ = os.Remove(t.currentDest)
		t.currentDest = ""
	}
}

func (t *Transfer) discardReceived() {
	if t.currentTemp != "" {
		_ = os.Remove(t.currentTemp)
		t.currentTemp = ""
	}
	if t.currentDest != "" {
		_ = os.Remove(t.currentDest)
		t.currentDest = ""
	}
	for i := len(t.roots) - 1; i >= 0; i-- {
		_ = os.RemoveAll(t.roots[i])
	}
	t.roots = nil
}

func (t *Transfer) sendString(kind, val string) { t.sendLine(kind, EncodeText([]byte(val))) }
func (t *Transfer) sendBinary(kind string, data []byte) {
	t.sendLine(kind, EncodeText(data))
}
func (t *Transfer) sendInteger(kind string, val int64) { t.sendLine(kind, strconv.FormatInt(val, 10)) }
func (t *Transfer) sendLine(kind, payload string) {
	t.output = append(t.output, '#')
	t.output = append(t.output, kind...)
	t.output = append(t.output, ':')
	t.output = append(t.output, payload...)
	t.output = append(t.output, '\n')
}

func parseCount(payload string) (int64, error) {
	if payload == "" || len(payload) > 19 {
		return 0, errors.New("trzsz: invalid integer payload")
	}
	for i := 0; i < len(payload); i++ {
		if payload[i] < '0' || payload[i] > '9' {
			return 0, errors.New("trzsz: invalid integer payload")
		}
	}
	v, err := strconv.ParseInt(payload, 10, 64)
	if err != nil {
		return 0, errors.New("trzsz: invalid integer payload")
	}
	return v, nil
}

type sourceFile struct {
	PathID   int      `json:"path_id"`
	PathName []string `json:"path_name"`
	IsDir    bool     `json:"is_dir"`
	Archive  bool     `json:"archive"`
	Size     int64    `json:"size"`
	Perm     *uint32  `json:"perm"`
}

type receivedEntry struct {
	name  string
	local string
	dir   bool
}

func (t *Transfer) createEntry(decoded []byte) (receivedEntry, error) {
	if !t.dirMode {
		name := string(decoded)
		if err := checkComponent(name); err != nil {
			return receivedEntry{}, err
		}
		local, destPath, tmpFile, tmpPath, err := t.stageRootFile(name)
		if err != nil {
			return receivedEntry{}, err
		}
		t.current = tmpFile
		t.currentTemp = tmpPath
		t.currentDest = destPath
		return receivedEntry{name: name, local: local}, nil
	}
	var entry sourceFile
	if err := json.Unmarshal(decoded, &entry); err != nil {
		return receivedEntry{}, fmt.Errorf("trzsz: malformed file descriptor: %w", err)
	}
	if entry.Archive {
		return receivedEntry{}, errors.New("trzsz: remote sent unsupported archive flag")
	}
	if entry.PathID < 0 || len(entry.PathName) == 0 || len(entry.PathName) > 64 {
		return receivedEntry{}, errors.New("trzsz: empty or overly deep path")
	}
	for _, comp := range entry.PathName {
		if err := checkComponent(comp); err != nil {
			return receivedEntry{}, err
		}
	}
	name := entry.PathName[len(entry.PathName)-1]
	local, ok := t.topNames[entry.PathID]
	if !ok {
		if len(entry.PathName) == 1 && !entry.IsDir {
			cand, destPath, tmpFile, tmpPath, err := t.stageRootFile(entry.PathName[0])
			if err != nil {
				return receivedEntry{}, err
			}
			t.topNames[entry.PathID] = cand
			t.current = tmpFile
			t.currentTemp = tmpPath
			t.currentDest = destPath
			return receivedEntry{name: name, local: cand}, nil
		}
		cand, _, err := t.createRootDir(entry.PathName[0])
		if err != nil {
			return receivedEntry{}, err
		}
		local = cand
		t.topNames[entry.PathID] = local
		if len(entry.PathName) == 1 {
			return receivedEntry{name: name, local: local, dir: true}, nil
		}
	}
	root := filepath.Join(t.dir, local)
	target := filepath.Join(append([]string{root}, entry.PathName[1:]...)...)
	if !within(t.dir, target) {
		return receivedEntry{}, errors.New("trzsz: path escapes download root")
	}
	if entry.IsDir {
		if err := makeParents(t.dir, target); err != nil {
			return receivedEntry{}, err
		}
		if err := os.Mkdir(target, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
			return receivedEntry{}, err
		}
		if info, err := os.Lstat(target); err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return receivedEntry{}, errors.New("trzsz: target path is not a real directory")
		}
		return receivedEntry{name: name, local: local, dir: true}, nil
	}
	if err := makeParents(t.dir, target); err != nil {
		return receivedEntry{}, err
	}
	// Refuse overwriting symlinks or existing targets directly; write to staging temp file.
	if info, lerr := os.Lstat(target); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return receivedEntry{}, errors.New("trzsz: target is a symbolic link")
		}
		return receivedEntry{}, fmt.Errorf("trzsz: destination already exists: %s", target)
	}
	tmp, err := os.CreateTemp(filepath.Dir(target), ".arcssh-trzsz-*.tmp")
	if err != nil {
		return receivedEntry{}, err
	}
	t.current = tmp
	t.currentTemp = tmp.Name()
	t.currentDest = target
	return receivedEntry{name: name, local: local}, nil
}

// stageRootFile reserves an available final filename and creates a temp staging file
// in t.dir so partial or checksum-failed files never appear at the final name.
func (t *Transfer) stageRootFile(name string) (local, destPath string, tmp *os.File, tmpPath string, err error) {
	base := filepath.Base(name)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for attempt := 0; attempt < 1000; attempt++ {
		cand := base
		if attempt > 0 {
			cand = fmt.Sprintf("%s (%d)%s", stem, attempt, ext)
		}
		destPath = filepath.Join(t.dir, cand)
		// Reserve final filename exclusively, then replace atomically upon MD5 pass.
		ph, openErr := os.OpenFile(destPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if errors.Is(openErr, os.ErrExist) {
			continue
		}
		if openErr != nil {
			return "", "", nil, "", openErr
		}
		_ = ph.Close()

		tmp, tmpErr := os.CreateTemp(t.dir, ".arcssh-trzsz-*.tmp")
		if tmpErr != nil {
			_ = os.Remove(destPath)
			return "", "", nil, "", tmpErr
		}
		t.roots = append(t.roots, destPath)
		return cand, destPath, tmp, tmp.Name(), nil
	}
	return "", "", nil, "", errors.New("trzsz: too many duplicate filenames")
}

func (t *Transfer) createRootDir(name string) (local, dirPath string, err error) {
	base := filepath.Base(name)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for attempt := 0; attempt < 1000; attempt++ {
		cand := base
		if attempt > 0 {
			cand = fmt.Sprintf("%s (%d)%s", stem, attempt, ext)
		}
		dirPath = filepath.Join(t.dir, cand)
		if mkErr := os.Mkdir(dirPath, 0o755); mkErr == nil {
			t.roots = append(t.roots, dirPath)
			return cand, dirPath, nil
		} else if errors.Is(mkErr, os.ErrExist) {
			continue
		} else {
			return "", "", mkErr
		}
	}
	return "", "", errors.New("trzsz: too many duplicate directories")
}

func checkComponent(name string) error {
	if name == "" || name == "." || name == ".." {
		return errors.New("trzsz: invalid empty or dot path component")
	}
	if strings.ContainsAny(name, "/\\") {
		return errors.New("trzsz: path separator in filename component")
	}
	if !filepath.IsLocal(name) {
		return errors.New("trzsz: unsafe non-local path component")
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return errors.New("trzsz: control character in filename component")
		}
	}
	return nil
}

// makeParents creates missing directories between root and target's parent while
// checking every component with os.Lstat so symbolic links cannot redirect writes.
func makeParents(root, target string) error {
	parent := filepath.Dir(target)
	rel, err := filepath.Rel(root, parent)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("trzsz: path escapes download root")
	}
	if rel == "." {
		return nil
	}
	cur := root
	for _, comp := range strings.Split(rel, string(filepath.Separator)) {
		cur = filepath.Join(cur, comp)
		info, err := os.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) {
			if mkErr := os.Mkdir(cur, 0o755); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				return mkErr
			}
			info, err = os.Lstat(cur)
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return errors.New("trzsz: non-directory or symlink encountered in download path")
		}
	}
	return nil
}

func within(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// ListDirectory collects all files and subdirectories under path, refusing any symbolic links.
func ListDirectory(path string) ([]SendFile, error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("trzsz: directory path must be absolute")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, errors.New("trzsz: target must be a real directory, not a symlink")
	}
	base := filepath.Base(path)
	if base == "" || base == "." || base == string(filepath.Separator) {
		return nil, errors.New("trzsz: directory has no basename")
	}
	var files []SendFile
	if err := appendDirectory(&files, path, 0, []string{base}); err != nil {
		return nil, err
	}
	return files, nil
}

func appendDirectory(files *[]SendFile, dirPath string, id int, rel []string) error {
	if len(*files) >= maxEntries {
		return errors.New("trzsz: too many directory entries")
	}
	info, err := os.Lstat(dirPath)
	if err != nil {
		return err
	}
	*files = append(*files, SendFile{
		Path: dirPath, Rel: rel, Dir: true, Mode: uint32(info.Mode().Perm()), ModTime: info.ModTime(), PathID: id,
	})
	children, err := os.ReadDir(dirPath)
	if err != nil {
		return err
	}
	for _, child := range children {
		cp := filepath.Join(dirPath, child.Name())
		cr := append(append([]string(nil), rel...), child.Name())
		cinfo, err := os.Lstat(cp)
		if err != nil {
			return err
		}
		switch {
		case cinfo.Mode()&os.ModeSymlink != 0:
			return fmt.Errorf("trzsz: refusing symbolic link %s", cp)
		case cinfo.IsDir():
			if err := appendDirectory(files, cp, id, cr); err != nil {
				return err
			}
		case cinfo.Mode().IsRegular():
			if len(*files) >= maxEntries {
				return errors.New("trzsz: too many directory entries")
			}
			*files = append(*files, SendFile{
				Path: cp, Rel: cr, Size: cinfo.Size(), Mode: uint32(cinfo.Mode().Perm()), ModTime: cinfo.ModTime(), PathID: id,
			})
		default:
			return fmt.Errorf("trzsz: refusing non-regular file %s", cp)
		}
	}
	return nil
}
