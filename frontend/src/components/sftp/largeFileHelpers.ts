import type { FileEncoding } from '@/components/sftp/CodeMirrorDocument'
import type { FileChunkResponse } from '@/components/sftp/largeFileApi'
import type { HighlightStyledSegment, PreviewHighlighter } from '@/lib/terminalHighlighter'

export const LARGE_WINDOW_MAX_CHUNKS = 8
export const LARGE_WINDOW_MAX_BYTES = 2 * 1024 * 1024
export const LONG_LINE_TRUNCATE_CHARS = 4000
export const HIGHLIGHT_MAX_CHARS = 8192
export const LOCAL_SEARCH_MAX_MATCHES = 5000

export type LogLevelFilter = 'all' | 'error' | 'warn' | 'info'
export type DetectedLogLevel = 'error' | 'warn' | 'info' | 'other'

export interface LargeChunkNode {
  id: number
  startOffset: number
  endOffset: number
  bytesRead: number
  startLine: number
  lineNumberExact: boolean
  hasPrev: boolean
  hasNext: boolean
  lines: string[]
  /** 每行实际换行符字节宽度（0=无换行结尾，1=LF，2=CRLF），保障字节偏移定位 100% 精确 */
  lineEolBytes: Uint8Array
  /** 分块内预计算的每行日志级别编码（0=other, 1=error, 2=warn, 3=info） */
  lineLevels?: Uint8Array
  /** 分块内预计算的日志级别计数，供滑动窗口 O(chunks) 聚合 */
  levelCounts?: LogLevelCounts
}

export interface LargeWindowState {
  chunks: LargeChunkNode[]
  fileSize: number
  modTime: number
  encoding: FileEncoding
  totalBytes: number
  totalLines: number
}

export interface LargeDisplayLine {
  key: string
  chunkId: number
  globalIndex: number
  lineNumber: number
  lineNumberExact: boolean
  text: string
  level: DetectedLogLevel
  approxByteOffset: number
}

export interface LogLevelCounts {
  all: number
  error: number
  warn: number
  info: number
}

export interface LocalWindowMatch {
  lineIndex: number
  lineNumber: number
  lineKey: string
  start: number
  length: number
}

export interface LocalSearchResult {
  matches: LocalWindowMatch[]
  truncated: boolean
  error: string
  perLineRanges: Map<string, Array<[number, number]>>
}

export interface RenderedLineSegment {
  text: string
  color?: string
  bold?: boolean
  dim?: boolean
  underline?: boolean
  matchKind?: 'normal' | 'active'
}

/**
 * 固定容量 O(1) LRU 缓存（基于 JS Map 插入保序语义）
 */
export class LruCache<K, V> {
  private readonly capacity: number
  private readonly map = new Map<K, V>()

  constructor(capacity = 500) {
    this.capacity = Math.max(1, capacity)
  }

  get(key: K): V | undefined {
    const val = this.map.get(key)
    if (val === undefined) return undefined
    this.map.delete(key)
    this.map.set(key, val)
    return val
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    } else if (this.map.size >= this.capacity) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
      }
    }
    this.map.set(key, value)
  }

  clear(): void {
    this.map.clear()
  }

  get size(): number {
    return this.map.size
  }
}

export const LARGE_CHUNK_CACHE_MAX_CHUNKS = 16
export const LARGE_CHUNK_CACHE_MAX_BYTES = 4 * 1024 * 1024

interface LargeChunkCacheEntry {
  resp: FileChunkResponse
  bytes: number
}

export function buildLargeFileCachePrefix(
  sessionId: string,
  remotePath: string,
  encoding: string,
  modTime: number
): string {
  return `${sessionId}\0${remotePath}\0${encoding || 'auto'}\0${modTime || 0}\0`
}

export function buildLargeChunkCacheKey(
  sessionId: string,
  remotePath: string,
  encoding: string,
  modTime: number,
  chunkKey: string
): string {
  return `${buildLargeFileCachePrefix(sessionId, remotePath, encoding, modTime)}${chunkKey}`
}

/**
 * 面向分片读取的字节容量 + 条数双上限 O(1) LRU 缓存（默认 16 片 / 4MB）
 */
export class LargeChunkCache {
  private readonly maxChunks: number
  private readonly maxBytes: number
  private readonly map = new Map<string, LargeChunkCacheEntry>()
  private totalBytes = 0
  private _hits = 0
  private _misses = 0

  constructor(
    maxChunks = LARGE_CHUNK_CACHE_MAX_CHUNKS,
    maxBytes = LARGE_CHUNK_CACHE_MAX_BYTES
  ) {
    this.maxChunks = Math.max(1, maxChunks)
    this.maxBytes = Math.max(64 * 1024, maxBytes)
  }

  get(key: string): FileChunkResponse | undefined {
    const entry = this.map.get(key)
    if (!entry) {
      this._misses += 1
      return undefined
    }
    this._hits += 1
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.resp
  }

