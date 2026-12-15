package zmodem

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

var (
	ErrCancelled     = errors.New("zmodem: transfer cancelled")
	ErrPeerCancelled = errors.New("zmodem: peer cancelled transfer")
	ErrTooManyErrors = errors.New("zmodem: too many damaged frames")
	ErrTimeout       = errors.New("zmodem: peer stopped responding")
)

const (
	maxBadRun   = 30
	maxTimeouts = 8
)

// FileInfo holds sanitized metadata for one file offered during transfer.
type FileInfo struct {
	Name    string
	Size    int64
	ModTime time.Time
	Mode    uint32
}

// Progress reports live state of an active ZMODEM transfer.
type Progress struct {
	Name    string
	Size    int64
	Done    int64
	Files   int
	Sending bool
	Rewinds uint64
}

// Engine defines the common terminal-driven ZMODEM transfer engine contract.
type Engine interface {
	Feed(data []byte)
	TakeOutput(dst []byte) []byte
	Finished() bool
	Settled() bool
	Err() error
	Progress() Progress
	Timeout()
	Abort(err error)
	Cancel()
	Close()
	Leftover() []byte
}

type base struct {
	p        parser
	out      []byte
	err      error
	finished bool
	settled  bool
	leftover []byte
	badRun   int
	detail   func(string)
}

func (b *base) SetDetail(fn func(string)) { b.detail = fn }

func (b *base) detailf(format string, args ...any) {
	if b.detail != nil {
		b.detail(fmt.Sprintf(format, args...))
	}
}

func (b *base) TakeOutput(dst []byte) []byte {
	dst = append(dst, b.out...)
	b.out = b.out[:0]
	if cap(b.out) > 1<<20 {
		b.out = nil
	}
	return dst
}

func (b *base) Finished() bool   { return b.finished }
func (b *base) Settled() bool    { return b.settled }
func (b *base) Err() error       { return b.err }
func (b *base) Leftover() []byte { return b.leftover }

func (b *base) fail(err error) {
	if !b.finished {
		b.detailf("stopped: %v", err)
		b.err = err
		b.finished, b.settled = true, true
	}
}

func (b *base) Abort(err error) { b.fail(err) }

func (b *base) bad() bool {
	b.badRun++
	if b.badRun > maxBadRun {
		b.out = append(b.out[:0], cancelSequence...)
		b.fail(ErrTooManyErrors)
		return false
	}
	return true
}

