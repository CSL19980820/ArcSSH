import type { SessionInfo, TransferProgress, TransferRecord } from '@/types/arcssh'

export function isTransferHistory(status: string): boolean {
  return status === 'done' || status === 'error' || status === 'cancelled'
}

export function canResumeTransfer(record: TransferRecord): boolean {
  return !!record.resumable && (record.direction === 'upload' || record.direction === 'download')
}

export function transferPath(record: TransferRecord, sessionId: string) {
  if (record.direction === 'relay' && record.srcSessionId === sessionId && record.dstSessionId !== sessionId) {
    return record.srcPath || ''
  }
  return record.remotePath
}

export function transferDirectory(remotePath: string) {
  if (!remotePath) return ''
  const trimmed = remotePath.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  return index <= 0 ? '/' : trimmed.slice(0, index)
}

// 取消后只能由后端凭原任务判断能否从头重试。路径和会话编号相同不代表仍是原主机。
export function transferRecovery(record: TransferRecord) {
  if (record.status !== 'paused' && record.status !== 'error' && record.status !== 'cancelled') return null
  if (!canResumeTransfer(record)) return 'reselect'
  return record.status === 'cancelled' ? 'retry' : 'resume'
}

export function transferSelectionHint(direction: string, isZh: boolean) {
  if (direction === 'upload') return isZh ? '请重选上传项和目标' : 'Reselect upload and destination'
  if (direction === 'download') return isZh ? '请重选下载项和目标' : 'Reselect download and destination'
  return isZh ? '请重选跨机传输两端' : 'Reselect source and destination'
}

function countSessionTransfers(records: TransferProgress[]) {
  let running = 0, paused = 0, error = 0, finished = 0, upload = 0, download = 0, relay = 0
  const completed: TransferProgress[] = []
  for (const r of records) {
    if (r.status === 'running') running++
    else if (r.status === 'paused') paused++
    else {
      finished++
      if (r.status === 'error') error++
      if (r.status === 'done') completed.push(r)
    }
    if (r.direction === 'upload') upload++
    else if (r.direction === 'relay') relay++
    else download++
  }
  return { total: records.length, running, paused, error, finished, upload, download, relay, done: completed.length, completed }
}

// 同一不可变会话列表供底栏和管理弹层共用。列表更新后旧结果随原数组释放。
const sessionCounts = new WeakMap<TransferProgress[], ReturnType<typeof countSessionTransfers>>()

export function sessionTransferCounts(records: TransferProgress[]) {
  let counts = sessionCounts.get(records)
  if (!counts) {
    counts = countSessionTransfers(records)
    sessionCounts.set(records, counts)
  }
  return counts
}

export function reuseSessionTransferCounts(before: TransferProgress[], after: TransferProgress[], index: number) {
  const counts = sessionCounts.get(before)
  if (!counts) return
  const a = before[index], b = after[index]
  if (a.status === b.status && a.direction === b.direction && b.status !== 'done') {
    sessionCounts.set(after, counts)
  }
}

export function createCompletionTracker() {
  let previousSession = ''
  let known = new Set<string>()
  return (sessionId: string, completed: TransferProgress[]) => {
    // 初次挂载和切换会话时只记下历史，避免把过去的记录当成本次传输。
    const fresh = sessionId === previousSession ? completed.filter(r => !known.has(r.transferId)) : []
    previousSession = sessionId
    known = new Set(completed.map(r => r.transferId))
    return fresh
  }
}

type TransferAction = 'pause' | 'cancel' | 'resume' | 'remove'
type TransferCommand = (id: string) => Promise<unknown>
const pendingActions = new Set<string>()
const queuedResumes = new Map<string, symbol>()
const subscribers = new Set<() => void>()
let revision = 0
let batchTimer: ReturnType<typeof setTimeout> | undefined

function flushActions() {
  clearTimeout(batchTimer)
  batchTimer = undefined
  for (const notify of subscribers) notify()
}

function notifyActions(batch = false) {
  // 队列与版本即时生效。仅合并批次中间的界面通知，窗口隐藏时也不依赖动画帧。
  revision++
  if (batch) batchTimer ??= setTimeout(flushActions, 16)
  else flushActions()
}

export const transferActions = {
  subscribe(notify: () => void) {
    subscribers.add(notify)
    return () => { subscribers.delete(notify) }
  },
  snapshot: () => revision,
  queued: (id: string) => queuedResumes.has(id),
  busy: (id: string) => pendingActions.has('restart:' + id) || queuedResumes.has(id),
  cancelQueued(id: string) {
    if (queuedResumes.delete(id)) notifyActions()
  }
}

