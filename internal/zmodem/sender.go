package zmodem

import (
	"errors"
	"fmt"
	"io"
	"strconv"
	"time"
)

// SendFile describes a local file to send over ZMODEM.
type SendFile struct {
	Name    string
	Size    int64
	ModTime time.Time
	Mode    uint32
	Source  io.ReaderAt
}

// SendOptions tunes subpacket block size and flow-control window size.
type SendOptions struct {
	BlockSize int
	Window    int
}

type senderState uint8

const (
	sWaitRINIT senderState = iota
	sWaitRPOS
	sData
	sWaitEOF
	sWaitFIN
)

var errShortFile = errors.New("zmodem: source file truncated during send")

// Sender implements the sending side of ZMODEM.
type Sender struct {
	base
	files   []SendFile
	options SendOptions

	state      senderState
	index      int
	wide       bool
	control    bool
	window     int
	trace      trace
	position   uint32
	rewinds    uint64
	waitAck    bool
	ackPos     uint32
	blocks     int
	resumeAt   uint32
	resumeHeld bool
	buf        []byte
	sent       int
	last       []byte
	skipBS     bool
	noiseN     int
	noiseBuf   [24]byte
	endTrailer int
	timeouts   int
}

// NewSender initializes a ZMODEM Sender awaiting ZRINIT from the receiver.
func NewSender(files []SendFile, options SendOptions) *Sender {
	if options.BlockSize <= 0 || options.BlockSize > 8192 {
		options.BlockSize = 1024
	}
	if options.Window < options.BlockSize {
		options.Window = 32 << 10
	}
	return &Sender{files: files, options: options, buf: make([]byte, options.BlockSize)}
}

func (s *Sender) Progress() Progress {
	p := Progress{Files: s.sent, Sending: true, Rewinds: s.rewinds}
	if s.index < len(s.files) && (s.state == sWaitRPOS || s.state == sData || s.state == sWaitEOF) {
		f := s.files[s.index]
		p.Name, p.Size, p.Done = f.Name, f.Size, int64(s.position)
	}
	return p
}

func (s *Sender) Close() {}

func (s *Sender) Trace() []string {
	lines := s.trace.lines()
	st := "state: " + s.state.String() + ", position " + strconv.FormatUint(uint64(s.position), 10) +
		", files sent " + strconv.Itoa(s.sent)
	if s.control {
		st += ", escaping control characters"
	}
	return append(lines, st)
}

func (s *Sender) Timeout() {
	if s.finished {
		return
	}
	s.flushNoise()
	s.timeouts++
	s.detailf("timeout %d state=%s position=%d waitAck=%v", s.timeouts, s.state, s.position, s.waitAck)
	s.trace.add(traceEntry{kind: traceTimeout, note: "in state: " + s.state.String()})
	if s.timeouts > maxTimeouts {
		s.out = append(s.out, cancelSequence...)
		s.fail(ErrTimeout)
		return
	}
	switch s.state {
	case sWaitRPOS, sWaitEOF, sWaitFIN:
		s.out = append(s.out, s.last...)
		s.trace.note("tx repeat", uint32(len(s.last)))
	case sData:
		if s.waitAck {
			s.trace.note("tx continue", s.position)
			s.waitAck = false
			s.fill()
		}
	}
}

func (s *Sender) Cancel() {
	if s.finished {
		return
	}
	s.out = append(s.out, cancelSequence...)
	s.trace.note("tx cancel", 0)
	s.fail(ErrCancelled)
}

