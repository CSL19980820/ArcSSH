// 从仓库根目录运行 node frontend/benchmarks/commandHistory.mjs。需要本地保留 644a43d 提交。
// 只测已加载的 2000 条合成历史的检索和排序，不包含持久化、网络、绘制与终端响应。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

const now = 1800000000000
const history = Array.from({ length: 2000 }, (_, i) => {
  const count = (i * 73 % 175) + 1
  const stat = { count, lastUsedAt: now - (i * 137 % 5000) * 60000 }
  return { command: '# Status 日志 ' + i, ...stat, hosts: { [i % 7 ? 'a' : 'b']: stat } }
})
const json = JSON.stringify(history)
const path = 'frontend/src/lib/commandHistory.ts'
const older = execFileSync('git', ['show', '644a43d:' + path], { encoding: 'utf8' })

async function load(source, label) {
  // 固定时钟与存储，移除后端记录入口。搜索、排序与前缀逻辑来自两个版本的真实源码。
  const code = source.replace(/^import .*terminalBackendBridge'.*$/m, 'const recordCommandHistoryBridge = () => {}')
  const script = 'const Date = { now: () => ' + now + ' };' +
    'const window = { localStorage: { getItem: () => ' + JSON.stringify(json) + ' }, addEventListener() {} };' +
    stripTypeScriptTypes(code) + '\n// ' + label
  return import('data:text/javascript;base64,' + Buffer.from(script).toString('base64'))
}

const before = await load(older, '644a43d')
const after = await load(readFileSync(path, 'utf8'), 'current')
const median = times => times.sort((a, b) => a - b)[Math.floor(times.length / 2)]

for (const [name, search] of [
  ['前缀取第一条', h => h.suggestPrefix('# status', { hostId: 'a', limit: 1 })],
  ['前缀取前八条', h => h.suggestPrefix('# status', { hostId: 'b', limit: 8 })],
  ['空查询取八十条', h => h.searchHistory('', { limit: 80 })],
  ['多词取八十条', h => h.searchHistory('status 日志', { limit: 80 })]
]) {
  assert.deepEqual(search(before), search(after))
  const times = [[], []]
  for (let round = 0; round < 11; round++) {
    for (const i of [round % 2, 1 - round % 2]) {
      const implementation = [before, after][i]
      const start = performance.now()
      for (let sample = 0; sample < 30; sample++) search(implementation)
      if (round > 1) times[i].push((performance.now() - start) / 30)
    }
  }
  const [oldMs, newMs] = times.map(median)
  console.log(name, oldMs.toFixed(3), '→', newMs.toFixed(3), '毫秒/次，', (oldMs / newMs).toFixed(2), '倍')
}
