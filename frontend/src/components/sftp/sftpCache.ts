import type { SftpEntry } from '@/types/arcssh'

export const SFTP_DIR_CACHE_LIMIT = 48
const MAX_CACHE_BUCKETS = 32
const MAX_NAV_SNAPSHOTS = 32

export const SFTP_ENTRY_UPDATED_EVENT = 'arcssh:sftp-entry-updated'
export const SFTP_REFRESH_EVENT = 'arcssh:sftp-refresh'
export const SFTP_CD_TERMINAL_EVENT = 'arcssh:sftp-cd-terminal'
export const SFTP_REVEAL_EVENT = 'arcssh:sftp-reveal'

export interface SftpEntryUpdatedDetail {
  sessionId: string
  path: string
  size?: number
  modTime?: number
  mode?: string
  permOctal?: string
}

export interface SftpCacheRecord {
  entries: SftpEntry[]
  updatedAt: number
}

export interface SftpNavSnapshot {
  currentDir: string
  expandedPaths: Record<string, boolean>
  historyStack: string[]
  historyIndex: number
}

export function normalizeRemotePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '') || '/'
}

export function joinRemote(dir: string, name: string): string {
  if (!dir || dir === '/') return `/${name}`
  return `${dir.replace(/\/+$/, '')}/${name}`
}

export function parentDir(path: string): string {
  if (!path || path === '/') return '/'
  const trimmed = path.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx <= 0 ? '/' : trimmed.slice(0, idx)
}

