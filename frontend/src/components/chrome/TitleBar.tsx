import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  ArrowUpDown,
  Bot,
  ChevronDown,
  Copy,
  CopyPlus,
  Edit3,
  FileCode2,
  History,
  Home,
  Leaf,
  Lock,
  Minus,
  Palette,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Square,
  Terminal,
  TerminalSquare,
  X,
  Zap
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import {
  backendApi,
  isWailsRuntime,
  quitApp,
  windowIsMaximised,
  windowMinimise,
  windowToggleMaximise
} from '@/api/backend'
import { DistroAvatar } from '@/components/host/DistroAvatar'
import { useI18n } from '@/lib/i18n'
import { buildEyeCareTogglePatch, useEffectiveShellTheme } from '@/lib/themes'
import { formatShortcutDisplay, resolveKeybindings } from '@/lib/keybindings'
import { REOPEN_CLOSED_TAB_SHORTCUT, reopenClosedTab, useWorkspaceClose } from '@/lib/workspaceActions'
import { isDesktopShell, isLinux, isMacOS, useIsMobileViewport } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { formatHostAddress } from '@/lib/hostAddress'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { useHostsStore } from '@/stores/hostsStore'
import { preloadPiAgentDrawer } from '@/components/pi/preloadDrawer'
import {
  countLeafPanes,
  findLeafPane,
  getSessionsClosedByOtherTabs,
  getSessionsClosedByPane,
  getSessionsClosedByTab,
  getSessionsClosedByTabsToRight,
  useSessionsStore,
  type WorkspaceTab
} from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import {
  getDirtyEditorFiles,
  saveAllDirtyEditors,
  useUiStore,
  type GlobalActiveView
} from '@/stores/uiStore'
import type { HostSummary } from '@/types/arcssh'
import { McpQuickPopover } from '@/components/mcp/McpQuickPopover'
import { AppModal, PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const HOST_ENV_DOT: Record<string, string> = {
  red: 'bg-env-red',
  orange: 'bg-env-orange',
  blue: 'bg-env-blue',
  green: 'bg-env-green',
  purple: 'bg-env-purple'
}

const HOST_ENV_LABEL: Record<string, { zh: string; en: string }> = {
  red: { zh: '生产', en: 'Prod' },
  orange: { zh: '预发', en: 'Staging' },
  blue: { zh: '测试', en: 'Test' },
  green: { zh: '开发', en: 'Dev' },
  purple: { zh: '核心', en: 'Core' }
}

function formatTooltipWithShortcut(label: string, shortcut: string): string {
  return shortcut ? `${label} (${shortcut})` : label
}

/** 会话圆点只表示连接状态（绿=已连 / 黄闪=连接中 / 红=断开），彻底消除与生产红色环境标的歧义 */
function statusDotClass(status?: string): string {
  if (status === 'connected') return 'bg-success'
  if (status === 'connecting') return 'arc-status-pulse bg-warning text-warning'
  return 'bg-danger'
}

/** 独立极轻修饰键订阅：仅由标签图标槽订阅，按住 Ctrl/⌘ 时原地切换 1–9 数字角标，零顶栏重渲染 */
const modKeyListeners = new Set<(pressed: boolean) => void>()
let modKeyPressed = false
let modKeyAttached = false

function setModKeyState(next: boolean) {
  if (modKeyPressed === next) return
  modKeyPressed = next
  modKeyListeners.forEach((fn) => fn(next))
}

function attachGlobalModKeyListeners() {
  if (modKeyAttached || typeof window === 'undefined') return
  modKeyAttached = true
  const mac = isMacOS()
  const isTargetMod = (e: KeyboardEvent) => (mac ? e.key === 'Meta' : e.key === 'Control')
  window.addEventListener('keydown', (e) => {
    if (isTargetMod(e) && !e.altKey && !e.shiftKey) setModKeyState(true)
  })
  window.addEventListener('keyup', (e) => {
    if (isTargetMod(e)) setModKeyState(false)
  })
  window.addEventListener('blur', () => setModKeyState(false))
}

function useModKeyHeld(): boolean {
  const [held, setHeld] = useState(modKeyPressed)
  useEffect(() => {
    attachGlobalModKeyListeners()
    modKeyListeners.add(setHeld)
    setHeld(modKeyPressed)
    return () => {
      modKeyListeners.delete(setHeld)
    }
  }, [])
  return held
}

/** 随 --brand 染色的精致矢量弧形终端品牌徽标 */
function ArcBrandLogo({ size = 18 }: { size?: number }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-[5px] shadow-[inset_0_1px_0_rgba(255,255,255,0.28)]"
      style={{
        width: size,
        height: size,
        background: 'linear-gradient(135deg, var(--brand) 0%, color-mix(in srgb, var(--brand) 72%, #111827) 100%)',
        color: 'var(--brand-foreground)'
      }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" width={Math.round(size * 0.72)} height={Math.round(size * 0.72)}>
        <path
          d="M5.5 16.5C7 9.5 11.2 6.5 18.5 6.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinecap="round"
        />
        <path
          d="M8.5 13l3.2 2.4-3.2 2.4"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <line
          x1="13.5"
          y1="17.8"
          x2="18.5"
          y2="17.8"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
      </svg>
    </span>
  )
}

/** 标签图标槽：平时展示发行版彩色头像 + 连接状态微点，按住 Ctrl/⌘ 时原地变为 1–9 数字角标 */
const TabLeadingSlot = memo(function TabLeadingSlot({
  index,
  hostId,
  hostName,
  osHint,
  tags,
  isLocal,
  status,
  isActive
}: {
  index: number
  hostId?: string
  hostName?: string
  osHint?: string
  tags?: string[]
  isLocal?: boolean
  status?: string
  isActive?: boolean
}) {
  const modHeld = useModKeyHeld()
  const osName = useHostProbesStore((s) => (hostId ? s.probes[hostId]?.osName : undefined))

  if (modHeld && index >= 0 && index < 9) {
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-brand font-mono text-[10px] font-bold leading-none tabular-nums text-brand-foreground">
        {index + 1}
      </span>
    )
  }

  return (
    <span className="relative inline-flex shrink-0 items-center justify-center">
      {isLocal ? (
        <span className="inline-flex size-4 items-center justify-center rounded-[4px] bg-surface-3 text-foreground">
          <TerminalSquare className="size-3" />
        </span>
      ) : (
        <DistroAvatar
          osName={osName}
          osHint={osHint}
          hostName={hostName}
          tags={tags}
          size={16}
          showTitle={false}
        />
      )}
      <span
        className={cn(
          'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-[1.5px]',
          isActive ? 'ring-[var(--tab-connected-bg)]' : 'ring-surface-1',
          statusDotClass(status)
        )}
      />
    </span>
  )
})

