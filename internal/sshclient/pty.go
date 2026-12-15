package sshclient

import (
	"arcssh/internal/charset"
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/x11fwd"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/transform"
)

const (
	// DefaultPTYBufferSize bounds in-flight PTY output per shell at 512 KiB so
	// fast remote streams backpressure SSH instead of growing memory unboundedly.
	DefaultPTYBufferSize   = 512 * 1024
	initialPTYBufferSize   = 16 * 1024
	defaultShrinkIdleDelay = 2 * time.Second
	shrinkLowWaterDrains   = 4

	defaultPTYCols = 80
	defaultPTYRows = 24
	cwdDebounce    = 40 * time.Millisecond
)

var ErrInputEncoding = errors.New("terminal input cannot be represented in GBK")

// PTYDimensions specifies terminal cell counts and optional device pixel sizes.
// Zero PixelWidth/PixelHeight keeps the legacy cols*8 / rows*8 pixel fallback
// for compatibility with ssh.Session.RequestPty/WindowChange defaults.
type PTYDimensions struct {
	Cols        int
	Rows        int
	PixelWidth  int
	PixelHeight int
}

// ShellStreamMeta describes the active shell stream passed to Output/Input wrappers.
type ShellStreamMeta struct {
	SessionID    string
	ShellID      string
	HostID       string
	HostName     string
	Encoding     string
	TermType     string
	IsWindows    bool
	RawInput     io.Writer
	EncodedInput io.Writer
	OnNotify     func(event string, payload any)
}

// ShellOutputWrapper wraps downstream PTY output before ring buffering (e.g.
// for Wave 2 autofill line scanning or Zmodem/trzsz protocol sniffing).
type ShellOutputWrapper func(next io.Writer, meta ShellStreamMeta) io.WriteCloser

// ShellInputWrapper wraps user input before forwarding to the remote PTY stdin
// (e.g. for Wave 2 input taint tracking or file-transfer stream interception).
type ShellInputWrapper func(next io.Writer, meta ShellStreamMeta) io.WriteCloser

// EncodingCodecFactory provides Wave 2 charset codecs without coupling sshclient
// directly to internal/charset before it lands on main.
type EncodingCodecFactory func(encoding string) (decodeOutput transform.Transformer, encodeInput transform.Transformer, ok bool)

// ShellHooks reserves clean extension points for Wave 2 integrations
// (charset, trzsz/Zmodem, autofill) without introducing build-time dependencies.
type ShellHooks struct {
	WrapRawOutput []ShellOutputWrapper
	WrapRawInput  []ShellInputWrapper
	WrapOutput    []ShellOutputWrapper
	WrapInput     []ShellInputWrapper
	CodecFactory  EncodingCodecFactory
	OnNotify      func(event string, payload any)
}

type ptyRequestMsg struct {
	Term     string
	Columns  uint32
	Rows     uint32
	Width    uint32
	Height   uint32
	Modelist string
}

type ptyWindowChangeMsg struct {
	Columns uint32
	Rows    uint32
	Width   uint32
	Height  uint32
}

func encodeTerminalModes(modes ssh.TerminalModes) []byte {
	keys := make([]int, 0, len(modes))
	for k := range modes {
		keys = append(keys, int(k))
	}
	// Deterministic ordering keeps tests and packet inspection reproducible.
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
	encoded := make([]byte, 0, len(keys)*5+1)
	for _, k := range keys {
		encoded = append(encoded, ssh.Marshal(&struct {
			Key byte
			Val uint32
		}{byte(k), modes[byte(k)]})...)
	}
	return append(encoded, 0) // TTY_OP_END
}

func effectivePixelSize(dim PTYDimensions) (uint32, uint32) {
	cols, rows := normalizePTYSize(dim.Cols, dim.Rows)
	pw, ph := dim.PixelWidth, dim.PixelHeight
	if pw <= 0 {
		pw = cols * 8
	}
	if ph <= 0 {
		ph = rows * 8
	}
	return uint32(pw), uint32(ph)
}

func requestPty(session *ssh.Session, term string, dim PTYDimensions, modes ssh.TerminalModes) error {
	cols, rows := normalizePTYSize(dim.Cols, dim.Rows)
	pw, ph := effectivePixelSize(dim)
	ok, err := session.SendRequest("pty-req", true, ssh.Marshal(&ptyRequestMsg{
		Term:     term,
		Columns:  uint32(cols),
		Rows:     uint32(rows),
		Width:    pw,
		Height:   ph,
		Modelist: string(encodeTerminalModes(modes)),
	}))
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("ssh: pty-req failed")
	}
	return nil
}

func windowChange(session *ssh.Session, dim PTYDimensions) error {
	cols, rows := normalizePTYSize(dim.Cols, dim.Rows)
	pw, ph := effectivePixelSize(dim)
	_, err := session.SendRequest("window-change", false, ssh.Marshal(&ptyWindowChangeMsg{
		Columns: uint32(cols),
		Rows:    uint32(rows),
		Width:   pw,
		Height:  ph,
	}))
	return err
}

