import { create } from 'zustand'
import { onEvent } from '@/api/backend'
import { monitorControl } from '@/lib/monitorControl'
import { readMonitorMetrics, type MonitorFrame } from '@/lib/monitorChart'
import {
  canClearTransfer, createTransferDismissals, isOlderProgress, isTransferHistory, reuseSessionTransferCounts,
  type TransferHistory
} from '@/lib/transferQueue'
import type {
  MonitorSnapshot,
  ShellCwdEvent,
  TransferProgress
} from '@/types/arcssh'

export const TELEMETRY_HISTORY_LIMIT = 24
const MAX_TRANSFER_HISTORY_PER_SESSION = 50

export interface TransferRecord extends TransferProgress {
  startedAt: number
  updatedAt: number
  endedAt?: number
}

export interface TelemetryHistory {
  frames: MonitorFrame[]
  cpu: (number | null)[]
  mem: (number | null)[]
  netTx: (number | null)[]
  netRx: (number | null)[]
}

export function makeShellCwdKey(sessionId: string, shellId: string): string {
  return `${sessionId}:${shellId}`
}

function pushBounded<T>(prev: T[] | undefined, value: T, replace: boolean): T[] {
  if (!prev || prev.length === 0) return [value]
  if (replace) return prev.with(-1, value)
  const next =
    prev.length >= TELEMETRY_HISTORY_LIMIT
      ? prev.slice(prev.length - TELEMETRY_HISTORY_LIMIT + 1)
      : prev.slice()
  next.push(value)
  return next
}

function hasSameHistoryValues(
  prev: MonitorSnapshot | undefined,
  next: MonitorSnapshot
): boolean {
  if (!prev) return false
  if (prev === next) return true
  return (
    prev.timestamp === next.timestamp &&
    prev.cpuTotalPercent === next.cpuTotalPercent &&
    prev.cpuUnavailable === next.cpuUnavailable &&
    prev.memUsedBytes === next.memUsedBytes &&
    prev.memTotalBytes === next.memTotalBytes &&
    prev.networkInterface === next.networkInterface &&
    prev.networkTotalsUnavailable === next.networkTotalsUnavailable &&
    prev.netTxTotalBytes === next.netTxTotalBytes &&
    prev.netRxTotalBytes === next.netRxTotalBytes &&
    prev.netTxUnavailable === next.netTxUnavailable &&
    prev.netRxUnavailable === next.netRxUnavailable &&
    prev.netTxBytesPerSec === next.netTxBytesPerSec &&
    prev.netRxBytesPerSec === next.netRxBytesPerSec
  )
}

function isSameTransferProgress(old: TransferRecord, prog: TransferProgress): boolean {
  return (
    (!prog.updatedAt || old.updatedAt === prog.updatedAt) &&
    (!prog.startedAt || old.startedAt === prog.startedAt) &&
    old.status === prog.status &&
    old.bytesDone === prog.bytesDone &&
    old.bytesTotal === prog.bytesTotal &&
    old.bytesPerSec === prog.bytesPerSec &&
    old.resumable === prog.resumable &&
    old.error === prog.error &&
    old.fileName === prog.fileName &&
    old.remotePath === prog.remotePath &&
    old.localPath === prog.localPath &&
    old.srcPath === prog.srcPath &&
    old.childrenCount === prog.childrenCount
  )
}

const dismissed = new Map<string, ReturnType<typeof createTransferDismissals>>()

function withoutTransfers(sessionId: string, list: TransferRecord[], remove: (row: TransferRecord) => boolean) {
  const removed = dismissed.get(sessionId) ?? createTransferDismissals()
  const next = list.filter(row => {
    if (!remove(row)) return true
    removed.remember(row.transferId, row)
    return false
  })
  if (next.length === list.length) return list
  removed.trim(Math.max(MAX_TRANSFER_HISTORY_PER_SESSION, list.length - next.length))
  dismissed.set(sessionId, removed)
  return next
}

