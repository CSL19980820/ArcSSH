import type { LocalFsEntry, SftpEntry } from '@/types/arcssh'

export const SFTP_DIR_CACHE_LIMIT = 256
export const SFTP_DIR_FRESH_MS = 8000
const MAX_CACHE_BUCKETS = 32
const MAX_NAV_SNAPSHOTS = 32
const MAX_HOVER_PREFETCH_CONCURRENCY = 2
const AUTO_PREFETCH_SKIP_PREFIXES = ['/proc', '/sys', '/dev', '/run', '/snap']

export const SFTP_ENTRY_UPDATED_EVENT = 'arcssh:sftp-entry-updated'
export const SFTP_REFRESH_EVENT = 'arcssh:sftp-refresh'
export const SFTP_CD_TERMINAL_EVENT = 'arcssh:sftp-cd-terminal'
export const SFTP_REVEAL_EVENT = 'arcssh:sftp-reveal'

export type SftpSortField = 'name' | 'size' | 'modTime' | 'perm'
export type SftpSortOrder = 'asc' | 'desc'
export type SftpCacheListener = (bucketKey: string, changedDirs: ReadonlySet<string>) => void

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

const WIN_REMOTE_PATH_RE = /^[\\/]*[A-Za-z]:(?:[\\/]|$)/
const WIN_DRIVE_ROOT_RE = /^\/[A-Z]:\/$/
const UNC_REMOTE_PATH_RE = /^\\\\[^\\/]+[\\/][^\\/]+/

export function isUncRemotePath(p: string): boolean {
  const trimmed = p.trim()
  return Boolean(trimmed) && UNC_REMOTE_PATH_RE.test(trimmed)
}

export function splitUncRemotePath(p: string): { root: string; restSegments: string[] } {
  const trimmed = p.trim().replace(/\//g, '\\')
  const withoutLeading = trimmed.replace(/^\\+/, '')
  const parts = withoutLeading.split('\\').filter(Boolean)
  const server = parts[0] || ''
  const share = parts[1] || ''
  const root = server && share ? `\\\\${server}\\${share}\\` : '\\\\'
  return { root, restSegments: parts.slice(2) }
}

export function isWindowsRemotePath(p: string): boolean {
  const trimmed = p.trim()
  return Boolean(trimmed) && WIN_REMOTE_PATH_RE.test(trimmed)
}

export function normalizeRemotePath(raw: string): string {
  // 从目录项取得的绝对路径可能以空格结尾，编辑框的输入在提交处清理。
  const trimmed = raw.startsWith('/') ? raw : raw.trim()
  if (!trimmed || trimmed === '/') return '/'
  if (isUncRemotePath(trimmed)) {
    const { root, restSegments } = splitUncRemotePath(trimmed)
    return restSegments.length > 0 ? `${root}${restSegments.join('\\')}` : root
  }
  if (isWindowsRemotePath(trimmed)) {
    const collapsed = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+/, '')
    const drive = collapsed[0].toUpperCase()
    const rest = collapsed.slice(2).replace(/^\/+|\/+$/g, '')
    return rest ? `/${drive}:/${rest}` : `/${drive}:/`
  }
  return trimmed.replace(/\/+$/, '') || '/'
}

