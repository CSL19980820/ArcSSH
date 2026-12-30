import { describe, expect, it } from 'vitest'
import type { FileChunkResponse } from '@/components/sftp/largeFileApi'
import {
  buildLargeChunkCacheKey,
  buildLargeFileCachePrefix,
  createSingleChunkWindow,
  filterLinesByLevel,
  findExactWindowLine,
  findLineInWindow,
  flattenWindowLines,
  LARGE_WINDOW_MAX_CHUNKS,
  LargeChunkCache,
  LruCache,
  mergeChunkIntoWindow,
  splitChunkContentWithEol
} from '@/components/sftp/largeFileHelpers'

function makeChunkResp(overrides: Partial<FileChunkResponse> = {}): FileChunkResponse {
  const content = overrides.content ?? 'line1\nline2\n'
  const startOffset = overrides.startOffset ?? 0
  const bytesRead = overrides.bytesRead ?? content.length
  const endOffset = overrides.endOffset ?? startOffset + bytesRead
  return {
    path: overrides.path ?? '/var/log/app.log',
    content,
    fileSize: overrides.fileSize ?? Math.max(endOffset, 10000),
    modTime: overrides.modTime ?? 1700000000,
    encoding: overrides.encoding ?? 'utf-8',
    isBinary: overrides.isBinary ?? false,
    startOffset,
    endOffset,
    bytesRead,
    lineCount: overrides.lineCount ?? 2,
    startLine: overrides.startLine ?? 1,
    lineNumberExact: overrides.lineNumberExact ?? true,
    hasPrev: overrides.hasPrev ?? startOffset > 0,
    hasNext: overrides.hasNext ?? true,
    rotated: overrides.rotated ?? false,
    durationMs: overrides.durationMs ?? 1,
    targetByteOffset: overrides.targetByteOffset ?? startOffset,
    targetLineNumber: overrides.targetLineNumber ?? (overrides.startLine ?? 1)
  }
}

describe('大文件窗口定位', () => {
  it('跨分片按精确行号定位，切换日志级别沿用原行对象', () => {
    let id = 0
    const alloc = () => ++id
    const first = createSingleChunkWindow(makeChunkResp({ content: 'INFO one\nERROR two\n' }), alloc)
    const next = mergeChunkIntoWindow(first, makeChunkResp({
      content: 'INFO three\nERROR four\n', startOffset: first.chunks[0].endOffset
    }), 'append', alloc).next
    const all = flattenWindowLines(next)
    const errors = filterLinesByLevel(all, 'error')
    expect(filterLinesByLevel(all, 'all')).toBe(all)
    expect(findExactWindowLine(next, all, 3)).toBe(all[2])
    expect(findLineInWindow(next, all, { targetByteOffset: first.chunks[0].endOffset })).toBe(all[2])
    expect(errors).toHaveLength(2)
    expect(findExactWindowLine(next, all, 4)).toBe(errors[1])
    expect(errors[1].globalIndex).toBe(3)
    expect(errors).not.toContain(all[2])
    expect(findExactWindowLine(next, all, 5)).toBeUndefined()
    const fresh = createSingleChunkWindow(makeChunkResp({ content: 'new\n' }), alloc)
    const reset = flattenWindowLines(fresh)
    expect(findExactWindowLine(fresh, reset, 1)?.text).toBe('new')
    expect(findExactWindowLine(fresh, reset, 4)).toBeUndefined()
  })

  it('按精确行号访问窗口时只取目标行', () => {
    const ws = createSingleChunkWindow(makeChunkResp({ content: 'row\n'.repeat(10000) }), () => 1)
    let reads = 0
    const all = new Proxy(flattenWindowLines(ws), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++
        return Reflect.get(target, key, receiver)
      }
    })
    expect(findLineInWindow(ws, all, { targetLineNumber: 9999 })?.globalIndex).toBe(9998)
    expect(reads).toBe(1)
  })

  it('近似行号不冒充精确结果，按 UTF-8 字节和实际换行宽度定位', () => {
    const content = '甲\r\nxyz\n乙\r\n'
    const ws = createSingleChunkWindow(makeChunkResp({
      startOffset: 100, content, bytesRead: new TextEncoder().encode(content).length,
      lineNumberExact: false, startLine: 200
    }), () => 1)
    const all = flattenWindowLines(ws)
    expect(findExactWindowLine(ws, all, 201)).toBeUndefined()
    expect(findLineInWindow(ws, all, { targetLineNumber: 201, targetByteOffset: 104 })).toBe(all[0])
    expect(findLineInWindow(ws, all, { targetByteOffset: 105 })).toBe(all[1])
    expect(findLineInWindow(ws, all, { targetByteOffset: 109 })).toBe(all[2])
    expect(findLineInWindow(ws, all, { targetByteOffset: 105, hintText: '乙' })).toBe(all[2])
    expect(findLineInWindow(ws, all, { targetLineNumber: 900 })).toBe(all[2])
  })

  it('非 UTF-8 按偏移估算，提示文本同距时优先前一行', () => {
    const ws = createSingleChunkWindow(makeChunkResp({
      content: 'hit1\nmiss\nhit2\n', encoding: 'gbk'
    }), () => 1)
    const all = flattenWindowLines(ws)
    expect(findLineInWindow(ws, all, { targetByteOffset: 6 })).toBe(all[1])
    expect(findLineInWindow(ws, all, { targetByteOffset: 6, hintText: 'hit' })).toBe(all[0])
    expect(findLineInWindow(ws, all, { targetByteOffset: 6, hintText: 'missing' })).toBe(all[1])
  })
})

