import { create } from 'zustand'
import { onEvent } from '@/api/backend'
import { useHostsStore } from '@/stores/hostsStore'
import type { AuthPromptChallenge } from '@/types/arcssh'

export type SettingsTab =
  | 'appearance'
  | 'terminal'
  | 'shortcuts'
  | 'files'
  | 'mcp'
  | 'about'
  | 'extensions'
  | 'pi'

export type ImportExportTab = 'ssh-config' | 'json'

export type EditorRightPaneMode = 'editor' | 'monitor'

export interface PasteConfirmRequest {
  text: string
  lineCount: number
  targetLabel?: string
  isProduction?: boolean
  onConfirm: (text: string) => void
  onCancel?: () => void
}

export interface DangerousCommandConfirmRequest {
  title: string
  command: string
  targetLabel?: string
  isProduction?: boolean
  onConfirm: () => void
  onCancel?: () => void
}

export interface DirtyEditorFile {
  sessionId: string
  remotePath: string
  fileName: string
}

export interface FileEditorTarget {
  sessionId: string
  remotePath: string
  fileName?: string
}

export interface EditorTabItem {
  id: string
  sessionId: string
  remotePath: string
  fileName: string
  preview: boolean
  dirty: boolean
  readOnly: boolean
}

export interface SessionEditorState {
  tabs: EditorTabItem[]
  activePath: string | null
  open: boolean
  maximized: boolean
  rightPaneMode: EditorRightPaneMode
}

export interface OpenFileEditorOptions {
  /** 单击文件树触发斜体预览标签（后续单击其他文本文件将原地替换）；默认 false 固定标签 */
  preview?: boolean
  /** 显式覆盖打开模式；未传时遵循 AppPrefs.editorOpenMode */
  mode?: 'split' | 'modal'
}

const EMPTY_SESSION_EDITOR: SessionEditorState = {
  tabs: [],
  activePath: null,
  open: false,
  maximized: false,
  rightPaneMode: 'editor'
}

function deriveFileName(remotePath: string, fileName?: string): string {
  if (fileName && fileName.trim()) return fileName.trim()
  const trimmed = remotePath.replace(/\/+$/, '')
  return trimmed.split('/').pop() || remotePath
}

interface UiState {
  editModalOpen: boolean
  editingHostId: string | null
  editingDefaultGroupId: string

  settingsModalOpen: boolean
  settingsTab: SettingsTab

  piDrawerOpen: boolean
  commandPaletteOpen: boolean
  historySearchOpen: boolean

  quickConnectOpen: boolean
  quickConnectInitialInput: string

  importExportModalOpen: boolean
  importExportTab: ImportExportTab

  pasteConfirm: PasteConfirmRequest | null
  dangerousCommandConfirm: DangerousCommandConfirmRequest | null
  quitConfirmOpen: boolean

  authPromptQueue: AuthPromptChallenge[]

  /** 弹窗模式文件编辑器目标（仅在偏好为 modal 或手动“在弹窗中打开”时置值） */
  fileEditorTarget: FileEditorTarget | null

  /** 按会话分组的内联分栏编辑器多标签状态 */
  editorBySession: Record<string, SessionEditorState>

  /** 当前会话 Ctrl+P 快速打开远端文件浮层（非空时对应该 sessionId） */
  quickOpenFileSessionId: string | null

  openNewHostModal: (defaultGroupId?: string) => void
  openEditHostModal: (hostId: string) => void
  closeEditHostModal: () => void

  setSettingsModalOpen: (open: boolean) => void
  openSettingsModal: (tab?: SettingsTab) => void
  setSettingsTab: (tab: SettingsTab) => void

  setPiDrawerOpen: (open: boolean) => void
  setCommandPaletteOpen: (open: boolean) => void

  openHistorySearch: () => void
  closeHistorySearch: () => void
  setHistorySearchOpen: (open: boolean) => void

