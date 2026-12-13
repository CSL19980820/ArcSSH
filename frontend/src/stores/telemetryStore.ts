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
  if (prev.length >= TELEMETRY_HISTORY_LIMIT) {
    return [...prev.slice(prev.length - TELEMETRY_HISTORY_LIMIT + 1), safeVal]
  }
  return [...prev, safeVal]
}

function appendTransfer(
  prevMap: Record<string, TransferRecord[]>,
  sessionId: string,
  prog: TransferProgress
): Record<string, TransferRecord[]> {
  if (!sessionId) return prevMap
  const prev = prevMap[sessionId] ?? []
  const idx = prev.findIndex((t) => t.transferId === prog.transferId)
  const now = Date.now()
  const incoming = prog as TransferProgress & { startedAt?: number; updatedAt?: number }
  const isFinished = prog.status !== 'running'

  let record: TransferRecord
  if (idx >= 0) {
    const old = prev[idx]
    record = {
      ...prog,
      startedAt:
        typeof incoming.startedAt === 'number' && incoming.startedAt > 0
          ? incoming.startedAt
          : old.startedAt || now,
      updatedAt:
        typeof incoming.updatedAt === 'number' && incoming.updatedAt > 0
          ? incoming.updatedAt
          : now,
      endedAt: isFinished ? (old.endedAt ?? now) : undefined
    }
  } else {
    record = {
      ...prog,
      startedAt:
        typeof incoming.startedAt === 'number' && incoming.startedAt > 0
          ? incoming.startedAt
          : now,
      updatedAt:
        typeof incoming.updatedAt === 'number' && incoming.updatedAt > 0
          ? incoming.updatedAt
          : now,
      endedAt: isFinished ? now : undefined
    }
  }

  const next = idx >= 0 ? prev.map((t, i) => (i === idx ? record : t)) : [record, ...prev]
  return { ...prevMap, [sessionId]: next.slice(0, MAX_TRANSFERS_PER_SESSION) }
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

    set((s) => {
      const prevHist = s.historyBySession[sid]
      return {
        monitorsBySession: { ...s.monitorsBySession, [sid]: snap },
        historyBySession: {
          ...s.historyBySession,
          [sid]: {
            cpu: pushBounded(prevHist?.cpu, cpuPct),
            mem: pushBounded(prevHist?.mem, memPct),
            netTx: pushBounded(prevHist?.netTx, Math.max(0, snap.netTxBytesPerSec || 0)),
            netRx: pushBounded(prevHist?.netRx, Math.max(0, snap.netRxBytesPerSec || 0))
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
      return { transfersBySession: next }
    })
  },

  setShellCwd: (sessionId, shellId, cwd) => {
    if (!sessionId || !shellId) return
    const key = makeShellCwdKey(sessionId, shellId)
    if (get().cwdByShell[key] === cwd) return
    set((s) => ({
      cwdByShell: { ...s.cwdByShell, [key]: cwd }
    }))
  },

  removeShellCwd: (sessionId, shellId) => {
    if (!sessionId || !shellId) return
    const key = makeShellCwdKey(sessionId, shellId)
    if (!(key in get().cwdByShell)) return
    set((s) => {
      const next = { ...s.cwdByShell }
      delete next[key]
      return { cwdByShell: next }
    })
  },

  setMonitorPaused: (sessionId, paused) => {
    if (!sessionId) return
    if (Boolean(get().monitorPausedBySession[sessionId]) === paused) return
    set((s) => ({
      monitorPausedBySession: { ...s.monitorPausedBySession, [sessionId]: paused }
    }))
  },

  setMonitorIntervalOverride: (sessionId, intervalMs) => {
    if (!sessionId || !Number.isFinite(intervalMs) || intervalMs <= 0) return
    const normalized = Math.round(intervalMs)
    if (get().monitorIntervalOverrideBySession[sessionId] === normalized) return
    set((s) => ({
      monitorIntervalOverrideBySession: {
        ...s.monitorIntervalOverrideBySession,
        [sessionId]: normalized
      }
    }))
  },

  clearMonitorIntervalOverride: (sessionId) => {
    if (!sessionId || !(sessionId in get().monitorIntervalOverrideBySession)) return
    set((s) => {
      const next = { ...s.monitorIntervalOverrideBySession }
      delete next[sessionId]
      return { monitorIntervalOverrideBySession: next }
    })
  },

  clearSessionTelemetry: (sessionId) => {
    if (!sessionId) return
    set((s) => {
      const nextMonitors = { ...s.monitorsBySession }
      const nextHistory = { ...s.historyBySession }
      const nextTransfers = { ...s.transfersBySession }
      const nextPaused = { ...s.monitorPausedBySession }
      const nextIntervals = { ...s.monitorIntervalOverrideBySession }
      const nextCwd: Record<string, string> = {}

      delete nextMonitors[sessionId]
      delete nextHistory[sessionId]
      delete nextTransfers[sessionId]
      delete nextPaused[sessionId]
      delete nextIntervals[sessionId]

      const prefix = `${sessionId}:`
      for (const [k, v] of Object.entries(s.cwdByShell)) {
        if (!k.startsWith(prefix)) nextCwd[k] = v
      }

      return {
        monitorsBySession: nextMonitors,
        historyBySession: nextHistory,
        transfersBySession: nextTransfers,
        monitorPausedBySession: nextPaused,
        monitorIntervalOverrideBySession: nextIntervals,
        cwdByShell: nextCwd
      }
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
