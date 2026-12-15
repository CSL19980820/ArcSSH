package app

import (
	"arcssh/internal/model"
	"arcssh/internal/sshclient"
	"arcssh/internal/trzsz"
	"arcssh/internal/zmodem"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	inbandMaxTailBytes   = max(trzsz.TailSize, zmodem.TailSize)
	inbandMaxStagedBytes = 1 << 20
	inbandEmitInterval   = 80 * time.Millisecond
)

var zmodemCancelSequence = []byte("\x18\x18\x18\x18\x18\x08\x08\x08\x08\x08")

type inbandMode uint8

const (
	inbandIdle inbandMode = iota
	inbandWaitingConfirm
	inbandActive
)

type inbandDecision struct {
	accept  bool
	saveDir string
}

type inbandEngine interface {
	Feed(data []byte)
	TakeOutput(dst []byte) []byte
	Finished() bool
	Err() error
	Leftover() []byte
	Cancel()
	Close()
}

type trzszEngineAdapter struct {
	t *trzsz.Transfer
}

func (a trzszEngineAdapter) Feed(data []byte)             { a.t.Feed(data) }
func (a trzszEngineAdapter) TakeOutput(dst []byte) []byte { return a.t.TakeOutput(dst) }
func (a trzszEngineAdapter) Finished() bool               { return a.t.Finished() }
func (a trzszEngineAdapter) Err() error                   { return a.t.Err() }
func (a trzszEngineAdapter) Leftover() []byte             { return a.t.Leftover() }
func (a trzszEngineAdapter) Cancel()                      { a.t.Cancel() }
func (a trzszEngineAdapter) Close()                       { a.t.Close() }

func (a trzszEngineAdapter) Snapshot() (name string, done, total int64, count int, sending bool) {
	p := a.t.Progress()
	return p.Name, p.Done, p.Size, p.Files, p.Sending
}

type zmodemEngineAdapter struct {
	e zmodem.Engine
}

func (a zmodemEngineAdapter) Feed(data []byte)             { a.e.Feed(data) }
func (a zmodemEngineAdapter) TakeOutput(dst []byte) []byte { return a.e.TakeOutput(dst) }
func (a zmodemEngineAdapter) Finished() bool               { return a.e.Finished() }
func (a zmodemEngineAdapter) Err() error                   { return a.e.Err() }
func (a zmodemEngineAdapter) Leftover() []byte             { return a.e.Leftover() }
func (a zmodemEngineAdapter) Cancel()                      { a.e.Cancel() }
func (a zmodemEngineAdapter) Close()                       { a.e.Close() }

func (a zmodemEngineAdapter) Snapshot() (name string, done, total int64, count int, sending bool) {
	p := a.e.Progress()
	return p.Name, p.Done, p.Size, p.Files, p.Sending
}

type inbandProgressProvider interface {
	inbandEngine
	Snapshot() (name string, done, total int64, count int, sending bool)
}

// InbandTransferPromptEvent notifies the frontend of a pending trzsz/Zmodem request
// with its unique transferId so RespondInbandTransfer can confirm or cancel it.
type InbandTransferPromptEvent struct {
	TransferID string `json:"transferId"`
	SessionID  string `json:"sessionId"`
	ShellID    string `json:"shellId"`
	Protocol   string `json:"protocol"`
	Direction  string `json:"direction"`
	Directory  bool   `json:"directory,omitempty"`
}

type inbandManager struct {
	mu      sync.Mutex
	byID    map[string]*inbandShellPipe
	byShell map[string]*inbandShellPipe
}

func newInbandManager() *inbandManager {
	return &inbandManager{
		byID:    make(map[string]*inbandShellPipe),
		byShell: make(map[string]*inbandShellPipe),
	}
}

func (m *inbandManager) registerShell(p *inbandShellPipe) {
	if m == nil || p == nil {
		return
	}
	m.mu.Lock()
	m.byShell[p.shellID] = p
	m.mu.Unlock()
}