const GlobalTransferButton = memo(function GlobalTransferButton({ label }: { label: string }) {
  const open = useUiStore((s) => s.globalTransferOpen)
  const activeCount = useTelemetryStore((s) => {
    let n = 0
    for (const list of Object.values(s.transfersBySession)) {
      for (const item of list) {
        if (item.status === 'running' || item.status === 'paused') n += 1
      }
    }
    return n
  })

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-md"
          variant="ghost"
          aria-label={label}
          aria-pressed={open}
          className={cn('relative', open && 'bg-selected text-foreground')}
          onClick={() => useUiStore.getState().toggleGlobalTransferOpen()}
        >
          <ArrowUpDown className={cn('size-4', activeCount > 0 && 'text-brand')} />
          {activeCount > 0 && (
            <span className="absolute -top-0.5 -right-0.5 inline-flex min-w-3.5 items-center justify-center rounded-full bg-brand px-1 font-mono text-[9px] font-bold leading-3.5 tabular-nums text-brand-foreground">
              {activeCount > 99 ? '99+' : activeCount}
            </span>
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{activeCount > 0 ? `${label} (${activeCount})` : label}</TooltipContent>
    </Tooltip>
  )
})

const EyeCareToggleButton = memo(function EyeCareToggleButton({
  enableLabel,
  disableLabel
}: {
  enableLabel: string
  disableLabel: string
}) {
  const themePrefs = useHostsStore(
    useShallow((s) => ({
      theme: s.prefs.theme,
      themeMode: s.prefs.themeMode,
      darkTheme: s.prefs.darkTheme,
      lightTheme: s.prefs.lightTheme,
      eyeCareTheme: s.prefs.eyeCareTheme
    }))
  )
  const effectiveShellTheme = useEffectiveShellTheme(themePrefs)
  const isEyeCare =
    themePrefs.themeMode === 'eye-care' || Boolean(effectiveShellTheme.eyeCare)
  const label = isEyeCare ? disableLabel : enableLabel
  const handleToggle = useCallback(() => {
    void useHostsStore.getState().updatePrefs(buildEyeCareTogglePatch(themePrefs))
  }, [themePrefs])

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-md"
          variant="ghost"
          aria-label={label}
          aria-pressed={isEyeCare}
          className={cn(isEyeCare && 'bg-selected text-foreground')}
          onClick={handleToggle}
        >
          <Leaf className={cn('size-4', isEyeCare && 'text-brand')} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
})

const QuickThemeButton = memo(function QuickThemeButton({ label }: { label: string }) {
  const open = useUiStore((s) => s.quickThemeOpen)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-md"
          variant="ghost"
          aria-label={label}
          aria-pressed={open}
          className={cn(open && 'bg-selected text-foreground')}
          onClick={() => useUiStore.getState().toggleQuickThemeOpen()}
        >
          <Palette className={cn('size-4', open && 'text-brand')} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
})

const AiAssistantButton = memo(function AiAssistantButton({ label }: { label: string }) {
  const piDrawerOpen = useUiStore((s) => s.piDrawerOpen)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-md"
          variant="ghost"
          aria-label={label}
          aria-pressed={piDrawerOpen}
          className={cn(piDrawerOpen && 'bg-selected text-foreground')}
          onMouseEnter={() => void preloadPiAgentDrawer().catch(() => {})}
          onFocus={() => void preloadPiAgentDrawer().catch(() => {})}
          onClick={() => useUiStore.getState().setPiDrawerOpen(!piDrawerOpen)}
        >
          <Bot className={cn('size-4', piDrawerOpen && 'text-brand')} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
})

/** 标题栏 Props：保留可选字段以兼容跨视图/历史调用 */
export interface TitleBarProps {
  className?: string
  onNavigateHosts?: () => void
  onOpenSftpDual?: () => void
  onOpenTunnels?: () => void
  onOpenKeychain?: () => void
  onOpenLogs?: () => void
  onOpenServices?: () => void
}

export function TitleBar({ className, onNavigateHosts }: TitleBarProps = {}) {
  const { t, isZh } = useI18n()
  const { hosts, customKeybindings, verticalTabs, privacyMask } = useHostsStore(
    useShallow((s) => ({
      hosts: s.hosts,
      customKeybindings: s.prefs.keybindings,
      privacyMask: s.prefs.privacyMask,
      verticalTabs: s.prefs.verticalTabs
    }))
  )

  const { tabs, activeTabId, sessionActiveView, sessionById, hasClosedTabs } = useSessionsStore(
    useShallow((s) => ({
      tabs: s.tabs,
      activeTabId: s.activeTabId,
      sessionActiveView: s.activeView,
      sessionById: s.sessionById,
      hasClosedTabs: s.closedTabsStack.length > 0
    }))
  )

  const { uiActiveView, appLockEnabled } = useUiStore(
    useShallow((s) => ({
      uiActiveView: s.activeView,
      appLockEnabled: s.appLockStatus.enabled
    }))
  )

  // 合并双视图源：若处于新全局视图（sftp-dual/tunnels/keychain/logs）优先以 uiActiveView 为准
  const activeView: GlobalActiveView =
    uiActiveView === 'sftp-dual' ||
    uiActiveView === 'tunnels' ||
    uiActiveView === 'keychain' ||
    uiActiveView === 'logs'
      ? uiActiveView
      : sessionActiveView

  const wails = isWailsRuntime()
  const macOS = isMacOS()
  const linuxOS = isLinux()
  const desktopShell = isDesktopShell()
  const isMobile = useIsMobileViewport()

  const compactNav = activeView === 'session' && !isMobile

  const navigateGlobalView = useCallback(
    (view: GlobalActiveView) => {
      useUiStore.getState().setActiveView(view)
      if (view === 'hosts') {
        useSessionsStore.getState().switchToHosts()
        onNavigateHosts?.()
      } else if (view === 'services') {
        useSessionsStore.getState().switchToServices()
      }
    },
    [onNavigateHosts]
  )

  const openLocalTerminal = useCallback(() => {
    window.dispatchEvent(new CustomEvent('arcssh:open-local-terminal'))
  }, [])

  const [maximised, setMaximised] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null)
  const [dropTargetIdx, setDropTargetIdx] = useState<number | null>(null)
  const [renameTarget, setRenameTarget] = useState<{ tabId: string; value: string } | null>(null)
  const [inlineRename, setInlineRename] = useState<{ tabId: string; value: string } | null>(null)
  const { pendingClose, setPendingClose, runWithDirtyCheck } = useWorkspaceClose()
  const [closeBusy, setCloseBusy] = useState(false)
  const inlineInputRef = useRef<HTMLInputElement | null>(null)

  // 标签栏滚轮横滚、边缘渐隐遮罩与溢出下拉状态
  const tabScrollRef = useRef<HTMLDivElement | null>(null)
  const [tabFade, setTabFade] = useState<'none' | 'left' | 'right' | 'both'>('none')
  const [tabsOverflowing, setTabsOverflowing] = useState(false)

  const syncTabOverflow = useCallback(() => {
    const el = tabScrollRef.current
    if (!el) return
    const overflow = el.scrollWidth - el.clientWidth > 4
    setTabsOverflowing(overflow)
    if (!overflow) {
      setTabFade('none')
      return
    }
    const canLeft = el.scrollLeft > 4
    const canRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 4
    setTabFade(canLeft && canRight ? 'both' : canLeft ? 'left' : canRight ? 'right' : 'none')
  }, [])

  useEffect(() => {
    syncTabOverflow()
    const el = tabScrollRef.current
    if (!el) return
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncTabOverflow) : null
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [tabs.length, activeView, syncTabOverflow])

  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showMacTrafficLightInset = macOS && desktopShell && !isFullscreen && !isMobile
  const showWindowsCaptionButtons = !macOS && !linuxOS && !isMobile

  const hostMetaMap = useMemo(() => {
    const map: Record<string, HostSummary> = {}
    for (const h of hosts) {
      map[h.id] = h
    }
    return map
  }, [hosts])

  const quickHosts = useMemo(() => {
    return [...hosts]
      .sort(
        (a, b) =>
          (b.lastConnectedAt || 0) - (a.lastConnectedAt || 0) ||
          (b.useCount || 0) - (a.useCount || 0)
      )
      .slice(0, 8)
  }, [hosts])

  const { paletteShortcutText, settingsShortcutText } = useMemo(() => {
    const resolved = resolveKeybindings(customKeybindings)
    const paletteRaw = resolved['app.commandPalette']
    const settingsRaw = resolved['app.settings']
    return {
      paletteShortcutText: paletteRaw ? formatShortcutDisplay(paletteRaw) : '',
      settingsShortcutText: settingsRaw ? formatShortcutDisplay(settingsRaw) : ''
    }
  }, [customKeybindings])

  // 180ms 防抖检查最大化与全屏状态，避免窗口缩放期间高频触发原生 IPC
  useEffect(() => {
    const checkFullscreen = () => {
      const full =
        Boolean(document.fullscreenElement) ||
        (macOS &&
          desktopShell &&
          Math.abs(window.innerHeight - window.screen.height) < 2 &&
          Math.abs(window.innerWidth - window.screen.width) < 2)
      setIsFullscreen(full)
    }

    checkFullscreen()
    if (wails) void windowIsMaximised().then(setMaximised)

    const onResize = () => {
      if (resizeTimerRef.current !== null) clearTimeout(resizeTimerRef.current)
      resizeTimerRef.current = setTimeout(() => {
        resizeTimerRef.current = null
        checkFullscreen()
        if (wails) void windowIsMaximised().then(setMaximised)
      }, 180)
    }

    window.addEventListener('resize', onResize)
    document.addEventListener('fullscreenchange', checkFullscreen)
    return () => {
      window.removeEventListener('resize', onResize)
      document.removeEventListener('fullscreenchange', checkFullscreen)
      if (resizeTimerRef.current !== null) clearTimeout(resizeTimerRef.current)
    }
  }, [wails, macOS, desktopShell])

  const handleCloseTab = useCallback(
    async (tab: WorkspaceTab) => {
      if (tab.pinned) {
        toast.info(
          isZh ? '该标签已固定，请先取消固定后再关闭' : 'This tab is pinned. Unpin it before closing.'
        )
        return
      }
      const affected = getSessionsClosedByTab(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck(
        isZh ? '关闭标签前保存修改' : 'Save changes before closing tab',
        affected,
        async () => {
          await useSessionsStore.getState().closeTab(tab.tabId)
        }
      )
    },
    [runWithDirtyCheck, isZh]
  )

  const handleCloseOtherTabs = useCallback(
    async (tab: WorkspaceTab) => {
      const affected = getSessionsClosedByOtherTabs(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck(
        isZh ? '关闭其他标签前保存修改' : 'Save changes before closing other tabs',
        affected,
        async () => {
          await useSessionsStore.getState().closeOtherTabs(tab.tabId)
        }
      )
    },
    [runWithDirtyCheck, isZh]
  )

  const handleCloseTabsToRight = useCallback(
    async (tab: WorkspaceTab) => {
      const affected = getSessionsClosedByTabsToRight(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck(
        isZh ? '关闭右侧标签前保存修改' : 'Save changes before closing tabs to the right',
        affected,
        async () => {
          await useSessionsStore.getState().closeTabsToRight(tab.tabId)
        }
      )
    },
    [runWithDirtyCheck, isZh]
  )

  // 快捷键、终端和焦点模式侧栏共用此入口。迟到的关闭事件不能关掉剩下的窗格。
  useEffect(() => {
    const onRequestClosePane = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tabId: string; paneId: string }>).detail
      if (!detail?.tabId) return
      const state = useSessionsStore.getState()
      const tab = state.tabs.find((t) => t.tabId === detail.tabId)
      if (!tab || !findLeafPane(tab.root, detail.paneId)) return
      const isSinglePane = countLeafPanes(tab.root) <= 1
      if (isSinglePane) {
        void handleCloseTab(tab)
        return
      }
      const affected = getSessionsClosedByPane(state.tabs, detail.tabId, detail.paneId)
      void runWithDirtyCheck(
        isZh ? '关闭窗格前保存修改' : 'Save changes before closing pane',
        affected,
        async () => {
          await useSessionsStore.getState().closePane(detail.tabId, detail.paneId)
        }
      )
    }
    window.addEventListener('arcssh:request-close-pane', onRequestClosePane)
    return () => window.removeEventListener('arcssh:request-close-pane', onRequestClosePane)
  }, [handleCloseTab, runWithDirtyCheck, isZh])

  const handleConfirmSaveAndClose = async () => {
    if (!pendingClose || closeBusy) return
    setCloseBusy(true)
    try {
      const allSaved = await saveAllDirtyEditors(pendingClose.sessionIds)
      if (!allSaved) {
        const remaining = getDirtyEditorFiles(pendingClose.sessionIds)
        toast.warning(
          isZh
            ? '部分文件保存失败或存在冲突，请处理后再关闭'
            : 'Some files failed to save or have conflicts. Resolve them before closing.'
        )
        if (remaining[0]?.sessionId && !remaining[0].modal) {
          useSessionsStore.getState().switchToSession(remaining[0].sessionId)
          useUiStore.getState().setActiveEditorTab(remaining[0].sessionId, remaining[0].remotePath)
        }
        setPendingClose(null)
        return
      }
      const action = pendingClose
      setPendingClose(null)
      await action.execute()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCloseBusy(false)
    }
  }

  const handleConfirmDiscardAndClose = async () => {
    if (!pendingClose || closeBusy) return
    setCloseBusy(true)
    try {
      const action = pendingClose
      setPendingClose(null)
      await action.execute()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCloseBusy(false)
    }
  }

  const handleToggleMax = () => {
    windowToggleMaximise()
    window.setTimeout(() => void windowIsMaximised().then(setMaximised), 90)
  }

  const handleQuitClick = () => {
    if (isWailsRuntime() && useHostsStore.getState().prefs.closeToTray) {
      void backendApi.hideToTray().catch(() => {})
      return
    }
    const hasActive = useSessionsStore
      .getState()
      .sessions.some((s) => s.status === 'connected' || s.status === 'connecting')
    const hasDirty = getDirtyEditorFiles().length > 0
    if (hasActive || hasDirty) {
      useUiStore.getState().setQuitConfirmOpen(true)
    } else if (isWailsRuntime()) {
      void backendApi.forceQuit().catch(() => quitApp())
    } else {
      quitApp()
    }
  }

  const handleQuickConnectHost = async (hostId: string) => {
    try {
      await useSessionsStore.getState().connectHost(hostId, { reuseExisting: true })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDuplicateTab = async (tab: WorkspaceTab) => {
    try {
      await useSessionsStore.getState().duplicateSession(tab.primarySessionId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleReconnectTab = async (tab: WorkspaceTab) => {
    try {
      await useSessionsStore.getState().reconnectSession(tab.primarySessionId)
      toast.success(isZh ? '已重新建立会话连接' : 'Session reconnected')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const submitRename = () => {
    if (!renameTarget) return
    useSessionsStore.getState().renameTab(renameTarget.tabId, renameTarget.value)
    setRenameTarget(null)
  }

  const startInlineRename = (tabId: string, initialValue: string) => {
    setInlineRename({ tabId, value: initialValue })
    requestAnimationFrame(() => {
      inlineInputRef.current?.focus()
      inlineInputRef.current?.select()
    })
  }

  const commitInlineRename = () => {
    if (!inlineRename) return
    useSessionsStore.getState().renameTab(inlineRename.tabId, inlineRename.value)
    setInlineRename(null)
  }

  return (
    <>
      <header
        data-section="titlebar"
        className={cn(
          'arc-window-drag relative flex shrink-0 items-center justify-between gap-2 bg-surface-1 pl-2.5 select-none',
          showWindowsCaptionButtons ? 'pr-0' : 'pr-2.5',
          isMobile ? 'min-h-11 pt-safe' : 'h-[38px]',
          className
        )}
        onDoubleClick={(e) => {
          if (isMobile) return
          if ((e.target as HTMLElement).closest('.arc-window-no-drag')) return
          handleToggleMax()
        }}
      >
        {/* 顶栏底层 1px 分隔线：位于融合会话标签之下，激活标签底边可自然覆盖无缝贴合 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 z-0 h-px bg-line-subtle"
        />

        {/* 左侧：品牌 + 简洁首页切换 + 分隔线 + 融合会话标签流 + 快捷新建 */}
        <div className="relative z-10 flex min-w-0 flex-1 items-center gap-1 self-stretch">
          {showMacTrafficLightInset && <div className="w-[74px] shrink-0" aria-hidden="true" />}

          <button
            type="button"
            onClick={() => navigateGlobalView('hosts')}
            title="ArcSSH"
            className={cn(
              'arc-window-no-drag flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-base font-semibold tracking-[-0.015em] whitespace-nowrap text-foreground transition-colors duration-140 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-brand/35',
              compactNav && 'px-1'
            )}
          >
            <ArcBrandLogo size={18} />
            {!compactNav && <span className="hidden sm:inline">ArcSSH</span>}
          </button>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => navigateGlobalView('hosts')}
                aria-label={t('nav.hosts')}
                aria-current={activeView === 'hosts' ? 'page' : undefined}
                className={cn(
                  'arc-window-no-drag inline-flex shrink-0 items-center gap-1.5 rounded-md text-sm whitespace-nowrap transition-[color,background-color,padding,transform] duration-130 ease-[var(--ease-press)] active:scale-[0.98] outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
                  isMobile ? 'h-8 px-2.5' : compactNav ? 'size-7 justify-center px-0' : 'h-7 px-2',
                  activeView === 'hosts'
                    ? 'bg-selected/85 font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                <Home
                  className={cn(
                    'size-3.5 shrink-0',
                    activeView === 'hosts' ? 'text-brand' : 'text-muted-foreground'
                  )}
                />
                {!compactNav && <span>{isZh ? '首页' : 'Home'}</span>}
              </button>
            </TooltipTrigger>
            <TooltipContent>{t('nav.hosts')}</TooltipContent>
          </Tooltip>

          <div className="mx-1 h-3.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

          {/* 可拖拽 / 可固定 / 滚轮横滚 / 边缘渐隐融合会话标签（开启垂直标签模式时仅留拖动空白） */}
          {verticalTabs && !isMobile ? (
            <div className="flex min-w-0 flex-1 items-center">
              {tabs.length > 0 && activeView === 'session' && (
                <span className="truncate px-1 text-xs font-medium text-muted-foreground">
                  {(() => {
                    const activeTab = tabs.find((item) => item.tabId === activeTabId)
                    const sess = activeTab ? sessionById[activeTab.primarySessionId] : undefined
                    return activeTab?.title || sess?.hostName || ''
                  })()}
                </span>
              )}
            </div>
          ) : (
          <div
            ref={tabScrollRef}
            onScroll={syncTabOverflow}
            onWheel={(e) => {
              const el = tabScrollRef.current
              if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
              if (el.scrollWidth > el.clientWidth) {
                e.preventDefault()
                el.scrollLeft += e.deltaY
              }
            }}
            className={cn(
              'arc-window-no-drag no-scrollbar relative z-10 flex min-w-0 items-end gap-1 self-stretch overflow-x-auto pt-[5px]',
              tabFade === 'left' && 'arc-tabs-fade-left',
              tabFade === 'right' && 'arc-tabs-fade-right',
              tabFade === 'both' && 'arc-tabs-fade-both'
            )}
          >
            {tabs.map((tab, idx) => {
              const primarySession = sessionById[tab.primarySessionId]
              const isActive = activeView === 'session' && activeTabId === tab.tabId
              const paneCount = countLeafPanes(tab.root)
              const label = tab.title || primarySession?.hostName || (isZh ? 'SSH 会话' : 'SSH Session')
              const hostMeta = primarySession?.hostId
                ? hostMetaMap[primarySession.hostId]
                : undefined
              const isProduction = Boolean(hostMeta?.isProduction)
              const envEntry = hostMeta?.color ? HOST_ENV_LABEL[hostMeta.color] : undefined
              const envLabel = envEntry ? (isZh ? envEntry.zh : envEntry.en) : ''
              const isDropHere =
                dragFromIdx !== null && dropTargetIdx === idx && dragFromIdx !== idx
              const dropSide = isDropHere ? (dragFromIdx > idx ? 'left' : 'right') : null
              const isInlineEditing = inlineRename?.tabId === tab.tabId

              const tabTitle = [
                primarySession
                  ? primarySession.isLocal
                    ? `${label} (${primarySession.localShell || 'Local Shell'})`
                    : `${label} (${primarySession.username}@${formatHostAddress(primarySession.host, primarySession.port, privacyMask)})`
                  : label,
                isProduction
                  ? isZh
                    ? '生产保护'
                    : 'Production'
                  : envLabel
                    ? isZh
                      ? `环境：${envLabel}`
                      : `Env: ${envLabel}`
                    : '',
                isZh ? '双击重命名' : 'Double-click to rename'
              ]
                .filter(Boolean)
                .join(' / ')

              return (
                <ContextMenu key={tab.tabId}>
                  <ContextMenuTrigger asChild>
                    <div
                      role="tab"
                      aria-selected={isActive}
                      tabIndex={0}
                      draggable={!isInlineEditing}
                      onDragStart={(e) => {
                        if (isInlineEditing) {
                          e.preventDefault()
                          return
                        }
                        setDragFromIdx(idx)
                        e.dataTransfer.effectAllowed = 'move'
                        e.dataTransfer.setData('text/plain', tab.tabId)
                      }}
                      onDragOver={(e) => {
                        if (dragFromIdx === null) return
                        e.preventDefault()
                        e.dataTransfer.dropEffect = 'move'
                        if (dropTargetIdx !== idx) setDropTargetIdx(idx)
                      }}
                      onDragLeave={() => {
                        if (dropTargetIdx === idx) setDropTargetIdx(null)
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        if (dragFromIdx !== null && dragFromIdx !== idx) {
                          useSessionsStore.getState().reorderTabs(dragFromIdx, idx)
                        }
                        setDragFromIdx(null)
                        setDropTargetIdx(null)
                      }}
                      onDragEnd={() => {
                        setDragFromIdx(null)
                        setDropTargetIdx(null)
                      }}
                      onClick={() => {
                        useUiStore.getState().setActiveView('session')
                        useSessionsStore.getState().switchToTab(tab.tabId)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          useUiStore.getState().setActiveView('session')
                          useSessionsStore.getState().switchToTab(tab.tabId)
                        }
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation()
                      }}
                      onAuxClick={(e) => {
                        if (e.button === 1) {
                          e.preventDefault()
                          if (!tab.pinned) {
                            void handleCloseTab(tab)
                          }
                        }
                      }}
                      title={tabTitle}
                      className={cn(
                        'group/tab relative inline-flex shrink-0 max-w-52 items-center gap-1.5 overflow-hidden px-2.5 text-base whitespace-nowrap transition-[color,background-color,border-color] duration-130 ease-[var(--ease-out)] outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
                        isMobile ? 'h-8 min-w-24' : isActive ? 'h-[33px] min-w-[112px]' : 'mb-[3px] h-[27px] min-w-[104px]',
                        tab.pinned && 'pr-1.5',
                        isInlineEditing
                          ? 'cursor-text'
                          : dragFromIdx === idx
                            ? 'cursor-grabbing opacity-45'
                            : 'cursor-pointer',
                        isActive
                          ? 'arc-tab-connected rounded-t-[8px] border-x border-t border-[color-mix(in_srgb,var(--foreground)_8%,transparent)] bg-[var(--tab-connected-bg)] font-medium text-foreground shadow-[inset_0_1px_0_color-mix(in_srgb,var(--foreground)_4%,transparent)]'
                          : 'rounded-[6px] bg-transparent font-normal text-muted-foreground hover:bg-hover hover:text-foreground'
                      )}
                    >
                      {dropSide === 'left' && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute top-1 bottom-1 left-0 z-20 w-0.5 rounded-full bg-brand"
                        />
                      )}
                      {dropSide === 'right' && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute top-1 right-0 bottom-1 z-20 w-0.5 rounded-full bg-brand"
                        />
                      )}
                      <TabLeadingSlot
                        index={idx}
                        hostId={primarySession?.hostId}
                        hostName={label}
                        osHint={hostMeta?.osHint}
                        tags={hostMeta?.tags}
                        isLocal={primarySession?.isLocal}
                        status={primarySession?.status}
                        isActive={isActive}
                      />
                      {isProduction && !isInlineEditing && (
                        <span className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1 text-xs font-medium text-danger">
                          {isZh ? '生产' : 'PROD'}
                        </span>
                      )}
                      {isInlineEditing ? (
                        <input
                          ref={inlineInputRef}
                          type="text"
                          value={inlineRename.value}
                          onChange={(e) =>
                            setInlineRename((prev) =>
                              prev ? { ...prev, value: e.target.value } : null
                            )
                          }
                          onClick={(e) => e.stopPropagation()}
                          onDoubleClick={(e) => e.stopPropagation()}
                          onBlur={commitInlineRename}
                          onKeyDown={(e) => {
                            e.stopPropagation()
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              commitInlineRename()
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              setInlineRename(null)
                            }
                          }}
                          className="h-5 w-24 rounded-sm border border-brand bg-surface-2 px-1.5 text-base font-medium text-foreground outline-none ring-2 ring-brand/25"
                        />
                      ) : (
                        <span
                          onDoubleClick={(e) => {
                            e.stopPropagation()
                            startInlineRename(tab.tabId, tab.title ?? label)
                          }}
                          className="min-w-0 flex-1 truncate"
                        >
                          {label}
                        </span>
                      )}
                      {paneCount > 1 && (
                        <span className="shrink-0 rounded-sm bg-hover px-1 font-mono text-xs leading-none tabular-nums text-subtle-foreground">
                          {paneCount}
                        </span>
                      )}
                      {tab.pinned ? (
                        <button
                          type="button"
                          title={isZh ? '已固定（点击取消固定）' : 'Pinned (click to unpin)'}
                          aria-label={t('nav.unpinTab')}
                          onClick={(e) => {
                            e.stopPropagation()
                            useSessionsStore.getState().togglePinTab(tab.tabId)
                          }}
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[color,background-color,transform] duration-120 ease-[var(--ease-press)] active:scale-90 outline-none hover:bg-pressed hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/40"
                        >
                          <Pin className="size-3" />
                        </button>
                      ) : isMobile ? (
                        <button
                          type="button"
                          title={t('nav.closeTab')}
                          aria-label={t('nav.closeTab')}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleCloseTab(tab)
                          }}
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-75 transition-[opacity,background-color,color,transform] duration-120 ease-[var(--ease-press)] active:scale-90 outline-none hover:bg-pressed hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-brand/40"
                        >
                          <X className="size-3" />
                        </button>
                      ) : (
                        <div
                          className={cn(
                            'pointer-events-none absolute inset-y-0 right-0 flex items-center pr-1.5 pl-4 opacity-0 transition-opacity duration-120 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100',
                            isActive
                              ? 'bg-[linear-gradient(to_right,transparent,var(--tab-connected-bg)_38%)]'
                              : 'bg-[linear-gradient(to_right,transparent,var(--surface-1)_38%)]'
                          )}
                        >
                          <button
                            type="button"
                            title={t('nav.closeTab')}
                            aria-label={t('nav.closeTab')}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleCloseTab(tab)
                            }}
                            className="inline-flex size-5 items-center justify-center rounded-[5px] text-muted-foreground transition-[background-color,color,transform] duration-120 ease-[var(--ease-press)] active:scale-90 outline-none hover:bg-pressed hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/35"
                          >
                            <X className="size-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  </ContextMenuTrigger>

                  <ContextMenuContent className="w-44">
                    <ContextMenuItem
                      disabled={!primarySession?.hostId}
                      onSelect={() => void handleDuplicateTab(tab)}
                    >
                      <CopyPlus className="size-3.5" />
                      <span>{isZh ? '复制会话' : 'Duplicate Session'}</span>
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => void handleReconnectTab(tab)}>
                      <RefreshCw className="size-3.5" />
                      <span>{isZh ? '原地重连' : 'Reconnect'}</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      onSelect={() =>
                        setRenameTarget({ tabId: tab.tabId, value: tab.title ?? label })
                      }
                    >
                      <Edit3 className="size-3.5" />
                      <span>{isZh ? '临时重命名' : 'Rename Tab'}</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      onSelect={() => useSessionsStore.getState().togglePinTab(tab.tabId)}
                    >
                      {tab.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                      <span>{tab.pinned ? t('nav.unpinTab') : t('nav.pinTab')}</span>
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      disabled={tabs.length <= 1}
                      onSelect={() => void handleCloseOtherTabs(tab)}
                    >
                      <span>{isZh ? '关闭其他标签' : 'Close Other Tabs'}</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={idx >= tabs.length - 1}
                      onSelect={() => void handleCloseTabsToRight(tab)}
                    >
                      <span>{isZh ? '关闭右侧标签' : 'Close Tabs to Right'}</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={Boolean(tab.pinned)}
                      variant="destructive"
                      onSelect={() => void handleCloseTab(tab)}
                    >
                      <span>{t('nav.closeTab')}</span>
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              )
            })}
          </div>
          )}

          {/* 溢出标签下拉全览 + 本地终端快捷按钮 + 快速直连下拉入口 */}
          <div className="arc-window-no-drag flex shrink-0 items-center gap-0.5">
            {!(verticalTabs && !isMobile) && tabsOverflowing && tabs.length > 0 && (
              <DropdownMenu openOnHover>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-md" aria-label={t('nav.moreTabs')}>
                    <ChevronDown className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-72 w-60 overflow-y-auto">
                  {tabs.map((tab, i) => {
                    const sess = sessionById[tab.primarySessionId]
                    const active = activeView === 'session' && activeTabId === tab.tabId
                    const title = tab.title || sess?.hostName || 'SSH'
                    return (
                      <DropdownMenuItem
                        key={tab.tabId}
                        onClick={() => {
                          useUiStore.getState().setActiveView('session')
                          useSessionsStore.getState().switchToTab(tab.tabId)
                        }}
                      >
                        <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass(sess?.status))} />
                        <span className={cn('flex-1 truncate', active && 'font-semibold text-brand')}>
                          {title}
                        </span>
                        {i < 9 && (
                          <span className="font-mono text-xs text-subtle-foreground tabular-nums">
                            {i + 1}
                          </span>
                        )}
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {!isMobile && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-md"
                    aria-label={t('nav.localTerminal')}
                    onClick={openLocalTerminal}
                  >
                    <TerminalSquare className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t('nav.localTerminal')}</TooltipContent>
              </Tooltip>
            )}

            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size={isMobile ? 'icon-lg' : 'icon-md'}
                      aria-label={t('nav.quickConnect')}
                    >
                      <Plus className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>{t('nav.quickConnect')}</TooltipContent>
              </Tooltip>
              <DropdownMenuContent
                align="start"
                className={hasClosedTabs ? 'w-72 max-w-[calc(100vw-1rem)]' : 'w-60'}
              >
                <DropdownMenuItem
                  onClick={() => useUiStore.getState().openQuickConnectModal('')}
                >
                  <Zap className="size-3.5 text-warning" />
                  <span className="font-medium">{t('nav.quickConnect')}</span>
                </DropdownMenuItem>
                {!isMobile && (
                  <DropdownMenuItem onClick={openLocalTerminal}>
                    <TerminalSquare className="size-3.5 text-info" />
                    <span>{t('nav.localTerminal')}</span>
                  </DropdownMenuItem>
                )}
                {hasClosedTabs && (
                  <DropdownMenuItem onSelect={() => void reopenClosedTab()}>
                    <History className="size-3.5" />
                    <span>{t('nav.reopenClosedTab')}</span>
                    <DropdownMenuShortcut className="shrink-0 pl-1">
                      {formatShortcutDisplay(REOPEN_CLOSED_TAB_SHORTCUT)}
                    </DropdownMenuShortcut>
                  </DropdownMenuItem>
                )}
                {quickHosts.length > 0 && <DropdownMenuSeparator />}
                {quickHosts.map((h) => {
                  const dotCls = h.color ? HOST_ENV_DOT[h.color] : ''
                  return (
                    <DropdownMenuItem
                      key={h.id}
                      onClick={() => {
                        useUiStore.getState().setActiveView('session')
                        void handleQuickConnectHost(h.id)
                      }}
                    >
                      {dotCls ? (
                        <span className={cn('size-1.5 shrink-0 rounded-full', dotCls)} />
                      ) : (
                        <Terminal className="size-3.5 text-muted-foreground" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{h.name}</span>
                      <span className="max-w-28 shrink-0 truncate font-mono text-sm text-subtle-foreground tabular-nums">
                        {formatHostAddress(h.host, undefined, privacyMask)}
                      </span>
                    </DropdownMenuItem>
                  )
                })}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => useUiStore.getState().openNewHostModal('')}>
                  <Plus className="size-3.5" />
                  <span>{t('hosts.newHost')}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* 右侧：搜索 / 面板类（配色·传输·MCP·AI） / 系统类（锁屏·设置） + Windows 防抢焦点窗口按钮 */}
        <div className="arc-window-no-drag relative z-10 flex shrink-0 items-center">
          <div className="flex items-center gap-0.5">
            {/* 搜索组 */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size={isMobile ? 'icon-lg' : 'icon-md'}
                  onClick={() => useUiStore.getState().setCommandPaletteOpen(true)}
                  aria-label={t('nav.commandPalette')}
                >
                  <Search className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {formatTooltipWithShortcut(t('nav.commandPalette'), paletteShortcutText)}
              </TooltipContent>
            </Tooltip>

            <div className="mx-1 h-4 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

            {/* 面板类：护眼 · 配色 · 传输 · MCP · AI */}
            {!isMobile && (
              <EyeCareToggleButton
                enableLabel={t('nav.eyeCareOn')}
                disableLabel={t('nav.eyeCareOff')}
              />
            )}
            {!isMobile && <QuickThemeButton label={t('nav.quickTheme')} />}
            {!isMobile && <GlobalTransferButton label={t('nav.transfers')} />}
            <McpQuickPopover />
            {!isMobile && <AiAssistantButton label={t('nav.aiAssistant')} />}

            <div className="mx-1 h-4 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

            {/* 系统类：锁屏 · 设置 */}
            {!isMobile && appLockEnabled && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-md"
                    aria-label={t('nav.lockApp')}
                    onClick={() => window.dispatchEvent(new CustomEvent('arcssh:lock-app'))}
                  >
                    <Lock className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t('nav.lockApp')}</TooltipContent>
              </Tooltip>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size={isMobile ? 'icon-lg' : 'icon-md'}
                  onClick={() => useUiStore.getState().openSettingsModal('appearance')}
                  aria-label={t('nav.settings')}
                >
                  <Settings className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {formatTooltipWithShortcut(t('nav.settings'), settingsShortcutText)}
              </TooltipContent>
            </Tooltip>
          </div>

          {/* Windows 原生 46×38 平铺窗口按钮（最小化/最大化阻止 mousedown 抢走终端键盘焦点） */}
          {showWindowsCaptionButtons && (
            <div className="ml-2 flex items-center border-l border-line-subtle">
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => windowMinimise()}
                title={isZh ? '最小化' : 'Minimize'}
                aria-label={isZh ? '最小化' : 'Minimize'}
                className="inline-flex h-[38px] w-[46px] items-center justify-center rounded-none text-muted-foreground transition-colors duration-120 hover:bg-hover hover:text-foreground active:bg-pressed"
              >
                <Minus className="size-3.5" />
              </button>
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleToggleMax}
                title={maximised ? (isZh ? '还原窗口' : 'Restore') : isZh ? '最大化窗口' : 'Maximize'}
                aria-label={maximised ? (isZh ? '还原窗口' : 'Restore') : isZh ? '最大化窗口' : 'Maximize'}
                className="inline-flex h-[38px] w-[46px] items-center justify-center rounded-none text-muted-foreground transition-colors duration-120 hover:bg-hover hover:text-foreground active:bg-pressed"
              >
                {maximised ? <Copy className="size-3" /> : <Square className="size-3" />}
              </button>
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleQuitClick}
                title={t('common.close')}
                aria-label={t('common.close')}
                className="inline-flex h-[38px] w-[46px] items-center justify-center rounded-none text-muted-foreground transition-colors duration-120 hover:bg-[#C42B1C] hover:text-white active:bg-[#A62216]"
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}
        </div>
      </header>

      <PromptDialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
        title={isZh ? '重命名标签' : 'Rename Tab'}
        label={isZh ? '标签名称' : 'Tab Name'}
        value={renameTarget?.value ?? ''}
        onValueChange={(value) =>
          setRenameTarget((prev) => (prev ? { ...prev, value } : null))
        }
        placeholder={isZh ? '留空恢复主机名' : 'Leave blank to restore host name'}
        confirmText={isZh ? '保存名称' : 'Save Name'}
        cancelText={t('common.cancel')}
        onSubmit={submitRename}
      />

      {/* 关闭标签 / 窗格前未保存文件统一拦截确认弹窗 */}
      <AppModal
        open={pendingClose !== null}
        onOpenChange={(open) => {
          if (!open && !closeBusy) setPendingClose(null)
        }}
        tone="warning"
        icon={<AlertTriangle className="size-4" />}
        title={
          pendingClose
            ? isZh
              ? `关闭前保存 ${pendingClose.dirtyFiles.length} 个未保存文件`
              : `Save ${pendingClose.dirtyFiles.length} unsaved file(s) before closing`
            : isZh
              ? '保存未保存的修改'
              : 'Save unsaved changes'
        }
        size="md"
        footerRight={
          <>
            <Button
              variant="secondary"
              size="lg"
              disabled={closeBusy}
              onClick={() => setPendingClose(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive-outline"
              size="lg"
              disabled={closeBusy}
              onClick={() => void handleConfirmDiscardAndClose()}
            >
              {isZh ? '不保存直接关闭' : 'Discard & Close'}
            </Button>
            <Button
              variant="default"
              size="lg"
              disabled={closeBusy}
              onClick={() => void handleConfirmSaveAndClose()}
            >
              {closeBusy
                ? isZh
                  ? '保存中…'
                  : 'Saving…'
                : isZh
                  ? '保存全部并关闭'
                  : 'Save All & Close'}
            </Button>
          </>
        }
      >
        {pendingClose && (
          <div className="max-h-56 overflow-y-auto rounded-lg bg-group arc-group-divided">
            {pendingClose.dirtyFiles.map((file) => {
              const sess = sessionById[file.sessionId]
              const hostName = sess?.hostName || (isZh ? 'SSH 会话' : 'SSH Session')
              return (
                <div
                  key={`${file.sessionId}::${file.remotePath}::${file.modal ? 'modal' : 'inline'}`}
                  className="flex items-center justify-between gap-3 px-3.5 py-2"
                  title={`${hostName}:${file.remotePath}`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="size-1.5 shrink-0 rounded-full bg-warning" />
                    <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <div className="truncate text-base font-medium text-foreground">
                        {file.fileName}{file.modal && (isZh ? '（弹窗）' : ' (Window)')}
                      </div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {file.remotePath}
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 text-xs text-muted-foreground">
                    {hostName}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </AppModal>
    </>
  )
}