  openQuickConnectModal: (initialInput?: string) => void
  closeQuickConnectModal: () => void
  setQuickConnectOpen: (open: boolean) => void

  openImportExportModal: (tab?: ImportExportTab) => void
  closeImportExportModal: () => void
  setImportExportModalOpen: (open: boolean) => void
  setImportExportTab: (tab: ImportExportTab) => void

  requestPasteConfirm: (req: PasteConfirmRequest) => void
  resolvePasteConfirm: (confirmed: boolean) => void

  requestDangerousCommandConfirm: (req: DangerousCommandConfirmRequest) => void
  resolveDangerousCommandConfirm: (confirmed: boolean) => void

  setQuitConfirmOpen: (open: boolean) => void

  initAuthPromptEvents: () => void
  disposeAuthPromptEvents: () => void
  enqueueAuthPrompt: (challenge: AuthPromptChallenge) => void
  shiftAuthPrompt: (challengeId?: string) => void

  openFileEditor: (
    sessionId: string,
    remotePath: string,
    fileName?: string,
    options?: OpenFileEditorOptions
  ) => void
  openFileEditorInModal: (sessionId: string, remotePath: string, fileName?: string) => void
  closeFileEditor: () => void

  setActiveEditorTab: (sessionId: string, remotePath: string) => void
  pinEditorTab: (sessionId: string, remotePath: string) => void
  setEditorTabMeta: (
    sessionId: string,
    remotePath: string,
    patch: Partial<Pick<EditorTabItem, 'dirty' | 'readOnly' | 'preview'>>
  ) => void
  closeEditorTab: (sessionId: string, remotePath: string) => void
  setEditorPanelOpen: (sessionId: string, open: boolean) => void
  toggleEditorPanel: (sessionId: string) => void
  setEditorMaximized: (sessionId: string, maximized: boolean) => void
  toggleEditorMaximized: (sessionId: string) => void
  setEditorRightPaneMode: (sessionId: string, mode: EditorRightPaneMode) => void
  clearSessionEditors: (sessionId: string) => void
  clearSessionsEditors: (sessionIds: string[]) => void

  openQuickOpenFile: (sessionId: string) => void
  closeQuickOpenFile: () => void
}

let unsubAuthPromptEvents: Array<() => void> = []

// 按 (sessionId, remotePath) 注册的编辑器文档保存函数，供关闭会话/退出应用前一键保存全部未保存文件
type EditorSaver = () => Promise<boolean>
const editorSaverRegistry = new Map<string, EditorSaver>()

function makeEditorSaverKey(sessionId: string, remotePath: string): string {
  return `${sessionId}\0${remotePath}`
}

export function registerEditorSaver(
  sessionId: string,
  remotePath: string,
  saver: EditorSaver
): () => void {
  const key = makeEditorSaverKey(sessionId, remotePath)
  editorSaverRegistry.set(key, saver)
  return () => {
    if (editorSaverRegistry.get(key) === saver) {
      editorSaverRegistry.delete(key)
    }
  }
}

/**
 * 查询指定会话（或省略参数时全应用所有会话）下所有未保存的编辑器文件。
 */
export function getDirtyEditorFiles(sessionIds?: string[]): DirtyEditorFile[] {
  const bySession = useUiStore.getState().editorBySession
  const filterSet = sessionIds && sessionIds.length > 0 ? new Set(sessionIds) : null
  const result: DirtyEditorFile[] = []
  for (const [sid, state] of Object.entries(bySession)) {
    if (filterSet && !filterSet.has(sid)) continue
    for (const tab of state.tabs) {
      if (tab.dirty) {
        result.push({
          sessionId: sid,
          remotePath: tab.remotePath,
          fileName: tab.fileName
        })
      }
    }
  }
  return result
}

/**
 * 保存指定会话（或全应用）所有未保存的编辑器文件。
 * 全部保存成功（或本无未保存项）返回 true；任一文件保存失败/取消/冲突返回 false。
 */