func (m *inbandManager) unregisterShell(p *inbandShellPipe) {
	if m == nil || p == nil {
		return
	}
	m.mu.Lock()
	if cur := m.byShell[p.shellID]; cur == p {
		delete(m.byShell, p.shellID)
	}
	for id, owner := range m.byID {
		if owner == p {
			delete(m.byID, id)
		}
	}
	m.mu.Unlock()
}

func (m *inbandManager) bindTransfer(id string, p *inbandShellPipe) {
	m.mu.Lock()
	m.byID[id] = p
	m.mu.Unlock()
}

func (m *inbandManager) unbindTransfer(id string) {
	if id == "" {
		return
	}
	m.mu.Lock()
	delete(m.byID, id)
	m.mu.Unlock()
}

func (m *inbandManager) find(key string) *inbandShellPipe {
	m.mu.Lock()
	defer m.mu.Unlock()
	if p, ok := m.byID[key]; ok {
		return p
	}
	if p, ok := m.byShell[key]; ok {
		return p
	}
	for _, p := range m.byShell {
		if p.sessionID == key {
			return p
		}
	}
	return nil
}

func (m *inbandManager) handleInput(shellID string, data []byte) bool {
	m.mu.Lock()
	p := m.byShell[shellID]
	m.mu.Unlock()
	if p == nil {
		return false
	}
	return p.handleUserInput(data)
}

func (m *inbandManager) inputWrapper(next io.Writer, meta sshclient.ShellStreamMeta) io.WriteCloser {
	return &inbandInputWrapper{mgr: m, shellID: meta.ShellID, next: next}
}

func (m *inbandManager) closeAll() {
	m.mu.Lock()
	pipes := make([]*inbandShellPipe, 0, len(m.byShell))
	for _, p := range m.byShell {
		pipes = append(pipes, p)
	}
	clear(m.byShell)
	clear(m.byID)
	m.mu.Unlock()
	for _, p := range pipes {
		_ = p.Close()
	}
}

// RespondInbandTransfer confirms or cancels a pending or active terminal in-band
// (trzsz / ZMODEM) file transfer identified by transferID (or shellID/sessionID fallback).
func (a *App) RespondInbandTransfer(transferID string, accept bool, saveDir string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	key := strings.TrimSpace(transferID)
	if key == "" {
		return errors.New("transfer id is required")
	}
	st := a.terminalExtState()
	if st == nil || st.inband == nil {
		return fmt.Errorf("in-band transfer %q not found", transferID)
	}
	pipe := st.inband.find(key)
	if pipe == nil {
		return fmt.Errorf("in-band transfer %q not found or already closed", transferID)
	}
	return pipe.respond(accept, saveDir)
}

type inbandShellPipe struct {
	app       *App
	mgr       *inbandManager
	sessionID string
	shellID   string
	nextOut   io.Writer
	rawInput  io.Writer
	ctx       context.Context
	cancel    context.CancelFunc

	mu         sync.Mutex
	mode       inbandMode
	closed     bool
	tail       []byte
	tailTimer  *time.Timer
	transferID string
	protocol   string
	direction  string
	trzTrig    trzsz.Trigger
	zmTrig     zmodem.Trigger
	staged     []byte
	decisionCh chan inbandDecision
	engine     inbandProgressProvider
	closers    []io.Closer
	startedAt  int64
	lastEmit   time.Time
	lastDone   int64
	lastBytes  int64
	lastName   string
	waitWg     sync.WaitGroup
}

func newInbandShellPipe(app *App, mgr *inbandManager, meta sshclient.ShellStreamMeta, nextOut io.Writer) *inbandShellPipe {
	ctx, cancel := context.WithCancel(context.Background())
	p := &inbandShellPipe{
		app:       app,
		mgr:       mgr,
		sessionID: meta.SessionID,
		shellID:   meta.ShellID,
		nextOut:   nextOut,
		rawInput:  meta.RawInput,
		ctx:       ctx,
		cancel:    cancel,
	}
	mgr.registerShell(p)
	return p
}

