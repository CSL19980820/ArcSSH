import { Suspense, lazy, memo, useEffect } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  backendApi,
  onEvent,
  subscribeWailsFileDrop,
  windowSetBackgroundColour,
  windowSetThemeMode
} from '@/api/backend'
import { findMatchedShortcut, resolveKeybindings } from '@/lib/keybindings'
import { isMacOS, useIsMobileViewport } from '@/lib/platform'
import {
  clearTerminal,
  focusTerminal,
  openTerminalSearch,
  zoomTerminal
} from '@/lib/terminalRegistry'
import { applyAppearancePrefs } from '@/lib/themes'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { normalizeAppPrefs, useHostsStore } from '@/stores/hostsStore'
import { useMcpStore } from '@/stores/mcpStore'
import { usePiStore } from '@/stores/piStore'
import { useServicesStore } from '@/stores/servicesStore'
import {
  findLeafPane,
  useSessionsStore
} from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import { TitleBar } from '@/components/chrome/TitleBar'
import { HostManagerView } from '@/components/host/HostManagerView'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'

const LazyHostKeyModal = lazy(() =>
  import('@/components/host/HostKeyModal').then((m) => ({
    default: m.HostKeyModal
  }))
)
const LazyTerminalConfirmDialogs = lazy(() =>
  import('@/components/terminal/MultiLinePasteDialog').then((m) => ({
    default: m.TerminalConfirmDialogs
  }))
)

const LazyPersistentTerminalHost = lazy(() =>
  import('@/components/terminal/TerminalPortalHost').then((m) => ({
    default: m.PersistentTerminalHost
  }))
)
const LazySessionWorkspace = lazy(() =>
  import('@/components/workspace/SessionWorkspace').then((m) => ({
    default: m.SessionWorkspace
  }))
)
const LazyCommandPalette = lazy(() =>
  import('@/components/chrome/CommandPalette').then((m) => ({ default: m.CommandPalette }))
)
const LazySettingsDialog = lazy(() =>
  import('@/components/settings/SettingsDialog').then((m) => ({ default: m.SettingsDialog }))
)
const LazyHostEditModal = lazy(() =>
  import('@/components/host/HostEditModal').then((m) => ({ default: m.HostEditModal }))
)
const LazyImportExportModal = lazy(() =>
  import('@/components/host/ImportExportModal').then((m) => ({ default: m.ImportExportModal }))
)
const LazyFileEditModal = lazy(() =>
  import('@/components/sftp/FileEditModal').then((m) => ({ default: m.FileEditModal }))
)
const LazyQuickConnectModal = lazy(() =>
  import('@/components/chrome/QuickConnectModal').then((m) => ({ default: m.QuickConnectModal }))
)
const LazyQuitConfirmDialog = lazy(() =>
  import('@/components/chrome/QuitConfirmDialog').then((m) => ({ default: m.QuitConfirmDialog }))
)
const LazyAuthPromptModal = lazy(() =>
  import('@/components/chrome/AuthPromptModal').then((m) => ({ default: m.AuthPromptModal }))
)
const LazyCommandHistoryModal = lazy(() =>
  import('@/components/terminal/CommandHistoryModal').then((m) => ({
    default: m.CommandHistoryModal
  }))
)
const LazyServiceMonitorView = lazy(() =>
  import('@/components/services/ServiceMonitorView').then((m) => ({
    default: m.ServiceMonitorView
  }))
)
const LazyPiAgentDrawer = lazy(() =>
  import('@/components/pi/PiAgentDrawer').then((m) => ({ default: m.PiAgentDrawer }))
)
const LazyMcpApprovalDialog = lazy(() =>
  import('@/components/mcp/McpApprovalDialog').then((m) => ({ default: m.McpApprovalDialog }))
)

function isTerminalTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(
    target.classList.contains('xterm-helper-textarea') || target.closest('.xterm')
  )
}

function isPlainEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (isTerminalTarget(target)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return false
}

function isBroadcastInputTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.dataset.broadcastInput === 'true'
}

function hasBlockingModalOpen(): boolean {
  const ui = useUiStore.getState()
  return Boolean(
    ui.settingsModalOpen ||
      ui.editModalOpen ||
      ui.quickConnectOpen ||
      ui.importExportModalOpen ||
      ui.fileEditorTarget ||
      ui.quickOpenFileSessionId ||
      ui.pasteConfirm ||
      ui.dangerousCommandConfirm ||
      ui.quitConfirmOpen ||
      ui.historySearchOpen ||
      ui.authPromptQueue.length > 0 ||
      useMcpStore.getState().approvalQueue.length > 0
  )
}