export function formatFileSize(size: number): string {
  if (!size || size <= 0) return '0 B'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} K`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} M`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} G`
}

export function formatModTime(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return '--'
  const d = new Date(tsMs)
  if (Number.isNaN(d.getTime())) return '--'
  const pad = (n: number) => String(n).padStart(2, '0')
  const y = d.getFullYear()
  const base = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return y === new Date().getFullYear() ? base : `${y}-${base}`
}

export function formatSymbolicPermissions(permOctal: string, isDir: boolean): string {
  const cleaned = permOctal.trim()
  if (!/^[0-7]{3,4}$/.test(cleaned)) return isDir ? 'drwxr-xr-x' : '-rw-r--r--'
  const bits = Number.parseInt(cleaned, 8)
  const rwx = (v: number) => `${v & 4 ? 'r' : '-'}${v & 2 ? 'w' : '-'}${v & 1 ? 'x' : '-'}`
  return `${isDir ? 'd' : '-'}${rwx((bits >> 6) & 7)}${rwx((bits >> 3) & 7)}${rwx(bits & 7)}`
}

export function makeSftpCacheBucketKey(sessionId: string, showHidden: boolean): string {
  return `${sessionId}|${showHidden ? '1' : '0'}`
}

// 按 sessionId + showHidden 隔离的模块级 LRU 目录缓存（每桶上限 48 条）
const dirBuckets = new Map<string, Map<string, SftpCacheRecord>>()
const navSnapshots = new Map<string, SftpNavSnapshot>()
const cacheListeners = new Set<(bucketKey: string) => void>()
const inFlightPrefetchByBucket = new Map<string, string>()

function notifyCacheBucket(bucketKey: string): void {
  for (const listener of cacheListeners) {
    listener(bucketKey)
  }
}

function getOrCreateBucket(bucketKey: string): Map<string, SftpCacheRecord> {
  const existing = dirBuckets.get(bucketKey)
  if (existing) {
    dirBuckets.delete(bucketKey)
    dirBuckets.set(bucketKey, existing)
    return existing
  }
  const created = new Map<string, SftpCacheRecord>()
  dirBuckets.set(bucketKey, created)
  if (dirBuckets.size > MAX_CACHE_BUCKETS) {
    const oldestBucketKey = dirBuckets.keys().next().value
    if (oldestBucketKey && oldestBucketKey !== bucketKey) {
      dirBuckets.delete(oldestBucketKey)
    }
  }
  return created
}

export function subscribeSftpCache(listener: (bucketKey: string) => void): () => void {
  cacheListeners.add(listener)
  return () => {
    cacheListeners.delete(listener)
  }
}

export function areSftpEntriesEqual(a: SftpEntry[], b: SftpEntry[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (
      x.path !== y.path ||
      x.name !== y.name ||
      x.isDir !== y.isDir ||
      x.isSymlink !== y.isSymlink ||
      x.linkTarget !== y.linkTarget ||
      x.size !== y.size ||
      x.modTime !== y.modTime ||
      x.mode !== y.mode ||
      x.permOctal !== y.permOctal
    ) {
      return false
    }
  }
  return true
}

export function getCachedDirRecord(
  sessionId: string,
  showHidden: boolean,
  dirPath: string
): SftpCacheRecord | undefined {
  if (!sessionId) return undefined
  const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
  const bucket = dirBuckets.get(bucketKey)
  if (!bucket) return undefined
  const norm = normalizeRemotePath(dirPath)
  const rec = bucket.get(norm)
  if (!rec) return undefined
  bucket.delete(norm)
  bucket.set(norm, rec)
  return rec
}

export function getCachedDir(
  sessionId: string,
  showHidden: boolean,
  dirPath: string
): SftpEntry[] | undefined {
  return getCachedDirRecord(sessionId, showHidden, dirPath)?.entries
}

export function hasCachedDir(sessionId: string, showHidden: boolean, dirPath: string): boolean {
  if (!sessionId) return false
  const bucket = dirBuckets.get(makeSftpCacheBucketKey(sessionId, showHidden))
  return Boolean(bucket?.has(normalizeRemotePath(dirPath)))
}

export function getSessionDirMap(sessionId: string, showHidden: boolean): Map<string, SftpEntry[]> {
  const result = new Map<string, SftpEntry[]>()
  if (!sessionId) return result
  const bucket = dirBuckets.get(makeSftpCacheBucketKey(sessionId, showHidden))
  if (!bucket) return result
  for (const [path, rec] of bucket.entries()) {
    result.set(path, rec.entries)
  }
  return result
}

export function setCachedDir(
  sessionId: string,
  showHidden: boolean,
  dirPath: string,
  entries: SftpEntry[],
  options?: { protectedDir?: string; notifyIfUnchanged?: boolean }
): boolean {
  if (!sessionId) return false
  const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
  const bucket = getOrCreateBucket(bucketKey)
  const norm = normalizeRemotePath(dirPath)
  const prev = bucket.get(norm)
  const unchanged = Boolean(prev && areSftpEntriesEqual(prev.entries, entries))
  const nextRecord: SftpCacheRecord = {
    entries: unchanged && prev ? prev.entries : entries,
    updatedAt: Date.now()
  }

  bucket.delete(norm)
  bucket.set(norm, nextRecord)

  if (bucket.size > SFTP_DIR_CACHE_LIMIT) {
    const protectedNorm = options?.protectedDir ? normalizeRemotePath(options.protectedDir) : ''
    for (const oldestKey of bucket.keys()) {
      if (bucket.size <= SFTP_DIR_CACHE_LIMIT) break
      if (oldestKey === norm || (protectedNorm && oldestKey === protectedNorm)) continue
      bucket.delete(oldestKey)
    }
  }

  if (!unchanged || options?.notifyIfUnchanged) {
    notifyCacheBucket(bucketKey)
  }
  return !unchanged
}

export function saveSessionNavSnapshot(sessionId: string, snapshot: SftpNavSnapshot): void {
  if (!sessionId) return
  navSnapshots.delete(sessionId)
  navSnapshots.set(sessionId, {
    currentDir: normalizeRemotePath(snapshot.currentDir),
    expandedPaths: { ...snapshot.expandedPaths },
    historyStack: [...snapshot.historyStack],
    historyIndex: snapshot.historyIndex
  })
  if (navSnapshots.size > MAX_NAV_SNAPSHOTS) {
    const oldest = navSnapshots.keys().next().value
    if (oldest && oldest !== sessionId) navSnapshots.delete(oldest)
  }
}

export function getSessionNavSnapshot(sessionId: string): SftpNavSnapshot | undefined {
  return sessionId ? navSnapshots.get(sessionId) : undefined
}

/**
 * 单并发目录悬停预取：同一会话+显隐桶同时最多保持 1 个在飞预取请求。
 */
export async function prefetchDirIfNeeded(
  sessionId: string,
  showHidden: boolean,
  dirPath: string,
  fetcher: (path: string) => Promise<SftpEntry[]>,
  protectedDir?: string
): Promise<void> {
  if (!sessionId) return
  const norm = normalizeRemotePath(dirPath)
  if (hasCachedDir(sessionId, showHidden, norm)) return
  const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
  if (inFlightPrefetchByBucket.has(bucketKey)) return

  inFlightPrefetchByBucket.set(bucketKey, norm)
  try {
    const entries = await fetcher(norm)
    setCachedDir(sessionId, showHidden, norm, entries ?? [], { protectedDir })
  } catch {
    // 静默忽略悬停预取异常
  } finally {
    if (inFlightPrefetchByBucket.get(bucketKey) === norm) {
      inFlightPrefetchByBucket.delete(bucketKey)
    }
  }
}

export function updateCachedEntryMetadata(detail: SftpEntryUpdatedDetail): boolean {
  if (!detail.sessionId || !detail.path) return false
  const normPath = normalizeRemotePath(detail.path)
  const dir = parentDir(normPath)
  let anyChanged = false

  for (const showHidden of [false, true]) {
    const bucketKey = makeSftpCacheBucketKey(detail.sessionId, showHidden)
    const bucket = dirBuckets.get(bucketKey)
    const rec = bucket?.get(dir)
    if (!bucket || !rec) continue

    let matched = false
    const nextEntries = rec.entries.map((entry) => {
      if (normalizeRemotePath(entry.path) !== normPath) return entry
      matched = true
      return {
        ...entry,
        size: typeof detail.size === 'number' ? detail.size : entry.size,
        modTime: typeof detail.modTime === 'number' && detail.modTime > 0 ? detail.modTime : entry.modTime,
        mode: detail.mode || entry.mode,
        permOctal: detail.permOctal || entry.permOctal
      }
    })
    if (!matched) continue

    bucket.set(dir, { entries: nextEntries, updatedAt: Date.now() })
    notifyCacheBucket(bucketKey)
    anyChanged = true
  }

  return anyChanged
}

export function createOptimisticEntry(
  dirPath: string,
  name: string,
  isDir: boolean
): SftpEntry {
  const path = joinRemote(normalizeRemotePath(dirPath), name)
  return {
    name,
    path,
    isDir,
    isSymlink: false,
    linkTarget: '',
    size: 0,
    mode: isDir ? 'drwxr-xr-x' : '-rw-r--r--',
    permOctal: isDir ? '0755' : '0644',
    modTime: Date.now()
  }
}

/**
 * 在本地缓存执行就地乐观改动并异步确认远端结果；失败时自动无损回滚快照。
 */
export async function runOptimisticDirMutation<T>(
  sessionId: string,
  showHidden: boolean,
  affectedDirs: string[],
  mutator: (bucket: Map<string, SftpCacheRecord>) => void,
  remoteAction: () => Promise<T>
): Promise<T> {
  const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
  const bucket = getOrCreateBucket(bucketKey)
  const snapshots = new Map<string, SftpCacheRecord | undefined>()
  const uniqueDirs = Array.from(new Set(affectedDirs.map(normalizeRemotePath)))
  for (const dir of uniqueDirs) {
    const rec = bucket.get(dir)
    snapshots.set(dir, rec ? { entries: [...rec.entries], updatedAt: rec.updatedAt } : undefined)
  }

  const siblingBucketKey = makeSftpCacheBucketKey(sessionId, !showHidden)
  const siblingBucket = dirBuckets.get(siblingBucketKey)
  const siblingSnapshots = new Map<string, SftpCacheRecord | undefined>()
  if (siblingBucket) {
    for (const dir of uniqueDirs) {
      const rec = siblingBucket.get(dir)
      siblingSnapshots.set(
        dir,
        rec ? { entries: [...rec.entries], updatedAt: rec.updatedAt } : undefined
      )
    }
  }

  mutator(bucket)
  if (siblingBucket) mutator(siblingBucket)
  notifyCacheBucket(bucketKey)
  if (siblingBucket) notifyCacheBucket(siblingBucketKey)

  try {
    return await remoteAction()
  } catch (err) {
    for (const [dir, prev] of snapshots.entries()) {
      if (prev) bucket.set(dir, prev)
      else bucket.delete(dir)
    }
    notifyCacheBucket(bucketKey)
    if (siblingBucket) {
      for (const [dir, prev] of siblingSnapshots.entries()) {
        if (prev) siblingBucket.set(dir, prev)
        else siblingBucket.delete(dir)
      }
      notifyCacheBucket(siblingBucketKey)
    }
    throw err
  }
}

export function upsertEntryInBucket(
  bucket: Map<string, SftpCacheRecord>,
  dirPath: string,
  entry: SftpEntry
): void {
  const normDir = normalizeRemotePath(dirPath)
  const rec = bucket.get(normDir)
  if (!rec) return
  const filtered = rec.entries.filter((item) => item.path !== entry.path)
  bucket.set(normDir, { entries: [...filtered, entry], updatedAt: Date.now() })
}

export function removeEntriesInBucket(
  bucket: Map<string, SftpCacheRecord>,
  paths: string[]
): void {
  const removeSet = new Set(paths.map(normalizeRemotePath))
  const byParent = new Map<string, Set<string>>()
  for (const p of removeSet) {
    const pDir = parentDir(p)
    let set = byParent.get(pDir)
    if (!set) {
      set = new Set()
      byParent.set(pDir, set)
    }
    set.add(p)
    // 移除目录自身及其子路径缓存
    for (const cachedDir of Array.from(bucket.keys())) {
      if (cachedDir === p || cachedDir.startsWith(`${p}/`)) {
        bucket.delete(cachedDir)
      }
    }
  }
  for (const [dir, dirRemovals] of byParent.entries()) {
    const rec = bucket.get(dir)
    if (!rec) continue
    bucket.set(dir, {
      entries: rec.entries.filter((item) => !dirRemovals.has(normalizeRemotePath(item.path))),
      updatedAt: Date.now()
    })
  }
}

export function renameEntryInBucket(
  bucket: Map<string, SftpCacheRecord>,
  oldPath: string,
  newName: string
): void {
  const normOld = normalizeRemotePath(oldPath)
  const pDir = parentDir(normOld)
  const newPath = joinRemote(pDir, newName)
  const rec = bucket.get(pDir)
  if (rec) {
    bucket.set(pDir, {
      entries: rec.entries.map((item) =>
        normalizeRemotePath(item.path) === normOld
          ? { ...item, name: newName, path: newPath }
          : item
      ),
      updatedAt: Date.now()
    })
  }
  for (const cachedDir of Array.from(bucket.keys())) {
    if (cachedDir === normOld || cachedDir.startsWith(`${normOld}/`)) {
      bucket.delete(cachedDir)
    }
  }
}

export function chmodEntriesInBucket(
  bucket: Map<string, SftpCacheRecord>,
  targets: SftpEntry[],
  permOctal: string
): void {
  const targetPaths = new Set(targets.map((t) => normalizeRemotePath(t.path)))
  const parents = new Set(targets.map((t) => parentDir(normalizeRemotePath(t.path))))
  for (const dir of parents) {
    const rec = bucket.get(dir)
    if (!rec) continue
    bucket.set(dir, {
      entries: rec.entries.map((item) =>
        targetPaths.has(normalizeRemotePath(item.path))
          ? {
              ...item,
              permOctal,
              mode: formatSymbolicPermissions(permOctal, item.isDir)
            }
          : item
      ),
      updatedAt: Date.now()
    })
  }
}

// 注册全局局部元数据更新监听器，即使 SftpPane 当前未挂载也能即时刷新缓存
const GLOBAL_LISTENER_KEY = '__arcsshSftpEntryUpdatedListenerAttached__'
if (typeof window !== 'undefined' && !(window as unknown as Record<string, boolean>)[GLOBAL_LISTENER_KEY]) {
  ;(window as unknown as Record<string, boolean>)[GLOBAL_LISTENER_KEY] = true
  window.addEventListener(SFTP_ENTRY_UPDATED_EVENT, (ev: Event) => {
    const detail = (ev as CustomEvent<SftpEntryUpdatedDetail>).detail
    if (detail) updateCachedEntryMetadata(detail)
  })
}