type charsetDecodeWriter struct {
	mu      sync.Mutex
	next    io.Writer
	decoder *charset.Decoder
	buf     []byte
	closed  bool
}

func newCharsetDecodeWriter(next io.Writer, encoding string) *charsetDecodeWriter {
	return &charsetDecodeWriter{
		next:    next,
		decoder: charset.NewDecoder(encoding),
	}
}

func (w *charsetDecodeWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return 0, io.ErrClosedPipe
	}
	w.buf = w.decoder.Append(w.buf[:0], p)
	if len(w.buf) > 0 {
		if _, err := w.next.Write(w.buf); err != nil {
			return 0, err
		}
	}
	return len(p), nil
}

func (w *charsetDecodeWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil
	}
	w.closed = true
	w.buf = w.decoder.Flush(w.buf[:0])
	if len(w.buf) > 0 {
		_, err := w.next.Write(w.buf)
		return err
	}
	return nil
}

type charsetEncodeWriter struct {
	mu       sync.Mutex
	next     io.Writer
	encoding string
}

func newCharsetEncodeWriter(next io.Writer, encoding string) *charsetEncodeWriter {
	return &charsetEncodeWriter{
		next:     next,
		encoding: encoding,
	}
}

func (w *charsetEncodeWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	encoded := charset.EncodeInput(p, w.encoding)
	if len(encoded) == 0 {
		return len(p), nil
	}
	n, err := w.next.Write(encoded)
	if err != nil {
		return 0, err
	}
	if n != len(encoded) {
		return 0, io.ErrShortWrite
	}
	return len(p), nil
}

type syncWriter struct {
	mu   sync.Mutex
	next io.Writer
}

func (w *syncWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.next.Write(p)
}

func (w *syncWriter) Close() error {
	if c, ok := w.next.(io.Closer); ok {
		return c.Close()
	}
	return nil
}

type encodedInput struct {
	mu     sync.Mutex
	writer io.Writer
	enc    transform.Transformer
	buf    []byte
}

func newEncodedInput(w io.Writer, enc transform.Transformer) *encodedInput {
	return &encodedInput{
		writer: w,
		enc:    enc,
		buf:    make([]byte, 256),
	}
}

func (w *encodedInput) Write(input []byte) (int, error) {
	if len(input) == 0 {
		return 0, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if cap(w.buf) < len(input) {
		w.buf = make([]byte, len(input))
	} else {
		w.buf = w.buf[:cap(w.buf)]
	}
	var nDst int
	for {
		w.enc.Reset()
		var err error
		nDst, _, err = w.enc.Transform(w.buf, input, true)
		if errors.Is(err, transform.ErrShortDst) {
			w.buf = make([]byte, len(w.buf)*2)
			continue
		}
		if err != nil {
			return 0, fmt.Errorf("%w: %v", ErrInputEncoding, err)
		}
		break
	}
	if n, err := w.writer.Write(w.buf[:nDst]); err != nil {
		return 0, err
	} else if n != nDst {
		return 0, io.ErrShortWrite
	}
	return len(input), nil
}

type gbkInput struct {
	mu     sync.Mutex
	writer io.Writer
	enc    transform.Transformer
	buf    []byte
}

func newGBKInput(w io.Writer) *gbkInput {
	return &gbkInput{
		writer: w,
		enc:    simplifiedchinese.GBK.NewEncoder(),
		buf:    make([]byte, 256),
	}
}

func (w *gbkInput) Write(input []byte) (int, error) {
	if len(input) == 0 {
		return 0, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if cap(w.buf) < len(input) {
		w.buf = make([]byte, len(input))
	} else {
		w.buf = w.buf[:cap(w.buf)]
	}
	var nDst int
	for {
		w.enc.Reset()
		var err error
		nDst, _, err = w.enc.Transform(w.buf, input, true)
		if errors.Is(err, transform.ErrShortDst) {
			w.buf = make([]byte, len(w.buf)*2)
			continue
		}
		if err != nil {
			return 0, fmt.Errorf("%w: %v", ErrInputEncoding, err)
		}
		break
	}
	if n, err := w.writer.Write(w.buf[:nDst]); err != nil {
		return 0, err
	} else if n != nDst {
		return 0, io.ErrShortWrite
	}
	return len(input), nil
}

// OutputBuffer is an elastic ring buffer decoupling SSH PTY reads from
// WebSocket writes with clean cancellation and zero leaked goroutines.
// It starts at 16 KiB (or capacity if smaller), doubles on saturation up to
// capacity, and shrinks back to 16 KiB when drained and idle or oversized.
type OutputBuffer struct {
	mu              sync.Mutex
	buf             []byte
	head            int
	size            int
	initCap         int
	maxCap          int
	maxUsedInWindow int
	smallDrains     int
	activitySeq     uint64
	shrinkGen       uint64
	shrinkDelay     time.Duration
	shrinkTimer     *time.Timer
	writeClosed     bool
	writeErr        error
	readClosed      bool
	readReady       chan struct{}
	writeReady      chan struct{}
	writeDoneCh     chan struct{}
	closedCh        chan struct{}
}

func NewOutputBuffer(capacity int) *OutputBuffer {
	if capacity <= 0 {
		capacity = DefaultPTYBufferSize
	}
	initCap := min(capacity, initialPTYBufferSize)
	return &OutputBuffer{
		buf:         make([]byte, initCap),
		initCap:     initCap,
		maxCap:      capacity,
		shrinkDelay: defaultShrinkIdleDelay,
		readReady:   make(chan struct{}, 1),
		writeReady:  make(chan struct{}, 1),
		writeDoneCh: make(chan struct{}),
		closedCh:    make(chan struct{}),
	}
}

// Cap returns the current allocated backing capacity of the ring buffer.
func (b *OutputBuffer) Cap() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.buf)
}