/** 外观主题与原生窗口配色同步器：独立订阅，避免改主题触发 App 全树重渲染 */
const AppearanceSync = memo(function AppearanceSync() {
  const appearance = useHostsStore(
    useShallow((s) => ({
      theme: s.prefs.theme,
      accentColor: s.prefs.accentColor,
      uiFontFamily: s.prefs.uiFontFamily,
      uiFontSize: s.prefs.uiFontSize,
      uiDensity: s.prefs.uiDensity,
      fontFamily: s.prefs.fontFamily
    }))
  )

  useEffect(() => {
    const def = applyAppearancePrefs(useHostsStore.getState().prefs)
    windowSetThemeMode(def.mode)
    windowSetBackgroundColour(...def.bgRgb)
  }, [
    appearance.theme,
    appearance.accentColor,
    appearance.uiFontFamily,
    appearance.uiFontSize,
    appearance.uiDensity,
    appearance.fontFamily
  ])

  return null
})

/** 扩展事件桥接器：仅控制服务监控（MCP 与 AI 助手均常驻，不受扩展开关影响） */
const ExtensionsBridge = memo(function ExtensionsBridge() {
  useEffect(() => {
    useServicesStore.getState().initEvents()
    void useServicesStore.getState().refreshServices().catch(() => {})

    return () => {
      useServicesStore.getState().disposeEvents()
    }
  }, [])

  return null
})

/** 按需挂载 TOFU 主机指纹确认框，冷启动不加载对话框 chunk */
const HostKeyModalSlot = memo(function HostKeyModalSlot() {
  const hasChallenge = useHostsStore((s) => s.challengeQueue.length > 0)
  if (!hasChallenge) return null
  return (
    <Suspense fallback={null}>
      <LazyHostKeyModal />
    </Suspense>
  )
})

/** 按需挂载多行粘贴 / 高危命令确认框，冷启动不加载正则高亮模块 */
const TerminalConfirmDialogsSlot = memo(function TerminalConfirmDialogsSlot() {
  const active = useUiStore(
    (s) => s.pasteConfirm !== null || s.dangerousCommandConfirm !== null
  )
  if (!active) return null
  return (
    <Suspense fallback={null}>
      <LazyTerminalConfirmDialogs />
    </Suspense>
  )
})

/** 无条件常驻 MCP 审批弹窗槽：确保默认状态下外部 MCP 高危审批 100% 实时接听 */
const McpApprovalSlot = memo(function McpApprovalSlot() {
  const hasPending = useMcpStore((s) => s.approvalQueue.length > 0)
  if (!hasPending) return null
  return (
    <Suspense fallback={null}>
      <LazyMcpApprovalDialog />
    </Suspense>
  )
})

