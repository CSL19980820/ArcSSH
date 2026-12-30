import { afterEach, describe, expect, it } from 'vitest'
import {
  clearSessionSftpCache,
  compareSftpEntries,
  createSftpDirectoryFilter,
  dedupedListDir,
  getPathSuggestions,
  getSortedSftpEntries,
  getSftpEntryAddressPath,
  mergeSftpEntriesUpdate,
  peekCachedDir,
  prefetchDirsBatch,
  removeEntriesInBucket,
  renameEntryInBucket,
  runOptimisticDirMutation,
  setCachedDir,
  updateCachedEntryMetadata,
  upsertEntryInBucket
} from '@/components/sftp/sftpCache'
import { createRemoteSelection } from '@/components/sftp/remoteSelection'
import type { SftpDisplayRow } from '@/components/sftp/SftpEntryRow'
import type { SftpEntry } from '@/types/arcssh'

function pendingResult<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => { resolve = accept })
  return { promise, resolve }
}

const id = 'demo-session'
const dir = '/workspace'
const items = (name: string): SftpEntry[] => [{
  name, path: dir + '/' + name, size: 42, isDir: false, isSymlink: false,
  linkTarget: '', mode: '-rw-r--r--', permOctal: '0644', modTime: 123
}]
const read = () => peekCachedDir(id, false, dir)?.map(e => e.name)
afterEach(() => clearSessionSftpCache(id))

describe('文件目录请求顺序', () => {
  it('普通浏览合并同一路径的请求，强制刷新后丢弃迟到的旧列表', async () => {
    const old = pendingResult<SftpEntry[]>()
    const first = dedupedListDir(id, false, dir, () => old.promise)
    expect(dedupedListDir(id, false, dir, async () => [])).toBe(first)
    await dedupedListDir(id, false, dir, async () => items('new'), { force: true })
    old.resolve(items('old'))
    await first
    expect(read()).toEqual(['new'])
  })

  it('批量预取不能覆盖直接打开目录的结果，其他预取仍生效', async () => {
    const old = pendingResult<Record<string, SftpEntry[]>>()
    const batch = prefetchDirsBatch(id, false, [dir, '/other'], () => old.promise)
    await dedupedListDir(id, false, dir, async () => items('direct'))
    old.resolve({ [dir]: items('old'), '/other': [] })
    await batch
    expect(read()).toEqual(['direct'])
    expect(peekCachedDir(id, false, '/other')).toEqual([])
  })

  it('会话清理后旧的列表与预取都不能重新写入缓存', async () => {
    const old = pendingResult<SftpEntry[]>()
    const first = dedupedListDir(id, false, dir, () => old.promise)
    const pending = pendingResult<Record<string, SftpEntry[]>>()
    const batch = prefetchDirsBatch(id, false, ['/other'], () => pending.promise)
    clearSessionSftpCache(id)
    old.resolve(items('old'))
    pending.resolve({ '/other': [] })
    await Promise.all([batch, first])
    expect(read()).toBeUndefined()
    expect(peekCachedDir(id, false, '/other')).toBeUndefined()
  })
})

describe('目录补全', () => {
  it('文件不参与补全，目录优先，历史去重，匹配不区分大小写', () => {
    const dirs = [{ ...items('Logs')[0], isDir: true }, ...items('log.txt')]
    expect(getPathSuggestions(dir, 'LOG', dirs, ['/workspace/Logs', '/old/logs', '/old/logs'])).toEqual([
      { path: '/workspace/Logs', kind: 'dir' }, { path: '/old/logs', kind: 'history' }
    ])
  })

  it('一万条匹配目录只读取首屏八条', () => {
    let reads = 0
    const seed = items('folder')[0]
    const entries = Array.from({ length: 10000 }, (_, i) => ({
      ...seed,
      get isDir() { reads++; return true },
      name: 'folder-' + i
    }))
    expect(getPathSuggestions(dir, 'folder', entries, [])).toHaveLength(8)
    expect(reads).toBe(8)
  })
})

