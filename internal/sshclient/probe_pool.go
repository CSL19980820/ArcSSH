package sshclient

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"context"
	"errors"
	"sync"
	"time"
)

// Host-list metric probing runs every few seconds. Redoing TCP + SSH handshake +
// authentication on every round is slow and often blows the per-round deadline,
// so probe transports are pooled per host and reused until they go idle.
const (
	probeIdleTTL       = 60 * time.Second
	probeReapInterval  = 20 * time.Second
	defaultProbeDialTO = 10 * time.Second
)

type probeConn struct {
	conn     *Connection
	binding  string
	dead     chan struct{}
	inUse    int
	lastUsed time.Time
	retired  bool
}

func (p *probeConn) alive() bool {
	select {
	case <-p.dead:
		return false
	default:
		return true
	}
}

type probePool struct {
	mu      sync.Mutex
	conns   map[string]*probeConn
	dialMu  map[string]*sync.Mutex
	started bool
	closed  bool
}

// Binding returns the route hash used to detect host/jump/proxy/auth changes.
func (d *Dialer) Binding(h model.HostConfig) (string, error) {
	chain, err := d.chain(h)
	if err != nil {
		return "", err
	}
	return store.ChainHash(chain)
}

// WithProbeHost runs fn on a reusable SSH transport for background probing.
// An already-open interactive session is preferred; otherwise a pooled probe
// connection is reused (with transparent one-shot redial if the idle pooled
// transport went stale during network jitter) or dialed with dialTimeout.
func (m *Manager) WithProbeHost(ctx context.Context, h model.HostConfig, dialTimeout time.Duration, fn func(context.Context, *Connection) error) error {
	if existing, sessionCtx, release := m.borrowHost(h.ID, ""); existing != nil {
		defer release()
		merged, cancel := context.WithCancel(ctx)
		defer cancel()
		stop := context.AfterFunc(sessionCtx, cancel)
		defer stop()
		return fn(merged, existing.conn)
	}
	pc, reused, err := m.acquireProbeConn(ctx, h, dialTimeout)
	if err != nil {
		return err
	}
	err = fn(ctx, pc.conn)
	if err != nil && reused && ctx.Err() == nil {
		m.invalidateProbeConn(h.ID, pc)
		m.releaseProbeConn(h.ID, pc)
		pc2, _, dialErr := m.acquireProbeConn(ctx, h, dialTimeout)
		if dialErr != nil {
			return err
		}
		defer m.releaseProbeConn(h.ID, pc2)
		return fn(ctx, pc2.conn)
	}
	if err != nil && ctx.Err() == nil {
		m.invalidateProbeConn(h.ID, pc)
	}
	m.releaseProbeConn(h.ID, pc)
	return err
}

func (m *Manager) probeDialLock(hostID string) (*sync.Mutex, error) {
	p := &m.probes
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || m.ctx == nil || m.ctx.Err() != nil {
		return nil, errors.New("SSH manager is closed")
	}
	if p.conns == nil {
		p.conns = make(map[string]*probeConn)
		p.dialMu = make(map[string]*sync.Mutex)
	}
	if !p.started {
		p.started = true
		m.lifecycle.Add(1)
		go m.reapProbeConns()
	}
	lock := p.dialMu[hostID]
	if lock == nil {
		lock = &sync.Mutex{}
		p.dialMu[hostID] = lock
	}
	return lock, nil
}

func (m *Manager) acquireProbeConn(ctx context.Context, h model.HostConfig, dialTimeout time.Duration) (*probeConn, bool, error) {
	binding, err := m.Dialer.Binding(h)
	if err != nil {
		return nil, false, err
	}
	lock, err := m.probeDialLock(h.ID)
	if err != nil {
		return nil, false, err
	}
	// One dial per host at a time; concurrent callers reuse the winner's transport.
	lock.Lock()
	defer lock.Unlock()

	p := &m.probes
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, false, errors.New("SSH manager is closed")
	}
	if pc := p.conns[h.ID]; pc != nil {
		if pc.binding == binding && pc.alive() && !pc.retired {
			pc.inUse++
			pc.lastUsed = time.Now()
			p.mu.Unlock()
			return pc, true, nil
		}
		delete(p.conns, h.ID)
		m.retireLocked(pc)
	}
	p.mu.Unlock()

	if dialTimeout <= 0 {
		dialTimeout = defaultProbeDialTO
	}
	dialCtx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	conn, err := m.Dialer.connectBound(dialCtx, h, false, false, "")
	if err != nil {
		return nil, false, err
	}
	pc := &probeConn{conn: conn, binding: binding, dead: make(chan struct{}), inUse: 1, lastUsed: time.Now()}
	go func() {
		_ = conn.Client.Wait()
		close(pc.dead)
	}()

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		conn.Close()
		return nil, false, errors.New("SSH manager is closed")
	}
	p.conns[h.ID] = pc
	return pc, false, nil
}

func (m *Manager) invalidateProbeConn(hostID string, pc *probeConn) {
	p := &m.probes
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.conns[hostID] == pc {
		delete(p.conns, hostID)
	}
	m.retireLocked(pc)
}

func (m *Manager) releaseProbeConn(hostID string, pc *probeConn) {
	p := &m.probes
	p.mu.Lock()
	defer p.mu.Unlock()
	pc.inUse--
	pc.lastUsed = time.Now()
	if pc.retired {
		if pc.inUse == 0 {
			go pc.conn.Close()
		}
		return
	}
	if !pc.alive() {
		if p.conns[hostID] == pc {
			delete(p.conns, hostID)
		}
		m.retireLocked(pc)
	}
}

// retireLocked closes pc now if idle, or once its last user releases it.
func (m *Manager) retireLocked(pc *probeConn) {
	if pc.retired {
		return
	}
	pc.retired = true
	if pc.inUse == 0 {
		go pc.conn.Close()
	}
}

func (m *Manager) reapProbeConns() {
	defer m.lifecycle.Done()
	ticker := time.NewTicker(probeReapInterval)
	defer ticker.Stop()
	for {
		select {
		case <-m.ctx.Done():
			m.closeProbeConns()
			return
		case <-ticker.C:
		}
		now := time.Now()
		p := &m.probes
		p.mu.Lock()
		for id, pc := range p.conns {
			if pc.inUse == 0 && (now.Sub(pc.lastUsed) >= probeIdleTTL || !pc.alive()) {
				delete(p.conns, id)
				m.retireLocked(pc)
			}
		}
		p.mu.Unlock()
	}
}

func (m *Manager) closeProbeConns() {
	p := &m.probes
	p.mu.Lock()
	p.closed = true
	conns := p.conns
	p.conns = nil
	p.mu.Unlock()
	for _, pc := range conns {
		pc.conn.Close()
	}
}
