import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Radio, Send, X } from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { recordCommand } from '@/lib/commandHistory'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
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

  const prodHostNames = useMemo(
    () => Array.from(new Set(activeProdPanes.map((p) => p.hostName))),
    [activeProdPanes]
  )

  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-2 border-t border-line-subtle bg-[var(--status-warning-bg)] px-2.5 text-sm">
        <div className="flex shrink-0 items-center gap-1.5 font-medium text-warning">
          <Radio className="size-3.5 animate-pulse" />
          <span>广播</span>
        </div>

        {/* 范围选择器 */}
        <Popover open={scopeOpen} onOpenChange={setScopeOpen}>
          <PopoverTrigger asChild>
            <Button variant="secondary" size="xs" className="shrink-0">
              <span>
                {broadcast.mode === 'tab'
                  ? `当前标签全部 (${selectedCount})`
                  : `自定义主机 (${selectedCount})`}
              </span>
              <ChevronDown className="size-3 text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            side="top"
            collisionPadding={12}
            className={cn(
              'flex w-72 flex-col gap-2.5 overflow-hidden rounded-lg border border-line bg-surface-3 p-2.5 shadow-[var(--shadow-popover)]',
              broadcast.mode === 'custom' && 'h-[min(360px,54vh)]'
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
                <div className="flex shrink-0 items-center justify-between text-xs">
                  <span className="text-muted-foreground">选择接收广播的终端</span>
                  <div className="flex items-center gap-2">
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
                  </div>
                </div>
                <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
                  {allPanes.map((pane) => {
                    const checked = broadcast.targetPaneIds.includes(pane.paneId)
                    const colorDot = COLOR_DOT_MAP[pane.color]
                    return (
                      <label
                        key={pane.paneId}
                        className={cn(
                          'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-base transition-colors duration-150',
                          checked
                            ? 'bg-selected text-foreground'
                            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={() => handleToggleTarget(pane.paneId, checked)}
                        />
                        {colorDot && (
                          <span className={cn('size-1.5 shrink-0 rounded-full', colorDot)} />
                        )}
                        {pane.isProduction && (
                          <span className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger">
                            生产
                          </span>
                        )}
                        <span className="flex-1 truncate font-medium">{pane.hostName}</span>
                        <span className="shrink-0 font-mono text-xs text-subtle-foreground tabular-nums">
                          #{pane.tabIndex}
                        </span>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}
          </PopoverContent>
        </Popover>

        {prodHostNames.length > 0 && (
          <span
            title={`当前广播目标包含生产主机：${prodHostNames.join('、')}`}
            className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 text-xs font-medium leading-none text-danger"
          >
            {prodHostNames.length === 1 ? '含生产' : `含 ${prodHostNames.length} 台生产`}
          </span>
        )}

        {/* 输入模式切换 */}
        <SegmentedTabs<'realtime' | 'line'>
          size="xs"
          value={broadcast.inputMode}
          onChange={setBroadcastInputMode}
          items={[
            { value: 'realtime', label: '实时按键' },
            { value: 'line', label: '整行群发' }
          ]}
        />

        {/* 整行输入或状态提示 */}
        {broadcast.inputMode === 'line' ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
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
              placeholder="输入命令，回车群发到选中终端..."
              className="h-6 flex-1 font-mono text-sm"
            />
            <Button
              size="xs"
              disabled={!lineInput.trim() || selectedCount === 0}
              onClick={handleSendLine}
            >
              <Send className="size-3.5" />
              <span>发送</span>
            </Button>
          </div>
        ) : (
          <div className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            键盘输入实时同步至目标窗格
          </div>
        )}

        <Button
          variant="ghost"
          size="icon-xs"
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
