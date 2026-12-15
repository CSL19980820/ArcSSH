package cmdhist

import (
	"errors"
	"sync"
	"time"
)

// QueueFlushDelay batches rapid bursts into a single disk write every 100ms.
const QueueFlushDelay = 100 * time.Millisecond

// Queue buffers recorded commands in memory and flushes batches asynchronously
// every 100ms without blocking terminal input handling.
type Queue struct {
	store *Store

	mu       sync.Mutex
	pending  []batchItem
	inFlight int
	lastErr  error
	closed   bool
	closeErr error
	wake     chan struct{}
	stop     chan struct{}
	done     chan struct{}

	writeMu   sync.Mutex
	closeOnce sync.Once
}

// NewQueue launches an async 100ms batch writer backed by store.
func NewQueue(store *Store) *Queue {
	q := &Queue{
		store: store,
		wake:  make(chan struct{}, 1),
		stop:  make(chan struct{}),
		done:  make(chan struct{}),
	}
	go q.loop()
	return q
}

func (q *Queue) loop() {
	defer close(q.done)
	for {
		select {
		case <-q.wake:
			timer := time.NewTimer(QueueFlushDelay)
			select {
			case <-timer.C:
			case <-q.stop:
				timer.Stop()
				_ = q.Flush()
				return
			}
			_ = q.Flush()
		case <-q.stop:
			_ = q.Flush()
			return
		}
	}
}

// Record enqueues one verified command for async 100ms batch persistence.
func (q *Queue) Record(host, command string, now time.Time) error {
	if host == "" || command == "" {
		return errors.New("cmdhist: host and command are required")
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return errors.New("cmdhist: queue is closed")
	}
	q.pending = append(q.pending, batchItem{host: host, command: command, used: now})
	select {
	case q.wake <- struct{}{}:
	default:
	}
	return nil
}

// Flush commits all queued records synchronously to disk.
func (q *Queue) Flush() error {
	q.writeMu.Lock()
	defer q.writeMu.Unlock()

	q.mu.Lock()
	batch := q.pending
	q.pending = nil
	q.inFlight += len(batch)
	q.mu.Unlock()

	if len(batch) == 0 {
		q.mu.Lock()
		err := q.lastErr
		q.mu.Unlock()
		return err
	}
	if err := q.store.recordBatch(batch); err != nil {
		q.mu.Lock()
		q.inFlight -= len(batch)
		q.pending = append(batch, q.pending...)
		q.lastErr = err
		q.mu.Unlock()
		return err
	}
	q.mu.Lock()
	q.inFlight -= len(batch)
	q.lastErr = nil
	q.mu.Unlock()
	return nil
}

// PendingCount returns how many items are currently waiting in memory before flush.
func (q *Queue) PendingCount() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.pending) + q.inFlight
}

// Suggest flushes any queued commands before returning ranked prefix matches.
func (q *Queue) Suggest(host, prefix string, limit int) ([]Entry, error) {
	if err := q.Flush(); err != nil {
		return nil, err
	}
	return q.store.Suggest(host, prefix, limit), nil
}

// List flushes pending writes and lists stored commands for host.
func (q *Queue) List(host string, limit int) ([]Entry, error) {
	if err := q.Flush(); err != nil {
		return nil, err
	}
	return q.store.List(host, limit), nil
}

// Forget flushes pending writes and securely forgets command for host.
func (q *Queue) Forget(host, command string) error {
	if err := q.Flush(); err != nil {
		return err
	}
	return q.store.Forget(host, command)
}

// Close flushes remaining queued entries and stops the background writer cleanly.
func (q *Queue) Close() error {
	q.closeOnce.Do(func() {
		q.mu.Lock()
		q.closed = true
		q.mu.Unlock()
		close(q.stop)
		<-q.done
		q.closeErr = q.Flush()
	})
	return q.closeErr
}