describe('目录筛选与排序', () => {
  const template = items('file')[0]
  const list = [
    { ...template, name: 'log10', size: 20 },
    { ...template, name: 'log2', size: 20, permOctal: '0600' },
    { ...template, name: 'LOG3', isDir: true },
    { ...template, name: 'log1', modTime: 45 },
    { ...template, name: 'other' }
  ]

  it('冷、热筛选与只排序命中项的顺序一致，不改变原目录', () => {
    for (const field of ['name', 'size', 'modTime', 'perm'] as const) {
      for (const order of ['asc', 'desc'] as const) {
        const entries = list.slice()
        const expected = list.filter((e) => e.name.toLowerCase().includes('log'))
          .sort((a, b) => compareSftpEntries(a, b, field, order))
        expect(getSortedSftpEntries(entries, field, order, 'log')).toEqual(expected)
        const all = getSortedSftpEntries(entries, field, order)
        expect(all).toHaveLength(list.length)
        expect(getSortedSftpEntries(entries, field, order, 'log')).toEqual(expected)
        expect(getSortedSftpEntries(entries, field, order)).toBe(all)
        expect(entries).toEqual(list)
      }
    }
    expect(getSortedSftpEntries(items('one'), 'name', 'asc', 'none')).toEqual([])
    expect(getSortedSftpEntries([], 'name', 'asc', 'one')).toEqual([])
  })

  it('窄匹配不预排全目录，已排序时不重复比较', () => {
    let reads = 0
    const entries = Array.from({ length: 1000 }, (_, i) => ({
      ...template, name: 'log-' + i,
      get size() { reads++; return 1000 - i }
    }))
    expect(getSortedSftpEntries(entries, 'size', 'asc', 'log-100')).toHaveLength(1)
    expect(reads).toBe(0)
    const sorted = getSortedSftpEntries(entries, 'size', 'asc')
    expect(reads).toBeGreaterThan(0)
    reads = 0
    expect(getSortedSftpEntries(entries, 'size', 'asc', 'log-9')[0]).toBe(sorted[0])
    expect(reads).toBe(0)
  })

  it('连续输入、退格、替换和清空保持稳定排序，树模式始终保留目录', () => {
    const entries = [
      ...items('日志10.LOG'), ...items('日志2.Log'), ...items('日志2.log'),
      ...items('İstanbul'), ...items('.日志1'), ...items('KEY'), ...list
    ]
    for (const field of ['name', 'size', 'modTime', 'perm'] as const) {
      for (const order of ['asc', 'desc'] as const) {
        for (const view of ['tree', 'list'] as const) {
          const filter = createSftpDirectoryFilter(field, order, view)
          for (const query of ['志', '日志', '日志2', '日志2.l', '日志', 'log', 'l', 'i', 'key', '无', '无匹配', '']) {
            const expected = entries.filter(e =>
              (view === 'tree' && e.isDir) || e.name.toLowerCase().includes(query)
            ).sort((a, b) => compareSftpEntries(a, b, field, order))
            expect(filter(entries, query)).toEqual(expected)
          }
        }
      }
    }
  })

  it('只读取上次命中的文件名，并行目录和新目录快照相互隔离', () => {
    let reads = 0
    const entries = Array.from({ length: 10000 }, (_, i) => ({
      ...template, size: i, get name() { reads++; return 'log-' + i }
    }))
    const other = items('log-12345')
    const filter = createSftpDirectoryFilter('size', 'asc', 'list')
    expect(filter(entries, 'log-12')).toHaveLength(111)
    expect(filter(other, 'log-12')).toHaveLength(1)
    reads = 0
    expect(filter(entries, 'log-123')).toHaveLength(11)
    expect(reads).toBe(111)
    expect(filter(entries, 'log-123')).toHaveLength(11)
    expect(reads).toBe(111)
    expect(filter([...entries, ...other], 'log-1234')).toHaveLength(2)
    expect(filter(entries, '')).toHaveLength(10000)
    expect(filter(entries, 'log-9')).toHaveLength(1111)
  })

  it('同一路径外部更新后重新按大小排序，大小写不同的文件互不影响', () => {
    setCachedDir(id, false, dir, [...items('Log'), ...items('log')])
    const filter = createSftpDirectoryFilter('size', 'asc', 'list')
    const names = () => filter(peekCachedDir(id, false, dir)!, 'log').map(e => e.name)
    expect(names()).toEqual(['Log', 'log'])
    updateCachedEntryMetadata({ sessionId: id, path: dir + '/Log', size: 90 })
    expect(names()).toEqual(['log', 'Log'])
    mergeSftpEntriesUpdate(id, dir, [{ ...items('log')[0], size: 100 }])
    expect(names()).toEqual(['Log', 'log'])
  })
})