type inbandInputWrapper struct {
	mgr     *inbandManager
	shellID string
	next    io.Writer
}

func (w *inbandInputWrapper) Write(data []byte) (int, error) {
	if w.mgr.handleInput(w.shellID, data) {
		return len(data), nil
	}
	return w.next.Write(data)
}

func (w *inbandInputWrapper) Close() error {
	return nil
}

func (p *inbandShellPipe) handleUserInput(data []byte) bool {
	p.mu.Lock()
	mode := p.mode
	if mode == inbandIdle || p.closed {
		p.mu.Unlock()
		return false
	}
	hasCtrlC := false
	for _, b := range data {
		if b == 0x03 {
			hasCtrlC = true
			break
		}
	}
	if !hasCtrlC {
		// Swallow ordinary keystrokes during active transfer so protocol frames stay intact.
		p.mu.Unlock()
		return true
	}
	p.mu.Unlock()
	_ = p.respond(false, "")
	return true
}

func (p *inbandShellPipe) Write(data []byte) (int, error) {
	if len(data) == 0 {
		return 0, nil
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return 0, io.ErrClosedPipe
	}
	if p.mode == inbandActive {
		p.engine.Feed(data)
		outBuf, passthrough, evt, finished := p.stepEngineLocked(false)
		p.mu.Unlock()
		p.flushIO(outBuf, passthrough, evt, finished)
		return len(data), nil
	}
	if p.mode == inbandWaitingConfirm {
		if len(p.staged) < inbandMaxStagedBytes {
			remain := min(len(data), inbandMaxStagedBytes-len(p.staged))
			p.staged = append(p.staged, data[:remain]...)
		}
		p.mu.Unlock()
		return len(data), nil
	}

	combined := data
	if p.tailTimer != nil {
		p.tailTimer.Stop()
		p.tailTimer = nil
	}
	if len(p.tail) > 0 {
		combined = make([]byte, len(p.tail)+len(data))
		copy(combined, p.tail)
		copy(combined[len(p.tail):], data)
		p.tail = p.tail[:0]
	}

	// Scan for both trzsz and ZMODEM initiation triggers and pick the earliest match.
	trzStart, trzEnd, trzTrig, trzOK, trzMore := trzsz.MatchTrigger(combined)
	zmStart, zmEnd, zmTrig, zmOK, zmMore := zmodem.MatchTrigger(combined)

	useTrz := false
	useZm := false
	if trzOK && zmOK {
		if trzStart <= zmStart {
			useTrz = true
		} else {
			useZm = true
		}
	} else if trzOK {
		useTrz = true
	} else if zmOK {
		useZm = true
	}

	if useTrz || useZm {
		var (
			start, end int
			proto, dir string
			isDir      bool
		)
		if useTrz {
			start, end = trzStart, trzEnd
			proto = "trzsz"
			if trzTrig.Sending() {
				dir = "upload"
			} else {
				dir = "download"
			}
			isDir = trzTrig.Directory()
			p.trzTrig = trzTrig
			p.zmTrig = zmodem.Trigger{}
		} else {
			start, end = zmStart, zmEnd
			proto = "zmodem"
			if zmTrig.Direction == zmodem.TriggerUpload {
				dir = "upload"
			} else {
				dir = "download"
			}
			p.zmTrig = zmTrig
			p.trzTrig = trzsz.Trigger{}
		}

		prefix := append([]byte(nil), combined[:start]...)
		rest := append([]byte(nil), combined[end:]...)
		tid := uuid.NewString()
		p.mode = inbandWaitingConfirm
		p.transferID = tid
		p.protocol = proto
		p.direction = dir
		p.staged = rest
		p.startedAt = time.Now().UnixMilli()
		p.lastEmit = time.Time{}
		p.lastDone = 0
		p.lastBytes = 0
		p.lastName = ""
		p.decisionCh = make(chan inbandDecision, 1)
		p.mgr.bindTransfer(tid, p)
		p.waitWg.Add(1)
		ch := p.decisionCh
		p.mu.Unlock()

		if len(prefix) > 0 {
			_, _ = p.nextOut.Write(prefix)
		}
		p.emitPromptAndBanner(tid, proto, dir, isDir)
		go p.waitDecision(tid, ch)
		return len(data), nil
	}

	keepStart := len(combined)
	if trzMore && trzStart < keepStart {
		keepStart = trzStart
	}
	if zmMore && zmStart < keepStart {
		keepStart = zmStart
	}
	if keepStart == len(combined) {
		if idx := partialTrzszPrefixStart(combined); idx < keepStart {
			keepStart = idx
		}
	} else if len(combined)-keepStart > trzsz.TailSize+256 {
		keepStart = len(combined) - (trzsz.TailSize + 256)
	}

	flush := append([]byte(nil), combined[:keepStart]...)
	p.tail = append(p.tail[:0], combined[keepStart:]...)
	if len(p.tail) > 0 {
		p.scheduleTailFlushLocked()
	}
	p.mu.Unlock()

	if len(flush) > 0 {
		if _, err := p.nextOut.Write(flush); err != nil {
			return 0, err
		}
	}
	return len(data), nil
}