func cleanName(name string) string {
	if cut := strings.LastIndexAny(name, `/\`); cut >= 0 {
		name = name[cut+1:]
	}
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|' {
			return '_'
		}
		return r
	}, name)
	name = strings.Trim(name, " .")
	if len(name) > 200 {
		name = strings.ToValidUTF8(name[:200], "")
	}
	if name == "" || name == "." || name == ".." {
		return "download"
	}
	return name
}

func parseFileInfo(data []byte) FileInfo {
	name, rest, _ := strings.Cut(string(data), "\x00")
	rest, _, _ = strings.Cut(rest, "\x00")
	info := FileInfo{Name: cleanName(name), Size: -1}
	fields := strings.Fields(rest)
	if len(fields) > 0 {
		if size, err := strconv.ParseInt(fields[0], 10, 64); err == nil && size >= 0 {
			info.Size = size
		}
	}
	if len(fields) > 1 {
		if sec, err := strconv.ParseInt(fields[1], 8, 64); err == nil && sec > 0 && sec < 1<<40 {
			info.ModTime = time.Unix(sec, 0)
		}
	}
	if len(fields) > 2 {
		if mode, err := strconv.ParseUint(fields[2], 8, 32); err == nil {
			info.Mode = uint32(mode)
		}
	}
	return info
}

// Target opens destination files for a ZMODEM Receiver.
// Returning a writer implementing Commit() error causes Receiver to invoke Commit on ZEOF
// (for atomic temp-file publish) and Close only on abort/cancel.
type Target interface {
	Open(info FileInfo) (io.WriteCloser, error)
}

// ResumableTarget extends Target to allow resuming incomplete downloads from a non-zero offset.
type ResumableTarget interface {
	Target
	OpenAt(info FileInfo) (w io.WriteCloser, resumeOffset uint32, err error)
}

// DirTarget writes received files into a validated local directory (checked via os.Lstat
// to prevent symlink escape), staging into temporary files with atomic rename on Commit,
// and optionally preserving partial files for resume across interrupted transfers.
type DirTarget struct {
	Dir    string
	Resume bool
}

// Open implements Target by calling OpenAt and ignoring resume when using the legacy interface.
func (d DirTarget) Open(info FileInfo) (io.WriteCloser, error) {
	w, _, err := d.OpenAt(info)
	return w, err
}

// OpenAt opens a safe temporary staging file inside d.Dir and reports any existing
// resumable partial offset when d.Resume is true.
func (d DirTarget) OpenAt(info FileInfo) (io.WriteCloser, uint32, error) {
	dirInfo, err := os.Lstat(d.Dir)
	if err != nil {
		return nil, 0, err
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return nil, 0, errors.New("zmodem: target directory must be a real directory, not a symlink")
	}

	safeName := cleanName(info.Name)
	destPath := pickUniquePath(d.Dir, safeName)
	if lstat, err := os.Lstat(destPath); err == nil && lstat.Mode()&os.ModeSymlink != 0 {
		return nil, 0, errors.New("zmodem: refusing symlink destination path")
	}

	if d.Resume && info.Size > 0 {
		partPath := filepath.Join(d.Dir, ".arcssh-zmodem-"+safeName+".part")
		if pinfo, perr := os.Lstat(partPath); perr == nil {
			if pinfo.Mode()&os.ModeSymlink != 0 || !pinfo.Mode().IsRegular() {
				return nil, 0, errors.New("zmodem: partial staging path is not a regular file")
			}
			existing := pinfo.Size()
			if existing > 0 && existing < info.Size && existing <= 1<<32-1 {
				f, ferr := os.OpenFile(partPath, os.O_WRONLY|os.O_APPEND, 0o600)
				if ferr == nil {
					return &stagedFile{
						file:     f,
						tempPath: partPath,
						destPath: destPath,
						mode:     info.Mode,
						modTime:  info.ModTime,
						keepPart: true,
					}, uint32(existing), nil
				}
			}
		}
		f, ferr := os.OpenFile(partPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
		if ferr != nil {
			return nil, 0, ferr
		}
		return &stagedFile{
			file:     f,
			tempPath: partPath,
			destPath: destPath,
			mode:     info.Mode,
			modTime:  info.ModTime,
			keepPart: true,
		}, 0, nil
	}

	var nonce [4]byte
	_, _ = rand.Read(nonce[:])
	tmpPath := filepath.Join(d.Dir, fmt.Sprintf(".arcssh-zmodem-%s.tmp", hex.EncodeToString(nonce[:])))
	f, ferr := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if ferr != nil {
		return nil, 0, ferr
	}
	return &stagedFile{
		file:     f,
		tempPath: tmpPath,
		destPath: destPath,
		mode:     info.Mode,
		modTime:  info.ModTime,
	}, 0, nil
}

func pickUniquePath(dir, name string) string {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for i := 0; i < 1000; i++ {
		cand := name
		if i > 0 {
			cand = fmt.Sprintf("%s (%d)%s", stem, i, ext)
		}
		p := filepath.Join(dir, cand)
		if _, err := os.Lstat(p); errors.Is(err, os.ErrNotExist) {
			return p
		}
	}
	return filepath.Join(dir, name)
}

type stagedFile struct {
	file     *os.File
	tempPath string
	destPath string
	mode     uint32
	modTime  time.Time
	keepPart bool
	closed   bool
}

func (s *stagedFile) Write(p []byte) (int, error) { return s.file.Write(p) }

// Commit closes the staging file and atomically renames it to its final destination.
func (s *stagedFile) Commit() error {
	if s.closed {
		return nil
	}
	s.closed = true
	if err := s.file.Close(); err != nil {
		return err
	}
	// Re-check destination before rename so symlinks cannot be swapped in mid-transfer.
	if info, err := os.Lstat(s.destPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("zmodem: destination became a symbolic link")
		}
	}
	final := pickUniquePath(filepath.Dir(s.destPath), filepath.Base(s.destPath))
	if err := os.Rename(s.tempPath, final); err != nil {
		return err
	}
	if s.mode&0o777 != 0 {
		_ = os.Chmod(final, os.FileMode(s.mode&0o644|0o600))
	}
	if !s.modTime.IsZero() {
		_ = os.Chtimes(final, s.modTime, s.modTime)
	}
	return nil
}

// Close aborts an incomplete file, removing non-resumable temp files cleanly.
func (s *stagedFile) Close() error {
	if s.closed {
		return nil
	}
	s.closed = true
	err := s.file.Close()
	if !s.keepPart && s.tempPath != "" {
		_ = os.Remove(s.tempPath)
	}
	return err
}

type receiverState uint8

const (
	rIdle receiverState = iota
	rSINIT
	rFileInfo
	rData
	rResync
	rCommand
	rWaitOver
)

// Receiver implements the receiving side of ZMODEM.
type Receiver struct {
	base
	target           Target
	state            receiverState
	file             io.WriteCloser
	info             FileInfo
	position         uint32
	files            int
	wide             bool
	over             int
	skipBS           bool
	last             []byte
	timeouts         int
	trace            trace
	rejectedCommands int
}

// NewReceiver constructs a ZMODEM Receiver writing accepted files to target.
func NewReceiver(target Target) *Receiver {
	return &Receiver{target: target}
}

// RejectedCommands returns how many ZCOMMAND requests were safely declined.
func (r *Receiver) RejectedCommands() int { return r.rejectedCommands }

func (r *Receiver) Progress() Progress {
	p := Progress{Files: r.files}
	if r.file != nil {
		p.Name, p.Size, p.Done = r.info.Name, r.info.Size, int64(r.position)
	}
	return p
}

func (r *Receiver) reply(kind byte, args [4]byte) {
	pos := uint32(args[0]) | uint32(args[1])<<8 | uint32(args[2])<<16 | uint32(args[3])<<24
	r.detailf("tx %s %d", frameName(kind), pos)
	r.trace.tx(kind, pos)
	start := len(r.out)
	r.out = appendHexHeader(r.out, kind, args)
	r.last = append(r.last[:0], r.out[start:]...)
}

func (r *Receiver) sendRINIT() {
	r.reply(zRINIT, [4]byte{0, 0, 0, canFDX | canOVIO | canFC32})
}

func (r *Receiver) Trace() []string {
	return append(r.trace.lines(), "state: "+r.state.String()+", position "+strconv.FormatUint(uint64(r.position), 10)+
		", files received "+strconv.Itoa(r.files))
}

func (r *Receiver) Close() {
	if r.file != nil {
		_ = r.file.Close()
		r.file = nil
	}
}

func (r *Receiver) Cancel() {
	if r.finished {
		return
	}
	r.Close()
	r.out = append(r.out, cancelSequence...)
	r.fail(ErrCancelled)
}

func (r *Receiver) Feed(data []byte) {
	for i, b := range data {
		if r.finished {
			switch {
			case r.skipBS && (b == 8 || b == zdle):
			case r.state == rWaitOver && r.over == 2 && (b == '\r' || b == '\n' || b == 0x8d || b == 0x8a || b == xon):
			case r.state == rWaitOver && r.over > 0 && b == 'O':
				r.over--
				r.settled = r.over == 0
			default:
				r.skipBS, r.settled = false, true
				r.leftover = append(r.leftover, data[i:]...)
				return
			}
			continue
		}
		switch r.p.step(b) {
		case evHeader:
			r.badRun, r.timeouts = 0, 0
			r.trace.rx(r.p.hdr.kind, r.p.hdr.position)
			r.header(r.p.hdr)
		case evBadHeader:
			r.trace.add(traceEntry{kind: traceBad, note: "header"})
			if r.bad() {
				r.out = appendHexHeader(r.out, zNAK, [4]byte{})
			}
		case evData:
			r.badRun, r.timeouts = 0, 0
			r.subpacket()
		case evBadData:
			r.trace.add(traceEntry{kind: traceBad, note: "data"})
			if r.bad() {
				r.badData()
			}
		case evCancel:
			r.detailf("rx cancel")
			r.trace.note("rx cancel", 0)
			r.Close()
			r.skipBS = true
			r.fail(ErrPeerCancelled)
		}
	}
}

func (r *Receiver) Timeout() {
	if r.finished {
		return
	}
	r.timeouts++
	r.detailf("timeout %d state=%s position=%d", r.timeouts, r.state, r.position)
	r.trace.add(traceEntry{kind: traceTimeout, note: "in state: " + r.state.String()})
	if r.timeouts > maxTimeouts {
		r.Close()
		r.out = append(r.out, cancelSequence...)
		r.fail(ErrTimeout)
		return
	}
	switch {
	case r.file != nil:
		r.reply(zRPOS, positionBytes(r.position))
		r.state = rResync
		r.p.resyncData(r.wide)
	case len(r.last) > 0:
		r.out = append(r.out, r.last...)
	default:
		r.sendRINIT()
	}
}

func (r *Receiver) header(h header) {
	r.detailf("rx %s state=%s arg=%d", frameName(h.kind), r.state, h.position)
	switch h.kind {
	case zRQINIT:
		r.Close()
		r.state = rIdle
		r.sendRINIT()
	case zSINIT:
		r.state, r.wide = rSINIT, h.crc32
		r.p.wantData(h.crc32)
	case zFILE:
		r.Close()
		r.state, r.wide = rFileInfo, h.crc32
		r.p.wantData(h.crc32)
	case zDATA:
		if r.file == nil {
			r.reply(zRPOS, positionBytes(0))
			r.state = rResync
			r.p.wantData(h.crc32)
			return
		}
		if h.position != r.position {
			r.reply(zRPOS, positionBytes(r.position))
			r.state = rResync
			r.p.wantData(h.crc32)
			return
		}
		r.state, r.wide = rData, h.crc32
		r.p.wantData(h.crc32)
	case zEOF:
		if r.file != nil && h.position == r.position {
			var err error
			if staged, ok := r.file.(interface{ Commit() error }); ok {
				err = staged.Commit()
			} else {
				err = r.file.Close()
			}
			r.file = nil
			r.state = rIdle
			if err != nil {
				r.out = append(r.out, cancelSequence...)
				r.fail(fmt.Errorf("zmodem: finalizing %s: %w", r.info.Name, err))
				return
			}
			r.files++
			r.sendRINIT()
		}
	case zFIN:
		r.Close()
		r.reply(zFIN, [4]byte{})
		r.state, r.over, r.finished = rWaitOver, 2, true
	case zCOMMAND:
		// Safely reject remote command execution: absorb subpacket without executing and return ZCOMPL(1).
		r.rejectedCommands++
		r.trace.note("reject ZCOMMAND", 0)
		r.state = rCommand
		r.p.wantData(h.crc32)
	case zCHALLENGE:
		r.reply(zACK, h.flags)
	case zFREECNT:
		r.reply(zACK, positionBytes(0))
	case zNAK:
		if len(r.last) > 0 {
			r.out = append(r.out, r.last...)
		}
	case zABORT, zFERR, zCAN:
		r.Close()
		r.fail(ErrPeerCancelled)
	}
}

func (r *Receiver) subpacket() {
	p := &r.p
	switch r.state {
	case rSINIT:
		r.reply(zACK, positionBytes(1))
		r.state = rIdle
	case rFileInfo:
		r.state = rIdle
		info := parseFileInfo(p.data)
		if info.Size > 1<<32-1 {
			r.reply(zSKIP, [4]byte{})
			return
		}
		var (
			file   io.WriteCloser
			offset uint32
			err    error
		)
		if rt, ok := r.target.(ResumableTarget); ok {
			file, offset, err = rt.OpenAt(info)
		} else {
			file, err = r.target.Open(info)
		}
		switch {
		case err != nil:
			r.out = append(r.out, cancelSequence...)
			r.fail(err)
		case file == nil:
			r.reply(zSKIP, [4]byte{})
		default:
			r.file, r.info, r.position = file, info, offset
			r.reply(zRPOS, positionBytes(offset))
		}
	case rData:
		if len(p.data) > 0 {
			if _, err := r.file.Write(p.data); err != nil {
				r.Close()
				r.out = append(r.out, cancelSequence...)
				r.fail(fmt.Errorf("zmodem: writing %s: %w", r.info.Name, err))
				return
			}
			r.position += uint32(len(p.data))
		}
		switch p.end {
		case zcrcq:
			r.reply(zACK, positionBytes(r.position))
			p.resumeData()
		case zcrcg:
			p.resumeData()
		case zcrcw:
			r.reply(zACK, positionBytes(r.position))
			r.state = rIdle
		default:
			r.state = rIdle
		}
	case rResync:
		if p.end == zcrcg || p.end == zcrcq {
			p.resumeData()
		} else {
			r.state = rResync
		}
	case rCommand:
		r.reply(zCOMPL, [4]byte{1})
		r.state = rIdle
	}
}

func (r *Receiver) badData() {
	r.detailf("bad data state=%s position=%d", r.state, r.position)
	switch r.state {
	case rData:
		r.reply(zRPOS, positionBytes(r.position))
		r.state = rResync
	case rResync:
	default:
		r.out = appendHexHeader(r.out, zNAK, [4]byte{})
		r.state = rIdle
	}
}
