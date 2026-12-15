import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  ArrowLeft,
  Columns2,
  ExternalLink,
  FileCode2,
  Radio,
  Save,
  Search,
  Terminal,
  X
} from '@/components/icons'
import {
  Group,
  Panel,
  Separator,
  type PanelImperativeHandle
} from 'react-resizable-panels'
import { toast } from 'sonner'
import { backendApi } from '@/api/backend'
import { formatShortcutDisplay, matchShortcut, resolveKeybindings } from '@/lib/keybindings'
import { isMacOS, useIsMobileViewport } from '@/lib/platform'
import { fitTerminals, focusTerminal } from '@/lib/terminalRegistry'
import { safePairMins, useResizableDimension } from '@/lib/useResizableDimension'
import { useHostsStore } from '@/stores/hostsStore'
import { useMcpStore } from '@/stores/mcpStore'
import {
  collectLeafPanes,
  findLeafPane,
  isPendingSessionId,
  useSessionsStore,
  type WorkspaceTab
} from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import { SftpPane } from '@/components/sftp/SftpPane'
import { onMuxAttached } from '@/components/terminal/terminalBackendBridge'
import { PinnedSnippetBar } from '@/components/terminal/PinnedSnippetBar'
import { SessionLogsModal } from '@/components/terminal/SessionLogsModal'
import { TerminalPaneSlot } from '@/components/terminal/TerminalPortalHost'
import { OPEN_MUX_MODAL_EVENT } from '@/components/terminal/TerminalShellInstance'
import { TerminalStatusBar } from '@/components/terminal/TerminalStatusBar'
import { PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { BroadcastBar } from '@/components/workspace/BroadcastBar'
import { SplitPaneTree } from '@/components/workspace/SplitPaneTree'
import { cn } from '@/lib/utils'

const FOCUS_EDITOR_EVENT = 'arcssh:focus-editor'

const LazyInlineFileEditorPane = lazy(() =>
  import('@/components/sftp/InlineFileEditorPane').then((m) => ({
    default: m.InlineFileEditorPane
  }))
)
const LazyQuickOpenRemoteFileDialog = lazy(() =>
  import('@/components/sftp/QuickOpenRemoteFileDialog').then((m) => ({
    default: m.QuickOpenRemoteFileDialog
  }))
)
const LazyMonitorPane = lazy(() =>
  import('@/components/monitor/MonitorPane').then((m) => ({ default: m.MonitorPane }))
)
const LazyMuxSessionsModal = lazy(() => import('@/components/terminal/MuxSessionsModal'))

const handledMuxAttachedShellIds = new Set<string>()

const EMPTY_PANE_SET: ReadonlySet<string> = new Set()

const SFTP_MIN_PX = 180
const SFTP_MAX_PX = 720
const SFTP_DEFAULT_PX = 260
const SFTP_BOTTOM_MIN_PX = 140
const SFTP_BOTTOM_MAX_PX = 560
const SFTP_BOTTOM_DEFAULT_PX = 240
const MONITOR_DEFAULT_PX = 280
const MONITOR_MIN_PX = 220
const MONITOR_MAX_PX = 680
const RIGHT_EDITOR_MIN_PX = 300
const RIGHT_EDITOR_MAX_PX = 900
const RIGHT_EDITOR_DEFAULT_PX = 480
const EDITOR_TOP_MIN_PX = 140
const EDITOR_BOTTOM_TERM_DEFAULT_PX = 260
const EDITOR_BOTTOM_TERM_MAX_PX = 600
const TERMINAL_MIN_WIDTH_PX = 320
const TERMINAL_DEFAULT_MIN_HEIGHT_PX = 160
const FOCUS_SIDEBAR_MIN_PX = 160
const FOCUS_SIDEBAR_MAX_PX = 420
const FOCUS_SIDEBAR_DEFAULT_PX = 208

type LayoutPrefKey =
  | 'sftpSidebarWidth'
  | 'sftpBottomHeight'
  | 'monitorSidebarWidth'
  | 'editorRightWidth'
  | 'editorBottomTerminalHeight'

function clampPx(val: number | undefined, min: number, max: number, fallback: number): number {
  const num = typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

interface SftpRevealEventDetail {
  sessionId?: string
  path?: string
  openEditor?: boolean
  __replayed?: boolean
}

function hasAnyBlockingModal(): boolean {
  const ui = useUiStore.getState()
  return Boolean(
    ui.settingsModalOpen ||
      ui.editModalOpen ||
      ui.quickConnectOpen ||
      ui.importExportModalOpen ||
      ui.fileEditorTarget ||
      ui.pasteConfirm ||
      ui.dangerousCommandConfirm ||
      ui.quitConfirmOpen ||
      ui.historySearchOpen ||
      ui.commandPaletteOpen ||
      ui.authPromptQueue.length > 0 ||
      useMcpStore.getState().approvalQueue.length > 0
  )
}

function isPlainTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.classList.contains('xterm-helper-textarea') || target.closest('.xterm')) return false
  if (target.closest('.cm-editor')) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

// 按会话维度管理后台 500ms 延迟停采定时器；后台自动停采不修改用户手动暂停标志
const monitorBgStopTimers = new Map<string, ReturnType<typeof setTimeout>>()

function cancelMonitorBgStop(sessionId: string): void {
  const timer = monitorBgStopTimers.get(sessionId)
  if (timer !== undefined) {
    clearTimeout(timer)
    monitorBgStopTimers.delete(sessionId)
  }
}

function scheduleMonitorBgStop(sessionId: string): void {
  if (!sessionId) return
  cancelMonitorBgStop(sessionId)
  const timer = setTimeout(() => {
    monitorBgStopTimers.delete(sessionId)
    const state = useSessionsStore.getState()
    const sess = state.sessionById[sessionId]
    // 会话已关闭销毁或未连接时跳过 StopMonitor，避免控制台出现 400 session not found
    if (!sess || sess.status !== 'connected') return
    const stillActiveVisible =
      state.activeView === 'session' && state.activeSessionId === sessionId
    if (stillActiveVisible) return
    void backendApi.stopMonitor(sessionId).catch(() => {})
  }, 500)
  monitorBgStopTimers.set(sessionId, timer)
}

export interface SessionWorkspaceProps {
  tab: WorkspaceTab
  visible: boolean
}

export const SessionWorkspace = memo(function SessionWorkspace({
  tab,
  visible
}: SessionWorkspaceProps) {
  const leaves = useMemo(() => collectLeafPanes(tab.root), [tab.root])
  const focusedLeaf = useMemo(
    () => findLeafPane(tab.root, tab.focusedPaneId) ?? leaves[0],
    [tab.root, tab.focusedPaneId, leaves]
  )
  const focusedSessionId = focusedLeaf?.sessionId ?? tab.primarySessionId
  const focusedShellId = focusedLeaf?.shellId ?? ''
  const isMultiPane = leaves.length > 1

  const focusedSession = useSessionsStore((s) => s.sessionById[focusedSessionId])
  const sessionById = useSessionsStore((s) => s.sessionById)
  const hostsList = useHostsStore((s) => s.hosts)
  const isPendingSession = isPendingSessionId(focusedSessionId)
  const [focusSidebarFilter, setFocusSidebarFilter] = useState('')
  const focusSidebarInputRef = useRef<HTMLInputElement | null>(null)
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false)
  const [templateName, setTemplateName] = useState('')
  const [savingTemplate, setSavingTemplate] = useState(false)
  const paneState = useSessionsStore((s) => s.panesBySession[focusedSessionId])
  const broadcast = useSessionsStore((s) => s.broadcast)
  const isActiveTab = useSessionsStore((s) => s.activeTabId === tab.tabId)

  const dockMode = useHostsStore((s) => s.prefs.sftpDockMode)
  const showSnippetBar = useHostsStore((s) => s.prefs.showSnippetBar)
  const sftpSidebarWidth = useHostsStore((s) => s.prefs.sftpSidebarWidth)
  const sftpBottomHeight = useHostsStore((s) => s.prefs.sftpBottomHeight)
  const monitorSidebarWidth = useHostsStore((s) => s.prefs.monitorSidebarWidth)
  const focusSidebarWidth = useHostsStore((s) => s.prefs.focusSidebarWidth)
  const editorRightWidth = useHostsStore((s) => s.prefs.editorRightWidth)
  const editorBottomTerminalHeight = useHostsStore((s) => s.prefs.editorBottomTerminalHeight)
  const terminalMinHeight = useHostsStore((s) => s.prefs.terminalMinHeight)
  const editorSplitLayoutPref = useHostsStore((s) => s.prefs.editorSplitLayout)
  const hostMonitorIntervalMs = useHostsStore((s) => {
    const hostId = focusedSession?.hostId
    if (!hostId) return 2000
    const found = s.hosts.find((h) => h.id === hostId)
    return found?.monitorIntervalMs && found.monitorIntervalMs >= 1000
      ? found.monitorIntervalMs
      : 2000
  })

  // 当前会话的内联多标签编辑器状态
  const sessionEditor = useUiStore((s) => s.editorBySession[focusedSessionId])
  const quickOpenOpen = useUiStore((s) => s.quickOpenFileSessionId === focusedSessionId)

  const editorTabsCount = sessionEditor?.tabs.length ?? 0
  const hasEditorTabs = editorTabsCount > 0
  const showInlineEditor = Boolean(sessionEditor?.open && hasEditorTabs)
  const editorMaximized = Boolean(showInlineEditor && sessionEditor?.maximized)
  const rightPaneMode = sessionEditor?.rightPaneMode ?? 'editor'

  // 监控单一调度源：尊重用户在 MonitorPane 的手动暂停态与采样频率覆盖
  const userPausedMonitor = useTelemetryStore((s) =>
    Boolean(s.monitorPausedBySession[focusedSessionId])
  )
  const overrideIntervalMs = useTelemetryStore(
    (s) => s.monitorIntervalOverrideBySession[focusedSessionId]
  )
  const effectiveIntervalMs =
    overrideIntervalMs && overrideIntervalMs >= 1000
      ? overrideIntervalMs
      : hostMonitorIntervalMs

  const isMobile = useIsMobileViewport()
  const [mobilePanel, setMobilePanel] = useState<'terminal' | 'files' | 'editor' | 'monitor'>(
    'terminal'
  )

  // 监测工作区主体宽高，用于计算各分栏与终端的安全最小尺寸
  const workspaceBodyRef = useRef<HTMLDivElement | null>(null)
  const [workspaceWidth, setWorkspaceWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280
  )
  const [workspaceHeight, setWorkspaceHeight] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(240, window.innerHeight - 120) : 640
  )

  useEffect(() => {
    const el = workspaceBodyRef.current
    if (!el) return
    const updateBounds = () => {
      if (el.clientWidth > 0) setWorkspaceWidth(el.clientWidth)
      if (el.clientHeight > 0) setWorkspaceHeight(el.clientHeight)
    }
    updateBounds()
    const ro = new ResizeObserver(updateBounds)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const clampedSftpWidth = clampPx(sftpSidebarWidth, SFTP_MIN_PX, SFTP_MAX_PX, SFTP_DEFAULT_PX)
  const clampedSftpBottomHeight = clampPx(
    sftpBottomHeight,
    SFTP_BOTTOM_MIN_PX,
    SFTP_BOTTOM_MAX_PX,
    SFTP_BOTTOM_DEFAULT_PX
  )
  const clampedMonitorWidth = clampPx(
    monitorSidebarWidth,
    MONITOR_MIN_PX,
    MONITOR_MAX_PX,
    MONITOR_DEFAULT_PX
  )
  const clampedEditorRightWidth = clampPx(
    editorRightWidth,
    RIGHT_EDITOR_MIN_PX,
    RIGHT_EDITOR_MAX_PX,
    RIGHT_EDITOR_DEFAULT_PX
  )
  const clampedEditorBottomTermHeight = clampPx(
    editorBottomTerminalHeight,
    Math.max(120, Math.min(terminalMinHeight || TERMINAL_DEFAULT_MIN_HEIGHT_PX, 360)),
    EDITOR_BOTTOM_TERM_MAX_PX,
    EDITOR_BOTTOM_TERM_DEFAULT_PX
  )
  const desiredTermMinH = Math.max(120, Math.min(terminalMinHeight || TERMINAL_DEFAULT_MIN_HEIGHT_PX, 360))

  const showFiles = paneState?.showFiles ?? true
  const showMonitor = paneState?.showMonitor ?? false
  const [muxModalTarget, setMuxModalTarget] = useState<{
    sessionId: string
    shellId?: string
  } | null>(null)

  useEffect(() => {
    if (!visible) return
    const onOpenMux = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; shellId?: string }>).detail
      const targetSid = detail?.sessionId || focusedSessionId
      if (!targetSid) return
      const belongsHere = leaves.some((l) => l.sessionId === targetSid) || targetSid === focusedSessionId
      if (!belongsHere) return
      setMuxModalTarget({ sessionId: targetSid, shellId: detail?.shellId || focusedShellId })
    }
    window.addEventListener(OPEN_MUX_MODAL_EVENT, onOpenMux)
    return () => window.removeEventListener(OPEN_MUX_MODAL_EVENT, onOpenMux)
  }, [visible, focusedSessionId, focusedShellId, leaves])

  useEffect(() => {
    if (!visible) return
    return onMuxAttached((ev) => {
      if (!ev?.sessionId || !ev.shell?.shellId) return
      if (handledMuxAttachedShellIds.has(ev.shell.shellId)) return
      const curState = useSessionsStore.getState()
      const belongsHere =
        tab.tabId === curState.activeTabId &&
        leaves.some((l) => l.sessionId === ev.sessionId)
      if (!belongsHere) return
      handledMuxAttachedShellIds.add(ev.shell.shellId)

      useSessionsStore.setState((s) => {
        const existing = s.sessionById[ev.sessionId]
        if (!existing) return s
        const hasShell = existing.shells.some((sh) => sh.shellId === ev.shell.shellId)
        const updated = hasShell
          ? existing
          : { ...existing, shells: [...existing.shells, ev.shell] }
        return {
          sessions: s.sessions.map((item) => (item.sessionId === ev.sessionId ? updated : item)),
          sessionById: { ...s.sessionById, [ev.sessionId]: updated },
          activeShellBySession: {
            ...s.activeShellBySession,
            [ev.sessionId]: ev.shell.shellId
          }
        }
      })

      const targetLeaf =
        leaves.find((l) => l.paneId === tab.focusedPaneId && l.sessionId === ev.sessionId) ||
        leaves.find((l) => l.sessionId === ev.sessionId)
      if (targetLeaf) {
        void useSessionsStore
          .getState()
          .splitPane(tab.tabId, targetLeaf.paneId, 'horizontal', {
            sessionId: ev.sessionId,
            shellId: ev.shell.shellId
          })
          .catch(() => {
            // 若分屏数量已满，至少保证该 shell 已在当前窗格或会话上激活
            toast.info(`已附着复用器会话 ${ev.name}`)
          })
      }
    })
  }, [visible, tab.tabId, tab.focusedPaneId, leaves])
  const isFocusSidebarMode = isMultiPane && !isMobile && tab.viewMode === 'focus'

  // 多窗格桌面平铺模式下，每个分屏窗格内置自己独立的文件栏与内联编辑器；专注侧栏模式保留外层共享文件栏
  const usePerPaneFiles = isMultiPane && !isMobile && !isFocusSidebarMode
  const outerShowFiles = !usePerPaneFiles && showFiles

  const filesPanelRef = useRef<PanelImperativeHandle | null>(null)
  const rightPanelRef = useRef<PanelImperativeHandle | null>(null)
  const editorBottomTermRef = useRef<PanelImperativeHandle | null>(null)
  const revealReplayTimersRef = useRef<Set<number>>(new Set())
  const persistTimersRef = useRef<Map<LayoutPrefKey, number>>(new Map())
  const lastPersistedPrefsRef = useRef<Partial<Record<LayoutPrefKey, number>>>({})

  const fitCurrentTabTerminals = useCallback(() => {
    const shellIds = leaves.map((l) => l.shellId)
    requestAnimationFrame(() => {
      fitTerminals(shellIds)
    })
  }, [leaves])

  const focusSidebarResize = useResizableDimension({
    axis: 'horizontal',
    edge: 'end',
    value: focusSidebarWidth || FOCUS_SIDEBAR_DEFAULT_PX,
    defaultValue: FOCUS_SIDEBAR_DEFAULT_PX,
    min: FOCUS_SIDEBAR_MIN_PX,
    max: Math.max(FOCUS_SIDEBAR_MIN_PX, Math.min(FOCUS_SIDEBAR_MAX_PX, workspaceWidth - 360)),
    storageKey: 'arcssh:focus-sidebar-width',
    label: '调整专注模式会话栏宽度',
    onLiveResize: fitCurrentTabTerminals,
    onCommit: (next) => {
      void useHostsStore.getState().updatePrefs({ focusSidebarWidth: next }).catch(() => {})
    }
  })

  // 左右分屏自动回退判定：需保证右侧编辑器 >= 300px 且终端 >= 320px（扣除左侧文件栏与专注侧栏宽）
  const effectiveEditorLayout = useMemo<'top' | 'right'>(() => {
    if (usePerPaneFiles) return 'top'
    if (editorSplitLayoutPref !== 'right') return 'top'
    const sftpUsed = dockMode === 'left' && outerShowFiles ? clampedSftpWidth : 0
    const focusSidebarUsed = isFocusSidebarMode ? focusSidebarResize.size : 0
    const availForCenterAndRight = workspaceWidth - sftpUsed - focusSidebarUsed
    if (availForCenterAndRight < TERMINAL_MIN_WIDTH_PX + RIGHT_EDITOR_MIN_PX) {
      return 'top'
    }
    return 'right'
  }, [
    usePerPaneFiles,
    editorSplitLayoutPref,
    dockMode,
    outerShowFiles,
    clampedSftpWidth,
    isFocusSidebarMode,
    focusSidebarResize.size,
    workspaceWidth
  ])

  // 当编辑器放在右侧时，与监控栏共用右侧面板（多窗格时编辑器归各窗格独立管理）
  const rightHasEditor = !isMobile && !usePerPaneFiles && showInlineEditor && effectiveEditorLayout === 'right'
  const rightHasBoth = rightHasEditor && showMonitor
  const showRightPanel = rightHasEditor || (!isMobile && showMonitor)
  const activeRightView: 'editor' | 'monitor' = rightHasBoth
    ? rightPaneMode
    : rightHasEditor
      ? 'editor'
      : 'monitor'

  const showTopEditor = !isMobile && !usePerPaneFiles && showInlineEditor && effectiveEditorLayout === 'top'

  const effectiveShowFiles = isMobile ? mobilePanel === 'files' : showFiles
  const effectiveShowMonitor = isMobile
    ? mobilePanel === 'monitor'
    : showMonitor && (!rightHasBoth || activeRightView === 'monitor')
  const effectiveShowEditor = isMobile
    ? mobilePanel === 'editor' && hasEditorTabs
    : showInlineEditor && (!rightHasBoth || activeRightView === 'editor')

  // 移动端打开文件时自动切至编辑器视图；所有文件关闭时回终端
  const prevEditorOpenRef = useRef(showInlineEditor)
  useEffect(() => {
    if (!isMobile) {
      prevEditorOpenRef.current = showInlineEditor
      return
    }
    if (!prevEditorOpenRef.current && showInlineEditor) {
      setMobilePanel('editor')
    } else if (!hasEditorTabs && mobilePanel === 'editor') {
      setMobilePanel('terminal')
    }
    prevEditorOpenRef.current = showInlineEditor
  }, [isMobile, showInlineEditor, hasEditorTabs, mobilePanel])

  const broadcastPaneIds = useMemo<ReadonlySet<string>>(() => {
    if (!broadcast.enabled) return EMPTY_PANE_SET
    if (broadcast.mode === 'tab') {
      if (!isActiveTab) return EMPTY_PANE_SET
      return new Set(leaves.map((l) => l.paneId))
    }
    return new Set(broadcast.targetPaneIds)
  }, [broadcast.enabled, broadcast.mode, broadcast.targetPaneIds, isActiveTab, leaves])

  // 计算工作区各个组合下的安全最小与最大像素限制，确保小窗口不发生挤压或报错
  const safeBounds = useMemo(() => {
    const usableW = Math.max(240, workspaceWidth - 16)
    const usableH = Math.max(220, workspaceHeight - 16)

    // 1. 左-中-右三栏安全宽度
    const hasLeft = dockMode === 'left' && outerShowFiles
    const wantLeft = hasLeft ? SFTP_MIN_PX : 0
    const wantCenter = TERMINAL_MIN_WIDTH_PX
    const wantRightBase = rightHasEditor ? RIGHT_EDITOR_MIN_PX : MONITOR_MIN_PX
    const wantRight = showRightPanel ? wantRightBase : 0
    const wantSum = wantLeft + wantCenter + wantRight
    let safeLeftMin = SFTP_MIN_PX
    let safeCenterMin = TERMINAL_MIN_WIDTH_PX
    let safeRightMin = wantRightBase
    if (wantSum > usableW) {
      const ratio = usableW / wantSum
      if (hasLeft) safeLeftMin = Math.max(80, Math.floor(SFTP_MIN_PX * ratio))
      safeCenterMin = Math.max(80, Math.floor(TERMINAL_MIN_WIDTH_PX * ratio))
      if (showRightPanel) safeRightMin = Math.max(80, Math.floor(wantRightBase * ratio))
      const adjustedSum = (hasLeft ? safeLeftMin : 0) + safeCenterMin + (showRightPanel ? safeRightMin : 0)
      if (adjustedSum > usableW) {
        safeCenterMin = Math.max(60, safeCenterMin - (adjustedSum - usableW))
      }
    }
    const safeLeftMax = Math.max(
      safeLeftMin,
      Math.min(SFTP_MAX_PX, usableW - safeCenterMin - (showRightPanel ? safeRightMin : 0))
    )
    const rightMaxCap = rightHasEditor ? RIGHT_EDITOR_MAX_PX : MONITOR_MAX_PX
    const safeRightMax = Math.max(
      safeRightMin,
      Math.min(rightMaxCap, usableW - safeCenterMin - (hasLeft ? safeLeftMin : 0))
    )

    // 2. 多窗格横排（主区 + 右侧监控）
    const [safeMultiMainMin, safeMultiRightMin] = safePairMins(
      usableW,
      TERMINAL_MIN_WIDTH_PX,
      MONITOR_MIN_PX
    )
    const safeMultiRightMax = Math.max(
      safeMultiRightMin,
      Math.min(MONITOR_MAX_PX, usableW - safeMultiMainMin)
    )

    // 3. 底部文件栏（上主区 + 底部文件栏）
    const [safeTopTermMinH, safeBottomSftpMinH] = safePairMins(
      usableH,
      desiredTermMinH,
      SFTP_BOTTOM_MIN_PX
    )
    const safeBottomSftpMaxH = Math.max(
      safeBottomSftpMinH,
      Math.min(SFTP_BOTTOM_MAX_PX, usableH - safeTopTermMinH)
    )

    // 4. 顶部编辑器 + 下方终端
    const bottomDockUsed = dockMode === 'bottom' && outerShowFiles ? clampedSftpBottomHeight : 0
    const centerAvailH = Math.max(200, usableH - bottomDockUsed)
    const [safeEditorTopMinH, safeBottomEditorTermMinH] = safePairMins(
      centerAvailH,
      EDITOR_TOP_MIN_PX,
      desiredTermMinH
    )
    const safeBottomEditorTermMaxH = Math.max(
      safeBottomEditorTermMinH,
      Math.min(EDITOR_BOTTOM_TERM_MAX_PX, centerAvailH - safeEditorTopMinH)
    )

    return {
      safeLeftMin,
      safeLeftMax,
      safeCenterMin,
      safeRightMin,
      safeRightMax,
      safeMultiMainMin,
      safeMultiRightMin,
      safeMultiRightMax,
      safeTopTermMinH,
      safeBottomSftpMinH,
      safeBottomSftpMaxH,
      safeEditorTopMinH,
      safeBottomEditorTermMinH,
      safeBottomEditorTermMaxH
    }
  }, [
    workspaceWidth,
    workspaceHeight,
    dockMode,
    outerShowFiles,
    showRightPanel,
    rightHasEditor,
    desiredTermMinH,
    clampedSftpBottomHeight
  ])

  // 持久化拖拽尺寸（按键名独立防抖 350ms）
  const schedulePersistPref = useCallback(
    (key: LayoutPrefKey, px: number, min: number, max: number) => {
      const rounded = Math.round(px)
      if (!Number.isFinite(rounded) || rounded < min || rounded > max) return
      const timers = persistTimersRef.current
      const oldTimer = timers.get(key)
      if (oldTimer !== undefined) window.clearTimeout(oldTimer)
      const timer = window.setTimeout(() => {
        timers.delete(key)
        const curPref = useHostsStore.getState().prefs[key]
        if (typeof curPref !== 'number' || Math.abs(curPref - rounded) >= 4) {
          lastPersistedPrefsRef.current[key] = rounded
          void useHostsStore.getState().updatePrefs({ [key]: rounded }).catch(() => {})
        }
      }, 350)
      timers.set(key, timer)
    },
    []
  )

  useEffect(() => {
    const timers = persistTimersRef.current
    return () => {
      timers.forEach((t) => window.clearTimeout(t))
      timers.clear()
    }
  }, [])

  // 监听终端路径点击 / 选区定位派发的 arcssh:sftp-reveal
  useEffect(() => {
    const onSftpReveal = (rawEvent: Event) => {
      if (!visible) return
      const detail = (rawEvent as CustomEvent<SftpRevealEventDetail>).detail
      if (!detail || detail.__replayed || !detail.path) return

      const targetSessionId = detail.sessionId || focusedSessionId
      if (!targetSessionId) return

      const matchedLeaf = leaves.find((l) => l.sessionId === targetSessionId)
      if (!matchedLeaf && targetSessionId !== focusedSessionId) return

      let needReplay = false

      if (matchedLeaf && matchedLeaf.paneId !== tab.focusedPaneId) {
        useSessionsStore.getState().focusPane(tab.tabId, matchedLeaf.paneId)
        needReplay = true
      }

      if (isMobile) {
        if (mobilePanel !== 'files' && !detail.openEditor) {
          setMobilePanel('files')
          needReplay = true
        }
      } else {
        const currentPane = useSessionsStore.getState().panesBySession[targetSessionId]
        const filesCurrentlyOpen = currentPane?.showFiles ?? true
        if (!filesCurrentlyOpen) {
          useSessionsStore.getState().setPaneVisibility(targetSessionId, 'showFiles', true)
          needReplay = true
        }
      }

      if (needReplay) {
        const timerId = window.setTimeout(() => {
          revealReplayTimersRef.current.delete(timerId)
          window.dispatchEvent(
            new CustomEvent<SftpRevealEventDetail>('arcssh:sftp-reveal', {
              detail: {
                sessionId: targetSessionId,
                path: detail.path,
                openEditor: detail.openEditor,
                __replayed: true
              }
            })
          )
        }, 60)
        revealReplayTimersRef.current.add(timerId)
      }
    }

    window.addEventListener('arcssh:sftp-reveal', onSftpReveal)
    return () => {
      window.removeEventListener('arcssh:sftp-reveal', onSftpReveal)
      for (const id of revealReplayTimersRef.current) {
        window.clearTimeout(id)
      }
      revealReplayTimersRef.current.clear()
    }
  }, [visible, focusedSessionId, isMobile, leaves, mobilePanel, tab.focusedPaneId, tab.tabId])

  // 统一工作区快捷键（完全对齐 keybindings.ts 注册表；终端内绝不拦截单 Ctrl+P 保护 bash 翻历史）
  useEffect(() => {
    if (!visible || !focusedSessionId) return

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || hasAnyBlockingModal()) return
      if (isPlainTextInput(e.target)) return

      const bindings = resolveKeybindings(useHostsStore.getState().prefs.keybindings)

      // 编辑器与终端切换焦点（默认 Mod+`）
      if (matchShortcut(e, bindings['workspace.toggleEditorFocus'])) {
        e.preventDefault()
        e.stopPropagation()
        const activeEl = document.activeElement
        const inEditor = Boolean(activeEl && activeEl.closest('[data-inline-editor-session]'))
        if (inEditor) {
          if (focusedShellId) focusTerminal(focusedShellId)
          return
        }
        const edState = useUiStore.getState().editorBySession[focusedSessionId]
        if (!edState || edState.tabs.length === 0) {
          const quickKey = formatShortcutDisplay(bindings['workspace.quickOpenFile'])
          toast.info(
            quickKey !== '未绑定'
              ? `暂无已打开的文件，按 ${quickKey} 可快速打开远端文件`
              : '暂无已打开的文件，可在左侧文件树单击打开'
          )
          return
        }
        if (!edState.open) {
          useUiStore.getState().setEditorPanelOpen(focusedSessionId, true)
        } else {
          useUiStore.getState().setEditorRightPaneMode(focusedSessionId, 'editor')
        }
        requestAnimationFrame(() => {
          window.dispatchEvent(
            new CustomEvent(FOCUS_EDITOR_EVENT, { detail: { sessionId: focusedSessionId } })
          )
        })
        return
      }

      // 快速打开远端文件：
      // 1) 注册表快捷键（默认 Ctrl+Shift+O / Cmd+Shift+O）全工作区安全生效（全屏 TUI 备用屏放行）；
      // 2) Ctrl+P / Cmd+P 仅在焦点位于内联编辑器或文件树内时响应，焦点在终端内绝不拦截！
      const matchedQuickOpen = matchShortcut(e, bindings['workspace.quickOpenFile'])
      const mac = isMacOS()
      const modOnly = mac
        ? e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
        : e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey
      const isCtrlPInEditorOrFiles =
        modOnly &&
        (e.code === 'KeyP' || e.key.toLowerCase() === 'p') &&
        (() => {
          const el =
            (e.target instanceof HTMLElement ? e.target : null) ??
            (document.activeElement instanceof HTMLElement ? document.activeElement : null)
          if (!el) return false
          if (el.closest('.xterm')) return false
          return Boolean(
            el.closest('[data-inline-editor-session]') ||
              el.closest('.cm-editor') ||
              el.closest('[data-sftp-drop-session]')
          )
        })()

      if (matchedQuickOpen || isCtrlPInEditorOrFiles) {
        const activeEl = document.activeElement
        const inAltBufferTerm = Boolean(
          activeEl && activeEl.closest('[data-terminal-alt-buffer="true"]')
        )
        if (inAltBufferTerm) return

        e.preventDefault()
        e.stopPropagation()
        useUiStore.getState().openQuickOpenFile(focusedSessionId)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [visible, focusedSessionId, focusedShellId])

  // 同步外层文件栏折叠/展开态与外部尺寸更新（仅单窗格使用外层文件栏；多窗格由 SplitPaneTree 各自独立管理）
  useEffect(() => {
    const panel = filesPanelRef.current
    if (!panel) return
    if (outerShowFiles && panel.isCollapsed()) {
      panel.resize(dockMode === 'left' ? clampedSftpWidth : clampedSftpBottomHeight)
    } else if (!outerShowFiles && !panel.isCollapsed()) {
      panel.collapse()
    }
    if (visible) fitCurrentTabTerminals()
  }, [outerShowFiles, dockMode, clampedSftpWidth, clampedSftpBottomHeight, visible, fitCurrentTabTerminals])

  // 外部设置页调整 sftpSidebarWidth / sftpBottomHeight 时同步生效到面板
  useEffect(() => {
    const panel = filesPanelRef.current
    if (!panel || !outerShowFiles || panel.isCollapsed()) return
    if (dockMode === 'left') {
      const last = lastPersistedPrefsRef.current.sftpSidebarWidth
      if (last !== undefined && Math.abs(last - clampedSftpWidth) < 4) return
      panel.resize(Math.max(safeBounds.safeLeftMin, Math.min(safeBounds.safeLeftMax, clampedSftpWidth)))
    } else {
      const last = lastPersistedPrefsRef.current.sftpBottomHeight
      if (last !== undefined && Math.abs(last - clampedSftpBottomHeight) < 4) return
      panel.resize(
        Math.max(safeBounds.safeBottomSftpMinH, Math.min(safeBounds.safeBottomSftpMaxH, clampedSftpBottomHeight))
      )
    }
    if (visible) fitCurrentTabTerminals()
  }, [
    dockMode,
    outerShowFiles,
    clampedSftpWidth,
    clampedSftpBottomHeight,
    safeBounds.safeLeftMin,
    safeBounds.safeLeftMax,
    safeBounds.safeBottomSftpMinH,
    safeBounds.safeBottomSftpMaxH,
    visible,
    fitCurrentTabTerminals
  ])

  // 同步右侧面板（监控 / 左右分屏编辑器）折叠/展开态
  useEffect(() => {
    const panel = rightPanelRef.current
    if (!panel) return
    if (showRightPanel && panel.isCollapsed()) {
      panel.resize(rightHasEditor ? clampedEditorRightWidth : clampedMonitorWidth)
    } else if (!showRightPanel && !panel.isCollapsed()) {
      panel.collapse()
    }
    if (visible) fitCurrentTabTerminals()
  }, [
    showRightPanel,
    rightHasEditor,
    clampedEditorRightWidth,
    clampedMonitorWidth,
    visible,
    fitCurrentTabTerminals
  ])

  // 外部设置页调整 monitorSidebarWidth / editorRightWidth 时同步生效到面板
  useEffect(() => {
    const panel = rightPanelRef.current
    if (!panel || !showRightPanel || panel.isCollapsed()) return
    const key: LayoutPrefKey = rightHasEditor ? 'editorRightWidth' : 'monitorSidebarWidth'
    const target = rightHasEditor ? clampedEditorRightWidth : clampedMonitorWidth
    const last = lastPersistedPrefsRef.current[key]
    if (last !== undefined && Math.abs(last - target) < 4) return
    if (usePerPaneFiles) {
      panel.resize(Math.max(safeBounds.safeMultiRightMin, Math.min(safeBounds.safeMultiRightMax, target)))
    } else {
      panel.resize(Math.max(safeBounds.safeRightMin, Math.min(safeBounds.safeRightMax, target)))
    }
    if (visible) fitCurrentTabTerminals()
  }, [
    showRightPanel,
    rightHasEditor,
    usePerPaneFiles,
    clampedEditorRightWidth,
    clampedMonitorWidth,
    safeBounds.safeMultiRightMin,
    safeBounds.safeMultiRightMax,
    safeBounds.safeRightMin,
    safeBounds.safeRightMax,
    visible,
    fitCurrentTabTerminals
  ])

  // 外部设置页调整 editorBottomTerminalHeight 时同步生效到分栏下方终端
  useEffect(() => {
    const panel = editorBottomTermRef.current
    if (!panel || !showTopEditor || editorMaximized) return
    const last = lastPersistedPrefsRef.current.editorBottomTerminalHeight
    if (last !== undefined && Math.abs(last - clampedEditorBottomTermHeight) < 4) return
    panel.resize(
      Math.max(
        safeBounds.safeBottomEditorTermMinH,
        Math.min(safeBounds.safeBottomEditorTermMaxH, clampedEditorBottomTermHeight)
      )
    )
    if (visible) fitCurrentTabTerminals()
  }, [
    showTopEditor,
    editorMaximized,
    clampedEditorBottomTermHeight,
    safeBounds.safeBottomEditorTermMinH,
    safeBounds.safeBottomEditorTermMaxH,
    visible,
    fitCurrentTabTerminals
  ])

  // 编辑器显隐/放大/布局变更时重算终端尺寸
  useEffect(() => {
    if (!visible) return
    fitCurrentTabTerminals()
  }, [visible, showTopEditor, rightHasEditor, editorMaximized, fitCurrentTabTerminals])

  // 单一监控采集调度
  useEffect(() => {
    const sid = focusedSessionId
    if (!sid) return
    const isConnected = focusedSession?.status === 'connected'

    if (userPausedMonitor) {
      cancelMonitorBgStop(sid)
      if (isConnected) {
        void backendApi.stopMonitor(sid).catch(() => {})
      }
      return
    }

    if (visible && isConnected) {
      cancelMonitorBgStop(sid)
      void backendApi.setMonitorMode(sid, effectiveIntervalMs, effectiveShowMonitor).catch(() => {})
    } else if (!visible && isConnected) {
      scheduleMonitorBgStop(sid)
    }

    return () => {
      const stillSess = useSessionsStore.getState().sessionById[sid]
      if (stillSess && stillSess.status === 'connected') {
        scheduleMonitorBgStop(sid)
      }
    }
  }, [
    visible,
    focusedSessionId,
    focusedSession?.status,
    effectiveShowMonitor,
    effectiveIntervalMs,
    userPausedMonitor
  ])

  const syncFilesCollapsed = useCallback(
    (collapsed: boolean, sizePx?: number, shouldPersist = false) => {
      useSessionsStore.getState().setPaneVisibility(focusedSessionId, 'showFiles', !collapsed)
      if (!collapsed && shouldPersist && typeof sizePx === 'number') {
        if (dockMode === 'left') {
          schedulePersistPref('sftpSidebarWidth', sizePx, SFTP_MIN_PX, SFTP_MAX_PX)
        } else {
          schedulePersistPref('sftpBottomHeight', sizePx, SFTP_BOTTOM_MIN_PX, SFTP_BOTTOM_MAX_PX)
        }
      }
    },
    [focusedSessionId, dockMode, schedulePersistPref]
  )

  const syncRightCollapsed = useCallback(
    (collapsed: boolean, widthPx?: number, shouldPersist = false) => {
      if (collapsed) {
        if (rightHasEditor) {
          useUiStore.getState().setEditorPanelOpen(focusedSessionId, false)
        }
        if (showMonitor) {
          useSessionsStore.getState().setPaneVisibility(focusedSessionId, 'showMonitor', false)
        }
        return
      }
      if (shouldPersist && typeof widthPx === 'number') {
        if (rightHasEditor) {
          schedulePersistPref('editorRightWidth', widthPx, RIGHT_EDITOR_MIN_PX, RIGHT_EDITOR_MAX_PX)
        } else {
          schedulePersistPref('monitorSidebarWidth', widthPx, MONITOR_MIN_PX, MONITOR_MAX_PX)
        }
      }
    },
    [focusedSessionId, rightHasEditor, showMonitor, schedulePersistPref]
  )

  const handleToggleFiles = useCallback(() => {
    if (isMobile) {
      setMobilePanel((cur) => {
        const next = cur === 'files' ? 'terminal' : 'files'
        if (next === 'terminal') fitCurrentTabTerminals()
        return next
      })
      return
    }
    useSessionsStore.getState().togglePane(focusedSessionId, 'showFiles')
  }, [focusedSessionId, isMobile, fitCurrentTabTerminals])

  const handleToggleEditor = useCallback(() => {
    if (!hasEditorTabs) return
    if (isMobile) {
      setMobilePanel((cur) => {
        const next = cur === 'editor' ? 'terminal' : 'editor'
        if (next === 'terminal') fitCurrentTabTerminals()
        return next
      })
      return
    }
    if (rightHasBoth && activeRightView !== 'editor') {
      useUiStore.getState().setEditorRightPaneMode(focusedSessionId, 'editor')
      return
    }
    useUiStore.getState().toggleEditorPanel(focusedSessionId)
  }, [focusedSessionId, hasEditorTabs, isMobile, rightHasBoth, activeRightView, fitCurrentTabTerminals])

  const handleToggleMonitor = useCallback(() => {
    if (isMobile) {
      setMobilePanel((cur) => {
        const next = cur === 'monitor' ? 'terminal' : 'monitor'
        if (next === 'terminal') fitCurrentTabTerminals()
        return next
      })
      return
    }
    if (rightHasEditor && !showMonitor) {
      useSessionsStore.getState().setPaneVisibility(focusedSessionId, 'showMonitor', true)
      useUiStore.getState().setEditorRightPaneMode(focusedSessionId, 'monitor')
      return
    }
    if (rightHasBoth && activeRightView !== 'monitor') {
      useUiStore.getState().setEditorRightPaneMode(focusedSessionId, 'monitor')
      return
    }
    useSessionsStore.getState().togglePane(focusedSessionId, 'showMonitor')
  }, [
    focusedSessionId,
    isMobile,
    rightHasEditor,
    rightHasBoth,
    showMonitor,
    activeRightView,
    fitCurrentTabTerminals
  ])

  const handleCloseMonitor = useCallback(() => {
    if (isMobile) {
      setMobilePanel('terminal')
      fitCurrentTabTerminals()
      return
    }
    useSessionsStore.getState().setPaneVisibility(focusedSessionId, 'showMonitor', false)
  }, [focusedSessionId, isMobile, fitCurrentTabTerminals])

  const handleToggleDock = useCallback(() => {
    const nextDock = dockMode === 'left' ? 'bottom' : 'left'
    void useHostsStore.getState().updatePrefs({ sftpDockMode: nextDock })
  }, [dockMode])

  const filteredFocusLeaves = useMemo(() => {
    const q = focusSidebarFilter.trim().toLowerCase()
    if (!q) return leaves
    return leaves.filter((leaf) => {
      const sess = sessionById[leaf.sessionId]
      const hay = `${sess?.hostName || ''} ${sess?.host || ''} ${sess?.localShell || ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [leaves, focusSidebarFilter, sessionById])

  const prodHostIdSet = useMemo(
    () => new Set(hostsList.filter((h) => h.isProduction).map((h) => h.id)),
    [hostsList]
  )

  const handleOpenSaveTemplateDialog = useCallback(() => {
    setTemplateName(tab.title || '运维集群工作区')
    setTemplateDialogOpen(true)
  }, [tab.title])

  const handleConfirmSaveTemplate = useCallback(async () => {
    const trimmed = templateName.trim()
    if (!trimmed) {
      toast.error('请输入工作区模板名称')
      return
    }
    setSavingTemplate(true)
    try {
      await useSessionsStore.getState().saveCurrentTabAsTemplate(tab.tabId, trimmed)
      toast.success(`已保存工作区模板「${trimmed}」`)
      setTemplateDialogOpen(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingTemplate(false)
    }
  }, [tab.tabId, templateName])

  // Ctrl/Cmd+Shift+T 快捷键：像浏览器一样一键恢复刚关闭的标签或整个工作区
  useEffect(() => {
    if (!visible) return
    const onReopenKey = (ev: KeyboardEvent) => {
      const mod = isMacOS() ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey
      if (!mod || !ev.shiftKey || ev.altKey || ev.key.toLowerCase() !== 't') return
      if (hasAnyBlockingModal() || isPlainTextInput(ev.target)) return
      ev.preventDefault()
      ev.stopPropagation()
      void useSessionsStore
        .getState()
        .reopenLastClosedTab()
        .then((ok) => {
          if (ok) toast.success('已恢复刚关闭的会话标签')
          else toast.info('没有可恢复的已关闭标签')
        })
    }
    window.addEventListener('keydown', onReopenKey, true)
    return () => window.removeEventListener('keydown', onReopenKey, true)
  }, [visible])

  const terminalStack = (
    <div className="flex h-full w-full flex-col overflow-hidden bg-terminal">
      <div className="min-h-0 flex-1 overflow-hidden">
        {isFocusSidebarMode && focusedLeaf ? (
          <div className="flex h-full w-full overflow-hidden">
            {/* 专注侧栏模式：左侧紧凑多机列表，右侧 100% 全屏聚焦终端（共用保活挂点零重连） */}
            <aside
              style={{ width: `${focusSidebarResize.size}px` }}
              className="flex shrink-0 flex-col bg-surface-1"
            >
              <div className="flex items-center justify-between gap-1 border-b border-line-subtle px-2.5 py-1.5">
                <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                  工作区主机 ({leaves.length})
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="shrink-0"
                    title="保存为工作区模板"
                    aria-label="保存为工作区模板"
                    onClick={handleOpenSaveTemplateDialog}
                  >
                    <Save className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="shrink-0"
                    title="切换回分屏平铺视图"
                    aria-label="切换回分屏平铺视图"
                    onClick={() => useSessionsStore.getState().setTabViewMode(tab.tabId, 'split')}
                  >
                    <Columns2 className="size-3.5" />
                  </Button>
                </div>
              </div>
              <div className="border-b border-line-subtle px-2 py-1.5">
                <div className="relative flex items-center">
                  <Search className="pointer-events-none absolute left-2 size-3 text-subtle-foreground" />
                  <input
                    ref={focusSidebarInputRef}
                    type="text"
                    value={focusSidebarFilter}
                    onChange={(e) => setFocusSidebarFilter(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && focusSidebarFilter) {
                        e.preventDefault()
                        e.stopPropagation()
                        setFocusSidebarFilter('')
                      }
                    }}
                    placeholder="过滤主机..."
                    className="h-6 w-full rounded border border-line-subtle bg-surface-2 pl-6 pr-6 text-xs text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
                  />
                  {focusSidebarFilter && (
                    <button
                      type="button"
                      title="清空过滤"
                      aria-label="清空过滤"
                      onClick={() => {
                        setFocusSidebarFilter('')
                        focusSidebarInputRef.current?.focus()
                      }}
                      className="absolute right-1 inline-flex size-4 items-center justify-center rounded text-subtle-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </div>
              </div>
              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
                {filteredFocusLeaves.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-1.5 px-2 py-8 text-center text-xs text-muted-foreground">
                    <span>无匹配主机</span>
                  </div>
                ) : (
                  filteredFocusLeaves.map((leaf) => {
                    const sess = sessionById[leaf.sessionId]
                    const active = leaf.paneId === focusedLeaf.paneId
                    const isProd = Boolean(sess?.hostId && prodHostIdSet.has(sess.hostId))
                    const inBc = broadcastPaneIds.has(leaf.paneId)
                    const dotClass =
                      sess?.status === 'connected'
                        ? 'bg-success'
                        : sess?.status === 'connecting'
                          ? 'bg-warning'
                          : 'bg-danger'
                    return (
                      <div
                        key={leaf.paneId}
                        onClick={() => useSessionsStore.getState().focusPane(tab.tabId, leaf.paneId)}
                        className={cn(
                          'group flex cursor-pointer items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-xs transition-colors',
                          active
                            ? 'bg-selected font-medium text-foreground'
                            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                        )}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span className={cn('size-1.5 shrink-0 rounded-full', dotClass)} />
                          {sess?.isLocal && <Terminal className="size-3 shrink-0" />}
                          <span className="truncate">
                            {sess?.hostName || sess?.host || '终端'}
                          </span>
                          {isProd && (
                            <span className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1 text-[10px] text-danger">
                              生产
                            </span>
                          )}
                          {inBc && <Radio className="size-3 shrink-0 text-warning" />}
                        </div>
                        <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                          <button
                            type="button"
                            title="剥离为独立标签"
                            aria-label="剥离为独立标签"
                            onClick={(e) => {
                              e.stopPropagation()
                              useSessionsStore.getState().detachPaneToTab(tab.tabId, leaf.paneId)
                            }}
                            className="rounded p-0.5 hover:bg-surface-3 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                          >
                            <ExternalLink className="size-3" />
                          </button>
                          <button
                            type="button"
                            title="关闭窗格"
                            aria-label="关闭窗格"
                            onClick={(e) => {
                              e.stopPropagation()
                              void useSessionsStore.getState().closePane(tab.tabId, leaf.paneId)
                            }}
                            className="rounded p-0.5 hover:bg-surface-3 hover:text-danger focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                          >
                            <X className="size-3" />
                          </button>
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
            </aside>
            <div {...focusSidebarResize.handleProps} className="arc-split-handle-v" />
            <div className="min-w-0 flex-1 overflow-hidden">
              <TerminalPaneSlot
                paneId={focusedLeaf.paneId}
                sessionId={focusedLeaf.sessionId}
                shellId={focusedLeaf.shellId}
                visible={visible}
                focused={visible}
                inBroadcast={broadcastPaneIds.has(focusedLeaf.paneId)}
                isMultiPane={false}
                isMaximized={false}
              />
            </div>
          </div>
        ) : (
          <SplitPaneTree
            tabId={tab.tabId}
            node={tab.root}
            focusedPaneId={tab.focusedPaneId}
            maximizedPaneId={tab.maximizedPaneId}
            tabVisible={visible}
            isMultiPane={isMultiPane}
            broadcastPaneIds={broadcastPaneIds}
          />
        )}
      </div>
      {showSnippetBar && focusedSessionId && focusedShellId && (
        <PinnedSnippetBar
          sessionId={focusedSessionId}
          shellId={focusedShellId}
          visible={visible}
        />
      )}
      <BroadcastBar tabId={tab.tabId} />
    </div>
  )

  // 中间列：上下分屏模式下上方挂载内联编辑器，下方终端（遵循设置终端默认高与最小高兜底）
  const centerColumn =
    showTopEditor && !editorMaximized ? (
      <Group
        key={`center-split-${focusedSessionId}`}
        orientation="vertical"
        onLayoutChanged={fitCurrentTabTerminals}
        className="h-full w-full"
      >
        <Panel id="inline-editor-top" minSize={safeBounds.safeEditorTopMinH}>
          <Suspense fallback={null}>
            <LazyInlineFileEditorPane sessionId={focusedSessionId} shellId={focusedShellId} />
          </Suspense>
        </Panel>
        <Separator className="arc-split-handle-h" />
        <Panel
          id="terminal-bottom"
          panelRef={editorBottomTermRef}
          defaultSize={clampedEditorBottomTermHeight}
          minSize={safeBounds.safeBottomEditorTermMinH}
          maxSize={safeBounds.safeBottomEditorTermMaxH}
          onResize={(size, _id, prevSize) => {
            if (prevSize && prevSize.inPixels > 0 && size.inPixels > 0) {
              schedulePersistPref(
                'editorBottomTerminalHeight',
                size.inPixels,
                safeBounds.safeBottomEditorTermMinH,
                EDITOR_BOTTOM_TERM_MAX_PX
              )
            }
          }}
        >
          {terminalStack}
        </Panel>
      </Group>
    ) : (
      terminalStack
    )

  // 右侧栏内容：支持纯监控、纯编辑器、或「编辑器 / 监控」分段切换
  const rightPaneSegmentTabs = rightHasBoth ? (
    <SegmentedTabs<'editor' | 'monitor'>
      size="xs"
      value={activeRightView}
      onChange={(next) => useUiStore.getState().setEditorRightPaneMode(focusedSessionId, next)}
      items={[
        { value: 'editor', label: '编辑器', icon: FileCode2, count: editorTabsCount },
        { value: 'monitor', label: '监控', icon: Activity }
      ]}
    />
  ) : null

  const rightPanelContent = !showRightPanel ? null : activeRightView === 'editor' &&
    rightHasEditor ? (
    <div className="flex h-full w-full flex-col overflow-hidden border-l border-line-subtle bg-surface-2">
      <Suspense fallback={null}>
        <LazyInlineFileEditorPane
          sessionId={focusedSessionId}
          shellId={focusedShellId}
          headerPrefix={rightPaneSegmentTabs}
        />
      </Suspense>
    </div>
  ) : (
    <div className="flex h-full w-full flex-col overflow-hidden border-l border-line-subtle bg-surface-1">
      {rightHasBoth && (
        <div className="flex h-8 shrink-0 items-center justify-between border-b border-line-subtle bg-surface-1 px-2">
          {rightPaneSegmentTabs}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        {!isPendingSession && (
          <Suspense fallback={null}>
            <LazyMonitorPane
              sessionId={focusedSessionId}
              visible={visible && effectiveShowMonitor}
              intervalMs={effectiveIntervalMs}
              onClose={handleCloseMonitor}
            />
          </Suspense>
        )}
      </div>
    </div>
  )

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-surface-0">
      <div ref={workspaceBodyRef} className="relative min-h-0 flex-1 overflow-hidden">
        {isMobile ? (
          <div className="relative h-full w-full overflow-hidden">
            {/* 移动端默认全屏专注终端，保持挂载零断连 */}
            <div className="h-full w-full">{terminalStack}</div>

            {mobilePanel !== 'terminal' && (
              <div className="absolute inset-0 z-20 flex flex-col bg-surface-2">
                <div className="grid h-10 shrink-0 grid-cols-[1fr_auto_1fr] items-center border-b border-line-subtle bg-surface-1 px-2">
                  <div className="flex items-center">
                    <Button
                      variant="ghost"
                      size="md"
                      onClick={() => {
                        setMobilePanel('terminal')
                        fitCurrentTabTerminals()
                      }}
                    >
                      <ArrowLeft className="size-4" />
                      <span>返回终端</span>
                    </Button>
                  </div>
                  <span className="text-base font-medium text-foreground">
                    {mobilePanel === 'files'
                      ? '文件管理'
                      : mobilePanel === 'editor'
                        ? '编辑文件'
                        : '实时监控'}
                  </span>
                  <div />
                </div>

                <div className="min-h-0 flex-1 overflow-hidden">
                  {mobilePanel === 'files' ? (
                    <SftpPane
                      sessionId={focusedSessionId}
                      shellId={focusedShellId}
                      dockMode="left"
                      visible={visible && mobilePanel === 'files' && !isPendingSession}
                    />
                  ) : mobilePanel === 'editor' ? (
                    <Suspense fallback={null}>
                      <LazyInlineFileEditorPane
                        sessionId={focusedSessionId}
                        shellId={focusedShellId}
                      />
                    </Suspense>
                  ) : (
                    !isPendingSession && (
                      <Suspense fallback={null}>
                        <LazyMonitorPane
                          sessionId={focusedSessionId}
                          visible={visible && mobilePanel === 'monitor'}
                          intervalMs={effectiveIntervalMs}
                          onClose={handleCloseMonitor}
                        />
                      </Suspense>
                    )
                  )}
                </div>
              </div>
            )}
          </div>
        ) : usePerPaneFiles ? (
          /* 多窗格双栏模式：左右各栏自带独立 SftpPane，不共享外层单一文件栏，直接支持跨栏拖拽互传 */
          <Group
            key="multi-pane-workspace"
            orientation="horizontal"
            onLayoutChanged={fitCurrentTabTerminals}
            className="h-full w-full"
          >
            <Panel id="multi-pane-main" minSize={safeBounds.safeMultiMainMin}>
              {terminalStack}
            </Panel>

            <Separator
              disabled={!showRightPanel}
              className={showRightPanel ? 'arc-split-handle-v' : 'w-0 overflow-hidden'}
            />

            <Panel
              id="multi-pane-right"
              panelRef={rightPanelRef}
              defaultSize={!showRightPanel ? 0 : clampedMonitorWidth}
              minSize={safeBounds.safeMultiRightMin}
              maxSize={safeBounds.safeMultiRightMax}
              collapsible
              collapsedSize={0}
              onResize={(size, _id, prevSize) =>
                syncRightCollapsed(
                  size.asPercentage === 0,
                  size.inPixels,
                  Boolean(prevSize && prevSize.asPercentage > 0 && size.asPercentage > 0)
                )
              }
            >
              {rightPanelContent}
            </Panel>
          </Group>
        ) : dockMode === 'left' ? (
          <Group
            key={`dock-left-${rightHasEditor ? 'ed-right' : 'ed-top'}`}
            orientation="horizontal"
            onLayoutChanged={fitCurrentTabTerminals}
            className="h-full w-full"
          >
            <Panel
              id="sftp-left"
              panelRef={filesPanelRef}
              defaultSize={outerShowFiles ? clampedSftpWidth : 0}
              minSize={safeBounds.safeLeftMin}
              maxSize={safeBounds.safeLeftMax}
              collapsible
              collapsedSize={0}
              onResize={(size, _id, prevSize) =>
                syncFilesCollapsed(
                  size.asPercentage === 0,
                  size.inPixels,
                  Boolean(prevSize && prevSize.asPercentage > 0 && size.asPercentage > 0)
                )
              }
            >
              <div className="h-full w-full border-r border-line-subtle">
                <SftpPane
                  sessionId={focusedSessionId}
                  shellId={focusedShellId}
                  dockMode="left"
                  onToggleDock={handleToggleDock}
                  visible={visible && outerShowFiles && !isPendingSession}
                />
              </div>
            </Panel>

            <Separator
              disabled={!outerShowFiles}
              className={outerShowFiles ? 'arc-split-handle-v' : 'w-0 overflow-hidden'}
            />

            <Panel id="terminal-main" minSize={safeBounds.safeCenterMin}>
              {centerColumn}
            </Panel>

            <Separator
              disabled={!showRightPanel}
              className={showRightPanel ? 'arc-split-handle-v' : 'w-0 overflow-hidden'}
            />

            <Panel
              id="right-drawer"
              panelRef={rightPanelRef}
              defaultSize={
                !showRightPanel
                  ? 0
                  : rightHasEditor
                    ? clampedEditorRightWidth
                    : clampedMonitorWidth
              }
              minSize={safeBounds.safeRightMin}
              maxSize={safeBounds.safeRightMax}
              collapsible
              collapsedSize={0}
              onResize={(size, _id, prevSize) =>
                syncRightCollapsed(
                  size.asPercentage === 0,
                  size.inPixels,
                  Boolean(prevSize && prevSize.asPercentage > 0 && size.asPercentage > 0)
                )
              }
            >
              {rightPanelContent}
            </Panel>
          </Group>
        ) : (
          <Group
            key={`dock-bottom-${rightHasEditor ? 'ed-right' : 'ed-top'}`}
            orientation="horizontal"
            onLayoutChanged={fitCurrentTabTerminals}
            className="h-full w-full"
          >
            <Panel id="main-column" minSize={safeBounds.safeCenterMin}>
              <Group
                orientation="vertical"
                onLayoutChanged={fitCurrentTabTerminals}
                className="h-full w-full"
              >
                <Panel id="terminal-top" minSize={safeBounds.safeTopTermMinH}>
                  {centerColumn}
                </Panel>

                <Separator
                  disabled={!showFiles}
                  className={showFiles ? 'arc-split-handle-h' : 'h-0 overflow-hidden'}
                />

                <Panel
                  id="sftp-bottom"
                  panelRef={filesPanelRef}
                  defaultSize={showFiles ? clampedSftpBottomHeight : 0}
                  minSize={safeBounds.safeBottomSftpMinH}
                  maxSize={safeBounds.safeBottomSftpMaxH}
                  collapsible
                  collapsedSize={0}
                  onResize={(size, _id, prevSize) =>
                    syncFilesCollapsed(
                      size.asPercentage === 0,
                      size.inPixels,
                      Boolean(prevSize && prevSize.asPercentage > 0 && size.asPercentage > 0)
                    )
                  }
                >
                  <div className="h-full w-full border-t border-line-subtle">
                    <SftpPane
                      sessionId={focusedSessionId}
                      shellId={focusedShellId}
                      dockMode="bottom"
                      onToggleDock={handleToggleDock}
                      visible={visible && showFiles && !isPendingSession}
                    />
                  </div>
                </Panel>
              </Group>
            </Panel>

            <Separator
              disabled={!showRightPanel}
              className={showRightPanel ? 'arc-split-handle-v' : 'w-0 overflow-hidden'}
            />

            <Panel
              id="right-drawer-bottom-dock"
              panelRef={rightPanelRef}
              defaultSize={
                !showRightPanel
                  ? 0
                  : rightHasEditor
                    ? clampedEditorRightWidth
                    : clampedMonitorWidth
              }
              minSize={safeBounds.safeRightMin}
              maxSize={safeBounds.safeRightMax}
              collapsible
              collapsedSize={0}
              onResize={(size, _id, prevSize) =>
                syncRightCollapsed(
                  size.asPercentage === 0,
                  size.inPixels,
                  Boolean(prevSize && prevSize.asPercentage > 0 && size.asPercentage > 0)
                )
              }
            >
              {rightPanelContent}
            </Panel>
          </Group>
        )}

        {/* 编辑器铺满放大覆盖层（保留下方终端与文件树不销毁，Esc 一键还原） */}
        {!isMobile && editorMaximized && (
          <div className="absolute inset-0 z-30 flex flex-col bg-surface-2">
            <Suspense fallback={null}>
              <LazyInlineFileEditorPane
                sessionId={focusedSessionId}
                shellId={focusedShellId}
                maximized
              />
            </Suspense>
          </div>
        )}
      </div>

      <TerminalStatusBar
        sessionId={focusedSessionId}
        shellId={focusedShellId}
        tabId={tab.tabId}
        showFiles={effectiveShowFiles}
        showEditor={effectiveShowEditor}
        hasEditorTabs={hasEditorTabs}
        showMonitor={effectiveShowMonitor}
        dockMode={dockMode}
        onToggleFiles={handleToggleFiles}
        onToggleEditor={handleToggleEditor}
        onToggleMonitor={handleToggleMonitor}
        onToggleDock={handleToggleDock}
      />

      {/* Ctrl+P 快速打开文件浮层（按需懒加载挂载） */}
      {visible && quickOpenOpen && (
        <Suspense fallback={null}>
          <LazyQuickOpenRemoteFileDialog
            sessionId={focusedSessionId}
            shellId={focusedShellId}
            open
            onOpenChange={(next) => {
              if (!next) useUiStore.getState().closeQuickOpenFile()
            }}
          />
        </Suspense>
      )}

      {/* 状态栏「会话日志」快速弹窗（监听 OPEN_SESSION_LOGS_EVENT） */}
      {visible && <SessionLogsModal initialHostId={focusedSession?.hostId || ''} />}

      {visible && muxModalTarget && (
        <Suspense fallback={null}>
          <LazyMuxSessionsModal
            open
            sessionId={muxModalTarget.sessionId}
            shellId={muxModalTarget.shellId}
            onOpenChange={(next) => {
              if (!next) setMuxModalTarget(null)
            }}
          />
        </Suspense>
      )}

      <PromptDialog
        open={templateDialogOpen}
        onOpenChange={setTemplateDialogOpen}
        title="保存工作区模板"
        label="模板名称"
        value={templateName}
        onValueChange={setTemplateName}
        placeholder="输入工作区模板名称"
        confirmText="保存模板"
        loading={savingTemplate}
        onSubmit={handleConfirmSaveTemplate}
      />
    </div>
  )
})

export default SessionWorkspace
