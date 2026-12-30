import React, { useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Eraser,
  X
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { cn } from '@/lib/utils'
import {
  createCompletionTracker, runTransferAction, sessionTransferCounts, transferDirectory, transferPath
} from '@/lib/transferQueue'
import { useI18n } from '@/lib/i18n'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import type { TransferProgress } from '@/types/arcssh'
import { Button } from '@/components/ui/button'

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

const EMPTY_TRANSFERS: TransferProgress[] = []

function DirectionIcon({ direction }: { direction: TransferProgress['direction'] }) {
  if (direction === 'relay') {
    return <ArrowLeftRight className="size-3.5 shrink-0 text-info" />
  }
  if (direction === 'upload') {
    return <ArrowUp className="size-3.5 shrink-0 text-success" />
  }
  return <ArrowDown className="size-3.5 shrink-0 text-muted-foreground" />
}

export interface TransferFooterProps {
  sessionId: string
  onOpenManager?: () => void
  onLocateDir?: (dirPath: string) => void
}

/**
 * 独立传输队列底栏：独自订阅 telemetryStore.transfersBySession[sessionId]，
 * 确保传输每 100ms 刷新进度时 SftpPane 文件列表零重渲染。
 */
export const TransferFooter = React.memo(function TransferFooter({
  sessionId,
  onOpenManager,
  onLocateDir
}: TransferFooterProps) {
  const { isZh } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const { summary, first, second, all } = useTelemetryStore(useShallow(s => {
    const list = s.transfersBySession[sessionId] ?? EMPTY_TRANSFERS
    return { summary: sessionTransferCounts(list), first: list[0], second: list[1], all: expanded ? list : undefined }
  }))
  const [trackCompleted] = useState(createCompletionTracker)
  const location = useRef<{ sessionId: string; onLocateDir: TransferFooterProps['onLocateDir'] } | null>(null)
  useEffect(() => {
    location.current = { sessionId, onLocateDir }
    return () => { location.current = null }
  }, [sessionId, onLocateDir])

  useEffect(() => {
    const completed = trackCompleted(sessionId, summary.completed)
    if (!completed.length || useSessionsStore.getState().sessionById[sessionId]?.status !== 'connected') return
    const targets = new Set<string>()
    const refresh = new Set<string>()
    for (const item of completed) {
      const dir = transferDirectory(transferPath(item, sessionId))
      targets.add(dir)
      if (dir && (item.direction === 'upload' || (item.direction === 'relay' && item.dstSessionId === sessionId))) {
        refresh.add(dir)
      }
    }
    for (const targetDir of refresh) {
      window.dispatchEvent(new CustomEvent('arcssh:sftp-refresh', { detail: { sessionId, targetDir } }))
    }

    const item = completed[0]
    const targetDir = targets.size === 1 ? targets.values().next().value : undefined
    const label = item.direction === 'upload' ? (isZh ? '上传完成' : 'Upload complete')
      : item.direction === 'relay' ? (isZh ? '跨机传输完成' : 'Relay complete')
        : (isZh ? '下载完成' : 'Download complete')
    const message = completed.length === 1 ? label + ' ' + item.fileName
      : isZh ? `已完成 ${completed.length} 项文件传输` : `${completed.length} transfers completed`
    toast.success(message, {
      id: 'transfer-' + item.transferId,
      action: targetDir && location.current?.onLocateDir ? {
        label: isZh ? '打开所在目录' : 'Open folder',
        onClick: () => {
          if (location.current?.sessionId !== sessionId || useSessionsStore.getState().activeSessionId !== sessionId) {
            toast.info(isZh ? '请切回原会话定位' : 'Switch to the original session first')
            return
          }
          location.current.onLocateDir?.(targetDir)
        }
      } : undefined
    })
  }, [summary.completed, sessionId, trackCompleted, isZh])

  if (summary.total === 0) {
    return null
  }

  const visibleItems = all ?? (second ? [first, second] : [first])

  const handleCancel = async (transferId: string) => {
    try {
      const result = await runTransferAction('cancel', transferId, backendApi.sftpCancelTransfer)
      if (result === 'busy') toast.info(isZh ? '上一项操作仍在处理中' : 'Previous action still in progress')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleClearFinished = () => {
    useTelemetryStore.getState().clearFinishedTransfers(sessionId)
  }

  return (
    <div className="shrink-0 border-t border-line-subtle bg-surface-2">
      <div className="flex h-8 items-center justify-between gap-2 px-2.5 text-sm">
        <button
          type="button"
          title={onOpenManager ? (isZh ? `管理全部 ${summary.total} 项传输` : `Manage all ${summary.total} transfers`) : undefined}
          onClick={() => {
            if (onOpenManager) onOpenManager()
            else setExpanded((v) => !v)
          }}
          className="flex min-w-0 items-center gap-1.5 font-medium text-foreground transition-colors hover:text-foreground"
        >
          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate tabular-nums">
            {!isZh ? (summary.running ? `Active ${summary.running}`
              : summary.error ? `${summary.error} failed`
                : summary.paused ? `${summary.paused} paused`
                  : summary.done === summary.total ? `${summary.total} completed` : `${summary.total} transfers`)
            : summary.running > 0
              ? `传输中 ${summary.running}`
              : summary.error > 0
                ? `失败 ${summary.error}`
                : summary.paused > 0
                  ? `已暂停 ${summary.paused}`
                  : summary.done === summary.total
                    ? `已完成 ${summary.total}`
                    : `传输队列 ${summary.total}`}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {summary.finished > 0 && (
            <Button
              variant="ghost"
              size="xs"
              onClick={handleClearFinished}
              aria-label={isZh ? '清除本会话传输历史' : 'Clear session transfer history'}
              title={isZh ? '清除本会话传输历史' : 'Clear session transfer history'}
            >
              <Eraser className="size-3.5" />
              <span className="hidden @min-[240px]/files:inline">{isZh ? '清除' : 'Clear'}</span>
            </Button>
          )}
          {onOpenManager ? (
            <Button variant="ghost" size="xs" className="hidden @min-[280px]/files:inline-flex" onClick={onOpenManager}>
              {isZh ? '管理' : 'Manage'} ({summary.total})
            </Button>
          ) : (
            summary.total > 2 && (
              <Button variant="ghost" size="xs" onClick={() => setExpanded((v) => !v)}>
                {expanded ? (isZh ? '收起' : 'Collapse') : (isZh ? '全部' : 'All') + ' (' + summary.total + ')'}
              </Button>
            )
          )}
        </div>
      </div>

      <div
        className={cn(
          'space-y-2 border-t border-line-subtle px-2.5 py-2',
          expanded && 'max-h-44 overflow-y-auto'
        )}
      >
        {visibleItems.map((tr) => {
          const pct =
            tr.bytesTotal > 0
              ? Math.min(100, Math.max(0, Math.round((tr.bytesDone / tr.bytesTotal) * 100)))
              : tr.status === 'done'
                ? 100
                : 0
          const rate = fmtRate(tr.bytesPerSec)
          const barColor =
            tr.status === 'error'
              ? 'bg-danger'
              : tr.status === 'done'
                ? 'bg-success'
                : tr.status === 'cancelled'
                  ? 'bg-subtle-foreground'
                  : 'bg-brand'

          return (
            <div key={tr.transferId} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                <span
                  className="flex min-w-0 items-center gap-1.5 text-foreground"
                  title={transferPath(tr, sessionId)}
                >
                  <DirectionIcon direction={tr.direction} />
                  <span className="truncate text-sm">{tr.fileName}</span>
                </span>

                <div className="flex shrink-0 items-center gap-1.5">
                  {tr.status === 'running' ? (
                    <>
                      {rate && (
                        <span className="hidden font-mono text-xs text-muted-foreground @min-[280px]/files:inline">{rate}</span>
                      )}
                      <span className="font-mono text-xs text-muted-foreground" title={rate || undefined}>
                        {tr.bytesTotal > 0 ? `${pct}%` : fmtBytesCompact(tr.bytesDone)}
                      </span>
                      <Button
                        variant="destructive-ghost"
                        size="icon-xs"
                        title={isZh ? '取消传输' : 'Cancel transfer'}
                        aria-label={isZh ? '取消传输' : 'Cancel transfer'}
                        onClick={() => void handleCancel(tr.transferId)}
                      >
                        <X className="size-3" />
                      </Button>
                    </>
                  ) : (
                    <span
                      title={tr.error || undefined}
                      className={cn(
                        'max-w-[35cqw] truncate text-xs @min-[360px]/files:max-w-36',
                        tr.status === 'error'
                          ? 'text-danger'
                          : tr.status === 'done'
                            ? 'text-success'
                            : 'text-muted-foreground'
                      )}
                    >
                      {tr.status === 'done'
                        ? (isZh ? '完成' : 'Done')
                        : tr.status === 'error'
                          ? tr.error || (isZh ? '失败' : 'Failed')
                          : tr.status === 'paused' ? (isZh ? '已暂停' : 'Paused') : (isZh ? '已取消' : 'Cancelled')}
                    </span>
                  )}
                </div>
              </div>

              {tr.status === 'running' && (
                <div className="relative h-0.5 w-full overflow-hidden rounded-full bg-selected">
                  <div
                    className={cn(
                      'h-full w-full origin-left rounded-full transition-transform duration-150',
                      barColor
                    )}
                    style={{ transform: `scaleX(${pct / 100})` }}
                  />
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
})