func (b *OutputBuffer) growLocked() {
	curCap := len(b.buf)
	if curCap >= b.maxCap {
		return
	}
	nextCap := min(curCap*2, b.maxCap)
	if nextCap <= curCap {
		return
	}
	next := make([]byte, nextCap)
	if b.size > 0 {
		first := min(b.size, curCap-b.head)
		copy(next[:first], b.buf[b.head:b.head+first])
		if first < b.size {
			copy(next[first:b.size], b.buf[0:b.size-first])
		}
	}
	b.buf = next
	b.head = 0
	b.smallDrains = 0
	if b.shrinkTimer != nil {
		b.shrinkTimer.Stop()
	}
}

func (b *OutputBuffer) shrinkLocked() {
	if b.readClosed || b.size > 0 || len(b.buf) <= b.initCap {
		return
	}
	b.buf = make([]byte, b.initCap)
	b.head = 0
	b.maxUsedInWindow = 0
	b.smallDrains = 0
	if b.shrinkTimer != nil {
		b.shrinkTimer.Stop()
	}
}

func (b *OutputBuffer) scheduleShrinkLocked() {
	if b.shrinkDelay <= 0 || b.readClosed || b.size > 0 || len(b.buf) <= b.initCap {
		return
	}
	b.activitySeq++
	b.shrinkGen = b.activitySeq
	if b.shrinkTimer != nil {
		b.shrinkTimer.Reset(b.shrinkDelay)
		return
	}
	b.shrinkTimer = time.AfterFunc(b.shrinkDelay, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.activitySeq == b.shrinkGen {
			b.shrinkLocked()
		}
	})
}

func signalChan(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (b *OutputBuffer) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	written := 0
	for written < len(p) {
		b.mu.Lock()
		if b.readClosed || b.writeClosed {
			b.mu.Unlock()
			return written, io.ErrClosedPipe
		}
		b.activitySeq++
		if b.shrinkTimer != nil {
			b.shrinkTimer.Stop()
		}
		space := len(b.buf) - b.size
		if space == 0 && len(b.buf) < b.maxCap {
			b.growLocked()
			space = len(b.buf) - b.size
		}
		if space > 0 {
			n := min(len(p)-written, space)
			tail := (b.head + b.size) % len(b.buf)
			first := min(n, len(b.buf)-tail)
			copy(b.buf[tail:tail+first], p[written:written+first])
			if first < n {
				copy(b.buf[0:n-first], p[written+first:written+n])
			}
			b.size += n
			if b.size > b.maxUsedInWindow {
				b.maxUsedInWindow = b.size
			}
			if b.size > len(b.buf)/2 {
				b.smallDrains = 0
			}
			written += n
			signalChan(b.readReady)
			b.mu.Unlock()
			continue
		}
		b.mu.Unlock()
		select {
		case <-b.writeReady:
		case <-b.closedCh:
			return written, io.ErrClosedPipe
		case <-b.writeDoneCh:
			return written, io.ErrClosedPipe
		}
	}
	return written, nil
}

func (b *OutputBuffer) drainLocked(dst []byte) int {
	n := min(len(dst), b.size)
	first := min(n, len(b.buf)-b.head)
	copy(dst[:first], b.buf[b.head:b.head+first])
	if first < n {
		copy(dst[first:n], b.buf[0:n-first])
	}
	b.size -= n
	if b.size == 0 {
		b.head = 0
		if len(b.buf) > b.initCap {
			if b.maxUsedInWindow <= len(b.buf)/4 {
				b.smallDrains++
			} else {
				b.smallDrains = 0
			}
			b.maxUsedInWindow = 0
			if b.smallDrains >= shrinkLowWaterDrains || (len(b.buf) >= b.initCap*16 && b.smallDrains >= 2) {
				b.shrinkLocked()
			} else {
				b.scheduleShrinkLocked()
			}
		} else {
			b.maxUsedInWindow = 0
			b.smallDrains = 0
		}
	} else {
		b.head = (b.head + n) % len(b.buf)
	}
	signalChan(b.writeReady)
	return n
}

func (b *OutputBuffer) closedErrLocked() error {
	if b.readClosed {
		return io.ErrClosedPipe
	}
	if b.writeClosed {
		if b.writeErr != nil {
			return b.writeErr
		}
		return io.EOF
	}
	return nil
}

