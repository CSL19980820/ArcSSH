package sftp

import (
	"context"
	"errors"
	"io"
	"sync"

	"github.com/pkg/sftp"
)

type relayBlock struct {
	data [256 << 10]byte
	n    int
}

var relayBlocks = sync.Pool{New: func() any { return new(relayBlock) }}

// A credit stays occupied until the destination consumes the entire block.
type relayPipe struct {
	ctx     context.Context
	queue   chan *relayBlock
	credits chan struct{}
}

func (p *relayPipe) release(b *relayBlock) {
	b.n = 0
	relayBlocks.Put(b)
	<-p.credits
}

type chunkWriter struct {
	*relayPipe
	block *relayBlock
}

func (w *chunkWriter) flush() error {
	if w.block == nil {
		return nil
	}
	select {
	case w.queue <- w.block:
		w.block = nil
		return nil
	case <-w.ctx.Done():
		return w.ctx.Err()
	}
}
func (w *chunkWriter) Write(data []byte) (int, error) {
	written := 0
	for len(data) > 0 {
		if w.block == nil {
			select {
			case w.credits <- struct{}{}:
				w.block = relayBlocks.Get().(*relayBlock)
			case <-w.ctx.Done():
				return written, w.ctx.Err()
			}
		}
		n := copy(w.block.data[w.block.n:], data)
		written += n
		w.block.n += n
		data = data[n:]
		if w.block.n == len(w.block.data) {
			if err := w.flush(); err != nil {
				return written, err
			}
		}
	}
	return written, nil
}

type chunkReader struct {
	*relayPipe
	block  *relayBlock
	offset int
}

func (r *chunkReader) Read(buf []byte) (int, error) {
	if r.block == nil {
		select {
		case b, ok := <-r.queue:
			if !ok {
				return 0, io.EOF
			}
			r.block = b
			r.offset = 0
		case <-r.ctx.Done():
			return 0, r.ctx.Err()
		}
	}
	n := copy(buf, r.block.data[r.offset:r.block.n])
	r.offset += n
	if r.offset == r.block.n {
		r.release(r.block)
		r.block = nil
	}
	return n, nil
}

func copyRelay(parent context.Context, sourceClient *sftp.Client, src, dst *sftp.File, meter *progressMeter, size int64) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	pipe := &relayPipe{ctx: ctx, queue: make(chan *relayBlock, 16), credits: make(chan struct{}, 16)}
	w := chunkWriter{relayPipe: pipe}
	r := chunkReader{relayPipe: pipe}
	done := make(chan error, 1)
	go func() {
		_, err := src.WriteTo(&w)
		if err == nil {
			err = w.flush()
		}
		if w.block != nil {
			pipe.release(w.block)
		}
		close(pipe.queue)
		done <- err
	}()
	n, writeErr := dst.ReadFrom(progressReader{&r, meter, size, ctx})
	if writeErr != nil {
		cancel()
		// The source may be blocked waiting for a remote READ response.
		sourceClient.Close()
	}
	readErr := <-done
	if r.block != nil {
		pipe.release(r.block)
	}
	for b := range pipe.queue {
		pipe.release(b)
	}
	return checkTransferSize(n, size, errors.Join(readErr, writeErr, parent.Err()))
}
