import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import type {
  MonitorSnapshot,
  SessionInfo,
  SessionStatusEvent,
  TransferProgress
} from '@/types/arcssh'

export interface SessionPaneState {
  showFiles: boolean
  showMonitor: boolean
  layoutTick: number
}

export interface TargetDirNav {
  path: string
  nonce: number
}

interface SessionsState {
  sessions: SessionInfo[]
  activeView: 'hosts' | 'services' | 'session' | 'dual'
  activeSessionId: string | null
  leftSessionId: string | null
  rightSessionId: string | null
  syncInput: boolean
  activeShellBySession: Record<string, string>
  panesBySession: Record<string, SessionPaneState>
  monitorsBySession: Record<string, MonitorSnapshot>
  monitorPausedBySession: Record<string, boolean>
  transfersBySession: Record<string, TransferProgress[]>
  targetDirBySession: Record<string, TargetDirNav>
  pendingCmdByShell: Record<string, string>
  initEvents: () => void
  disposeEvents: () => void
  connectHost: (hostId: string, openFiles?: boolean, openMonitor?: boolean) => Promise<SessionInfo>
  openInRightSplit: (hostId: string) => Promise<SessionInfo>
  openSessionAtPath: (hostId: string, workDir?: string, autoCommand?: string) => Promise<void>
  consumePendingShellCommand: (shellId: string) => string | null
  openExtraShell: (sessionId: string) => Promise<void>
  closeShell: (sessionId: string, shellId: string) => Promise<void>
  setActiveShell: (sessionId: string, shellId: string) => void
  closeSession: (sessionId: string) => Promise<void>
  switchToSession: (sessionId: string) => void
  switchToHosts: () => void
  switchToServices: () => void
  switchToDual: () => void
  setDualSession: (side: 'left' | 'right', sessionId: string | null) => void
  setSyncInput: (sync: boolean) => void
  broadcastDualInput: (sourceShellId: string, data: string) => void
  togglePane: (sessionId: string, pane: 'showFiles' | 'showMonitor') => void
  bumpLayout: (sessionId: string) => void
  setMonitorSnapshot: (sessionId: string, snap: MonitorSnapshot) => void
  setMonitorPaused: (sessionId: string, paused: boolean) => void
}

const terminalWriters = new Map<string, (cmd: string) => void>()
let unsubEvents: Array<() => void> = []
let dirNavNonce = 1

export function registerTerminalWriter(shellId: string, writer: (text: string) => void) {
  terminalWriters.set(shellId, writer)
}

export function unregisterTerminalWriter(shellId: string) {
  terminalWriters.delete(shellId)
}

export function sendCommandToShell(shellId: string, command: string): boolean {
  const writer = terminalWriters.get(shellId)
  if (!writer) return false
  writer(command)
  return true
}

function appendTransfer(
  prevMap: Record<string, TransferProgress[]>,
  sessionId: string,
  prog: TransferProgress
): Record<string, TransferProgress[]> {
  if (!sessionId) return prevMap
  const prev = prevMap[sessionId] ?? []
  const idx = prev.findIndex((t) => t.transferId === prog.transferId)
  const next = idx >= 0 ? prev.map((t, i) => (i === idx ? prog : t)) : [prog, ...prev]
  return { ...prevMap, [sessionId]: next.slice(0, 20) }
}