function appendTransfer(
  prevMap: Record<string, TransferRecord[]>,
  sessionId: string,
  prog: TransferProgress
): Record<string, TransferRecord[]> {
  if (!sessionId || dismissed.get(sessionId)?.ignores(prog)) return prevMap
  const prev = prevMap[sessionId]
  const idx = prev ? prev.findIndex((t) => t.transferId === prog.transferId) : -1
  const previous = prev?.[idx]
  if (previous && (isOlderProgress(previous, prog) || isSameTransferProgress(previous, prog))) {
    return prevMap
  }

  const now = Date.now()
  const isFinished = isTransferHistory(prog.status)
  const startedAt =
    typeof prog.startedAt === 'number' && prog.startedAt > 0
      ? prog.startedAt
      : previous?.startedAt ?? now
  const updatedAt =
    typeof prog.updatedAt === 'number' && prog.updatedAt > 0 ? prog.updatedAt : now

  const record: TransferRecord = {
    ...prog,
    startedAt,
    updatedAt,
    endedAt: isFinished ? (previous?.endedAt ?? now) : undefined
  }

  const next = prev?.slice() ?? []
  if (previous?.status === prog.status) {
    next[idx] = record
    reuseSessionTransferCounts(prev, next, idx)
  } else {
    if (previous) next.splice(idx, 1)
    if (isFinished) {
      // 活跃和暂停任务排在历史之前，限额仅作用于历史记录。
      const first = next.findIndex((t) => isTransferHistory(t.status))
      const at = first < 0 ? next.length : first
      next.splice(at, 0, record)
      if (next.length > at + MAX_TRANSFER_HISTORY_PER_SESSION) next.pop()
    } else {
      next.unshift(record)
    }
  }

  return { ...prevMap, [sessionId]: next }
}

interface TelemetryState {
  monitorsBySession: Record<string, MonitorSnapshot & { streamed?: boolean }>
  historyBySession: Record<string, TelemetryHistory>
  transfersBySession: Record<string, TransferRecord[]>
  cwdByShell: Record<string, string>
  monitorPausedBySession: Record<string, boolean>
  monitorIntervalOverrideBySession: Record<string, number>
  initEvents: () => void
  disposeEvents: () => void
  applyMonitorSnapshot: (snap: MonitorSnapshot, streamed?: boolean) => void
  setMonitorSnapshot: (sessionId: string, snap: MonitorSnapshot) => void
  applyTransferProgress: (prog: TransferProgress) => void
  setShellCwd: (sessionId: string, shellId: string, cwd: string) => void
  removeShellCwd: (sessionId: string, shellId: string) => void
  setMonitorPaused: (sessionId: string, paused: boolean) => void
  setMonitorIntervalOverride: (sessionId: string, intervalMs: number) => void
  clearMonitorIntervalOverride: (sessionId: string) => void
  clearSessionTelemetry: (sessionId: string) => void
  clearFinishedTransfers: (sessionId: string) => void
  removeTransfer: (sessionId: string, transferId: string) => void
  removeGlobalTransfers: (target: string | TransferHistory) => void
}

let unsubEvents: Array<() => void> = []

