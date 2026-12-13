//go:build !windows

package platform

import "sync"

var (
	attentionMu      sync.RWMutex
	attentionHandler func()
)

// RegisterAttentionHandler registers an optional host-level attention callback.
func RegisterAttentionHandler(fn func()) {
	attentionMu.Lock()
	attentionHandler = fn
	attentionMu.Unlock()
}

// RequestAttention invokes the registered host attention callback if set.
func RequestAttention() {
	attentionMu.RLock()
	fn := attentionHandler
	attentionMu.RUnlock()
	if fn != nil {
		fn()
	}
}
