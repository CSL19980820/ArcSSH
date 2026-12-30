// 仓库根目录执行 node --expose-gc frontend/benchmarks/sftpFilter.mjs。只测合成目录，不含网络和渲染。
import assert from 'node:assert/strict'
import {
  compareSftpEntries, createSftpDirectoryFilter, getSortedSftpEntries
} from '../src/components/sftp/sftpCache.ts'

let seed = 20261229
const random = () => (seed = seed * 48271 % 2147483647)
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
const makeFilter = () => createSftpDirectoryFilter('name', 'asc', 'list')

function compare(label, runs) {
  const expected = runs[0]()
  assert.deepEqual(runs[1](), expected)
  const times = [[], []]
  for (let round = -2; round < 7; round++) {
    for (const index of round % 2 ? [0, 1] : [1, 0]) {
      const start = performance.now()
      runs[index]()
      if (round >= 0) times[index].push(performance.now() - start)
    }
  }
  console.log(label, times.map(samples => median(samples).toFixed(3)).join(' → '), '毫秒')
}

function retained(label, create) {
  if (!global.gc) return
  const bytes = []
  for (let i = 0; i < 3; i++) {
    global.gc()
    const start = process.memoryUsage().heapUsed
    const live = Array.from({ length: 12 }, create)
    global.gc()
    bytes.push((process.memoryUsage().heapUsed - start) / live.length)
    live.length = 0
  }
  console.log(label, (median(bytes) / 1024).toFixed(1), 'KiB/窗格')
}

for (const length of [10000, 50000]) {
  const entries = Array.from({ length }, (_, i) => {
    const name = (i % 9 === 0 ? '中文日志-' : '') + (i % 4 ? 'app-' : 'APP-') + random() + '.log'
    return { name, path: '/demo/' + name, isDir: i % 31 === 0, size: random(), modTime: random() }
  })
  console.log(length, '项')
  const sorted = getSortedSftpEntries(entries, 'name', 'asc')
  const originalFilter = (list, query) => list.filter(entry => entry.name.toLowerCase().includes(query))
  compare('新目录首次筛选 app-12', [
    () => originalFilter(entries.slice(), 'app-12').sort((a, b) => compareSftpEntries(a, b, 'name', 'asc')),
    () => makeFilter()(entries.slice(), 'app-12')
  ])
  for (const input of ['log', '123456', '中文日志', 'app-123456']) {
    const queries = Array.from(input, (_, i) => input.slice(0, i + 1))
    const check = makeFilter()
    for (const query of queries) {
      assert.deepEqual(check(entries, query), originalFilter(sorted, query))
    }
    compare('已排序目录逐字输入 ' + input, [
      () => queries.map(query => originalFilter(sorted, query).length),
      () => {
        const filter = makeFilter()
        return queries.map(query => filter(entries, query).length)
      }
    ])
  }
  retained('原先无选中项时仍构建的路径表', () => {
    const map = new Map()
    for (const entry of sorted) map.set(entry.path, entry)
    return map
  })
  for (const input of ['log', 'app-1', 'app-123456']) {
    retained('连续输入 ' + input + ' 后保留的筛选结果', () => {
      const filter = makeFilter()
      for (let end = 1; end <= input.length; end++) filter(entries, input.slice(0, end))
      return filter
    })
  }
}
