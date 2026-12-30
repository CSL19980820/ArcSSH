import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  canResumeTransfer, createCompletionTracker, createTransferQueue, runTransferAction, runTransferBatch,
  selectTransferRows, sessionTransferCounts, snapshotTransferHistory, summarizeTransfers, transferActions, transferDirectory, transferPath,
  transferHostLabel, transferRecovery
} from '@/lib/transferQueue'
import { useTelemetryStore } from '@/stores/telemetryStore'
import type { TransferProgress, TransferRecord } from '@/types/arcssh'

function progress(transferId: string, status: TransferProgress['status'], updatedAt = 1): TransferProgress {
  return {
    transferId, sessionId: 's', direction: 'upload', fileName: transferId, remotePath: '/data',
    localPath: 'local', bytesDone: updatedAt, bytesTotal: 100, error: '', status, updatedAt
  }
}

const store = useTelemetryStore.getState()
const transfers = () => useTelemetryStore.getState().transfersBySession.s

afterEach(() => {
  vi.unstubAllGlobals()
  store.clearSessionTelemetry('s')
  store.clearSessionTelemetry('source')
})

describe('会话传输记录', () => {
  it('底栏看不到的任务仅更新字节时复用统计和可见记录，状态变化后重新统计', () => {
    for (const id of ['a', 'b', 'c']) store.applyTransferProgress(progress(id, 'running', 1))
    const before = transfers()
    const counts = sessionTransferCounts(before)
    store.applyTransferProgress(progress('a', 'running', 2))
    expect(sessionTransferCounts(transfers())).toBe(counts)
    expect(transfers()[0]).toBe(before[0])
    expect(transfers()[1]).toBe(before[1])
    expect(transfers()[2].bytesDone).toBe(2)
    store.applyTransferProgress(progress('a', 'done', 3))
    expect(sessionTransferCounts(transfers())).toMatchObject({ running: 2, done: 1 })
  })

  it('全局移除与全局清除同步到跨机两端，保留原编号已续传的任务', () => {
    const relay = { ...progress('relay', 'done', 10), direction: 'relay' as const, srcSessionId: 'source', dstSessionId: 's' }
    store.applyTransferProgress(relay)
    store.applyTransferProgress(progress('retry', 'error', 10))
    store.applyTransferProgress(progress('retry', 'running', 11))
    store.applyTransferProgress(progress('wait', 'paused', 11))
    store.removeGlobalTransfers(snapshotTransferHistory([relay, progress('retry', 'error', 10)]))
    store.applyTransferProgress(relay)
    expect(useTelemetryStore.getState().transfersBySession.source).toEqual([])
    expect(transfers().map(t => t.transferId)).toEqual(['wait', 'retry'])
    store.removeGlobalTransfers('wait')
    expect(transfers().map(t => t.transferId)).toEqual(['retry'])
  })

  it('挂载或切换会话时不重复通知历史，通知只涵盖本次新完成的任务', () => {
    const track = createCompletionTracker()
    const old = progress('old', 'done')
    const recent = progress('recent', 'done')
    expect(track('a', [old])).toEqual([])
    expect(track('a', [recent, old])).toEqual([recent])
    expect(track('a', [recent, old])).toEqual([])
    expect(track('b', [old])).toEqual([])
    expect(track('a', [recent])).toEqual([])
    expect(track('a', [])).toEqual([])
    expect(track('a', [old])).toEqual([old])
  })

  it('跨机传输仅定位本端路径，缺少源路径时不回退到另一台主机', () => {
    const relay = { ...progress('relay', 'done'), direction: 'relay' as const,
      srcSessionId: 'a', dstSessionId: 'b', srcPath: '/from/1', remotePath: '/to/1' }
    expect(transferDirectory(transferPath(relay, 'a'))).toBe('/from')
    expect(transferDirectory(transferPath(relay, 'b'))).toBe('/to')
    expect(transferDirectory(transferPath({ ...relay, srcPath: undefined }, 'a'))).toBe('')
    expect(transferDirectory('/file')).toBe('/')
    const tasks = [relay, progress('a', 'paused'), { ...progress('b', 'running'), direction: 'download' as const }]
    const summary = sessionTransferCounts(tasks)
    expect(summary).toMatchObject({ upload: 1, relay: 1, download: 1, paused: 1, running: 1, done: 1 })
    expect(sessionTransferCounts(tasks)).toBe(summary)
  })

  it('同名路径不代表原连接，旧记录和不能恢复的任务要求重选，不能自动重传', () => {
    const file = { ...progress('doc.txt', 'cancelled'), localPath: 'D:\\data\\doc.txt', remotePath: '/doc.txt' }
    for (const status of ['cancelled', 'error', 'paused']) {
      for (const record of [
        file, { ...file, direction: 'download' },
        { ...file, direction: 'download', childrenCount: 3, resumable: false },
        { ...file, direction: 'download', fileName: 'doc (空目录)' },
        { ...file, direction: 'download', fileName: 'doc 等 3 项 (流式打包下载)' },
        { ...file, remotePath: '/target/doc (1).txt', resumable: false },
        { ...file, direction: 'relay', srcSessionId: 's', dstSessionId: 'b', srcPath: '/a', resumable: true }
      ]) {
        expect(transferRecovery({ ...record, status })).toBe('reselect')
      }
    }
    for (const status of ['running', 'done']) expect(transferRecovery({ ...file, status })).toBeNull()
  })

  it('按原编号重试已取消的单文件，保留副本名，批量只继续可续传的暂停任务', () => {
    for (const direction of ['upload', 'download']) {
      const file = { ...progress('copy', 'cancelled'), direction, fileName: 'doc (1).txt',
        localPath: 'D:\\data\\doc.txt', remotePath: '/doc (1).txt', resumable: true }
      const paused = { ...file, transferId: 'paused', status: 'paused' }
      const failed = { ...file, transferId: 'failed', status: 'error' }
      const old = { ...paused, transferId: 'old', resumable: false }
      expect(transferRecovery(file)).toBe('retry')
      expect(transferRecovery(paused)).toBe('resume')
      expect(transferRecovery(failed)).toBe('resume')
      expect(selectTransferRows([file, paused, failed, old], 'all', '', () => '').resumable).toEqual([paused])
    }
  })

  it('取消后重试沿用任务编号，新进度可见，迟到的上次取消不会覆盖本次传输', () => {
    const cancelled = { ...progress('copy', 'cancelled', 3), startedAt: 1, resumable: true }
    store.applyTransferProgress(cancelled)
    store.applyTransferProgress({ ...cancelled, status: 'running', updatedAt: 4 })
    expect(transfers()[0].status).toBe('cancelled')
    store.applyTransferProgress({ ...cancelled, status: 'running', startedAt: 4, updatedAt: 4, bytesDone: 0 })
    store.applyTransferProgress({ ...cancelled, updatedAt: 5 })
    expect(transfers()).toHaveLength(1)
    expect(transfers()[0]).toMatchObject({ status: 'running', startedAt: 4, bytesDone: 0, endedAt: undefined })
  })

  it('本地清除仅影响当前会话，旧进度不复活任务，同编号的新续传可见', () => {
    const file = { ...progress('a', 'error', 10), startedAt: 1 }
    store.applyTransferProgress(file)
    store.clearFinishedTransfers('s')
    store.applyTransferProgress({ ...file, status: 'running', updatedAt: 9 })
    expect(transfers()).toEqual([])
    store.applyTransferProgress({ ...file, status: 'running', startedAt: 12, updatedAt: 12 })
    expect(transfers()[0]).toMatchObject({ status: 'running', startedAt: 12 })
  })

  it('相同字节的新进度仍更新时序，后到的旧进度不能回退', () => {
    const file = { ...progress('a', 'running', 10), startedAt: 1 }
    store.applyTransferProgress(file)
    store.applyTransferProgress({ ...file, updatedAt: 15 })
    store.applyTransferProgress({ ...file, updatedAt: 12, bytesDone: 4 })
    expect(transfers()[0]).toMatchObject({ bytesDone: 10, updatedAt: 15 })
  })

  it('只对历史记录限量，清除历史保留传输中和已暂停任务', () => {
    store.applyTransferProgress(progress('long', 'running'))
    store.applyTransferProgress(progress('wait', 'paused'))
    for (let i = 0; i < 60; i++) store.applyTransferProgress(progress(String(i), 'done'))
    expect(transfers()).toHaveLength(52)
    expect(transfers().at(-1)?.transferId).toBe('10')
    store.clearFinishedTransfers('s')
    expect(transfers().map((t) => t.transferId)).toEqual(['wait', 'long'])
    expect(transfers()[0].endedAt).toBeUndefined()
  })

  it('保留刚结束的长期任务，允许取消后新任务和失败后继续', () => {
    store.applyTransferProgress(progress('long', 'running'))
    for (let i = 0; i < 50; i++) store.applyTransferProgress(progress(String(i), 'done'))
    store.applyTransferProgress(progress('long', 'cancelled', 3))
    store.applyTransferProgress(progress('long', 'running', 2))
    expect(transfers()[0]).toMatchObject({ transferId: 'long', status: 'cancelled' })
    expect(transfers()).toHaveLength(50)
    store.applyTransferProgress(progress('retry', 'error', 4))
    store.applyTransferProgress(progress('retry', 'running', 5))
    expect(transfers()[0]).toMatchObject({ transferId: 'retry', status: 'running', endedAt: undefined })
    store.clearFinishedTransfers('s')
    expect(transfers()).toHaveLength(1)
  })

  it('同一毫秒内已完成的任务不会被迟到的运行通知重新打开', () => {
    store.applyTransferProgress(progress('short', 'done', 1))
    store.applyTransferProgress(progress('short', 'running', 1))
    expect(transfers()[0].status).toBe('done')
  })
})

