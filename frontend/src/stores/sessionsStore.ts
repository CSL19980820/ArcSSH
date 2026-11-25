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

interface SessionsState {
  sessions: SessionInfo[]
  activeView: 'hosts' | 'session'
  activeSessionId: string | null
  activeShellBySession: Record<string, string>
  panesBySession: Record<string, SessionPaneState>
  monitorsBySession: Record<string, MonitorSnapshot>
  monitorPausedBySession: Record<string, boolean>
  transfersBySession: Record<string, TransferProgress[]>
  initEvents: () => void
  disposeEvents: () => void
  connectHost: (hostId: string, openFiles?: boolean, openMonitor?: boolean) => Promise<SessionInfo>
  openExtraShell: (sessionId: string) => Promise<void>
  closeShell: (sessionId: string, shellId: string) => Promise<void>
  setActiveShell: (sessionId: string, shellId: string) => void
  closeSession: (sessionId: string) => Promise<void>
  switchToSession: (sessionId: string) => void
  switchToHosts: () => void
  togglePane: (sessionId: string, pane: 'showFiles' | 'showMonitor') => void
  bumpLayout: (sessionId: string) => void
  setMonitorSnapshot: (sessionId: string, snap: MonitorSnapshot) => void
  setMonitorPaused: (sessionId: string, paused: boolean) => void
}

const terminalWriters = new Map<string, (cmd: string) => void>()
let unsubEvents: Array<() => void> = []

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

export const useSessionsStore = create<SessionsState>((set, get) => ({
  sessions: [],
  activeView: 'hosts',
  activeSessionId: null,
  activeShellBySession: {},
  panesBySession: {},
  monitorsBySession: {},
  monitorPausedBySession: {},
  transfersBySession: {},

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
          const prev = s.transfersBySession[prog.sessionId] ?? []
          const idx = prev.findIndex((t) => t.transferId === prog.transferId)
          const next = idx >= 0 ? prev.map((t, i) => (i === idx ? prog : t)) : [prog, ...prev]
          return {
            transfersBySession: {
              ...s.transfersBySession,
              [prog.sessionId]: next.slice(0, 20)
            }
          }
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
      activeSessionId: info.sessionId,
      activeView: 'session'
    }))
    return info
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
        delete nextActiveShells[sessionId]
        delete nextPanes[sessionId]
        delete nextMonitors[sessionId]
        delete nextPaused[sessionId]
        delete nextTransfers[sessionId]

        let nextSessionId = s.activeSessionId
        let nextView = s.activeView
        if (s.activeSessionId === sessionId) {
          const last = remaining[remaining.length - 1]
          nextSessionId = last ? last.sessionId : null
          if (!last) nextView = 'hosts'
        }
        return {
          sessions: remaining,
          activeShellBySession: nextActiveShells,
          panesBySession: nextPanes,
          monitorsBySession: nextMonitors,
          monitorPausedBySession: nextPaused,
          transfersBySession: nextTransfers,
          activeSessionId: nextSessionId,
          activeView: nextView
        }
      })
    }
  },

  switchToSession: (sessionId) => set({ activeSessionId: sessionId, activeView: 'session' }),
  switchToHosts: () => set({ activeView: 'hosts' }),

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