describe('目录改名与点文件可见性', () => {
  it('普通文件与点文件互相改名时，两个视图都立即使用正确路径', async () => {
    const target = { ...items('Log')[0], rawPath: dir + '/Log' }
    const other = items('log')[0]
    for (const show of [false, true]) setCachedDir(id, show, dir, [target, other])
    const filter = createSftpDirectoryFilter('name', 'asc', 'list')
    const matches = (show: boolean, query: string) =>
      filter(peekCachedDir(id, show, dir)!, query).map(getSftpEntryAddressPath)
    expect(matches(false, 'log')).toEqual([target.path, other.path])
    await runOptimisticDirMutation(id, false, [dir],
      (bucket, show) => renameEntryInBucket(bucket, target, '.日志', show),
      async () => {
        expect(matches(false, 'log')).toEqual([other.path])
        expect(matches(false, '日志')).toEqual([])
        expect(matches(true, '日志')).toEqual([dir + '/.日志'])
      })
    const hidden = peekCachedDir(id, true, dir)![0]
    await runOptimisticDirMutation(id, true, [dir],
      (bucket, show) => renameEntryInBucket(bucket, hidden, '日志.log', show),
      async () => {
        for (const show of [false, true]) expect(matches(show, '日志.log')).toEqual([dir + '/日志.log'])
      })
  })

  it('创建点文件不会混入普通目录，改名失败后还原排序结果和原始路径', async () => {
    const entry = { ...items('.配置')[0], rawPath: dir + '/.raw' }
    for (const show of [false, true]) setCachedDir(id, show, dir, [])
    await runOptimisticDirMutation(id, true, [dir],
      (bucket, show) => upsertEntryInBucket(bucket, dir, entry, show),
      async () => {})
    expect(read()).toEqual([])
    const filter = createSftpDirectoryFilter('name', 'asc', 'list')
    await expect(runOptimisticDirMutation(id, true, [dir],
      (bucket, show) => renameEntryInBucket(bucket, entry, '配置', show),
      async () => {
        expect(filter(peekCachedDir(id, false, dir)!, '配置')).toHaveLength(1)
        throw new Error('改名失败')
      })).rejects.toThrow('改名失败')
    expect(filter(peekCachedDir(id, false, dir)!, '配置')).toEqual([])
    expect(filter(peekCachedDir(id, true, dir)!, '配置')).toEqual([entry])
  })

  it('目录改名失败时恢复子目录并保留请求期间收到的新列表', async () => {
    const folder = { ...items('目录')[0], isDir: true }
    const children = [{ ...items('文件')[0], path: folder.path + '/文件' }]
    const original = [folder, ...items('other')]
    for (const show of [true, false]) {
      setCachedDir(id, show, dir, original)
      setCachedDir(id, show, folder.path, children)
    }
    const latest = [folder, ...items('external')]
    await expect(runOptimisticDirMutation(id, false, [dir],
      (bucket, show) => renameEntryInBucket(bucket, folder, '新目录', show),
      async () => {
        expect(peekCachedDir(id, false, folder.path)).toBeUndefined()
        setCachedDir(id, true, dir, latest)
        throw new Error('改名失败')
      })).rejects.toThrow('改名失败')
    expect(peekCachedDir(id, false, dir)).toBe(original)
    expect(peekCachedDir(id, true, dir)).toBe(latest)
    for (const show of [true, false]) {
      expect(peekCachedDir(id, show, folder.path)).toBe(children)
    }
  })
})

