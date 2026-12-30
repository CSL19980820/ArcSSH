import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { ChevronDown, Radio, Send, X } from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { isSensitiveCommand, recordCommand } from '@/lib/commandHistory'
import { formatHostAddress } from '@/lib/hostAddress'
import { focusTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import {
  broadcastRecipients,
  broadcastTarget,
  collectLeafPanes,
  findLeafPane,
  markBroadcastProdPanesConfirmed,
  requiresBroadcastConfirmation,
  uniqueBroadcastTargets,
  useSessionsStore,
  type BroadcastReport,
  type BroadcastTarget
} from '@/stores/sessionsStore'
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

export type BroadcastProdTarget = BroadcastTarget
export { clearBroadcastProdConfirmations, markBroadcastProdPanesConfirmed } from '@/stores/sessionsStore'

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
      result.push(broadcastTarget(leaf, sess, true))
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
  slot: HTMLDivElement | null
}

export const BroadcastBar = memo(function BroadcastBar({ tabId, slot }: BroadcastBarProps) {
  const {
    broadcast,
    active,
    tabs,
    sessionById,
    setBroadcastEnabled,
    setBroadcastMode,
    toggleBroadcastTarget,
    setBroadcastTargets,
    setBroadcastInputMode,
    sendBroadcastLine
  } = useSessionsStore(
    useShallow((s) => ({
      broadcast: s.broadcast,
      active: s.activeView === 'session' && s.activeTabId === tabId,
      tabs: s.tabs,
      sessionById: s.sessionById,
      setBroadcastEnabled: s.setBroadcastEnabled,
      setBroadcastMode: s.setBroadcastMode,
      toggleBroadcastTarget: s.toggleBroadcastTarget,
      setBroadcastTargets: s.setBroadcastTargets,
      setBroadcastInputMode: s.setBroadcastInputMode,
      sendBroadcastLine: s.sendBroadcastLine
    }))
  )
  const hosts = useHostsStore((s) => s.hosts)
  const privacyMask = useHostsStore((s) => s.prefs.privacyMask)

  const [scopeOpen, setScopeOpen] = useState(false)
  const [lineInput, setLineInput] = useState('')
  const [report, setReport] = useState<BroadcastReport>()
  const originalTargets = useRef<readonly BroadcastTarget[]>([])
  const historyDraft = useRef<{ text: string; report?: BroadcastReport; targets: readonly BroadcastTarget[] }>({ text: '', targets: [] })
  const [sentHistory, setSentHistory] = useState<string[]>([])
  const [histCursor, setHistCursor] = useState(-1)
  const [prodConfirm, setProdConfirm] = useState<PendingProdConfirm | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const hostMetaById = useMemo(() => {
    const map: Record<string, { color: string; isProduction: boolean }> = {}
    if (!active) return map
    for (const h of hosts) {
      map[h.id] = { color: h.color || '', isProduction: Boolean(h.isProduction) }
    }
    return map
  }, [active, hosts])

  const allPanes = useMemo(() => {
    const list: Array<BroadcastTarget & {
      tabId: string
      tabIndex: number
      paneIndex: number
      hostAddr: string
      color: string
    }> = []
    if (!active) return list

    tabs.forEach((tab, idx) => {
      const leaves = collectLeafPanes(tab.root)
      for (const [index, leaf] of leaves.entries()) {
        const sess = sessionById[leaf.sessionId]
        const meta = sess?.hostId ? hostMetaById[sess.hostId] : undefined
        list.push({
          ...broadcastTarget(leaf, sess, Boolean(meta?.isProduction)),
          tabId: tab.tabId,
          tabIndex: idx + 1,
          paneIndex: index + 1,
          hostAddr: sess?.host ? `${sess.username}@${formatHostAddress(sess.host, sess.port, privacyMask)}` : '',
          color: meta?.color ?? ''
        })
      }
    })
    return list
  }, [active, tabs, sessionById, hostMetaById, privacyMask])

  const currentTabPanes = useMemo(
    () => allPanes.filter((p) => p.tabId === tabId),
    [allPanes, tabId]
  )

  const targetSet = useMemo(() => new Set(active ? broadcast.targetPaneIds : []), [active, broadcast.targetPaneIds])
  const activeTargetPanes = useMemo(() => uniqueBroadcastTargets(
    broadcast.mode === 'tab' ? currentTabPanes : allPanes.filter((p) => targetSet.has(p.paneId))
  ), [broadcast.mode, targetSet, currentTabPanes, allPanes])

  const activeProdPanes = useMemo(
    () => activeTargetPanes.filter((p) => p.isProduction),
    [activeTargetPanes]
  )

  const selectedCount = activeTargetPanes.length
  const offlineCount = activeTargetPanes.filter((pane) => !pane.connected).length
  const deliveryStatus = useMemo(() => {
    if (!report) return ''
    const counts = { sent: 0, unavailable: 0, unknown: 0 }
    for (const pane of activeTargetPanes) {
      const outcome = report.get(pane.key)
      if (outcome) counts[outcome]++
    }
    if (!counts.unavailable && !counts.unknown) return ''
    return [
      `已发 ${counts.sent}`,
      counts.unavailable && `未发 ${counts.unavailable}`,
      counts.unknown && `结果未知 ${counts.unknown}`
    ].filter(Boolean).join(' · ')
  }, [activeTargetPanes, report])
  const recipients = broadcastRecipients(activeTargetPanes, report)
  const retryUnknown = recipients.some((target) => report?.get(target.key) === 'unknown')
  const prior = lineInput && activeTargetPanes !== originalTargets.current && originalTargets.current.length
    ? new Set(originalTargets.current.map((target) => target.key))
    : undefined
  const changed = recipients.some((target) => report ? !report.has(target.key) : prior && !prior.has(target.key))

  // 若通过快捷键/命令面板绕过按钮直接开启广播且目标包含未确认的生产主机，立即弹确认框，取消则自动关闭广播
  useEffect(() => {
    if (!active) {
      setScopeOpen(false)
      setProdConfirm(null)
      return
    }
    const unconfirmed = activeProdPanes.filter(requiresBroadcastConfirmation)
    if (unconfirmed.length === 0) return
    setProdConfirm((prev) => {
      if (prev) return prev
      return {
        targets: unconfirmed,
        title: '确认对生产主机开启广播输入',
        confirmText: '确认开启广播',
        onConfirm: () => {
          markBroadcastProdPanesConfirmed(unconfirmed)
        },
        onCancel: () => {
          setBroadcastEnabled(false)
        }
      }
    })
  }, [active, activeProdPanes, prodConfirm, setBroadcastEnabled])

  const confirmProdTargetsIfNeeded = useCallback(
    (
      candidatePaneIds: string[],
      title: string,
      confirmText: string,
      onProceed: () => void
    ) => {
      const candidateSet = new Set(candidatePaneIds)
      const unconfirmedProd = allPanes.filter(
        (p) => candidateSet.has(p.paneId) && requiresBroadcastConfirmation(p)
      )
      if (unconfirmedProd.length === 0) {
        onProceed()
        return
      }
      setProdConfirm({
        targets: unconfirmedProd,
        title,
        confirmText,
        onConfirm: () => {
          markBroadcastProdPanesConfirmed(unconfirmedProd)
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

  const editLine = (text: string) => {
    originalTargets.current = activeTargetPanes
    setLineInput(text)
    setReport(undefined)
    setHistCursor(-1)
  }

  const handleSendLine = () => {
    const cmd = lineInput
    if (!cmd.trim() || recipients.length === 0) return
    const scope = { tabId, broadcast, targets: activeTargetPanes }

    const doSend = () => {
      if (inputRef.current?.value !== cmd) {
        toast.warning('输入已变更，命令未发送')
        return
      }
      const next = sendBroadcastLine(`${cmd}\r`, scope, report, retryUnknown || changed)
      if (!next) {
        toast.warning('目标已变更，请核对后再发送')
        inputRef.current?.focus()
        return
      }
      const sent = recipients.some((p) => next.get(p.key) === 'sent')
      if (sent && !Array.from(report?.values() ?? []).includes('sent')) recordCommand(cmd)
      if (activeTargetPanes.some((p) => next.get(p.key) === 'unavailable' || next.get(p.key) === 'unknown')) {
        setReport(next)
      } else {
        if (!isSensitiveCommand(cmd)) {
          setSentHistory((prev) => [cmd, ...prev.filter((item) => item !== cmd)].slice(0, 50))
        }
        editLine('')
      }
      setHistCursor(-1)
      inputRef.current?.focus()
    }

    const dangerousHits = detectDangerousKeywords(cmd)
    if (dangerousHits.length > 0 || retryUnknown || changed) {
      const prodNames = Array.from(new Set(recipients.filter((p) => p.isProduction).map((p) => p.hostName)))
      const names = Array.from(new Set(recipients.map((target) => target.hostName)))
      const targetSummary = `${recipients.length} 个终端，${names.join('、')}`
      useUiStore.getState().requestDangerousCommandConfirm({
        title: retryUnknown ? '结果未知，再次发送可能重复' : changed ? '目标终端已更换，确认发送' : '确认广播高危命令',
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

  if (!active || !slot) return null

  return createPortal(
    <>
      <div className="@container flex min-h-9 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-line-subtle bg-[var(--status-warning-bg)] px-2.5 py-1 text-sm">
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap font-medium text-warning">
          <Radio className="size-3.5 shrink-0 animate-pulse" />
          <span>广播</span>
        </div>

        {/* 范围选择器 */}
        <Popover open={scopeOpen} onOpenChange={setScopeOpen}>
          <PopoverTrigger asChild>
            <Button variant="secondary" size="xs" className="shrink-0 whitespace-nowrap">
              <span>{broadcast.mode === 'tab' ? '当前标签' : '自定义'} ({selectedCount})</span>
              {offlineCount > 0 && <span className="text-warning">{offlineCount} 离线</span>}
              <ChevronDown className="size-3 text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            side="top"
            onCloseAutoFocus={(event) => {
              // 菜单退出动画期间用户已经回到命令框，不能再把回车交给范围按钮。
              if (document.activeElement === inputRef.current) event.preventDefault()
            }}
            collisionPadding={12}
            className="flex max-h-[min(360px,54vh)] w-96 max-w-[calc(100vw-24px)] flex-col gap-2.5 overflow-hidden p-2.5"
          >
            <div className="shrink-0">
              <SegmentedTabs<'tab' | 'custom'>
                size="xs"
                fullWidth
                value={broadcast.mode}
                onChange={handleModeChange}
                items={[
                  { value: 'tab', label: '当前标签全部窗格' },
                  { value: 'custom', label: '自定义窗格' }
                ]}
              />
            </div>

              <div className="flex min-h-0 flex-1 flex-col gap-1.5">
                {broadcast.mode === 'custom' && (
                <div className="flex shrink-0 items-center justify-between gap-2 text-xs">
                  <span className="truncate">已选 {selectedCount}</span>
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
                )}
                <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
                  {allPanes.length === 0 ? (
                    <div className="flex items-center justify-center py-6 text-xs text-muted-foreground">
                      暂无可用终端窗格
                    </div>
                  ) : (
                    scopeOpen && (broadcast.mode === 'custom' ? allPanes : activeTargetPanes).map((pane) => {
                      const checked = broadcast.mode === 'tab' || targetSet.has(pane.paneId)
                      const outcome = report?.get(pane.key)
                      const colorDot = COLOR_DOT_MAP[pane.color]
                      return (
                        <label
                          key={pane.paneId}
                          className={cn(
                            'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors duration-150',
                            broadcast.mode === 'custom' && 'cursor-pointer',
                            checked
                              ? 'bg-selected text-foreground'
                              : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                            !pane.connected && 'opacity-70'
                          )}
                        >
                          {broadcast.mode === 'custom' && <Checkbox
                            aria-label={`${pane.hostName} 标签 ${pane.tabIndex} 窗格 ${pane.paneIndex}`}
                            checked={checked}
                            onCheckedChange={() => handleToggleTarget(pane.paneId, checked)}
                          />}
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
                          {outcome && broadcast.inputMode === 'line' && (
                            <span className={cn('shrink-0 text-xs', outcome === 'sent' ? 'text-success' : 'text-warning')}>
                              {outcome === 'sent' ? '已发送' : outcome === 'unknown' ? '结果未知' : '未发送'}
                            </span>
                          )}
                          <span className="shrink-0 text-xs text-subtle-foreground tabular-nums">
                            标签 {pane.tabIndex} / 窗格 {pane.paneIndex}
                          </span>
                        </label>
                      )
                    })
                  )}
                </div>
              </div>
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

        {broadcast.inputMode === 'line' && deliveryStatus && (
          <span role="status" aria-label="广播发送状态" className="shrink-0 whitespace-nowrap text-xs font-medium text-warning tabular-nums">
            {deliveryStatus}
          </span>
        )}

        {/* 窄窗将输入和发送一起换到下一行，避免状态挤占输入空间。 */}
        {broadcast.inputMode === 'line' ? (
          <div className="order-last flex min-w-0 basis-full items-center gap-1.5 @[720px]:order-none @[720px]:min-w-[240px] @[720px]:flex-1">
            <div className="relative flex min-w-0 flex-1 items-center">
              <Input
                ref={inputRef}
                data-broadcast-input="true"
                aria-label="广播命令"
                value={lineInput}
                onChange={(e) => editLine(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.stopPropagation()
                    if (!e.repeat) handleSendLine()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    if (lineInput) {
                      editLine('')
                    } else {
                      inputRef.current?.blur()
                      focusCurrentTabTerminal()
                    }
                  } else if (e.key === 'ArrowUp' && sentHistory.length > 0) {
                    e.preventDefault()
                    if (histCursor < 0) historyDraft.current = { text: lineInput, report, targets: originalTargets.current }
                    setReport(undefined)
                    originalTargets.current = activeTargetPanes
                    const next = Math.min(sentHistory.length - 1, histCursor + 1)
                    setHistCursor(next)
                    setLineInput(sentHistory[next] ?? '')
                  } else if (e.key === 'ArrowDown' && histCursor >= 0) {
                    e.preventDefault()
                    const next = histCursor - 1
                    setHistCursor(next)
                    if (next < 0) {
                      setLineInput(historyDraft.current.text)
                      setReport(historyDraft.current.report)
                      originalTargets.current = historyDraft.current.targets
                    } else {
                      setLineInput(sentHistory[next])
                    }
                  }
                }}
                placeholder="输入命令，回车群发"
                className={cn('h-6 w-full font-mono text-sm', lineInput && 'pr-6')}
              />
              {lineInput && (
                <button
                  type="button"
                  title="清空命令"
                  aria-label="清空命令"
                  onClick={() => {
                    editLine('')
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
              disabled={!lineInput.trim() || recipients.length === 0}
              onClick={handleSendLine}
            >
              <Send className="size-3.5" />
              <span>
                {changed ? '核对新目标' : !report ? '发送' : retryUnknown ? `核实后重试 ${recipients.length}`
                  : recipients.length ? `重试未发 ${recipients.length}` : selectedCount ? '已发送' : '发送'}
              </span>
            </Button>
          </div>
        ) : (
          <div className="hidden min-w-0 flex-1 truncate whitespace-nowrap text-sm text-muted-foreground sm:block">
            仅同步已选窗格的按键
          </div>
        )}

        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto shrink-0"
          onClick={() => {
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
    </>,
    slot
  )
})
