// 在仓库根目录执行 node frontend/benchmarks/sftpNavigation.mjs。仅测内存操作，不含网络与绘制。
import assert from 'node:assert/strict'
import { getSortedSftpEntries } from '../src/components/sftp/sftpCache.ts'
import {
  createSingleChunkWindow,
  findExactWindowLine,
  flattenWindowLines,
  mergeChunkIntoWindow
} from '../src/components/sftp/largeFileHelpers.ts'

function compare(label, before, after) {
  const samples = [[], []]
  assert.deepEqual(before(), after())
  for (let round = -2; round < 7; round++) {
    for (const i of round % 2 ? [0, 1] : [1, 0]) {
      const run = i ? after : before
      const start = performance.now()
      run()
      if (round >= 0) samples[i].push(performance.now() - start)
    }
  }
  const medians = samples.map((seq) => seq.sort((a, b) => a - b)[3].toFixed(6))
  console.log(label, medians.join(' → '), '毫秒')
}

let seed = 20261229
const random = () => (seed = seed * 48271 % 2147483647)
const entries = Array.from({ length: 10000 }, (_, i) => ({
  name: 'app-' + random() + '.log',
  isDir: i % 31 === 0,
  size: random(),
  modTime: random()
}))
getSortedSftpEntries(entries, 'name', 'asc')
for (const [query, cold] of [['log', false], ['app-12', false], ['app-12', true]]) {
  const input = () => cold ? entries.slice() : entries
  compare(
    (cold ? '新目录' : '已排序目录') + '筛选 ' + query,
    () => getSortedSftpEntries(input().filter((e) => e.name.toLowerCase().includes(query)), 'name', 'asc'),
    () => getSortedSftpEntries(input(), 'name', 'asc', query)
  )
}

const content = '2026 INFO checking state\n'.repeat(10000)
const bytes = content.length
let windowState
for (let i = 0; i < 8; i++) {
  const response = {
    content, encoding: 'utf-8', bytesRead: bytes, fileSize: 8 * bytes, modTime: 1,
    startOffset: i * bytes, endOffset: (i + 1) * bytes, hasNext: i < 7, hasPrev: i > 0,
    startLine: i * 10000 + 1, lineNumberExact: true
  }
  windowState = i === 0
    ? createSingleChunkWindow(response, () => i)
    : mergeChunkIntoWindow(windowState, response, 'append', () => i).next
}
const lines = flattenWindowLines(windowState)
assert.equal(lines.length, 80000)
assert.equal(findExactWindowLine(windowState, lines, 79000)?.globalIndex, 78999)
compare(
  '8 万行窗口跳到第 79000 行',
  () => {
    const hit = flattenWindowLines(windowState).find((l) => l.lineNumberExact && l.lineNumber === 79000)
    return lines.findIndex((l) => l.key === hit.key)
  },
  () => findExactWindowLine(windowState, lines, 79000).globalIndex
)