function pendingList() {
  let resolve!: (rows: TransferRecord[]) => void
  const result = new Promise<TransferRecord[]>((done) => { resolve = done })
  return { read: () => result, resolve }
}

function setupQueue() {
  const publish = vi.fn<(records: TransferRecord[], summary: ReturnType<typeof summarizeTransfers>) => void>()
  const loading = vi.fn<(busy: boolean) => void>()
  const queue = createTransferQueue(publish, loading)
  const frames = new Map<number, FrameRequestCallback>()
  let seq = 0
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++seq, cb)
    return seq
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const tick = () => {
    for (const frame of Array.from(frames.values())) frame(0)
  }
  return { queue, publish, loading, tick, frames, rows: () => publish.mock.calls.at(-1)![0] }
}

describe('全局传输中心', () => {
  it('纯字节变化复用筛选索引，速率与剩余字节和完整重算一致', async () => {
    const { queue, rows, tick, publish } = setupQueue()
    const initial = Array.from({ length: 500 }, (_, i) => ({
      ...progress(String(i), 'running', 5), bytesPerSec: 20, resumable: true
    }))
    await queue.refresh(async () => initial)
    const summary = () => publish.mock.calls.at(-1)![1]
    const layout = summary().layout
    queue.push({ ...initial[15], updatedAt: 10, bytesDone: 30, bytesPerSec: 32 })
    queue.push({ ...initial[260], updatedAt: 12, bytesDone: 75, bytesPerSec: 9 })
    tick()
    expect(summary().layout).toBe(layout)
    expect({ ...summary(), layout: rows() }).toEqual(summarizeTransfers(rows()))
    queue.push({ ...initial[15], updatedAt: 14, status: 'paused' })
    tick()
    expect(summary()).toEqual(summarizeTransfers(rows()))
    expect(summary().layout).not.toBe(layout)
    queue.push({ ...initial[20], updatedAt: 14, fileName: '最新文件' })
    tick()
    expect(selectTransferRows(summary().layout, 'all', '最新', () => '').rows).toEqual([20])
  })

  it('清除期间开始续传和刚刚完成的任务保留，旧历史不复活', async () => {
    const { queue, rows, tick } = setupQueue()
    await queue.refresh(async () => [progress('a', 'done'), progress('b', 'error'), progress('c', 'running')])
    queue.push(progress('b', 'running', 5))
    queue.push(progress('c', 'done', 5))
    queue.clearHistory(snapshotTransferHistory(rows()))
    queue.push(progress('a', 'done'))
    tick()
    expect(rows().map(r => [r.transferId, r.status])).toEqual([['b', 'running'], ['c', 'done']])
  })

  it.each(['error', 'cancelled'] as const)('清历史的回执晚于同编号的新一轮 %s，全局和会话都保留新记录', async status => {
    const { queue, rows, tick } = setupQueue()
    const before = { ...progress('new-attempt', 'error', 4), startedAt: 1, resumable: true }
    const after = { ...before, status, startedAt: 5, updatedAt: 6 }
    await queue.refresh(async () => [before])
    store.applyTransferProgress(before)
    const history = snapshotTransferHistory(rows(), transfers())
    queue.push(after)
    store.applyTransferProgress(after)
    queue.clearHistory(history)
    store.removeGlobalTransfers(history)
    tick()
    await queue.refresh(async () => [after])
    expect(rows()).toEqual([after])
    expect(transfers()[0]).toMatchObject(after)
  })

  it('重试准备期清理历史，准备失败后原记录还能刷新和重试', async () => {
    const { queue, rows } = setupQueue()
    const failed = { ...progress('preparing', 'error', 4), startedAt: 1, resumable: true }
    const done = { ...progress('done', 'done', 3), startedAt: 2 }
    await queue.refresh(async () => [failed, done])
    store.applyTransferProgress(failed)
    store.applyTransferProgress(done)
    const wait = pendingList()
    const retry = runTransferAction('resume', failed.transferId, async () => {
      await wait.read()
      throw new Error('读取目录失败')
    })
    const history = snapshotTransferHistory(rows(), transfers())
    queue.clearHistory(history)
    store.removeGlobalTransfers(history)
    store.clearFinishedTransfers('s')
    wait.resolve([])
    await expect(retry).rejects.toThrow('读取目录失败')
    await queue.refresh(async () => [failed])
    expect(rows()).toEqual([failed])
    expect(transfers().map(r => r.transferId)).toEqual(['preparing'])
  })

  it('准备期在清除回执前结束，保留后端实际留下的失败记录，旧事件不能恢复已删记录', async () => {
    const { queue, rows, tick } = setupQueue()
    const failed = { ...progress('kept', 'error', 3), startedAt: 1, resumable: true }
    const deleted = { ...progress('deleted', 'cancelled', 4), startedAt: 2 }
    await queue.refresh(async () => [failed, deleted])
    store.applyTransferProgress(failed)
    store.applyTransferProgress(deleted)
    const history = snapshotTransferHistory(rows(), transfers())
    await expect(runTransferAction('resume', failed.transferId, async () => {
      throw new Error('目录已移动')
    })).rejects.toThrow('目录已移动')
    await queue.refresh(async () => [failed], history)
    queue.clearHistory(history)
    store.removeGlobalTransfers(history)
    queue.push(deleted)
    store.applyTransferProgress(deleted)
    tick()
    expect(rows()).toEqual([failed])
    expect(transfers().map(r => r.transferId)).toEqual(['kept'])
    const restarted: TransferProgress = { ...deleted, startedAt: 5, updatedAt: 6, status: 'error' }
    queue.push(restarted)
    tick()
    expect(rows()).toEqual([restarted, failed])
  })

  it('批量操作只覆盖匹配的可暂停或可继续任务，包含主机名和源路径搜索', () => {
    const file = { ...progress('a', 'running'), resumable: true, hostName: 'East' }
    const files = [file, { ...file, transferId: 'b', status: 'paused' },
      { ...file, transferId: 'c', status: 'error' }, { ...file, transferId: 'd', resumable: false },
      { ...file, transferId: 'e', hostName: 'West' }, { ...file, transferId: 'f', direction: 'relay', srcPath: '/Demo' }]
    const active = selectTransferRows(files, 'active', 'east', r => r.hostName || '')
    expect(active.rows).toEqual([0, 3, 5])
    expect(active.pausable.map(r => r.transferId)).toEqual(['a'])
    expect(selectTransferRows(files, 'paused', 'east', r => r.hostName || '').resumable).toEqual([files[1]])
    expect(selectTransferRows(files, 'all', 'demo', () => '').rows).toEqual([5])
    expect(selectTransferRows(files, 'done', '', () => '').rows).toEqual([2])
  })

  it('复用会话编号不会把旧记录归给新主机，进行中只临时展示仍连接的端点', () => {
    const sessions = {
      s: { hostId: 'new', hostName: '新主机', host: 'example', status: 'connected' as const },
      source: { hostId: 'src', hostName: '另一台', host: 'source', status: 'connected' as const }
    }
    const label = (r: TransferRecord) => transferHostLabel(r, sessions)
    const history = (['paused', 'error', 'cancelled', 'done'] as const).map(status => progress(status, status))
    expect(history.map(label)).toEqual(['', '', '', ''])
    expect(selectTransferRows(history, 'all', '新主机', label).rows).toEqual([])
    expect(label({ ...history[0], hostId: 'old', hostName: '原主机', srcSessionId: 'source' })).toBe('原主机')
    const live = progress('live', 'running')
    expect(label(live)).toBe('新主机')
    expect(label({ ...live, hostId: 'old' })).toBe('')
    expect(transferHostLabel(live, { s: { ...sessions.s, status: 'disconnected' } })).toBe('')
    expect(label({ ...live, direction: 'relay', srcSessionId: 'source', dstSessionId: 's' })).toBe('另一台 → 新主机')
    expect(selectTransferRows([live], 'active', '', label, 'new').rows).toEqual([])
  })

  it('精确主机过滤只按已登记的编号，批量不混入同名主机、旧记录和文件名命中项', () => {
    const first = { ...progress('first', 'paused'), resumable: true, hostName: '华东', hostId: 'east-1' }
    const rows = [
      first, { ...first, transferId: 'renamed', hostName: '原名' },
      { ...first, transferId: 'same-name', hostId: 'east-2' },
      { ...first, transferId: 'legacy', hostId: undefined },
      { ...first, transferId: 'path', hostName: '华西', hostId: 'west', fileName: '华东.csv' },
      { ...first, transferId: 'active', status: 'running' },
      { ...first, transferId: 'failure', status: 'error', error: 'Disk Full' },
    ]
    const label = (r: TransferRecord) => transferHostLabel(r, {})
    expect(summarizeTransfers(rows).hostIds.get('华东')).toBe('')
    expect(selectTransferRows(rows, 'paused', '华东', label).rows).toEqual([0, 2, 3, 4])
    const scoped = selectTransferRows(rows, 'all', '', label, first.hostId)
    expect(scoped.rows).toEqual([0, 1, 5, 6])
    expect(scoped.pausable).toEqual([rows[5]])
    expect(scoped.resumable).toEqual([rows[0], rows[1]])
    expect(selectTransferRows(rows, 'failed', 'disk full', label, first.hostId).rows).toEqual([6])
    expect(selectTransferRows(rows, 'failed', 'disk full', label, 'west').rows).toEqual([])
  })

  it('更新同一失败任务的错误原因或主机编号时，筛选与当前记录同步', async () => {
    const { queue, tick, publish } = setupQueue()
    const first = { ...progress('first', 'error'), hostName: '华东', hostId: 'old', error: '目录不存在' }
    const layout = () => publish.mock.calls.at(-1)![1].layout
    await queue.refresh(async () => [first])
    queue.push({ ...progress('first', 'error', 2), error: '空间不足' })
    tick()
    expect(selectTransferRows(layout(), 'failed', '空间不足', () => '', 'old').rows).toEqual([0])
    expect(selectTransferRows(layout(), 'failed', '目录不存在', () => '').rows).toEqual([])
    const current = { ...progress('first', 'error', 3), error: '空间不足', hostId: 'new' }
    queue.push(current)
    tick()
    expect(selectTransferRows(layout(), 'failed', '空间不足', () => '', 'old').rows).toEqual([])
    expect(selectTransferRows(layout(), 'failed', '空间不足', () => '', 'new').rows).toEqual([0])
  })

  it('批量快速回执仅通知首尾两次，无需浏览器刷新即可开始下一批', async () => {
    const records = Array.from({ length: 1024 }, (_, i) => ({ ...progress('batch-' + i, 'paused'), resumable: true }))
    const idleCounts: number[] = []
    const unsubscribe = transferActions.subscribe(() => {
      idleCounts.push(records.filter(record => !transferActions.busy(record.transferId)).length)
    })
    try {
      const batch = runTransferBatch(records, 'resume', async () => {})
      expect(idleCounts).toEqual([0])
      expect((await batch).accepted).toBe(records.length)
      expect(idleCounts).toEqual([0, records.length])
      expect((await runTransferBatch(records, 'resume', async () => {})).accepted).toBe(records.length)
      expect(idleCounts).toEqual([0, records.length, 0, records.length])
    } finally {
      unsubscribe()
    }
  })

  it('中途回执不依赖动画帧，取消排队和清除历史同步读取当前任务', async () => {
    vi.useFakeTimers()
    const files = Array.from({ length: 6 }, (_, i) => ({ ...progress('test-' + i, 'error'), resumable: true }))
    const ready = pendingList()
    const waiting = pendingList()
    const calls: string[] = []
    const notify = vi.fn()
    const unsubscribe = transferActions.subscribe(notify)
    try {
      const batch = runTransferBatch(files, 'resume', async id => {
        calls.push(id)
        return id === files[0].transferId ? ready.read() : waiting.read()
      })
      expect(notify).toHaveBeenCalledOnce()
      expect(snapshotTransferHistory(files).size).toBe(0)
      const version = transferActions.snapshot()
      ready.resolve([])
      await vi.advanceTimersByTimeAsync(0)
      expect(transferActions.snapshot()).toBeGreaterThan(version)
      expect(transferActions.busy(files[0].transferId)).toBe(false)
      expect(transferActions.queued(files[4].transferId)).toBe(false)
      expect(notify).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(16)
      expect(notify).toHaveBeenCalledTimes(2)
      transferActions.cancelQueued(files[5].transferId)
      expect(notify).toHaveBeenCalledTimes(3)
      expect([...snapshotTransferHistory(files).keys()]).toEqual(['test-0', 'test-5'])
      const duplicate = vi.fn()
      expect((await runTransferBatch(files.slice(1, 5), 'resume', duplicate)).busy).toBe(4)
      expect(duplicate).not.toHaveBeenCalled()
      waiting.resolve([])
      expect(await batch).toMatchObject({ accepted: 5, cancelled: 1 })
      expect(calls).toEqual(['test-0', 'test-1', 'test-2', 'test-3', 'test-4'])
      expect(notify).toHaveBeenCalledTimes(4)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      unsubscribe()
      ready.resolve([])
      waiting.resolve([])
      vi.useRealTimers()
    }
  })

  it('批量续传按会话补位，取消等待项不发请求，失败、暂停和已接收分别计数', async () => {
    const records = Array.from({ length: 8 }, (_, i) => ({
      ...progress(String(i), 'paused'), sessionId: i < 7 ? 's' : 'other', resumable: true
    }))
    const calls: string[] = []
    const first = pendingList()
    const batch = runTransferBatch(records, 'resume', async id => {
      calls.push(id)
      if (id === '4') throw new Error('no space')
      if (id === '5') throw new Error('transfer paused')
      return first.read()
    })
    expect(calls).toEqual(['0', '1', '2', '3', '7'])
    expect(transferActions.queued('4')).toBe(true)
    const duplicate = vi.fn()
    expect(await runTransferAction('resume', '4', duplicate)).toBe('busy')
    expect(await runTransferAction('resume', '1', duplicate)).toBe('busy')
    expect(duplicate).not.toHaveBeenCalled()
    expect(await runTransferAction('pause', '1', async () => {})).toBe('accepted')
    transferActions.cancelQueued('6')
    first.resolve([])
    const result = await batch
    expect(calls).toEqual(['0', '1', '2', '3', '7', '4', '5'])
    expect(result).toMatchObject({ accepted: 5, paused: 1, cancelled: 1, busy: 0 })
    expect(result.errors).toEqual([new Error('no space')])
    expect(records.every(r => !transferActions.busy(r.transferId))).toBe(true)
    expect(await runTransferAction('resume', '4', async () => {})).toBe('accepted')
    expect(await runTransferAction('resume', '1', async () => { throw new Error('context canceled\ncopy stopped') })).toBe('cancelled')
    expect(await runTransferAction('resume', '1', async () => { throw new Error('transfer paused\nsession replaced') })).toBe('paused')
  })

  it('成功移除后到达的事件和旧列表都不能恢复该任务', async () => {
    const { queue, rows, tick } = setupQueue()
    await queue.refresh(async () => [progress('removed', 'paused', 3)])
    queue.remove('removed')
    queue.push(progress('removed', 'running', 2))
    tick()
    expect(rows()).toEqual([])
    await queue.refresh(async () => [progress('removed', 'paused', 3)])
    expect(rows()).toEqual([])
  })

  it('取消目录任务后省略的恢复标记不会继承旧值，单文件重试即使已完成也能更新', async () => {
    const { queue, rows, tick } = setupQueue()
    const dir = { ...progress('dir', 'running', 2), startedAt: 1, childrenCount: 3, resumable: true }
    const file = { ...progress('file', 'cancelled', 2), startedAt: 1, resumable: true }
    await queue.refresh(async () => [dir, file])
    queue.push({ ...progress('dir', 'cancelled', 3), startedAt: 1, childrenCount: 3 })
    queue.push({ ...progress('file', 'done', 3), startedAt: 3 })
    tick()
    expect(transferRecovery(rows()[0])).toBe('reselect')
    expect(rows()[1]).toMatchObject({ status: 'done', startedAt: 3 })
    await queue.refresh(async () => [dir, file])
    expect(rows().map(r => r.status)).toEqual(['cancelled', 'done'])
  })

  it('刷新保留同一任务已显示的较新状态和列表里的主机信息', async () => {
    const { queue, rows, tick } = setupQueue()
    queue.push(progress('a', 'done', 5))
    tick()
    await queue.refresh(async () => [{ ...progress('a', 'running', 2), hostName: 'test' }])
    expect(rows()[0]).toMatchObject({ status: 'done', updatedAt: 5, hostName: 'test' })
  })

  it('同毫秒的过期进度不会撤销暂停、失败和已传字节，也不重新发布列表', async () => {
    const { queue, rows, tick, publish } = setupQueue()
    await queue.refresh(async () => [
      { ...progress('a', 'paused', 4), startedAt: 1 },
      { ...progress('b', 'error', 4), startedAt: 1 },
      { ...progress('c', 'running', 4), startedAt: 1 }
    ])
    for (const id of ['a', 'b', 'c']) {
      queue.push({ ...progress(id, 'running', 4), startedAt: 1, bytesDone: 2 })
    }
    tick()
    expect(publish).toHaveBeenCalledTimes(1)
    queue.push({ ...progress('a', 'running', 4), startedAt: 4, bytesDone: 0 })
    tick()
    expect(rows()[0]).toMatchObject({ status: 'running', startedAt: 4, bytesDone: 0 })
  })

  it('同一帧内只合并一次，每个任务采用最新进度，保留其他行与主机信息', async () => {
    const { queue, publish, tick, rows, frames } = setupQueue()
    const records = Array.from({ length: 1000 }, (_, i) => ({
      ...progress(String(i), 'running'), hostName: 'test'
    }))
    await queue.refresh(async () => records)
    publish.mockClear()
    for (let i = 0; i < 100; i++) {
      queue.push(progress(String(999 - i % 20), 'running', i + 2))
    }
    expect(frames.size).toBe(1)
    tick()
    expect(publish).toHaveBeenCalledTimes(1)
    expect(rows()[0]).toBe(records[0])
    expect(rows()[999]).toMatchObject({ hostName: 'test', updatedAt: 82 })
    expect(rows()[980].updatedAt).toBe(101)
  })

  it('初次刷新覆盖不了已显示的完成状态、待显示的新任务和暂停后的续传', async () => {
    const { queue, rows, tick, frames } = setupQueue()
    const list = pendingList()
    const loading = queue.refresh(list.read)
    queue.push(progress('a', 'done', 3))
    tick()
    queue.push(progress('a', 'running', 2))
    queue.push(progress('b', 'paused', 4))
    queue.push(progress('b', 'running', 5))
    queue.push(progress('c', 'running', 6))
    list.resolve([progress('a', 'running', 1), progress('c', 'cancelled', 6)])
    await loading
    expect(frames.size).toBe(0)
    expect(rows().map((r) => [r.transferId, r.status])).toEqual([
      ['b', 'running'], ['a', 'done'], ['c', 'cancelled']
    ])
  })

  it('刷新与清除历史交错时忽略旧列表，删除的记录不会被排队事件恢复', async () => {
    const { queue, rows, tick, loading } = setupQueue()
    const first = pendingList()
    const oldRequest = queue.refresh(first.read)
    queue.push(progress('old', 'done'))
    const cleared = pendingList()
    const refresh = queue.refresh(cleared.read)
    queue.push(progress('removed', 'error'))
    queue.remove('removed')
    cleared.resolve([progress('removed', 'error'), progress('wait', 'paused')])
    await refresh
    first.resolve([progress('old', 'done')])
    await oldRequest
    tick()
    expect(rows().map((r) => r.transferId)).toEqual(['wait'])
    expect(loading).toHaveBeenLastCalledWith(false)
    queue.push(progress('next', 'running', 8))
    tick()
    expect(rows()[0].transferId).toBe('next')
  })

  it('列表读取失败不丢进度，关闭后丢弃未显示的事件和迟到的列表', async () => {
    const { queue, rows, tick, frames, publish } = setupQueue()
    await expect(queue.refresh(async () => { throw new Error('failed') })).rejects.toThrow('failed')
    queue.push(progress('a', 'running'))
    tick()
    expect(rows()[0].status).toBe('running')
    const list = pendingList()
    const request = queue.refresh(list.read)
    queue.push(progress('a', 'done'))
    queue.close()
    list.resolve([progress('a', 'paused')])
    await request
    expect(frames.size).toBe(0)
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('只有支持续传的上传和下载任务提供暂停和续传操作', () => {
    const file = { ...progress('a', 'running'), resumable: true }
    expect(canResumeTransfer(file)).toBe(true)
    expect(canResumeTransfer({ ...file, direction: 'download' })).toBe(true)
    expect(canResumeTransfer({ ...file, direction: 'relay' })).toBe(false)
    expect(canResumeTransfer(progress('packed', 'running'))).toBe(false)
  })
})