var trzszFullPrefixes = [][]byte{
	[]byte("\x1b7\x07::TRZSZ:TRANSFER:"),
	[]byte("\x1b[s::TRZSZ:TRANSFER:"),
	[]byte("\x1b7::TRZSZ:TRANSFER:"),
}

func partialTrzszPrefixStart(buf []byte) int {
	best := len(buf)
	for _, pref := range trzszFullPrefixes {
		maxN := min(len(buf), len(pref)-1)
		for n := maxN; n > 0; n-- {
			if bytes.Equal(buf[len(buf)-n:], pref[:n]) {
				if idx := len(buf) - n; idx < best {
					best = idx
				}
				break
			}
		}
	}
	return best
}

func (p *inbandShellPipe) scheduleTailFlushLocked() {
	if p.closed {
		return
	}
	if p.tailTimer != nil {
		p.tailTimer.Stop()
	}
	p.tailTimer = time.AfterFunc(25*time.Millisecond, func() {
		p.mu.Lock()
		if p.closed || p.mode != inbandIdle || len(p.tail) == 0 {
			p.tailTimer = nil
			p.mu.Unlock()
			return
		}
		tail := append([]byte(nil), p.tail...)
		p.tail = p.tail[:0]
		p.tailTimer = nil
		p.mu.Unlock()
		_, _ = p.nextOut.Write(tail)
	})
}

func (p *inbandShellPipe) emitPromptAndBanner(tid, proto, dir string, isDir bool) {
	if p.app == nil || p.app.emit == nil {
		return
	}
	now := time.Now().UnixMilli()
	p.app.emit("transfer:inband:prompt", InbandTransferPromptEvent{
		TransferID: tid,
		SessionID:  p.sessionID,
		ShellID:    p.shellID,
		Protocol:   proto,
		Direction:  dir,
		Directory:  isDir,
	})
	p.app.emit("transfer:banner", model.TransferBannerEvent{
		SessionID:   p.sessionID,
		ShellID:     p.shellID,
		Protocol:    proto,
		Direction:   dir,
		State:       "waiting_file",
		Cancellable: true,
		StartedAt:   now,
		UpdatedAt:   now,
	})
}

func (p *inbandShellPipe) waitDecision(tid string, ch chan inbandDecision) {
	defer p.waitWg.Done()
	select {
	case dec := <-ch:
		p.applyDecision(tid, dec)
	case <-p.ctx.Done():
		p.applyDecision(tid, inbandDecision{accept: false})
	}
}

