import { create } from 'zustand'
import { onEvent, type DevReleaseImportStatus } from '@/api/backend'
import { t } from '@/lib/i18n'
import { useHostsStore } from '@/stores/hostsStore'
import type {
  AppLockStatus,
  AuthPromptChallenge,
  CrashLogSummary,
  SftpConflictItem,
  UpdateApplyStatus
} from '@/types/arcssh'

export type GlobalActiveView =
  | 'hosts'
  | 'session'
  | 'services'
  | 'sftp-dual'
  | 'tunnels'
  | 'keychain'
  | 'logs'

export type SettingsTab =
  | 'appearance'
  | 'terminal'
  | 'shortcuts'
  | 'files'
  | 'sync'
  | 'security'
  | 'mcp'
  | 'about'
  | 'extensions'
  | 'pi'

export type ImportExportTab = 'ssh-config' | 'third-party' | 'json' | 'offline-backup'

export interface FidoAskpassChallenge {
  challengeId: string
  host?: string
  port?: number
  username?: string
  prompt: string
}

export type EditorRightPaneMode = 'editor' | 'monitor'

export type ViewerOpenMode = 'auto' | 'large' | 'edit'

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
  modal?: boolean
}

export interface FileEditorTarget {
  sessionId: string
  remotePath: string
  fileName?: string
  viewerMode?: ViewerOpenMode
}

export interface EditorTabItem {
  id: string
  sessionId: string
  remotePath: string
  fileName: string
  preview: boolean
  dirty: boolean
  readOnly: boolean
  viewerMode?: ViewerOpenMode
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
  /** 指定内置查看/编辑模式；默认 'auto' 由编辑器自动根据文件大小/类型分流 */
  viewerMode?: ViewerOpenMode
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
  activeView: GlobalActiveView
  quickThemeOpen: boolean
  sftpConflictQueue: SftpConflictItem[]
  globalTransferOpen: boolean
  appLockStatus: AppLockStatus
  hostDetailDrawerId: string | null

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
  fidoPromptsById: Record<string, FidoAskpassChallenge>

  updateStatus: UpdateApplyStatus | null
  crashSummary: CrashLogSummary | null
  devImportStatus: DevReleaseImportStatus | null
  knownHostsModalOpen: boolean
  diagReportModalOpen: boolean

  /** 弹窗模式文件编辑器目标（仅在偏好为 modal 或手动“在弹窗中打开”时置值） */
  fileEditorTarget: FileEditorTarget | null

  /** 按会话分组的内联分栏编辑器多标签状态 */
  editorBySession: Record<string, SessionEditorState>

  /** 当前会话 Ctrl+P 快速打开远端文件浮层（非空时对应该 sessionId） */
  quickOpenFileSessionId: string | null

  setActiveView: (view: GlobalActiveView) => void
  setQuickThemeOpen: (open: boolean) => void
  toggleQuickThemeOpen: () => void
  enqueueSftpConflict: (item: SftpConflictItem) => void
  shiftSftpConflict: (transferId: string) => void
  setGlobalTransferOpen: (open: boolean) => void
  toggleGlobalTransferOpen: () => void
  setAppLockStatus: (status: AppLockStatus) => void
  openHostDetailDrawer: (hostId: string) => void
  closeHostDetailDrawer: () => void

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
  enqueueFidoAskpass: (challenge: FidoAskpassChallenge) => void
  shiftAuthPrompt: (challengeId?: string) => void

  setUpdateStatus: (status: UpdateApplyStatus | null) => void
  setCrashSummary: (summary: CrashLogSummary | null) => void
  setDevImportStatus: (status: DevReleaseImportStatus | null) => void
  setKnownHostsModalOpen: (open: boolean) => void
  setDiagReportModalOpen: (open: boolean) => void

  openFileEditor: (
    sessionId: string,
    remotePath: string,
    fileName?: string,
    options?: OpenFileEditorOptions
  ) => void
  openFileEditorInModal: (
    sessionId: string,
    remotePath: string,
    fileName?: string,
    viewerMode?: ViewerOpenMode
  ) => void
  closeFileEditor: () => void

