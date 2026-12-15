import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Radio, Send, X } from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { recordCommand } from '@/lib/commandHistory'
import { focusTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, findLeafPane, useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { detectDangerousKeywords } from '@/components/terminal/MultiLinePasteDialog'
import { ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'

const COLOR_DOT_MAP: Record<string, string> = {
  red: 'bg-env-red',
  orange: 'bg-env-orange',
  blue: 'bg-env-blue',
  green: 'bg-env-green',
  purple: 'bg-env-purple'
}

export interface BroadcastProdTarget {
  paneId: string
  sessionId: string
  hostName: string
}

// 记录本轮广播已由用户显式确认的生产窗格，关闭广播时清空，避免同轮内重复弹窗
const confirmedProdPanesInBroadcast = new Set<string>()

export function markBroadcastProdPanesConfirmed(paneIds: string[]): void {
  for (const id of paneIds) confirmedProdPanesInBroadcast.add(id)
}

export function clearBroadcastProdConfirmations(): void {
  confirmedProdPanesInBroadcast.clear()
}

/**
 * 收集给定广播模式与目标下涉及的所有生产主机窗格。
 */
export function collectBroadcastProductionTargets(
  tabId: string,
  mode: 'tab' | 'custom',
  targetPaneIds: string[]
): BroadcastProdTarget[] {
  const sessionsState = useSessionsStore.getState()
  const hosts = useHostsStore.getState().hosts
  const prodHostIds = new Set(hosts.filter((h) => h.isProduction).map((h) => h.id))
  if (prodHostIds.size === 0) return []

  const result: BroadcastProdTarget[] = []
  const seenPane = new Set<string>()
  const targetSet = mode === 'custom' ? new Set(targetPaneIds) : null

  for (const tab of sessionsState.tabs) {
    if (mode === 'tab' && tab.tabId !== tabId) continue
    for (const leaf of collectLeafPanes(tab.root)) {
      if (targetSet && !targetSet.has(leaf.paneId)) continue
      if (seenPane.has(leaf.paneId)) continue
      const sess = sessionsState.sessionById[leaf.sessionId]
      if (!sess?.hostId || !prodHostIds.has(sess.hostId)) continue
      seenPane.add(leaf.paneId)
      result.push({
        paneId: leaf.paneId,
        sessionId: leaf.sessionId,
        hostName: sess.hostName || sess.host || '生产主机'
      })
    }
  }
  return result
}

interface PendingProdConfirm {
  targets: BroadcastProdTarget[]
  title: string
  confirmText: string
  onConfirm: () => void
  onCancel?: () => void
}

interface BroadcastBarProps {
  tabId: string
}

function BroadcastBarInner({ tabId }: BroadcastBarProps) {
  const {
    broadcast,
    tabs,
    sessionById,
    setBroadcastEnabled,
    setBroadcastMode,
    toggleBroadcastTarget,
    setBroadcastTargets,
    setBroadcastInputMode,
    sendBroadcastInput
  } = useSessionsStore(
    useShallow((s) => ({
      broadcast: s.broadcast,
      tabs: s.tabs,
      sessionById: s.sessionById,
      setBroadcastEnabled: s.setBroadcastEnabled,
      setBroadcastMode: s.setBroadcastMode,
      toggleBroadcastTarget: s.toggleBroadcastTarget,
      setBroadcastTargets: s.setBroadcastTargets,
      setBroadcastInputMode: s.setBroadcastInputMode,
      sendBroadcastInput: s.sendBroadcastInput
    }))
  )
  const hosts = useHostsStore((s) => s.hosts)

  const [scopeOpen, setScopeOpen] = useState(false)
  const [lineInput, setLineInput] = useState('')
  const [sentHistory, setSentHistory] = useState<string[]>([])
  const [histCursor, setHistCursor] = useState(-1)
  const [prodConfirm, setProdConfirm] = useState<PendingProdConfirm | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const hostMetaById = useMemo(() => {
    const map: Record<string, { color: string; isProduction: boolean }> = {}
    for (const h of hosts) {
      map[h.id] = { color: h.color || '', isProduction: Boolean(h.isProduction) }
    }
    return map
  }, [hosts])

  const allPanes = useMemo(() => {
    const list: Array<{
      paneId: string
      tabId: string
      tabIndex: number
      sessionId: string
      hostName: string
      hostAddr: string
      color: string
      isProduction: boolean
      connected: boolean
    }> = []

    tabs.forEach((tab, idx) => {
      const leaves = collectLeafPanes(tab.root)
      for (const leaf of leaves) {
        const sess = sessionById[leaf.sessionId]
        const meta = sess?.hostId ? hostMetaById[sess.hostId] : undefined
        list.push({
          paneId: leaf.paneId,
          tabId: tab.tabId,
          tabIndex: idx + 1,
          sessionId: leaf.sessionId,
          hostName: sess?.hostName || '未知主机',
          hostAddr: sess ? `${sess.username}@${sess.host}` : '',
          color: meta?.color ?? '',
          isProduction: Boolean(meta?.isProduction),
          connected: sess?.status === 'connected'
        })
      }
    })
    return list
  }, [tabs, sessionById, hostMetaById])

  const currentTabPanes = useMemo(
    () => allPanes.filter((p) => p.tabId === tabId),
    [allPanes, tabId]
  )

  const activeTargetPanes = useMemo(() => {
    if (broadcast.mode === 'tab') return currentTabPanes
    const targetSet = new Set(broadcast.targetPaneIds)
    return allPanes.filter((p) => targetSet.has(p.paneId))
  }, [broadcast.mode, broadcast.targetPaneIds, currentTabPanes, allPanes])

  const activeProdPanes = useMemo(
    () => activeTargetPanes.filter((p) => p.isProduction),
    [activeTargetPanes]
  )

  const selectedCount = activeTargetPanes.length

  // 若通过快捷键/命令面板绕过按钮直接开启广播且目标包含未确认的生产主机，立即弹确认框，取消则自动关闭广播
  useEffect(() => {
    const unconfirmed = activeProdPanes.filter(
      (p) => !confirmedProdPanesInBroadcast.has(p.paneId)
    )
    if (unconfirmed.length === 0) return
    setProdConfirm((prev) => {
      if (prev) return prev
      return {
        targets: unconfirmed.map((p) => ({
          paneId: p.paneId,
          sessionId: p.sessionId,
          hostName: p.hostName
        })),
        title: '确认对生产主机开启广播输入',
        confirmText: '确认开启广播',
        onConfirm: () => {
          markBroadcastProdPanesConfirmed(unconfirmed.map((p) => p.paneId))
        },
        onCancel: () => {
          clearBroadcastProdConfirmations()
          setBroadcastEnabled(false)
        }
      }
    })
  }, [activeProdPanes, setBroadcastEnabled])

  const confirmProdTargetsIfNeeded = useCallback(
    (
      candidatePaneIds: string[],
      title: string,
      confirmText: string,
      onProceed: () => void
    ) => {
      const candidateSet = new Set(candidatePaneIds)
      const unconfirmedProd = allPanes.filter(
        (p) =>
          candidateSet.has(p.paneId) &&
          p.isProduction &&
          !confirmedProdPanesInBroadcast.has(p.paneId)
      )
      if (unconfirmedProd.length === 0) {
        onProceed()
        return
      }
      setProdConfirm({
        targets: unconfirmedProd.map((p) => ({
          paneId: p.paneId,
          sessionId: p.sessionId,
          hostName: p.hostName
        })),
        title,
        confirmText,
        onConfirm: () => {
          markBroadcastProdPanesConfirmed(unconfirmedProd.map((p) => p.paneId))
          onProceed()
        }
      })
    },
    [allPanes]
  )

  const handleModeChange = (nextMode: 'tab' | 'custom') => {
    if (nextMode === broadcast.mode) return
    if (nextMode === 'tab') {
      confirmProdTargetsIfNeeded(
        currentTabPanes.map((p) => p.paneId),
        '确认广播到含生产主机的当前标签',
        '确认切换',
        () => setBroadcastMode('tab')
      )
      return
    }
    setBroadcastMode('custom')
  }

  const handleToggleTarget = (paneId: string, currentlyChecked: boolean) => {
    if (currentlyChecked) {
      toggleBroadcastTarget(paneId)
      return
    }
    confirmProdTargetsIfNeeded(
      [paneId],
      '确认将生产主机加入广播目标',
      '确认加入',
      () => toggleBroadcastTarget(paneId)
    )
  }

  const handleBatchSelectTargets = (paneIds: string[], label: string) => {
    confirmProdTargetsIfNeeded(
      paneIds,
      `确认将含生产主机的「${label}」加入广播`,
      '确认选中',
      () => setBroadcastTargets(paneIds)
    )
  }

  const handleSendLine = () => {
    const cmd = lineInput
    if (!cmd.trim() || selectedCount === 0) return

    const doSend = () => {
      sendBroadcastInput(`${cmd}\r`)
      recordCommand(cmd)
      setSentHistory((prev) => [cmd, ...prev.filter((item) => item !== cmd)].slice(0, 50))
      setHistCursor(-1)
      setLineInput('')
      inputRef.current?.focus()
    }

    const dangerousHits = detectDangerousKeywords(cmd)
    if (dangerousHits.length > 0) {
      const prodNames = Array.from(new Set(activeProdPanes.map((p) => p.hostName)))
      const targetSummary =
        prodNames.length > 0
          ? `${selectedCount} 个终端（含生产主机：${prodNames.join('、')}）`
          : `${selectedCount} 个广播目标终端`
      useUiStore.getState().requestDangerousCommandConfirm({
        title: '确认广播高危命令',
        command: cmd,
        targetLabel: targetSummary,
        isProduction: prodNames.length > 0,
        onConfirm: doSend,
        onCancel: () => {
          inputRef.current?.focus()
        }
      })
      return
    }

    doSend()
  }

  const focusCurrentTabTerminal = useCallback(() => {
    const state = useSessionsStore.getState()
    const tab = state.tabs.find((t) => t.tabId === tabId)
    if (!tab) return
    const leaf = findLeafPane(tab.root, tab.focusedPaneId) ?? collectLeafPanes(tab.root)[0]
    if (leaf?.shellId) {
      focusTerminal(leaf.shellId)
    }
  }, [tabId])

  const prodHostNames = useMemo(
    () => Array.from(new Set(activeProdPanes.map((p) => p.hostName))),
    [activeProdPanes]
  )

  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-2 overflow-x-auto border-t border-line-subtle bg-[var(--status-warning-bg)] px-2.5 text-sm no-scrollbar">
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap font-medium text-warning">
          <Radio className="size-3.5 shrink-0 animate-pulse" />
          <span>广播</span>
        </div>

        {/* 范围选择器 */}
        <Popover open={scopeOpen} onOpenChange={setScopeOpen}>
          <PopoverTrigger asChild>
            <Button variant="secondary" size="xs" className="shrink-0 whitespace-nowrap">
              <span>
                {broadcast.mode === 'tab' ? (
                  <>
                    当前标签<span className="hidden lg:inline">全部</span> ({selectedCount})
                  </>
                ) : (
                  <>
                    自定义<span className="hidden lg:inline">主机</span> ({selectedCount})
                  </>
                )}
              </span>
              <ChevronDown className="size-3 text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            side="top"
            collisionPadding={12}
            className={cn(
              'flex w-76 max-w-[calc(100vw-24px)] flex-col gap-2.5 overflow-hidden p-2.5',
              broadcast.mode === 'custom' && 'max-h-[min(360px,54vh)]'
            )}
          >
            <div className="shrink-0">
              <SegmentedTabs<'tab' | 'custom'>
                size="xs"
                fullWidth
                value={broadcast.mode}
                onChange={handleModeChange}
                items={[
                  { value: 'tab', label: '当前标签全部窗格' },
                  { value: 'custom', label: '自定义勾选主机' }
                ]}
              />
            </div>

            {broadcast.mode === 'custom' && (
              <div className="flex min-h-0 flex-1 flex-col gap-1.5">
                <div className="flex shrink-0 items-center justify-between gap-2 text-xs">
                  <span className="truncate text-muted-foreground">选择接收广播的终端</span>
                  <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() =>
                        handleBatchSelectTargets(
                          currentTabPanes.map((p) => p.paneId),
                          '当前标签'
                        )
                      }
                      className="text-muted-foreground transition-colors hover:text-foreground hover:underline"
                    >
                      当前标签
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleBatchSelectTargets(
                          allPanes.filter((p) => p.connected).map((p) => p.paneId),
                          '全部已连'
                        )
                      }
                      className="text-muted-foreground transition-colors hover:text-foreground hover:underline"
                    >
                      全部已连
                    </button>
                    <button
                      type="button"
                      disabled={broadcast.targetPaneIds.length === 0}
                      onClick={() => setBroadcastTargets([])}
                      className="text-muted-foreground transition-colors hover:text-danger hover:underline disabled:opacity-40 disabled:no-underline"
                    >
                      清空
                    </button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
                  {allPanes.length === 0 ? (
                    <div className="flex items-center justify-center py-6 text-xs text-muted-foreground">
                      暂无可用终端窗格
                    </div>
                  ) : (
                    allPanes.map((pane) => {
                      const checked = broadcast.targetPaneIds.includes(pane.paneId)
                      const colorDot = COLOR_DOT_MAP[pane.color]
                      return (
                        <label
                          key={pane.paneId}
                          className={cn(
                            'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors duration-150',
                            checked
                              ? 'bg-selected text-foreground'
                              : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                            !pane.connected && 'opacity-70'
                          )}
                        >
                          <Checkbox
                            checked={checked}
                            onCheckedChange={() => handleToggleTarget(pane.paneId, checked)}
                          />
                          {colorDot ? (
                            <span className={cn('size-1.5 shrink-0 rounded-full', colorDot)} />
                          ) : (
                            <span
                              className={cn(
                                'size-1.5 shrink-0 rounded-full',
                                pane.connected ? 'bg-success' : 'bg-subtle-foreground/60'
                              )}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              {pane.isProduction && (
                                <span className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1 text-[11px] font-medium text-danger">
                                  生产
                                </span>
                              )}
                              <span className="min-w-0 truncate font-medium text-foreground">
                                {pane.hostName}
                              </span>
                              {!pane.connected && (
                                <span className="shrink-0 whitespace-nowrap rounded-sm bg-hover px-1 text-[11px] text-subtle-foreground">
                                  离线
                                </span>
                              )}
                            </div>
                            {pane.hostAddr && (
                              <div className="truncate font-mono text-xs text-subtle-foreground">
                                {pane.hostAddr}
                              </div>
                            )}
                          </div>
                          <span className="shrink-0 font-mono text-xs text-subtle-foreground tabular-nums">
                            #{pane.tabIndex}
                          </span>
                        </label>
                      )
                    })
                  )}
                </div>
              </div>
            )}
          </PopoverContent>
        </Popover>

        {prodHostNames.length > 0 && (
          <span
            title={`当前广播目标包含生产主机：${prodHostNames.join('、')}`}
            className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 text-xs font-medium leading-none text-danger"
          >
            {prodHostNames.length === 1 ? '含生产' : `含 ${prodHostNames.length} 台生产`}
          </span>
        )}

        {/* 输入模式切换 */}
        <SegmentedTabs<'realtime' | 'line'>
          size="xs"
          className="shrink-0 whitespace-nowrap"
          value={broadcast.inputMode}
          onChange={setBroadcastInputMode}
          items={[
            { value: 'realtime', label: '实时按键' },
            { value: 'line', label: '整行群发' }
          ]}
        />

        {/* 整行输入或状态提示 */}
        {broadcast.inputMode === 'line' ? (
          <div className="flex min-w-[180px] flex-1 items-center gap-1.5">
            <div className="relative flex min-w-0 flex-1 items-center">
              <Input
                ref={inputRef}
                data-broadcast-input="true"
                value={lineInput}
                onChange={(e) => {
                  setLineInput(e.target.value)
                  setHistCursor(-1)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleSendLine()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    if (lineInput) {
                      setLineInput('')
                      setHistCursor(-1)
                    } else {
                      inputRef.current?.blur()
                      focusCurrentTabTerminal()
                    }
                  } else if (e.key === 'ArrowUp' && sentHistory.length > 0) {
                    e.preventDefault()
                    const next = Math.min(sentHistory.length - 1, histCursor + 1)
                    setHistCursor(next)
                    setLineInput(sentHistory[next] ?? '')
                  } else if (e.key === 'ArrowDown' && histCursor >= 0) {
                    e.preventDefault()
                    const next = histCursor - 1
                    setHistCursor(next)
                    setLineInput(next >= 0 ? (sentHistory[next] ?? '') : '')
                  }
                }}
                placeholder="输入命令，回车群发..."
                className={cn('h-6 w-full font-mono text-sm', lineInput && 'pr-6')}
              />
              {lineInput && (
                <button
                  type="button"
                  title="清空命令"
                  aria-label="清空命令"
                  onClick={() => {
                    setLineInput('')
                    setHistCursor(-1)
                    inputRef.current?.focus()
                  }}
                  className="absolute right-1 inline-flex size-4 items-center justify-center rounded text-subtle-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>
            <Button
              size="xs"
              className="shrink-0 whitespace-nowrap"
              disabled={!lineInput.trim() || selectedCount === 0}
              onClick={handleSendLine}
            >
              <Send className="size-3.5" />
              <span>发送</span>
            </Button>
          </div>
        ) : (
          <div className="hidden min-w-0 flex-1 truncate whitespace-nowrap text-sm text-muted-foreground sm:block">
            键盘输入实时同步至目标窗格
          </div>
        )}

        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto shrink-0"
          onClick={() => {
            clearBroadcastProdConfirmations()
            setBroadcastEnabled(false)
          }}
          title="停止广播"
          aria-label="停止广播"
        >
          <X className="size-3" />
        </Button>
      </div>

      <ConfirmDialog
        open={prodConfirm !== null}
        onOpenChange={(open) => {
          if (!open && prodConfirm) {
            const cancel = prodConfirm.onCancel
            setProdConfirm(null)
            cancel?.()
          }
        }}
        tone="danger"
        title={prodConfirm?.title ?? '确认对生产主机广播'}
        description={
          prodConfirm ? (
            <div className="space-y-2">
              <p>以下生产主机将同步接收广播输入，请谨慎核对避免批量误操作：</p>
              <div className="flex flex-wrap gap-1.5">
                {Array.from(new Set(prodConfirm.targets.map((t) => t.hostName))).map((name) => (
                  <span
                    key={name}
                    className="inline-flex items-center gap-1 rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 text-xs font-medium text-danger"
                  >
                    <span>生产</span>
                    <span className="font-mono text-foreground">{name}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : undefined
        }
        confirmText={prodConfirm?.confirmText ?? '确认'}
        onConfirm={() => {
          const action = prodConfirm?.onConfirm
          setProdConfirm(null)
          action?.()
        }}
      />
    </>
  )
}

export const BroadcastBar = memo(function BroadcastBar({ tabId }: BroadcastBarProps) {
  const enabled = useSessionsStore((s) => s.broadcast.enabled)
  useEffect(() => {
    if (!enabled) {
      clearBroadcastProdConfirmations()
    }
  }, [enabled])
  if (!enabled) return null
  return <BroadcastBarInner tabId={tabId} />
})