// Read blocks until at least one byte is available or the buffer is closed.
func (b *OutputBuffer) Read(dst []byte) (int, error) {
	if len(dst) == 0 {
		return 0, nil
	}
	for {
		b.mu.Lock()
		if b.size > 0 {
			n := b.drainLocked(dst)
			b.mu.Unlock()
			return n, nil
		}
		if err := b.closedErrLocked(); err != nil {
			b.mu.Unlock()
			return 0, err
		}
		b.mu.Unlock()
		select {
		case <-b.readReady:
		case <-b.writeDoneCh:
		case <-b.closedCh:
		}
	}
}

// TryRead copies immediately available bytes without blocking.
func (b *OutputBuffer) TryRead(dst []byte) (int, error) {
	if len(dst) == 0 {
		return 0, nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.size > 0 {
		return b.drainLocked(dst), nil
	}
	return 0, b.closedErrLocked()
}

// ReadWait waits for buffered bytes, buffer closure, or deadline expiration.
// Returning (0, nil) signals that wait expired without new data.
func (b *OutputBuffer) ReadWait(dst []byte, wait <-chan time.Time) (int, error) {
	if len(dst) == 0 {
		return 0, nil
	}
	for {
		b.mu.Lock()
		if b.size > 0 {
			n := b.drainLocked(dst)
			b.mu.Unlock()
			return n, nil
		}
		if err := b.closedErrLocked(); err != nil {
			b.mu.Unlock()
			return 0, err
		}
		b.mu.Unlock()
		select {
		case <-b.readReady:
		case <-b.writeDoneCh:
		case <-b.closedCh:
		case <-wait:
			return 0, nil
		}
	}
}

// CloseWrite marks the producer finished while letting consumers drain unread bytes.
func (b *OutputBuffer) CloseWrite(err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.writeClosed {
		return
	}
	b.writeClosed = true
	b.writeErr = err
	close(b.writeDoneCh)
}

// Close immediately unblocks all waiting readers and writers.
func (b *OutputBuffer) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.readClosed {
		return nil
	}
	b.readClosed = true
	b.activitySeq++
	if b.shrinkTimer != nil {
		b.shrinkTimer.Stop()
		b.shrinkTimer = nil
	}
	b.buf = nil
	b.size = 0
	b.head = 0
	close(b.closedCh)
	return nil
}

type Shell struct {
	Info         model.ShellInfo
	remote       *ssh.Session
	Input        io.Writer
	Output       *OutputBuffer
	outPipe      *ptyOutput
	ctx          context.Context
	cancel       context.CancelFunc
	once         sync.Once
	done         chan struct{}
	ready        chan struct{}
	readyDone    atomic.Bool
	exitCode     int
	exitReason   string
	mu           sync.Mutex
	attached     bool
	isWindows    bool
	cwd          string
	prevCwd      string
	homeDir      string
	x11          *x11fwd.Grant
	x11Err       error
	extraClosers []io.Closer
	extrasOnce   sync.Once
}

func (s *Shell) setCwd(next string) bool {
	next = monitor.NormalizeRemotePath(next)
	if next == "" || !strings.HasPrefix(next, "/") {
		return false
	}
	s.mu.Lock()
	if s.cwd == next {
		s.mu.Unlock()
		return false
	}
	if s.cwd != "" {
		s.prevCwd = s.cwd
	}
	s.cwd = next
	s.Info.Cwd = next
	out := s.outPipe
	s.mu.Unlock()
	if out != nil {
		out.tracker.onCwdConfirmed(next)
	}
	return true
}

func (s *Shell) setHomeDir(home string) bool {
	home = monitor.NormalizeRemotePath(home)
	if home == "" || !strings.HasPrefix(home, "/") {
		return false
	}
	s.mu.Lock()
	s.homeDir = home
	out := s.outPipe
	s.mu.Unlock()

	suppressInitial := out != nil && out.tracker.hasActiveNonHomeTransition(home)
	assignedInitial := false
	if !suppressInitial {
		s.mu.Lock()
		if s.cwd == "" {
			s.cwd = home
			s.Info.Cwd = home
			assignedInitial = true
		}
		s.mu.Unlock()
	}
	if out != nil {
		out.tracker.onHomeDirReady(home)
	}
	return assignedInitial
}

func (s *Shell) cwdState() (cwd, prevCwd, homeDir string) {
	s.mu.Lock()
	cwd, prevCwd, homeDir = s.cwd, s.prevCwd, s.homeDir
	s.mu.Unlock()
	return cwd, prevCwd, homeDir
}

func normalizePTYSize(cols, rows int) (int, int) {
	if cols < 1 || cols > 65535 {
		cols = defaultPTYCols
	}
	if rows < 1 || rows > 65535 {
		rows = defaultPTYRows
	}
	return cols, rows
}

func (s *Session) OpenShell() (model.ShellInfo, error) {
	return s.OpenShellWithSize(defaultPTYCols, defaultPTYRows)
}

