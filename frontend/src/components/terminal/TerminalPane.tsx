import React, { useCallback } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import { Columns2, FolderTree, Maximize2, Minimize2, Radio, Rows2, X } from 'lucide-react'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import type { ShellInfo } from '@/types/arcssh'
import {
  MobileKeyBar,
  useShouldShowMobileKeyBar
} from '@/components/terminal/MobileKeyBar'
import { usePaneSlotMeta } from '@/components/terminal/TerminalPortalHost'
import {
  getTerminalDimensions,
  TerminalShellInstance
} from '@/components/terminal/TerminalShellInstance'
import { Button } from '@/components/ui/button'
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
        ? 'bg-warning animate-pulse'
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
      {/* 仅多窗格模式显示 28px 极简窗格条，靠底色与文字明暗区分焦点，无彩色装饰横线 */}
      {slotMeta.isMultiPane && (
        <div
          className={cn(
            'relative flex h-7 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-2.5 select-none transition-colors duration-150',
            slotMeta.focused
              ? 'bg-surface-2 text-foreground'
              : 'bg-surface-1 text-muted-foreground'
          )}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {slotMeta.inBroadcast ? (
              <span
                className="size-1.5 shrink-0 rounded-full bg-warning animate-pulse"
                title="已纳入广播输入"
              />
            ) : (
              <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass)} />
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
                'truncate text-sm',
                slotMeta.focused ? 'font-medium text-foreground' : 'text-muted-foreground'
              )}
              title={sessionMeta?.host ? `${paneTitle} (${sessionMeta.host})` : paneTitle}
            >
              {paneTitle}
            </span>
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
              aria-pressed={paneShowFiles}
              title={paneShowFiles ? '收起当前栏文件树' : '展开当前栏文件树'}
              onClick={(e) => {
                e.stopPropagation()
                handleTogglePaneFiles()
              }}
            >
              <FolderTree className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title="向右分屏"
              onClick={(e) => {
                e.stopPropagation()
                void handleSplit('horizontal')
              }}
            >
              <Columns2 className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title="向下分屏"
              onClick={(e) => {
                e.stopPropagation()
                void handleSplit('vertical')
              }}
            >
              <Rows2 className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title={slotMeta.isMaximized ? '还原窗格' : '最大化窗格'}
              onClick={(e) => {
                e.stopPropagation()
                handleToggleMaximize()
              }}
            >
              {slotMeta.isMaximized ? (
                <Minimize2 className="size-3.5" />
              ) : (
                <Maximize2 className="size-3.5" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title="关闭窗格"
              className="hover:bg-[var(--status-danger-bg)] hover:text-danger"
              onClick={(e) => {
                e.stopPropagation()
                void handleClosePane()
              }}
            >
              <X className="size-3" />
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
