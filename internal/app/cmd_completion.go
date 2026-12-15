package app

import (
	"arcssh/internal/cmdhist"
	"arcssh/internal/completion"
	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"
	"arcssh/internal/sshclient"
	"container/list"
	"context"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	compSftpCacheMaxDirs = 32
	compSftpCacheTTL     = 15 * time.Second
	compSftpReadTimeout  = 1500 * time.Millisecond
	compSftpMaxPerDir    = 128
	compMaxSuggestions   = 50
)

type compPathEntry struct {
	Name  string
	IsDir bool
}

type compPathCacheItem struct {
	key       string
	entries   []compPathEntry
	fetchedAt time.Time
	elem      *list.Element
}

type compPathCache struct {
	mu    sync.Mutex
	items map[string]*compPathCacheItem
	lru   *list.List
}

func newCompPathCache() *compPathCache {
	return &compPathCache{
		items: make(map[string]*compPathCacheItem),
		lru:   list.New(),
	}
}

func (c *compPathCache) get(key string) ([]compPathEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	item, ok := c.items[key]
	if !ok {
		return nil, false
	}
	if time.Since(item.fetchedAt) > compSftpCacheTTL {
		c.lru.Remove(item.elem)
		delete(c.items, key)
		return nil, false
	}
	c.lru.MoveToFront(item.elem)
	return item.entries, true
}

func (c *compPathCache) put(key string, entries []compPathEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if existing, ok := c.items[key]; ok {
		existing.entries = entries
		existing.fetchedAt = time.Now()
		c.lru.MoveToFront(existing.elem)
		return
	}
	item := &compPathCacheItem{
		key:       key,
		entries:   entries,
		fetchedAt: time.Now(),
	}
	item.elem = c.lru.PushFront(item)
	c.items[key] = item
	for c.lru.Len() > compSftpCacheMaxDirs {
		back := c.lru.Back()
		if back == nil {
			break
		}
		ev := back.Value.(*compPathCacheItem)
		c.lru.Remove(back)
		delete(c.items, ev.key)
	}
}

func (c *compPathCache) clearSession(sessionID string) {
	if c == nil || sessionID == "" {
		return
	}
	prefix := sessionID + "\x00"
	c.mu.Lock()
	for k, item := range c.items {
		if strings.HasPrefix(k, prefix) {
			c.lru.Remove(item.elem)
			delete(c.items, k)
		}
	}
	c.mu.Unlock()
}

type cmdCompState struct {
	histQueue *cmdhist.Queue
	histStore *cmdhist.Store
	pathCache *compPathCache
}

var (
	cmdCompMu    sync.Mutex
	cmdCompByApp = make(map[*App]*cmdCompState)
)

func (a *App) ensureCmdCompState() (*cmdCompState, error) {
	if a == nil {
		return nil, errors.New("app is nil")
	}
	cmdCompMu.Lock()
	defer cmdCompMu.Unlock()
	if st, ok := cmdCompByApp[a]; ok {
		return st, nil
	}
	dir := filepath.Join(a.dataDir, "cmdhist")
	hs, err := cmdhist.OpenStore(dir)
	if err != nil {
		return nil, err
	}
	q := cmdhist.NewQueue(hs)
	st := &cmdCompState{
		histQueue: q,
		histStore: hs,
		pathCache: newCompPathCache(),
	}
	cmdCompByApp[a] = st
	return st, nil
}

func (a *App) shutdownCmdHist() {
	if a == nil {
		return
	}
	cmdCompMu.Lock()
	st := cmdCompByApp[a]
	delete(cmdCompByApp, a)
	cmdCompMu.Unlock()
	if st != nil {
		if st.histQueue != nil {
			_ = st.histQueue.Close()
		}
		if st.histStore != nil {
			_ = st.histStore.Close()
		}
	}
}

// RecordCommandHistory 将交互终端输入的命令行安全写入对应主机（或全局）异步命令历史分片。
func (a *App) RecordCommandHistory(hostID, cmd, scope string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" || len(trimmed) > cmdhist.MaxCommand {
		return nil
	}
	if cmdhist.Secret(trimmed) || cmdhist.PasswordPrompt(trimmed) {
		return nil
	}
	st, err := a.ensureCmdCompState()
	if err != nil {
		return err
	}
	key := strings.TrimSpace(hostID)
	if strings.EqualFold(strings.TrimSpace(scope), "global") || key == "" {
		key = "_global"
	}
	return st.histQueue.Record(key, trimmed, time.Now())
}