func (s *Session) OpenShellWithSize(cols, rows int) (model.ShellInfo, error) {
	return s.OpenShellWithDimensions(PTYDimensions{Cols: cols, Rows: rows})
}

func (s *Session) OpenShellWithDimensions(dim PTYDimensions) (model.ShellInfo, error) {
	return s.openShell(dim, "", nil)
}

// OpenShellWithInit opens a new interactive PTY shell with an optional tab title
// and extra initial commands executed after the host defaults.
func (s *Session) OpenShellWithInit(dim PTYDimensions, title string, initCommands []string) (model.ShellInfo, error) {
	return s.openShell(dim, title, initCommands)
}

func (s *Session) openShell(dim PTYDimensions, customTitle string, extraInitCommands []string) (model.ShellInfo, error) {
	cols, rows := normalizePTYSize(dim.Cols, dim.Rows)
	dim.Cols, dim.Rows = cols, rows
	ctx, done, err := s.Work()
	if err != nil {
		return model.ShellInfo{}, err
	}
	defer done()
	remote, err := s.conn.Client.NewSession()
	if err != nil {
		return model.ShellInfo{}, err
	}
	stopSetup := context.AfterFunc(ctx, func() { remote.Close() })
	defer stopSetup()
	stdin, err := remote.StdinPipe()
	if err != nil {
		remote.Close()
		return model.ShellInfo{}, err
	}
	outBuf := NewOutputBuffer(DefaultPTYBufferSize)
	shellCtx, cancel := context.WithCancel(context.Background())
	shellID := uuid.NewString()
	shellInfo := s.shellInfo(s.info.SessionID, shellID, time.Now().UnixMilli())
	if strings.TrimSpace(customTitle) != "" {
		shellInfo.Title = strings.TrimSpace(customTitle)
	}
	s.mu.Lock()
	isWin := (s.conn != nil && !s.conn.InteractiveOnlySession() && monitor.IsWindowsServer(s.conn.Client)) ||
		strings.Contains(strings.ToLower(s.info.OSName), "windows")
	hooks := s.hooks
	s.mu.Unlock()

	shell := &Shell{
		Info:      shellInfo,
		remote:    remote,
		Input:     stdin,
		Output:    outBuf,
		ctx:       shellCtx,
		cancel:    cancel,
		done:      make(chan struct{}),
		ready:     make(chan struct{}),
		isWindows: isWin,
	}
	var logSink SessionLogSink
	if s.logSinkFactory != nil {
		logSink = s.logSinkFactory(s.info.HostID, s.info.HostName, s.info.SessionID, s.knownSecrets)
	}
	out := &ptyOutput{
		shell:     shell,
		sessionID: s.info.SessionID,
		shellID:   shellID,
		cwdDelay:  cwdDebounce,
		logSink:   logSink,
		onCwd: func(sessionID, shellID, cwd string) {
			s.emitCwd(shellID, cwd)
		},
	}
	out.tracker.shell = shell
	out.tracker.verifyDir = s.verifyRemoteDir
	shell.outPipe = out

	normEnc, validEnc := charset.Normalize(s.prefs.Encoding)
	if !validEnc {
		normEnc = charset.UTF8
	}

	var decodeOut, encodeIn transform.Transformer
	if hooks.CodecFactory != nil {
		if dec, enc, ok := hooks.CodecFactory(s.prefs.Encoding); ok {
			decodeOut, encodeIn = dec, enc
		}
	}

	meta := ShellStreamMeta{
		SessionID: s.info.SessionID,
		ShellID:   shellID,
		HostID:    s.info.HostID,
		HostName:  s.info.HostName,
		Encoding:  normEnc,
		TermType:  s.prefs.TermType,
		IsWindows: isWin,
		RawInput:  stdin,
		OnNotify:  hooks.OnNotify,
	}

	var rawInput io.Writer = &syncWriter{next: stdin}
	meta.RawInput = rawInput
	for _, wrap := range hooks.WrapRawInput {
		if wrap == nil {
			continue
		}
		if wrapped := wrap(rawInput, meta); wrapped != nil {
			shell.extraClosers = append(shell.extraClosers, wrapped)
			rawInput = wrapped
		}
	}

	var baseInput io.Writer = rawInput
	if encodeIn != nil {
		baseInput = newEncodedInput(rawInput, encodeIn)
	} else if normEnc == "GBK" {
		baseInput = newGBKInput(rawInput)
	} else if normEnc != charset.UTF8 {
		baseInput = newCharsetEncodeWriter(rawInput, normEnc)
	}
	meta.EncodedInput = baseInput

	var termOutput io.Writer = &syncWriter{next: out}
	for _, wrap := range hooks.WrapOutput {
		if wrap == nil {
			continue
		}
		if wrapped := wrap(termOutput, meta); wrapped != nil {
			shell.extraClosers = append(shell.extraClosers, wrapped)
			termOutput = wrapped
		}
	}

	var textOutputs []io.Closer
	var stdoutTarget io.Writer = termOutput
	var stderrTarget io.Writer = termOutput
	if decodeOut != nil {
		stdOut := transform.NewWriter(termOutput, decodeOut)
		stdErr := transform.NewWriter(termOutput, decodeOut)
		stdoutTarget, stderrTarget = stdOut, stdErr
		textOutputs = []io.Closer{stdOut, stdErr}
	} else if normEnc != charset.UTF8 {
		stdOut := newCharsetDecodeWriter(termOutput, normEnc)
		stdErr := newCharsetDecodeWriter(termOutput, normEnc)
		stdoutTarget, stderrTarget = stdOut, stdErr
		textOutputs = []io.Closer{stdOut, stdErr}
	}

	for _, wrap := range hooks.WrapRawOutput {
		if wrap == nil {
			continue
		}
		if wrapped := wrap(stdoutTarget, meta); wrapped != nil {
			shell.extraClosers = append(shell.extraClosers, wrapped)
			stdoutTarget = wrapped
		}
	}
	remote.Stdout, remote.Stderr = stdoutTarget, stderrTarget

	var shellInput io.Writer = newTrackedInput(baseInput, &out.tracker)
	for _, wrap := range hooks.WrapInput {
		if wrap == nil {
			continue
		}
		if wrapped := wrap(shellInput, meta); wrapped != nil {
			shell.extraClosers = append(shell.extraClosers, wrapped)
			shellInput = wrapped
		}
	}
	shell.Input = shellInput

	interactiveOnly := s.conn != nil && s.conn.InteractiveOnlySession()
	// Forward system SSH Agent when enabled on the host connection (best-effort).
	if s.conn != nil && s.conn.forwardAgent && s.conn.agentClient != nil && !interactiveOnly {
		s.conn.forwardAgentOnce.Do(func() {
			_ = agent.ForwardToAgent(s.conn.Client, s.conn.agentClient)
		})
		_ = agent.RequestAgentForwarding(remote)
	}
	if s.conn != nil && s.conn.hostCfg.X11Forwarding && !interactiveOnly {
		grant, x11Err := s.conn.requestX11(remote, x11fwd.CurrentEnviron())
		if x11Err != nil {
			shell.x11Err = x11Err
			if hooks.OnNotify != nil {
				hooks.OnNotify("session:warning", map[string]any{
					"sessionId": s.info.SessionID,
					"shellId":   shellID,
					"source":    "x11",
					"message":   x11Err.Error(),
				})
			}
		} else {
			shell.x11 = grant
		}
	}
	// Single-channel bastions and network appliances may drop the session on Setenv.
	if !interactiveOnly && (s.conn == nil || (!DeviceBanner(s.conn.ServerVersion()) && !singleChannelBanner(s.conn.ServerVersion()))) {
		_ = remote.Setenv("COLORTERM", "truecolor")
	}
	if err := requestPty(remote, s.prefs.TermType, dim, ssh.TerminalModes{ssh.ECHO: 1, ssh.TTY_OP_ISPEED: 38400, ssh.TTY_OP_OSPEED: 38400}); err != nil {
		shell.Close()
		return model.ShellInfo{}, fmt.Errorf("request PTY: %w", err)
	}
	if err := remote.Shell(); err != nil {
		shell.Close()
		return model.ShellInfo{}, fmt.Errorf("start shell: %w", err)
	}
	if s.conn != nil {
		s.conn.hasShell.Store(true)
	}
	s.mu.Lock()
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		shell.Close()
		return model.ShellInfo{}, err
	}
	initHome := s.homeDir
	if initHome == "" {
		initHome = s.info.InitialCwd
	}
	shell.mu.Lock()
	if initHome != "" {
		if shell.homeDir == "" {
			shell.homeDir = initHome
		}
		if shell.cwd == "" {
			shell.cwd = initHome
			shell.Info.Cwd = initHome
		}
	}
	shellInfoSnap := shell.Info
	defaultDir := strings.TrimSpace(s.prefs.DefaultRemoteDir)
	shell.mu.Unlock()
	s.shells[shell.Info.ShellID] = shell
	s.wg.Add(2)
	s.mu.Unlock()
	if initHome != "" {
		out.tracker.rememberDir(initHome)
	}
	if defaultDir != "" {
		out.tracker.prepareDefaultRemoteDir(defaultDir, initHome)
	}
	if shellInfoSnap.Cwd != "" {
		out.emitInitialCwd(shellInfoSnap.Cwd)
	}
	go func() {
		defer s.wg.Done()
		shell.wait(textOutputs)
		s.mu.Lock()
		delete(s.shells, shell.Info.ShellID)
		s.mu.Unlock()
		close(shell.done)
		shell.Output.CloseWrite(nil)
		out.close()
	}()
	go func() {
		defer s.wg.Done()
		defer func() {
			shell.readyDone.Store(true)
			close(shell.ready)
		}()
		if err := shell.initializeWithCommands(s.prefs, extraInitCommands); err != nil && shell.ctx.Err() == nil {
			shell.Output.CloseWrite(fmt.Errorf("initialize shell: %w", err))
			shell.remote.Close()
		}
	}()
	return shellInfoSnap, nil
}

