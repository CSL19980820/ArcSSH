import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  BookMarked,
  Columns2,
  Eraser,
  ExternalLink,
  FolderTree,
  History,
  Layers,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Radio,
  Rows2,
  Search,
  Terminal,
  X
} from '@/components/icons'
import { clearTerminal, openTerminalSearch } from '@/lib/terminalRegistry'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { ShellInfo } from '@/types/arcssh'
import {
  MobileKeyBar,
  useShouldShowMobileKeyBar
} from '@/components/terminal/MobileKeyBar'
import { usePaneSlotMeta } from '@/components/terminal/TerminalPortalHost'
import {
  getTerminalDimensions,
  OPEN_MUX_MODAL_EVENT,
  OPEN_SNIPPETS_EVENT,
  TerminalShellInstance
} from '@/components/terminal/TerminalShellInstance'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

function findTabIdByPaneId(paneId: string): string | null {
  if (!paneId) return null
  const tabs = useSessionsStore.getState().tabs
  for (const tab of tabs) {
    if (collectLeafPanes(tab.root).some((l) => l.paneId === paneId)) {
      return tab.tabId
    }
  }
  return useSessionsStore.getState().activeTabId
}

export const PANE_DRAG_MIME = 'application/x-arcssh-pane-drag'

export interface TerminalPaneProps {
  paneId: string
  sessionId: string
  shellId: string
  shell: ShellInfo | null
}

