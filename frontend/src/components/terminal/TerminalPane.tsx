import React, { useCallback } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  BookMarked,
  Columns2,
  Eraser,
  FolderTree,
  History,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Radio,
  Rows2,
  Search,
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

  const statusDotClass =
    sessionMeta?.status === 'connected'
      ? 'bg-success'
      : sessionMeta?.status === 'connecting'
        ? 'arc-status-pulse bg-warning text-warning'
        : 'bg-danger'

  const paneTitle = sessionMeta
    ? sessionMeta.shellCount > 1
      ? `${sessionMeta.hostName} #${sessionMeta.shellIndex + 1}`
      : sessionMeta.hostName
    : shell?.title || '终端'

  return (
    <div
      onMouseDownCapture={handleFocusPane}
      className="relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-terminal"
    >
      {/* 统一 36px 极简现代终端顶条：与左右文件栏/监控栏底线一气贯通，常驻图标严格控制在 5 个以内 */}
      <div
        className={cn(
          'relative flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3 select-none transition-colors duration-150',
          !slotMeta.isMultiPane || slotMeta.focused
            ? 'bg-surface-1 text-foreground'
            : 'bg-surface-1/75 text-muted-foreground'
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          {slotMeta.inBroadcast ? (
            <span
              className="arc-status-pulse size-2 shrink-0 rounded-full bg-warning text-warning"
              title="已纳入广播输入"
            />
          ) : (
            <span className={cn('size-2 shrink-0 rounded-full', statusDotClass)} />
          )}
          {isProductionHost && (
            <span
              title="生产主机"
              className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 text-xs leading-none font-medium text-danger"
            >
              生产
            </span>
          )}
          <span
            className={cn(
              'truncate text-base',
              !slotMeta.isMultiPane || slotMeta.focused
                ? 'font-semibold text-foreground'
                : 'font-medium text-muted-foreground'
            )}
            title={sessionMeta?.host ? `${paneTitle} (${sessionMeta.host})` : paneTitle}
          >
            {paneTitle}
          </span>
          {!slotMeta.isMultiPane && sessionMeta?.host && (
            <span className="hidden truncate font-mono text-xs text-subtle-foreground sm:inline">
              {sessionMeta.host}
            </span>
          )}
          {slotMeta.inBroadcast && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-[var(--status-warning-bg)] px-1.5 py-0.5 text-xs font-medium leading-none text-warning">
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
            onClick={(e) => {
              e.stopPropagation()
              handleFocusPane()
              if (shellId) openTerminalSearch(shellId)
            }}
          >
            <Search className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            title="命令历史"
            aria-label="命令历史"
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
            onClick={(e) => {
              e.stopPropagation()
              handleOpenSnippets()
            }}
          >
            <BookMarked className="size-3.5" />
          </Button>
          {!slotMeta.isMultiPane && (
            <Button
              variant="ghost"
              size="icon-xs"
              title="向右分屏"
              aria-label="向右分屏"
              onClick={(e) => {
                e.stopPropagation()
                void handleSplit('horizontal')
              }}
            >
              <Columns2 className="size-3.5" />
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                title="更多窗格操作"
                aria-label="更多窗格操作"
                onClick={(e) => e.stopPropagation()}
              >
                <MoreHorizontal className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-44 border border-line bg-surface-3"
              onClick={(e) => e.stopPropagation()}
            >
              {slotMeta.isMultiPane && (
                <DropdownMenuItem onSelect={() => void handleSplit('horizontal')}>
                  <Columns2 className="size-3.5" />
                  <span>向右分屏</span>
                </DropdownMenuItem>
              )}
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
              {slotMeta.isMultiPane && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={handleTogglePaneFiles}>
                    <FolderTree className="size-3.5" />
                    <span>{paneShowFiles ? '收起当前栏文件树' : '展开当前栏文件树'}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={handleToggleMaximize}>
                    {slotMeta.isMaximized ? (
                      <Minimize2 className="size-3.5" />
                    ) : (
                      <Maximize2 className="size-3.5" />
                    )}
                    <span>{slotMeta.isMaximized ? '还原窗格' : '最大化窗格'}</span>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {slotMeta.isMultiPane && (
            <Button
              variant="ghost"
              size="icon-xs"
              title="关闭窗格"
              aria-label="关闭窗格"
              className="hover:bg-[var(--status-danger-bg)] hover:text-danger"
              onClick={(e) => {
                e.stopPropagation()
                void handleClosePane()
              }}
            >
              <X className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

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