func (s *Shell) initialize(prefs model.HostPrefs) error {
	return s.initializeWithCommands(prefs, nil)
}

func (s *Shell) initializeWithCommands(prefs model.HostPrefs, extraInitCommands []string) error {
	if dir := strings.TrimSpace(prefs.DefaultRemoteDir); dir != "" {
		if s.isWindows || isWindowsDrivePath(dir) {
			winDir := strings.ReplaceAll(toWindowsNativePath(dir), `"`, "")
			if _, err := io.WriteString(s.Input, `cd "`+winDir+`"`+"\r"); err != nil {
				return err
			}
		} else {
			quoted := "'" + strings.ReplaceAll(dir, "'", "'\"'\"'") + "'"
			if _, err := io.WriteString(s.Input, "cd -- "+quoted+"\r"); err != nil {
				return err
			}
		}
		if s.outPipe != nil {
			s.outPipe.tracker.markDefaultRemoteDirApplied(dir)
		}
	}
	for _, command := range prefs.InitCommands {
		if _, err := io.WriteString(s.Input, command+"\r"); err != nil {
			return err
		}
	}
	for _, command := range extraInitCommands {
		if strings.TrimSpace(command) == "" {
			continue
		}
		if _, err := io.WriteString(s.Input, command+"\r"); err != nil {
			return err
		}
	}
	return nil
}