func (p *inbandShellPipe) respond(accept bool, saveDir string) error {
	p.mu.Lock()
	if p.closed || p.mode == inbandIdle {
		p.mu.Unlock()
		return errors.New("no pending or active in-band transfer")
	}
	if p.mode == inbandWaitingConfirm {
		ch := p.decisionCh
		p.mu.Unlock()
		select {
		case ch <- inbandDecision{accept: accept, saveDir: saveDir}:
		default:
		}
		return nil
	}
	// Active transfer: only cancellation is supported mid-flight.
	if accept {
		p.mu.Unlock()
		return nil
	}
	p.engine.Cancel()
	outBuf, passthrough, evt, finished := p.stepEngineLocked(true)
	p.mu.Unlock()
	p.flushIO(outBuf, passthrough, evt, finished)
	return nil
}

func (p *inbandShellPipe) applyDecision(tid string, dec inbandDecision) {
	p.mu.Lock()
	if p.mode != inbandWaitingConfirm || p.transferID != tid {
		p.mu.Unlock()
		return
	}
	proto := p.protocol
	dir := p.direction
	trzTrig := p.trzTrig
	zmTrig := p.zmTrig
	staged := p.staged
	p.staged = nil
	p.mu.Unlock()

	if !dec.accept {
		p.declineTransfer(tid, proto, dir, trzTrig, staged)
		return
	}

	engine, closers, err := p.buildEngine(proto, dir, dec.saveDir, trzTrig)
	if err != nil {
		p.failWaiting(tid, proto, dir, trzTrig, staged, err)
		return
	}

	p.mu.Lock()
	if p.closed || p.mode != inbandWaitingConfirm || p.transferID != tid {
		p.mu.Unlock()
		engine.Close()
		closeAll(closers)
		return
	}
	p.mode = inbandActive
	p.engine = engine
	p.closers = closers
	if proto == "zmodem" && len(zmTrig.InitFrame) > 0 {
		p.engine.Feed(zmTrig.InitFrame)
	}
	if len(staged) > 0 {
		p.engine.Feed(staged)
	}
	outBuf, passthrough, evt, finished := p.stepEngineLocked(true)
	p.mu.Unlock()

	p.flushIO(outBuf, passthrough, evt, finished)
}

func (p *inbandShellPipe) declineTransfer(tid, proto, dir string, trzTrig trzsz.Trigger, staged []byte) {
	var cancelBytes []byte
	if proto == "trzsz" {
		if b, err := trzsz.Decline(trzTrig); err == nil {
			cancelBytes = b
		}
	} else {
		cancelBytes = zmodemCancelSequence
	}

	p.mu.Lock()
	if p.transferID == tid && p.mode == inbandWaitingConfirm {
		p.mode = inbandIdle
		p.transferID = ""
		p.decisionCh = nil
	}
	startedAt := p.startedAt
	p.mu.Unlock()

	p.mgr.unbindTransfer(tid)
	if len(cancelBytes) > 0 && p.rawInput != nil {
		_, _ = p.rawInput.Write(cancelBytes)
	}
	if len(staged) > 0 && !p.isClosed() {
		_, _ = p.nextOut.Write(staged)
	}
	p.emitBanner(model.TransferBannerEvent{
		SessionID:   p.sessionID,
		ShellID:     p.shellID,
		Protocol:    proto,
		Direction:   dir,
		State:       "cancelled",
		Cancellable: false,
		StartedAt:   startedAt,
		UpdatedAt:   time.Now().UnixMilli(),
	})
}

func (p *inbandShellPipe) failWaiting(tid, proto, dir string, trzTrig trzsz.Trigger, staged []byte, err error) {
	var cancelBytes []byte
	if proto == "trzsz" {
		if b, dErr := trzsz.Decline(trzTrig); dErr == nil {
			cancelBytes = b
		}
	} else {
		cancelBytes = zmodemCancelSequence
	}

	p.mu.Lock()
	if p.transferID == tid && p.mode == inbandWaitingConfirm {
		p.mode = inbandIdle
		p.transferID = ""
		p.decisionCh = nil
	}
	startedAt := p.startedAt
	p.mu.Unlock()

	p.mgr.unbindTransfer(tid)
	if len(cancelBytes) > 0 && p.rawInput != nil {
		_, _ = p.rawInput.Write(cancelBytes)
	}
	if len(staged) > 0 && !p.isClosed() {
		_, _ = p.nextOut.Write(staged)
	}
	p.emitBanner(model.TransferBannerEvent{
		SessionID:   p.sessionID,
		ShellID:     p.shellID,
		Protocol:    proto,
		Direction:   dir,
		State:       "error",
		Error:       err.Error(),
		Cancellable: false,
		StartedAt:   startedAt,
		UpdatedAt:   time.Now().UnixMilli(),
	})
}