export function toLocalFsPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (isUncRemotePath(trimmed)) return normalizeRemotePath(trimmed)
  if (isWindowsRemotePath(trimmed)) {
    const norm = normalizeRemotePath(trimmed)
    const drive = norm[1].toUpperCase()
    const rest = norm.slice(4).replace(/\//g, '\\')
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`
  }
  return trimmed
}

export function mapLocalFsEntriesToSftp(entries: LocalFsEntry[]): SftpEntry[] {
  return (entries || []).map((item) => ({
    name: item.name,
    path: normalizeRemotePath(item.path),
    rawPath: item.path,
    isDir: item.isDir,
    isSymlink: false,
    linkTarget: '',
    size: item.size || 0,
    mode: item.isDir ? 'drwxr-xr-x' : '-rw-r--r--',
    permOctal: item.isDir ? '0755' : '0644',
    modTime: item.modTime || 0
  }))
}

export function getSftpEntryAddressPath(entry: Pick<SftpEntry, 'path' | 'rawPath'>): string {
  return entry.rawPath ?? entry.path
}

export function resolveCachedServerPath(sessionId: string, displayPath: string): string {
  if (!sessionId || !displayPath) return displayPath
  const norm = normalizeRemotePath(displayPath)
  const pDir = parentDir(norm)
  for (const showHidden of [false, true]) {
    const bucket = dirBuckets.get(makeSftpCacheBucketKey(sessionId, showHidden))
    const rec = bucket?.get(pDir)
    if (!rec) continue
    const found = rec.entries.find(
      (item) => item.path === displayPath || normalizeRemotePath(item.path) === norm
    )
    if (found?.rawPath) return found.rawPath
  }
  return displayPath
}

export function joinRemote(dir: string, name: string): string {
  if (isUncRemotePath(dir)) {
    const base = normalizeRemotePath(dir)
    const cleanName = name.replace(/\//g, '\\').replace(/^\\+|\\+$/g, '')
    if (!cleanName) return base
    return base.endsWith('\\') ? `${base}${cleanName}` : `${base}\\${cleanName}`
  }
  if (isWindowsRemotePath(dir)) {
    const base = normalizeRemotePath(dir)
    const cleanName = name.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!cleanName) return base
    return base.endsWith('/') ? `${base}${cleanName}` : `${base}/${cleanName}`
  }
  if (!dir || dir === '/') return `/${name}`
  return `${dir.replace(/\/+$/, '')}/${name}`
}

export function parentDir(path: string): string {
  if (isUncRemotePath(path)) {
    const { root, restSegments } = splitUncRemotePath(path)
    if (restSegments.length <= 1) return root
    return `${root}${restSegments.slice(0, -1).join('\\')}`
  }
  if (isWindowsRemotePath(path)) {
    const norm = normalizeRemotePath(path)
    if (WIN_DRIVE_ROOT_RE.test(norm)) return norm
    const idx = norm.lastIndexOf('/')
    return idx <= 3 ? norm.slice(0, 4) : norm.slice(0, idx)
  }
  if (!path || path === '/') return '/'
  const trimmed = path.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx <= 0 ? '/' : trimmed.slice(0, idx)
}

function isSameOrSubPath(candidate: string, parent: string): boolean {
  if (candidate === parent) return true
  const sep = isUncRemotePath(parent) ? '\\' : '/'
  return candidate.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

export function isAutoPrefetchSkippedDir(dirPath: string): boolean {
  const norm = normalizeRemotePath(dirPath)
  for (const prefix of AUTO_PREFETCH_SKIP_PREFIXES) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) return true
  }
  return false
}

export function getPathSuggestions(
  dir: string,
  input: string,
  entries: SftpEntry[] | undefined,
  recent: string[]
) {
  const query = input.trim().toLowerCase()
  const seen = new Set<string>()
  const results: Array<{ path: string; kind: 'dir' | 'history' }> = []
  for (const entry of entries ?? []) {
    if (!entry.isDir) continue
    const path = joinRemote(dir, entry.name)
    if (seen.has(path) || (query && !path.toLowerCase().includes(query))) continue
    seen.add(path)
    results.push({ path, kind: 'dir' })
    if (results.length === 8) return results
  }
  for (const raw of recent) {
    const path = normalizeRemotePath(raw)
    if (seen.has(path) || (query && !path.toLowerCase().includes(query))) continue
    seen.add(path)
    results.push({ path, kind: 'history' })
    if (results.length === 8) break
  }
  return results
}

export function formatFileSize(size: number): string {
  if (!size || size <= 0) return '0 B'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} K`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} M`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} G`
}

let cachedNowYear = 0
let cachedYearCheckedAt = 0

function getCurrentYearFast(): number {
  const now = Date.now()
  if (cachedNowYear === 0 || now - cachedYearCheckedAt > 60_000) {
    cachedNowYear = new Date(now).getFullYear()
    cachedYearCheckedAt = now
  }
  return cachedNowYear
}

