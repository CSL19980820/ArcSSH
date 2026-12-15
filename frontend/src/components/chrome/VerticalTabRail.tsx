import { memo, useCallback, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  ChevronDown,
  ChevronRight,
  CopyPlus,
  Edit3,
  Layers,
  PanelLeft,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Server,
  TerminalSquare,
  X
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { DistroAvatar } from '@/components/host/DistroAvatar'
import { useI18n, type I18nKey } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import {
  countLeafPanes,
  getSessionsClosedByOtherTabs,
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
import type { HostSummary, SessionInfo } from '@/types/arcssh'
import { AppModal, PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

interface HostGroupProjection {
  key: string
  label: string
  host?: HostSummary
  isLocal: boolean
  osHint?: string
  tabs: Array<{ tab: WorkspaceTab; originalIdx: number }>
}

interface PendingCloseAction {
  title: string
  sessionIds: string[]
  dirtyFiles: DirtyEditorFile[]
  execute: () => Promise<void>
}

function statusDotClass(status?: string): string {
  if (status === 'connected') return 'bg-success'
  if (status === 'connecting') return 'arc-status-pulse bg-warning text-warning'
  return 'bg-danger'
}

function resolveTabHostGroupKey(
  tab: WorkspaceTab,
  primarySession: SessionInfo | undefined,
  hostMap: Record<string, HostSummary>,
  t: (key: I18nKey, vars?: Record<string, string | number>) => string
): { key: string; label: string; host?: HostSummary; isLocal: boolean; osHint?: string } {
  if (!primarySession) {
    return {
      key: `tab:${tab.tabId}`,
      label: tab.title || t('vtabs.sessionFallback'),
      isLocal: false
    }
  }
  if (primarySession.isLocal) {
    const shellName = primarySession.localShell || t('vtabs.localShellFallback')
    return {
      key: `local:${shellName}`,
      label: t('vtabs.localShellLabel', { shell: shellName }),
      isLocal: true
    }
  }
  if (primarySession.hostId) {
    const meta = hostMap[primarySession.hostId]
    return {
      key: `host:${primarySession.hostId}`,
      label: meta?.name || primarySession.hostName || primarySession.host || tab.tabId,
      host: meta,
      isLocal: false,
      osHint: meta?.osHint || primarySession.osName
    }
  }
  const addrKey = `${primarySession.username || ''}@${primarySession.host}:${primarySession.port || 22}`
  return {
    key: `addr:${addrKey}`,
    label: primarySession.hostName || `${primarySession.host}:${primarySession.port || 22}`,
    isLocal: false,
    osHint: primarySession.osName
  }
}

export const VerticalTabRail = memo(function VerticalTabRail() {
  const { t } = useI18n()
  const { hosts, autoHide, groupByHost, updatePrefs } = useHostsStore(
    useShallow((s) => ({
      hosts: s.hosts,
      autoHide: s.prefs.verticalTabsAutoHide,
      groupByHost: s.prefs.verticalTabsGroupByHost,
      updatePrefs: s.updatePrefs
    }))
  )
  const { tabs, activeTabId, sessionById, activeView } = useSessionsStore(
    useShallow((s) => ({
      tabs: s.tabs,
      activeTabId: s.activeTabId,
      sessionById: s.sessionById,
      activeView: s.activeView
    }))
  )

  const railRef = useRef<HTMLElement | null>(null)
  const [hovered, setHovered] = useState(false)
  const [focusedWithin, setFocusedWithin] = useState(false)
  const [openMenuCount, setOpenMenuCount] = useState(0)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [renameTarget, setRenameTarget] = useState<{ tabId: string; value: string } | null>(null)
  const [pendingClose, setPendingClose] = useState<PendingCloseAction | null>(null)
  const [closeBusy, setCloseBusy] = useState(false)
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null)
  const [dropTargetIdx, setDropTargetIdx] = useState<number | null>(null)

  const expanded = !autoHide || hovered || focusedWithin || openMenuCount > 0

  const hostMetaMap = useMemo(() => {
    const map: Record<string, HostSummary> = {}
    for (const h of hosts) map[h.id] = h
    return map
  }, [hosts])

  const groupedProjection = useMemo<HostGroupProjection[]>(() => {
    if (!groupByHost) return []
    const groups: HostGroupProjection[] = []
    const byKey = new Map<string, HostGroupProjection>()
    tabs.forEach((tab, idx) => {
      const primary = sessionById[tab.primarySessionId]
      const meta = resolveTabHostGroupKey(tab, primary, hostMetaMap, t)
      let grp = byKey.get(meta.key)
      if (!grp) {
        grp = {
          key: meta.key,
          label: meta.label,
          host: meta.host,
          isLocal: meta.isLocal,
          osHint: meta.osHint,
          tabs: []
        }
        byKey.set(meta.key, grp)
        groups.push(grp)
      }
      grp.tabs.push({ tab, originalIdx: idx })
    })
    return groups
  }, [groupByHost, tabs, sessionById, hostMetaMap, t])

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
      setPendingClose({ title, sessionIds: affectedSessionIds, dirtyFiles, execute })
    },
    []
  )

  const handleCloseTab = useCallback(
    async (tab: WorkspaceTab) => {
      if (tab.pinned) {
        toast.info(t('vtabs.pinnedNotice'))
        return
      }
      const affected = getSessionsClosedByTab(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck(
        t('vtabs.saveBeforeCloseTab'),
        affected,
        async () => {
          await useSessionsStore.getState().closeTab(tab.tabId)
        }
      )
    },
    [t, runWithDirtyCheck]
  )

  const handleCloseOtherTabs = useCallback(
    async (tab: WorkspaceTab) => {
      const affected = getSessionsClosedByOtherTabs(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck(
        t('vtabs.saveBeforeCloseOther'),
        affected,
        async () => {
          await useSessionsStore.getState().closeOtherTabs(tab.tabId)
        }
      )
    },
    [t, runWithDirtyCheck]
  )

  const handleCloseTabsToRight = useCallback(
    async (tab: WorkspaceTab) => {
      const affected = getSessionsClosedByTabsToRight(useSessionsStore.getState().tabs, tab.tabId)
      await runWithDirtyCheck(
        t('vtabs.saveBeforeCloseRight'),
        affected,
        async () => {
          await useSessionsStore.getState().closeTabsToRight(tab.tabId)
        }
      )
    },
    [t, runWithDirtyCheck]
  )

  const handleDuplicateTab = useCallback(
    async (tab: WorkspaceTab) => {
      const sess = sessionById[tab.primarySessionId]
      if (!sess?.hostId) {
        toast.info(t('vtabs.onlySavedHostDup'))
        return
      }
      try {
        useUiStore.getState().setActiveView('session')
        await useSessionsStore.getState().duplicateSession(sess.sessionId)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [t, sessionById]
  )

  const handleReconnectTab = useCallback(
    async (tab: WorkspaceTab) => {
      try {
        await useSessionsStore.getState().reconnectSession(tab.primarySessionId)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    []
  )

  const renderTabItem = (tab: WorkspaceTab, idx: number, nested = false) => {
    const primarySession = sessionById[tab.primarySessionId]
    const isActive = activeView === 'session' && activeTabId === tab.tabId
    const paneCount = countLeafPanes(tab.root)
    const label = tab.title || primarySession?.hostName || t('vtabs.sshSessionFallback')
    const hostMeta = primarySession?.hostId ? hostMetaMap[primarySession.hostId] : undefined
    const isDropHere = dragFromIdx !== null && dropTargetIdx === idx && dragFromIdx !== idx

    const itemContent = (
      <ContextMenu
        key={tab.tabId}
        onOpenChange={(open) => setOpenMenuCount((c) => Math.max(0, c + (open ? 1 : -1)))}
      >
        <ContextMenuTrigger asChild>
          <div
            role="tab"
            aria-selected={isActive}
            tabIndex={0}
            draggable={!groupByHost}
            onDragStart={(e) => {
              if (groupByHost) return
              setDragFromIdx(idx)
              setDropTargetIdx(idx)
              e.dataTransfer.effectAllowed = 'move'
              e.dataTransfer.setData('text/plain', tab.tabId)
            }}
            onDragOver={(e) => {
              if (groupByHost || dragFromIdx === null) return
              e.preventDefault()
              setDropTargetIdx(idx)
            }}
            onDrop={(e) => {
              if (groupByHost) return
              e.preventDefault()
              if (dragFromIdx !== null && dropTargetIdx !== null && dragFromIdx !== dropTargetIdx) {
                useSessionsStore.getState().reorderTabs(dragFromIdx, dropTargetIdx)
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
            title={label}
            className={cn(
              'group/vtab relative flex h-8 cursor-pointer items-center gap-2 rounded-md text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/45',
              expanded ? (nested ? 'pr-1.5 pl-6' : 'px-2') : 'justify-center px-0',
              isActive
                ? 'bg-selected text-foreground font-medium shadow-xs'
                : 'text-muted-foreground hover:bg-hover hover:text-foreground',
              isDropHere && 'ring-1 ring-brand/60'
            )}
          >
            {isActive && (
              <span
                aria-hidden="true"
                className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r-full bg-brand"
              />
            )}

            <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
              {primarySession?.isLocal ? (
                <TerminalSquare className="size-3.5 text-info" />
              ) : (
                <DistroAvatar
                  osName={primarySession?.osName}
                  osHint={hostMeta?.osHint}
                  hostName={primarySession?.host || label}
                  tags={hostMeta?.tags}
                  size={16}
                  showTitle={false}
                />
              )}
              <span
                className={cn(
                  'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-surface-1',
                  statusDotClass(primarySession?.status)
                )}
              />
            </span>

            {expanded && (
              <>
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {paneCount > 1 && (
                  <span className="shrink-0 rounded-sm bg-hover px-1 font-mono text-[10px] tabular-nums text-subtle-foreground">
                    {paneCount}
                  </span>
                )}
                {tab.pinned ? (
                  <button
                    type="button"
                    aria-label={t('nav.unpinTab')}
                    title={t('nav.unpinTab')}
                    onClick={(e) => {
                      e.stopPropagation()
                      useSessionsStore.getState().togglePinTab(tab.tabId)
                    }}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-pressed hover:text-foreground"
                  >
                    <Pin className="size-3" />
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label={t('nav.closeTab')}
                    title={t('nav.closeTab')}
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleCloseTab(tab)
                    }}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity group-hover/vtab:opacity-100 focus:opacity-100 hover:bg-pressed hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </>
            )}
          </div>
        </ContextMenuTrigger>

        <ContextMenuContent className="w-44">
          <ContextMenuItem
            disabled={!primarySession?.hostId}
            onSelect={() => void handleDuplicateTab(tab)}
          >
            <CopyPlus className="size-3.5" />
            <span>{t('vtabs.duplicateSession')}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void handleReconnectTab(tab)}>
            <RefreshCw className="size-3.5" />
            <span>{t('vtabs.reconnect')}</span>
          </ContextMenuItem>
          <ContextMenuItem
            onSelect={() => setRenameTarget({ tabId: tab.tabId, value: tab.title ?? label })}
          >
            <Edit3 className="size-3.5" />
            <span>{t('vtabs.renameTab')}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => useSessionsStore.getState().togglePinTab(tab.tabId)}>
            {tab.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
            <span>{tab.pinned ? t('nav.unpinTab') : t('nav.pinTab')}</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            disabled={tabs.length <= 1}
            onSelect={() => void handleCloseOtherTabs(tab)}
          >
            <span>{t('vtabs.closeOtherTabs')}</span>
          </ContextMenuItem>
          <ContextMenuItem
            disabled={idx >= tabs.length - 1}
            onSelect={() => void handleCloseTabsToRight(tab)}
          >
            <span>{t('vtabs.closeTabsBelow')}</span>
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

    if (!expanded) {
      return (
        <Tooltip key={tab.tabId}>
          <TooltipTrigger asChild>{itemContent}</TooltipTrigger>
          <TooltipContent side="right">{label}</TooltipContent>
        </Tooltip>
      )
    }
    return itemContent
  }

  return (
    <>
      <div
        className={cn(
          'relative z-30 h-full shrink-0 select-none',
          autoHide ? 'w-11' : 'w-56'
        )}
      >
        <aside
          ref={railRef}
          aria-label={t('vtabs.ariaLabel')}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => {
            setHovered(false)
            if (railRef.current && !railRef.current.contains(document.activeElement)) {
              setFocusedWithin(false)
            }
          }}
          onFocusCapture={() => setFocusedWithin(true)}
          onBlurCapture={(e) => {
            const next = e.relatedTarget as Node | null
            if (!next || !railRef.current?.contains(next)) {
              setFocusedWithin(false)
            }
          }}
          className={cn(
            'flex h-full flex-col overflow-hidden border-r border-line-subtle bg-surface-1',
            autoHide
              ? cn(
                  'absolute inset-y-0 left-0 transition-[width,box-shadow] duration-150 ease-out',
                  expanded ? 'w-60 shadow-2xl bg-surface-1/96 backdrop-blur-md' : 'w-11'
                )
              : 'w-56'
          )}
        >
          {/* 顶部工具栏 */}
          <div
            className={cn(
              'flex h-9 shrink-0 items-center border-b border-line-subtle px-1.5',
              expanded ? 'justify-between gap-1' : 'justify-center'
            )}
          >
            {expanded ? (
              <>
                <span className="truncate px-1 text-xs font-medium text-muted-foreground">
                  {t('vtabs.tabsCount', { count: tabs.length })}
                </span>
                <div className="flex items-center gap-0.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant={groupByHost ? 'secondary' : 'ghost'}
                        aria-label={t('vtabs.groupByHostAria')}
                        onClick={() =>
                          void updatePrefs({ verticalTabsGroupByHost: !groupByHost })
                        }
                      >
                        <Layers className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {t('vtabs.groupByHostTip')}
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant={autoHide ? 'ghost' : 'secondary'}
                        aria-label={autoHide ? t('vtabs.pinSidebar') : t('vtabs.autoHide')}
                        onClick={() => void updatePrefs({ verticalTabsAutoHide: !autoHide })}
                      >
                        {autoHide ? (
                          <PanelLeftOpen className="size-3.5" />
                        ) : (
                          <PanelLeft className="size-3.5" />
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {autoHide ? t('vtabs.autoHideTip') : t('vtabs.pinnedTip')}
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={t('nav.quickConnect')}
                        onClick={() => useUiStore.getState().openQuickConnectModal('')}
                      >
                        <Plus className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{t('nav.quickConnect')}</TooltipContent>
                  </Tooltip>
                </div>
              </>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t('vtabs.expandTabs')}
                    onClick={() => setHovered(true)}
                  >
                    <PanelLeftOpen className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {t('vtabs.tabsTooltipCount', { count: tabs.length })}
                </TooltipContent>
              </Tooltip>
            )}
          </div>

          {/* 标签列表 / 按主机折叠聚合投影 */}
          <div className="flex-1 space-y-0.5 overflow-y-auto px-1.5 py-1.5" role="tablist" aria-orientation="vertical">
            {!groupByHost
              ? tabs.map((tab, idx) => renderTabItem(tab, idx, false))
              : groupedProjection.map((grp) => {
                  const collapsed = Boolean(collapsedGroups[grp.key])
                  const hasActive = grp.tabs.some((item) => item.tab.tabId === activeTabId)
                  if (!expanded) {
                    return grp.tabs.map((item) => renderTabItem(item.tab, item.originalIdx, false))
                  }
                  if (grp.tabs.length === 1) {
                    return renderTabItem(grp.tabs[0].tab, grp.tabs[0].originalIdx, false)
                  }
                  return (
                    <div key={grp.key} className="space-y-0.5">
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedGroups((prev) => ({ ...prev, [grp.key]: !collapsed }))
                        }
                        className={cn(
                          'flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs font-medium transition-colors hover:bg-hover',
                          hasActive && collapsed ? 'text-brand' : 'text-muted-foreground'
                        )}
                      >
                        {collapsed ? (
                          <ChevronRight className="size-3 shrink-0" />
                        ) : (
                          <ChevronDown className="size-3 shrink-0" />
                        )}
                        {grp.isLocal ? (
                          <TerminalSquare className="size-3 shrink-0 text-info" />
                        ) : (
                          <Server className="size-3 shrink-0" />
                        )}
                        <span className="min-w-0 flex-1 truncate">{grp.label}</span>
                        <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums">
                          {grp.tabs.length}
                        </span>
                      </button>
                      {!collapsed && grp.tabs.map((item) => renderTabItem(item.tab, item.originalIdx, true))}
                    </div>
                  )
                })}
          </div>
        </aside>
      </div>

      <PromptDialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
        title={t('vtabs.renameTitle')}
        value={renameTarget?.value ?? ''}
        onValueChange={(value) =>
          setRenameTarget((prev) => (prev ? { ...prev, value } : null))
        }
        onSubmit={() => {
          if (renameTarget) {
            useSessionsStore.getState().renameTab(renameTarget.tabId, renameTarget.value)
          }
          setRenameTarget(null)
        }}
      />

      <AppModal
        open={pendingClose !== null}
        onOpenChange={(open) => {
          if (!open && !closeBusy) setPendingClose(null)
        }}
        title={pendingClose?.title ?? ''}
        size="sm"
        footerRight={
          <>
            <Button
              size="lg"
              variant="ghost"
              disabled={closeBusy}
              onClick={() => setPendingClose(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="lg"
              variant="destructive"
              disabled={closeBusy}
              onClick={() => {
                if (!pendingClose) return
                const act = pendingClose.execute
                setCloseBusy(true)
                void act()
                  .then(() => setPendingClose(null))
                  .finally(() => setCloseBusy(false))
              }}
            >
              {t('vtabs.discardClose')}
            </Button>
            <Button
              size="lg"
              disabled={closeBusy}
              onClick={() => {
                if (!pendingClose) return
                const { sessionIds, execute } = pendingClose
                setCloseBusy(true)
                void saveAllDirtyEditors(sessionIds)
                  .then((ok) => {
                    if (!ok) return
                    return execute().then(() => setPendingClose(null))
                  })
                  .finally(() => setCloseBusy(false))
              }}
            >
              {t('vtabs.saveClose')}
            </Button>
          </>
        }
      >
        <div className="text-sm text-foreground">
          {t('vtabs.unsavedDirtyPrompt', { count: pendingClose?.dirtyFiles.length ?? 0 })}
        </div>
      </AppModal>
    </>
  )
})
export default VerticalTabRail
