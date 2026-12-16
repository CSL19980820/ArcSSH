import { Suspense, lazy, memo, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  backendApi,
  onEvent,
  subscribeWailsFileDrop,
  windowSetBackgroundColour,
  windowSetThemeMode
} from '@/api/backend'
import { sftpExtApi } from '@/components/sftp/sftpApi'
import { findMatchedShortcut, resolveKeybindings } from '@/lib/keybindings'
import { useI18n } from '@/lib/i18n'
import { isMacOS, useIsMobileViewport } from '@/lib/platform'
import {
  clearTerminal,
  focusTerminal,
  openTerminalSearch,
  zoomTerminal
} from '@/lib/terminalRegistry'
import { applyAppearancePrefs, subscribeSystemColorScheme } from '@/lib/themes'
import { vaultOpsApi } from '@/lib/vaultOpsApi'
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
import { useUiStore, type GlobalActiveView } from '@/stores/uiStore'
import type { QuickConnectRequest, SftpConflictItem, UpdateApplyStatus } from '@/types/arcssh'
import { preloadPiAgentDrawer } from '@/components/pi/preloadDrawer'
import { TitleBar } from '@/components/chrome/TitleBar'
import { HostManagerView } from '@/components/host/HostManagerView'
import { VaultNavSidebar } from '@/components/vault/VaultNavSidebar'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  FolderSync,
  KeyRound,
  Loader2,
  Network,
  Radar,
  ScrollText,
  Server
} from '@/components/icons'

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
  preloadPiAgentDrawer().then((m) => ({ default: m.PiAgentDrawer }))
)
const LazyMcpApprovalDialog = lazy(() =>
  import('@/components/mcp/McpApprovalDialog').then((m) => ({ default: m.McpApprovalDialog }))
)
const LazyQuickThemePopover = lazy(() =>
  import('@/components/chrome/QuickThemePopover').then((m) => ({ default: m.QuickThemePopover }))
)
const LazySftpDualWorkspace = lazy(() =>
  import('@/components/sftp/SftpDualWorkspace').then((m) => ({ default: m.SftpDualWorkspace }))
)
const LazySftpConflictDialog = lazy(() =>
  import('@/components/sftp/SftpConflictDialog').then((m) => ({ default: m.SftpConflictDialog }))
)
const LazyGlobalTransferCenter = lazy(() =>
  import('@/components/sftp/GlobalTransferCenter').then((m) => ({
    default: m.GlobalTransferCenter
  }))
)
const LazyTunnelPanel = lazy(() =>
  import('@/components/vault/TunnelPanel').then((m) => ({ default: m.TunnelPanel }))
)
const LazyKeychainPanel = lazy(() =>
  import('@/components/vault/KeychainPanel').then((m) => ({ default: m.KeychainPanel }))
)
const LazyAppLockOverlay = lazy(() =>
  import('@/components/vault/AppLockOverlay').then((m) => ({ default: m.AppLockOverlay }))
)
const LazySessionLogsPanel = lazy(() =>
  import('@/components/terminal/SessionLogsModal').then((m) => ({ default: m.SessionLogsPanel }))
)
const LazyVerticalTabRail = lazy(() =>
  import('@/components/chrome/VerticalTabRail').then((m) => ({ default: m.VerticalTabRail }))
)
const LazyStartupNoticesBanner = lazy(() =>
  import('@/components/chrome/StartupNoticesBanner').then((m) => ({
    default: m.StartupNoticesBanner
  }))
)

function isTerminalTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(
    target.classList.contains('xterm-helper-textarea') || target.closest('.xterm')
  )
}

function isEditorTarget(target: EventTarget | null): boolean {
  const el =
    target instanceof HTMLElement
      ? target
      : target instanceof Node
        ? target.parentElement
        : null
  if (!el) return false
  return Boolean(
    el.closest('.cm-editor') ||
      el.closest('[data-inline-editor-session]') ||
      el.closest('[data-large-file-viewer]') ||
      el.closest('[data-editor-find-bar]')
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
    (ui.appLockStatus.enabled && ui.appLockStatus.locked) ||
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
      ui.sftpConflictQueue.length > 0 ||
      useMcpStore.getState().approvalQueue.length > 0
  )
}