describe('LruCache and LargeChunkCache', () => {
  it('evicts least-recently-used entries when capacity is exceeded', () => {
    const lru = new LruCache<string, number>(2)
    lru.set('a', 1)
    lru.set('b', 2)
    expect(lru.get('a')).toBe(1) // refreshes 'a'
    lru.set('c', 3) // evicts 'b'

    expect(lru.get('b')).toBeUndefined()
    expect(lru.get('a')).toBe(1)
    expect(lru.get('c')).toBe(3)
    expect(lru.size).toBe(2)

    lru.clear()
    expect(lru.size).toBe(0)
  })

  it('evicts oldest chunks by count limit and promotes accessed entries', () => {
    const cache = new LargeChunkCache(3, 1024 * 1024)
    cache.set('k1', makeChunkResp({ bytesRead: 100 }))
    cache.set('k2', makeChunkResp({ bytesRead: 100 }))
    cache.set('k3', makeChunkResp({ bytesRead: 100 }))

    // Access k1 so k2 becomes the oldest
    expect(cache.get('k1')).toBeDefined()
    expect(cache.get('missing')).toBeUndefined()
    expect(cache.hits).toBe(1)
    expect(cache.misses).toBe(1)

    cache.set('k4', makeChunkResp({ bytesRead: 100 }))
    expect(cache.size).toBe(3)
    expect(cache.get('k2')).toBeUndefined()
    expect(cache.get('k1')).toBeDefined()
    expect(cache.get('k3')).toBeDefined()
    expect(cache.get('k4')).toBeDefined()
  })

  it('enforces maxBytes budget (minimum 64KB floor) and rejects oversized single chunk', () => {
    const cache = new LargeChunkCache(16, 128 * 1024)
    cache.set('c1', makeChunkResp({ bytesRead: 60 * 1024 }))
    cache.set('c2', makeChunkResp({ bytesRead: 60 * 1024 }))
    expect(cache.byteSize).toBe(120 * 1024)

    // Adding 30KB exceeds 128KB, so c1 is evicted
    cache.set('c3', makeChunkResp({ bytesRead: 30 * 1024 }))
    expect(cache.get('c1')).toBeUndefined()
    expect(cache.get('c2')).toBeDefined()
    expect(cache.byteSize).toBe(90 * 1024)

    // Overwriting an existing key adjusts byteSize accurately
    cache.set('c3', makeChunkResp({ bytesRead: 40 * 1024 }))
    expect(cache.byteSize).toBe(100 * 1024)

    // Single chunk larger than maxBytes is ignored without evicting existing entries
    cache.set('huge', makeChunkResp({ bytesRead: 256 * 1024 }))
    expect(cache.get('huge')).toBeUndefined()
    expect(cache.size).toBe(2)
  })

  it('invalidates only entries matching the file cache prefix', () => {
    const cache = new LargeChunkCache(16, 1024 * 1024)
    const p1 = buildLargeFileCachePrefix('s1', '/var/log/app.log', 'utf-8', 100)
    const k1a = buildLargeChunkCacheKey('s1', '/var/log/app.log', 'utf-8', 100, '0:100')
    const k1b = buildLargeChunkCacheKey('s1', '/var/log/app.log', 'utf-8', 100, '100:200')
    const k2 = buildLargeChunkCacheKey('s1', '/var/log/other.log', 'utf-8', 100, '0:100')

    cache.set(k1a, makeChunkResp({ bytesRead: 100 }))
    cache.set(k1b, makeChunkResp({ bytesRead: 200 }))
    cache.set(k2, makeChunkResp({ bytesRead: 300 }))

    cache.invalidateFile(p1)
    expect(cache.size).toBe(1)
    expect(cache.byteSize).toBe(300)
    expect(cache.get(k1a)).toBeUndefined()
    expect(cache.get(k2)).toBeDefined()
  })
})