// SuggestCompletions 融合后端异步命令历史、快捷片段、静态 CLI 目录与轻量 SFTP 路径（带独立 LRU 缓存）。
func (a *App) SuggestCompletions(sessionID, hostID, prefix, cwd string) ([]model.CommandCompletionItem, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	st, err := a.ensureCmdCompState()
	if err != nil {
		return nil, err
	}

	resolvedHostID := strings.TrimSpace(hostID)
	if resolvedHostID == "" && strings.TrimSpace(sessionID) != "" {
		if h, ok := a.sessionHostConfig(sessionID); ok {
			resolvedHostID = h.ID
		}
	}

	candidates := make([]model.CommandCompletionItem, 0, 32)
	linePrefix := prefix
	trimmedPrefix := strings.TrimSpace(prefix)

	// 1. 命令历史来源（当前主机优先 + 全局兜底）
	if resolvedHostID != "" {
		if entries, err := st.histQueue.Suggest(resolvedHostID, trimmedPrefix, 20); err == nil {
			for _, e := range entries {
				if cmdhist.Secret(e.Command) {
					continue
				}
				score := 220 + min(e.Count*5, 60)
				candidates = append(candidates, model.CommandCompletionItem{
					Label:        e.Command,
					InsertText:   e.Command,
					Kind:         "history",
					Detail:       fmt.Sprintf("history · %d次", e.Count),
					Score:        score,
					ReplaceStart: 0,
					ReplaceEnd:   len(linePrefix),
				})
			}
		}
	}
	if entries, err := st.histQueue.Suggest("_global", trimmedPrefix, 10); err == nil {
		for _, e := range entries {
			if cmdhist.Secret(e.Command) {
				continue
			}
			candidates = append(candidates, model.CommandCompletionItem{
				Label:        e.Command,
				InsertText:   e.Command,
				Kind:         "history",
				Detail:       fmt.Sprintf("global · %d次", e.Count),
				Score:        200 + min(e.Count*4, 40),
				ReplaceStart: 0,
				ReplaceEnd:   len(linePrefix),
			})
		}
	}

	// 2. 快捷指令片段来源
	if a.store != nil {
		if snippets, sErr := a.store.ListSnippets(); sErr == nil {
			lowerTrimmed := strings.ToLower(trimmedPrefix)
			for _, snip := range snippets {
				body := strings.TrimSpace(snip.Body)
				if body == "" {
					continue
				}
				matched := false
				if lowerTrimmed == "" {
					matched = snip.Pinned
				} else {
					matched = strings.Contains(strings.ToLower(snip.Name), lowerTrimmed) ||
						strings.HasPrefix(strings.ToLower(body), lowerTrimmed) ||
						(snip.Shortkey != "" && strings.HasPrefix(strings.ToLower(snip.Shortkey), lowerTrimmed))
				}
				if !matched {
					continue
				}
				score := 180
				if snip.Pinned {
					score += 20
				}
				firstLine, _, _ := strings.Cut(body, "\n")
				candidates = append(candidates, model.CommandCompletionItem{
					Label:        snip.Name,
					InsertText:   body,
					Kind:         "snippet",
					Detail:       firstLine,
					Description:  snip.Folder,
					Score:        score,
					ReplaceStart: 0,
					ReplaceEnd:   len(linePrefix),
				})
			}
		}
	}

	// 3. 静态 CLI 子命令与标志目录补全
	suppressed := false
	if trimmedPrefix != "" {
		cliItems, sup := completion.CompleteForTerminal(linePrefix)
		suppressed = sup
		if !suppressed {
			candidates = append(candidates, cliItems...)
		}
	}

	// 4. 轻量远程 SFTP 路径补全（仅在输入含路径倾向且未被上下文抑制时启用）
	if !suppressed && strings.TrimSpace(sessionID) != "" {
		if pathItems := a.completeRemotePathWithCache(st.pathCache, sessionID, linePrefix, cwd); len(pathItems) > 0 {
			candidates = append(candidates, pathItems...)
		}
	}

	// 去重合并 + 按分值降序排序 + 截断
	dedup := make(map[string]model.CommandCompletionItem, len(candidates))
	for _, item := range candidates {
		if item.InsertText == "" {
			continue
		}
		dk := fmt.Sprintf("%d:%d:%s", item.ReplaceStart, item.ReplaceEnd, item.InsertText)
		if prev, ok := dedup[dk]; !ok || item.Score > prev.Score {
			dedup[dk] = item
		}
	}
	merged := make([]model.CommandCompletionItem, 0, len(dedup))
	for _, item := range dedup {
		merged = append(merged, item)
	}
	sort.SliceStable(merged, func(i, j int) bool {
		if merged[i].Score != merged[j].Score {
			return merged[i].Score > merged[j].Score
		}
		return merged[i].Label < merged[j].Label
	})
	if len(merged) > compMaxSuggestions {
		merged = merged[:compMaxSuggestions]
	}
	return merged, nil
}