/** 全局统一快捷键调度器 */
const GlobalShortcuts = memo(function GlobalShortcuts() {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return

      const inTerminal = isTerminalTarget(e.target)
      const inEditable = isPlainEditableTarget(e.target)
      const inBroadcastInput = isBroadcastInputTarget(e.target)
      const modalBlocking = hasBlockingModalOpen()
      const uiState = useUiStore.getState()

      // 若存在除命令面板外的模态框，放行给弹窗自身键盘处理
      if (modalBlocking) return

      const bindings = resolveKeybindings(useHostsStore.getState().prefs.keybindings)
      const lowerKey = e.key.toLowerCase()
      const mac = isMacOS()

      // 非终端聚焦态额外支持 Mod+K 快速打开命令面板（终端聚焦时严格透传给 Bash 删至行尾或 macOS ⌘K 清屏）
      if (
        (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        lowerKey === 'k' &&
        !inTerminal &&
        !inEditable
      ) {
        e.preventDefault()
        e.stopPropagation()
        uiState.setCommandPaletteOpen(!uiState.commandPaletteOpen)
        return
      }

      // 快捷返回主机管理：非终端态 Ctrl+H（避免拦截 Bash/Vim 终端退格）或 Alt+0
      if (
        !inEditable &&
        ((!mac && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && lowerKey === 'h' && !inTerminal) ||
          (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.key === '0'))
      ) {
        e.preventDefault()
        e.stopPropagation()
        useSessionsStore.getState().switchToHosts()
        return
      }

      // 命令面板开启时，将其余按键交由面板自身处理
      if (uiState.commandPaletteOpen) return

      const matched = findMatchedShortcut(e, bindings)
      if (!matched) return

      // 普通输入框内仅响应应用级快捷键；广播“整行群发”输入框内额外放行 broadcast.toggle 一键关闭广播
      if (inEditable) {
        const allowInBroadcastInput = inBroadcastInput && matched === 'broadcast.toggle'
        if (
          matched !== 'app.commandPalette' &&
          matched !== 'app.settings' &&
          !allowInBroadcastInput
        ) {
          return
        }
      }

      // 焦点在 xterm 终端内部时，下列 8 项由 TerminalShellInstance.attachCustomKeyEventHandler 处理，避免双触发
      if (
        inTerminal &&
        (matched === 'terminal.copy' ||
          matched === 'terminal.paste' ||
          matched === 'terminal.search' ||
          matched === 'terminal.clear' ||
          matched === 'terminal.zoomIn' ||
          matched === 'terminal.zoomOut' ||
          matched === 'terminal.zoomReset' ||
          matched === 'terminal.snippets')
      ) {
        return
      }

      // 非终端聚焦时不拦截浏览器常规复制/粘贴
      if (matched === 'terminal.copy' || matched === 'terminal.paste') {
        return
      }

      const sessions = useSessionsStore.getState()
      const activeTab = sessions.tabs.find((t) => t.tabId === sessions.activeTabId) ?? null
      const focusedLeaf = activeTab
        ? findLeafPane(activeTab.root, activeTab.focusedPaneId)
        : null
      const activeSessionId = focusedLeaf?.sessionId ?? sessions.activeSessionId
      const focusedShellId = focusedLeaf?.shellId ?? ''

      switch (matched) {
        case 'app.commandPalette': {
          e.preventDefault()
          e.stopPropagation()
          uiState.setCommandPaletteOpen(!uiState.commandPaletteOpen)
          return
        }
        case 'app.settings': {
          e.preventDefault()
          e.stopPropagation()
          uiState.openSettingsModal('appearance')
          return
        }
        case 'tab.switch1':
        case 'tab.switch2':
        case 'tab.switch3':
        case 'tab.switch4':
        case 'tab.switch5':
        case 'tab.switch6':
        case 'tab.switch7':
        case 'tab.switch8':
        case 'tab.switch9': {
          const index = Number(matched.slice('tab.switch'.length)) - 1
          const targetTab = sessions.tabs[index]
          if (!targetTab) return
          e.preventDefault()
          e.stopPropagation()
          sessions.switchToTab(targetTab.tabId)
          const leaf = findLeafPane(targetTab.root, targetTab.focusedPaneId)
          if (leaf?.shellId) requestAnimationFrame(() => focusTerminal(leaf.shellId))
          return
        }
        case 'tab.next':
        case 'tab.prev': {
          if (sessions.tabs.length === 0) return
          e.preventDefault()
          e.stopPropagation()
          const curIdx = sessions.tabs.findIndex((t) => t.tabId === sessions.activeTabId)
          const delta = matched === 'tab.next' ? 1 : -1
          const nextIdx =
            curIdx < 0
              ? 0
              : (curIdx + delta + sessions.tabs.length) % sessions.tabs.length
          const nextTab = sessions.tabs[nextIdx]
          sessions.switchToTab(nextTab.tabId)
          const leaf = findLeafPane(nextTab.root, nextTab.focusedPaneId)
          if (leaf?.shellId) requestAnimationFrame(() => focusTerminal(leaf.shellId))
          return
        }
        case 'tab.new': {
          e.preventDefault()
          e.stopPropagation()
          if (sessions.activeView === 'session' && activeSessionId) {
            const src = sessions.sessionById[activeSessionId]
            if (src?.hostId) {
              void sessions
                .duplicateSession(activeSessionId)
                .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              return
            }
          }
          uiState.openQuickConnectModal('')
          return
        }
        case 'pane.close': {
          if (sessions.activeView !== 'session' || !activeTab) return
          e.preventDefault()
          e.stopPropagation()
          window.dispatchEvent(
            new CustomEvent('arcssh:request-close-pane', {
              detail: { tabId: activeTab.tabId, paneId: activeTab.focusedPaneId }
            })
          )
          return
        }
        case 'pane.splitRight':
        case 'pane.splitDown': {
          if (sessions.activeView !== 'session' || !activeTab) return
          e.preventDefault()
          e.stopPropagation()
          const dir = matched === 'pane.splitRight' ? 'horizontal' : 'vertical'
          void sessions
            .splitPane(activeTab.tabId, activeTab.focusedPaneId, dir)
            .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          return
        }
        case 'pane.focusUp':
        case 'pane.focusDown':
        case 'pane.focusLeft':
        case 'pane.focusRight': {
          if (sessions.activeView !== 'session' || !activeTab) return
          e.preventDefault()
          e.stopPropagation()
          const dirMap = {
            'pane.focusUp': 'up',
            'pane.focusDown': 'down',
            'pane.focusLeft': 'left',
            'pane.focusRight': 'right'
          } as const
          sessions.focusPaneDirection(activeTab.tabId, dirMap[matched])
          return
        }
        case 'pane.toggleMaximize': {
          if (sessions.activeView !== 'session' || !activeTab) return
          e.preventDefault()
          e.stopPropagation()
          sessions.toggleMaximizePane(activeTab.tabId, activeTab.focusedPaneId)
          return
        }
        case 'workspace.toggleFiles': {
          if (sessions.activeView !== 'session' || !activeSessionId) return
          e.preventDefault()
          e.stopPropagation()
          sessions.togglePane(activeSessionId, 'showFiles')
          return
        }
        case 'workspace.toggleMonitor': {
          if (sessions.activeView !== 'session' || !activeSessionId) return
          e.preventDefault()
          e.stopPropagation()
          sessions.togglePane(activeSessionId, 'showMonitor')
          return
        }
        case 'terminal.snippets': {
          if (sessions.activeView !== 'session' || !activeSessionId) return
          e.preventDefault()
          e.stopPropagation()
          window.dispatchEvent(
            new CustomEvent('arcssh:open-snippets', {
              detail: { sessionId: activeSessionId, shellId: focusedShellId }
            })
          )
          return
        }
        case 'terminal.newShell': {
          if (sessions.activeView !== 'session' || !activeTab) return
          e.preventDefault()
          e.stopPropagation()
          void sessions
            .splitPane(activeTab.tabId, activeTab.focusedPaneId, 'horizontal')
            .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          return
        }
        case 'broadcast.toggle': {
          if (sessions.activeView !== 'session') return
          e.preventDefault()
          e.stopPropagation()
          sessions.toggleBroadcast()
          return
        }
        case 'terminal.search': {
          if (sessions.activeView !== 'session' || !focusedShellId) return
          e.preventDefault()
          e.stopPropagation()
          openTerminalSearch(focusedShellId)
          return
        }
        case 'terminal.clear': {
          if (sessions.activeView !== 'session' || !focusedShellId) return
          e.preventDefault()
          e.stopPropagation()
          clearTerminal(focusedShellId)
          return
        }
        case 'terminal.zoomIn': {
          if (sessions.activeView !== 'session' || !focusedShellId) return
          e.preventDefault()
          e.stopPropagation()
          zoomTerminal(focusedShellId, 'in')
          return
        }
        case 'terminal.zoomOut': {
          if (sessions.activeView !== 'session' || !focusedShellId) return
          e.preventDefault()
          e.stopPropagation()
          zoomTerminal(focusedShellId, 'out')
          return
        }
        case 'terminal.zoomReset': {
          if (sessions.activeView !== 'session' || !focusedShellId) return
          e.preventDefault()
          e.stopPropagation()
          zoomTerminal(focusedShellId, 'reset')
          return
        }
        case 'terminal.historySearch': {
          if (sessions.activeView !== 'session') return
          e.preventDefault()
          e.stopPropagation()
          uiState.openHistorySearch()
          return
        }
        case 'terminal.exportLog': {
          if (sessions.activeView !== 'session' || !activeSessionId || !focusedShellId) return
          e.preventDefault()
          e.stopPropagation()
          window.dispatchEvent(
            new CustomEvent('arcssh:export-terminal-log', {
              detail: { sessionId: activeSessionId, shellId: focusedShellId }
            })
          )
          return
        }
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  return null
})

/** 按需懒加载门卫包装，确保冷启动与未打开期间零 chunk 加载和零渲染开销 */
const LazyModalsLayer = memo(function LazyModalsLayer() {
  const {
    commandPaletteOpen,
    settingsOpen,
    editHostOpen,
    importExportOpen,
    quickConnectOpen,
    quitConfirmOpen,
    fileEditorOpen,
    historySearchOpen,
    hasAuthPrompt
  } = useUiStore(
    useShallow((s) => ({
      commandPaletteOpen: s.commandPaletteOpen,
      settingsOpen: s.settingsModalOpen,
      editHostOpen: s.editModalOpen,
      importExportOpen: s.importExportModalOpen,
      quickConnectOpen: s.quickConnectOpen,
      quitConfirmOpen: s.quitConfirmOpen,
      fileEditorOpen: s.fileEditorTarget !== null,
      historySearchOpen: s.historySearchOpen,
      hasAuthPrompt: s.authPromptQueue.length > 0
    }))
  )

  return (
    <Suspense fallback={null}>
      {commandPaletteOpen && <LazyCommandPalette />}
      {settingsOpen && <LazySettingsDialog />}
      {editHostOpen && <LazyHostEditModal />}
      {importExportOpen && <LazyImportExportModal />}
      {quickConnectOpen && <LazyQuickConnectModal />}
      {quitConfirmOpen && <LazyQuitConfirmDialog />}
      {fileEditorOpen && <LazyFileEditModal />}
      {historySearchOpen && <LazyCommandHistoryModal />}
      {hasAuthPrompt && <LazyAuthPromptModal />}
    </Suspense>
  )
})

const LazyPiDrawerSlot = memo(function LazyPiDrawerSlot() {
  const open = useUiStore((s) => s.piDrawerOpen)
  if (!open) return null
  return (
    <Suspense fallback={null}>
      <LazyPiAgentDrawer />
    </Suspense>
  )
})

const ResponsiveToaster = memo(function ResponsiveToaster() {
  const isMobile = useIsMobileViewport()
  if (isMobile) {
    return (
      <Toaster
        position="top-center"
        offset={{ top: 48 }}
        mobileOffset={{ top: 48 }}
        richColors
      />
    )
  }
  return <Toaster position="bottom-right" offset={{ bottom: 36, right: 12 }} richColors />
})

const SessionTabShell = memo(function SessionTabShell({
  tab,
  visible
}: {
  tab: ReturnType<typeof useSessionsStore.getState>['tabs'][number]
  visible: boolean
}) {
  return (
    <div className={visible ? 'h-full w-full arc-pane-contain' : 'hidden arc-pane-contain'}>
      <LazySessionWorkspace tab={tab} visible={visible} />
    </div>
  )
})

export default function App() {
  const { activeView, activeTabId, tabs, hasSessions } = useSessionsStore(
    useShallow((s) => ({
      activeView: s.activeView,
      activeTabId: s.activeTabId,
      tabs: s.tabs,
      hasSessions: s.sessions.length > 0
    }))
  )
  const showExtensions = useHostsStore((s) => s.prefs.showExtensions)

  // 纯 SSH 核心事件 + MCP 常驻审批与联动事件 + 交互认证挑战 + 原生关窗拦截监听
  useEffect(() => {
    useHostsStore.getState().initEvents()
    useHostProbesStore.getState().initEvents()
    useSessionsStore.getState().initEvents()
    useTelemetryStore.getState().initEvents()
    useUiStore.getState().initAuthPromptEvents()
    useMcpStore.getState().initEvents()
    usePiStore.getState().initEvents()

    const onAskAi = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          text?: string
          sessionId?: string
          hostId?: string
          hostName?: string
          cwd?: string
          autoSend?: boolean
        }>
      ).detail
      const text = detail?.text?.trim()
      if (!text) return
      const sessionsState = useSessionsStore.getState()
      const targetSessionId = detail?.sessionId || sessionsState.activeSessionId || ''
      const session = targetSessionId ? sessionsState.sessionById[targetSessionId] : undefined
      const hostId = detail?.hostId || session?.hostId || ''
      const hostName = detail?.hostName || session?.hostName || session?.host || ''
      const activeShellCwd =
        detail?.cwd ||
        session?.shells?.find((sh) => sh.cwd)?.cwd ||
        session?.initialCwd ||
        ''
      usePiStore.getState().queueAskAi({
        text,
        sessionId: targetSessionId,
        hostId,
        hostName,
        cwd: activeShellCwd,
        autoSend: detail?.autoSend
      })
      useUiStore.getState().setPiDrawerOpen(true)
    }
    window.addEventListener('arcssh:ask-ai', onAskAi)

    const offQuitReq = onEvent('app:request-quit', () => {
      useUiStore.getState().setQuitConfirmOpen(true)
    })

    const offTrayAction = onEvent<string>('tray:action', (action) => {
      const ui = useUiStore.getState()
      switch (action) {
        case 'quick-connect':
          ui.setQuickConnectOpen(true)
          break
        case 'command-palette':
          ui.setCommandPaletteOpen(true)
          break
        case 'new-host':
          ui.openNewHostModal('')
          break
        case 'settings':
          ui.setSettingsModalOpen(true)
          break
      }
    })

    const offTrayConnectHost = onEvent<string>('tray:connect-host', (hostId) => {
      if (!hostId) return
      void useSessionsStore
        .getState()
        .connectHost(hostId, { reuseExisting: true })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : String(err))
        })
    })

    const offPrefsUpdated = onEvent<Record<string, unknown>>('app:prefs-updated', (rawPrefs) => {
      if (!rawPrefs || typeof rawPrefs !== 'object') return
      useHostsStore.setState({ prefs: normalizeAppPrefs(rawPrefs) })
    })

    return () => {
      offQuitReq()
      offTrayAction()
      offTrayConnectHost()
      offPrefsUpdated()
      window.removeEventListener('arcssh:ask-ai', onAskAi)
      usePiStore.getState().disposeEvents()
      useMcpStore.getState().disposeEvents()
      useUiStore.getState().disposeAuthPromptEvents()
      useHostsStore.getState().disposeEvents()
      useHostProbesStore.getState().disposeEvents()
      useSessionsStore.getState().disposeEvents()
      useTelemetryStore.getState().disposeEvents()
    }
  }, [])

  // Wails 原生系统文件拖拽上传到对应 SFTP 目录
  useEffect(() => {
    const offDrop = subscribeWailsFileDrop((x, y, paths) => {
      if (!paths || paths.length === 0) return
      const hit = document
        .elementFromPoint(x, y)
        ?.closest<HTMLElement>('[data-sftp-drop-session]')
      if (!hit) return
      const sessionId = hit.dataset.sftpDropSession
      const targetDir = hit.dataset.sftpDropDir || '/'
      if (!sessionId) return
      void backendApi
        .sftpUploadPaths(sessionId, targetDir, paths)
        .then((uploaded) => {
          toast.success(`已上传 ${uploaded?.length || paths.length} 项到 ${targetDir}`)
          window.dispatchEvent(
            new CustomEvent('arcssh:sftp-refresh', { detail: { sessionId, targetDir } })
          )
        })
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    })

    const preventNav = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault()
      }
    }
    window.addEventListener('dragover', preventNav)
    window.addEventListener('drop', preventNav)
    return () => {
      offDrop()
      window.removeEventListener('dragover', preventNav)
      window.removeEventListener('drop', preventNav)
    }
  }, [])

  return (
    <TooltipProvider delayDuration={150}>
      <AppearanceSync />
      <GlobalShortcuts />
      {showExtensions && <ExtensionsBridge />}

      <div className="flex h-full w-full flex-col bg-surface-2 text-foreground">
        <TitleBar />

        <main className="min-h-0 flex flex-1 overflow-hidden">
          <div className="min-w-0 flex-1 overflow-hidden">
            <div
              className={
                activeView === 'hosts'
                  ? 'h-full w-full arc-view-enter arc-pane-contain'
                  : 'hidden arc-pane-contain'
              }
            >
              <HostManagerView visible={activeView === 'hosts'} />
            </div>

            {showExtensions && activeView === 'services' && (
              <div className="h-full w-full arc-view-enter arc-pane-contain">
                <Suspense fallback={null}>
                  <LazyServiceMonitorView />
                </Suspense>
              </div>
            )}

            {tabs.length > 0 && (
              <div className={activeView === 'session' ? 'h-full w-full arc-pane-contain' : 'hidden arc-pane-contain'}>
                <Suspense fallback={null}>
                  {tabs.map((tab) => (
                    <SessionTabShell
                      key={tab.tabId}
                      tab={tab}
                      visible={activeView === 'session' && activeTabId === tab.tabId}
                    />
                  ))}
                </Suspense>
              </div>
            )}
          </div>

          <LazyPiDrawerSlot />
        </main>

        {hasSessions && (
          <Suspense fallback={null}>
            <LazyPersistentTerminalHost />
          </Suspense>
        )}

        <HostKeyModalSlot />
        <TerminalConfirmDialogsSlot />
        <McpApprovalSlot />
        <LazyModalsLayer />

        <ResponsiveToaster />
      </div>
    </TooltipProvider>
  )
}