describe('Large file chunk splitting and window merging', () => {
  it('splits LF, CRLF, and unterminated final lines with exact EOL byte widths', () => {
    const res = splitChunkContentWithEol('alpha\r\nbeta\ngamma')
    expect(res.lines).toEqual(['alpha', 'beta', 'gamma'])
    expect(Array.from(res.eolBytes)).toEqual([2, 1, 0])

    const trailingLf = splitChunkContentWithEol('one\ntwo\n')
    expect(trailingLf.lines).toEqual(['one', 'two'])
    expect(Array.from(trailingLf.eolBytes)).toEqual([1, 1])

    expect(splitChunkContentWithEol('')).toEqual({
      lines: [],
      eolBytes: new Uint8Array(0)
    })
  })

  it('merges overlapping appended chunks without duplicating lines', () => {
    let idSeq = 1
    const alloc = () => idSeq++

    const initial = createSingleChunkWindow(
      makeChunkResp({
        content: 'L1\nL2\nL3\n',
        startOffset: 0,
        endOffset: 9,
        bytesRead: 9,
        fileSize: 30,
        startLine: 1,
        hasPrev: false,
        hasNext: true
      }),
      alloc
    )

    const merged = mergeChunkIntoWindow(
      initial,
      makeChunkResp({
        content: 'L2\nL3\nL4\nL5\n',
        startOffset: 3,
        endOffset: 15,
        bytesRead: 12,
        fileSize: 30,
        startLine: 2,
        hasPrev: true,
        hasNext: true
      }),
      'append',
      alloc
    )

    expect(merged.changed).toBe(true)
    expect(merged.next.chunks.length).toBe(2)
    expect(merged.next.chunks[1].lines).toEqual(['L4', 'L5'])
    expect(merged.next.chunks[1].startLine).toBe(4)
    expect(merged.next.chunks[1].startOffset).toBe(9)
  })

  it('merges prepended chunks, deduplicates tail overlap, and propagates exact line numbers', () => {
    let idSeq = 1
    const alloc = () => idSeq++

    const tail = createSingleChunkWindow(
      makeChunkResp({
        content: 'L3\nL4\n',
        startOffset: 6,
        endOffset: 12,
        bytesRead: 6,
        fileSize: 12,
        startLine: 99,
        lineNumberExact: false,
        hasPrev: true,
        hasNext: false
      }),
      alloc
    )

    const prepended = mergeChunkIntoWindow(
      tail,
      makeChunkResp({
        content: 'L1\nL2\nL3\n',
        startOffset: 0,
        endOffset: 9,
        bytesRead: 9,
        fileSize: 12,
        startLine: 1,
        lineNumberExact: true,
        hasPrev: false,
        hasNext: true
      }),
      'prepend',
      alloc
    )

    expect(prepended.changed).toBe(true)
    expect(prepended.next.chunks[0].lines).toEqual(['L1', 'L2'])
    expect(prepended.next.chunks[0].startLine).toBe(1)
    expect(prepended.next.chunks[1].lineNumberExact).toBe(true)
    expect(prepended.next.chunks[1].startLine).toBe(3)
  })

  it('handles boundary empty reads, rotation reset, and max chunk eviction', () => {
    let idSeq = 1
    const alloc = () => idSeq++

    let win = createSingleChunkWindow(
      makeChunkResp({
        content: '0\n',
        startOffset: 0,
        endOffset: 10,
        bytesRead: 10,
        fileSize: 500,
        hasPrev: false,
        hasNext: true
      }),
      alloc
    )

    // Empty append at boundary returns reachedBoundary without changing window
    const atEnd = mergeChunkIntoWindow(
      win,
      makeChunkResp({
        content: '',
        startOffset: 10,
        endOffset: 10,
        bytesRead: 0,
        fileSize: 10,
        hasNext: false
      }),
      'append',
      alloc
    )
    expect(atEnd.reachedBoundary).toBe(true)
    expect(atEnd.next.chunks[0].hasNext).toBe(false)

    // Append more than LARGE_WINDOW_MAX_CHUNKS evicts oldest head chunks
    for (let i = 1; i <= LARGE_WINDOW_MAX_CHUNKS + 2; i += 1) {
      const res = mergeChunkIntoWindow(
        win,
        makeChunkResp({
          content: `${i}\n`,
          startOffset: i * 10,
          endOffset: (i + 1) * 10,
          bytesRead: 10,
          fileSize: 500,
          hasNext: true
        }),
        'append',
        alloc
      )
      win = res.next
    }
    expect(win.chunks.length).toBe(LARGE_WINDOW_MAX_CHUNKS)
    expect(win.chunks[0].startOffset).toBeGreaterThan(0)
    expect(win.chunks[0].hasPrev).toBe(true)

    // Rotated response resets window to single new chunk
    const rotated = mergeChunkIntoWindow(
      win,
      makeChunkResp({
        content: 'fresh\n',
        startOffset: 0,
        endOffset: 6,
        bytesRead: 6,
        fileSize: 6,
        rotated: true,
        hasPrev: false,
        hasNext: false
      }),
      'append',
      alloc
    )
    expect(rotated.changed).toBe(true)
    expect(rotated.next.chunks.length).toBe(1)
    expect(rotated.next.chunks[0].lines).toEqual(['fresh'])
  })
})