export const TerminalPane = React.memo(function TerminalPane({
  paneId,
  sessionId,
  shellId,
  shell
}: TerminalPaneProps) {
  const slotMeta = usePaneSlotMeta(paneId)
  const showMobileKeyBar = useShouldShowMobileKeyBar()

  const sessionMeta = useSessionsStore(
    useShallow((s) => {
      const item = s.sessionById[sessionId]
      if (!item) return null
      const shellIdx = shellId ? item.shells.findIndex((sh) => sh.shellId === shellId) : -1
      return {
        hostId: item.hostId,
        hostName: item.hostName || item.host,
        host: item.host,
        status: item.status,
        isLocal: Boolean(item.isLocal),
        shellIndex: shellIdx >= 0 ? shellIdx : 0,
        shellCount: item.shells.length
      }
    })
  )

  const isProductionHost = useHostsStore((s) => {
    const hid = sessionMeta?.hostId
    if (!hid) return false
    return Boolean(s.hosts.find((h) => h.id === hid)?.isProduction)
  })

  const paneShowFiles = useSessionsStore((s) => s.panesBySession[sessionId]?.showFiles ?? true)
  const headerRef = useRef<HTMLDivElement | null>(null)
  const [isNarrowHeader, setIsNarrowHeader] = useState(false)

  useEffect(() => {
    if (!slotMeta.isMultiPane) return
    const el = headerRef.current
    if (!el) return
    const update = () => {
      if (el.clientWidth > 0) {
        setIsNarrowHeader(el.clientWidth < 360)
      }
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [slotMeta.isMultiPane])

  const handleTogglePaneFiles = useCallback(() => {
    useSessionsStore.getState().togglePane(sessionId, 'showFiles')
  }, [sessionId])

  const handleFocusPane = useCallback(() => {
    if (!paneId || slotMeta.focused) return
    const tabId = findTabIdByPaneId(paneId)
    if (!tabId) return
    useSessionsStore.getState().focusPane(tabId, paneId)
  }, [paneId, slotMeta.focused])

  const handleOpenHistory = useCallback(() => {
    handleFocusPane()
    useUiStore.getState().openHistorySearch()
  }, [handleFocusPane])

  const handleOpenSnippets = useCallback(() => {
    handleFocusPane()
    window.dispatchEvent(
      new CustomEvent(OPEN_SNIPPETS_EVENT, {
        detail: { sessionId, shellId, forceOpen: true }
      })
    )
  }, [handleFocusPane, sessionId, shellId])

  const handleSplit = useCallback(
    async (direction: 'horizontal' | 'vertical') => {
      const tabId = findTabIdByPaneId(paneId)
      if (!tabId || !paneId) return
      try {
        const dims = getTerminalDimensions(shellId)
        await useSessionsStore.getState().splitPane(tabId, paneId, direction, {
          cols: dims?.cols,
          rows: dims?.rows
        })
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [paneId, shellId]
  )

  const handleToggleMaximize = useCallback(() => {
    const tabId = findTabIdByPaneId(paneId)
    if (!tabId || !paneId) return
    useSessionsStore.getState().toggleMaximizePane(tabId, paneId)
  }, [paneId])

  const handleClosePane = useCallback(async () => {
    const tabId = findTabIdByPaneId(paneId)
    if (!tabId || !paneId) return
    try {
      await useSessionsStore.getState().closePane(tabId, paneId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [paneId])

  const handleReopenShell = useCallback(async () => {
    try {
      const dims = getTerminalDimensions(shellId)
      const state = useSessionsStore.getState()
      const curSession = state.sessionById[sessionId]
      if (!curSession || curSession.status === 'disconnected' || curSession.status === 'error') {
        await state.reconnectSession(sessionId, dims?.cols, dims?.rows)
        return
      }
      const newShell = await state.openExtraShell(sessionId, dims?.cols, dims?.rows)
      const tabId = findTabIdByPaneId(paneId)
      if (tabId && paneId) {
        state.replacePaneSession(tabId, paneId, sessionId, newShell.shellId)
      }
      if (shellId && curSession.shells.some((sh) => sh.shellId === shellId)) {
        await state.closeShell(sessionId, shellId).catch(() => {})
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [paneId, sessionId, shellId])

  const handleDetachPane = useCallback(() => {
    const tabId = findTabIdByPaneId(paneId)
    if (!tabId || !paneId) return
    const detachedId = useSessionsStore.getState().detachPaneToTab(tabId, paneId)
    if (detachedId) {
      toast.success('已将该窗格剥离为独立标签（未断开连接）')
    }
  }, [paneId])

  const handleDragStartHeader = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!slotMeta.isMultiPane || !paneId) return
      const tabId = findTabIdByPaneId(paneId)
      if (!tabId) return
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData(PANE_DRAG_MIME, JSON.stringify({ tabId, paneId }))
      e.dataTransfer.setData('text/plain', paneId)
    },
    [paneId, slotMeta.isMultiPane]
  )

  const statusDotClass =
    sessionMeta?.status === 'connected'
      ? 'bg-success'
      : sessionMeta?.status === 'connecting'
        ? 'arc-status-pulse bg-warning text-warning'
        : 'bg-danger'

  const statusDotTitle =
    sessionMeta?.status === 'connected'
      ? '已连接'
      : sessionMeta?.status === 'connecting'
        ? '连接中'
        : '已断开'

  const paneTitle = sessionMeta
    ? sessionMeta.shellCount > 1
      ? `${sessionMeta.hostName} #${sessionMeta.shellIndex + 1}`
      : sessionMeta.hostName
    : shell?.title || '终端'

  const isInactiveMultiPane = slotMeta.isMultiPane && !slotMeta.focused

  return (
    <div
      onMouseDownCapture={handleFocusPane}
      data-pane-focused={slotMeta.focused ? 'true' : 'false'}
      data-pane-inactive={isInactiveMultiPane ? 'true' : undefined}
      className={cn(
        'relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-terminal transition-opacity duration-150',
        isInactiveMultiPane && 'arc-pane-inactive'
      )}
    >
      {/* 单窗格模式隐藏冗余内嵌顶条释放 36px 垂直空间；多窗格模式显示紧凑可拖拽顶条 */}
      {slotMeta.isMultiPane && (
        <div
          ref={headerRef}
          draggable
          onDragStart={handleDragStartHeader}
          title="按住拖动到其他窗格四边可原地重组分屏布局"
          className={cn(
            'relative flex h-7 shrink-0 cursor-grab items-center justify-between gap-2 border-b border-line-subtle px-2.5 select-none transition-colors duration-150 active:cursor-grabbing',
            slotMeta.focused
              ? 'bg-surface-1 text-foreground'
              : 'bg-surface-1/75 text-muted-foreground'
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {slotMeta.inBroadcast ? (
              <span
                className="arc-status-pulse size-2 shrink-0 rounded-full bg-warning text-warning"
                title="已纳入广播输入"
              />
            ) : (
              <span
                className={cn('size-2 shrink-0 rounded-full', statusDotClass)}
                title={statusDotTitle}
              />
            )}
            {sessionMeta?.isLocal && (
              <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            {isProductionHost && (
              <span
                title="生产主机"
                className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 text-xs leading-none font-medium text-danger"
              >
                生产
              </span>
            )}
            <span
              className={cn(
                'min-w-0 truncate text-sm',
                slotMeta.focused
                  ? 'font-semibold text-foreground'
                  : 'font-medium text-muted-foreground'
              )}
              title={sessionMeta?.host ? `${paneTitle} (${sessionMeta.host})` : paneTitle}
            >
              {paneTitle}
            </span>
            {slotMeta.inBroadcast && (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-sm bg-[var(--status-warning-bg)] px-1.5 py-0.5 text-xs font-medium leading-none text-warning">
                <Radio className="size-3" />
                <span>广播</span>
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-xs"
              title="搜索终端输出"
              aria-label="搜索终端输出"
              className="size-[22px]"
              onClick={(e) => {
                e.stopPropagation()
                handleFocusPane()
                if (shellId) openTerminalSearch(shellId)
              }}
            >
              <Search className="size-3.5" />
            </Button>
            {!isNarrowHeader && (
              <>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title="命令历史"
                  aria-label="命令历史"
                  className="size-[22px]"
                  onClick={(e) => {
                    e.stopPropagation()
                    handleOpenHistory()
                  }}
                >
                  <History className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title="快捷命令"
                  aria-label="快捷命令"
                  className="size-[22px]"
                  onClick={(e) => {
                    e.stopPropagation()
                    handleOpenSnippets()
                  }}
                >
                  <BookMarked className="size-3.5" />
                </Button>
              </>
            )}
            <DropdownMenu openOnHover>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="更多窗格操作"
                  className="size-[22px]"
                  onClick={(e) => e.stopPropagation()}
                >
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-44"
                onClick={(e) => e.stopPropagation()}
              >
                {isNarrowHeader && (
                  <>
                    <DropdownMenuItem onSelect={handleOpenHistory}>
                      <History className="size-3.5" />
                      <span>命令历史</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={handleOpenSnippets}>
                      <BookMarked className="size-3.5" />
                      <span>快捷命令</span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem onSelect={() => void handleSplit('horizontal')}>
                  <Columns2 className="size-3.5" />
                  <span>向右分屏</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void handleSplit('vertical')}>
                  <Rows2 className="size-3.5" />
                  <span>向下分屏</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    if (shellId) clearTerminal(shellId)
                  }}
                >
                  <Eraser className="size-3.5" />
                  <span>清空屏幕</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={handleTogglePaneFiles}>
                  <FolderTree className="size-3.5" />
                  <span>{paneShowFiles ? '收起当前栏文件树' : '展开当前栏文件树'}</span>
                </DropdownMenuItem>
                {!sessionMeta?.isLocal && sessionMeta?.status === 'connected' && (
                  <DropdownMenuItem
                    onSelect={() =>
                      window.dispatchEvent(
                        new CustomEvent(OPEN_MUX_MODAL_EVENT, {
                          detail: { sessionId, shellId }
                        })
                      )
                    }
                  >
                    <Layers className="size-3.5" />
                    <span>远程复用器 (tmux/Zellij)</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={handleDetachPane}>
                  <ExternalLink className="size-3.5" />
                  <span>剥离为独立标签</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={handleToggleMaximize}>
                  {slotMeta.isMaximized ? (
                    <Minimize2 className="size-3.5" />
                  ) : (
                    <Maximize2 className="size-3.5" />
                  )}
                  <span>{slotMeta.isMaximized ? '还原窗格' : '最大化窗格'}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="ghost"
              size="icon-xs"
              title="关闭窗格"
              aria-label="关闭窗格"
              className="size-[22px] hover:bg-[var(--status-danger-bg)] hover:text-danger"
              onClick={(e) => {
                e.stopPropagation()
                void handleClosePane()
              }}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <TerminalShellInstance
          paneId={paneId}
          sessionId={sessionId}
          shellId={shellId}
          shell={shell}
          hostId={sessionMeta?.hostId}
          hostName={sessionMeta?.hostName}
          visible={slotMeta.visible}
          focused={slotMeta.focused}
          inBroadcast={slotMeta.inBroadcast}
          sessionStatus={sessionMeta?.status ?? 'connected'}
          onReopen={handleReopenShell}
        />
      </div>

      {/* 移动端触控虚拟功能键辅助条 */}
      {showMobileKeyBar && (
        <MobileKeyBar
          sessionId={sessionId}
          shellId={shellId}
          visible={slotMeta.visible && slotMeta.focused}
        />
      )}
    </div>
  )
})
