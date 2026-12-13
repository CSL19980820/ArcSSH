import { create } from 'zustand'
import { onEvent } from '@/api/backend'
import type {
  MonitorSnapshot,
  ShellCwdEvent,
  TransferProgress
} from '@/types/arcssh'

export const TELEMETRY_HISTORY_LIMIT = 24
const MAX_TRANSFERS_PER_SESSION = 50

export interface TransferRecord extends TransferProgress {
  startedAt: number
  updatedAt: number
  endedAt?: number
}

export interface TelemetryHistory {
  cpu: number[]
  mem: number[]
  netTx: number[]
  netRx: number[]
}

export function makeShellCwdKey(sessionId: string, shellId: string): string {
  return `${sessionId}:${shellId}`
}

function pushBounded(prev: number[] | undefined, value: number): number[] {
  const safeVal = Number.isFinite(value) ? value : 0
  if (!prev || prev.length === 0) return [safeVal]
  const next =
    prev.length >= TELEMETRY_HISTORY_LIMIT
      ? prev.slice(prev.length - TELEMETRY_HISTORY_LIMIT + 1)
      : prev.slice()
  next.push(safeVal)
  return next
}

function isSameMonitorSnapshot(
  prev: MonitorSnapshot | undefined,
  next: MonitorSnapshot
): boolean {
  if (!prev) return false
  if (prev === next) return true
  return (
    prev.timestamp === next.timestamp &&
    prev.cpuTotalPercent === next.cpuTotalPercent &&
    prev.memUsedBytes === next.memUsedBytes &&
    prev.memTotalBytes === next.memTotalBytes &&
    prev.netTxBytesPerSec === next.netTxBytesPerSec &&
    prev.netRxBytesPerSec === next.netRxBytesPerSec
  )
}

function isSameTransferProgress(old: TransferRecord, prog: TransferProgress): boolean {
  return (
    old.status === prog.status &&
    old.bytesDone === prog.bytesDone &&
    old.bytesTotal === prog.bytesTotal &&
    old.bytesPerSec === prog.bytesPerSec &&
    old.error === prog.error &&
    old.fileName === prog.fileName &&
    old.remotePath === prog.remotePath &&
    old.localPath === prog.localPath
  )
}

function appendTransfer(
  prevMap: Record<string, TransferRecord[]>,
  sessionId: string,
  prog: TransferProgress
): Record<string, TransferRecord[]> {
  if (!sessionId) return prevMap
  const prev = prevMap[sessionId]
  const idx = prev ? prev.findIndex((t) => t.transferId === prog.transferId) : -1
  if (idx >= 0 && prev && isSameTransferProgress(prev[idx], prog)) {
    return prevMap
  }

  const now = Date.now()
  const isFinished = prog.status !== 'running'
  const startedAt =
    typeof prog.startedAt === 'number' && prog.startedAt > 0
      ? prog.startedAt
      : idx >= 0 && prev
        ? prev[idx].startedAt || now
        : now
  const updatedAt =
    typeof prog.updatedAt === 'number' && prog.updatedAt > 0 ? prog.updatedAt : now

  const record: TransferRecord = {
    ...prog,
    startedAt,
    updatedAt,
    endedAt: isFinished ? (idx >= 0 && prev ? (prev[idx].endedAt ?? now) : now) : undefined
  }

  let next: TransferRecord[]
  if (idx >= 0 && prev) {
    next = prev.slice()
    next[idx] = record
  } else if (prev && prev.length > 0) {
    next = [record, ...prev]
    if (next.length > MAX_TRANSFERS_PER_SESSION) {
      next.length = MAX_TRANSFERS_PER_SESSION
    }
  } else {
    next = [record]
  }

  return { ...prevMap, [sessionId]: next }
}

interface TelemetryState {
  monitorsBySession: Record<string, MonitorSnapshot>
  historyBySession: Record<string, TelemetryHistory>
  transfersBySession: Record<string, TransferRecord[]>
  cwdByShell: Record<string, string>
  monitorPausedBySession: Record<string, boolean>
  monitorIntervalOverrideBySession: Record<string, number>
  initEvents: () => void
  disposeEvents: () => void
  applyMonitorSnapshot: (snap: MonitorSnapshot) => void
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
        if (!snap?.sessionId) return
        get().applyMonitorSnapshot(snap)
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
  },

  applyMonitorSnapshot: (snap) => {
    const sid = snap.sessionId
    if (!sid) return
    const memPct =
      snap.memTotalBytes > 0
        ? Math.min(100, Math.max(0, (snap.memUsedBytes / snap.memTotalBytes) * 100))
        : 0
    const cpuPct = Math.min(100, Math.max(0, snap.cpuTotalPercent || 0))
    const netTx = Math.max(0, snap.netTxBytesPerSec || 0)
    const netRx = Math.max(0, snap.netRxBytesPerSec || 0)

    set((s) => {
      const prevHist = s.historyBySession[sid]
      if (prevHist && isSameMonitorSnapshot(s.monitorsBySession[sid], snap)) {
        return s
      }
      return {
        monitorsBySession: { ...s.monitorsBySession, [sid]: snap },
        historyBySession: {
          ...s.historyBySession,
          [sid]: {
            cpu: pushBounded(prevHist?.cpu, cpuPct),
            mem: pushBounded(prevHist?.mem, memPct),
            netTx: pushBounded(prevHist?.netTx, netTx),
            netRx: pushBounded(prevHist?.netRx, netRx)
          }
        }
      }
    })
  },

  setMonitorSnapshot: (sessionId, snap) => {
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
      const running = list.filter((t) => t.status === 'running')
      if (running.length === list.length) return s
      return {
        transfersBySession: { ...s.transfersBySession, [sessionId]: running }
      }
    })
  },

  removeTransfer: (sessionId, transferId) => {
    if (!sessionId || !transferId) return
    set((s) => {
      const list = s.transfersBySession[sessionId]
      if (!list || list.length === 0) return s
      const next = list.filter((t) => t.transferId !== transferId)
      if (next.length === list.length) return s
      return {
        transfersBySession: { ...s.transfersBySession, [sessionId]: next }
      }
    })
  }
}))