  set(key: string, resp: FileChunkResponse): void {
    const bytes = Math.max(1, resp.bytesRead || (resp.content ? resp.content.length : 0))
    if (bytes > this.maxBytes) {
      return
    }
    const existing = this.map.get(key)
    if (existing) {
      this.totalBytes -= existing.bytes
      this.map.delete(key)
    }
    while (
      this.map.size >= this.maxChunks ||
      (this.map.size > 0 && this.totalBytes + bytes > this.maxBytes)
    ) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.map.get(oldestKey)
      this.map.delete(oldestKey)
      if (oldest) {
        this.totalBytes -= oldest.bytes
      }
    }
    this.map.set(key, { resp, bytes })
    this.totalBytes += bytes
  }

  invalidateFile(prefix: string): void {
    if (!prefix) return
    for (const [k, entry] of this.map.entries()) {
      if (k.startsWith(prefix)) {
        this.totalBytes -= entry.bytes
        this.map.delete(k)
      }
    }
  }

  clear(): void {
    this.map.clear()
    this.totalBytes = 0
    this._hits = 0
    this._misses = 0
  }

  get size(): number {
    return this.map.size
  }

  get byteSize(): number {
    return this.totalBytes
  }

  get hits(): number {
    return this._hits
  }

  get misses(): number {
    return this._misses
  }
}

export function normalizeLargeEncoding(raw?: string): FileEncoding {
  const lower = (raw || '').trim().toLowerCase()
  return lower === 'gbk' || lower === 'gb18030' || lower === 'gb2312' ? 'gbk' : 'utf-8'
}

