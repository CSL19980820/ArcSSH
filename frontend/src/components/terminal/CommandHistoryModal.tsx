import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Clock, History, Play, Search, Send, ShieldAlert, Trash2 } from 'lucide-react'
import {
  removeHistoryCommand,
  searchHistory,
  type CommandHistoryEntry
} from '@/lib/commandHistory'
import { modKeyLabel } from '@/lib/platform'
import { focusTerminal, sendInputToTerminal } from '@/lib/terminalRegistry'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { resolveActiveShellTarget } from '@/components/terminal/SnippetsPopover'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle
} from '@/components/ui/dialog'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { cn } from '@/lib/utils'

const HIGH_RISK_CMD_RE =
  /(\brm\s+-[^\s]*[rf][^\s]*|\brm\s+|--no-preserve-root|\bshutdown\b|\breboot\b|\bpoweroff\b|\bhalt\b|\binit\s+[06]\b|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bdrop\s+(?:database|table|schema)\b|\btruncate\s+table\b|\bdelete\s+from\b|\bchmod\s+-R\s+777\b|\bchown\s+-R\b|\bkill\s+-9\b|\bpkill\b|\bsystemctl\s+(?:stop|disable|restart)\b|>\s*\/dev\/(?:sd|vd|nvme|hd)[a-z0-9]*)/i

function isHighRiskCommand(command: string): boolean {
  return HIGH_RISK_CMD_RE.test(command)
}

function formatRelativeTime(ts: number): string {
  if (!ts || ts <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}h前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 30) return `${diffDay}d前`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/**
 * 本机命令历史模糊搜索面板（Ctrl+Shift+R）。
 */
export function CommandHistoryModal() {
  const open = useUiStore((s) => s.historySearchOpen)
  if (!open) return null
  return <CommandHistoryModalBody />
}

