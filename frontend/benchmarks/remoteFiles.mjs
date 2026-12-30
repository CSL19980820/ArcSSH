// 在仓库根目录执行 node frontend/benchmarks/remoteFiles.mjs。只计状态计算，不向服务器发出请求。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import { removeEntriesInBucket } from '../src/components/sftp/sftpCache.ts'
import { createRemoteSelection } from '../src/components/sftp/remoteSelection.ts'

const source = execFileSync('git', ['show', '6a18fcf:frontend/src/components/sftp/sftpCache.ts'], { encoding: 'utf8' })
const old = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'))

function benchmark(name, setup, before, after, check) {
  const times = [[], []]
  for (let round = -2; round < 7; round++) {
    for (const n of round % 2 ? [0, 1] : [1, 0]) {
      const arg = setup()
      const start = performance.now()
      const output = (n === 0 ? before : after)(arg)
      const elapsed = performance.now() - start
      check(output)
      if (round >= 0) times[n].push(elapsed)
    }
  }
  console.log(name, times.map(r => r.sort((a,b) => a - b)[3].toFixed(4)).join(' → '), '毫秒')
}

console.log(process.version, '第九版与工作区交替，预热 2 轮，取 7 轮中位数')
for (const count of [200, 50000]) {
  const entries = Array.from({length:count}, (_,i) => ({ name: '构建-' + i, path: '/work/构建-' + i, isDir: false }))
  const rows = entries.map(entry => ({kind:'entry', entry}))
  const single = new Set([entries.at(-1).path])
  benchmark(count + ' 项，首次选末项', () => rows, list => {
    // 第九版首次选择时为所有行构造路径表。
    const lookup = new Map()
    for (const row of list) if (row.kind === 'entry') lookup.set(row.entry.path, row.entry)
    return [...single].map(path => lookup.get(path))
  }, list => createRemoteSelection(list, '').entries(single, count - 1),
  actual => assert.deepEqual(actual, [entries.at(-1)]))

  const targets = entries.slice(0, count / 10).map(e => e.path)
  for (const dirs of (count === 200 ? [1, 256] : [256])) {
    const setup = () => {
      const bucket = new Map([['/work', { entries, updatedAt: 1 }]])
      for (let i = 1; i < dirs; i++) bucket.set('/work/unrelated-'+i, { entries: [], updatedAt: 1 })
      return bucket
    }
    const run = fn => bucket => { fn(bucket, targets); return bucket }
    const expected = entries.slice(targets.length)
    benchmark(count + ' 项，批量移除 ' + targets.length + ' 项，缓存 ' + dirs + ' 个目录',
      setup, run(old.removeEntriesInBucket), run(removeEntriesInBucket), bucket => {
        assert.equal(bucket.size, dirs)
        assert.deepEqual(bucket.get('/work').entries, expected)
      })
  }
}
