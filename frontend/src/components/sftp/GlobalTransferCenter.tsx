import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { toast } from 'sonner'
import {
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Eraser,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  Upload,
  X,
  XCircle
} from '@/components/icons'
import { backendApi, onEvent } from '@/api/backend'
import { sftpExtApi } from '@/components/sftp/sftpApi'
import { formatFileSize } from '@/components/sftp/sftpCache'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useUiStore } from '@/stores/uiStore'
import type { TransferProgress, TransferRecord } from '@/types/arcssh'

type FilterTab = 'all' | 'active' | 'paused' | 'done'

function formatSpeed(bps?: number): string {
  if (!bps || bps <= 0) return '0 B/s'
  return `${formatFileSize(bps)}/s`
}

function formatEta(sec?: number): string {
  if (!sec || sec <= 0) return ''
  if (sec < 60) return `${sec}秒`
  const mins = Math.floor(sec / 60)
  const rem = sec % 60
  if (mins < 60) return `${mins}分${rem > 0 ? `${rem}秒` : ''}`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return `${hrs}时${remMins > 0 ? `${remMins}分` : ''}`
}

type FlatRow =
  | { kind: 'parent'; rec: TransferRecord }
  | { kind: 'child'; rec: TransferRecord; parentId: string }

/**
 * Global cross-session persistent SFTP transfer center.
 * Supports pause/resume with SHA-256 tail verification, total throughput + ETA,
 * expandable directory child tasks, and virtualized scrolling for large queues.
 */
