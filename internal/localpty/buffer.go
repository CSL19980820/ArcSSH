package localpty

import (
	"io"
	"sync"
	"time"
)

const (
	// DefaultPTYBufferSize bounds in-flight local PTY output at 512 KiB.
	DefaultPTYBufferSize   = 512 * 1024
	initialPTYBufferSize   = 16 * 1024
	defaultShrinkIdleDelay = 2 * time.Second
	shrinkLowWaterDrains   = 4
)

// OutputBuffer is a self-contained elastic ring buffer decoupling local PTY reads
// from WebSocket writes with zero external package coupling.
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

func signalChan(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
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