export async function runTransferAction(action: TransferAction, id: string, run: TransferCommand, batch = false) {
  // 续传请求要等文件传完才返回。期间仍要允许用户暂停或取消它。
  const stopping = action === 'pause' || action === 'cancel'
  const key = (stopping ? 'stop:' : 'restart:') + id
  if (pendingActions.has(key) || queuedResumes.has(id)) return 'busy'
  pendingActions.add(key)
  if (!stopping) notifyActions(batch)
  try {
    await run(id)
    return 'accepted'
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const reason = message.split('\n', 1)[0]
    if (action === 'resume' && reason === 'transfer paused') return 'paused'
    if (action === 'resume' && reason === 'context canceled') return 'cancelled'
    throw err
  } finally {
    pendingActions.delete(key)
    if (!stopping) notifyActions(batch)
  }
}

// 与 SSH 的 maxConcurrentTransferChannels 一致，各会话独立补位。
const CHANNELS_PER_SESSION = 4

export async function runTransferBatch(records: TransferRecord[], action: 'pause' | 'resume', run: TransferCommand) {
  const result = { accepted: 0, paused: 0, cancelled: 0, busy: 0, errors: [] as unknown[] }
  const groups = new Map<string, string[]>()
  const token = Symbol()
  for (const record of records) {
    const { transferId, sessionId } = record
    if (action === 'resume') {
      if (transferActions.busy(transferId)) {
        result.busy++
        continue
      }
      queuedResumes.set(transferId, token)
    }
    const group = groups.get(sessionId)
    if (group) group.push(transferId)
    else groups.set(sessionId, [transferId])
  }
  const workers = Array.from(groups.values(), async ids => {
    let next = 0
    async function worker() {
      while (next < ids.length) {
        const id = ids[next++]
        if (action === 'resume') {
          if (queuedResumes.get(id) !== token) {
            result.cancelled++
            continue
          }
          queuedResumes.delete(id)
        }
        try {
          result[await runTransferAction(action, id, run, true)]++
        } catch (error) {
          result.errors.push(error)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(ids.length, CHANNELS_PER_SESSION) }, worker))
  })
  if (batchTimer !== undefined) flushActions()
  await Promise.all(workers)
  if (batchTimer !== undefined) flushActions()
  return result
}

export type TransferHistory = Map<string, TransferRecord>

function newerAttempt(record: TransferRecord, previous: Pick<TransferRecord, 'startedAt' | 'updatedAt'>) {
  return record.startedAt && previous.startedAt
    ? record.startedAt > previous.startedAt
    : Boolean(previous.updatedAt && (record.updatedAt || 0) > previous.updatedAt)
}

export function canClearTransfer(record: TransferRecord, history?: TransferHistory) {
  if (!isTransferHistory(record.status) || transferActions.busy(record.transferId)) return false
  if (!history) return true
  const previous = history.get(record.transferId)
  return !!previous && !newerAttempt(record, previous)
}

// 目录重试准备期间仍显示上一次失败。点击清除时和收到回执时都要避开正在重试的任务。
export function snapshotTransferHistory(...lists: TransferRecord[][]): TransferHistory {
  const history: TransferHistory = new Map()
  for (const list of lists) {
    for (const record of list) {
      if (!canClearTransfer(record)) continue
      const previous = history.get(record.transferId)
      if (!previous || newerAttempt(record, previous)) history.set(record.transferId, record)
    }
  }
  return history
}

// 只保留最近移除的任务编号和时序。手动续传可能再次使用原编号。
export function createTransferDismissals() {
  const removed = new Map<string, { startedAt: number; updatedAt: number }>()
  return {
    remember(id: string, record?: TransferRecord) {
      removed.set(id, { startedAt: record?.startedAt || 0, updatedAt: record?.updatedAt || 0 })
    },
    trim(limit: number) {
      for (const id of removed.keys()) {
        if (removed.size <= limit) break
        removed.delete(id)
      }
    },
    ignores(record: TransferRecord) {
      const previous = removed.get(record.transferId)
      if (!previous) return false
      if (!newerAttempt(record, previous)) return true
      removed.delete(record.transferId)
      return false
    }
  }
}

