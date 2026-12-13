import React, { useMemo, useState } from 'react'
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
  RotateCcw,
  X,
  XCircle
} from '@/components/icons'
import { backendApi, isWailsRuntime } from '@/api/backend'
import { cn } from '@/lib/utils'
import { useTelemetryStore, type TransferRecord } from '@/stores/telemetryStore'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export type TransferFilterTab = 'all' | 'upload' | 'download' | 'error' | 'done'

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

function parentDirOf(remotePath: string): string {
  if (!remotePath || remotePath === '/') return '/'
  const trimmed = remotePath.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx <= 0 ? '/' : trimmed.slice(0, idx)
}

function parentLocalDirOf(localPath: string): string {
  if (!localPath) return ''
  const trimmed = localPath.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx <= 0 ? '' : trimmed.slice(0, idx)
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
  const transfers = useTelemetryStore((s) => s.transfersBySession[sessionId] ?? EMPTY_TRANSFERS)
  const [filter, setFilter] = useState<TransferFilterTab>('all')

  const counts = useMemo(() => {
    let running = 0
    let upload = 0
    let download = 0
    let error = 0
    let done = 0
    let finished = 0
    for (const tr of transfers) {
      if (tr.status === 'running') running += 1
      else finished += 1
      if (tr.direction === 'upload' || tr.direction === 'relay') upload += 1
      if (tr.direction === 'download') download += 1
      if (tr.status === 'error') error += 1
      if (tr.status === 'done') done += 1
    }
    return {
      all: transfers.length,
      running,
      upload,
      download,
      error,
      done,
      finished
    }
  }, [transfers])

  const filtered = useMemo(() => {
    switch (filter) {
      case 'upload':
        return transfers.filter((t) => t.direction === 'upload' || t.direction === 'relay')
      case 'download':
        return transfers.filter((t) => t.direction === 'download')
      case 'error':
        return transfers.filter((t) => t.status === 'error')
      case 'done':
        return transfers.filter((t) => t.status === 'done')
      default:
        return transfers
    }
  }, [transfers, filter])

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

  const handleRemove = (transferId: string) => {
    useTelemetryStore.getState().removeTransfer(sessionId, transferId)
  }

  const handleRetry = async (tr: TransferRecord) => {
    try {
      if (tr.direction === 'relay') {
        if (!tr.srcSessionId || !tr.dstSessionId || !tr.srcPath) {
          toast.warning('缺少源路径信息，请重新发起跨机传输')
          return
        }
        await backendApi.sftpRelayTransfer(
          tr.srcSessionId,
          tr.srcPath,
          tr.dstSessionId,
          tr.remotePath
        )
        toast.success(`已重新发起跨机传输：${tr.fileName}`)
        return
      }
      if (tr.direction === 'upload') {
        if (!isWailsRuntime() || !tr.localPath) {
          toast.info('请重新选择或拖入本地文件上传')
          return
        }
        await backendApi.sftpUploadPaths(sessionId, parentDirOf(tr.remotePath), [tr.localPath])
        toast.success(`已重试上传：${tr.fileName}`)
        return
      }
      if (!isWailsRuntime()) {
        toast.info('浏览器模式请在文件列表重新点击下载')
        return
      }
      const localDir = parentLocalDirOf(tr.localPath)
      await backendApi.sftpDownloadPaths(sessionId, [tr.remotePath], localDir)
      toast.success(`已重试下载：${tr.fileName}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const tabs: Array<{ key: TransferFilterTab; label: string; count: number }> = [
    { key: 'all', label: '全部', count: counts.all },
    { key: 'upload', label: '上传', count: counts.upload },
    { key: 'download', label: '下载', count: counts.download },
    { key: 'error', label: '失败', count: counts.error },
    { key: 'done', label: '已完成', count: counts.done }
  ]

  const tooltipLabel =
    counts.running > 0
      ? `传输管理（${counts.running} 项进行中）`
      : counts.error > 0
        ? `传输管理（${counts.error} 项失败）`
        : '传输管理'

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="传输管理"
              aria-pressed={open}
              className={cn('relative', iconBtnCls)}
            >
              <ArrowUpDown
                className={cn('size-3.5', counts.running > 0 && 'text-brand')}
              />
              {counts.running > 0 ? (
                <span
                  aria-hidden="true"
                  className="absolute -top-0.5 -right-0.5 flex min-w-3.5 items-center justify-center rounded-full bg-brand px-1 text-xs font-semibold leading-3.5 text-brand-foreground tabular-nums animate-pulse"
                >
                  {counts.running > 9 ? '9+' : counts.running}
                </span>
              ) : counts.error > 0 ? (
                <span
                  aria-hidden="true"
                  className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-danger"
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
        {/* 单行顶栏：标题 + 分段筛选 + 清空按钮 */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 text-sm font-semibold text-foreground whitespace-nowrap">
              传输管理
            </span>
            <span className="h-3.5 w-px shrink-0 bg-line-subtle" />
            <div className="no-scrollbar flex min-w-0 items-center gap-0.5 overflow-x-auto">
              {tabs.map((tab) => {
                const active = filter === tab.key
                return (
                  <button
                    key={tab.key}
                    type="button"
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
            size="xs"
            disabled={counts.finished === 0}
            onClick={handleClearFinished}
            title="清空所有已完成与失败记录"
            className="shrink-0 whitespace-nowrap"
          >
            <Eraser className="size-3.5" />
            <span>清空</span>
          </Button>
        </div>

        {/* 任务时间线列表（固定框架内滚动，单条严格 2 行，进行中进度贴底 2px 不额外占行） */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
              <ArrowUpDown className="size-4 text-subtle-foreground" />
              <span>{counts.all === 0 ? '暂无传输任务' : '当前分类下暂无记录'}</span>
            </div>
          ) : (
            <div className="divide-y divide-line-subtle">
              {filtered.map((tr) => {
                const pct =
                  tr.bytesTotal > 0
                    ? Math.min(100, Math.max(0, Math.round((tr.bytesDone / tr.bytesTotal) * 100)))
                    : tr.status === 'done'
                      ? 100
                      : 0
                const rate = fmtRate(tr.bytesPerSec)
                const dirPath = parentDirOf(tr.remotePath)
                const sizeText =
                  tr.status === 'done'
                    ? fmtBytesCompact(tr.bytesTotal > 0 ? tr.bytesTotal : tr.bytesDone)
                    : tr.bytesTotal > 0
                      ? `${fmtBytesCompact(tr.bytesDone)}/${fmtBytesCompact(tr.bytesTotal)}`
                      : fmtBytesCompact(tr.bytesDone)

                return (
                  <div
                    key={tr.transferId}
                    className="group relative px-3 py-2 transition-colors duration-150 hover:bg-hover"
                  >
                    {/* 第一行：方向 + 文件名 + 速率/状态 + 操作 */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <DirectionBadgeIcon direction={tr.direction} />
                        <span
                          title={tr.remotePath}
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
                            <Button
                              variant="destructive-ghost"
                              size="icon-xs"
                              title="取消传输"
                              aria-label="取消传输"
                              onClick={() => void handleCancel(tr.transferId)}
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
                              ) : (
                                <AlertTriangle className="size-3" />
                              )}
                              <span>
                                {tr.status === 'done'
                                  ? '已完成'
                                  : tr.status === 'error'
                                    ? '失败'
                                    : '已取消'}
                              </span>
                            </span>

                            {(tr.status === 'error' || tr.status === 'cancelled') && (
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                title="重试传输"
                                aria-label="重试传输"
                                onClick={() => void handleRetry(tr)}
                              >
                                <RotateCcw className="size-3.5" />
                              </Button>
                            )}

                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title={`定位目录：${dirPath}`}
                              aria-label="定位所在目录"
                              onClick={() => {
                                onLocateDir(dirPath)
                                onOpenChange(false)
                              }}
                            >
                              <FolderOpen className="size-3.5" />
                            </Button>

                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="移除该记录"
                              aria-label="移除该记录"
                              onClick={() => handleRemove(tr.transferId)}
                            >
                              <X className="size-3" />
                            </Button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* 第二行：所在目录（或失败原因） + 体积与时间耗时 */}
                    <div className="mt-1 flex items-center justify-between gap-3 pl-5 text-xs text-subtle-foreground tabular-nums">
                      {tr.status === 'error' && tr.error ? (
                        <span
                          title={`${tr.remotePath} — ${tr.error}`}
                          className="min-w-0 flex-1 truncate text-danger"
                        >
                          {tr.error}
                        </span>
                      ) : (
                        <button
                          type="button"
                          title={`定位到 ${dirPath}（${tr.remotePath}）`}
                          onClick={() => {
                            onLocateDir(dirPath)
                            onOpenChange(false)
                          }}
                          className="min-w-0 flex-1 truncate text-left font-mono transition-colors hover:text-foreground"
                        >
                          {dirPath}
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