func (s *Sender) Feed(data []byte) {
	s.resumeHeld = false
	for i, b := range data {
		if s.finished {
			switch {
			case s.skipBS && (b == 8 || b == zdle):
			case s.endTrailer > 0 && isHeaderEnd(b):
				s.endTrailer--
				s.settled = s.endTrailer == 0
			default:
				s.settled, s.skipBS, s.endTrailer = true, false, 0
				s.leftover = append(s.leftover, data[i:]...)
				return
			}
			continue
		}
		switch s.p.step(b) {
		case evHeader:
			s.flushNoise()
			s.badRun, s.timeouts = 0, 0
			s.trace.rx(s.p.hdr.kind, s.p.hdr.position)
			s.header(s.p.hdr)
		case evBadHeader, evBadData:
			s.flushNoise()
			s.detailf("bad frame")
			s.trace.add(traceEntry{kind: traceBad, note: "header"})
			s.bad()
		case evCancel:
			s.flushNoise()
			s.detailf("rx cancel")
			s.trace.note("rx cancel", 0)
			s.skipBS = true
			s.fail(ErrPeerCancelled)
		case evNone:
			s.noteNoise(b)
		}
	}
}

func (s *Sender) remember(start int) {
	s.last = append(s.last[:0], s.out[start:]...)
}

func (s *Sender) header(h header) {
	s.detailf("rx %s state=%s arg=%d", frameName(h.kind), s.state, h.position)
	switch h.kind {
	case zRINIT:
		switch s.state {
		case sWaitRINIT:
			s.wide = h.flags[3]&canFC32 != 0
			s.control = h.flags[3]&escCtl != 0
			s.window = s.options.Window
			if buf := int(h.flags[0]) | int(h.flags[1])<<8; buf > 0 {
				s.window = max(min(s.window, buf), s.options.BlockSize)
			}
			s.startFile()
		case sWaitRPOS:
			if s.index == 0 {
				s.out = append(s.out, s.last...)
			}
		case sWaitEOF:
			s.sent++
			s.index++
			s.startFile()
		}
	case zRPOS:
		if s.state != sWaitRPOS && s.state != sData && s.state != sWaitEOF {
			return
		}
		if size := s.files[s.index].Size; int64(h.position) > size {
			s.out = append(s.out, cancelSequence...)
			s.fail(fmt.Errorf("zmodem: receiver requested invalid offset %d beyond size %d", h.position, size))
			return
		}
		s.detailf("recv ZRPOS state=%s file=%d/%d arg=%d", s.state, s.index+1, len(s.files), h.position)
		if (s.state == sData || s.state == sWaitEOF) && s.resumeHeld && h.position == s.resumeAt {
			return
		}
		if s.state == sData || s.state == sWaitEOF {
			s.out = s.out[:0]
			if h.position < s.position {
				s.rewinds++
			}
		}
		s.resumeAt, s.resumeHeld = h.position, true
		s.position, s.waitAck, s.blocks = h.position, false, 0
		s.state = sData
		s.fill()
	case zACK:
		if s.state == sData && s.waitAck && h.position >= s.ackPos {
			s.waitAck, s.resumeHeld = false, false
			s.fill()
		}
	case zSKIP:
		if s.state == sWaitRPOS || s.state == sData {
			s.nextFile()
		}
	case zCRC:
		if s.index < len(s.files) {
			s.out = appendHexHeader(s.out, zCRC, positionBytes(s.fileCRC(h.position)))
		}
	case zFIN:
		if s.state == sWaitFIN {
			s.out = append(s.out, 'O', 'O')
			s.finished = true
			s.endTrailer, s.settled = 0, true
			if h.hex {
				s.endTrailer, s.settled = 2, false
			}
		}
	case zCHALLENGE:
		s.out = appendHexHeader(s.out, zACK, h.flags)
	case zNAK:
		switch s.state {
		case sWaitRPOS, sWaitEOF, sWaitFIN:
			s.out = append(s.out, s.last...)
		case sData:
			s.out = s.out[:0]
			s.waitAck = false
			s.resumeAt, s.resumeHeld = s.position, true
			s.fill()
		}
	case zABORT, zFERR, zCAN:
		s.fail(ErrPeerCancelled)
	}
}

func (s *Sender) startFile() {
	if s.index >= len(s.files) {
		start := len(s.out)
		s.out = appendHexHeader(s.out, zFIN, [4]byte{})
		s.trace.tx(zFIN, 0)
		s.remember(start)
		s.state = sWaitFIN
		return
	}
	s.position, s.waitAck, s.blocks = 0, false, 0
	s.resumeHeld = false
	s.sendFileHeader()
	s.state = sWaitRPOS
}