function CommandHistoryModalBody() {
  const activeSession = useSessionsStore((s) => {
    const sid = s.activeSessionId
    return sid ? s.sessionById[sid] : undefined
  })

  const currentHostId = activeSession?.hostId || ''
  const [scope, setScope] = useState<'host' | 'all'>(() => (currentHostId ? 'host' : 'all'))
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [version, setVersion] = useState(0)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const rowRefs = useRef<Array<HTMLDivElement | null>>([])

  const closeAndRefocus = useCallback(() => {
    useUiStore.getState().closeHistorySearch()
    const target = resolveActiveShellTarget()
    if (target.shellId) {
      requestAnimationFrame(() => focusTerminal(target.shellId))
    }
  }, [])

  const entries = useMemo<CommandHistoryEntry[]>(() => {
    void version
    const allMatched = searchHistory(query, {
      hostId: scope === 'host' && currentHostId ? currentHostId : undefined,
      limit: 120
    })
    if (scope === 'host' && currentHostId) {
      return allMatched.filter((item) => Boolean(item.hosts[currentHostId])).slice(0, 80)
    }
    return allMatched.slice(0, 80)
  }, [query, scope, currentHostId, version])

  useEffect(() => {
    setSelectedIndex((prev) => {
      if (entries.length === 0) return 0
      return Math.min(prev, entries.length - 1)
    })
  }, [entries.length])

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(id)
  }, [])

  useEffect(() => {
    rowRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  const sendHistoryCommand = useCallback((command: string, execute: boolean) => {
    const target = resolveActiveShellTarget()
    useUiStore.getState().closeHistorySearch()

    const doSend = () => {
      if (!target.shellId) return
      const payload =
        execute && !command.endsWith('\r') && !command.endsWith('\n') ? `${command}\r` : command
      sendInputToTerminal(target.shellId, payload)
      const state = useSessionsStore.getState()
      if (state.broadcast.enabled && state.broadcast.inputMode === 'realtime') {
        state.sendBroadcastInput(payload, target.shellId)
      }
      requestAnimationFrame(() => focusTerminal(target.shellId))
    }

    if (execute && isHighRiskCommand(command)) {
      const sess = target.sessionId ? useSessionsStore.getState().sessionById[target.sessionId] : undefined
      const isProd = Boolean(
        sess?.hostId && useHostsStore.getState().hosts.find((h) => h.id === sess.hostId)?.isProduction
      )
      useUiStore.getState().requestDangerousCommandConfirm({
        title: '确认执行历史高危命令',
        command,
        targetLabel: target.targetLabel,
        isProduction: isProd,
        onConfirm: doSend,
        onCancel: () => {
          if (target.shellId) requestAnimationFrame(() => focusTerminal(target.shellId))
        }
      })
      return
    }

    doSend()
  }, [])

  const handleDeleteEntry = useCallback((command: string, e?: React.MouseEvent) => {
    e?.stopPropagation()
    removeHistoryCommand(command)
    setVersion((v) => v + 1)
  }, [])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (entries.length > 0) setSelectedIndex((i) => (i + 1) % entries.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (entries.length > 0) setSelectedIndex((i) => (i - 1 + entries.length) % entries.length)
      return
    }
    if (e.key === 'Enter') {
      const current = entries[selectedIndex]
      if (!current) return
      e.preventDefault()
      // 与快捷命令弹窗统一：Enter 仅填入不执行，Ctrl+Enter (macOS ⌘+Enter) 立即执行（兼容 Shift+Enter）
      sendHistoryCommand(current.command, e.ctrlKey || e.metaKey || e.shiftKey)
      return
    }
    if (e.key === 'Tab' && currentHostId) {
      e.preventDefault()
      setScope((prev) => (prev === 'host' ? 'all' : 'host'))
      setSelectedIndex(0)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      closeAndRefocus()
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) closeAndRefocus()
      }}
    >
      <DialogContent
        showCloseButton={false}
        instant
        onKeyDown={handleKeyDown}
        className="top-[16vh] flex max-h-[64vh] w-[min(640px,92vw)] max-w-none translate-y-0 flex-col gap-0 overflow-hidden rounded-xl border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-none"
      >
        <DialogTitle className="sr-only">本机命令历史</DialogTitle>
        <DialogDescription className="sr-only">模糊搜索并填入或执行本机历史命令</DialogDescription>

        {/* 顶部搜索框 + 范围切换 */}
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line-subtle px-3.5">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setSelectedIndex(0)
            }}
            placeholder="搜索历史命令（支持空格多词过滤）..."
            className="h-7 min-w-0 flex-1 bg-transparent font-mono text-base text-foreground placeholder:font-sans placeholder:text-subtle-foreground focus:outline-none"
          />

          <SegmentedTabs<'host' | 'all'>
            size="xs"
            value={scope}
            onChange={(next) => {
              setScope(next)
              setSelectedIndex(0)
            }}
            items={[
              { value: 'host', label: '当前主机', disabled: !currentHostId },
              { value: 'all', label: '全部主机' }
            ]}
          />
        </div>

        {/* 历史命令列表 */}
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {entries.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
              <History className="size-4 text-subtle-foreground" />
              <span>{query.trim() ? '没有匹配的历史命令' : '暂无本机命令历史记录'}</span>
            </div>
          ) : (
            entries.map((entry, idx) => {
              const active = idx === selectedIndex
              const risky = isHighRiskCommand(entry.command)
              const hostStat = currentHostId ? entry.hosts[currentHostId] : undefined
              const usedCount = scope === 'host' && hostStat ? hostStat.count : entry.count
              const lastTs = scope === 'host' && hostStat ? hostStat.lastUsedAt : entry.lastUsedAt

              return (
                <div
                  key={entry.command}
                  role="button"
                  tabIndex={-1}
                  ref={(el) => {
                    rowRefs.current[idx] = el
                  }}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => sendHistoryCommand(entry.command, false)}
                  className={cn(
                    'group flex h-8 cursor-pointer items-center justify-between gap-2.5 rounded-md px-2.5 transition-colors duration-150',
                    active ? 'bg-selected' : 'hover:bg-hover'
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {risky && (
                      <ShieldAlert
                        className="size-3.5 shrink-0 text-danger"
                        aria-label="高危命令"
                      />
                    )}
                    <span
                      title={entry.command}
                      className="truncate font-mono text-sm text-foreground"
                    >
                      {entry.command}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-xs text-subtle-foreground tabular-nums">
                      <span>{usedCount}次</span>
                      {lastTs > 0 && (
                        <>
                          <span>·</span>
                          <Clock className="size-3" />
                          <span>{formatRelativeTime(lastTs)}</span>
                        </>
                      )}
                    </span>

                    <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        title="填入终端 (Enter)"
                        onClick={(e) => {
                          e.stopPropagation()
                          sendHistoryCommand(entry.command, false)
                        }}
                      >
                        <Send className="size-3.5" />
                      </Button>
                      <Button
                        variant={risky ? 'destructive-ghost' : 'ghost'}
                        size="icon-xs"
                        title={
                          risky
                            ? '执行高危命令（需二次确认）'
                            : `立即执行 (${modKeyLabel()}+Enter)`
                        }
                        onClick={(e) => {
                          e.stopPropagation()
                          sendHistoryCommand(entry.command, true)
                        }}
                      >
                        <Play className="size-3.5" />
                      </Button>
                      <Button
                        variant="destructive-ghost"
                        size="icon-xs"
                        title="删除该条历史"
                        onClick={(e) => handleDeleteEntry(entry.command, e)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                </div>
              )
            })
          )}
        </div>

        {/* 底部极简键盘导览栏 */}
        <div className="flex h-7 shrink-0 items-center justify-between border-t border-line-subtle bg-surface-1 px-3.5 text-xs text-subtle-foreground">
          <div className="flex items-center gap-3 font-mono">
            <span>↑↓ 选择</span>
            <span>Enter 填入（不执行）</span>
            <span>{modKeyLabel()}+Enter 执行</span>
            {currentHostId && <span>Tab 切范围</span>}
            <span>Esc 关闭</span>
          </div>
          <span className="font-mono tabular-nums">共 {entries.length} 条</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default CommandHistoryModal
