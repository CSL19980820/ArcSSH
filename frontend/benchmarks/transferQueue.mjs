// 仓库根目录运行 node frontend/benchmarks/transferQueue.mjs。合成任务，只测进度合并、统计和筛选。
import assert from 'node:assert/strict'
import { createTransferQueue, selectTransferRows } from '../src/lib/transferQueue.ts'

let frame
globalThis.requestAnimationFrame = callback => { frame = callback; return 1 }
globalThis.cancelAnimationFrame = () => { frame = undefined }
const host = r => r.hostName
const median = times => times.sort((a, b) => a - b)[Math.floor(times.length / 2)]

// 变更前每帧全表 map、汇总、筛选并创建展示行。
function original(initial, query) {
  let records = initial
  return updates => {
    const pending = new Map()
    for (const r of updates) pending.set(r.transferId, r)
    records = records.map(r => {
      const update = pending.get(r.transferId)
      if (!update) return r
      pending.delete(r.transferId)
      if (r.updatedAt > update.updatedAt) return r
      return { ...r, ...update, paused: update.paused, etaSec: update.etaSec }
    })
    let running = 0, paused = 0, failed = 0, done = 0, totalBps = 0, totalRemaining = 0
    for (const r of records) {
      if (r.status === 'running') {
        running++
        totalBps += r.bytesPerSec || 0
        if (r.bytesTotal > r.bytesDone) totalRemaining += r.bytesTotal - r.bytesDone
      } else if (r.status === 'paused') paused++
      else {
        if (r.status === 'error') failed++
        done++
      }
    }
    const filtered = query ? records.filter(r =>
      [r.fileName, r.remotePath, r.localPath, r.srcPath].some(p => p?.toLowerCase().includes(query))
    ) : records
    const flat = []
    for (const rec of filtered) flat.push({ kind: 'parent', rec })
    return [running, paused, failed, done, totalBps, totalRemaining, flat.length, flat[0]?.rec.bytesDone, flat.at(-1)?.rec.transferId]
  }
}

async function optimized(initial, query) {
  let layout, rows, result
  const queue = createTransferQueue((records, summary) => {
    if (summary.layout !== layout) {
      layout = summary.layout
      rows = selectTransferRows(layout, 'all', query, host).rows
    }
    const { running, paused, failed, done, totalBps, totalRemaining } = summary
    result = [running, paused, failed, done, totalBps, totalRemaining, rows.length,
      records[rows[0]]?.bytesDone, records[rows.at(-1)]?.transferId]
  }, () => {})
  await queue.refresh(async () => initial)
  return updates => {
    for (const r of updates) queue.push(r)
    frame()
    return result
  }
}

async function compare(count, query) {
  const initial = Array.from({ length: count }, (_, i) => ({
    transferId: String(i), sessionId: 'demo', hostName: 'test', direction: 'download',
    fileName: 'report-' + i + '.csv', remotePath: '/data/reports/' + i, localPath: '/downloads/' + i,
    status: i < 20 ? 'running' : i % 2 ? 'paused' : 'done', bytesTotal: 1000, bytesDone: 0,
    updatedAt: 1, bytesPerSec: 100, resumable: true
  }))
  const batches = Array.from({ length: 40 }, (_, n) => initial.slice(0, 20).map(r =>
    ({ ...r, updatedAt: n + 2, bytesDone: n + 1, bytesPerSec: n + 1 })
  ))
  const times = [[], []]
  for (let round = -2; round < 7; round++) {
    const read = [original(initial, query), await optimized(initial, query)]
    const outputs = [[], []]
    for (const i of round % 2 ? [0, 1] : [1, 0]) {
      const start = performance.now()
      for (const updates of batches) outputs[i].push(read[i](updates))
      if (round >= 0) times[i].push(performance.now() - start)
    }
    assert.deepEqual(outputs[0], outputs[1])
  }
  console.log(count + ' 项，' + (query ? '搜索 ' + query : '全部') + '，40 轮每轮 20 条进度，',
    times.map(t => median(t).toFixed(3)).join(' → ') + ' 毫秒')
}

for (const count of [1000, 10000]) {
  await compare(count, '')
  await compare(count, 'report-1')
}