func (s *Sender) sendFileHeader() {
	f := s.files[s.index]
	rem := int64(0)
	for _, later := range s.files[s.index:] {
		rem += later.Size
	}
	mtime := int64(0)
	if !f.ModTime.IsZero() {
		mtime = f.ModTime.Unix()
	}
	name := cleanName(f.Name)
	s.detailf("send ZFILE file=%d/%d name=%q size=%d", s.index+1, len(s.files), name, f.Size)
	info := fmt.Sprintf("%s\x00%d %o %o 0 %d %d\x00", name, f.Size, mtime, f.Mode&0o7777|0o100000, len(s.files)-s.index, rem)
	start := len(s.out)
	s.out = appendBinaryHeader(s.out, zFILE, [4]byte{0, 0, 0, 1}, s.wide, s.control)
	s.out = appendSubpacket(s.out, []byte(info), zcrcw, s.wide, s.control)
	s.trace.tx(zFILE, uint32(s.index))
	s.remember(start)
}

func (s *Sender) nextFile() {
	s.index++
	s.position, s.waitAck = 0, false
	s.resumeHeld = false
	s.startFile()
}

func (s *Sender) fill() {
	f := s.files[s.index]
	ackEvery := max(s.window/s.options.BlockSize, 1)
	span := max(2048/s.options.BlockSize, 1)
	for s.state == sData && !s.waitAck {
		s.out = appendBinaryHeader(s.out, zDATA, positionBytes(s.position), s.wide, s.control)
		s.trace.tx(zDATA, s.position)
		for nblock := 0; nblock < span && s.state == sData && !s.waitAck; nblock++ {
			n := int64(s.options.BlockSize)
			if left := f.Size - int64(s.position); left < n {
				n = left
			}
			block := s.buf[:n]
			if n > 0 {
				rd, err := f.Source.ReadAt(block, int64(s.position))
				if int64(rd) < n {
					if err == nil || errors.Is(err, io.EOF) {
						err = errShortFile
					}
					s.out = append(s.out, cancelSequence...)
					s.fail(err)
					return
				}
			}
			last := int64(s.position)+n >= f.Size
			s.blocks++
			end := byte(zcrcg)
			switch {
			case last:
				end = zcrce
			case s.blocks%ackEvery == 0:
				end = zcrcw
			case nblock == span-1:
				end = zcrce
			}
			s.out = appendSubpacket(s.out, block, end, s.wide, s.control)
			s.position += uint32(n)
			if end != zcrcg {
				s.trace.txData(end, s.position)
			}
			switch end {
			case zcrcw:
				s.waitAck, s.ackPos = true, s.position
			case zcrce:
				if last {
					start := len(s.out)
					s.out = appendBinaryHeader(s.out, zEOF, positionBytes(s.position), s.wide, s.control)
					s.trace.tx(zEOF, s.position)
					s.remember(start)
					s.state = sWaitEOF
					return
				}
			}
		}
	}
}

func (s *Sender) fileCRC(length uint32) uint32 {
	f := s.files[s.index]
	total := f.Size
	if length > 0 && int64(length) < total {
		total = int64(length)
	}
	var crc uint32
	buf := make([]byte, min(total, 8192))
	for off := int64(0); off < total; {
		want := min(total-off, int64(len(buf)))
		n, err := f.Source.ReadAt(buf[:want], off)
		if n > 0 {
			crc = crc32Update(crc, buf[:n])
			off += int64(n)
		}
		if int64(n) < want || err != nil {
			break
		}
	}
	return crc
}

func (s *Sender) noteNoise(b byte) {
	if b >= ' ' && b <= '~' || b == '\r' || b == '\n' {
		if s.noiseN < len(s.noiseBuf) {
			s.noiseBuf[s.noiseN] = b
			s.noiseN++
		}
	}
}

func (s *Sender) flushNoise() {
	if s.noiseN > 0 {
		s.detailf("peer output: %q", string(s.noiseBuf[:s.noiseN]))
		s.noiseN = 0
	}
}