describe('目录变更与范围操作', () => {
  it('保留空格不同的文件和同前缀目录，移除指定子树', () => {
    const entries = ['报告', '报告 ', 'temp', 'temp-old'].flatMap(items)
    const bucket = new Map([dir, dir + '/temp', dir + '/temp/sub', dir + '/temp-old']
      .map(path => [path, { entries, updatedAt: 0 }]))
    removeEntriesInBucket(bucket, [dir + '/报告 ', dir + '/temp'])
    expect([...bucket.keys()]).toEqual([dir, dir + '/temp-old'])
    expect(bucket.get(dir)?.entries.map(e => e.name)).toEqual(['报告', 'temp-old'])
  })

  it('共享目录和盘符的父级查找均终止在各自根目录', () => {
    for (const root of ['/C:/', '\\\\files\\share\\']) {
      const sep = root.at(-1)!
      const paths = [root, root + 'dir', root + 'dir' + sep + 'child', root + 'dir2']
      const bucket = new Map(paths.map(path => [path, { entries: [], updatedAt: 0 }]))
      removeEntriesInBucket(bucket, [paths[1]])
      expect([...bucket.keys()]).toEqual([root, paths[3]])
    }
  })

  it('删除前已发出的目录读取和预取回执不能恢复旧项', async () => {
    const old = pendingResult<SftpEntry[]>()
    const first = dedupedListDir(id, false, dir, () => old.promise)
    const pending = pendingResult<Record<string, SftpEntry[]>>()
    const batch = prefetchDirsBatch(id, true, [dir], () => pending.promise)
    setCachedDir(id, false, dir, items('obsolete'))
    setCachedDir(id, true, dir, items('obsolete'))
    await runOptimisticDirMutation(id, false, [dir],
      bucket => removeEntriesInBucket(bucket, [dir + '/obsolete']), async () => {})
    old.resolve(items('obsolete'))
    pending.resolve({ [dir]: items('obsolete') })
    await Promise.all([first, batch])
    expect(read()).toEqual([])
    expect(peekCachedDir(id, true, dir)).toEqual([])
  })

  const rows = ['父目录', 'a.log', '加载', 'b.log', '命中.log'].map((name, i): SftpDisplayRow => {
    if (i === 2) return { kind: 'loading', key: name, depth: 1, parentPath: dir }
    const entry = { ...items(name)[0], isDir: i === 0 || i === 4 }
    return { kind: 'entry', key: entry.path, entry, depth: 0, expanded: false, isLoadingChildren: false }
  })
  it('正反范围选取只包含命中项，不包含导航用父目录和加载占位', () => {
    const list = createRemoteSelection(rows, '.log')
    const expected = ['a.log', 'b.log', '命中.log'].map(name => dir + '/' + name)
    expect([...list.range(0, 4)]).toEqual(expected)
    expect([...list.range(4, 0)]).toEqual(expected)
    expect(list.move('Home', -1)).toBe(1)
    expect(list.move('End', 1)).toBe(4)
    expect(list.move('ArrowUp', 3)).toBe(1)
    expect(list.move('ArrowDown', 1)).toBe(3)
    expect(list.move('ArrowDown', 4)).toBe(-1)
  })

  it('同一行换成其他文件时按路径定位，保持手动勾选顺序', () => {
    const list = createRemoteSelection(rows, '')
    const selected = new Set([dir + '/b.log', dir + '/a.log', 'absent'])
    expect(list.entries(selected, 0).map(e => e.name)).toEqual(['b.log', 'a.log'])
    expect(list.indexOf(dir + '/a.log', 3)).toBe(1)
  })
})
