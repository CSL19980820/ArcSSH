import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Bot,
  Copy,
  CopyPlus,
  Edit3,
  FileCode2,
  Minus,
  Pin,
  PinOff,
  Plus,
  Radar,
  RefreshCw,
  Search,
  Server,
  Settings,
  Square,
  Terminal,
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
import { formatShortcutDisplay, resolveKeybindings } from '@/lib/keybindings'
import { isDesktopShell, isLinux, isMacOS, useIsMobileViewport } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import {
  countLeafPanes,
  getSessionsClosedByOtherTabs,
  getSessionsClosedByPane,
  getSessionsClosedByTab,
  getSessionsClosedByTabsToRight,
  useSessionsStore,
  type WorkspaceTab
} from '@/stores/sessionsStore'
import {
  getDirtyEditorFiles,
  saveAllDirtyEditors,
  useUiStore,
  type DirtyEditorFile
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

const HOST_ENV_LABEL: Record<string, string> = {
  red: '生产',
  orange: '预发',
  blue: '测试',
  green: '开发',
  purple: '核心'
}

/** 会话圆点只表示连接状态（绿=已连 / 黄闪=连接中 / 红=断开），彻底消除与生产红色环境标的歧义 */
function statusDotClass(status?: string): string {
  if (status === 'connected') return 'bg-success'
  if (status === 'connecting') return 'arc-status-pulse bg-warning text-warning'
  return 'bg-danger'
}

interface PendingCloseAction {
  title: string
  sessionIds: string[]
  dirtyFiles: DirtyEditorFile[]
  execute: () => Promise<void>
}

/** 仅当开启扩展开关时挂载，确保纯 SSH 冷启动零订阅 servicesStore */
const ExtensionServicesNav = memo(function ExtensionServicesNav({ active }: { active: boolean }) {
  const servicesCount = useServicesStore((s) => s.services.length)
  return (
    <button
      type="button"
      onClick={() => useSessionsStore.getState().switchToServices()}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-base transition-[color,background-color,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
        active
          ? 'bg-selected font-medium text-foreground'
          : 'text-muted-foreground hover:bg-hover hover:text-foreground'
      )}
    >
      <Radar className={cn('size-4 shrink-0', active ? 'text-foreground' : 'text-muted-foreground')} />
      <span>服务</span>
      {servicesCount > 0 && (
        <span className="rounded-sm bg-hover px-1.5 text-xs tabular-nums text-subtle-foreground">
          {servicesCount}
        </span>
      )}
    </button>
  )
})

const AiAssistantButton = memo(function AiAssistantButton() {
  const piDrawerOpen = useUiStore((s) => s.piDrawerOpen)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-md"
          variant="ghost"
          aria-label="AI 助手"
          aria-pressed={piDrawerOpen}
          className={cn(piDrawerOpen && 'bg-selected text-foreground')}
          onClick={() => useUiStore.getState().setPiDrawerOpen(!piDrawerOpen)}
        >
          <Bot className={cn('size-4', piDrawerOpen && 'text-brand')} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{piDrawerOpen ? '收起 AI 助手' : 'AI 助手'}</TooltipContent>
    </Tooltip>
  )
})

