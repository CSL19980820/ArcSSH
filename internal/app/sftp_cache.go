package app

import (
	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"
	"container/list"
	"context"
	"path"
	"strings"
	"sync"
	"time"
)

const (
	sftpDirCacheLimitPerSession = 256
	sftpDirCacheMaxBytes        = int64(32 << 20) // 32 MiB 全局目录缓存上限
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
	// 首尾空格属于文件名，缓存键不能把它和相邻的同名文件合并。
	s := raw
	if s == "" {
		return "/"
	}
	s = fileops.RemotePathSlashes(s)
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

func estimateSftpDirBytes(key, normDir string, entries []model.SftpEntry) int64 {
	total := int64(128 + len(key) + len(normDir))
	for i := range entries {
		e := &entries[i]
		total += int64(160 + len(e.Name) + len(e.Path) + len(e.RawPath) + len(e.LinkTarget) + len(e.Mode) + len(e.PermOctal))
	}
	return total
}

type cachedSftpDir struct {
	sessionID  string
	key        string
	normDir    string
	allEntries []model.SftpEntry
	fetchedAt  time.Time
	sizeBytes  int64
	lruElem    *list.Element
}

type sftpDirFlight struct {
	done        chan struct{}
	normDir     string
	allEntries  []model.SftpEntry
	err         error
	invalidated bool
}

type sftpSessionDirBucket struct {
	mu           sync.Mutex
	entries      map[string]*cachedSftpDir // 受外层 sftpDirCache.mu 保护
	inflight     map[string]*sftpDirFlight
	asyncCancels map[string]context.CancelFunc // 受 b.mu 保护
	fgActive     int
	fgClearCh    chan struct{}
}

func newSftpSessionDirBucket() *sftpSessionDirBucket {
	return &sftpSessionDirBucket{
		entries:      make(map[string]*cachedSftpDir),
		inflight:     make(map[string]*sftpDirFlight),
		asyncCancels: make(map[string]context.CancelFunc),
	}
}

type sftpDirCache struct {
	mu         sync.Mutex
	sessions   map[string]*sftpSessionDirBucket
	lru        *list.List // 前端最近使用，后端最久未用
	totalBytes int64
	maxBytes   int64
}

func newSftpDirCache() *sftpDirCache {
	return newSftpDirCacheWithMaxBytes(sftpDirCacheMaxBytes)
}

func newSftpDirCacheWithMaxBytes(maxBytes int64) *sftpDirCache {
	if maxBytes <= 0 {
		maxBytes = sftpDirCacheMaxBytes
	}
	return &sftpDirCache{
		sessions: make(map[string]*sftpSessionDirBucket),
		lru:      list.New(),
		maxBytes: maxBytes,
	}
}

func makeCacheKey(enc, normDir string) string {
	return enc + "\x00" + normDir
}

func (c *sftpDirCache) TotalBytes() int64 {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	n := c.totalBytes
	c.mu.Unlock()
	return n
}

func (c *sftpDirCache) Len() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	n := c.lru.Len()
	c.mu.Unlock()
	return n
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

func (c *sftpDirCache) removeCachedRecordLocked(b *sftpSessionDirBucket, rec *cachedSftpDir) {
	if rec == nil {
		return
	}
	if rec.lruElem != nil {
		c.lru.Remove(rec.lruElem)
		rec.lruElem = nil
	}
	c.totalBytes -= rec.sizeBytes
	if c.totalBytes < 0 {
		c.totalBytes = 0
	}
	if b != nil {
		delete(b.entries, rec.key)
	}
}

func (c *sftpDirCache) evictIfNeededLocked(b *sftpSessionDirBucket, protected *cachedSftpDir) {
	for b != nil && len(b.entries) > sftpDirCacheLimitPerSession {
		var oldest *cachedSftpDir
		for elem := c.lru.Back(); elem != nil; elem = elem.Prev() {
			rec := elem.Value.(*cachedSftpDir)
			if rec != protected && rec.sessionID == protected.sessionID {
				oldest = rec
				break
			}
		}
		if oldest == nil {
			break
		}
		c.removeCachedRecordLocked(b, oldest)
	}
	for c.totalBytes > c.maxBytes && c.lru.Len() > 1 {
		elem := c.lru.Back()
		if elem == nil {
			break
		}
		rec := elem.Value.(*cachedSftpDir)
		if rec == protected {
			if elem.Prev() == nil {
				break
			}
			rec = elem.Prev().Value.(*cachedSftpDir)
		}
		c.removeCachedRecordLocked(c.sessions[rec.sessionID], rec)
	}
}

func (c *sftpDirCache) storeEntry(sessionID, key, normDir string, entries []model.SftpEntry) {
	if c == nil || sessionID == "" {
		return
	}
	sizeBytes := estimateSftpDirBytes(key, normDir, entries)
	c.mu.Lock()
	defer c.mu.Unlock()
	b := c.sessions[sessionID]
	if b == nil {
		b = newSftpSessionDirBucket()
		c.sessions[sessionID] = b
	}
	if existing, ok := b.entries[key]; ok {
		c.totalBytes -= existing.sizeBytes
		existing.allEntries = entries
		existing.fetchedAt = time.Now()
		existing.sizeBytes = sizeBytes
		c.totalBytes += sizeBytes
		c.lru.MoveToFront(existing.lruElem)
		c.evictIfNeededLocked(b, existing)
		return
	}
	rec := &cachedSftpDir{
		sessionID:  sessionID,
		key:        key,
		normDir:    normDir,
		allEntries: entries,
		fetchedAt:  time.Now(),
		sizeBytes:  sizeBytes,
	}
	rec.lruElem = c.lru.PushFront(rec)
	b.entries[key] = rec
	c.totalBytes += sizeBytes
	c.evictIfNeededLocked(b, rec)
}

func (c *sftpDirCache) cancelFlightBucket(b *sftpSessionDirBucket) {
	if b == nil {
		return
	}
	b.mu.Lock()
	for k, f := range b.inflight {
		f.invalidated = true
		delete(b.inflight, k)
	}
	for k, cancel := range b.asyncCancels {
		if cancel != nil {
			cancel()
		}
		delete(b.asyncCancels, k)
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
	if b != nil {
		for _, rec := range b.entries {
			if rec.lruElem != nil {
				c.lru.Remove(rec.lruElem)
				rec.lruElem = nil
			}
			c.totalBytes -= rec.sizeBytes
		}
		clear(b.entries)
		if c.totalBytes < 0 {
			c.totalBytes = 0
		}
		delete(c.sessions, sessionID)
	}
	c.mu.Unlock()
	c.cancelFlightBucket(b)
}

func (c *sftpDirCache) clearAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	buckets := make([]*sftpSessionDirBucket, 0, len(c.sessions))
	for id, b := range c.sessions {
		buckets = append(buckets, b)
		clear(b.entries)
		delete(c.sessions, id)
	}
	c.lru.Init()
	c.totalBytes = 0
	c.mu.Unlock()
	for _, b := range buckets {
		c.cancelFlightBucket(b)
	}
}

func (c *sftpDirCache) registerAsyncCancel(sessionID, normDir string, cancel context.CancelFunc) {
	b := c.getBucket(sessionID, true)
	if b == nil {
		return
	}
	b.mu.Lock()
	if prev := b.asyncCancels[normDir]; prev != nil {
		prev()
	}
	if cancel != nil {
		b.asyncCancels[normDir] = cancel
	} else {
		delete(b.asyncCancels, normDir)
	}
	b.mu.Unlock()
}

func (c *sftpDirCache) cancelAsyncDir(sessionID, normDir string) {
	b := c.getBucket(sessionID, false)
	if b == nil {
		return
	}
	b.mu.Lock()
	if prev := b.asyncCancels[normDir]; prev != nil {
		prev()
		delete(b.asyncCancels, normDir)
	}
	b.mu.Unlock()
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
	if c == nil || sessionID == "" {
		return nil, false
	}
	key := makeCacheKey(enc, normDir)
	c.mu.Lock()
	defer c.mu.Unlock()
	b := c.sessions[sessionID]
	if b == nil {
		return nil, false
	}
	rec, ok := b.entries[key]
	if !ok {
		return nil, false
	}
	if ttl > 0 && time.Since(rec.fetchedAt) > ttl {
		return nil, false
	}
	c.lru.MoveToFront(rec.lruElem)
	return rec.allEntries, true
}

func (c *sftpDirCache) lookupRawPath(sessionID, enc, remotePath string) (string, bool) {
	if c == nil || sessionID == "" || remotePath == "" {
		return "", false
	}
	norm := normalizeRemoteCachePath(remotePath)
	parent := parentRemoteCachePath(norm)
	c.mu.Lock()
	defer c.mu.Unlock()
	b := c.sessions[sessionID]
	if b == nil {
		return "", false
	}
	matchInEntries := func(entries []model.SftpEntry) (string, bool) {
		var display, alias string
		for i := range entries {
			e := &entries[i]
			if e.RawPath == "" {
				continue
			}
			if e.RawPath == remotePath {
				return e.RawPath, true
			}
			if e.Path == remotePath && display == "" {
				display = e.RawPath
			} else if display == "" && alias == "" && normalizeRemoteCachePath(e.Path) == norm {
				alias = e.RawPath
			}
		}
		if display != "" {
			return display, true
		}
		return alias, alias != ""
	}
	if rec, ok := b.entries[makeCacheKey(enc, parent)]; ok {
		if raw, found := matchInEntries(rec.allEntries); found {
			return raw, true
		}
	}
	for key, rec := range b.entries {
		if rec.normDir == parent || !strings.HasPrefix(key, enc+"\x00") {
			continue
		}
		if raw, found := matchInEntries(rec.allEntries); found {
			return raw, true
		}
	}
	return "", false
}

// storeEntry 用新切片替换目录内容。在锁内只复制当前编码的切片头，匹配文件名不占用全局锁。
func (c *sftpDirCache) lookupRawPaths(sessionID, enc string, paths []string) []string {
	out := make([]string, len(paths))
	if c == nil || sessionID == "" {
		return out
	}
	c.mu.Lock()
	var dirs map[string][]model.SftpEntry
	if b := c.sessions[sessionID]; b != nil {
		dirs = make(map[string][]model.SftpEntry, len(b.entries))
		for key, rec := range b.entries {
			if strings.HasPrefix(key, enc+"\x00") {
				dirs[rec.normDir] = rec.allEntries
			}
		}
	}
	c.mu.Unlock()
	if len(dirs) == 0 {
		return out
	}

	// 仅记录本次请求的路径。原始字节精确命中优先于显示名，最后再尝试规范化别名。
	hits := make(map[string]string, len(paths))
	aliases := make(map[string]string)
	parents := make(map[string]struct{})
	for _, p := range paths {
		hits[p] = ""
		hits[normalizeRemoteCachePath(p)] = ""
		parents[parentRemoteCachePath(p)] = struct{}{}
	}
	scan := func(entries []model.SftpEntry) {
		for i := range entries {
			e := &entries[i]
			if e.RawPath == "" {
				continue
			}
			if _, ok := hits[e.RawPath]; ok {
				hits[e.RawPath] = e.RawPath
			}
			if hit, ok := hits[e.Path]; ok && hit == "" {
				hits[e.Path] = e.RawPath
			}
			if norm := normalizeRemoteCachePath(e.Path); norm != e.Path {
				if _, wanted := hits[norm]; wanted && aliases[norm] == "" {
					aliases[norm] = e.RawPath
				}
			}
		}
	}
	for parent := range parents {
		scan(dirs[parent])
		delete(dirs, parent)
	}
	// 旧编码目录可能按原始字节建键，条目却以解码后的路径显示。仅缺项时再扫其余目录一次。
	for _, p := range paths {
		if hits[p] == "" {
			for _, entries := range dirs {
				scan(entries)
			}
			break
		}
	}
	for i, p := range paths {
		out[i] = hits[p]
		if out[i] == "" {
			norm := normalizeRemoteCachePath(p)
			out[i] = hits[norm]
			if out[i] == "" {
				out[i] = aliases[norm]
			}
		}
	}
	return out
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

	if allowCache {
		if cached, ok := c.lookupFresh(sessionID, enc, normDir, ttl); ok {
			return cached, nil
		}
	}

	b.mu.Lock()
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
	shouldStore := !flight.invalidated && err == nil
	if b.inflight[key] == flight {
		delete(b.inflight, key)
	}
	b.mu.Unlock()
	if shouldStore {
		c.storeEntry(sessionID, key, normDir, entries)
	}
	close(flight.done)

	return entries, err
}

func (c *sftpDirCache) invalidateDir(sessionID, remotePath string) {
	norm := normalizeRemoteCachePath(remotePath)
	c.invalidateMatching(sessionID, func(dir string) bool { return dir == norm })
}

func (c *sftpDirCache) invalidateTree(sessionID, remotePath string) {
	norm := normalizeRemoteCachePath(remotePath)
	parent := parentRemoteCachePath(norm)
	c.invalidateMatching(sessionID, func(dir string) bool {
		return dir == parent || isSameOrSubCachePath(dir, norm)
	})
}

func (c *sftpDirCache) invalidateTrees(sessionID string, display, raw []string) {
	if c == nil || sessionID == "" || len(display) == 0 {
		return
	}
	if len(display) == 1 && display[0] == raw[0] {
		c.invalidateTree(sessionID, display[0])
		return
	}
	roots := make(map[string]struct{}, len(display))
	parents := make(map[string]struct{})
	add := func(p string) {
		roots[normalizeRemoteCachePath(p)] = struct{}{}
		parents[parentRemoteCachePath(p)] = struct{}{}
	}
	for i, p := range display {
		add(p)
		if raw[i] != p {
			add(raw[i])
		}
	}
	// 父目录只失效自身；删除目标失效整棵子树。沿每个缓存目录向上查，避免逐项扫描目录表。
	c.invalidateMatching(sessionID, func(dir string) bool {
		if _, ok := parents[dir]; ok {
			return true
		}
		for {
			if _, ok := roots[dir]; ok {
				return true
			}
			if dir == "/" || !strings.Contains(dir, "/") {
				return false
			}
			if isWindowsDriveRootCache(dir) {
				_, ok := roots["/"]
				return ok
			}
			dir = parentRemoteCachePath(dir)
		}
	})
}

func (c *sftpDirCache) invalidateMatching(sessionID string, matches func(string) bool) {
	if c == nil || sessionID == "" {
		return
	}
	var b *sftpSessionDirBucket
	c.mu.Lock()
	b = c.sessions[sessionID]
	if b != nil {
		for _, v := range b.entries {
			if matches(v.normDir) {
				c.removeCachedRecordLocked(b, v)
			}
		}
	}
	c.mu.Unlock()
	if b == nil {
		return
	}
	b.mu.Lock()
	for k, f := range b.inflight {
		if matches(f.normDir) {
			f.invalidated = true
			delete(b.inflight, k)
		}
	}
	for dir, cancel := range b.asyncCancels {
		if matches(dir) {
			if cancel != nil {
				cancel()
			}
			delete(b.asyncCancels, dir)
		}
	}
	b.mu.Unlock()
}