export const useSessionsStore = create<SessionsState>((set, get) => ({
  sessions: [],
  activeView: 'hosts',
  activeSessionId: null,
  leftSessionId: null,
  rightSessionId: null,
  syncInput: false,
  activeShellBySession: {},
  panesBySession: {},
  monitorsBySession: {},
  monitorPausedBySession: {},
  transfersBySession: {},
  targetDirBySession: {},
  pendingCmdByShell: {},

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<SessionStatusEvent>('session:status', (ev) => {
        set((s) => ({
          sessions: s.sessions.map((item) =>
            item.sessionId === ev.sessionId
              ? { ...item, status: ev.status, error: ev.error }
              : item
          )
        }))
      }),
      onEvent<MonitorSnapshot>('monitor:update', (snap) => {
        set((s) => ({
          monitorsBySession: { ...s.monitorsBySession, [snap.sessionId]: snap }
        }))
      }),
      onEvent<TransferProgress>('sftp:progress', (prog) => {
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
      })
    )
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
  },

  connectHost: async (hostId, openFiles = true, openMonitor = true) => {
    const info = await backendApi.connectHost(hostId)
    set((s) => ({
      sessions: [...s.sessions, info],
      panesBySession: {
        ...s.panesBySession,
        [info.sessionId]: { showFiles: openFiles, showMonitor: openMonitor, layoutTick: 0 }
      },
      activeShellBySession: {
        ...s.activeShellBySession,
        [info.sessionId]: info.shells[0]?.shellId ?? ''
      },
      leftSessionId: s.leftSessionId ?? info.sessionId,
      rightSessionId:
        s.leftSessionId && !s.rightSessionId ? info.sessionId : s.rightSessionId,
      activeSessionId: info.sessionId,
      activeView: 'session'
    }))
    return info
  },

  openInRightSplit: async (hostId) => {
    const info = await backendApi.connectHost(hostId)
    set((s) => {
      const left = s.leftSessionId ?? s.activeSessionId ?? s.sessions[0]?.sessionId ?? null
      return {
        sessions: [...s.sessions, info],
        panesBySession: {
          ...s.panesBySession,
          [info.sessionId]: { showFiles: true, showMonitor: false, layoutTick: 0 }
        },
        activeShellBySession: {
          ...s.activeShellBySession,
          [info.sessionId]: info.shells[0]?.shellId ?? ''
        },
        leftSessionId: left,
        rightSessionId: info.sessionId,
        activeSessionId: info.sessionId,
        activeView: 'dual'
      }
    })
    return info
  },

  openSessionAtPath: async (hostId, workDir, autoCommand) => {
    const existing = get().sessions.find((s) => s.hostId === hostId && s.status === 'connected')
    let targetSession = existing
    if (!existing) {
      targetSession = await get().connectHost(hostId, true, true)
    } else {
      set({ activeSessionId: existing.sessionId, activeView: 'session' })
    }
    if (!targetSession) return

    const sid = targetSession.sessionId
    if (workDir) {
      set((s) => ({
        panesBySession: {
          ...s.panesBySession,
          [sid]: {
            ...(s.panesBySession[sid] ?? { showMonitor: true, layoutTick: 0 }),
            showFiles: true
          }
        },
        targetDirBySession: {
          ...s.targetDirBySession,
          [sid]: { path: workDir, nonce: ++dirNavNonce }
        }
      }))
    }
    if (autoCommand) {
      const shellId =
        get().activeShellBySession[sid] || targetSession.shells[0]?.shellId || ''
      if (shellId) {
        if (!sendCommandToShell(shellId, autoCommand)) {
          set((s) => ({
            pendingCmdByShell: { ...s.pendingCmdByShell, [shellId]: autoCommand }
          }))
        }
      }
    }
  },

  consumePendingShellCommand: (shellId) => {
    const cmd = get().pendingCmdByShell[shellId]
    if (!cmd) return null
    set((s) => {
      const next = { ...s.pendingCmdByShell }
      delete next[shellId]
      return { pendingCmdByShell: next }
    })
    return cmd
  },

  openExtraShell: async (sessionId) => {
    const shell = await backendApi.openShell(sessionId)
    set((s) => ({
      sessions: s.sessions.map((item) =>
        item.sessionId === sessionId ? { ...item, shells: [...item.shells, shell] } : item
      ),
      activeShellBySession: { ...s.activeShellBySession, [sessionId]: shell.shellId }
    }))
  },

  closeShell: async (sessionId, shellId) => {
    await backendApi.closeShell(sessionId, shellId)
    terminalWriters.delete(shellId)
    set((s) => {
      const updated = s.sessions.map((item) =>
        item.sessionId === sessionId
          ? { ...item, shells: item.shells.filter((sh) => sh.shellId !== shellId) }
          : item
      )
      const target = updated.find((item) => item.sessionId === sessionId)
      const curActive = s.activeShellBySession[sessionId]
      const nextActive =
        curActive === shellId ? (target?.shells[0]?.shellId ?? '') : curActive
      return {
        sessions: updated,
        activeShellBySession: { ...s.activeShellBySession, [sessionId]: nextActive }
      }
    })
  },

  setActiveShell: (sessionId, shellId) =>
    set((s) => ({
      activeShellBySession: { ...s.activeShellBySession, [sessionId]: shellId }
    })),

  closeSession: async (sessionId) => {
    const target = get().sessions.find((s) => s.sessionId === sessionId)
    try {
      await backendApi.closeSession(sessionId)
    } finally {
      if (target) {
        for (const sh of target.shells) terminalWriters.delete(sh.shellId)
      }
      set((s) => {
        const remaining = s.sessions.filter((item) => item.sessionId !== sessionId)
        const nextActiveShells = { ...s.activeShellBySession }
        const nextPanes = { ...s.panesBySession }
        const nextMonitors = { ...s.monitorsBySession }
        const nextPaused = { ...s.monitorPausedBySession }
        const nextTransfers = { ...s.transfersBySession }
        const nextDirs = { ...s.targetDirBySession }
        delete nextActiveShells[sessionId]
        delete nextPanes[sessionId]
        delete nextMonitors[sessionId]
        delete nextPaused[sessionId]
        delete nextTransfers[sessionId]
        delete nextDirs[sessionId]

        let nextSessionId = s.activeSessionId
        let nextView = s.activeView
        if (s.activeSessionId === sessionId) {
          const last = remaining[remaining.length - 1]
          nextSessionId = last ? last.sessionId : null
          if (!last && s.activeView === 'session') nextView = 'hosts'
        }
        const leftSessionId =
          s.leftSessionId === sessionId ? (remaining[0]?.sessionId ?? null) : s.leftSessionId
        const rightSessionId =
          s.rightSessionId === sessionId
            ? (remaining.find((r) => r.sessionId !== leftSessionId)?.sessionId ?? null)
            : s.rightSessionId

        return {
          sessions: remaining,
          activeShellBySession: nextActiveShells,
          panesBySession: nextPanes,
          monitorsBySession: nextMonitors,
          monitorPausedBySession: nextPaused,
          transfersBySession: nextTransfers,
          targetDirBySession: nextDirs,
          activeSessionId: nextSessionId,
          leftSessionId,
          rightSessionId,
          activeView: nextView
        }
      })
    }
  },

  switchToSession: (sessionId) => set({ activeSessionId: sessionId, activeView: 'session' }),
  switchToHosts: () => set({ activeView: 'hosts' }),
  switchToServices: () => set({ activeView: 'services' }),

  switchToDual: () =>
    set((s) => {
      const left = s.leftSessionId && s.sessions.some((x) => x.sessionId === s.leftSessionId)
        ? s.leftSessionId
        : (s.activeSessionId ?? s.sessions[0]?.sessionId ?? null)
      const right =
        s.rightSessionId &&
        s.sessions.some((x) => x.sessionId === s.rightSessionId) &&
        s.rightSessionId !== left
          ? s.rightSessionId
          : (s.sessions.find((x) => x.sessionId !== left)?.sessionId ?? s.rightSessionId ?? null)
      return { activeView: 'dual', leftSessionId: left, rightSessionId: right }
    }),

  setDualSession: (side, sessionId) =>
    set((s) => {
      if (side === 'left') {
        if (sessionId && s.rightSessionId === sessionId) {
          return { leftSessionId: sessionId, rightSessionId: s.leftSessionId }
        }
        return { leftSessionId: sessionId }
      }
      if (sessionId && s.leftSessionId === sessionId) {
        return { rightSessionId: sessionId, leftSessionId: s.rightSessionId }
      }
      return { rightSessionId: sessionId }
    }),

  setSyncInput: (syncInput) => set({ syncInput }),

  broadcastDualInput: (sourceShellId, data) => {
    const state = get()
    if (!state.syncInput || state.activeView !== 'dual') return
    const leftShellId = state.leftSessionId ? state.activeShellBySession[state.leftSessionId] : ''
    const rightShellId = state.rightSessionId ? state.activeShellBySession[state.rightSessionId] : ''
    if (leftShellId && leftShellId !== sourceShellId) {
      sendCommandToShell(leftShellId, data)
    }
    if (rightShellId && rightShellId !== sourceShellId) {
      sendCommandToShell(rightShellId, data)
    }
  },

  togglePane: (sessionId, pane) =>
    set((s) => {
      const cur = s.panesBySession[sessionId]
      if (!cur) return s
      return {
        panesBySession: {
          ...s.panesBySession,
          [sessionId]: { ...cur, [pane]: !cur[pane], layoutTick: cur.layoutTick + 1 }
        }
      }
    }),

  bumpLayout: (sessionId) =>
    set((s) => {
      const cur = s.panesBySession[sessionId]
      if (!cur) return s
      return {
        panesBySession: {
          ...s.panesBySession,
          [sessionId]: { ...cur, layoutTick: cur.layoutTick + 1 }
        }
      }
    }),

  setMonitorSnapshot: (sessionId, snap) =>
    set((s) => ({
      monitorsBySession: { ...s.monitorsBySession, [sessionId]: snap }
    })),

  setMonitorPaused: (sessionId, paused) =>
    set((s) => ({
      monitorPausedBySession: { ...s.monitorPausedBySession, [sessionId]: paused }
    }))
}))
