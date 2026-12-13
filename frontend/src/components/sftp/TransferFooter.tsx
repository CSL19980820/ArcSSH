import React, { useEffect, useMemo, useRef, useState } from 'react'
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

function parentDir(path: string): string {
  if (!path || path === '/') return '/'
  const trimmed = path.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx <= 0 ? '/' : trimmed.slice(0, idx)
}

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
  const transfers = useTelemetryStore((s) => s.transfersBySession[sessionId])
  const [expanded, setExpanded] = useState(false)
  const doneTransferIdsRef = useRef<Set<string>>(new Set())
  const notifiedDoneIdsRef = useRef<Set<string>>(new Set())
  const onLocateDirRef = useRef(onLocateDir)
  onLocateDirRef.current = onLocateDir

  useEffect(() => {
    if (!transfers || transfers.length === 0) return
    const dirsToRefresh = new Set<string>()
    const newlyCompleted: TransferProgress[] = []
    for (const tr of transfers) {
      if (tr.status !== 'done') continue
      if (!notifiedDoneIdsRef.current.has(tr.transferId)) {
        notifiedDoneIdsRef.current.add(tr.transferId)
        newlyCompleted.push(tr)
      }
      if (doneTransferIdsRef.current.has(tr.transferId)) continue
      const isRelayDest = tr.direction === 'relay' && tr.dstSessionId === sessionId
      const isUploadDest = tr.direction === 'upload' && tr.sessionId === sessionId
      if (isRelayDest || isUploadDest) {
        doneTransferIdsRef.current.add(tr.transferId)
        dirsToRefresh.add(parentDir(tr.remotePath))
      }
    }
    const sess = useSessionsStore.getState().sessionById[sessionId]
    if (!sess || sess.status !== 'connected') return
    if (dirsToRefresh.size > 0) {
      for (const targetDir of dirsToRefresh) {
        window.dispatchEvent(
          new CustomEvent('arcssh:sftp-refresh', {
            detail: { sessionId, targetDir }
          })
        )
      }
    }
    if (newlyCompleted.length === 1) {
      const item = newlyCompleted[0]
      const targetDir = parentDir(item.remotePath)
      const actionLabel =
        item.direction === 'upload'
          ? '上传完成'
          : item.direction === 'relay'
            ? '跨机传输完成'
            : '下载完成'
      toast.success(`${actionLabel}：${item.fileName}`, {
        action: onLocateDirRef.current
          ? {
              label: '打开所在目录',
              onClick: () => onLocateDirRef.current?.(targetDir)
            }
          : undefined
      })
    } else if (newlyCompleted.length > 1) {
      const targetDir = parentDir(newlyCompleted[0].remotePath)
      toast.success(`已完成 ${newlyCompleted.length} 项文件传输`, {
        action: onLocateDirRef.current
          ? {
              label: '打开所在目录',
              onClick: () => onLocateDirRef.current?.(targetDir)
            }
          : undefined
      })
    }
  }, [transfers, sessionId])

  const summary = useMemo(() => {
    if (!transfers || transfers.length === 0) {
      return { total: 0, running: 0, finished: 0, error: 0 }
    }
    let running = 0
    let finished = 0
    let error = 0
    for (const tr of transfers) {
      if (tr.status === 'running') running += 1
      else {
        finished += 1
        if (tr.status === 'error') error += 1
      }
    }
    return { total: transfers.length, running, finished, error }
  }, [transfers])

  if (!transfers || transfers.length === 0) {
    return null
  }

  const visibleItems = expanded ? transfers : transfers.slice(0, 2)

  const handleCancel = async (transferId: string) => {
    try {
      await backendApi.sftpCancelTransfer(transferId)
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
            {summary.running > 0
              ? `传输中 ${summary.running} / ${summary.total}`
              : summary.error > 0
                ? `传输队列 ${summary.total}（${summary.error} 失败）`
                : `已完成 ${summary.total}`}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {summary.finished > 0 && (
            <Button
              variant="ghost"
              size="xs"
              onClick={handleClearFinished}
              title="清除已完成记录"
            >
              <Eraser className="size-3.5" />
              <span>清除</span>
            </Button>
          )}
          {onOpenManager ? (
            <Button variant="ghost" size="xs" onClick={onOpenManager}>
              管理({transfers.length})
            </Button>
          ) : (
            transfers.length > 2 && (
              <Button variant="ghost" size="xs" onClick={() => setExpanded((v) => !v)}>
                {expanded ? '收起' : `全部(${transfers.length})`}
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
                  title={tr.remotePath}
                >
                  <DirectionIcon direction={tr.direction} />
                  <span className="truncate text-sm">{tr.fileName}</span>
                </span>

                <div className="flex shrink-0 items-center gap-1.5">
                  {tr.status === 'running' ? (
                    <>
                      {rate && (
                        <span className="font-mono text-xs text-muted-foreground">{rate}</span>
                      )}
                      <span className="font-mono text-xs text-muted-foreground">
                        {tr.bytesTotal > 0 ? `${pct}%` : fmtBytesCompact(tr.bytesDone)}
                      </span>
                      <Button
                        variant="destructive-ghost"
                        size="icon-xs"
                        title="取消传输"
                        onClick={() => void handleCancel(tr.transferId)}
                      >
                        <X className="size-3" />
                      </Button>
                    </>
                  ) : (
                    <span
                      title={tr.error || undefined}
                      className={cn(
                        'max-w-36 truncate text-xs',
                        tr.status === 'error'
                          ? 'text-danger'
                          : tr.status === 'done'
                            ? 'text-success'
                            : 'text-muted-foreground'
                      )}
                    >
                      {tr.status === 'done'
                        ? '完成'
                        : tr.status === 'error'
                          ? tr.error || '失败'
                          : '已取消'}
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
