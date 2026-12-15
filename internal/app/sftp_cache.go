package app

import (
	"arcssh/internal/model"
	"context"
	"path"
	"strings"
	"sync"
	"time"
)

const (
	sftpDirCacheLimitPerSession = 256
	sftpDirCacheTTL             = 8 * time.Second
	sftpBatchMaxDirs            = 24
	sftpBatchWorkers            = 6
	sftpFgYieldWaitMax          = 150 * time.Millisecond
)

func isCacheDriveLetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isWindowsDriveRootCache(norm string) bool {
	return len(norm) == 4 && norm[0] == '/' && isCacheDriveLetter(norm[1]) && norm[2] == ':' && norm[3] == '/'
}

func normalizeRemoteCachePath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "/"
	}
	s = strings.ReplaceAll(s, `\`, "/")
	var drive, rest string
	switch {
	case len(s) >= 3 && s[0] == '/' && isCacheDriveLetter(s[1]) && s[2] == ':' && (len(s) == 3 || s[3] == '/'):
		drive = strings.ToUpper(s[1:2])
		rest = s[3:]
	case len(s) >= 2 && isCacheDriveLetter(s[0]) && s[1] == ':' && (len(s) == 2 || s[2] == '/'):
		drive = strings.ToUpper(s[0:1])
		rest = s[2:]
	default:
		clean := path.Clean(s)
		if clean == "." || clean == "" {
			return "/"
		}
		return clean
	}
	sub := path.Clean("/" + rest)
	if sub == "/" || sub == "" || sub == "." {
		return "/" + drive + ":/"
	}
	return "/" + drive + ":" + sub
}

func parentRemoteCachePath(raw string) string {
	norm := normalizeRemoteCachePath(raw)
	if norm == "/" || isWindowsDriveRootCache(norm) {
		return norm
	}
	trimmed := strings.TrimRight(norm, "/")
	idx := strings.LastIndexByte(trimmed, '/')
	if len(norm) >= 4 && norm[0] == '/' && isCacheDriveLetter(norm[1]) && norm[2] == ':' {
		if idx <= 3 {
			return norm[:4]
		}
		return trimmed[:idx]
	}
	if idx <= 0 {
		return "/"
	}
	return trimmed[:idx]
}

func isSameOrSubCachePath(candidate, parent string) bool {
	if candidate == parent {
		return true
	}
	if parent == "/" {
		return strings.HasPrefix(candidate, "/")
	}
	if strings.HasSuffix(parent, "/") {
		return strings.HasPrefix(candidate, parent)
	}
	return strings.HasPrefix(candidate, parent+"/")
}

type cachedSftpDir struct {
	key        string
	normDir    string
	allEntries []model.SftpEntry
	fetchedAt  time.Time
	lastUsed   int64
}

type sftpDirFlight struct {
	done        chan struct{}
	normDir     string
	allEntries  []model.SftpEntry
	err         error
	invalidated bool
}

type sftpSessionDirBucket struct {
	mu        sync.Mutex
	entries   map[string]*cachedSftpDir
	inflight  map[string]*sftpDirFlight
	useSeq    int64
	fgActive  int
	fgClearCh chan struct{}
}

func newSftpSessionDirBucket() *sftpSessionDirBucket {
	return &sftpSessionDirBucket{
		entries:  make(map[string]*cachedSftpDir),
		inflight: make(map[string]*sftpDirFlight),
	}
}

type sftpDirCache struct {
	mu       sync.Mutex
	sessions map[string]*sftpSessionDirBucket
}

func newSftpDirCache() *sftpDirCache {
	return &sftpDirCache{
		sessions: make(map[string]*sftpSessionDirBucket),
	}
}

func makeCacheKey(enc, normDir string) string {
	return enc + "\x00" + normDir
}

func (c *sftpDirCache) getBucket(sessionID string, create bool) *sftpSessionDirBucket {
	if c == nil || sessionID == "" {
		return nil
	}
	c.mu.Lock()
	b := c.sessions[sessionID]
	if b == nil && create {
		b = newSftpSessionDirBucket()
		c.sessions[sessionID] = b
	}
	c.mu.Unlock()
	return b
}

func (c *sftpDirCache) clearBucketLocked(b *sftpSessionDirBucket) {
	b.mu.Lock()
	clear(b.entries)
	for k, f := range b.inflight {
		f.invalidated = true
		delete(b.inflight, k)
	}
	if b.fgClearCh != nil {
		close(b.fgClearCh)
		b.fgClearCh = nil
	}
	b.fgActive = 0
	b.mu.Unlock()
}

func (c *sftpDirCache) clearSession(sessionID string) {
	if c == nil || sessionID == "" {
		return
	}
	c.mu.Lock()
	b := c.sessions[sessionID]
	delete(c.sessions, sessionID)
	c.mu.Unlock()
	if b != nil {
		c.clearBucketLocked(b)
	}
}

func (c *sftpDirCache) clearAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	buckets := make([]*sftpSessionDirBucket, 0, len(c.sessions))
	for id, b := range c.sessions {
		buckets = append(buckets, b)
		delete(c.sessions, id)
	}
	c.mu.Unlock()
	for _, b := range buckets {
		c.clearBucketLocked(b)
	}
}

func (c *sftpDirCache) beginForeground(sessionID string) func() {
	b := c.getBucket(sessionID, true)
	if b == nil {
		return func() {}
	}
	b.mu.Lock()
	b.fgActive++
	if b.fgClearCh == nil {
		b.fgClearCh = make(chan struct{})
	}
	b.mu.Unlock()
	return sync.OnceFunc(func() {
		b.mu.Lock()
		if b.fgActive > 0 {
			b.fgActive--
		}
		if b.fgActive == 0 && b.fgClearCh != nil {
			close(b.fgClearCh)
			b.fgClearCh = nil
		}
		b.mu.Unlock()
	})
}

func (c *sftpDirCache) waitForegroundYield(ctx context.Context, sessionID string) {
	b := c.getBucket(sessionID, false)
	if b == nil {
		return
	}
	b.mu.Lock()
	ch := b.fgClearCh
	b.mu.Unlock()
	if ch == nil {
		return
	}
	timer := time.NewTimer(sftpFgYieldWaitMax)
	defer timer.Stop()
	select {
	case <-ch:
	case <-ctx.Done():
	case <-timer.C:
	}
}

func (c *sftpDirCache) lookupFresh(sessionID, enc, normDir string, ttl time.Duration) ([]model.SftpEntry, bool) {
	b := c.getBucket(sessionID, false)
	if b == nil {
		return nil, false
	}
	key := makeCacheKey(enc, normDir)
	b.mu.Lock()
	defer b.mu.Unlock()
	rec, ok := b.entries[key]
	if !ok {
		return nil, false
	}
	if ttl > 0 && time.Since(rec.fetchedAt) > ttl {
		return nil, false
	}
	b.useSeq++
	rec.lastUsed = b.useSeq
	return rec.allEntries, true
}

func (b *sftpSessionDirBucket) storeLocked(key, normDir string, entries []model.SftpEntry) {
	b.useSeq++
	b.entries[key] = &cachedSftpDir{
		key:        key,
		normDir:    normDir,
		allEntries: entries,
		fetchedAt:  time.Now(),
		lastUsed:   b.useSeq,
	}
	for len(b.entries) > sftpDirCacheLimitPerSession {
		var oldestKey string
		var oldestUse int64
		first := true
		for k, v := range b.entries {
			if k == key {
				continue
			}
			if first || v.lastUsed < oldestUse {
				oldestKey = k
				oldestUse = v.lastUsed
				first = false
			}
		}
		if oldestKey == "" {
			break
		}
		delete(b.entries, oldestKey)
	}
}

func (c *sftpDirCache) fetchSingleflight(
	ctx context.Context,
	sessionID, enc, normDir string,
	allowCache bool,
	ttl time.Duration,
	loader func() ([]model.SftpEntry, error),
) ([]model.SftpEntry, error) {
	b := c.getBucket(sessionID, true)
	if b == nil {
		return loader()
	}
	key := makeCacheKey(enc, normDir)

	b.mu.Lock()
	if allowCache {
		if rec, ok := b.entries[key]; ok && (ttl <= 0 || time.Since(rec.fetchedAt) <= ttl) {
			b.useSeq++
			rec.lastUsed = b.useSeq
			cached := rec.allEntries
			b.mu.Unlock()
			return cached, nil
		}
	}
	if existing := b.inflight[key]; existing != nil && !existing.invalidated {
		b.mu.Unlock()
		select {
		case <-existing.done:
			return existing.allEntries, existing.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	flight := &sftpDirFlight{
		done:    make(chan struct{}),
		normDir: normDir,
	}
	b.inflight[key] = flight
	b.mu.Unlock()

	var (
		entries []model.SftpEntry
		err     error
	)
	func() {
		defer func() {
			if r := recover(); r != nil {
				b.mu.Lock()
				if b.inflight[key] == flight {
					delete(b.inflight, key)
				}
				b.mu.Unlock()
				close(flight.done)
				panic(r)
			}
		}()
		entries, err = loader()
	}()

	b.mu.Lock()
	flight.allEntries = entries
	flight.err = err
	if !flight.invalidated && err == nil {
		b.storeLocked(key, normDir, entries)
	}
	if b.inflight[key] == flight {
		delete(b.inflight, key)
	}
	b.mu.Unlock()
	close(flight.done)

	return entries, err
}

func (c *sftpDirCache) invalidateDir(sessionID, remotePath string) {
	b := c.getBucket(sessionID, false)
	if b == nil {
		return
	}
	normDir := normalizeRemoteCachePath(remotePath)
	b.mu.Lock()
	for k, v := range b.entries {
		if v.normDir == normDir {
			delete(b.entries, k)
		}
	}
	for k, f := range b.inflight {
		if f.normDir == normDir {
			f.invalidated = true
			delete(b.inflight, k)
		}
	}
	b.mu.Unlock()
}

func (c *sftpDirCache) invalidateTree(sessionID, remotePath string) {
	b := c.getBucket(sessionID, false)
	if b == nil {
		return
	}
	norm := normalizeRemoteCachePath(remotePath)
	parent := parentRemoteCachePath(norm)
	b.mu.Lock()
	for k, v := range b.entries {
		if v.normDir == parent || isSameOrSubCachePath(v.normDir, norm) {
			delete(b.entries, k)
		}
	}
	for k, f := range b.inflight {
		if f.normDir == parent || isSameOrSubCachePath(f.normDir, norm) {
			f.invalidated = true
			delete(b.inflight, k)
		}
	}
	b.mu.Unlock()
}