export function GlobalTransferCenter() {
  const open = useUiStore((s) => s.globalTransferOpen)
  const setOpen = useUiStore((s) => s.setGlobalTransferOpen)

  const [records, setRecords] = useState<TransferRecord[]>([])
  const [filter, setFilter] = useState<FilterTab>('all')
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({})
  const [childrenByParent, setChildrenByParent] = useState<Record<string, TransferRecord[]>>({})
  const [loading, setLoading] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const refreshFromBackend = useCallback(async () => {
    setLoading(true)
    try {
      const list = await sftpExtApi.sftpListTransfers()
      setRecords(Array.isArray(list) ? list : [])
    } catch {
      // ignore if backend not initialized yet
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    void refreshFromBackend()
  }, [open, refreshFromBackend])

  useEffect(() => {
    const off = onEvent<TransferProgress>('sftp:progress', (prog) => {
      if (!prog?.transferId) return
      setRecords((prev) => {
        const idx = prev.findIndex((r) => r.transferId === prog.transferId)
        const nextRec: TransferRecord = {
          ...(idx >= 0 ? prev[idx] : {}),
          ...prog
        }
        if (idx >= 0) {
          const next = prev.slice()
          next[idx] = nextRec
          return next
        }
        return [nextRec, ...prev]
      })
    })
    return off
  }, [])

  const toggleExpand = async (parentId: string) => {
    const nextOpen = !expandedParents[parentId]
    setExpandedParents((prev) => ({ ...prev, [parentId]: nextOpen }))
    if (nextOpen) {
      try {
        const children = await sftpExtApi.sftpListTransferChildren(parentId)
        setChildrenByParent((prev) => ({ ...prev, [parentId]: children || [] }))
      } catch {
        // ignore
      }
    }
  }

  const stats = useMemo(() => {
    let running = 0
    let paused = 0
    let done = 0
    let totalBps = 0
    let totalRemainingBytes = 0
    for (const r of records) {
      if (r.status === 'running') {
        running++
        totalBps += r.bytesPerSec || 0
        if (r.bytesTotal > r.bytesDone) {
          totalRemainingBytes += r.bytesTotal - r.bytesDone
        }
      } else if (r.status === 'paused') {
        paused++
      } else {
        done++
      }
    }
    const totalEta = totalBps > 0 ? Math.ceil(totalRemainingBytes / totalBps) : 0
    return { running, paused, done, totalBps, totalEta }
  }, [records])

  const filteredRecords = useMemo(() => {
    return records.filter((r) => {
      if (filter === 'active') return r.status === 'running'
      if (filter === 'paused') return r.status === 'paused'
      if (filter === 'done') return r.status === 'done' || r.status === 'error' || r.status === 'cancelled'
      return true
    })
  }, [records, filter])

  const flatRows = useMemo<FlatRow[]>(() => {
    const rows: FlatRow[] = []
    for (const rec of filteredRecords) {
      rows.push({ kind: 'parent', rec })
      if (expandedParents[rec.transferId]) {
        const kids = childrenByParent[rec.transferId] ?? []
        for (const child of kids) {
          rows.push({ kind: 'child', rec: child, parentId: rec.transferId })
        }
      }
    }
    return rows
  }, [filteredRecords, expandedParents, childrenByParent])

  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (flatRows[index]?.kind === 'parent' ? 46 : 32),
    overscan: 8
  })

  if (!open) return null

  const handlePause = async (id: string) => {
    try {
      await sftpExtApi.sftpPauseTransfer(id)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleResume = async (id: string) => {
    try {
      await sftpExtApi.sftpResumeTransfer(id)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCancel = async (id: string) => {
    try {
      await backendApi.sftpCancelTransfer(id)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRemove = async (id: string) => {
    try {
      await sftpExtApi.sftpRemoveTransfer(id)
      setRecords((prev) => prev.filter((r) => r.transferId !== id))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleClearCompleted = async () => {
    try {
      await sftpExtApi.sftpClearCompletedTransfers()
      await refreshFromBackend()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <AppModal
      open={open}
      onOpenChange={setOpen}
      title="传输中心"
      icon={<ArrowLeftRight className="size-4" />}
      size="lg"
      height="md"
      bodyPadding="none"
      bodyScrollable={false}
    >
      {/* 工具栏与筛选页签整合单行 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-4 py-2">
        <div className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto text-xs">
          {(
            [
              { id: 'all', label: `全部 (${records.length})` },
              { id: 'active', label: `传输中 (${stats.running})` },
              { id: 'paused', label: `已暂停 (${stats.paused})` },
              { id: 'done', label: `历史 (${stats.done})` }
            ] as Array<{ id: FilterTab; label: string }>
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={cn(
                'shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition-colors',
                filter === tab.id
                  ? 'bg-selected text-foreground'
                  : 'text-muted-foreground hover:bg-hover hover:text-foreground'
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {stats.running > 0 && (
            <span className="max-w-52 truncate rounded-full bg-brand/15 px-2 py-0.5 font-mono text-xs font-medium text-brand tabular-nums">
              {formatSpeed(stats.totalBps)}
              {stats.totalEta > 0 ? ` · ${formatEta(stats.totalEta)}` : ''}
            </span>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            title="刷新队列"
            aria-label="刷新队列"
            onClick={() => void refreshFromBackend()}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            title="清理已完成记录"
            aria-label="清理已完成记录"
            onClick={() => void handleClearCompleted()}
          >
            <Eraser className="size-3.5" />
          </Button>
        </div>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {flatRows.length === 0 ? (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            暂无传输任务
          </div>
        ) : (
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative'
            }}
          >
            {virtualizer.getVirtualItems().map((vRow) => {
              const row = flatRows[vRow.index]
              if (row.kind === 'child') {
                const child = row.rec
                return (
                  <div
                    key={`${row.parentId}:${child.transferId}`}
                    data-index={vRow.index}
                    ref={virtualizer.measureElement}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${vRow.start}px)`
                    }}
                    className="flex h-8 items-center justify-between gap-2 pl-8 pr-2 text-xs text-muted-foreground"
                  >
                    <span
                      title={child.fileName}
                      className="min-w-0 flex-1 truncate font-mono text-foreground/85"
                    >
                      {child.fileName}
                    </span>
                    <span className="shrink-0 font-mono tabular-nums">
                      {formatFileSize(child.bytesDone)} / {formatFileSize(child.bytesTotal)}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 whitespace-nowrap',
                        child.status === 'done'
                          ? 'text-success'
                          : child.status === 'error'
                            ? 'text-danger'
                            : 'text-muted-foreground'
                      )}
                    >
                      {child.status === 'done'
                        ? '完成'
                        : child.status === 'paused'
                          ? '已暂停'
                          : child.status === 'error'
                            ? '失败'
                            : '进行中'}
                    </span>
                  </div>
                )
              }

              const rec = row.rec
              const pct =
                rec.bytesTotal > 0
                  ? Math.min(100, Math.round((rec.bytesDone / rec.bytesTotal) * 100))
                  : rec.status === 'done'
                    ? 100
                    : 0
              const hasChildren = (rec.childrenCount ?? 0) > 0
              const isExpanded = Boolean(expandedParents[rec.transferId])
              const DirIcon =
                rec.direction === 'upload'
                  ? Upload
                  : rec.direction === 'relay'
                    ? ArrowLeftRight
                    : Download

              return (
                <div
                  key={rec.transferId}
                  data-index={vRow.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vRow.start}px)`
                  }}
                  className="py-0.5"
                >
                  <div className="flex h-10 items-center justify-between gap-2.5 rounded-lg border border-line-subtle bg-surface-2/60 px-2.5">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {hasChildren ? (
                        <button
                          type="button"
                          onClick={() => void toggleExpand(rec.transferId)}
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                          title={isExpanded ? '收起子文件' : `展开 ${rec.childrenCount} 个子文件`}
                          aria-label={isExpanded ? '收起子文件' : `展开 ${rec.childrenCount} 个子文件`}
                        >
                          {isExpanded ? (
                            <ChevronDown className="size-3.5" />
                          ) : (
                            <ChevronRight className="size-3.5" />
                          )}
                        </button>
                      ) : (
                        <DirIcon className="size-3.5 shrink-0 text-info" />
                      )}

                      <span
                        title={`${rec.localPath || rec.srcPath || ''} -> ${rec.remotePath}`}
                        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                      >
                        {rec.fileName}
                      </span>

                      {rec.status === 'error' && rec.error && (
                        <span
                          title={rec.error}
                          className="hidden max-w-28 shrink-0 truncate text-[11px] text-danger sm:inline"
                        >
                          {rec.error}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2.5">
                      <div className="hidden h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-surface-3 sm:block">
                        <div
                          className={cn(
                            'h-full rounded-full transition-[width] duration-150',
                            rec.status === 'done'
                              ? 'bg-success'
                              : rec.status === 'error'
                                ? 'bg-danger'
                                : rec.status === 'paused'
                                  ? 'bg-warning'
                                  : 'bg-brand'
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      <span className="shrink-0 font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                        {formatFileSize(rec.bytesDone)} / {formatFileSize(rec.bytesTotal)} ({pct}%)
                      </span>

                      <span className="w-20 shrink-0 truncate text-right font-mono text-[11px] tabular-nums">
                        {rec.status === 'running' ? (
                          <span className="text-foreground">
                            {formatSpeed(rec.bytesPerSec)}
                            {rec.etaSec ? ` · ${formatEta(rec.etaSec)}` : ''}
                          </span>
                        ) : rec.status === 'paused' ? (
                          <span className="text-warning">已暂停</span>
                        ) : rec.status === 'done' ? (
                          <span className="inline-flex items-center justify-end gap-1 text-success">
                            <CheckCircle2 className="size-3" />
                            <span>完成</span>
                          </span>
                        ) : rec.status === 'cancelled' ? (
                          <span className="text-muted-foreground">已取消</span>
                        ) : (
                          <span
                            title={rec.error}
                            className="inline-flex items-center justify-end gap-1 text-danger"
                          >
                            <XCircle className="size-3 shrink-0" />
                            <span>失败</span>
                          </span>
                        )}
                      </span>

                      <div className="flex w-12 shrink-0 items-center justify-end gap-0.5">
                        {rec.status === 'running' && (
                          <>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="暂停（保留断点）"
                              aria-label="暂停传输"
                              onClick={() => void handlePause(rec.transferId)}
                            >
                              <Pause className="size-3" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="取消传输"
                              aria-label="取消传输"
                              onClick={() => void handleCancel(rec.transferId)}
                            >
                              <X className="size-3 text-danger" />
                            </Button>
                          </>
                        )}
                        {(rec.status === 'paused' || rec.status === 'error') && (
                          <>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="断点续传"
                              aria-label="断点续传"
                              onClick={() => void handleResume(rec.transferId)}
                            >
                              <Play className="size-3 text-success" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="移除记录"
                              aria-label="移除记录"
                              onClick={() => void handleRemove(rec.transferId)}
                            >
                              <Trash2 className="size-3" />
                            </Button>
                          </>
                        )}
                        {(rec.status === 'done' || rec.status === 'cancelled') && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            title="移除记录"
                            aria-label="移除记录"
                            onClick={() => void handleRemove(rec.transferId)}
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </AppModal>
  )
}