func (s *Shell) closeExtras() {
	s.extrasOnce.Do(func() {
		for i := len(s.extraClosers) - 1; i >= 0; i-- {
			if c := s.extraClosers[i]; c != nil {
				_ = c.Close()
			}
		}
	})
}

func (s *Shell) wait(textOutputs []io.Closer) {
	err := s.remote.Wait()
	for _, output := range textOutputs {
		err = errors.Join(err, output.Close())
	}
	s.closeExtras()
	if err != nil {
		var exit *ssh.ExitError
		s.exitCode = 1
		if errors.As(err, &exit) {
			s.exitCode = exit.ExitStatus()
		}
		s.exitReason = err.Error()
	}
}

func (s *Shell) Close() {
	s.once.Do(func() {
		s.cancel()
		s.releaseX11()
		s.closeExtras()
		if s.outPipe != nil {
			s.outPipe.close()
		}
		s.Output.Close()
		s.remote.Close()
	})
}

func (s *Shell) AwaitReady() error {
	if s.readyDone.Load() {
		return s.ctx.Err()
	}
	select {
	case <-s.ctx.Done():
		return s.ctx.Err()
	case <-s.ready:
		return nil
	}
}

func (s *Shell) Context() context.Context { return s.ctx }

func (s *Shell) Resize(cols, rows int) error {
	return s.ResizeWithPixels(cols, rows, 0, 0)
}

func (s *Shell) ResizeWithPixels(cols, rows, pixelW, pixelH int) error {
	return windowChange(s.remote, PTYDimensions{
		Cols:        cols,
		Rows:        rows,
		PixelWidth:  pixelW,
		PixelHeight: pixelH,
	})
}

func (s *Shell) Exit() (int, string) {
	<-s.done
	return s.exitCode, s.exitReason
}

func (s *Session) shell(id string) (*Shell, error) {
	shell, ok := s.shells[id]
	if !ok {
		return nil, fmt.Errorf("shell %q not found", id)
	}
	return shell, nil
}

func (s *Session) AttachShell(id string) (*Shell, func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ctx.Err(); err != nil {
		return nil, nil, err
	}
	shell, err := s.shell(id)
	if err != nil {
		return nil, nil, err
	}
	shell.mu.Lock()
	defer shell.mu.Unlock()
	if err := shell.ctx.Err(); err != nil {
		return nil, nil, err
	}
	if shell.attached {
		return nil, nil, errors.New("terminal already has a WebSocket")
	}
	shell.attached = true
	s.wg.Add(1)
	return shell, func() {
		shell.mu.Lock()
		shell.attached = false
		shell.mu.Unlock()
		s.wg.Done()
	}, nil
}

func (s *Session) CloseShell(id string) error {
	s.mu.Lock()
	shell, ok := s.shells[id]
	if ok {
		delete(s.shells, id)
		s.wg.Add(1)
	}
	s.mu.Unlock()
	if ok {
		defer s.wg.Done()
		shell.Close()
	}
	return nil
}

func (s *Session) ShellCwd(id string) (string, error) {
	s.mu.Lock()
	shell, err := s.shell(id)
	s.mu.Unlock()
	if err != nil {
		return "", err
	}
	shell.mu.Lock()
	cwd := shell.cwd
	shell.mu.Unlock()
	if cwd != "" {
		return cwd, nil
	}
	_, done, err := s.Work()
	if err != nil {
		return "", err
	}
	defer done()
	files, err := s.SFTP()
	if err != nil {
		return "", err
	}
	wd, err := files.Getwd()
	if err != nil && isStaleSFTPChannelErr(err) {
		s.ResetSFTP(files)
		if fresh, reopenErr := s.SFTP(); reopenErr == nil {
			wd, err = fresh.Getwd()
		}
	}
	if err == nil {
		wd = monitor.NormalizeRemotePath(wd)
		if strings.HasPrefix(wd, "/") {
			s.applyHomeDir(wd)
		}
	}
	return wd, err
}

func isStaleSFTPChannelErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) ||
		errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, io.ErrClosedPipe) ||
		errors.Is(err, sftp.ErrSSHFxConnectionLost) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "connection lost") ||
		strings.Contains(msg, "closed network connection") ||
		strings.Contains(msg, "channel closed")
}

func (s *Session) verifyRemoteDir(ctx context.Context, candidate string) bool {
	if s.conn != nil && s.conn.InteractiveOnlySession() {
		return false
	}
	candidate = monitor.NormalizeRemotePath(candidate)
	if candidate == "" || !strings.HasPrefix(candidate, "/") {
		return false
	}
	sessCtx, done, err := s.Work()
	if err != nil {
		return false
	}
	defer done()
	checkCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(sessCtx, cancel)
	defer stop()
	if checkCtx.Err() != nil {
		return false
	}
	files, err := s.SFTP()
	if err != nil || checkCtx.Err() != nil {
		return false
	}
	info, err := files.Stat(candidate)
	if err != nil && checkCtx.Err() == nil && isStaleSFTPChannelErr(err) {
		s.ResetSFTP(files)
		files, err = s.SFTP()
		if err != nil || checkCtx.Err() != nil {
			return false
		}
		info, err = files.Stat(candidate)
	}
	return err == nil && info.IsDir()
}

// ptyOutput intercepts raw PTY output to track working directory changes
// (OSC 7, OSC 0/2, prompt analysis + cd cross-verification) without holding
// locks across OutputBuffer writes.
type ptyOutput struct {
	shell       *Shell
	mu          sync.Mutex
	tracker     cwdTracker
	sessionID   string
	shellID     string
	logSink     SessionLogSink
	logClosed   atomic.Bool
	onCwd       func(sessionID, shellID, cwd string)
	cwdDelay    time.Duration
	cwdMu       sync.Mutex
	emitMu      sync.Mutex
	lastEmitted string
	pendingCwd  string
	hasPending  bool
	cwdTimer    *time.Timer
	closed      bool
}

func (p *ptyOutput) Write(data []byte) (int, error) {
	// Non-blocking session log tap runs before buffer write and never stalls PTY echo.
	if p.logSink != nil && !p.logClosed.Load() {
		p.logSink.WriteChunk(data)
	}
	p.mu.Lock()
	p.observe(data)
	p.mu.Unlock()
	return p.shell.Output.Write(data)
}

func (p *ptyOutput) observe(data []byte) {
	if p.tracker.shell == nil {
		p.tracker.shell = p.shell
	}
	p.tracker.observe(p, data)
}

func (p *ptyOutput) emitInitialCwd(cwd string) {
	if p.onCwd == nil || cwd == "" {
		return
	}
	p.emitMu.Lock()
	defer p.emitMu.Unlock()
	p.cwdMu.Lock()
	if p.closed || p.lastEmitted != "" {
		p.cwdMu.Unlock()
		return
	}
	p.lastEmitted = cwd
	p.cwdMu.Unlock()
	p.onCwd(p.sessionID, p.shellID, cwd)
}

func (p *ptyOutput) scheduleCwd(cwd string) {
	if p.onCwd == nil {
		return
	}
	delay := p.cwdDelay
	if delay <= 0 {
		delay = cwdDebounce
	}
	p.cwdMu.Lock()
	defer p.cwdMu.Unlock()
	if p.closed {
		return
	}
	if cwd == p.lastEmitted {
		if p.hasPending {
			p.hasPending = false
			if p.cwdTimer != nil {
				p.cwdTimer.Stop()
			}
		}
		return
	}
	if p.hasPending && p.pendingCwd == cwd {
		return
	}
	p.pendingCwd = cwd
	p.hasPending = true
	if p.cwdTimer != nil {
		p.cwdTimer.Reset(delay)
		return
	}
	p.cwdTimer = time.AfterFunc(delay, p.flushCwd)
}

func (p *ptyOutput) flushCwd() {
	p.emitMu.Lock()
	defer p.emitMu.Unlock()
	p.cwdMu.Lock()
	if p.closed || !p.hasPending {
		p.cwdMu.Unlock()
		return
	}
	cwd := p.pendingCwd
	p.hasPending = false
	if cwd == p.lastEmitted {
		p.cwdMu.Unlock()
		return
	}
	p.lastEmitted = cwd
	p.cwdMu.Unlock()
	p.onCwd(p.sessionID, p.shellID, cwd)
}

func (p *ptyOutput) close() {
	if p.logSink != nil && !p.logClosed.Swap(true) {
		p.logSink.Close()
	}
	p.tracker.close()
	p.cwdMu.Lock()
	p.closed = true
	p.hasPending = false
	if p.cwdTimer != nil {
		p.cwdTimer.Stop()
	}
	p.cwdMu.Unlock()
	p.emitMu.Lock()
	p.emitMu.Unlock()
}