func splitCompletionPathToken(linePrefix string) (token string, tokenStart int, looksLikeArg bool) {
	if linePrefix == "" {
		return "", 0, false
	}
	lastSpace := strings.LastIndexAny(linePrefix, " \t")
	if lastSpace < 0 {
		token = linePrefix
		tokenStart = 0
		looksLikeArg = strings.Contains(token, "/")
		return token, tokenStart, looksLikeArg
	}
	token = linePrefix[lastSpace+1:]
	tokenStart = lastSpace + 1
	looksLikeArg = !strings.HasPrefix(token, "-")
	return token, tokenStart, looksLikeArg
}

func (a *App) completeRemotePathWithCache(cache *compPathCache, sessionID, linePrefix, cwd string) []model.CommandCompletionItem {
	token, tokenStart, shouldTry := splitCompletionPathToken(linePrefix)
	if !shouldTry {
		return nil
	}
	if !strings.Contains(token, "/") && strings.TrimSpace(cwd) == "" && tokenStart == 0 {
		return nil
	}

	var dirPart, leafPrefix, typedPrefix string
	if idx := strings.LastIndexByte(token, '/'); idx >= 0 {
		typedPrefix = token[:idx+1]
		leafPrefix = token[idx+1:]
		rawDir := token[:idx]
		if rawDir == "" {
			dirPart = "/"
		} else if strings.HasPrefix(rawDir, "/") {
			dirPart = path.Clean(rawDir)
		} else if strings.HasPrefix(rawDir, "~") {
			// 未展开远端家目录时由 SFTP "." 无法直接定位；跳过或仅当路径已确定
			if rawDir == "~" {
				dirPart = "."
			} else {
				return nil
			}
		} else if strings.TrimSpace(cwd) != "" {
			dirPart = path.Join(cwd, rawDir)
		} else {
			dirPart = path.Clean(rawDir)
		}
	} else {
		typedPrefix = ""
		leafPrefix = token
		if strings.TrimSpace(cwd) != "" {
			dirPart = path.Clean(cwd)
		} else {
			dirPart = "."
		}
	}

	enc := a.effectiveFilenameEncoding(sessionID)
	cacheKey := sessionID + "\x00" + enc + "\x00" + dirPart
	entries, ok := cache.get(cacheKey)
	if !ok {
		var fetched []compPathEntry
		rawDir := fileops.EncodeRemoteFilename(dirPart, enc)
		ctx, cancel := context.WithTimeout(a.ctx, compSftpReadTimeout)
		defer cancel()
		_ = a.withSession(sessionID, func(sCtx context.Context, session *sshclient.Session) error {
			// 仅用带超时的轻读取，避免慢连接阻塞补全请求
			done := make(chan error, 1)
			go func() {
				c, err := session.SFTP()
				if err != nil {
					done <- err
					return
				}
				infos, err := c.ReadDir(rawDir)
				if err != nil {
					done <- err
					return
				}
				limit := min(len(infos), compSftpMaxPerDir)
				list := make([]compPathEntry, 0, limit)
				for i := 0; i < limit; i++ {
					name := infos[i].Name()
					if enc != "utf-8" {
						name = fileops.DecodeRemoteFilename(name, enc)
					}
					list = append(list, compPathEntry{
						Name:  name,
						IsDir: infos[i].IsDir(),
					})
				}
				fetched = list
				done <- nil
			}()
			select {
			case rErr := <-done:
				return rErr
			case <-ctx.Done():
				return ctx.Err()
			case <-sCtx.Done():
				return sCtx.Err()
			}
		})
		if fetched == nil {
			return nil
		}
		cache.put(cacheKey, fetched)
		entries = fetched
	}

	showHidden := strings.HasPrefix(leafPrefix, ".")
	out := make([]model.CommandCompletionItem, 0, len(entries))
	for _, e := range entries {
		if !showHidden && strings.HasPrefix(e.Name, ".") {
			continue
		}
		if leafPrefix != "" && !strings.HasPrefix(e.Name, leafPrefix) {
			continue
		}
		insert := typedPrefix + e.Name
		detail := "file"
		if e.IsDir {
			insert += "/"
			detail = "dir"
		}
		out = append(out, model.CommandCompletionItem{
			Label:        e.Name,
			InsertText:   insert,
			Kind:         "path",
			Detail:       detail,
			Score:        150,
			ReplaceStart: tokenStart,
			ReplaceEnd:   len(linePrefix),
		})
	}
	return out
}