export function isOlderProgress(current: TransferRecord, incoming: TransferRecord): boolean {
  if (current.status === 'done' && current.status !== incoming.status) return true
  // 已取消的任务可以沿用编号重新开始。先区分两次尝试，避免旧取消回执盖住重试。
  if (current.startedAt && incoming.startedAt && current.startedAt !== incoming.startedAt) {
    return incoming.startedAt < current.startedAt
  }
  if (current.status === 'cancelled' && current.status !== incoming.status) return true
  if (!current.updatedAt || !incoming.updatedAt) return false
  if (incoming.updatedAt !== current.updatedAt) return incoming.updatedAt < current.updatedAt
  return incoming.status === 'running' &&
    (current.status !== 'running' || incoming.bytesDone < current.bytesDone)
}

export type TransferFilter = 'all' | 'active' | 'paused' | 'failed' | 'done'

export function transferHostLabel(
  record: TransferRecord, sessions: Record<string, Pick<SessionInfo, 'hostId' | 'hostName' | 'host' | 'status'>>
) {
  // 会话编号可以被下一台主机复用，历史归属只认传输登记时保存的名称。
  if (record.status !== 'running') return record.hostName || ''
  const live = (id: string, hostId?: string) => {
    const session = sessions[id]
    if (session?.status !== 'connected' || (hostId && session.hostId !== hostId)) return ''
    return session.hostName || session.host
  }
  const target = record.hostName || live(record.dstSessionId || record.sessionId, record.hostId)
  const source = record.srcSessionId && live(record.srcSessionId)
  return source && target && source !== target ? source + ' → ' + target : target || source || ''
}

export function selectTransferRows(
  records: TransferRecord[], filter: TransferFilter, query: string,
  hostLabel: (record: TransferRecord) => string, hostId?: string
) {
  const rows: number[] = []
  const pausable: TransferRecord[] = []
  const resumable: TransferRecord[] = []
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    if (hostId && r.hostId !== hostId) continue
    if (filter === 'failed' && r.status !== 'error' ||
        filter === 'active' && r.status !== 'running' ||
        filter === 'paused' && r.status !== 'paused' ||
        filter === 'done' && !isTransferHistory(r.status)) continue
    if (query && ![r.fileName, r.remotePath, r.localPath, r.srcPath, hostLabel(r), r.status === 'error' ? r.error : '']
      .some(value => value?.toLowerCase().includes(query))) continue
    rows.push(i)
    if (!canResumeTransfer(r)) continue
    if (r.status === 'running') pausable.push(r)
    if (r.status === 'paused') resumable.push(r)
  }
  return { rows, pausable, resumable }
}

function remaining(record: TransferRecord) {
  return Math.max(0, record.bytesTotal - record.bytesDone)
}

export function summarizeTransfers(records: TransferRecord[]) {
  let running = 0, paused = 0, failed = 0, done = 0, totalBps = 0, totalRemaining = 0
  const hostIds = new Map<string, string>()
  for (const r of records) {
    if (r.hostId && r.hostName) {
      const previous = hostIds.get(r.hostName)
      if (previous === undefined) hostIds.set(r.hostName, r.hostId)
      else if (previous && previous !== r.hostId) hostIds.set(r.hostName, '')
    }
    if (r.status === 'running') {
      running++
      totalBps += r.bytesPerSec || 0
      totalRemaining += remaining(r)
    } else if (r.status === 'paused') paused++
    else {
      if (r.status === 'error') failed++
      done++
    }
  }
  // 仅用于筛选和行序。实时进度从同一下标的最新列表读取。
  return { layout: records, hostIds, running, paused, failed, done, totalBps, totalRemaining }
}

function changesLayout(a: TransferRecord, b: TransferRecord) {
  return a.status !== b.status || a.fileName !== b.fileName || a.remotePath !== b.remotePath ||
    a.localPath !== b.localPath || a.srcPath !== b.srcPath || a.resumable !== b.resumable ||
    a.sessionId !== b.sessionId || a.srcSessionId !== b.srcSessionId || a.dstSessionId !== b.dstSessionId ||
    a.direction !== b.direction || a.childrenCount !== b.childrenCount || a.startedAt !== b.startedAt ||
    a.hostName !== b.hostName || a.hostId !== b.hostId || a.error !== b.error
}

function mergeRecord(record: TransferRecord, update: TransferRecord) {
  return {
    ...record, ...update, paused: update.paused, etaSec: update.etaSec,
    // 取消后可能不再支持恢复，后端会省略值为 false 的字段。
    resumable: update.resumable, error: update.error, bytesPerSec: update.bytesPerSec
  }
}