/** 外观主题与原生窗口配色同步器：支持跟随系统昼夜切换、护眼模式与首帧无动画防闪烁 */
const AppearanceSync = memo(function AppearanceSync() {
  const appearance = useHostsStore(
    useShallow((s) => ({
      theme: s.prefs.theme,
      themeMode: s.prefs.themeMode,
      darkTheme: s.prefs.darkTheme,
      lightTheme: s.prefs.lightTheme,
      eyeCareTheme: s.prefs.eyeCareTheme,
      terminalThemeId: s.prefs.terminalThemeId,
      customTerminalThemes: s.prefs.customTerminalThemes,
      accentColor: s.prefs.accentColor,
      uiFontFamily: s.prefs.uiFontFamily,
      uiFontSize: s.prefs.uiFontSize,
      uiDensity: s.prefs.uiDensity,
      fontFamily: s.prefs.fontFamily,
      prefsHydrated: s.prefsHydrated
    }))
  )
  const lastNativeRef = useRef('')
  const hasSyncedHydratedRef = useRef(false)

  useEffect(() => {
    const syncNative = (mode: 'dark' | 'light', bgRgb: [number, number, number]) => {
      const nativeSig = `${mode}|${bgRgb.join(',')}`
      if (nativeSig === lastNativeRef.current) return
      lastNativeRef.current = nativeSig
      windowSetThemeMode(mode)
      windowSetBackgroundColour(...bgRgb)
    }

    const sync = (allowAnimate: boolean) => {
      const def = applyAppearancePrefs(useHostsStore.getState().prefs, { animate: allowAnimate })
      syncNative(def.mode, def.bgRgb)
    }

    const canAnimate = appearance.prefsHydrated && hasSyncedHydratedRef.current
    if (appearance.prefsHydrated && !hasSyncedHydratedRef.current) {
      hasSyncedHydratedRef.current = true
    }
    sync(canAnimate)

    if (appearance.themeMode === 'system') {
      return subscribeSystemColorScheme(() => {
        sync(true)
      })
    }
    return undefined
  }, [
    appearance.theme,
    appearance.themeMode,
    appearance.darkTheme,
    appearance.lightTheme,
    appearance.eyeCareTheme,
    appearance.terminalThemeId,
    appearance.customTerminalThemes,
    appearance.accentColor,
    appearance.uiFontFamily,
    appearance.uiFontSize,
    appearance.uiDensity,
    appearance.fontFamily,
    appearance.prefsHydrated
  ])

  return null
})

