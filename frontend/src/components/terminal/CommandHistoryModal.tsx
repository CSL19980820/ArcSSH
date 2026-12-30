import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Clock,
  History,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Trash2
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { removeHistoryCommand, searchHistory } from '@/lib/commandHistory'
import { modKeyLabel } from '@/lib/platform'
import { focusTerminal } from '@/lib/terminalRegistry'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { dispatchHistoryCommand, isHighRiskCommand, resolveActiveShellTarget, stillFocused } from './commandTarget'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle
} from '@/components/ui/dialog'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { cn } from '@/lib/utils'

type HistoryScope = 'host' | 'all' | 'remote'

interface DisplayHistoryItem {
  key: string
  command: string
  isRemote: boolean
  usedCount?: number
  lastTs?: number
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
 * 命令历史模糊搜索面板（Ctrl+Shift+R），支持本机（当前主机/全部主机）与远端服务端 Shell 历史。
 */
export function CommandHistoryModal() {
  const open = useUiStore((s) => s.historySearchOpen)
  if (!open) return null
  return <CommandHistoryModalBody />
}

function CommandHistoryModalBody() {
  const focused = useSessionsStore(s => s.focusedCommandPane())
  const activeSessionId = focused?.sessionId
  const activeSession = useSessionsStore(s => activeSessionId ? s.sessionById[activeSessionId] : undefined)
  const target = resolveActiveShellTarget(activeSessionId, focused?.shellId)

  const currentHostId = activeSession?.hostId || ''
  const canLoadRemote = Boolean(activeSessionId && activeSession?.status === 'connected')

  const [scope, setScope] = useState<HistoryScope>(() => (currentHostId ? 'host' : 'all'))
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [version, setVersion] = useState(0)

  const [remoteCommands, setRemoteCommands] = useState<string[]>([])
  const [remoteLoadedSessionId, setRemoteLoadedSessionId] = useState('')
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [remoteError, setRemoteError] = useState('')

  const inputRef = useRef<HTMLInputElement | null>(null)
  const rowRefs = useRef<Array<HTMLDivElement | null>>([])
  const remoteReqSeqRef = useRef(0)

  const closeAndRefocus = useCallback(() => {
    useUiStore.getState().closeHistorySearch()
    const target = resolveActiveShellTarget()
    if (target) {
      requestAnimationFrame(() => { if (stillFocused(target)) focusTerminal(target.shellId) })
    }
  }, [])

  const fetchRemoteHistory = useCallback(async (sessionId: string) => {
    if (!sessionId) return
    const reqSeq = ++remoteReqSeqRef.current
    setRemoteLoading(true)
    setRemoteError('')
    try {
      const list = await backendApi.getRemoteShellHistory(sessionId, 300)
      if (reqSeq !== remoteReqSeqRef.current) return
      setRemoteCommands(Array.isArray(list) ? list : [])
      setRemoteLoadedSessionId(sessionId)
    } catch (err) {
      if (reqSeq !== remoteReqSeqRef.current) return
      setRemoteError(err instanceof Error ? err.message : '读取服务端历史失败')
      setRemoteCommands([])
      setRemoteLoadedSessionId(sessionId)
    } finally {
      if (reqSeq === remoteReqSeqRef.current) {
        setRemoteLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (scope !== 'remote') return
    if (!canLoadRemote || !activeSessionId) {
      setScope(currentHostId ? 'host' : 'all')
      return
    }
    if (remoteLoadedSessionId !== activeSessionId) {
      void fetchRemoteHistory(activeSessionId)
    }
  }, [scope, canLoadRemote, activeSessionId, currentHostId, remoteLoadedSessionId, fetchRemoteHistory])

  const entries = useMemo<DisplayHistoryItem[]>(() => {
    if (scope === 'remote') {
      if (remoteLoading || remoteError || !canLoadRemote || remoteLoadedSessionId !== activeSessionId) return []
      const terms = query.trim().toLowerCase().split(/\s+/)
      const filtered: DisplayHistoryItem[] = []
      for (let i = 0; i < remoteCommands.length; i += 1) {
        const cmd = remoteCommands[i]
        if (!cmd) continue
        const lower = cmd.toLowerCase()
        if (!terms.every(term => lower.includes(term))) continue
        filtered.push({
          key: `remote-${i}-${cmd}`,
          command: cmd,
          isRemote: true
        })
        if (filtered.length >= 200) break
      }
      return filtered
    }

    void version
    const list = searchHistory(query, {
      hostId: scope === 'host' ? currentHostId : undefined,
      hostOnly: scope === 'host',
      limit: 80
    })

    return list.map((item) => {
      const hostStat = currentHostId ? item.hosts[currentHostId] : undefined
      return {
        key: `local-${item.command}`,
        command: item.command,
        isRemote: false,
        usedCount: scope === 'host' && hostStat ? hostStat.count : item.count,
        lastTs: scope === 'host' && hostStat ? hostStat.lastUsedAt : item.lastUsedAt
      }
    })
  }, [query, scope, currentHostId, version, remoteCommands, remoteLoading, remoteError,
    canLoadRemote, remoteLoadedSessionId, activeSessionId])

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

  const availableScopes = useMemo<HistoryScope[]>(() => {
    const list: HistoryScope[] = []
    if (currentHostId) list.push('host')
    list.push('all')
    if (canLoadRemote) list.push('remote')
    return list
  }, [currentHostId, canLoadRemote])

  const sendHistoryCommand = (command: string, execute: boolean) => {
    if (dispatchHistoryCommand(target, command, execute)) useUiStore.getState().closeHistorySearch()
  }

  const handleDeleteEntry = (command: string, e: React.MouseEvent) => {
    e.stopPropagation()
    removeHistoryCommand(command, scope === 'host' ? currentHostId : undefined)
    setVersion(v => v + 1)
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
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
      if (!e.repeat) sendHistoryCommand(current.command, e.ctrlKey || e.metaKey || e.shiftKey)
      return
    }
    if (e.key === 'Tab' && availableScopes.length > 1) {
      e.preventDefault()
      setScope((prev) => {
        const idx = availableScopes.indexOf(prev)
        return availableScopes[(idx + (e.shiftKey ? -1 : 1) + availableScopes.length) % availableScopes.length]
      })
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
        placement="top"
        onEscapeKeyDown={e => { if (e.isComposing || e.keyCode === 229) e.preventDefault() }}
        className="flex max-h-[min(560px,74vh)] w-[min(680px,92vw)] max-w-none flex-col gap-0 overflow-hidden rounded-xl border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-none"
      >
        <DialogTitle className="sr-only">命令历史</DialogTitle>
        <DialogDescription className="sr-only">
          模糊搜索并填入或执行本机与服务端历史命令
        </DialogDescription>

        {/* 顶部搜索框 + 三范围切换 */}
        <div
          data-dialog-drag-handle=""
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line-subtle px-3.5 py-2 select-none"
        >
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            aria-label="搜索历史命令"
            onKeyDown={handleKeyDown}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setSelectedIndex(0)
            }}
            placeholder={
              scope === 'remote'
                ? '搜索服务端历史命令（支持空格多词过滤）...'
                : '搜索历史命令（支持空格多词过滤）...'
            }
            className="h-7 min-w-0 flex-[1_1_210px] bg-transparent font-mono text-base text-foreground placeholder:font-sans placeholder:text-subtle-foreground focus:outline-none"
          />

          <SegmentedTabs<HistoryScope>
            size="xs"
            value={scope}
            onChange={(next) => {
              setScope(next)
              setSelectedIndex(0)
              inputRef.current?.focus()
            }}
            items={[
              { value: 'host', label: '当前主机', disabled: !currentHostId },
              { value: 'all', label: '全部主机' },
              { value: 'remote', label: '服务端历史', disabled: !canLoadRemote }
            ]}
          />

          {scope === 'remote' && canLoadRemote && activeSessionId && (
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={remoteLoading}
              title="刷新服务端历史"
              aria-label="刷新服务端历史"
              onClick={() => void fetchRemoteHistory(activeSessionId)}
            >
              <RefreshCw className={cn('size-3.5', remoteLoading && 'animate-spin')} />
            </Button>
          )}
        </div>

        {/* 历史命令列表 */}
        <div role={entries.length ? 'list' : undefined} className="min-h-0 flex-auto overflow-y-auto p-1.5">
          {scope === 'remote' && remoteLoading ? (
            <div className="flex min-h-24 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-muted-foreground" />
              <span>正在读取服务端 Shell 历史...</span>
            </div>
          ) : scope === 'remote' && remoteError ? (
            <div className="flex min-h-24 flex-col items-center justify-center gap-2.5 text-sm text-muted-foreground">
              <AlertTriangle className="size-4 text-warning" />
              <span className="max-w-md truncate px-4 text-center">{remoteError}</span>
              {activeSessionId && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void fetchRemoteHistory(activeSessionId)}
                >
                  <RefreshCw className="size-3.5" />
                  <span>重试</span>
                </Button>
              )}
            </div>
          ) : entries.length === 0 ? (
            <div className="flex min-h-24 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
              <History className="size-4 text-subtle-foreground" />
              <span>
                {query.trim()
                  ? '没有匹配的历史命令'
                  : scope === 'remote'
                    ? '远端暂未读取到 Shell 历史记录'
                    : '暂无本机命令历史记录'}
              </span>
            </div>
          ) : (
            entries.map((entry, idx) => {
              const active = idx === selectedIndex
              const risky = isHighRiskCommand(entry.command)

              return (
                <div
                  key={entry.key}
                  role="listitem"
                  ref={(el) => {
                    rowRefs.current[idx] = el
                  }}
                  onMouseMove={() => setSelectedIndex(idx)}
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
                    {!entry.isRemote && (
                      <span className="hidden items-center gap-1 text-xs text-subtle-foreground tabular-nums sm:inline-flex">
                        <span>{entry.usedCount ?? 0}次</span>
                        {(entry.lastTs ?? 0) > 0 && (
                          <>
                            <span>·</span>
                            <Clock className="size-3" />
                            <span>{formatRelativeTime(entry.lastTs!)}</span>
                          </>
                        )}
                      </span>
                    )}

                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="xs"
                        title="填入终端 (Enter)"
                        aria-label="填入"
                        onClick={(e) => {
                          e.stopPropagation()
                          sendHistoryCommand(entry.command, false)
                        }}
                      >
                        <Send className="size-3.5" />
                        <span className="hidden sm:inline">填入</span>
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        aria-label="执行"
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
                        <span className="hidden sm:inline">执行</span>
                      </Button>
                      {!entry.isRemote && (
                        <Button
                          variant="ghost"
                          size="xs"
                          title={scope === 'host' ? '仅从当前主机的本机历史移除' : '从全部主机的本机历史移除'}
                          aria-label={scope === 'host' ? '从当前主机移除' : '从全部主机移除'}
                          onClick={(e) => handleDeleteEntry(entry.command, e)}
                        >
                          <Trash2 className="size-3.5" />
                          <span className="hidden sm:inline">删除</span>
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              )
            })
          )}
        </div>

        {/* 底部极简键盘导览栏 */}
        <div
          data-dialog-drag-handle=""
          className="flex h-7 shrink-0 items-center justify-between border-t border-line-subtle bg-surface-1 px-3.5 text-xs text-subtle-foreground select-none"
        >
          <div className="flex shrink-0 items-center gap-2 font-mono">
            <span className="hidden sm:inline">↑↓ 选择</span>
            <span>Enter 填入</span>
            <span>{modKeyLabel()}+Enter 执行</span>
            {availableScopes.length > 1 && <span className="hidden sm:inline">Tab 切范围</span>}
          </div>
          <span className="min-w-0 truncate px-2 text-foreground" title={target?.targetLabel}>{target?.targetLabel}</span>
          <span className="shrink-0 font-mono tabular-nums">{entries.length} 条</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default CommandHistoryModal