func (p *inbandShellPipe) buildEngine(proto, dir, saveDir string, trzTrig trzsz.Trigger) (inbandProgressProvider, []io.Closer, error) {
	if dir == "download" {
		destDir, err := p.resolveReceiveDir(saveDir)
		if err != nil {
			return nil, nil, err
		}
		if proto == "trzsz" {
			t, err := trzsz.NewReceive(destDir, trzTrig)
			if err != nil {
				return nil, nil, err
			}
			return trzszEngineAdapter{t: t}, nil, nil
		}
		rx := zmodem.NewReceiver(zmodem.DirTarget{Dir: destDir, Resume: true})
		return zmodemEngineAdapter{e: rx}, nil, nil
	}

	// Upload path selection: explicit path(s) in saveDir or native upload dialog.
	paths, err := p.resolveUploadPaths(saveDir, proto == "trzsz" && trzTrig.Directory())
	if err != nil {
		return nil, nil, err
	}
	if len(paths) == 0 {
		return nil, nil, errors.New("未选择待上传文件")
	}

	if proto == "trzsz" {
		var files []trzsz.SendFile
		for _, localPath := range paths {
			info, statErr := os.Lstat(localPath)
			if statErr != nil {
				return nil, nil, statErr
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return nil, nil, fmt.Errorf("拒绝通过符号链接上传: %s", localPath)
			}
			if info.IsDir() {
				dirFiles, lErr := trzsz.ListDirectory(localPath)
				if lErr != nil {
					return nil, nil, lErr
				}
				files = append(files, dirFiles...)
			} else {
				files = append(files, trzsz.SendFile{
					Path:    localPath,
					Rel:     []string{filepath.Base(localPath)},
					Size:    info.Size(),
					Mode:    uint32(info.Mode().Perm()),
					ModTime: info.ModTime(),
				})
			}
		}
		if len(files) == 0 {
			return nil, nil, errors.New("所选目录为空，无可上传文件")
		}
		t, err := trzsz.NewSend(files, trzTrig)
		if err != nil {
			return nil, nil, err
		}
		return trzszEngineAdapter{t: t}, nil, nil
	}

	var (
		zmFiles []zmodem.SendFile
		closers []io.Closer
	)
	for _, localPath := range paths {
		info, statErr := os.Lstat(localPath)
		if statErr != nil {
			closeAll(closers)
			return nil, nil, statErr
		}
		if info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
			closeAll(closers)
			return nil, nil, fmt.Errorf("ZMODEM 不支持直接发送目录或符号链接: %s", localPath)
		}
		f, openErr := os.Open(localPath)
		if openErr != nil {
			closeAll(closers)
			return nil, nil, openErr
		}
		closers = append(closers, f)
		zmFiles = append(zmFiles, zmodem.SendFile{
			Name:    filepath.Base(localPath),
			Size:    info.Size(),
			ModTime: info.ModTime(),
			Mode:    uint32(info.Mode().Perm()),
			Source:  f,
		})
	}
	tx := zmodem.NewSender(zmFiles, zmodem.SendOptions{})
	return zmodemEngineAdapter{e: tx}, closers, nil
}