  setActiveEditorTab: (sessionId: string, remotePath: string) => void
  pinEditorTab: (sessionId: string, remotePath: string) => void
  setEditorTabMeta: (
    sessionId: string,
    remotePath: string,
    patch: Partial<Pick<EditorTabItem, 'dirty' | 'readOnly' | 'preview'>>
  ) => void
  setEditorTabViewerMode: (sessionId: string, remotePath: string, viewerMode: ViewerOpenMode) => void
  closeEditorTabs: (sessionId: string, paths: ReadonlySet<string>) => void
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

// 同一文件可以同时在分栏和弹窗里打开。两个文档的内容、保存回执和卸载时间彼此独立。
interface EditorSaver {
  save: () => Promise<boolean>
  isDirty: () => boolean
}
const editorSaverRegistry = new Map<string, EditorSaver>()

function makeEditorSaverKey(sessionId: string, remotePath: string, modal = false): string {
  return `${modal ? 'modal' : 'inline'}\0${sessionId}\0${remotePath}`
}

export function registerEditorSaver(
  sessionId: string,
  remotePath: string,
  save: EditorSaver['save'],
  isDirty: EditorSaver['isDirty'],
  modal = false
): () => void {
  const key = makeEditorSaverKey(sessionId, remotePath, modal)
  const saver = { save, isDirty }
  editorSaverRegistry.set(key, saver)
  return () => {
    if (editorSaverRegistry.get(key) === saver) {
      editorSaverRegistry.delete(key)
    }
  }
}

// 编辑器先处理按键，再把状态同步到标签。替换预览和关闭前以实时文档为准。
function isTabDirty(tab: EditorTabItem): boolean {
  return editorSaverRegistry.get(makeEditorSaverKey(tab.sessionId, tab.remotePath))?.isDirty() ?? tab.dirty
}

/**
 * 查询指定会话（或省略参数时全应用所有会话）下所有未保存的编辑器文件。
 */
export function getDirtyEditorFiles(sessionIds?: string[]): DirtyEditorFile[] {
  const { editorBySession: bySession, fileEditorTarget: modal } = useUiStore.getState()
  const filterSet = sessionIds && sessionIds.length > 0 ? new Set(sessionIds) : null
  const result: DirtyEditorFile[] = []
  if (modal && (!filterSet || filterSet.has(modal.sessionId))) {
    const { sessionId, remotePath, fileName } = modal
    if (editorSaverRegistry.get(makeEditorSaverKey(sessionId, remotePath, true))?.isDirty()) {
      result.push({ sessionId, remotePath, fileName: deriveFileName(remotePath, fileName), modal: true })
    }
  }
  for (const [sid, state] of Object.entries(bySession)) {
    if (filterSet && !filterSet.has(sid)) continue
    for (const tab of state.tabs) {
      if (isTabDirty(tab)) {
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
  const pending = getDirtyEditorFiles(sessionIds).map((item) => {
    const key = makeEditorSaverKey(item.sessionId, item.remotePath, item.modal)
    return { key, saver: editorSaverRegistry.get(key) }
  })
  if (!pending.length) return true
  for (const { key, saver } of pending) {
    if (!saver) return false
    // 同一路径关掉再打开是另一份文档，不能沿用先前的保存请求。
    if (editorSaverRegistry.get(key) !== saver || !saver.isDirty()) continue
    const ok = await saver.save()
    if (!ok) return false
  }
  // 等待其他文件写入时，已保存的文档可能又被修改。保留新输入，由用户再次保存。
  return getDirtyEditorFiles(sessionIds).length === 0
}

export const useUiStore = create<UiState>((set, get) => ({
  activeView: 'hosts',
  quickThemeOpen: false,
  sftpConflictQueue: [],
  globalTransferOpen: false,
  appLockStatus: {
    enabled: false,
    locked: false,
    idleTimeoutMin: 0,
    failedAttempts: 0
  },
  hostDetailDrawerId: null,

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
  fidoPromptsById: {},

  updateStatus: null,
  crashSummary: null,
  devImportStatus: null,
  knownHostsModalOpen: false,
  diagReportModalOpen: false,

  fileEditorTarget: null,
  editorBySession: {},
  quickOpenFileSessionId: null,

  setActiveView: (activeView) => set({ activeView }),

  setQuickThemeOpen: (quickThemeOpen) =>
    set((s) => ({
      quickThemeOpen,
      ...(quickThemeOpen ? { editModalOpen: false, globalTransferOpen: false } : {}),
      ...(quickThemeOpen === s.quickThemeOpen ? {} : {})
    })),

  toggleQuickThemeOpen: () =>
    set((s) => {
      const next = !s.quickThemeOpen
      return {
        quickThemeOpen: next,
        ...(next ? { editModalOpen: false, globalTransferOpen: false } : {})
      }
    }),

  enqueueSftpConflict: (item) => {
    if (!item?.transferId) return
    set((s) => {
      if (s.sftpConflictQueue.some((c) => c.transferId === item.transferId)) {
        return s
      }
      return { sftpConflictQueue: [...s.sftpConflictQueue, item] }
    })
  },

  shiftSftpConflict: (transferId) => {
    set((s) => {
      const idx = s.sftpConflictQueue.findIndex((c) => c.transferId === transferId)
      if (idx < 0) return s
      return {
        sftpConflictQueue: [
          ...s.sftpConflictQueue.slice(0, idx),
          ...s.sftpConflictQueue.slice(idx + 1)
        ]
      }
    })
  },

  setGlobalTransferOpen: (globalTransferOpen) =>
    set({
      globalTransferOpen,
      ...(globalTransferOpen ? { quickThemeOpen: false, editModalOpen: false } : {})
    }),

  toggleGlobalTransferOpen: () =>
    set((s) => {
      const next = !s.globalTransferOpen
      return {
        globalTransferOpen: next,
        ...(next ? { quickThemeOpen: false, editModalOpen: false } : {})
      }
    }),

  setAppLockStatus: (appLockStatus) => set({ appLockStatus }),

  openHostDetailDrawer: (hostId) => set({ hostDetailDrawerId: hostId }),

  closeHostDetailDrawer: () => set({ hostDetailDrawerId: null }),

  openNewHostModal: (defaultGroupId = '') =>
    set({
      editModalOpen: true,
      editingHostId: null,
      editingDefaultGroupId: defaultGroupId,
      quickThemeOpen: false,
      globalTransferOpen: false
    }),

  openEditHostModal: (hostId) =>
    set({
      editModalOpen: true,
      editingHostId: hostId,
      editingDefaultGroupId: '',
      quickThemeOpen: false,
      globalTransferOpen: false
    }),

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
      }),
      onEvent<FidoAskpassChallenge>('fido:askpass', (challenge) => {
        if (!challenge?.challengeId) return
        get().enqueueFidoAskpass(challenge)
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

  enqueueFidoAskpass: (challenge) => {
    if (!challenge?.challengeId) return
    set((s) => {
      const nextFido = { ...s.fidoPromptsById, [challenge.challengeId]: challenge }
      if (s.authPromptQueue.some((item) => item.challengeId === challenge.challengeId)) {
        return { fidoPromptsById: nextFido }
      }
      const promptText = challenge.prompt || t('auth.fidoPromptFallback')
      const synthesized: AuthPromptChallenge = {
        challengeId: challenge.challengeId,
        host: challenge.host || '',
        port: challenge.port || 22,
        username: challenge.username || '',
        title: 'FIDO2',
        instruction: promptText,
        questions: [{ prompt: promptText, echo: false }]
      }
      return {
        fidoPromptsById: nextFido,
        authPromptQueue: [...s.authPromptQueue, synthesized]
      }
    })
  },

  shiftAuthPrompt: (challengeId) => {
    set((s) => {
      if (s.authPromptQueue.length === 0) return s
      const removedId = challengeId || s.authPromptQueue[0]?.challengeId
      const nextFido =
        removedId && s.fidoPromptsById[removedId]
          ? (() => {
              const copy = { ...s.fidoPromptsById }
              delete copy[removedId]
              return copy
            })()
          : s.fidoPromptsById
      if (!challengeId) {
        return { authPromptQueue: s.authPromptQueue.slice(1), fidoPromptsById: nextFido }
      }
      const next = s.authPromptQueue.filter((item) => item.challengeId !== challengeId)
      return next.length === s.authPromptQueue.length && nextFido === s.fidoPromptsById
        ? s
        : { authPromptQueue: next, fidoPromptsById: nextFido }
    })
  },

  setUpdateStatus: (updateStatus) => set({ updateStatus }),
  setCrashSummary: (crashSummary) => set({ crashSummary }),
  setDevImportStatus: (devImportStatus) => set({ devImportStatus }),
  setKnownHostsModalOpen: (knownHostsModalOpen) => set({ knownHostsModalOpen }),
  setDiagReportModalOpen: (diagReportModalOpen) => set({ diagReportModalOpen }),

  openFileEditor: (sessionId, remotePath, fileName, options) => {
    if (!sessionId || !remotePath) return
    const prefMode = useHostsStore.getState().prefs.editorOpenMode ?? 'split'
    const mode = options?.mode ?? prefMode
    const resolvedName = deriveFileName(remotePath, fileName)

    if (mode === 'modal') {
      set({
        fileEditorTarget: {
          sessionId,
          remotePath,
          fileName: resolvedName,
          viewerMode: options?.viewerMode
        }
      })
      return
    }

    const preview = Boolean(options?.preview)
    const explicitViewerMode = options?.viewerMode

    set((s) => {
      const cur = s.editorBySession[sessionId] ?? EMPTY_SESSION_EDITOR
      const existingIdx = cur.tabs.findIndex((t) => t.remotePath === remotePath)
      let nextTabs: EditorTabItem[]

      if (existingIdx >= 0) {
        const existing = cur.tabs[existingIdx]
        const nextPreview = !preview && existing.preview ? false : existing.preview
        const nextViewerMode = explicitViewerMode !== undefined ? explicitViewerMode : existing.viewerMode
        if (nextPreview !== existing.preview || nextViewerMode !== existing.viewerMode) {
          nextTabs = cur.tabs.map((t, i) =>
            i === existingIdx ? { ...t, preview: nextPreview, viewerMode: nextViewerMode } : t
          )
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
          readOnly: false,
          viewerMode: explicitViewerMode ?? 'auto'
        }
        if (preview) {
          const previewIdx = cur.tabs.findIndex((t) => t.preview && !isTabDirty(t))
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

  openFileEditorInModal: (sessionId, remotePath, fileName, viewerMode) => {
    if (!sessionId || !remotePath) return
    const resolvedName = deriveFileName(remotePath, fileName)
    set({
      fileEditorTarget: {
        sessionId,
        remotePath,
        fileName: resolvedName,
        ...(viewerMode !== undefined ? { viewerMode } : {})
      }
    })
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

  setEditorTabViewerMode: (sessionId, remotePath, viewerMode) => {
    set((s) => {
      const cur = s.editorBySession[sessionId]
      if (!cur) return s
      const idx = cur.tabs.findIndex((t) => t.remotePath === remotePath)
      if (idx < 0 || cur.tabs[idx].viewerMode === viewerMode) return s
      return {
        editorBySession: {
          ...s.editorBySession,
          [sessionId]: {
            ...cur,
            tabs: cur.tabs.map((t, i) => (i === idx ? { ...t, viewerMode } : t))
          }
        }
      }
    })
  },

  closeEditorTabs: (sessionId, paths) => {
    set((s) => {
      const cur = s.editorBySession[sessionId]
      if (!cur) return s
      const nextTabs = cur.tabs.filter((tab) => !paths.has(tab.remotePath))
      if (cur.tabs.length === nextTabs.length) return s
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
      if (cur.activePath && paths.has(cur.activePath)) {
        const idx = cur.tabs.findIndex((tab) => tab.remotePath === cur.activePath)
        const right = cur.tabs.find((tab, i) => i > idx && !paths.has(tab.remotePath))
        nextActive = (right ?? nextTabs[nextTabs.length - 1]).remotePath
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

  clearSessionEditors: (sessionId) => get().clearSessionsEditors([sessionId]),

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
      const closeModal = s.fileEditorTarget && sessionIds.includes(s.fileEditorTarget.sessionId)
      return changed || closeModal
        ? { editorBySession: next, fileEditorTarget: closeModal ? null : s.fileEditorTarget }
        : s
    })
  },

  openQuickOpenFile: (sessionId) => {
    if (!sessionId) return
    set({ quickOpenFileSessionId: sessionId })
  },

  closeQuickOpenFile: () => set({ quickOpenFileSessionId: null })
}))