export function TitleBar() {
  const { hosts, showExtensions, customKeybindings } = useHostsStore(
    useShallow((s) => ({
      hosts: s.hosts,
      showExtensions: s.prefs.showExtensions,
      customKeybindings: s.prefs.keybindings
    }))
  )

  const { tabs, activeTabId, activeView, sessionById } = useSessionsStore(
    useShallow((s) => ({
      tabs: s.tabs,
      activeTabId: s.activeTabId,
      activeView: s.activeView,
      sessionById: s.sessionById
    }))
  )

  const [maximised, setMaximised] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null)
  const [dropTargetIdx, setDropTargetIdx] = useState<number | null>(null)
  const [renameTarget, setRenameTarget] = useState<{ tabId: string; value: string } | null>(null)
  const [inlineRename, setInlineRename] = useState<{ tabId: string; value: string } | null>(null)
  const [pendingClose, setPendingClose] = useState<PendingCloseAction | null>(null)
  const [closeBusy, setCloseBusy] = useState(false)
  const inlineInputRef = useRef<HTMLInputElement | null>(null)

  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const wails = isWailsRuntime()
  const macOS = isMacOS()
  const linuxOS = isLinux()
  const desktopShell = isDesktopShell()
  const isMobile = useIsMobileViewport()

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

  const runWithDirtyCheck = useCallback(
    async (title: string, affectedSessionIds: string[], execute: () => Promise<void>) => {
      if (affectedSessionIds.length === 0) {
        await execute()
        return
      }
      const dirtyFiles = getDirtyEditorFiles(affectedSessionIds)
      if (dirtyFiles.length === 0) {
        await execute()
        return
      }
      setPendingClose({
        title,
        sessionIds: affectedSessionIds,
        dirtyFiles,
        execute
      })
    },
    []
  )

  const handleCloseTab = useCallback(
    async (tab: WorkspaceTab) => {
      if (tab.pinned) {
        toast.info('该标签已固定，请先取消固定后再关闭')
        return
      }
      const affected = getSessionsClosedByTab(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck('关闭标签前保存修改', affected, async () => {
        await useSessionsStore.getState().closeTab(tab.tabId)
      })
    },
    [runWithDirtyCheck]
  )

  const handleCloseOtherTabs = useCallback(
    async (tab: WorkspaceTab) => {
      const affected = getSessionsClosedByOtherTabs(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck('关闭其他标签前保存修改', affected, async () => {
        await useSessionsStore.getState().closeOtherTabs(tab.tabId)
      })
    },
    [runWithDirtyCheck]
  )

  const handleCloseTabsToRight = useCallback(
    async (tab: WorkspaceTab) => {
      const affected = getSessionsClosedByTabsToRight(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck('关闭右侧标签前保存修改', affected, async () => {
        await useSessionsStore.getState().closeTabsToRight(tab.tabId)
      })
    },
    [runWithDirtyCheck]
  )

  // 响应 App.tsx 快捷键 pane.close，统一走未保存编辑器文件检查
  useEffect(() => {
    const onRequestClosePane = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tabId: string; paneId: string }>).detail
      if (!detail?.tabId) return
      const state = useSessionsStore.getState()
      const tab = state.tabs.find((t) => t.tabId === detail.tabId)
      if (!tab) return
      const isSinglePane = countLeafPanes(tab.root) <= 1
      if (isSinglePane) {
        void handleCloseTab(tab)
        return
      }
      const affected = getSessionsClosedByPane(state.tabs, detail.tabId, detail.paneId)
      void runWithDirtyCheck('关闭窗格前保存修改', affected, async () => {
        await useSessionsStore.getState().closePane(detail.tabId, detail.paneId)
      })
    }
    window.addEventListener('arcssh:request-close-pane', onRequestClosePane)
    return () => window.removeEventListener('arcssh:request-close-pane', onRequestClosePane)
  }, [handleCloseTab, runWithDirtyCheck])

  const handleConfirmSaveAndClose = async () => {
    if (!pendingClose || closeBusy) return
    setCloseBusy(true)
    try {
      const allSaved = await saveAllDirtyEditors(pendingClose.sessionIds)
      if (!allSaved) {
        const remaining = getDirtyEditorFiles(pendingClose.sessionIds)
        toast.warning('部分文件保存失败或存在冲突，请处理后再关闭')
        if (remaining[0]?.sessionId) {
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
      toast.success('已重新建立会话连接')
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
        className={cn(
          'arc-window-drag flex shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-surface-1 pl-3 select-none',
          showWindowsCaptionButtons ? 'pr-0' : 'pr-3',
          isMobile ? 'min-h-11 pt-safe' : 'h-10'
        )}
        onDoubleClick={(e) => {
          if (isMobile) return
          if ((e.target as HTMLElement).closest('.arc-window-no-drag')) return
          handleToggleMax()
        }}
      >
        {/* 左侧：品牌 + 视图切换 + 分隔线 + 会话标签 + 快速直连 */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {showMacTrafficLightInset && <div className="w-19 shrink-0" aria-hidden="true" />}

          <div className="arc-window-no-drag flex shrink-0 items-center gap-2 pr-1.5 text-base font-semibold tracking-[-0.01em] text-foreground">
            <Terminal className="size-4 shrink-0 text-foreground" />
            <span className="hidden sm:inline">ArcSSH</span>
          </div>

          <div className="arc-window-no-drag flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => useSessionsStore.getState().switchToHosts()}
              aria-current={activeView === 'hosts' ? 'page' : undefined}
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 text-base transition-[color,background-color,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                isMobile ? 'h-8' : 'h-7',
                activeView === 'hosts'
                  ? 'bg-selected font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-hover hover:text-foreground'
              )}
            >
              <Server
                className={cn(
                  'size-4 shrink-0',
                  activeView === 'hosts' ? 'text-foreground' : 'text-muted-foreground'
                )}
              />
              <span>主机</span>
            </button>

            {showExtensions && <ExtensionServicesNav active={activeView === 'services'} />}
          </div>

          <div className="mx-0.5 h-4 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

          {/* 可拖拽 / 可固定会话标签 */}
          <div className="arc-window-no-drag no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
            {tabs.map((tab, idx) => {
              const primarySession = sessionById[tab.primarySessionId]
              const isActive = activeView === 'session' && activeTabId === tab.tabId
              const paneCount = countLeafPanes(tab.root)
              const label = tab.title || primarySession?.hostName || 'SSH 会话'
              const hostMeta = primarySession?.hostId
                ? hostMetaMap[primarySession.hostId]
                : undefined
              const isProduction = Boolean(hostMeta?.isProduction)
              const envLabel = hostMeta?.color ? HOST_ENV_LABEL[hostMeta.color] : ''
              const isDropHere =
                dragFromIdx !== null && dropTargetIdx === idx && dragFromIdx !== idx
              const isInlineEditing = inlineRename?.tabId === tab.tabId

              const tabTitle = [
                primarySession
                  ? `${label} (${primarySession.username}@${primarySession.host}:${primarySession.port})`
                  : label,
                isProduction ? '生产保护' : envLabel ? `环境：${envLabel}` : '',
                '双击重命名'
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
                      onClick={() => useSessionsStore.getState().switchToTab(tab.tabId)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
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
                        'group/tab relative inline-flex max-w-50 items-center gap-1.5 overflow-hidden rounded-md pl-2.5 pr-1.5 text-base whitespace-nowrap transition-[color,background-color,box-shadow,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                        isMobile ? 'h-8 px-2.5' : 'h-7',
                        isInlineEditing
                          ? 'cursor-text'
                          : dragFromIdx === idx
                            ? 'cursor-grabbing opacity-45'
                            : 'cursor-grab active:cursor-grabbing',
                        isActive
                          ? 'bg-selected font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
                          : 'bg-transparent text-muted-foreground hover:bg-hover hover:text-foreground',
                        isDropHere && 'ring-1 ring-brand/60'
                      )}
                    >
                      <span
                        className={cn(
                          'size-1.5 shrink-0 rounded-full',
                          statusDotClass(primarySession?.status)
                        )}
                      />
                      {isProduction && !isInlineEditing && (
                        <span className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1 text-xs font-medium text-danger">
                          生产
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
                          className="truncate"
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
                          title="已固定（点击取消固定）"
                          aria-label="取消固定标签"
                          onClick={(e) => {
                            e.stopPropagation()
                            useSessionsStore.getState().togglePinTab(tab.tabId)
                          }}
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[color,background-color,transform] duration-120 ease-[var(--ease-press)] active:scale-90 hover:bg-pressed hover:text-foreground"
                        >
                          <Pin className="size-3" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          title="关闭标签"
                          aria-label="关闭标签"
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleCloseTab(tab)
                          }}
                          className={cn(
                            'inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[opacity,background-color,color,transform] duration-120 ease-[var(--ease-press)] active:scale-90 hover:bg-pressed hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-brand/40',
                            isMobile ? 'opacity-75' : 'opacity-0 group-hover/tab:opacity-100'
                          )}
                        >
                          <X className="size-3" />
                        </button>
                      )}
                    </div>
                  </ContextMenuTrigger>

                  <ContextMenuContent className="w-44">
                    <ContextMenuItem
                      disabled={!primarySession?.hostId}
                      onSelect={() => void handleDuplicateTab(tab)}
                    >
                      <CopyPlus className="size-3.5" />
                      <span>复制会话</span>
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => void handleReconnectTab(tab)}>
                      <RefreshCw className="size-3.5" />
                      <span>原地重连</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      onSelect={() =>
                        setRenameTarget({ tabId: tab.tabId, value: tab.title ?? label })
                      }
                    >
                      <Edit3 className="size-3.5" />
                      <span>临时重命名</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      onSelect={() => useSessionsStore.getState().togglePinTab(tab.tabId)}
                    >
                      {tab.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                      <span>{tab.pinned ? '取消固定' : '固定标签'}</span>
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      disabled={tabs.length <= 1}
                      onSelect={() => void handleCloseOtherTabs(tab)}
                    >
                      <span>关闭其他标签</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={idx >= tabs.length - 1}
                      onSelect={() => void handleCloseTabsToRight(tab)}
                    >
                      <span>关闭右侧标签</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      disabled={Boolean(tab.pinned)}
                      variant="destructive"
                      onSelect={() => void handleCloseTab(tab)}
                    >
                      <span>关闭标签</span>
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              )
            })}
          </div>

          {/* 快速直连下拉入口 */}
          <div className="arc-window-no-drag shrink-0">
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size={isMobile ? 'icon-lg' : 'icon-md'}
                      aria-label="快速直连"
                    >
                      <Plus className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>快速直连 / 新建会话</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="start" className="w-60">
                <DropdownMenuItem
                  onClick={() => useUiStore.getState().openQuickConnectModal('')}
                >
                  <Zap className="size-3.5 text-warning" />
                  <span className="font-medium">快速直连</span>
                </DropdownMenuItem>
                {quickHosts.length > 0 && <DropdownMenuSeparator />}
                {quickHosts.map((h) => {
                  const dotCls = h.color ? HOST_ENV_DOT[h.color] : ''
                  return (
                    <DropdownMenuItem
                      key={h.id}
                      onClick={() => void handleQuickConnectHost(h.id)}
                    >
                      {dotCls ? (
                        <span className={cn('size-1.5 shrink-0 rounded-full', dotCls)} />
                      ) : (
                        <Terminal className="size-3.5 text-muted-foreground" />
                      )}
                      <span className="flex-1 truncate">{h.name}</span>
                      <span className="font-mono text-sm text-subtle-foreground tabular-nums">
                        {h.host}
                      </span>
                    </DropdownMenuItem>
                  )
                })}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => useUiStore.getState().openNewHostModal('')}>
                  <Plus className="size-3.5" />
                  <span>新建主机</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* 右侧：命令面板图标按钮 + MCP + 可选 Pi + 设置 + Windows 原生窗口按钮 */}
        <div className="arc-window-no-drag flex shrink-0 items-center">
          <div className="flex items-center gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size={isMobile ? 'icon-lg' : 'icon-md'}
                  onClick={() => useUiStore.getState().setCommandPaletteOpen(true)}
                  aria-label="命令面板"
                >
                  <Search className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {paletteShortcutText ? `命令面板 ${paletteShortcutText}` : '命令面板'}
              </TooltipContent>
            </Tooltip>

            <McpQuickPopover />

            {!isMobile && <AiAssistantButton />}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size={isMobile ? 'icon-lg' : 'icon-md'}
                  onClick={() => useUiStore.getState().openSettingsModal('appearance')}
                  aria-label="设置"
                >
                  <Settings className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {settingsShortcutText ? `设置 (${settingsShortcutText})` : '设置'}
              </TooltipContent>
            </Tooltip>
          </div>

          {/* Windows 原生 46×40 平铺窗口按钮（macOS / Linux / Mobile 隐藏） */}
          {showWindowsCaptionButtons && (
            <div className="ml-2 flex items-center border-l border-line-subtle">
              <button
                type="button"
                onClick={() => windowMinimise()}
                title="最小化"
                aria-label="最小化"
                className="inline-flex h-10 w-[46px] items-center justify-center rounded-none text-muted-foreground transition-colors duration-120 hover:bg-hover hover:text-foreground active:bg-pressed"
              >
                <Minus className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={handleToggleMax}
                title={maximised ? '还原窗口' : '最大化窗口'}
                aria-label={maximised ? '还原窗口' : '最大化窗口'}
                className="inline-flex h-10 w-[46px] items-center justify-center rounded-none text-muted-foreground transition-colors duration-120 hover:bg-hover hover:text-foreground active:bg-pressed"
              >
                {maximised ? <Copy className="size-3" /> : <Square className="size-3" />}
              </button>
              <button
                type="button"
                onClick={handleQuitClick}
                title="关闭"
                aria-label="关闭"
                className="inline-flex h-10 w-[46px] items-center justify-center rounded-none text-muted-foreground transition-colors duration-120 hover:bg-[#C42B1C] hover:text-white active:bg-[#A62216]"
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
        title="重命名标签"
        label="标签名称"
        value={renameTarget?.value ?? ''}
        onValueChange={(value) =>
          setRenameTarget((prev) => (prev ? { ...prev, value } : null))
        }
        placeholder="留空恢复主机名"
        confirmText="保存名称"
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
            ? `关闭前保存 ${pendingClose.dirtyFiles.length} 个未保存文件`
            : '保存未保存的修改'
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
              取消
            </Button>
            <Button
              variant="destructive-outline"
              size="lg"
              disabled={closeBusy}
              onClick={() => void handleConfirmDiscardAndClose()}
            >
              不保存直接关闭
            </Button>
            <Button
              variant="default"
              size="lg"
              disabled={closeBusy}
              onClick={() => void handleConfirmSaveAndClose()}
            >
              {closeBusy ? '保存中...' : '保存全部并关闭'}
            </Button>
          </>
        }
      >
        {pendingClose && (
          <div className="max-h-56 overflow-y-auto rounded-lg bg-group arc-group-divided">
            {pendingClose.dirtyFiles.map((file) => {
              const sess = sessionById[file.sessionId]
              const hostName = sess?.hostName || 'SSH 会话'
              return (
                <div
                  key={`${file.sessionId}::${file.remotePath}`}
                  className="flex items-center justify-between gap-3 px-3.5 py-2"
                  title={`${hostName}:${file.remotePath}`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="size-1.5 shrink-0 rounded-full bg-warning" />
                    <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <div className="truncate text-base font-medium text-foreground">
                        {file.fileName}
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