export const useTelemetryStore = create<TelemetryState>((set, get) => ({
  monitorsBySession: {},
  historyBySession: {},
  transfersBySession: {},
  cwdByShell: {},
  monitorPausedBySession: {},
  monitorIntervalOverrideBySession: {},

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<MonitorSnapshot>('monitor:update', (snap) => {
        if (!snap?.sessionId || !monitorControl.accepts(snap.sessionId)) return
        get().applyMonitorSnapshot(snap, monitorControl.streamSample(snap.sessionId))
      }),
      onEvent<{ sessionId: string; error: string }>('monitor:error', event => {
        if (event?.sessionId && event.error) monitorControl.failed(event.sessionId, event.error)
      }),
      onEvent<TransferProgress>('sftp:progress', (prog) => {
        if (!prog?.transferId) return
        get().applyTransferProgress(prog)
      }),
      onEvent<ShellCwdEvent>('shell:cwd', (ev) => {
        if (!ev?.sessionId || !ev?.shellId || !ev?.cwd) return
        get().setShellCwd(ev.sessionId, ev.shellId, ev.cwd)
      })
    )
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
    dismissed.clear()
  },

  applyMonitorSnapshot: (snap, streamed = false) => {
    const sid = snap.sessionId
    if (!sid) return
    set((s) => {
      const prev = s.monitorsBySession[sid]
      if (prev && (prev === snap || snap.timestamp < prev.timestamp)) return s
      const prevHist = s.historyBySession[sid]
      const latest = !streamed && snap.disks && snap.cpuCores ? snap :
        { ...snap, streamed, disks: snap.disks ?? [], cpuCores: snap.cpuCores ?? [] }
      const monitorsBySession = { ...s.monitorsBySession, [sid]: latest }
      if (prevHist && !!prev?.streamed === streamed && hasSameHistoryValues(prev, latest)) {
        return { monitorsBySession }
      }
      const replace = prev?.timestamp === snap.timestamp
      const { cpu, mem, netTx, netRx, txTotal, rxTotal } = readMonitorMetrics(latest)
      const frame = {
        at: snap.timestamp,
        interval: streamed ? 1000 : monitorControl.pollInterval(sid) ?? s.monitorIntervalOverrideBySession[sid] ?? 2000,
        network: snap.networkInterface,
        txTotal, rxTotal
      }
      return {
        monitorsBySession,
        historyBySession: {
          ...s.historyBySession,
          [sid]: {
            frames: pushBounded(prevHist?.frames, frame, replace),
            cpu: pushBounded(prevHist?.cpu, cpu, replace),
            mem: pushBounded(prevHist?.mem, mem, replace),
            netTx: pushBounded(prevHist?.netTx, netTx, replace),
            netRx: pushBounded(prevHist?.netRx, netRx, replace)
          }
        }
      }
    })
  },

  setMonitorSnapshot: (sessionId, snap) => {
    if (snap.sessionId && snap.sessionId !== sessionId) return
    get().applyMonitorSnapshot(snap.sessionId ? snap : { ...snap, sessionId })
  },

  applyTransferProgress: (prog) => {
    set((s) => {
      let next = appendTransfer(s.transfersBySession, prog.sessionId, prog)
      if (prog.srcSessionId && prog.srcSessionId !== prog.sessionId) {
        next = appendTransfer(next, prog.srcSessionId, prog)
      }
      if (prog.dstSessionId && prog.dstSessionId !== prog.sessionId) {
        next = appendTransfer(next, prog.dstSessionId, prog)
      }
      return next === s.transfersBySession ? s : { transfersBySession: next }
    })
  },

  setShellCwd: (sessionId, shellId, cwd) => {
    if (!sessionId || !shellId) return
    const key = makeShellCwdKey(sessionId, shellId)
    if (get().cwdByShell[key] === cwd) return
    set((s) => (s.cwdByShell[key] === cwd ? s : { cwdByShell: { ...s.cwdByShell, [key]: cwd } }))
  },

  removeShellCwd: (sessionId, shellId) => {
    if (!sessionId || !shellId) return
    const key = makeShellCwdKey(sessionId, shellId)
    if (!(key in get().cwdByShell)) return
    set((s) => {
      if (!(key in s.cwdByShell)) return s
      const next = { ...s.cwdByShell }
      delete next[key]
      return { cwdByShell: next }
    })
  },

  setMonitorPaused: (sessionId, paused) => {
    if (!sessionId) return
    if (Boolean(get().monitorPausedBySession[sessionId]) === paused) return
    set((s) =>
      Boolean(s.monitorPausedBySession[sessionId]) === paused
        ? s
        : { monitorPausedBySession: { ...s.monitorPausedBySession, [sessionId]: paused } }
    )
  },

  setMonitorIntervalOverride: (sessionId, intervalMs) => {
    if (!sessionId || !Number.isFinite(intervalMs) || intervalMs <= 0) return
    const normalized = Math.round(intervalMs)
    if (get().monitorIntervalOverrideBySession[sessionId] === normalized) return
    set((s) =>
      s.monitorIntervalOverrideBySession[sessionId] === normalized
        ? s
        : {
            monitorIntervalOverrideBySession: {
              ...s.monitorIntervalOverrideBySession,
              [sessionId]: normalized
            }
          }
    )
  },

  clearMonitorIntervalOverride: (sessionId) => {
    if (!sessionId || !(sessionId in get().monitorIntervalOverrideBySession)) return
    set((s) => {
      if (!(sessionId in s.monitorIntervalOverrideBySession)) return s
      const next = { ...s.monitorIntervalOverrideBySession }
      delete next[sessionId]
      return { monitorIntervalOverrideBySession: next }
    })
  },

  clearSessionTelemetry: (sessionId) => {
    if (!sessionId) return
    monitorControl.forget(sessionId)
    dismissed.delete(sessionId)
    set((s) => {
      const prefix = `${sessionId}:`
      const hasMonitor = sessionId in s.monitorsBySession
      const hasHist = sessionId in s.historyBySession
      const hasTransfer = sessionId in s.transfersBySession
      const hasPaused = sessionId in s.monitorPausedBySession
      const hasOverride = sessionId in s.monitorIntervalOverrideBySession
      const hasCwd = Object.keys(s.cwdByShell).some((k) => k.startsWith(prefix))
      if (!hasMonitor && !hasHist && !hasTransfer && !hasPaused && !hasOverride && !hasCwd) {
        return s
      }

      const patch: Partial<TelemetryState> = {}
      if (hasMonitor) {
        const nextMonitors = { ...s.monitorsBySession }
        delete nextMonitors[sessionId]
        patch.monitorsBySession = nextMonitors
      }
      if (hasHist) {
        const nextHistory = { ...s.historyBySession }
        delete nextHistory[sessionId]
        patch.historyBySession = nextHistory
      }
      if (hasTransfer) {
        const nextTransfers = { ...s.transfersBySession }
        delete nextTransfers[sessionId]
        patch.transfersBySession = nextTransfers
      }
      if (hasPaused) {
        const nextPaused = { ...s.monitorPausedBySession }
        delete nextPaused[sessionId]
        patch.monitorPausedBySession = nextPaused
      }
      if (hasOverride) {
        const nextIntervals = { ...s.monitorIntervalOverrideBySession }
        delete nextIntervals[sessionId]
        patch.monitorIntervalOverrideBySession = nextIntervals
      }
      if (hasCwd) {
        const nextCwd: Record<string, string> = {}
        for (const [k, v] of Object.entries(s.cwdByShell)) {
          if (!k.startsWith(prefix)) nextCwd[k] = v
        }
        patch.cwdByShell = nextCwd
      }
      return patch
    })
  },

  clearFinishedTransfers: (sessionId) => {
    if (!sessionId) return
    set((s) => {
      const list = s.transfersBySession[sessionId]
      if (!list || list.length === 0) return s
      const active = withoutTransfers(sessionId, list, t => canClearTransfer(t))
      if (active.length === list.length) return s
      return {
        transfersBySession: { ...s.transfersBySession, [sessionId]: active }
      }
    })
  },

  removeTransfer: (sessionId, transferId) => {
    if (!sessionId || !transferId) return
    set((s) => {
      const list = s.transfersBySession[sessionId]
      if (!list || list.length === 0) return s
      const next = withoutTransfers(sessionId, list, t => t.transferId === transferId)
      if (next.length === list.length) return s
      return {
        transfersBySession: { ...s.transfersBySession, [sessionId]: next }
      }
    })
  },

  removeGlobalTransfers: (target) => {
    set(s => {
      let next = s.transfersBySession
      for (const [sessionId, list] of Object.entries(s.transfersBySession)) {
        const kept = withoutTransfers(sessionId, list, t =>
          typeof target === 'string' ? t.transferId === target : canClearTransfer(t, target))
        if (kept === list) continue
        if (next === s.transfersBySession) next = { ...next }
        next[sessionId] = kept
      }
      return next === s.transfersBySession ? s : { transfersBySession: next }
    })
  }
}))