export function formatModTime(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return '--'
  const d = new Date(tsMs)
  if (Number.isNaN(d.getTime())) return '--'
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`)
  const y = d.getFullYear()
  const base = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return y === getCurrentYearFast() ? base : `${y}-${base}`
}

export function formatSymbolicPermissions(permOctal: string, isDir: boolean): string {
  const cleaned = permOctal.trim()
  if (!/^[0-7]{3,4}$/.test(cleaned)) return isDir ? 'drwxr-xr-x' : '-rw-r--r--'
  const bits = Number.parseInt(cleaned, 8)
  const rwx = (v: number) => `${v & 4 ? 'r' : '-'}${v & 2 ? 'w' : '-'}${v & 1 ? 'x' : '-'}`
  return `${isDir ? 'd' : '-'}${rwx((bits >> 6) & 7)}${rwx((bits >> 3) & 7)}${rwx(bits & 7)}`
}

// 单例自然排序器 + WeakMap 按目录数组引用缓存有序结果，避免对未变化目录重复排序
const NATURAL_NAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base'
})

export function compareSftpEntries(
  a: SftpEntry,
  b: SftpEntry,
  field: SftpSortField,
  order: SftpSortOrder
): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  let cmp = 0
  if (field === 'name') {
    cmp = NATURAL_NAME_COLLATOR.compare(a.name, b.name)
  } else if (field === 'size') {
    cmp = a.size - b.size
  } else if (field === 'modTime') {
    cmp = (a.modTime || 0) - (b.modTime || 0)
  } else if (field === 'perm') {
    const pa = a.permOctal || ''
    const pb = b.permOctal || ''
    cmp = pa < pb ? -1 : pa > pb ? 1 : 0
  }
  if (cmp === 0 && field !== 'name') {
    cmp = NATURAL_NAME_COLLATOR.compare(a.name, b.name)
  }
  return order === 'asc' ? cmp : -cmp
}

const sortedEntriesCache = new WeakMap<SftpEntry[], Map<string, SftpEntry[]>>()

export function filterSftpEntries<T extends Pick<SftpEntry, 'name' | 'isDir'>>(
  entries: T[], lowerQuery: string, keepDirectories: boolean
) {
  let matches: T[] | undefined
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if ((keepDirectories && entry.isDir) || entry.name.toLowerCase().includes(lowerQuery)) {
      matches?.push(entry)
    } else if (!matches) {
      // 全部命中时直接复用已有列表，首次排除文件时再复制前面的命中项。
      matches = entries.slice(0, i)
    }
  }
  return matches ?? entries
}

export function getSortedSftpEntries(
  entries: SftpEntry[],
  field: SftpSortField,
  order: SftpSortOrder,
  lowerQuery = '',
  keepDirectories = false
): SftpEntry[] {
  if (entries.length <= 1) return lowerQuery ? filterSftpEntries(entries, lowerQuery, keepDirectories) : entries
  const sortKey = `${field}:${order}`
  let byKey = sortedEntriesCache.get(entries)
  const hit = byKey?.get(sortKey)
  if (hit) return lowerQuery ? filterSftpEntries(hit, lowerQuery, keepDirectories) : hit

  // 首次带关键词打开时只排序命中项，目录排序缓存只保留完整列表。
  const matches = lowerQuery ? filterSftpEntries(entries, lowerQuery, keepDirectories) : entries
  const sorted = matches === entries ? [...entries] : matches
  sorted.sort((a, b) => compareSftpEntries(a, b, field, order))
  if (sorted.length !== entries.length) return sorted
  if (!byKey) {
    byKey = new Map<string, SftpEntry[]>()
    sortedEntriesCache.set(entries, byKey)
  }
  byKey.set(sortKey, sorted)
  return sorted
}

export function createSftpDirectoryFilter(
  field: SftpSortField,
  order: SftpSortOrder,
  view: 'tree' | 'list'
) {
  // 每个窗格只复用各展开目录最近一次的命中项。目录内容变化时数组引用也会更换。
  const previous = new WeakMap<SftpEntry[], { query: string; matches: SftpEntry[] }>()
  const keepDirectories = view === 'tree'
  return (entries: SftpEntry[], lowerQuery: string) => {
    if (!lowerQuery) {
      previous.delete(entries)
      return getSortedSftpEntries(entries, field, order)
    }
    const last = previous.get(entries)
    if (last?.query === lowerQuery) return last.matches
    const matches = last && lowerQuery.includes(last.query)
      ? filterSftpEntries(last.matches, lowerQuery, keepDirectories)
      : getSortedSftpEntries(entries, field, order, lowerQuery, keepDirectories)
    previous.set(entries, { query: lowerQuery, matches })
    return matches
  }
}

export function makeSftpCacheBucketKey(sessionId: string, showHidden: boolean): string {
  return `${sessionId}|${showHidden ? '1' : '0'}`
}

// 按 sessionId + showHidden 隔离的模块级 LRU 目录缓存（每桶上限 256 条）
const dirBuckets = new Map<string, Map<string, SftpCacheRecord>>()
const navSnapshots = new Map<string, SftpNavSnapshot>()
const cacheListeners = new Set<SftpCacheListener>()
const inFlightListMap = new Map<string, Promise<SftpEntry[]>>()
const inFlightHoverByBucket = new Map<string, Set<string>>()
const inFlightBatchDirs = new Map<string, string[]>()
const batchCooldownUntil = new Map<string, number>()
const BATCH_MISS_COOLDOWN_MS = 5000

function notifyCacheBucket(bucketKey: string, changedDirs: Iterable<string>): void {
  const dirSet = changedDirs instanceof Set ? changedDirs : new Set(changedDirs)
  if (dirSet.size === 0) return
  for (const listener of cacheListeners) {
    listener(bucketKey, dirSet)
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

function evictBucketOverflow(bucket: Map<string, SftpCacheRecord>, protectedSet: Set<string>): void {
  if (bucket.size <= SFTP_DIR_CACHE_LIMIT) return
  for (const oldestKey of bucket.keys()) {
    if (bucket.size <= SFTP_DIR_CACHE_LIMIT) break
    if (protectedSet.has(oldestKey)) continue
    bucket.delete(oldestKey)
  }
}

export function subscribeSftpCache(listener: SftpCacheListener): () => void {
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
      x.rawPath !== y.rawPath ||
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

export function peekCachedDirRecord(
  sessionId: string,
  showHidden: boolean,
  dirPath: string
): SftpCacheRecord | undefined {
  if (!sessionId) return undefined
  const bucket = dirBuckets.get(makeSftpCacheBucketKey(sessionId, showHidden))
  if (!bucket) return undefined
  return bucket.get(normalizeRemotePath(dirPath))
}

export function peekCachedDir(
  sessionId: string,
  showHidden: boolean,
  dirPath: string
): SftpEntry[] | undefined {
  return peekCachedDirRecord(sessionId, showHidden, dirPath)?.entries
}

export function isCachedDirFresh(
  sessionId: string,
  showHidden: boolean,
  dirPath: string,
  freshMs = SFTP_DIR_FRESH_MS
): boolean {
  const rec = peekCachedDirRecord(sessionId, showHidden, dirPath)
  if (!rec) return false
  return Date.now() - rec.updatedAt <= freshMs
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

  const protectedSet = new Set<string>([norm])
  if (options?.protectedDir) protectedSet.add(normalizeRemotePath(options.protectedDir))
  evictBucketOverflow(bucket, protectedSet)

  if (!unchanged || options?.notifyIfUnchanged) {
    notifyCacheBucket(bucketKey, [norm])
  }
  return !unchanged
}

export function setCachedDirsBatch(
  sessionId: string,
  showHidden: boolean,
  entriesByDir: Record<string, SftpEntry[]>,
  options?: { protectedDirs?: Iterable<string>; notifyIfUnchanged?: boolean }
): string[] {
  if (!sessionId) return []
  const rawKeys = Object.keys(entriesByDir)
  if (rawKeys.length === 0) return []

  const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
  const bucket = getOrCreateBucket(bucketKey)
  const now = Date.now()
  const protectedSet = new Set<string>()
  if (options?.protectedDirs) {
    for (const d of options.protectedDirs) {
      if (d) protectedSet.add(normalizeRemotePath(d))
    }
  }

  const changed: string[] = []
  for (const rawDir of rawKeys) {
    const entries = entriesByDir[rawDir]
    if (!Array.isArray(entries)) continue
    const norm = normalizeRemotePath(rawDir)
    protectedSet.add(norm)
    const prev = bucket.get(norm)
    const unchanged = Boolean(prev && areSftpEntriesEqual(prev.entries, entries))
    const nextRecord: SftpCacheRecord = {
      entries: unchanged && prev ? prev.entries : entries,
      updatedAt: now
    }
    bucket.delete(norm)
    bucket.set(norm, nextRecord)
    if (!unchanged || options?.notifyIfUnchanged) {
      changed.push(norm)
    }
  }

  evictBucketOverflow(bucket, protectedSet)

  if (changed.length > 0) {
    notifyCacheBucket(bucketKey, changed)
  }
  return changed
}

export function clearSessionSftpCache(sessionId: string): void {
  if (!sessionId) return
  for (const showHidden of [false, true]) {
    const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
    dirBuckets.delete(bucketKey)
    inFlightHoverByBucket.delete(bucketKey)
    const prefix = `${bucketKey}|`
    for (const requests of [batchCooldownUntil, inFlightListMap, inFlightBatchDirs]) {
      for (const key of requests.keys()) {
        if (key.startsWith(prefix)) requests.delete(key)
      }
    }
  }
  navSnapshots.delete(sessionId)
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
 * 同目录在飞请求 Promise 合并：避免悬停预取与点击展开重复向后端发起同一目录列举。
 */
export function dedupedListDir(
  sessionId: string,
  showHidden: boolean,
  dirPath: string,
  fetcher: (normalizedPath: string) => Promise<SftpEntry[]>,
  options?: { force?: boolean; protectedDir?: string }
): Promise<SftpEntry[]> {
  const norm = normalizeRemotePath(dirPath)
  const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
  const flightKey = `${bucketKey}|${norm}`

  if (!options?.force) {
    const existing = inFlightListMap.get(flightKey)
    if (existing) return existing
  }

  // 打开目录优先于后台预取。旧请求即使迟到，也不能覆盖刷新后的列表或恢复已清理的会话。
  inFlightBatchDirs.delete(flightKey)
  const promise = fetcher(norm)
    .then((entries) => {
      const list = entries ?? []
      if (inFlightListMap.get(flightKey) !== promise) return list
      batchCooldownUntil.delete(flightKey)
      setCachedDir(sessionId, showHidden, norm, list, {
        protectedDir: options?.protectedDir
      })
      return list
    })
    .finally(() => {
      if (inFlightListMap.get(flightKey) === promise) {
        inFlightListMap.delete(flightKey)
      }
    })

  inFlightListMap.set(flightKey, promise)
  return promise
}

/**
 * 悬停预取：每桶最多 2 个并发，并与点击展开共用在飞去重。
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
  const flightKey = `${bucketKey}|${norm}`
  if (inFlightListMap.has(flightKey) || inFlightBatchDirs.has(flightKey)) return

  let hoverSet = inFlightHoverByBucket.get(bucketKey)
  if (!hoverSet) {
    hoverSet = new Set<string>()
    inFlightHoverByBucket.set(bucketKey, hoverSet)
  }
  if (hoverSet.has(norm) || hoverSet.size >= MAX_HOVER_PREFETCH_CONCURRENCY) return

  hoverSet.add(norm)
  try {
    await dedupedListDir(sessionId, showHidden, norm, fetcher, { protectedDir })
  } catch {
    // 静默忽略悬停预取异常
  } finally {
    hoverSet.delete(norm)
    if (hoverSet.size === 0) {
      inFlightHoverByBucket.delete(bucketKey)
    }
  }
}

/**
 * 单次批量波浪/视口预取：自动过滤已缓存、在飞目录与高延迟伪文件系统。
 */
export async function prefetchDirsBatch(
  sessionId: string,
  showHidden: boolean,
  candidateDirs: string[],
  batchFetcher: (paths: string[]) => Promise<Record<string, SftpEntry[]>>,
  options?: { protectedDirs?: Iterable<string>; maxBatch?: number }
): Promise<void> {
  if (!sessionId || candidateDirs.length === 0) return
  const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
  const maxBatch = options?.maxBatch ?? 12
  const batch: string[] = []
  const flightKeys: string[] = []
  const batchSet = new Set<string>()
  const now = Date.now()

  for (const raw of candidateDirs) {
    if (!raw) continue
    const norm = normalizeRemotePath(raw)
    if (batchSet.has(norm) || isAutoPrefetchSkippedDir(norm)) continue
    if (hasCachedDir(sessionId, showHidden, norm)) continue
    const fk = `${bucketKey}|${norm}`
    if (inFlightListMap.has(fk) || inFlightBatchDirs.has(fk)) continue
    const cooldownAt = batchCooldownUntil.get(fk)
    if (cooldownAt !== undefined) {
      if (now < cooldownAt) continue
      batchCooldownUntil.delete(fk)
    }
    batchSet.add(norm)
    batch.push(norm)
    flightKeys.push(fk)
    if (batch.length >= maxBatch) break
  }

  if (batch.length === 0) return
  for (const fk of flightKeys) inFlightBatchDirs.set(fk, batch)

  try {
    const resp = await batchFetcher(batch)
    if (resp && typeof resp === 'object') {
      const normalized: Record<string, SftpEntry[]> = {}
      const returnedSet = new Set<string>()
      for (const [rawDir, entries] of Object.entries(resp)) {
        if (Array.isArray(entries)) {
          const normDir = normalizeRemotePath(rawDir)
          if (inFlightBatchDirs.get(`${bucketKey}|${normDir}`) !== batch) continue
          normalized[normDir] = entries
          returnedSet.add(normDir)
          batchCooldownUntil.delete(`${bucketKey}|${normDir}`)
        }
      }
      if (batchCooldownUntil.size > 512) batchCooldownUntil.clear()
      const expireAt = Date.now() + BATCH_MISS_COOLDOWN_MS
      for (const dir of batch) {
        if (!returnedSet.has(dir) && inFlightBatchDirs.get(`${bucketKey}|${dir}`) === batch) {
          batchCooldownUntil.set(`${bucketKey}|${dir}`, expireAt)
        }
      }
      setCachedDirsBatch(sessionId, showHidden, normalized, {
        protectedDirs: options?.protectedDirs
      })
    }
  } catch {
    // 静默忽略后台批量预取异常
  } finally {
    for (const fk of flightKeys) {
      if (inFlightBatchDirs.get(fk) === batch) inFlightBatchDirs.delete(fk)
    }
  }
}

export function mergeSftpEntriesUpdate(
  sessionId: string,
  dirPath: string,
  updatedEntries: SftpEntry[]
): boolean {
  if (!sessionId || !dirPath || !Array.isArray(updatedEntries) || updatedEntries.length === 0) {
    return false
  }
  const normDir = normalizeRemotePath(dirPath)
  const byPath = new Map<string, SftpEntry>()
  const byName = new Map<string, SftpEntry>()
  for (const item of updatedEntries) {
    byPath.set(normalizeRemotePath(item.path), item)
    if (item.name) byName.set(item.name, item)
  }

  let anyChanged = false
  for (const showHidden of [false, true]) {
    const bucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
    const bucket = dirBuckets.get(bucketKey)
    const rec = bucket?.get(normDir)
    if (!bucket || !rec) continue

    let matchedAny = false
    const nextEntries = rec.entries.map((entry) => {
      const update = byPath.get(normalizeRemotePath(entry.path)) ?? byName.get(entry.name)
      if (!update) return entry
      if (
        entry.linkTarget === update.linkTarget &&
        entry.isDir === update.isDir &&
        entry.isSymlink === update.isSymlink &&
        entry.rawPath === (update.rawPath ?? entry.rawPath) &&
        entry.size === update.size &&
        entry.mode === update.mode &&
        entry.permOctal === update.permOctal &&
        entry.modTime === update.modTime
      ) {
        return entry
      }
      matchedAny = true
      return {
        ...entry,
        ...update,
        path: entry.path,
        rawPath: update.rawPath ?? entry.rawPath
      }
    })
    if (!matchedAny) continue

    bucket.set(normDir, { entries: nextEntries, updatedAt: Date.now() })
    notifyCacheBucket(bucketKey, [normDir])
    anyChanged = true
  }
  return anyChanged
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
    notifyCacheBucket(bucketKey, [dir])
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

function collectBucketDiffDirs(
  before: Map<string, SftpCacheRecord>,
  after: Map<string, SftpCacheRecord>
): string[] {
  const changed = new Set<string>()
  for (const [k, rec] of before.entries()) {
    const next = after.get(k)
    if (!next || next !== rec) changed.add(k)
  }
  for (const [k, rec] of after.entries()) {
    const prev = before.get(k)
    if (!prev || prev !== rec) changed.add(k)
  }
  return Array.from(changed)
}

/**
 * 改动时替换目录记录，保留旧引用供失败时回滚，包括改名、删除时移除的子目录。
 */
export async function runOptimisticDirMutation<T>(
  sessionId: string,
  showHidden: boolean,
  affectedDirs: string[],
  mutator: (bucket: Map<string, SftpCacheRecord>, showHidden: boolean) => void,
  remoteAction: () => Promise<T>
): Promise<T> {
  const uniqueDirs = Array.from(new Set(affectedDirs.map(normalizeRemotePath)))
  const apply = (bucket: Map<string, SftpCacheRecord>, hidden: boolean) => {
    const before = new Map(bucket)
    mutator(bucket, hidden)
    const dirs = collectBucketDiffDirs(before, bucket)
    const changes = dirs.map(dir => ({ dir, prev: before.get(dir), next: bucket.get(dir) }))
    const key = makeSftpCacheBucketKey(sessionId, hidden)
    // 变更前发出的读取或预取即使最后返回，也不能重新放回已删除或已改名的项目。
    for (const dir of new Set([...uniqueDirs, ...dirs])) {
      const request = key + '|' + dir
      inFlightListMap.delete(request)
      inFlightBatchDirs.delete(request)
    }
    return { key, bucket, dirs, changes }
  }

  const primary = getOrCreateBucket(makeSftpCacheBucketKey(sessionId, showHidden))
  const sibling = dirBuckets.get(makeSftpCacheBucketKey(sessionId, !showHidden))
  const mutations = [apply(primary, showHidden)]
  if (sibling) mutations.push(apply(sibling, !showHidden))
  for (const { key, dirs } of mutations) {
    notifyCacheBucket(key, dirs.length > 0 ? dirs : uniqueDirs)
  }

  try {
    return await remoteAction()
  } catch (err) {
    for (const { key, bucket, changes } of mutations) {
      const restored: string[] = []
      for (const { dir, prev, next } of changes) {
        // 远端请求期间若已收到更新的目录，不能用旧快照覆盖。
        if (bucket.get(dir) !== next) continue
        if (prev) bucket.set(dir, prev)
        else bucket.delete(dir)
        restored.push(dir)
      }
      notifyCacheBucket(key, restored)
    }
    throw err
  }
}

export function upsertEntryInBucket(
  bucket: Map<string, SftpCacheRecord>,
  dirPath: string,
  entry: SftpEntry,
  showHidden: boolean
): void {
  if (!showHidden && entry.name.startsWith('.')) return
  const normDir = normalizeRemotePath(dirPath)
  const rec = bucket.get(normDir)
  if (!rec) return
  const normEntryPath = normalizeRemotePath(entry.path)
  const filtered = rec.entries.filter((item) => normalizeRemotePath(item.path) !== normEntryPath)
  bucket.set(normDir, { entries: [...filtered, entry], updatedAt: Date.now() })
}

export function removeEntriesInBucket(
  bucket: Map<string, SftpCacheRecord>,
  paths: string[]
): void {
  const removed = new Set<string>()
  const parents = new Set<string>()
  for (const path of paths) {
    const target = normalizeRemotePath(path)
    removed.add(target)
    parents.add(parentDir(target))
  }

  // 缓存目录数有上限。逐目录查祖先，避免每个文件遍历整份缓存。
  for (const [dir, record] of bucket) {
    let ancestor = dir
    while (!removed.has(ancestor)) {
      const parent = parentDir(ancestor)
      if (parent === ancestor) break
      ancestor = parent
    }
    if (removed.has(ancestor)) {
      bucket.delete(dir)
    } else if (parents.has(dir)) {
      const entries = record.entries.filter(item => !removed.has(normalizeRemotePath(item.path)))
      if (entries.length !== record.entries.length) bucket.set(dir, { entries, updatedAt: Date.now() })
    }
  }
}

export function renameEntryInBucket(
  bucket: Map<string, SftpCacheRecord>,
  target: SftpEntry,
  newName: string,
  showHidden: boolean
): void {
  const normOld = normalizeRemotePath(target.path)
  const pDir = parentDir(normOld)
  const newPath = joinRemote(pDir, newName)
  // 原始路径只对旧文件名有效。下次列目录前让后端按新路径处理文件名编码。
  const renamed = { name: newName, path: newPath, rawPath: undefined }
  const rec = bucket.get(pDir)
  if (!showHidden && newName.startsWith('.')) {
    removeEntriesInBucket(bucket, [normOld])
    return
  }
  if (!showHidden && target.name.startsWith('.')) {
    upsertEntryInBucket(bucket, pDir, { ...target, ...renamed }, showHidden)
  } else if (rec) {
    bucket.set(pDir, {
      entries: rec.entries.map((item) =>
        normalizeRemotePath(item.path) === normOld
          ? { ...item, ...renamed }
          : item
      ),
      updatedAt: Date.now()
    })
  }
  for (const cachedDir of Array.from(bucket.keys())) {
    if (isSameOrSubPath(cachedDir, normOld)) {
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