export function createTransferQueue(
  publish: (records: TransferRecord[], summary: ReturnType<typeof summarizeTransfers>) => void,
  setLoading: (loading: boolean) => void
) {
  let records: TransferRecord[] = []
  let summary = summarizeTransfers(records)
  const positions = new Map<string, number>()
  const pending = new Map<string, TransferProgress>()
  const removed = createTransferDismissals()
  let frame: number | undefined
  let loading: Map<string, TransferProgress> | undefined
  let closed = false

  function clearFrame() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    pending.clear()
  }

  function replace(next: TransferRecord[]) {
    records = next
    positions.clear()
    for (let i = 0; i < records.length; i++) positions.set(records[i].transferId, i)
    summary = summarizeTransfers(records)
    publish(records, summary)
  }

  function current(id: string) {
    const index = positions.get(id)
    return index === undefined ? undefined : records[index]
  }

  function flush() {
    if (!pending.size) return
    const next = records.slice()
    const added: TransferRecord[] = []
    let layoutChanged = false
    let { totalBps, totalRemaining } = summary
    for (const [id, update] of pending) {
      const index = positions.get(id)
      if (index === undefined) {
        added.push(update)
        continue
      }
      const before = records[index]
      const after = next[index] = mergeRecord(before, update)
      if (changesLayout(before, after)) layoutChanged = true
      else if (after.status === 'running') {
        totalBps += (after.bytesPerSec || 0) - (before.bytesPerSec || 0)
        totalRemaining += remaining(after) - remaining(before)
      }
    }
    clearFrame()
    if (added.length) return replace(added.reverse().concat(next))
    records = next
    summary = layoutChanged ? summarizeTransfers(records) : { ...summary, totalBps, totalRemaining }
    publish(records, summary)
  }

  function removeIds(ids: Set<string>, history?: TransferHistory) {
    for (const id of ids) {
      removed.remember(id, pending.get(id) ?? current(id) ?? history?.get(id))
      pending.delete(id)
      loading?.delete(id)
    }
    // 后端保留最近 128 项，整批清理时也覆盖本次整批记录。
    removed.trim(Math.max(128, ids.size))
    if (!pending.size) clearFrame()
    replace(records.filter(record => !ids.has(record.transferId)))
  }

  return {
    push(progress: TransferProgress) {
      if (closed || !progress?.transferId) return
      const id = progress.transferId
      if (removed.ignores(progress)) return
      const previous = pending.get(id) ?? current(id)
      if (previous && isOlderProgress(previous, progress)) return
      pending.set(id, progress)
      loading?.set(id, progress)
      frame ??= requestAnimationFrame(flush)
    },

    async refresh(read: () => Promise<TransferRecord[]>, clearedHistory?: TransferHistory) {
      if (closed) return
      flush()
      const updates = new Map<string, TransferProgress>()
      loading = updates
      setLoading(true)
      try {
        const list = await read()
        if (loading !== updates) return
        const rows: TransferRecord[] = []
        for (const row of list) {
          const id = row.transferId
          // 后端跳过已进入重试准备期的任务。即使准备在回执前失败，原记录仍可再次操作。
          if (clearedHistory && (row.status === 'error' || row.status === 'cancelled')) {
            clearedHistory.delete(id)
          }
          if (removed.ignores(row)) continue
          const latest = updates.get(id) ?? current(id)
          updates.delete(id)
          rows.push(latest && isOlderProgress(latest, row) ? mergeRecord(row, latest) : row)
        }
        clearFrame()
        replace(updates.size ? Array.from<TransferRecord>(updates.values()).reverse().concat(rows) : rows)
        return true
      } catch (error) {
        if (loading === updates) throw error
      } finally {
        if (loading === updates) {
          loading = undefined
          setLoading(false)
        }
      }
    },

    remove(id: string) {
      if (!closed) removeIds(new Set([id]))
    },

    clearHistory(history: TransferHistory) {
      if (closed) return
      const cleared = new Set<string>()
      for (const [id, original] of history) {
        const latest = pending.get(id) ?? current(id) ?? original
        if (canClearTransfer(latest, history)) cleared.add(id)
      }
      if (cleared.size) removeIds(cleared, history)
    },

    close() {
      closed = true
      loading = undefined
      clearFrame()
    }
  }
}
