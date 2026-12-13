import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowLeft, FileCode2 } from '@/components/icons'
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
import { useHostsStore } from '@/stores/hostsStore'
import { useMcpStore } from '@/stores/mcpStore'
import {
  collectLeafPanes,
  findLeafPane,
  useSessionsStore,
  type WorkspaceTab
} from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import { SftpPane } from '@/components/sftp/SftpPane'
import { PinnedSnippetBar } from '@/components/terminal/PinnedSnippetBar'
import { TerminalStatusBar } from '@/components/terminal/TerminalStatusBar'
import { Button } from '@/components/ui/button'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { BroadcastBar } from '@/components/workspace/BroadcastBar'
import { SplitPaneTree } from '@/components/workspace/SplitPaneTree'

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

const EMPTY_PANE_SET: ReadonlySet<string> = new Set()

const SFTP_MIN_PX = 200
const SFTP_MAX_PX = 480
const SFTP_DEFAULT_PX = 260
const MONITOR_DEFAULT_PX = 280
const MONITOR_MIN_PX = 220
const MONITOR_MAX_PX = 420
const RIGHT_EDITOR_MIN_PX = 420
const TERMINAL_MIN_WIDTH_PX = 480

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
  const paneState = useSessionsStore((s) => s.panesBySession[focusedSessionId])
  const broadcast = useSessionsStore((s) => s.broadcast)
  const isActiveTab = useSessionsStore((s) => s.activeTabId === tab.tabId)

  const dockMode = useHostsStore((s) => s.prefs.sftpDockMode)
  const showSnippetBar = useHostsStore((s) => s.prefs.showSnippetBar)
  const sftpSidebarWidth = useHostsStore((s) => s.prefs.sftpSidebarWidth)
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

  // 监测工作区主体宽度，用于判定左右分屏时终端宽度是否 >= 480px（不够则自动回退上下分屏）
  const workspaceBodyRef = useRef<HTMLDivElement | null>(null)
  const [workspaceWidth, setWorkspaceWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280
  )

  useEffect(() => {
    const el = workspaceBodyRef.current
    if (!el) return
    const updateWidth = () => {
      if (el.clientWidth > 0) setWorkspaceWidth(el.clientWidth)
    }
    updateWidth()
    const ro = new ResizeObserver(updateWidth)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const clampedSftpWidth = Math.max(
    SFTP_MIN_PX,
    Math.min(SFTP_MAX_PX, sftpSidebarWidth || SFTP_DEFAULT_PX)
  )

  const showFiles = paneState?.showFiles ?? true
  const showMonitor = paneState?.showMonitor ?? false

  // 多窗格桌面模式下，每个分屏窗格内置自己独立的文件栏与内联编辑器，外层不再渲染随焦点切换的单一共享文件栏
  const usePerPaneFiles = isMultiPane && !isMobile
  const outerShowFiles = !usePerPaneFiles && showFiles

  // 左右分屏自动回退判定：需保证右侧编辑器 >= 420px 且终端 >= 480px
  const effectiveEditorLayout = useMemo<'top' | 'right'>(() => {
    if (usePerPaneFiles) return 'top'
    if (editorSplitLayoutPref !== 'right') return 'top'
    const sftpUsed = dockMode === 'left' && outerShowFiles ? clampedSftpWidth : 0
    const availForCenterAndRight = workspaceWidth - sftpUsed
    if (availForCenterAndRight < TERMINAL_MIN_WIDTH_PX + RIGHT_EDITOR_MIN_PX) {
      return 'top'
    }
    return 'right'
  }, [usePerPaneFiles, editorSplitLayoutPref, dockMode, outerShowFiles, clampedSftpWidth, workspaceWidth])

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

  const filesPanelRef = useRef<PanelImperativeHandle | null>(null)
  const rightPanelRef = useRef<PanelImperativeHandle | null>(null)
  const revealReplayTimersRef = useRef<Set<number>>(new Set())
  const persistWidthTimerRef = useRef<number | null>(null)

  const fitCurrentTabTerminals = useCallback(() => {
    const shellIds = leaves.map((l) => l.shellId)
    requestAnimationFrame(() => {
      fitTerminals(shellIds)
    })
  }, [leaves])

  // 持久化左侧文件树拖拽宽度（防抖 350ms）
  const schedulePersistSftpWidth = useCallback((widthPx: number) => {
    const rounded = Math.round(widthPx)
    if (rounded < SFTP_MIN_PX || rounded > SFTP_MAX_PX) return
    if (persistWidthTimerRef.current !== null) {
      window.clearTimeout(persistWidthTimerRef.current)
    }
    persistWidthTimerRef.current = window.setTimeout(() => {
      persistWidthTimerRef.current = null
      const curPref = useHostsStore.getState().prefs.sftpSidebarWidth
      if (Math.abs((curPref || SFTP_DEFAULT_PX) - rounded) >= 4) {
        void useHostsStore.getState().updatePrefs({ sftpSidebarWidth: rounded }).catch(() => {})
      }
    }, 350)
  }, [])

  useEffect(() => {
    return () => {
      if (persistWidthTimerRef.current !== null) {
        window.clearTimeout(persistWidthTimerRef.current)
      }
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

  // 同步外层文件栏折叠/展开态（仅单窗格使用外层文件栏；多窗格由 SplitPaneTree 各自独立管理）
  useEffect(() => {
    const panel = filesPanelRef.current
    if (!panel) return
    if (outerShowFiles && panel.isCollapsed()) {
      if (dockMode === 'left') panel.resize(clampedSftpWidth)
      else panel.expand()
    } else if (!outerShowFiles && !panel.isCollapsed()) {
      panel.collapse()
    }
    if (visible) fitCurrentTabTerminals()
  }, [outerShowFiles, dockMode, clampedSftpWidth, visible, fitCurrentTabTerminals])

  // 同步右侧面板（监控 / 左右分屏编辑器）折叠/展开态（首次展开监控精准取 280px，而非 220px 最小宽）
  useEffect(() => {
    const panel = rightPanelRef.current
    if (!panel) return
    if (showRightPanel && panel.isCollapsed()) {
      panel.resize(rightHasEditor ? '45%' : MONITOR_DEFAULT_PX)
    } else if (!showRightPanel && !panel.isCollapsed()) {
      panel.collapse()
    }
    if (visible) fitCurrentTabTerminals()
  }, [showRightPanel, rightHasEditor, visible, fitCurrentTabTerminals])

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
    (collapsed: boolean, widthPx?: number, shouldPersistWidth = false) => {
      useSessionsStore.getState().setPaneVisibility(focusedSessionId, 'showFiles', !collapsed)
      if (!collapsed && shouldPersistWidth && dockMode === 'left' && typeof widthPx === 'number') {
        schedulePersistSftpWidth(widthPx)
      }
    },
    [focusedSessionId, dockMode, schedulePersistSftpWidth]
  )

  const syncRightCollapsed = useCallback(
    (collapsed: boolean) => {
      if (!collapsed) return
      if (rightHasEditor) {
        useUiStore.getState().setEditorPanelOpen(focusedSessionId, false)
      }
      if (showMonitor) {
        useSessionsStore.getState().setPaneVisibility(focusedSessionId, 'showMonitor', false)
      }
    },
    [focusedSessionId, rightHasEditor, showMonitor]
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

  const terminalStack = (
    <div className="flex h-full w-full flex-col overflow-hidden bg-terminal">
      <div className="min-h-0 flex-1 overflow-hidden">
        <SplitPaneTree
          tabId={tab.tabId}
          node={tab.root}
          focusedPaneId={tab.focusedPaneId}
          maximizedPaneId={tab.maximizedPaneId}
          tabVisible={visible}
          isMultiPane={isMultiPane}
          broadcastPaneIds={broadcastPaneIds}
        />
      </div>
      {showSnippetBar && focusedSessionId && focusedShellId && (
        <PinnedSnippetBar sessionId={focusedSessionId} shellId={focusedShellId} />
      )}
      <BroadcastBar tabId={tab.tabId} />
    </div>
  )

  // 中间列：上下分屏模式下上方挂载内联编辑器（默认 58%，最小高 160px），下方终端（最小高 120px 始终可输入）
  const centerColumn =
    showTopEditor && !editorMaximized ? (
      <Group
        key={`center-split-${focusedSessionId}`}
        orientation="vertical"
        onLayoutChanged={fitCurrentTabTerminals}
        className="h-full w-full"
      >
        <Panel id="inline-editor-top" defaultSize="58%" minSize={160}>
          <Suspense fallback={null}>
            <LazyInlineFileEditorPane sessionId={focusedSessionId} shellId={focusedShellId} />
          </Suspense>
        </Panel>
        <Separator className="arc-split-handle-h" />
        <Panel id="terminal-bottom" minSize={120}>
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
        <Suspense fallback={null}>
          <LazyMonitorPane
            sessionId={focusedSessionId}
            visible={visible && effectiveShowMonitor}
            intervalMs={effectiveIntervalMs}
            onClose={handleCloseMonitor}
          />
        </Suspense>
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
                      visible={visible && mobilePanel === 'files'}
                    />
                  ) : mobilePanel === 'editor' ? (
                    <Suspense fallback={null}>
                      <LazyInlineFileEditorPane
                        sessionId={focusedSessionId}
                        shellId={focusedShellId}
                      />
                    </Suspense>
                  ) : (
                    <Suspense fallback={null}>
                      <LazyMonitorPane
                        sessionId={focusedSessionId}
                        visible={visible && mobilePanel === 'monitor'}
                        intervalMs={effectiveIntervalMs}
                        onClose={handleCloseMonitor}
                      />
                    </Suspense>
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
            <Panel id="multi-pane-main" minSize={TERMINAL_MIN_WIDTH_PX}>
              {terminalStack}
            </Panel>

            <Separator
              disabled={!showRightPanel}
              className={showRightPanel ? 'arc-split-handle-v' : 'w-0 overflow-hidden'}
            />

            <Panel
              id="multi-pane-right"
              panelRef={rightPanelRef}
              defaultSize={!showRightPanel ? 0 : MONITOR_DEFAULT_PX}
              minSize={MONITOR_MIN_PX}
              maxSize={MONITOR_MAX_PX}
              collapsible
              collapsedSize={0}
              onResize={(size) => syncRightCollapsed(size.asPercentage === 0)}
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
              minSize={SFTP_MIN_PX}
              maxSize={SFTP_MAX_PX}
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
                  visible={visible && outerShowFiles}
                />
              </div>
            </Panel>

            <Separator
              disabled={!outerShowFiles}
              className={outerShowFiles ? 'arc-split-handle-v' : 'w-0 overflow-hidden'}
            />

            <Panel id="terminal-main" minSize={TERMINAL_MIN_WIDTH_PX}>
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
                !showRightPanel ? 0 : rightHasEditor ? '45%' : MONITOR_DEFAULT_PX
              }
              minSize={rightHasEditor ? RIGHT_EDITOR_MIN_PX : MONITOR_MIN_PX}
              maxSize={rightHasEditor ? '65%' : MONITOR_MAX_PX}
              collapsible
              collapsedSize={0}
              onResize={(size) => syncRightCollapsed(size.asPercentage === 0)}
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
            <Panel id="main-column" minSize={TERMINAL_MIN_WIDTH_PX}>
              <Group
                orientation="vertical"
                onLayoutChanged={fitCurrentTabTerminals}
                className="h-full w-full"
              >
                <Panel id="terminal-top" minSize="35%">
                  {centerColumn}
                </Panel>

                <Separator
                  disabled={!showFiles}
                  className={showFiles ? 'arc-split-handle-h' : 'h-0 overflow-hidden'}
                />

                <Panel
                  id="sftp-bottom"
                  panelRef={filesPanelRef}
                  defaultSize={showFiles ? '32%' : 0}
                  minSize="18%"
                  maxSize="55%"
                  collapsible
                  collapsedSize={0}
                  onResize={(size) => syncFilesCollapsed(size.asPercentage === 0)}
                >
                  <div className="h-full w-full border-t border-line-subtle">
                    <SftpPane
                      sessionId={focusedSessionId}
                      shellId={focusedShellId}
                      dockMode="bottom"
                      onToggleDock={handleToggleDock}
                      visible={visible && showFiles}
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
                !showRightPanel ? 0 : rightHasEditor ? '45%' : MONITOR_DEFAULT_PX
              }
              minSize={rightHasEditor ? RIGHT_EDITOR_MIN_PX : MONITOR_MIN_PX}
              maxSize={rightHasEditor ? '65%' : MONITOR_MAX_PX}
              collapsible
              collapsedSize={0}
              onResize={(size) => syncRightCollapsed(size.asPercentage === 0)}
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

      {/* Ctrl+P 快速打开远端文件浮层（按需懒加载挂载） */}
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
    </div>
  )
})

export default SessionWorkspace