function ViewLoadingFallback() {
  return (
    <div className="flex h-full w-full items-center justify-center bg-surface-1">
      <Loader2 className="size-4 animate-spin text-muted-foreground" />
    </div>
  )
}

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
      const inEditor =
        isEditorTarget(e.target) ||
        ((e.target === document.body || e.target === document.documentElement) &&
          isEditorTarget(document.activeElement))
      const inBroadcastInput = isBroadcastInputTarget(e.target)
      const modalBlocking = hasBlockingModalOpen()
      const uiState = useUiStore.getState()
      const lowerKey = e.key.toLowerCase()
      const mac = isMacOS()

      // 全局防止非终端态 Ctrl+R / Cmd+R 误刷新宿主页；仅 preventDefault 不 stopPropagation，让位于编辑器/查看器替换快捷键
      const isReloadShortcut =
        !inTerminal &&
        !e.altKey &&
        !e.shiftKey &&
        (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
        (e.code === 'KeyR' || lowerKey === 'r')
      if (isReloadShortcut) {
        e.preventDefault()
        if (inEditor) return
      }

      // 若存在除命令面板外的模态框，放行给弹窗自身键盘处理
      if (modalBlocking) return

      const bindings = resolveKeybindings(useHostsStore.getState().prefs.keybindings)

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

      // 快捷返回主机管理：非终端且非编辑器/查找条内 Ctrl+H（避免拦截 Bash/Vim 终端退格与编辑器替换）或 Alt+0
      if (
        !inEditable &&
        ((!mac &&
          e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          !e.shiftKey &&
          (e.code === 'KeyH' || lowerKey === 'h') &&
          !inTerminal &&
          !inEditor) ||
          (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.key === '0'))
      ) {
        e.preventDefault()
        e.stopPropagation()
        uiState.setActiveView('hosts')
        useSessionsStore.getState().switchToHosts()
        return
      }

      // 全局兜底：Ctrl/Cmd+Shift+T 恢复最近关闭的会话标签页
      if (
        !inEditable &&
        (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
        e.shiftKey &&
        !e.altKey &&
        lowerKey === 't'
      ) {
        const sess = useSessionsStore.getState()
        if (sess.closedTabsStack.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          uiState.setActiveView('session')
          void sess
            .reopenLastClosedTab()
            .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          return
        }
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

      // 焦点在编辑器、大文件查看器或查找替换条内时（含只读态与按钮焦点），放行全部 terminal.* 避免截胡
      if (inEditor && matched.startsWith('terminal.')) {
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
          uiState.setActiveView('session')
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
          uiState.setActiveView('session')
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
    hasAuthPrompt,
    quickThemeOpen,
    globalTransferOpen,
    hasSftpConflict,
    appLocked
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
      hasAuthPrompt: s.authPromptQueue.length > 0,
      quickThemeOpen: s.quickThemeOpen,
      globalTransferOpen: s.globalTransferOpen,
      hasSftpConflict: s.sftpConflictQueue.length > 0,
      appLocked: s.appLockStatus.enabled && s.appLockStatus.locked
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
      {quickThemeOpen && <LazyQuickThemePopover />}
      {hasSftpConflict && <LazySftpConflictDialog />}
      {globalTransferOpen && <LazyGlobalTransferCenter />}
      {appLocked && <LazyAppLockOverlay />}
    </Suspense>
  )
})

function PiDrawerSkeleton() {
  const width = useHostsStore((s) => s.prefs.aiDrawerWidth) || 420
  return (
    <aside
      style={{ width: `${width}px` }}
      className="flex h-full shrink-0 flex-col border-l border-line-subtle bg-surface-1"
    >
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-line-subtle px-3">
        <div className="h-4 w-28 animate-pulse rounded bg-hover" />
        <div className="flex items-center gap-1.5">
          <div className="size-5 animate-pulse rounded bg-hover" />
          <div className="size-5 animate-pulse rounded bg-hover" />
        </div>
      </div>
      <div className="flex-1 p-3">
        <div className="h-20 animate-pulse rounded-md bg-surface-2" />
      </div>
    </aside>
  )
}

/** AI 抽屉停泊保活槽：首屏稳定后静默预挂载隐藏态组件树，首次点击零挂载卡顿；打开后持续保活 */
const LazyPiDrawerSlot = memo(function LazyPiDrawerSlot() {
  const open = useUiStore((s) => s.piDrawerOpen)
  const [premounted, setPremounted] = useState(open)

  useEffect(() => {
    if (open && !premounted) {
      setPremounted(true)
    }
  }, [open, premounted])

  useEffect(() => {
    if (premounted) return
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    let cancelled = false
    let idleId = 0
    const mountSilently = () => {
      void preloadPiAgentDrawer()
        .then(() => {
          if (!cancelled) setPremounted(true)
        })
        .catch(() => {})
    }
    const timerId = window.setTimeout(() => {
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(mountSilently, { timeout: 1200 })
      } else {
        mountSilently()
      }
    }, 450)
    return () => {
      cancelled = true
      window.clearTimeout(timerId)
      if (idleId && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleId)
      }
    }
  }, [premounted])

  if (!open && !premounted) return null
  return (
    <Suspense fallback={open ? <PiDrawerSkeleton /> : null}>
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

const MobileVaultNavBar = memo(function MobileVaultNavBar({
  activeView,
  showExtensions
}: {
  activeView: GlobalActiveView
  showExtensions: boolean
}) {
  const { isZh } = useI18n()
  const switchTo = (view: GlobalActiveView) => {
    useUiStore.getState().setActiveView(view)
    if (view === 'hosts') useSessionsStore.getState().switchToHosts()
    else if (view === 'services') useSessionsStore.getState().switchToServices()
  }

  const items = [
    { id: 'hosts' as const, label: isZh ? '主机' : 'Hosts', icon: Server },
    { id: 'sftp-dual' as const, label: isZh ? '文件' : 'Files', icon: FolderSync },
    { id: 'tunnels' as const, label: isZh ? '隧道' : 'Tunnels', icon: Network },
    { id: 'keychain' as const, label: isZh ? '钥匙串' : 'Keys', icon: KeyRound },
    { id: 'logs' as const, label: isZh ? '日志' : 'Logs', icon: ScrollText },
    ...(showExtensions ? [{ id: 'services' as const, label: isZh ? '服务' : 'Services', icon: Radar }] : [])
  ]

  return (
    <nav
      aria-label="移动端资产导航"
      className="flex h-12 shrink-0 items-center justify-around border-t border-line-subtle bg-surface-1 px-1 pb-safe"
    >
      {items.map((item) => {
        const Icon = item.icon
        const active = activeView === item.id
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => switchTo(item.id)}
            aria-current={active ? 'page' : undefined}
            className={
              active
                ? 'flex min-w-12 flex-col items-center justify-center gap-0.5 rounded-md px-2 py-1 text-[11px] font-medium text-brand'
                : 'flex min-w-12 flex-col items-center justify-center gap-0.5 rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground'
            }
          >
            <Icon className="size-4" />
            <span>{item.label}</span>
          </button>
        )
      })}
    </nav>
  )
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
  const { sessionActiveView, activeTabId, tabs, hasSessions } = useSessionsStore(
    useShallow((s) => ({
      sessionActiveView: s.activeView,
      activeTabId: s.activeTabId,
      tabs: s.tabs,
      hasSessions: s.sessions.length > 0
    }))
  )
  const { uiActiveView, hasStartupNotice } = useUiStore(
    useShallow((s) => ({
      uiActiveView: s.activeView,
      hasStartupNotice: Boolean(
        s.crashSummary ||
          (s.devImportStatus?.isDevBuild &&
            s.devImportStatus.eligible &&
            s.devImportStatus.hasReleaseData &&
            s.devImportStatus.currentEmpty &&
            !s.devImportStatus.alreadyImported)
      )
    }))
  )
  const showExtensions = useHostsStore((s) => s.prefs.showExtensions)
  const verticalTabs = useHostsStore((s) => s.prefs.verticalTabs)
  const isMobile = useIsMobileViewport()

  const activeView: GlobalActiveView =
    uiActiveView === 'sftp-dual' ||
    uiActiveView === 'tunnels' ||
    uiActiveView === 'keychain' ||
    uiActiveView === 'logs'
      ? uiActiveView
      : sessionActiveView

  const [mountedViews, setMountedViews] = useState<Set<GlobalActiveView>>(() => new Set())
  useEffect(() => {
    if (
      activeView === 'services' ||
      activeView === 'sftp-dual' ||
      activeView === 'tunnels' ||
      activeView === 'keychain' ||
      activeView === 'logs'
    ) {
      setMountedViews((prev) => {
        if (prev.has(activeView)) return prev
        const next = new Set(prev)
        next.add(activeView)
        return next
      })
    }
  }, [activeView])

  useEffect(() => {
    let raf1 = 0
    let raf2 = 0
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        void backendApi.notifyUIReady().catch(() => {})
      })
    })
    return () => {
      if (raf1) window.cancelAnimationFrame(raf1)
      if (raf2) window.cancelAnimationFrame(raf2)
    }
  }, [])

  useEffect(() => {
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    let idleId = 0
    let timerId = 0
    const prefetch = () => {
      void Promise.allSettled([
        import('@/components/services/ServiceMonitorView'),
        import('@/components/sftp/SftpDualWorkspace'),
        import('@/components/vault/TunnelPanel'),
        import('@/components/vault/KeychainPanel'),
        import('@/components/terminal/SessionLogsModal'),
        import('@/components/workspace/SessionWorkspace'),
        import('@/components/terminal/TerminalPortalHost')
      ])
    }
    timerId = window.setTimeout(() => {
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(prefetch, { timeout: 1500 })
      } else {
        prefetch()
      }
    }, 700)
    return () => {
      window.clearTimeout(timerId)
      if (idleId && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleId)
      }
    }
  }, [])

  // 当新开连接或切换会话标签进入 session 态时，自动把 uiActiveView 同步切回 session
  const prevTabIdRef = useRef<string | null>(activeTabId)
  const prevTabCountRef = useRef<number>(tabs.length)
  useEffect(() => {
    const tabActivated =
      sessionActiveView === 'session' &&
      (activeTabId !== prevTabIdRef.current || tabs.length > prevTabCountRef.current)
    prevTabIdRef.current = activeTabId
    prevTabCountRef.current = tabs.length
    if (tabActivated && useUiStore.getState().activeView !== 'session') {
      useUiStore.getState().setActiveView('session')
    }
  }, [activeTabId, tabs.length, sessionActiveView])

  // 纯 SSH 核心事件 + MCP 常驻审批与联动事件 + 交互认证挑战 + 冲突/锁屏/系统唤起/原生关窗拦截监听
  useEffect(() => {
    useHostsStore.getState().initEvents()
    useHostProbesStore.getState().initEvents()
    useSessionsStore.getState().initEvents()
    useTelemetryStore.getState().initEvents()
    useUiStore.getState().initAuthPromptEvents()
    useMcpStore.getState().initEvents()
    usePiStore.getState().initEvents()

    // 分级空闲预热 AI 抽屉：
    // 1) 首帧后 500ms 先完成纯本地轻量数据（代码分块、配置、磁盘模型缓存、历史会话与技能）；
    // 2) 1800ms 空闲后再启动较重的后台 ACP 常驻进程，避免刚启动就点助手按钮时抢占 CPU。
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    let lightTimer: number | null = null
    let lightIdleId: number | null = null
    let procTimer: number | null = null
    let procIdleId: number | null = null

    const warmupAiLight = () => {
      void preloadPiAgentDrawer()
      const pi = usePiStore.getState()
      void pi
        .loadStatusAndConfig()
        .then(() => {
          if (!alive) return
          const st = usePiStore.getState()
          if (st.activeDriverId && st.status?.available && st.models.length === 0 && !st.modelsLoading) {
            void st.loadModels(st.activeDriverId, false).catch(() => {})
          }
        })
        .catch(() => {})
      if (pi.sessions.length === 0 && !pi.sessionsLoading) {
        void pi.loadSessions('').catch(() => {})
      }
      if (pi.skills.length === 0 && !pi.skillsLoading) {
        void pi.loadSkills().catch(() => {})
      }
    }

    const warmupAiProcess = () => {
      if (!alive) return
      const st = usePiStore.getState()
      if (st.activeDriverId && st.status?.available) {
        void st.warmupDriver(st.activeDriverId)
      }
    }

    lightTimer = window.setTimeout(() => {
      if (typeof w.requestIdleCallback === 'function') {
        lightIdleId = w.requestIdleCallback(warmupAiLight, { timeout: 1200 })
      } else {
        warmupAiLight()
      }
    }, 500)

    procTimer = window.setTimeout(() => {
      if (typeof w.requestIdleCallback === 'function') {
        procIdleId = w.requestIdleCallback(warmupAiProcess, { timeout: 3000 })
      } else {
        warmupAiProcess()
      }
    }, 1800)

    // 初始化应用锁状态与订阅后端推送
    void vaultOpsApi
      .getAppLockStatus()
      .then((st) => {
        if (st) useUiStore.getState().setAppLockStatus(st)
      })
      .catch(() => {})
    const offAppLockStatus = vaultOpsApi.onAppLockStatus((st) => {
      if (st) useUiStore.getState().setAppLockStatus(st)
    })

    // 预加载钥匙串/身份/代理档案与上次会话占位拓扑（不触发连接风暴）并消费冷启动命令行意图
    let alive = true
    void (async () => {
      try {
        if (useHostsStore.getState().hosts.length === 0) {
          await useHostsStore.getState().refreshList().catch(() => {})
        }
        if (!alive) return
        const [keys, ids, proxies] = await Promise.all([
          vaultOpsApi.listCredentialKeys().catch(() => null),
          vaultOpsApi.listIdentities().catch(() => null),
          vaultOpsApi.listProxyProfiles().catch(() => null)
        ])
        if (!alive) return
        if (keys) useHostsStore.getState().setKeychains(keys)
        if (ids) useHostsStore.getState().setIdentities(ids)
        if (proxies) useHostsStore.getState().setProxyProfiles(proxies)

        await useSessionsStore.getState().restoreWorkspaceSnapshot().catch(() => 0)

        const intent = await backendApi.consumePendingLaunchIntent().catch(() => null)
        if (!alive) return
        const curLock = useUiStore.getState().appLockStatus
        if (!(curLock.enabled && curLock.locked)) {
          if (intent?.openDir) {
            useUiStore.getState().setActiveView('session')
            void useSessionsStore
              .getState()
              .openLocalTerminal('', intent.openDir)
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          } else if (intent?.sshReq?.host) {
            const req = intent.sshReq
            const portSuffix = req.port && req.port !== 22 ? `:${req.port}` : ''
            const initial = req.username ? `${req.username}@${req.host}${portSuffix}` : `${req.host}${portSuffix}`
            useUiStore.getState().openQuickConnectModal(initial)
          }
          // 启动后非阻塞检查崩溃摘要与开发版只读导入引导
          void backendApi
            .getLastCrashSummary()
            .then((summary) => {
              if (alive && summary) useUiStore.getState().setCrashSummary(summary)
            })
            .catch(() => {})
          void backendApi
            .checkDevReleaseImport()
            .then((status) => {
              if (
                alive &&
                status?.isDevBuild &&
                status.eligible &&
                status.hasReleaseData &&
                status.currentEmpty &&
                !status.alreadyImported
              ) {
                useUiStore.getState().setDevImportStatus(status)
              }
            })
            .catch(() => {})
        }
      } catch {
        // 忽略非桌面模式初始化降级
      }
    })()

    // 应用锁空闲活动节流上报（仅在启用且未锁定时每 30 秒刷新）
    let lastActivityTouch = 0
    const touchIdleActivity = () => {
      const st = useUiStore.getState().appLockStatus
      if (!st.enabled || st.locked) return
      const now = Date.now()
      if (now - lastActivityTouch < 30_000) return
      lastActivityTouch = now
      void vaultOpsApi.touchAppLockActivity().catch(() => {})
    }
    window.addEventListener('pointerdown', touchIdleActivity, { passive: true })
    window.addEventListener('keydown', touchIdleActivity, { passive: true })

    // SFTP 冲突事件在顶层常驻监听，避免冷启动未挂载弹窗前漏收事件
    const offSftpConflict = onEvent<SftpConflictItem>('sftp:conflict', (item) => {
      if (!item?.transferId) return
      useUiStore.getState().enqueueSftpConflict(item)
    })

    // 锁屏门禁判断辅助：锁定时彻底拦断所有外部唤醒、托盘快连、右键与深链接穿透
    const isAppLocked = () => {
      const st = useUiStore.getState().appLockStatus
      return Boolean(st.enabled && st.locked)
    }

    // 响应顶栏 / 命令面板 / AI 一键协助安装的「打开本地终端」事件
    const onOpenLocalTerminal = (ev: Event) => {
      if (isAppLocked()) return
      ev.preventDefault()
      const detail = (
        ev as CustomEvent<{
          profileId?: string
          cwd?: string
          initialCommand?: string
        }>
      ).detail
      useUiStore.getState().setActiveView('session')
      void useSessionsStore
        .getState()
        .openLocalTerminal(
          detail?.profileId ?? '',
          detail?.cwd ?? '',
          100,
          30,
          detail?.initialCommand
        )
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    }
    window.addEventListener('arcssh:open-local-terminal', onOpenLocalTerminal)

    // 响应顶栏「立即锁定」事件
    const onLockApp = () => {
      void vaultOpsApi
        .lockApp()
        .then((st) => {
          if (st) useUiStore.getState().setAppLockStatus(st)
        })
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    }
    window.addEventListener('arcssh:lock-app', onLockApp)

    // 响应终端 OSC 7337 远端反向唤起本机 IDE（VS Code / Cursor / Windsurf / Zed）
    const onOsc7337 = (ev: Event) => {
      if (isAppLocked()) return
      const detail = (
        ev as CustomEvent<{ sessionId?: string; shellId?: string; payload?: string }>
      ).detail
      if (!detail?.sessionId || !detail?.payload) return
      void sftpExtApi
        .sftpHandleOsc7337(detail.sessionId, detail.payload)
        .then((msg) => {
          if (msg) toast.success(msg)
        })
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    }
    window.addEventListener('arcssh:osc-7337', onOsc7337)

    // 响应 Windows 资源管理器右键 / 二次实例 --open-dir 与 ssh:// 协议转发
    const offOsOpenDir = onEvent<string>('os:open-dir', (dir) => {
      if (isAppLocked() || !dir) return
      useUiStore.getState().setActiveView('session')
      void useSessionsStore
        .getState()
        .openLocalTerminal('', dir)
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    })

    const offOsOpenLocalShell = onEvent<{
      profile?: string
      directory?: string
      reuseWindow?: boolean
    }>('os:open-local-shell', (payload) => {
      if (isAppLocked()) return
      useUiStore.getState().setActiveView('session')
      void useSessionsStore
        .getState()
        .openLocalTerminal(payload?.profile ?? '', payload?.directory ?? '')
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    })

    const offUpdateStatus = onEvent<UpdateApplyStatus>('update:status', (status) => {
      if (!status) return
      useUiStore.getState().setUpdateStatus(status)
      if (status.state === 'ready' && !useUiStore.getState().settingsModalOpen) {
        toast.success(
          status.message || `新版本 ${status.version || ''} 已就绪，可在「设置 → 关于」中重启应用`
        )
      }
    })

    const offOsSshDeepLink = onEvent<QuickConnectRequest>('os:ssh-deeplink', (req) => {
      if (isAppLocked() || !req?.host) return
      const portSuffix = req.port && req.port !== 22 ? `:${req.port}` : ''
      const initial = req.username ? `${req.username}@${req.host}${portSuffix}` : `${req.host}${portSuffix}`
      useUiStore.getState().openQuickConnectModal(initial)
    })

    const onAskAi = (ev: Event) => {
      if (isAppLocked()) return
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
      if (isAppLocked()) return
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
      if (isAppLocked() || !hostId) return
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
      alive = false
      if (lightTimer !== null) window.clearTimeout(lightTimer)
      if (lightIdleId !== null && typeof w.cancelIdleCallback === 'function') {
        w.cancelIdleCallback(lightIdleId)
      }
      if (procTimer !== null) window.clearTimeout(procTimer)
      if (procIdleId !== null && typeof w.cancelIdleCallback === 'function') {
        w.cancelIdleCallback(procIdleId)
      }
      offAppLockStatus()
      offSftpConflict()
      offOsOpenDir()
      offOsOpenLocalShell()
      offUpdateStatus()
      offOsSshDeepLink()
      offQuitReq()
      offTrayAction()
      offTrayConnectHost()
      offPrefsUpdated()
      window.removeEventListener('pointerdown', touchIdleActivity)
      window.removeEventListener('keydown', touchIdleActivity)
      window.removeEventListener('arcssh:open-local-terminal', onOpenLocalTerminal)
      window.removeEventListener('arcssh:lock-app', onLockApp)
      window.removeEventListener('arcssh:osc-7337', onOsc7337)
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
        {hasStartupNotice && (
          <Suspense fallback={null}>
            <LazyStartupNoticesBanner />
          </Suspense>
        )}

        <main className="relative min-h-0 flex flex-1 overflow-hidden">
          {!isMobile && activeView !== 'session' && (
            <VaultNavSidebar activeView={activeView} />
          )}
          {!isMobile && verticalTabs && activeView === 'session' && tabs.length > 0 && (
            <Suspense fallback={null}>
              <LazyVerticalTabRail />
            </Suspense>
          )}
          <div className="min-w-0 flex-1 overflow-hidden arc-pane-contain">
            <div
              className={
                activeView === 'hosts'
                  ? 'h-full w-full arc-pane-contain'
                  : 'hidden arc-pane-contain'
              }
            >
              <HostManagerView visible={activeView === 'hosts'} />
            </div>

            {showExtensions && (mountedViews.has('services') || activeView === 'services') && (
              <div
                className={
                  activeView === 'services'
                    ? 'h-full w-full arc-pane-contain'
                    : 'hidden arc-pane-contain'
                }
              >
                <Suspense fallback={<ViewLoadingFallback />}>
                  <LazyServiceMonitorView visible={activeView === 'services'} />
                </Suspense>
              </div>
            )}

            {(mountedViews.has('sftp-dual') || activeView === 'sftp-dual') && (
              <div
                className={
                  activeView === 'sftp-dual'
                    ? 'h-full w-full arc-pane-contain'
                    : 'hidden arc-pane-contain'
                }
              >
                <Suspense fallback={<ViewLoadingFallback />}>
                  <LazySftpDualWorkspace visible={activeView === 'sftp-dual'} />
                </Suspense>
              </div>
            )}

            {(mountedViews.has('tunnels') || activeView === 'tunnels') && (
              <div
                className={
                  activeView === 'tunnels'
                    ? 'h-full w-full arc-pane-contain'
                    : 'hidden arc-pane-contain'
                }
              >
                <Suspense fallback={<ViewLoadingFallback />}>
                  <LazyTunnelPanel visible={activeView === 'tunnels'} />
                </Suspense>
              </div>
            )}

            {(mountedViews.has('keychain') || activeView === 'keychain') && (
              <div
                className={
                  activeView === 'keychain'
                    ? 'h-full w-full arc-pane-contain'
                    : 'hidden arc-pane-contain'
                }
              >
                <Suspense fallback={<ViewLoadingFallback />}>
                  <LazyKeychainPanel visible={activeView === 'keychain'} />
                </Suspense>
              </div>
            )}

            {(mountedViews.has('logs') || activeView === 'logs') && (
              <div
                className={
                  activeView === 'logs'
                    ? 'h-full w-full arc-pane-contain'
                    : 'hidden arc-pane-contain'
                }
              >
                <Suspense fallback={<ViewLoadingFallback />}>
                  <LazySessionLogsPanel visible={activeView === 'logs'} />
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

        {isMobile && activeView !== 'session' && (
          <MobileVaultNavBar activeView={activeView} showExtensions={showExtensions} />
        )}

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