func (p *inbandShellPipe) resolveReceiveDir(explicitDir string) (string, error) {
	target := strings.TrimSpace(explicitDir)
	if target == "" && p.app != nil && p.app.store != nil {
		target = strings.TrimSpace(p.app.store.AppPrefs().DefaultDownloadDir)
	}
	if target == "" && p.app != nil && p.app.dialogs.SelectDirectory != nil {
		chosen, err := p.app.dialogs.SelectDirectory()
		if err != nil {
			return "", err
		}
		target = strings.TrimSpace(chosen)
	}
	if target == "" || strings.ContainsRune(target, 0) {
		return "", errors.New("未选择接收保存目录")
	}
	clean := filepath.Clean(target)
	if !filepath.IsAbs(clean) {
		return "", errors.New("接收保存目录必须是绝对路径")
	}
	info, err := os.Lstat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if mkErr := os.MkdirAll(clean, 0755); mkErr != nil {
				return "", mkErr
			}
			info, err = os.Lstat(clean)
		}
		if err != nil {
			return "", err
		}
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", errors.New("接收保存路径必须是普通目录（禁止符号链接）")
	}
	return clean, nil
}

func (p *inbandShellPipe) resolveUploadPaths(raw string, allowDir bool) ([]string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed != "" {
		parts := strings.FieldsFunc(trimmed, func(r rune) bool {
			return r == '\n' || r == ';'
		})
		out := make([]string, 0, len(parts))
		for _, part := range parts {
			clean := strings.TrimSpace(part)
			if clean != "" {
				out = append(out, filepath.Clean(clean))
			}
		}
		return out, nil
	}
	if p.app != nil {
		if allowDir && p.app.dialogs.SelectDirectory != nil {
			dir, err := p.app.dialogs.SelectDirectory()
			if err != nil {
				return nil, err
			}
			if strings.TrimSpace(dir) != "" {
				return []string{filepath.Clean(dir)}, nil
			}
			return nil, nil
		}
		if p.app.dialogs.SelectUploads != nil {
			return p.app.dialogs.SelectUploads()
		}
	}
	return nil, errors.New("文件上传对话框不可用")
}

func (p *inbandShellPipe) stepEngineLocked(forceEmit bool) (outBuf []byte, passthrough []byte, evt *model.TransferBannerEvent, finishedTID string) {
	if p.engine == nil {
		return nil, nil, nil, ""
	}
	outBuf = p.engine.TakeOutput(nil)
	isDone := p.engine.Finished()

	name, done, total, count, _ := p.engine.Snapshot()
	now := time.Now()
	nowMs := now.UnixMilli()

	var pct float64
	if total > 0 {
		pct = float64(done) * 100 / float64(total)
		if pct > 100 {
			pct = 100
		}
	}

	var bps int64
	if !p.lastEmit.IsZero() {
		elapsed := now.Sub(p.lastEmit).Seconds()
		if elapsed > 0 && done >= p.lastBytes {
			bps = int64(float64(done-p.lastBytes) / elapsed)
		}
	}

	if isDone {
		passthrough = append([]byte(nil), p.engine.Leftover()...)
		err := p.engine.Err()
		state := "completed"
		errStr := ""
		if err != nil {
			if errors.Is(err, trzsz.ErrCancelled) || errors.Is(err, trzsz.ErrDeclined) ||
				errors.Is(err, zmodem.ErrCancelled) || errors.Is(err, zmodem.ErrPeerCancelled) {
				state = "cancelled"
			} else {
				state = "error"
				errStr = err.Error()
			}
		} else if total > 0 {
			done = total
			pct = 100
		}
		evt = &model.TransferBannerEvent{
			SessionID:   p.sessionID,
			ShellID:     p.shellID,
			Protocol:    p.protocol,
			Direction:   p.direction,
			State:       state,
			FileName:    name,
			FileCount:   count,
			BytesDone:   done,
			BytesTotal:  total,
			BytesPerSec: bps,
			Percent:     pct,
			Error:       errStr,
			Cancellable: false,
			StartedAt:   p.startedAt,
			UpdatedAt:   nowMs,
		}
		finishedTID = p.transferID
		p.engine.Close()
		closeAll(p.closers)
		p.closers = nil
		p.engine = nil
		p.mode = inbandIdle
		p.transferID = ""
		p.decisionCh = nil
		return outBuf, passthrough, evt, finishedTID
	}

	if forceEmit || p.lastEmit.IsZero() || now.Sub(p.lastEmit) >= inbandEmitInterval || name != p.lastName {
		p.lastEmit = now
		p.lastBytes = done
		p.lastName = name
		evt = &model.TransferBannerEvent{
			SessionID:   p.sessionID,
			ShellID:     p.shellID,
			Protocol:    p.protocol,
			Direction:   p.direction,
			State:       "transferring",
			FileName:    name,
			FileCount:   count,
			BytesDone:   done,
			BytesTotal:  total,
			BytesPerSec: bps,
			Percent:     pct,
			Cancellable: true,
			StartedAt:   p.startedAt,
			UpdatedAt:   nowMs,
		}
	}
	return outBuf, passthrough, evt, ""
}