export async function saveAllDirtyEditors(sessionIds?: string[]): Promise<boolean> {
  const dirtyList = getDirtyEditorFiles(sessionIds)
  if (dirtyList.length === 0) return true
  for (const item of dirtyList) {
    const saver = editorSaverRegistry.get(makeEditorSaverKey(item.sessionId, item.remotePath))
    if (!saver) return false
    const ok = await saver()
    if (!ok) return false
  }
  return true
}

export const useUiStore = create<UiState>((set, get) => ({
  editModalOpen: false,
  editingHostId: null,
  editingDefaultGroupId: '',

  settingsModalOpen: false,
  settingsTab: 'appearance',

  piDrawerOpen: false,
  commandPaletteOpen: false,
  historySearchOpen: false,

  quickConnectOpen: false,
  quickConnectInitialInput: '',

  importExportModalOpen: false,
  importExportTab: 'ssh-config',

  pasteConfirm: null,
  dangerousCommandConfirm: null,
  quitConfirmOpen: false,

  authPromptQueue: [],

  fileEditorTarget: null,
  editorBySession: {},
  quickOpenFileSessionId: null,

  openNewHostModal: (defaultGroupId = '') =>
    set({ editModalOpen: true, editingHostId: null, editingDefaultGroupId: defaultGroupId }),

  openEditHostModal: (hostId) =>
    set({ editModalOpen: true, editingHostId: hostId, editingDefaultGroupId: '' }),

  closeEditHostModal: () => set({ editModalOpen: false }),

  setSettingsModalOpen: (settingsModalOpen) => set({ settingsModalOpen }),

  openSettingsModal: (settingsTab = 'appearance') => set({ settingsModalOpen: true, settingsTab }),

  setSettingsTab: (settingsTab) => set({ settingsTab }),

  setPiDrawerOpen: (piDrawerOpen) => set({ piDrawerOpen }),

  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),

  openHistorySearch: () => set({ historySearchOpen: true }),

  closeHistorySearch: () => set({ historySearchOpen: false }),

  setHistorySearchOpen: (historySearchOpen) => set({ historySearchOpen }),

  openQuickConnectModal: (initialInput = '') =>
    set({ quickConnectOpen: true, quickConnectInitialInput: initialInput }),

  closeQuickConnectModal: () => set({ quickConnectOpen: false, quickConnectInitialInput: '' }),

  setQuickConnectOpen: (quickConnectOpen) =>
    set((s) => ({
      quickConnectOpen,
      quickConnectInitialInput: quickConnectOpen ? s.quickConnectInitialInput : ''
    })),

  openImportExportModal: (tab = 'ssh-config') =>
    set({ importExportModalOpen: true, importExportTab: tab }),

  closeImportExportModal: () => set({ importExportModalOpen: false }),

  setImportExportModalOpen: (importExportModalOpen) => set({ importExportModalOpen }),

  setImportExportTab: (importExportTab) => set({ importExportTab }),

  requestPasteConfirm: (pasteConfirm) => set({ pasteConfirm }),

  resolvePasteConfirm: (confirmed) => {
    const current = get().pasteConfirm
    set({ pasteConfirm: null })
    if (!current) return
    if (confirmed) current.onConfirm(current.text)
    else current.onCancel?.()
  },

  requestDangerousCommandConfirm: (dangerousCommandConfirm) => set({ dangerousCommandConfirm }),

  resolveDangerousCommandConfirm: (confirmed) => {
    const current = get().dangerousCommandConfirm
    set({ dangerousCommandConfirm: null })
    if (!current) return
    if (confirmed) current.onConfirm()
    else current.onCancel?.()
  },

  setQuitConfirmOpen: (quitConfirmOpen) => set({ quitConfirmOpen }),

  initAuthPromptEvents: () => {
    if (unsubAuthPromptEvents.length > 0) return
    unsubAuthPromptEvents.push(
      onEvent<AuthPromptChallenge>('auth:prompt', (challenge) => {
        if (!challenge?.challengeId) return
        get().enqueueAuthPrompt(challenge)
      })
    )
  },

  disposeAuthPromptEvents: () => {
    for (const off of unsubAuthPromptEvents) off()
    unsubAuthPromptEvents = []
  },

  enqueueAuthPrompt: (challenge) => {
    if (!challenge?.challengeId) return
    set((s) => {
      if (s.authPromptQueue.some((item) => item.challengeId === challenge.challengeId)) return s
      return { authPromptQueue: [...s.authPromptQueue, challenge] }
    })
  },

  shiftAuthPrompt: (challengeId) => {
    set((s) => {
      if (s.authPromptQueue.length === 0) return s
      if (!challengeId) {
        return { authPromptQueue: s.authPromptQueue.slice(1) }
      }
      const next = s.authPromptQueue.filter((item) => item.challengeId !== challengeId)
      return next.length === s.authPromptQueue.length ? s : { authPromptQueue: next }
    })
  },

  openFileEditor: (sessionId, remotePath, fileName, options) => {
    if (!sessionId || !remotePath) return
    const prefMode = useHostsStore.getState().prefs.editorOpenMode ?? 'split'
    const mode = options?.mode ?? prefMode
    const resolvedName = deriveFileName(remotePath, fileName)

    if (mode === 'modal') {
      set({ fileEditorTarget: { sessionId, remotePath, fileName: resolvedName } })
      return
    }

    const preview = Boolean(options?.preview)

    set((s) => {
      const cur = s.editorBySession[sessionId] ?? EMPTY_SESSION_EDITOR
      const existingIdx = cur.tabs.findIndex((t) => t.remotePath === remotePath)
      let nextTabs: EditorTabItem[]

      if (existingIdx >= 0) {
        const existing = cur.tabs[existingIdx]
        if (!preview && existing.preview) {
          nextTabs = cur.tabs.map((t, i) => (i === existingIdx ? { ...t, preview: false } : t))
        } else {
          nextTabs = cur.tabs
        }
      } else {
        const newTab: EditorTabItem = {
          id: remotePath,
          sessionId,
          remotePath,
          fileName: resolvedName,
          preview,
          dirty: false,
          readOnly: false
        }
        if (preview) {
          const previewIdx = cur.tabs.findIndex((t) => t.preview && !t.dirty)
          if (previewIdx >= 0) {
            nextTabs = cur.tabs.map((t, i) => (i === previewIdx ? newTab : t))
          } else {
            nextTabs = [...cur.tabs, newTab]
          }
        } else {
          nextTabs = [...cur.tabs, newTab]
        }
      }

      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            tabs: nextTabs,
            activePath: remotePath,
            open: true,
            rightPaneMode: 'editor'
          }
        }
      }
    })
  },

  openFileEditorInModal: (sessionId, remotePath, fileName) => {
    if (!sessionId || !remotePath) return
    const resolvedName = deriveFileName(remotePath, fileName)
    set({ fileEditorTarget: { sessionId, remotePath, fileName: resolvedName } })
  },

  closeFileEditor: () => set({ fileEditorTarget: null }),

  setActiveEditorTab: (sessionId, remotePath) => {
    set((s) => {
      const cur = s.editorBySession[sessionId]
      if (!cur || !cur.tabs.some((t) => t.remotePath === remotePath)) return s
      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            activePath: remotePath,
            open: true,
            rightPaneMode: 'editor'
          }
        }
      }
    })
  },

  pinEditorTab: (sessionId, remotePath) => {
    set((s) => {
      const cur = s.editorBySession[sessionId]
      if (!cur) return s
      const idx = cur.tabs.findIndex((t) => t.remotePath === remotePath)
      if (idx < 0 || !cur.tabs[idx].preview) return s
      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            tabs: cur.tabs.map((t, i) => (i === idx ? { ...t, preview: false } : t))
          }
        }
      }
    })
  },

  setEditorTabMeta: (sessionId, remotePath, patch) => {
    set((s) => {
      const cur = s.editorBySession[sessionId]
      if (!cur) return s
      const idx = cur.tabs.findIndex((t) => t.remotePath === remotePath)
      if (idx < 0) return s
      const target = cur.tabs[idx]
      const nextTab: EditorTabItem = {
        ...target,
        ...patch,
        // 文件发生修改后自动固定，不再作为预览标签被替换
        preview: patch.dirty ? false : (patch.preview ?? target.preview)
      }
      if (
        nextTab.dirty === target.dirty &&
        nextTab.readOnly === target.readOnly &&
        nextTab.preview === target.preview
      ) {
        return s
      }
      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            tabs: cur.tabs.map((t, i) => (i === idx ? nextTab : t))
          }
        }
      }
    })
  },

  closeEditorTab: (sessionId, remotePath) => {
    set((s) => {
      const cur = s.editorBySession[sessionId]
      if (!cur) return s
      const idx = cur.tabs.findIndex((t) => t.remotePath === remotePath)
      if (idx < 0) return s
      const nextTabs = cur.tabs.filter((_, i) => i !== idx)
      if (nextTabs.length === 0) {
        return {
          editorBySession: {
            ...s.editorBySession,
            [sessionId]: {
              tabs: [],
              activePath: null,
              open: false,
              maximized: false,
              rightPaneMode: cur.rightPaneMode
            }
          }
        }
      }
      let nextActive = cur.activePath
      if (cur.activePath === remotePath) {
        const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)]
        nextActive = fallback?.remotePath ?? null
      }
      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            tabs: nextTabs,
            activePath: nextActive
          }
        }
      }
    })
  },

  setEditorPanelOpen: (sessionId, open) => {
    set((s) => {
      const cur = s.editorBySession[sessionId]
      if (!cur || cur.tabs.length === 0) return s
      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            open,
            maximized: open ? cur.maximized : false,
            rightPaneMode: open ? 'editor' : cur.rightPaneMode
          }
        }
      }
    })
  },

  toggleEditorPanel: (sessionId) => {
    const cur = get().editorBySession[sessionId]
    if (!cur || cur.tabs.length === 0) return
    get().setEditorPanelOpen(sessionId, !cur.open)
  },

  setEditorMaximized: (sessionId, maximized) => {
    set((s) => {
      const cur = s.editorBySession[sessionId]
      if (!cur || cur.tabs.length === 0) return s
      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            open: maximized ? true : cur.open,
            maximized
          }
        }
      }
    })
  },

  toggleEditorMaximized: (sessionId) => {
    const cur = get().editorBySession[sessionId]
    if (!cur || cur.tabs.length === 0) return
    get().setEditorMaximized(sessionId, !cur.maximized)
  },

  setEditorRightPaneMode: (sessionId, mode) => {
    set((s) => {
      const cur = s.editorBySession[sessionId] ?? EMPTY_SESSION_EDITOR
      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            rightPaneMode: mode
          }
        }
      }
    })
  },

  clearSessionEditors: (sessionId) => {
    set((s) => {
      if (!s.editorBySession[sessionId]) return s
      const next = { ...s.editorBySession }
      delete next[sessionId]
      return { editorBySession: next }
    })
  },

  clearSessionsEditors: (sessionIds) => {
    if (!sessionIds || sessionIds.length === 0) return
    set((s) => {
      let changed = false
      const next = { ...s.editorBySession }
      for (const sid of sessionIds) {
        if (next[sid]) {
          delete next[sid]
          changed = true
        }
      }
      return changed ? { editorBySession: next } : s
    })
  },

  openQuickOpenFile: (sessionId) => {
    if (!sessionId) return
    set({ quickOpenFileSessionId: sessionId })
  },

  closeQuickOpenFile: () => set({ quickOpenFileSessionId: null })
}))