export function formatLargeByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${Math.round(bytes)} B`
}

export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 10000) return `${(count / 1000).toFixed(1)}k`
  return count.toLocaleString('en-US')
}

export function formatModTimeShort(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return '--'
  const d = new Date(tsMs)
  if (Number.isNaN(d.getTime())) return '--'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const LOG_EXT_RE = /\.(?:log|out|err|trace|dump)(?:\.\d+)?$/i

export function detectLargeFileLabel(remotePath: string, isLikelyLog?: boolean): string {
  const normalized = remotePath.replace(/\\/g, '/').trim().toLowerCase()
  const base = normalized.split('/').pop() || normalized
  if (isLikelyLog || LOG_EXT_RE.test(base) || base === 'syslog' || base === 'messages' || base === 'dmesg') {
    return '日志'
  }
  if (base.endsWith('.json') || base.endsWith('.jsonl') || base.endsWith('.ndjson')) return 'JSON'
  if (base.endsWith('.yaml') || base.endsWith('.yml')) return 'YAML'
  if (base.endsWith('.xml') || base.endsWith('.html') || base.endsWith('.svg')) return 'XML'
  if (base.endsWith('.sql') || base.endsWith('.dump')) return 'SQL'
  if (base.endsWith('.csv') || base.endsWith('.tsv')) return 'CSV'
  if (base.endsWith('.conf') || base.endsWith('.ini') || base.endsWith('.cfg') || base.endsWith('.properties')) {
    return '配置'
  }
  if (base.endsWith('.sh') || base.endsWith('.bash') || base.endsWith('.zsh')) return 'Shell'
  if (base.endsWith('.py')) return 'Python'
  if (base.endsWith('.go')) return 'Go'
  if (base.endsWith('.java')) return 'Java'
  if (base.endsWith('.ts') || base.endsWith('.tsx')) return 'TypeScript'
  if (base.endsWith('.js') || base.endsWith('.jsx')) return 'JavaScript'
  return '纯文本'
}

/**
 * 将后端返回的文本分片拆分为行数组及每行换行符字节宽度（0 / 1 / 2）：
 * 末尾自带换行符时不额外产生虚空尾部空行，避免分片衔接和 Live Tail 出现多余空行。
 */
export function splitChunkContentWithEol(content: string): {
  lines: string[]
  eolBytes: Uint8Array
} {
  if (!content) return { lines: [], eolBytes: new Uint8Array(0) }
  const rawLines = content.split('\n')
  const endedWithLf = content.endsWith('\n')
  if (endedWithLf) {
    rawLines.pop()
  }
  const eolBytes = new Uint8Array(rawLines.length)
  for (let i = 0; i < rawLines.length; i += 1) {
    const hasLf = i < rawLines.length - 1 || endedWithLf
    if (rawLines[i].endsWith('\r')) {
      rawLines[i] = rawLines[i].slice(0, -1)
      eolBytes[i] = hasLf ? 2 : 1
    } else {
      eolBytes[i] = hasLf ? 1 : 0
    }
  }
  return { lines: rawLines, eolBytes }
}

export function splitChunkContentToLines(content: string): string[] {
  return splitChunkContentWithEol(content).lines
}

function summarizeWindow(
  chunks: LargeChunkNode[],
  fileSize: number,
  modTime: number,
  encoding: FileEncoding
): LargeWindowState {
  let totalBytes = 0
  let totalLines = 0
  for (const chunk of chunks) {
    totalBytes += chunk.bytesRead
    totalLines += chunk.lines.length
  }
  return {
    chunks,
    fileSize,
    modTime,
    encoding,
    totalBytes,
    totalLines
  }
}

function trimOverlapFromStart(
  existingEndLines: string[],
  nextLines: string[],
  nextEolBytes: Uint8Array
): { lines: string[]; eolBytes: Uint8Array } {
  if (existingEndLines.length === 0 || nextLines.length === 0) {
    return { lines: nextLines, eolBytes: nextEolBytes }
  }
  const maxProbe = Math.min(6, existingEndLines.length, nextLines.length)
  for (let overlap = maxProbe; overlap >= 1; overlap -= 1) {
    let matched = true
    for (let i = 0; i < overlap; i += 1) {
      if (existingEndLines[existingEndLines.length - overlap + i] !== nextLines[i]) {
        matched = false
        break
      }
    }
    if (matched) {
      return {
        lines: nextLines.slice(overlap),
        eolBytes: nextEolBytes.slice(overlap)
      }
    }
  }
  return { lines: nextLines, eolBytes: nextEolBytes }
}

function trimOverlapFromEnd(
  prevLines: string[],
  prevEolBytes: Uint8Array,
  existingStartLines: string[]
): { lines: string[]; eolBytes: Uint8Array } {
  if (prevLines.length === 0 || existingStartLines.length === 0) {
    return { lines: prevLines, eolBytes: prevEolBytes }
  }
  const maxProbe = Math.min(6, prevLines.length, existingStartLines.length)
  for (let overlap = maxProbe; overlap >= 1; overlap -= 1) {
    let matched = true
    for (let i = 0; i < overlap; i += 1) {
      if (prevLines[prevLines.length - overlap + i] !== existingStartLines[i]) {
        matched = false
        break
      }
    }
    if (matched) {
      const keepLen = prevLines.length - overlap
      return {
        lines: prevLines.slice(0, keepLen),
        eolBytes: prevEolBytes.slice(0, keepLen)
      }
    }
  }
  return { lines: prevLines, eolBytes: prevEolBytes }
}

export function createSingleChunkWindow(
  resp: FileChunkResponse,
  allocChunkId: () => number
): LargeWindowState {
  const { lines, eolBytes } = splitChunkContentWithEol(resp.content || '')
  const startLine = Math.max(1, resp.startLine || 1)
  const levelInfo = computeChunkLevels(lines)
  const node: LargeChunkNode = {
    id: allocChunkId(),
    startOffset: resp.startOffset,
    endOffset: resp.endOffset,
    bytesRead: Math.max(0, resp.bytesRead || resp.endOffset - resp.startOffset),
    startLine,
    lineNumberExact: Boolean(resp.lineNumberExact || resp.startOffset === 0),
    hasPrev: Boolean(resp.hasPrev && resp.startOffset > 0),
    hasNext: Boolean(resp.hasNext && resp.endOffset < resp.fileSize),
    lines,
    lineEolBytes: eolBytes,
    lineLevels: levelInfo.lineLevels,
    levelCounts: levelInfo.levelCounts
  }
  return summarizeWindow([node], resp.fileSize, resp.modTime, normalizeLargeEncoding(resp.encoding))
}

function evictOverflowChunks(
  chunks: LargeChunkNode[],
  fileSize: number,
  evictFrom: 'head' | 'tail'
): LargeChunkNode[] {
  const next = chunks.slice()
  let totalBytes = next.reduce((acc, c) => acc + c.bytesRead, 0)

  while (
    next.length > LARGE_WINDOW_MAX_CHUNKS ||
    (next.length > 2 && totalBytes > LARGE_WINDOW_MAX_BYTES)
  ) {
    const removed = evictFrom === 'head' ? next.shift() : next.pop()
    if (!removed) break
    totalBytes -= removed.bytesRead
  }

  if (next.length > 0) {
    const first = next[0]
    if (first.startOffset > 0 && !first.hasPrev) {
      next[0] = { ...first, hasPrev: true }
    }
    const lastIdx = next.length - 1
    const last = next[lastIdx]
    if (last.endOffset < fileSize && !last.hasNext) {
      next[lastIdx] = { ...last, hasNext: true }
    }
  }
  return next
}

/**
 * 将后端新分片并入滑动窗口，并按 8 片 / 2MB 上限淘汰远端分片
 */
export function mergeChunkIntoWindow(
  prev: LargeWindowState,
  resp: FileChunkResponse,
  direction: 'prepend' | 'append',
  allocChunkId: () => number
): { next: LargeWindowState; changed: boolean; reachedBoundary: boolean } {
  const enc = normalizeLargeEncoding(resp.encoding)
  if (resp.rotated || prev.chunks.length === 0) {
    return {
      next: createSingleChunkWindow(resp, allocChunkId),
      changed: true,
      reachedBoundary: false
    }
  }

  if (direction === 'append') {
    const last = prev.chunks[prev.chunks.length - 1]
    if (resp.bytesRead <= 0 || resp.endOffset <= last.endOffset) {
      const hasNextNow = Boolean(resp.hasNext && resp.endOffset < resp.fileSize)
      if (last.hasNext === hasNextNow && prev.fileSize === resp.fileSize && prev.modTime === resp.modTime) {
        return { next: prev, changed: false, reachedBoundary: true }
      }
      const patched = prev.chunks.slice()
      patched[patched.length - 1] = { ...last, hasNext: hasNextNow }
      return {
        next: summarizeWindow(patched, resp.fileSize, resp.modTime, enc),
        changed: true,
        reachedBoundary: !hasNextNow
      }
    }

    let chunks = prev.chunks.slice()
    const split = splitChunkContentWithEol(resp.content || '')
    let lines = split.lines
    let lineEolBytes = split.eolBytes
    let newStartOffset = resp.startOffset

    // 若新分片与尾部存在局部重叠，按行上下文去重或替换被全覆盖的旧分片
    while (chunks.length > 0 && newStartOffset <= chunks[chunks.length - 1].startOffset) {
      chunks.pop()
    }
    if (chunks.length > 0 && newStartOffset < chunks[chunks.length - 1].endOffset) {
      const tailNode = chunks[chunks.length - 1]
      const trimmed = trimOverlapFromStart(tailNode.lines, lines, lineEolBytes)
      if (trimmed.lines.length === 0 && resp.endOffset <= tailNode.endOffset) {
        return { next: prev, changed: false, reachedBoundary: true }
      }
      lines = trimmed.lines
      lineEolBytes = trimmed.eolBytes
      newStartOffset = tailNode.endOffset
    }

    const prevLast = chunks[chunks.length - 1]
    const canDeriveExact = Boolean(prevLast && prevLast.lineNumberExact)
    const startLine = canDeriveExact
      ? prevLast.startLine + prevLast.lines.length
      : resp.lineNumberExact
        ? Math.max(1, resp.startLine)
        : prevLast
          ? prevLast.startLine + prevLast.lines.length
          : Math.max(1, resp.startLine || 1)

    const appendLevels = computeChunkLevels(lines)
    chunks.push({
      id: allocChunkId(),
      startOffset: newStartOffset,
      endOffset: resp.endOffset,
      bytesRead: Math.max(0, resp.endOffset - newStartOffset),
      startLine,
      lineNumberExact: canDeriveExact || Boolean(resp.lineNumberExact),
      hasPrev: chunks.length > 0 ? chunks[0].hasPrev : resp.startOffset > 0,
      hasNext: Boolean(resp.hasNext && resp.endOffset < resp.fileSize),
      lines,
      lineEolBytes,
      lineLevels: appendLevels.lineLevels,
      levelCounts: appendLevels.levelCounts
    })

    chunks = evictOverflowChunks(chunks, resp.fileSize, 'head')
    return {
      next: summarizeWindow(chunks, resp.fileSize, resp.modTime, enc),
      changed: true,
      reachedBoundary: false
    }
  }

  // direction === 'prepend'
  const first = prev.chunks[0]
  if (resp.bytesRead <= 0 || resp.startOffset >= first.startOffset) {
    if (!first.hasPrev) {
      return { next: prev, changed: false, reachedBoundary: true }
    }
    const patched = prev.chunks.slice()
    patched[0] = { ...first, hasPrev: false }
    return {
      next: summarizeWindow(patched, resp.fileSize, resp.modTime, enc),
      changed: true,
      reachedBoundary: true
    }
  }

  let chunks = prev.chunks.slice()
  const split = splitChunkContentWithEol(resp.content || '')
  let lines = split.lines
  let lineEolBytes = split.eolBytes
  let newEndOffset = resp.endOffset

  while (chunks.length > 0 && newEndOffset >= chunks[0].endOffset) {
    chunks.shift()
  }
  if (chunks.length > 0 && newEndOffset > chunks[0].startOffset) {
    const headNode = chunks[0]
    const trimmed = trimOverlapFromEnd(lines, lineEolBytes, headNode.lines)
    lines = trimmed.lines
    lineEolBytes = trimmed.eolBytes
    newEndOffset = headNode.startOffset
  }

  const nextHead = chunks[0]
  let startLine: number
  let lineNumberExact = Boolean(resp.lineNumberExact || resp.startOffset === 0)

  if (nextHead && nextHead.lineNumberExact) {
    const derived = nextHead.startLine - lines.length
    if (derived >= 1) {
      startLine = derived
      lineNumberExact = true
    } else {
      startLine = Math.max(1, resp.startLine || 1)
    }
  } else if (lineNumberExact) {
    startLine = Math.max(1, resp.startLine || 1)
  } else if (nextHead) {
    const estimated = nextHead.startLine - lines.length
    if (estimated >= 1) {
      startLine = estimated
    } else {
      // 非精确估算行号撞到 1 以下时，向前对齐并顺延后续分片的估算显示行号，保证严格单调递增
      startLine = Math.max(1, resp.startLine || 1)
      let cursor = startLine + lines.length
      chunks = chunks.map((chunk) => {
        if (chunk.lineNumberExact) return chunk
        const updated = { ...chunk, startLine: cursor }
        cursor += chunk.lines.length
        return updated
      })
    }
  } else {
    startLine = Math.max(1, resp.startLine || 1)
  }

  const prependLevels = computeChunkLevels(lines)
  const newHead: LargeChunkNode = {
    id: allocChunkId(),
    startOffset: resp.startOffset,
    endOffset: newEndOffset,
    bytesRead: Math.max(0, newEndOffset - resp.startOffset),
    startLine,
    lineNumberExact,
    hasPrev: Boolean(resp.hasPrev && resp.startOffset > 0),
    hasNext: nextHead ? nextHead.hasNext : Boolean(resp.hasNext && resp.endOffset < resp.fileSize),
    lines,
    lineEolBytes,
    lineLevels: prependLevels.lineLevels,
    levelCounts: prependLevels.levelCounts
  }

  chunks.unshift(newHead)

  // 若新头部已是精确行号（如滑到文件最开头 startOffset === 0），向下传播精确行号
  if (newHead.lineNumberExact) {
    let cursor = newHead.startLine + newHead.lines.length
    for (let i = 1; i < chunks.length; i += 1) {
      if (!chunks[i].lineNumberExact) {
        chunks[i] = { ...chunks[i], startLine: cursor, lineNumberExact: true }
      }
      cursor = chunks[i].startLine + chunks[i].lines.length
    }
  }

  chunks = evictOverflowChunks(chunks, resp.fileSize, 'tail')
  return {
    next: summarizeWindow(chunks, resp.fileSize, resp.modTime, enc),
    changed: true,
    reachedBoundary: false
  }
}

const LOG_ERR_NEG_GUARD_RE = /(?:^|\s)(?:0\s+(?:errors?|failed|failures?)|errors?=0|failed=0)|(?:无|零|未|没有|非)(?:错误|报错|异常|失败|崩溃)/i
const LOG_ERR_RE = /(?<![A-Za-z0-9_-])(?:ERROR|ERR|FATAL|CRITICAL|CRIT|PANIC|SEVERE|ALERT|EMERG|OOMKilled|Exception|Traceback|Segfault)(?![A-Za-z0-9_-])|【(?:严重|致命|错误|异常)】|\[(?:严重|致命|错误|异常)\]|严重错误|致命错误/i
const LOG_WARN_NEG_GUARD_RE = /(?:无|零|未|没有|不|非)(?:警告|告警|超时|降级)/
const LOG_WARN_RE = /(?<![A-Za-z0-9_-])(?:WARN|WARNING|CAUTION|DEGRADED)(?![A-Za-z0-9_-])|【(?:警告|告警)】|\[(?:警告|告警)\]/i
const LOG_INFO_RE = /(?<![A-Za-z0-9_-])(?:INFO|NOTICE|SUCCESS)(?![A-Za-z0-9_-])|【(?:信息|通知)】|\[(?:信息|通知)\]/

const LEVEL_CODE_TO_NAME: readonly DetectedLogLevel[] = ['other', 'error', 'warn', 'info']

function scanLikelyLogSignals(line: string): { maybeErr: boolean; maybeWarn: boolean } {
  let maybeErr = false
  let maybeWarn = false
  const len = line.length
  let prevLower = -1

  for (let i = 0; i < len; i += 1) {
    const raw = line.charCodeAt(i)
    const lower = raw >= 65 && raw <= 90 ? raw + 32 : raw

    if (!maybeErr) {
      // er | fa | cr | pa | se | al | em | oo | ex | tr 或 中文 严重/致命/错误/异常
      if (
        (prevLower === 101 && (lower === 114 || lower === 109 || lower === 120)) || // er, em, ex
        (prevLower === 102 && lower === 97) || // fa
        (prevLower === 99 && lower === 114) || // cr
        (prevLower === 112 && lower === 97) || // pa
        (prevLower === 115 && lower === 101) || // se
        (prevLower === 97 && lower === 108) || // al
        (prevLower === 111 && lower === 111) || // oo
        (prevLower === 116 && lower === 114) || // tr
        raw === 0x4e25 || // 严
        raw === 0x81f4 || // 致
        raw === 0x9519 || // 错
        raw === 0x5f02 // 异
      ) {
        maybeErr = true
        if (maybeWarn) break
      }
    }

    if (!maybeWarn) {
      // wa | ca | de 或 中文 警/告
      if (
        (prevLower === 119 && lower === 97) || // wa
        (prevLower === 99 && lower === 97) || // ca
        (prevLower === 100 && lower === 101) || // de
        raw === 0x8b66 || // 警
        raw === 0x544a // 告
      ) {
        maybeWarn = true
        if (maybeErr) break
      }
    }

    prevLower = lower
  }
  return { maybeErr, maybeWarn }
}

export function detectLogLevel(line: string): DetectedLogLevel {
  if (!line) return 'other'
  const { maybeErr, maybeWarn } = scanLikelyLogSignals(line)
  if (maybeErr && LOG_ERR_RE.test(line) && !LOG_ERR_NEG_GUARD_RE.test(line)) {
    return 'error'
  }
  if (maybeWarn && LOG_WARN_RE.test(line) && !LOG_WARN_NEG_GUARD_RE.test(line)) {
    return 'warn'
  }
  if (
    (line.includes('INFO') ||
      line.includes('NOTICE') ||
      line.includes('SUCCESS') ||
      line.includes('信息') ||
      line.includes('通知')) &&
    LOG_INFO_RE.test(line)
  ) {
    return 'info'
  }
  return 'other'
}

function encodeLogLevel(level: DetectedLogLevel): number {
  switch (level) {
    case 'error':
      return 1
    case 'warn':
      return 2
    case 'info':
      return 3
    default:
      return 0
  }
}

function computeChunkLevels(lines: readonly string[]): {
  lineLevels: Uint8Array
  levelCounts: LogLevelCounts
} {
  const lineLevels = new Uint8Array(lines.length)
  let error = 0
  let warn = 0
  let info = 0
  for (let i = 0; i < lines.length; i += 1) {
    const lv = detectLogLevel(lines[i])
    const code = encodeLogLevel(lv)
    lineLevels[i] = code
    if (code === 1) error += 1
    else if (code === 2) warn += 1
    else if (code === 3) info += 1
  }
  return {
    lineLevels,
    levelCounts: {
      all: lines.length,
      error,
      warn,
      info
    }
  }
}

export function flattenWindowLines(windowState: LargeWindowState): LargeDisplayLine[] {
  const result: LargeDisplayLine[] = new Array(windowState.totalLines)
  let globalIndex = 0

  for (const chunk of windowState.chunks) {
    const count = chunk.lines.length
    if (count === 0) continue
    const avgBytesPerLine = chunk.bytesRead > 0 ? chunk.bytesRead / count : 0
    const cachedLevels = chunk.lineLevels

    for (let i = 0; i < count; i += 1) {
      const text = chunk.lines[i]
      const level =
        cachedLevels && i < cachedLevels.length
          ? LEVEL_CODE_TO_NAME[cachedLevels[i]] || 'other'
          : detectLogLevel(text)
      result[globalIndex] = {
        key: `${chunk.id}:${i}`,
        chunkId: chunk.id,
        globalIndex,
        lineNumber: chunk.startLine + i,
        lineNumberExact: chunk.lineNumberExact,
        text,
        level,
        approxByteOffset: Math.round(chunk.startOffset + i * avgBytesPerLine)
      }
      globalIndex += 1
    }
  }
  if (globalIndex < result.length) {
    result.length = globalIndex
  }
  return result
}

export function countWindowLogLevels(windowState: LargeWindowState | null): LogLevelCounts {
  if (!windowState || windowState.chunks.length === 0) {
    return { all: 0, error: 0, warn: 0, info: 0 }
  }
  let all = 0
  let error = 0
  let warn = 0
  let info = 0
  for (let i = 0; i < windowState.chunks.length; i += 1) {
    const chunk = windowState.chunks[i]
    if (chunk.levelCounts) {
      all += chunk.levelCounts.all
      error += chunk.levelCounts.error
      warn += chunk.levelCounts.warn
      info += chunk.levelCounts.info
    } else {
      for (let j = 0; j < chunk.lines.length; j += 1) {
        const lv = detectLogLevel(chunk.lines[j])
        if (lv === 'error') error += 1
        else if (lv === 'warn') warn += 1
        else if (lv === 'info') info += 1
      }
      all += chunk.lines.length
    }
  }
  return { all, error, warn, info }
}

export function countLogLevels(lines: readonly LargeDisplayLine[]): LogLevelCounts {
  let error = 0
  let warn = 0
  let info = 0
  for (let i = 0; i < lines.length; i += 1) {
    const lv = lines[i].level
    if (lv === 'error') error += 1
    else if (lv === 'warn') warn += 1
    else if (lv === 'info') info += 1
  }
  return {
    all: lines.length,
    error,
    warn,
    info
  }
}

export function filterLinesByLevel(
  lines: readonly LargeDisplayLine[],
  filter: LogLevelFilter
): LargeDisplayLine[] {
  if (filter === 'all') return lines as LargeDisplayLine[]
  return lines.filter((line) => line.level === filter)
}

function isAsciiWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

/**
 * 校验全词边界（与 editorSearchEngine.ts 一致）：
 * 仅当匹配首/尾字符为 ASCII 词字符 [A-Za-z0-9_] 时要求外侧不是词字符，
 * 确保如 `[ERROR]` 或中文关键词开启全词匹配时也能正常命中。
 */
export function isLargeWordBoundaryMatch(text: string, from: number, to: number): boolean {
  if (from >= to) return false
  const firstCode = text.charCodeAt(from)
  const lastCode = text.charCodeAt(to - 1)
  if (isAsciiWordCode(firstCode) && from > 0 && isAsciiWordCode(text.charCodeAt(from - 1))) {
    return false
  }
  if (isAsciiWordCode(lastCode) && to < text.length && isAsciiWordCode(text.charCodeAt(to))) {
    return false
  }
  return true
}

interface CompiledSearchPattern {
  regex: RegExp | null
  literalNeedle: string | null
  asciiFoldCodes: Uint8Array | null
  firstLower: string
  firstUpper: string
  error: string
}

function isPureAsciiLowerNeedle(needle: string): Uint8Array | null {
  if (!needle) return null
  const codes = new Uint8Array(needle.length)
  for (let i = 0; i < needle.length; i += 1) {
    const code = needle.charCodeAt(i)
    if (code >= 128) return null
    codes[i] = code
  }
  return codes
}

function compileSearchPattern(opts: {
  query: string
  isRegex: boolean
  caseSensitive: boolean
}): CompiledSearchPattern {
  const q = opts.query
  if (!q) {
    return {
      regex: null,
      literalNeedle: null,
      asciiFoldCodes: null,
      firstLower: '',
      firstUpper: '',
      error: ''
    }
  }

  if (!opts.isRegex) {
    const literalNeedle = opts.caseSensitive ? q : q.toLowerCase()
    const asciiFoldCodes = !opts.caseSensitive ? isPureAsciiLowerNeedle(literalNeedle) : null
    let firstLower = ''
    let firstUpper = ''
    if (asciiFoldCodes) {
      const c0 = asciiFoldCodes[0]
      firstLower = String.fromCharCode(c0)
      firstUpper = c0 >= 97 && c0 <= 122 ? String.fromCharCode(c0 - 32) : firstLower
    }
    return {
      regex: null,
      literalNeedle,
      asciiFoldCodes,
      firstLower,
      firstUpper,
      error: ''
    }
  }

  try {
    const flags = opts.caseSensitive ? 'g' : 'gi'
    const regex = new RegExp(q, flags)
    return {
      regex,
      literalNeedle: null,
      asciiFoldCodes: null,
      firstLower: '',
      firstUpper: '',
      error: ''
    }
  } catch (err) {
    return {
      regex: null,
      literalNeedle: null,
      asciiFoldCodes: null,
      firstLower: '',
      firstUpper: '',
      error: err instanceof Error ? err.message : '正则表达式语法无效'
    }
  }
}

function findNextAsciiFoldCandidate(
  haystack: string,
  from: number,
  qLen: number,
  codes: Uint8Array,
  firstLower: string,
  firstUpper: string
): number {
  const limit = haystack.length - qLen
  const sameLead = firstLower === firstUpper
  let pos = from

  while (pos <= limit) {
    let cand = -1
    if (sameLead) {
      cand = haystack.indexOf(firstLower, pos)
    } else {
      const pLower = haystack.indexOf(firstLower, pos)
      const pUpper = haystack.indexOf(firstUpper, pos)
      if (pLower < 0) cand = pUpper
      else if (pUpper < 0) cand = pLower
      else cand = pLower < pUpper ? pLower : pUpper
    }
    if (cand < 0 || cand > limit) return -1

    let matched = true
    for (let k = 1; k < qLen; k += 1) {
      const raw = haystack.charCodeAt(cand + k)
      const lower = raw >= 65 && raw <= 90 ? raw + 32 : raw
      if (lower !== codes[k]) {
        matched = false
        break
      }
    }
    if (matched) return cand
    pos = cand + 1
  }
  return -1
}

export function findMatchesInDisplayLines(
  lines: readonly LargeDisplayLine[],
  opts: {
    query: string
    isRegex: boolean
    caseSensitive: boolean
    wholeWord: boolean
  },
  maxMatches = LOCAL_SEARCH_MAX_MATCHES
): LocalSearchResult {
  const perLineRanges = new Map<string, Array<[number, number]>>()
  if (!opts.query) {
    return { matches: [], truncated: false, error: '', perLineRanges }
  }

  const compiled = compileSearchPattern(opts)
  if (compiled.error) {
    return { matches: [], truncated: false, error: compiled.error, perLineRanges }
  }

  const matches: LocalWindowMatch[] = []
  let truncated = false

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]
    // 仅在前 16KB 搜索以避免超长压缩单行拖慢交互
    const haystack = line.text.length > 16384 ? line.text.slice(0, 16384) : line.text
    if (!haystack) continue

    if (compiled.literalNeedle !== null) {
      const needle = compiled.literalNeedle
      const qLen = needle.length
      const codes = compiled.asciiFoldCodes
      const target = codes || opts.caseSensitive ? haystack : haystack.toLowerCase()
      const limit = haystack.length - qLen
      let from = 0
      while (from <= limit) {
        const hitIdx = codes
          ? findNextAsciiFoldCandidate(
              haystack,
              from,
              qLen,
              codes,
              compiled.firstLower,
              compiled.firstUpper
            )
          : target.indexOf(needle, from)
        if (hitIdx < 0) break
        const hitEnd = hitIdx + qLen
        from = hitIdx + Math.max(1, qLen)
        if (opts.wholeWord && !isLargeWordBoundaryMatch(haystack, hitIdx, hitEnd)) {
          continue
        }
        matches.push({
          lineIndex: idx,
          lineNumber: line.lineNumber,
          lineKey: line.key,
          start: hitIdx,
          length: qLen
        })
        let arr = perLineRanges.get(line.key)
        if (!arr) {
          arr = []
          perLineRanges.set(line.key, arr)
        }
        arr.push([hitIdx, hitEnd])
        if (matches.length >= maxMatches) {
          truncated = true
          break
        }
      }
    } else if (compiled.regex) {
      const re = compiled.regex
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(haystack)) !== null) {
        const len = m[0].length
        if (len === 0) {
          if (re.lastIndex >= haystack.length) break
          re.lastIndex += 1
          continue
        }
        const hitEnd = m.index + len
        if (opts.wholeWord && !isLargeWordBoundaryMatch(haystack, m.index, hitEnd)) {
          continue
        }
        matches.push({
          lineIndex: idx,
          lineNumber: line.lineNumber,
          lineKey: line.key,
          start: m.index,
          length: len
        })
        let arr = perLineRanges.get(line.key)
        if (!arr) {
          arr = []
          perLineRanges.set(line.key, arr)
        }
        arr.push([m.index, hitEnd])
        if (matches.length >= maxMatches) {
          truncated = true
          break
        }
      }
    }

    if (truncated) break
  }

  return { matches, truncated, error: '', perLineRanges }
}

export interface LocateCandidate {
  targetLineNumber?: number
  targetByteOffset?: number
  hintText?: string
}

const utf8ByteEncoder = new TextEncoder()

export function extractCleanHintSnippet(raw: string): string {
  const trimmed = raw.replace(/^…+|…+$/g, '').trim()
  if (!trimmed) return ''
  return trimmed.slice(0, Math.min(64, trimmed.length))
}

export function lineMatchesHint(lineText: string, hintText: string): boolean {
  const snippet = extractCleanHintSnippet(hintText)
  if (!snippet) return true
  return lineText.includes(snippet)
}

/**
 * 在当前缓存分片窗口内按精确行号 / 实际字节偏移（计入 LF/CRLF 实际换行字节宽度）/ 线索文本定位目标行
 */
export function findLineInWindow(
  windowState: LargeWindowState,
  lines: readonly LargeDisplayLine[],
  candidate: LocateCandidate
): LargeDisplayLine | null {
  if (lines.length === 0) return null

  const { targetLineNumber, targetByteOffset, hintText } = candidate

  if (typeof targetLineNumber === 'number' && targetLineNumber >= 1) {
    const exactMatch = lines.find(
      (line) => line.lineNumberExact && line.lineNumber === targetLineNumber
    )
    if (exactMatch) return exactMatch
  }

  if (typeof targetByteOffset === 'number' && targetByteOffset >= 0) {
    const targetChunk = windowState.chunks.find(
      (c) => targetByteOffset >= c.startOffset && targetByteOffset < c.endOffset
    )
    if (targetChunk) {
      const chunkLines = lines.filter((l) => l.chunkId === targetChunk.id)
      if (chunkLines.length > 0) {
        if (windowState.encoding === 'utf-8') {
          let byteCursor = targetChunk.startOffset
          let bestIdx = 0
          for (let i = 0; i < chunkLines.length; i += 1) {
            const eolWidth = targetChunk.lineEolBytes[i] ?? 1
            const lineBytes = utf8ByteEncoder.encode(chunkLines[i].text).length + eolWidth
            if (targetByteOffset < byteCursor + lineBytes) {
              bestIdx = i
              break
            }
            byteCursor += lineBytes
            bestIdx = i
          }
          const picked = chunkLines[bestIdx]
          if (!hintText || !picked || lineMatchesHint(picked.text, hintText)) {
            return picked
          }
          const cleanHint = extractCleanHintSnippet(hintText)
          if (cleanHint) {
            let nearest: LargeDisplayLine | null = null
            let minDist = Number.POSITIVE_INFINITY
            for (let i = 0; i < chunkLines.length; i += 1) {
              if (chunkLines[i].text.includes(cleanHint)) {
                const dist = Math.abs(i - bestIdx)
                if (dist < minDist) {
                  minDist = dist
                  nearest = chunkLines[i]
                }
              }
            }
            if (nearest) return nearest
          }
          return picked
        }

        const span = Math.max(1, targetChunk.endOffset - targetChunk.startOffset)
        const ratio = Math.min(1, Math.max(0, (targetByteOffset - targetChunk.startOffset) / span))
        const estIdx = Math.min(chunkLines.length - 1, Math.floor(ratio * chunkLines.length))
        const cleanHint = hintText ? extractCleanHintSnippet(hintText) : ''
        if (cleanHint) {
          let nearest: LargeDisplayLine | null = null
          let minDist = Number.POSITIVE_INFINITY
          for (let i = 0; i < chunkLines.length; i += 1) {
            if (chunkLines[i].text.includes(cleanHint)) {
              const dist = Math.abs(i - estIdx)
              if (dist < minDist) {
                minDist = dist
                nearest = chunkLines[i]
              }
            }
          }
          if (nearest) return nearest
        }
        return chunkLines[estIdx]
      }
    }
  }

  if (typeof targetLineNumber === 'number' && targetLineNumber >= 1) {
    let best = lines[0]
    let bestDist = Math.abs(best.lineNumber - targetLineNumber)
    for (let i = 1; i < lines.length; i += 1) {
      const dist = Math.abs(lines[i].lineNumber - targetLineNumber)
      if (dist < bestDist) {
        best = lines[i]
        bestDist = dist
      }
    }
    return best
  }

  return lines[0]
}

/**
 * 计算单行显示文本的语义分段，优先读取 LRU 缓存，避免滚动重绘时重复执行正则分词
 */
export function getCachedSemanticSegments(
  lineText: string,
  highlighter: PreviewHighlighter | null,
  cache: LruCache<string, HighlightStyledSegment[]>
): HighlightStyledSegment[] {
  if (!lineText) return []
  const capped = lineText.length > HIGHLIGHT_MAX_CHARS ? lineText.slice(0, HIGHLIGHT_MAX_CHARS) : lineText
  if (!highlighter) {
    return [{ text: lineText }]
  }
  const hit = cache.get(capped)
  if (hit) {
    if (lineText.length > HIGHLIGHT_MAX_CHARS) {
      return [...hit, { text: lineText.slice(HIGHLIGHT_MAX_CHARS) }]
    }
    return hit
  }
  const { segments } = highlighter.highlightLine(capped)
  cache.set(capped, segments)
  if (lineText.length > HIGHLIGHT_MAX_CHARS) {
    return [...segments, { text: lineText.slice(HIGHLIGHT_MAX_CHARS) }]
  }
  return segments
}

/**
 * 将语义高亮分段与查找命中区间叠加合并，同时标出当前聚焦的激活命中项
 */
export function mergeSegmentsWithMatches(
  segments: readonly HighlightStyledSegment[],
  lineText: string,
  matchRanges?: readonly [number, number][],
  activeRange?: readonly [number, number] | null
): RenderedLineSegment[] {
  if (!lineText) return []

  const hasMatches = Boolean(matchRanges && matchRanges.length > 0)
  if (!hasMatches) {
    return segments.map((seg) => ({
      text: seg.text,
      color: seg.color,
      bold: seg.bold,
      dim: seg.dim,
      underline: seg.underline
    }))
  }

  const ranges = matchRanges!
  const out: RenderedLineSegment[] = []
  let cursor = 0
  let rIdx = 0

  for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
    const seg = segments[sIdx]
    const segStart = cursor
    const segEnd = segStart + seg.text.length
    cursor = segEnd

    while (rIdx < ranges.length && ranges[rIdx][1] <= segStart) {
      rIdx += 1
    }

    let localPos = segStart
    let scanIdx = rIdx

    while (scanIdx < ranges.length && ranges[scanIdx][0] < segEnd) {
      const [mStart, mEnd] = ranges[scanIdx]
      const overlapStart = Math.max(segStart, mStart)
      const overlapEnd = Math.min(segEnd, mEnd)

      if (overlapStart > localPos) {
        out.push({
          text: lineText.slice(localPos, overlapStart),
          color: seg.color,
          bold: seg.bold,
          dim: seg.dim,
          underline: seg.underline
        })
      }

      if (overlapEnd > overlapStart) {
        const isActive = Boolean(
          activeRange && activeRange[0] === mStart && activeRange[1] === mEnd
        )
        out.push({
          text: lineText.slice(overlapStart, overlapEnd),
          matchKind: isActive ? 'active' : 'normal'
        })
      }

      localPos = overlapEnd
      if (mEnd <= segEnd) {
        scanIdx += 1
      } else {
        break
      }
    }

    if (localPos < segEnd) {
      out.push({
        text: lineText.slice(localPos, segEnd),
        color: seg.color,
        bold: seg.bold,
        dim: seg.dim,
        underline: seg.underline
      })
    }
  }

  return out
}
