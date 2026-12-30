import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpDown,
  CheckCircle2,
  Eraser,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  X,
  XCircle
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { cn } from '@/lib/utils'
import {
  canResumeTransfer, isTransferHistory, runTransferAction, sessionTransferCounts, transferActions,
  transferDirectory, transferPath, transferRecovery, transferSelectionHint
} from '@/lib/transferQueue'
import { useI18n } from '@/lib/i18n'
import { useTelemetryStore, type TransferRecord } from '@/stores/telemetryStore'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export type TransferFilterTab = 'all' | 'upload' | 'download' | 'relay' | 'paused' | 'error' | 'done'

const EMPTY_TRANSFERS: TransferRecord[] = []

function fmtRate(bps?: number): string {
  if (!bps || bps <= 0) return ''
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
  if (bps >= 1024) return `${(bps / 1024).toFixed(1)} KB/s`
  return `${Math.round(bps)} B/s`
}

function fmtBytesCompact(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function fmtStartTime(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return '--:--:--'
  const d = new Date(tsMs)
  if (Number.isNaN(d.getTime())) return '--:--:--'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtDuration(startMs: number, endMs?: number): string {
  if (!startMs || startMs <= 0) return ''
  const delta = Math.max(0, (endMs ?? Date.now()) - startMs)
  if (delta < 1000) return `${delta}ms`
  if (delta < 60_000) return `${(delta / 1000).toFixed(1)}s`
  const mins = Math.floor(delta / 60_000)
  const secs = Math.floor((delta % 60_000) / 1000)
  return `${mins}m${secs}s`
}

function DirectionBadgeIcon({ direction }: { direction: TransferRecord['direction'] }) {
  if (direction === 'relay') {
    return <ArrowLeftRight className="size-3.5 shrink-0 text-info" />
  }
  if (direction === 'upload') {
    return <ArrowUp className="size-3.5 shrink-0 text-success" />
  }
  return <ArrowDown className="size-3.5 shrink-0 text-brand" />
}

export interface TransferManagerPopoverProps {
  sessionId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onLocateDir: (dirPath: string) => void
  iconBtnCls?: string
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
}

/**
 * 独立传输管理按钮与弹层：
 * 单独订阅 telemetryStore.transfersBySession[sessionId]，确保高频进度更新不拖累 SftpPane 文件树重渲染。
 */
export const TransferManagerPopover = React.memo(function TransferManagerPopover({
  sessionId,
  open,
  onOpenChange,
  onLocateDir,
  iconBtnCls,
  side = 'bottom',
  align = 'end'
}: TransferManagerPopoverProps) {
  const { isZh } = useI18n()
  const [filter, setFilter] = useState<TransferFilterTab>('all')
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)
  const { transfers, running, error, paused } = useTelemetryStore(useShallow(s => {
    const records = s.transfersBySession[sessionId] ?? EMPTY_TRANSFERS
    const { running, error, paused } = sessionTransferCounts(records)
    return { transfers: open ? records : EMPTY_TRANSFERS, running, error, paused }
  }))
  useSyncExternalStore(transferActions.subscribe, open ? transferActions.snapshot : () => 0)
  const counts = sessionTransferCounts(transfers)
  const filtered = useMemo(() => {
    if (filter === 'all') return transfers
    if (filter === 'upload' || filter === 'download' || filter === 'relay') {
      return transfers.filter(tr => tr.direction === filter)
    }
    return transfers.filter(tr => tr.status === filter)
  }, [transfers, filter])
  const virtualizer = useVirtualizer({
    count: filtered.length,
    enabled: open,
    getScrollElement: () => scrollEl,
    estimateSize: () => 64,
    overscan: 4
  })
  useEffect(() => {
    if (scrollEl) scrollEl.scrollTop = 0
  }, [scrollEl, filter, sessionId])

  const handleStop = async (transferId: string, action: 'pause' | 'cancel') => {
    try {
      const result = await runTransferAction(action, transferId, action === 'pause' ? backendApi.sftpPauseTransfer : backendApi.sftpCancelTransfer)
      if (result === 'busy') toast.info(isZh ? '上一项操作仍在处理中' : 'Previous action still in progress')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleClearFinished = () => {
    useTelemetryStore.getState().clearFinishedTransfers(sessionId)
  }

  const handleRemove = (transferId: string) => {
    useTelemetryStore.getState().removeTransfer(sessionId, transferId)
  }

  const handleRetry = async (transferId: string) => {
    try {
      await runTransferAction('resume', transferId, backendApi.sftpResumeTransfer)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const tabs: Array<{ key: TransferFilterTab; label: string; count: number }> = [
    { key: 'all', label: isZh ? '全部' : 'All', count: counts.total },
    { key: 'upload', label: isZh ? '上传' : 'Uploads', count: counts.upload },
    { key: 'download', label: isZh ? '下载' : 'Downloads', count: counts.download },
    { key: 'relay', label: isZh ? '跨机' : 'Relay', count: counts.relay },
    { key: 'paused', label: isZh ? '已暂停' : 'Paused', count: counts.paused },
    { key: 'error', label: isZh ? '失败' : 'Failed', count: counts.error },
    { key: 'done', label: isZh ? '已完成' : 'Done', count: counts.done }
  ]

  const title = isZh ? '传输管理' : 'Transfers'
  const tooltipLabel = running > 0
    ? (isZh ? `${running} 项传输中` : `${running} active transfers`)
    : error > 0 ? (isZh ? `${error} 项传输失败` : `${error} failed transfers`)
      : paused > 0 ? (isZh ? `${paused} 项已暂停` : `${paused} paused transfers`) : title

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={title}
              aria-pressed={open}
              className={cn('relative', iconBtnCls)}
            >
              <ArrowUpDown
                className={cn('size-3.5', running > 0 && 'text-brand')}
              />
              {running > 0 ? (
                <span
                  aria-hidden="true"
                  className="absolute -top-0.5 -right-0.5 flex min-w-3.5 items-center justify-center rounded-full bg-brand px-1 text-xs font-semibold leading-3.5 text-brand-foreground tabular-nums animate-pulse"
                >
                  {running > 9 ? '9+' : running}
                </span>
              ) : error > 0 || paused > 0 ? (
                <span
                  aria-hidden="true"
                  className={cn('absolute top-0.5 right-0.5 size-1.5 rounded-full', error ? 'bg-danger' : 'bg-warning')}
                />
              ) : null}
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{tooltipLabel}</TooltipContent>
      </Tooltip>

      <PopoverContent
        side={side}
        align={align}
        sideOffset={6}
        collisionPadding={12}
        className="flex h-[min(460px,68vh)] w-[520px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-line bg-popover p-0 shadow-[var(--shadow-popover)]"
      >
        {/* 窄窗下保留可滚动筛选栏。 */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="sr-only">{title}</span>
            <div className="no-scrollbar flex min-w-0 items-center gap-0.5 overflow-x-auto">
              {tabs.map((tab) => {
                if (tab.key === 'relay' && !tab.count && filter !== 'relay') return null
                const active = filter === tab.key
                return (
                  <button
                    key={tab.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(tab.key)}
                    className={cn(
                      'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs whitespace-nowrap transition-[background-color,color] duration-150 tabular-nums',
                      active
                        ? 'bg-selected font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={cn(
                        'text-xs',
                        tab.key === 'error' && tab.count > 0
                          ? 'font-medium text-danger'
                          : active
                            ? 'text-foreground'
                            : 'text-subtle-foreground'
                      )}
                    >
                      {tab.count}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          <Button
            variant="ghost"
            size="icon-xs"
            disabled={counts.finished === 0}
            onClick={handleClearFinished}
            aria-label={isZh ? '清除本会话传输历史' : 'Clear session transfer history'}
            title={isZh ? '清除本会话传输历史' : 'Clear session transfer history'}
            className="shrink-0 whitespace-nowrap"
          >
            <Eraser className="size-3.5" />
          </Button>
        </div>

        {/* 任务时间线列表（固定框架内滚动，单条严格 2 行，进行中进度贴底 2px 不额外占行） */}
        <div ref={setScrollEl} className="min-h-0 flex-1 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
              <ArrowUpDown className="size-4 text-subtle-foreground" />
              <span>{counts.total === 0 ? (isZh ? '暂无传输任务' : 'No transfers') : (isZh ? '当前分类下暂无记录' : 'No matching transfers')}</span>
            </div>
          ) : (
            <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map(row => {
                const tr = filtered[row.index]
                const queued = transferActions.queued(tr.transferId)
                const busy = transferActions.busy(tr.transferId)
                const recovery = transferRecovery(tr)
                const reselect = recovery === 'reselect' ? transferSelectionHint(tr.direction, isZh) : ''
                const pct =
                  tr.bytesTotal > 0
                    ? Math.min(100, Math.max(0, Math.round((tr.bytesDone / tr.bytesTotal) * 100)))
                    : tr.status === 'done'
                      ? 100
                      : 0
                const rate = fmtRate(tr.bytesPerSec)
                const path = transferPath(tr, sessionId)
                const dirPath = transferDirectory(path)
                const sizeText =
                  tr.status === 'done'
                    ? fmtBytesCompact(tr.bytesTotal > 0 ? tr.bytesTotal : tr.bytesDone)
                    : tr.bytesTotal > 0
                      ? `${fmtBytesCompact(tr.bytesDone)}/${fmtBytesCompact(tr.bytesTotal)}`
                      : fmtBytesCompact(tr.bytesDone)

                return (
                  <div
                    key={tr.transferId}
                    className="group absolute inset-x-0 top-0 border-b border-line-subtle px-3 py-2 transition-colors duration-150 hover:bg-hover"
                    style={{ height: row.size, transform: `translateY(${row.start}px)` }}
                  >
                    {/* 第一行：方向 + 文件名 + 速率/状态 + 操作 */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <DirectionBadgeIcon direction={tr.direction} />
                        <span
                          title={path}
                          className="min-w-0 truncate text-sm font-medium text-foreground"
                        >
                          {tr.fileName}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
                        {tr.status === 'running' ? (
                          <>
                            {rate && (
                              <span className="font-mono text-xs text-muted-foreground">{rate}</span>
                            )}
                            <span className="font-mono text-xs font-medium text-brand">
                              {tr.bytesTotal > 0 ? `${pct}%` : fmtBytesCompact(tr.bytesDone)}
                            </span>
                            {canResumeTransfer(tr) && (
                              <Button variant="ghost" size="icon-xs"
                                title={isZh ? '暂停传输' : 'Pause transfer'}
                                aria-label={isZh ? '暂停传输' : 'Pause transfer'}
                                onClick={() => void handleStop(tr.transferId, 'pause')}>
                                <Pause className="size-3.5" />
                              </Button>
                            )}
                            <Button
                              variant="destructive-ghost"
                              size="icon-xs"
                              title={isZh ? '取消传输' : 'Cancel transfer'}
                              aria-label={isZh ? '取消传输' : 'Cancel transfer'}
                              onClick={() => void handleStop(tr.transferId, 'cancel')}
                            >
                              <X className="size-3" />
                            </Button>
                          </>
                        ) : (
                          <>
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 text-xs whitespace-nowrap',
                                tr.status === 'done'
                                  ? 'text-success'
                                  : tr.status === 'error'
                                    ? 'text-danger'
                                    : 'text-muted-foreground'
                              )}
                            >
                              {tr.status === 'done' ? (
                                <CheckCircle2 className="size-3" />
                              ) : tr.status === 'error' ? (
                                <XCircle className="size-3" />
                              ) : tr.status === 'paused' ? (
                                <Pause className="size-3" />
                              ) : (
                                <AlertTriangle className="size-3" />
                              )}
                              <span>
                                {tr.status === 'done'
                                  ? (isZh ? '已完成' : 'Done')
                                  : tr.status === 'error'
                                    ? (isZh ? '失败' : 'Failed')
                                    : queued ? (isZh ? '等待续传' : 'Queued')
                                      : tr.status === 'paused' ? (isZh ? '已暂停' : 'Paused') : (isZh ? '已取消' : 'Cancelled')}
                              </span>
                            </span>

                            {queued && (
                              <Button variant="ghost" size="icon-xs"
                                title={isZh ? '取消排队' : 'Cancel queued resume'}
                                aria-label={isZh ? '取消排队' : 'Cancel queued resume'}
                                onClick={() => transferActions.cancelQueued(tr.transferId)}>
                                <X className="size-3.5" />
                              </Button>
                            )}
                            {!queued && recovery === 'resume' && (
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                title={isZh ? '断点续传' : 'Resume transfer'}
                                aria-label={isZh ? '断点续传' : 'Resume transfer'}
                                disabled={busy}
                                onClick={() => void handleRetry(tr.transferId)}
                              >
                                <Play className="size-3.5" />
                              </Button>
                            )}
                            {recovery === 'retry' && (
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                title={isZh ? '重试传输' : 'Retry transfer'}
                                aria-label={isZh ? '重试传输' : 'Retry transfer'}
                                disabled={busy}
                                onClick={() => void handleRetry(tr.transferId)}
                              >
                                <RotateCcw className="size-3.5" />
                              </Button>
                            )}

                            <Button
                              variant="ghost"
                              size="icon-xs"
                              disabled={!dirPath}
                              title={(isZh ? '定位目录 ' : 'Open folder ') + dirPath}
                              aria-label={isZh ? '定位所在目录' : 'Open folder'}
                              onClick={() => {
                                onLocateDir(dirPath)
                                onOpenChange(false)
                              }}
                            >
                              <FolderOpen className="size-3.5" />
                            </Button>

                            {isTransferHistory(tr.status) && (
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                title={isZh ? '移除该记录' : 'Remove record'}
                                aria-label={isZh ? '移除该记录' : 'Remove record'}
                                disabled={busy}
                                onClick={() => handleRemove(tr.transferId)}
                              >
                                <X className="size-3" />
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* 第二行：所在目录（或失败原因） + 体积与时间耗时 */}
                    <div className="mt-1 flex items-center justify-between gap-3 pl-5 text-xs text-subtle-foreground tabular-nums">
                      {reselect ? (
                        <span className="min-w-0 flex-1 truncate text-warning" title={tr.error ? reselect + ' · ' + tr.error : reselect}>
                          {reselect}
                        </span>
                      ) : tr.status === 'error' && tr.error ? (
                        <span
                          title={`${path} — ${tr.error}`}
                          className="min-w-0 flex-1 truncate text-danger"
                        >
                          {tr.error}
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={!dirPath}
                          title={(isZh ? '定位到 ' : 'Open ') + path}
                          onClick={() => {
                            onLocateDir(dirPath)
                            onOpenChange(false)
                          }}
                          className="min-w-0 flex-1 truncate text-left font-mono transition-colors hover:text-foreground"
                        >
                          {dirPath || (isZh ? '缺少源路径' : 'Missing source path')}
                        </button>
                      )}

                      <div className="flex shrink-0 items-center gap-1.5 font-mono whitespace-nowrap">
                        <span>{sizeText}</span>
                        <span className="text-line">·</span>
                        <span>
                          {fmtStartTime(tr.startedAt)}
                          {tr.endedAt ? ` (${fmtDuration(tr.startedAt, tr.endedAt)})` : ''}
                        </span>
                      </div>
                    </div>

                    {/* 进行中贴底极细进度线，不额外增加第三行高度 */}
                    {tr.status === 'running' && (
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-selected">
                        <div
                          className="h-full w-full origin-left bg-brand transition-transform duration-150"
                          style={{ transform: `scaleX(${pct / 100})` }}
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
})