func (p *inbandShellPipe) flushIO(outBuf, passthrough []byte, evt *model.TransferBannerEvent, finishedTID string) {
	if finishedTID != "" {
		p.mgr.unbindTransfer(finishedTID)
	}
	if len(outBuf) > 0 && p.rawInput != nil {
		_, _ = p.rawInput.Write(outBuf)
	}
	if len(passthrough) > 0 && !p.isClosed() {
		_, _ = p.nextOut.Write(passthrough)
	}
	if evt != nil {
		p.emitBanner(*evt)
	}
}

func (p *inbandShellPipe) emitBanner(evt model.TransferBannerEvent) {
	if p.app != nil && p.app.emit != nil {
		p.app.emit("transfer:banner", evt)
	}
}

func (p *inbandShellPipe) isClosed() bool {
	p.mu.Lock()
	c := p.closed
	p.mu.Unlock()
	return c
}

func (p *inbandShellPipe) Close() error {
	p.cancel()
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	if p.tailTimer != nil {
		p.tailTimer.Stop()
		p.tailTimer = nil
	}
	tail := append([]byte(nil), p.tail...)
	p.tail = nil
	tid := p.transferID
	p.transferID = ""
	eng := p.engine
	closers := p.closers
	p.engine = nil
	p.closers = nil
	wasActive := p.mode == inbandActive
	wasWaiting := p.mode == inbandWaitingConfirm
	proto := p.protocol
	dir := p.direction
	trzTrig := p.trzTrig
	startedAt := p.startedAt
	p.mode = inbandIdle
	p.staged = nil
	p.mu.Unlock()

	p.waitWg.Wait()
	p.mgr.unregisterShell(p)
	if tid != "" {
		p.mgr.unbindTransfer(tid)
	}

	if len(tail) > 0 {
		_, _ = p.nextOut.Write(tail)
	}
	if eng != nil {
		eng.Cancel()
		if out := eng.TakeOutput(nil); len(out) > 0 && p.rawInput != nil {
			_, _ = p.rawInput.Write(out)
		}
		eng.Close()
	}
	closeAll(closers)
	if wasWaiting && p.rawInput != nil {
		if proto == "trzsz" {
			if b, err := trzsz.Decline(trzTrig); err == nil {
				_, _ = p.rawInput.Write(b)
			}
		} else if proto == "zmodem" {
			_, _ = p.rawInput.Write(zmodemCancelSequence)
		}
	}
	if wasActive || wasWaiting {
		p.emitBanner(model.TransferBannerEvent{
			SessionID:   p.sessionID,
			ShellID:     p.shellID,
			Protocol:    proto,
			Direction:   dir,
			State:       "cancelled",
			Cancellable: false,
			StartedAt:   startedAt,
			UpdatedAt:   time.Now().UnixMilli(),
		})
	}
	return nil
}

func closeAll(closers []io.Closer) {
	for _, c := range closers {
		if c != nil {
			_ = c.Close()
		}
	}
}
