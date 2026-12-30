import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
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
  RotateCcw,
  Search,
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
import { useI18n } from '@/lib/i18n'
import {
  canResumeTransfer, createTransferQueue, runTransferAction, runTransferBatch, selectTransferRows,
  snapshotTransferHistory, summarizeTransfers, transferActions, transferHostLabel, transferRecovery, transferSelectionHint,
  type TransferFilter, type TransferHistory
} from '@/lib/transferQueue'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import type { TransferProgress, TransferRecord } from '@/types/arcssh'

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function formatSpeed(bps?: number): string {
  if (!bps || bps <= 0) return '0 B/s'
  return `${formatFileSize(bps)}/s`
}

function formatEta(sec: number | undefined, isZh: boolean): string {
  if (!sec || sec <= 0) return ''
  if (!isZh) return sec < 60 ? sec + 's' : sec < 3600 ? Math.ceil(sec / 60) + 'm' : (sec / 3600).toFixed(1) + 'h'
  if (sec < 60) return `${sec}秒`
  const mins = Math.floor(sec / 60)
  const rem = sec % 60
  if (mins < 60) return `${mins}分${rem > 0 ? `${rem}秒` : ''}`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return `${hrs}时${remMins > 0 ? `${remMins}分` : ''}`
}

/**
 * Global cross-session persistent SFTP transfer center.
 * Supports pause/resume with SHA-256 tail verification, total throughput + ETA,
 * expandable directory child tasks, and virtualized scrolling for large queues.
 */
export function GlobalTransferCenter() {
  const { isZh, t } = useI18n()
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const searchInput = useRef<HTMLInputElement>(null)
  const open = useUiStore((s) => s.globalTransferOpen)
  const setOpen = useUiStore((s) => s.setGlobalTransferOpen)

  const [{ records, stats }, setSnapshot] = useState(() => ({
    records: [] as TransferRecord[], stats: summarizeTransfers([])
  }))
  const sessions = useSessionsStore(s => s.sessionById)
  const [filter, setFilter] = useState<TransferFilter>('all')
  const [hostFilter, setHostFilter] = useState<{ id: string; name: string } | null>(null)
  const [loadError, setLoadError] = useState('')
  const [clearing, setClearing] = useState(false)
  const [pausing, setPausing] = useState(false)
  const [refreshId, setRefreshId] = useState(0)
  const childRequests = useRef(new Map<string, { key: string }>())
  const actionsVersion = useSyncExternalStore(transferActions.subscribe, transferActions.snapshot)
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({})
  const [childrenByParent, setChildrenByParent] = useState<Record<string, TransferRecord[]>>({})
  const [loading, setLoading] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const queueRef = useRef<ReturnType<typeof createTransferQueue> | null>(null)

  const refreshFromBackend = useCallback(async (clearedHistory?: TransferHistory) => {
    try {
      if (await queueRef.current?.refresh(sftpExtApi.sftpListTransfers, clearedHistory)) {
        setLoadError('')
        setRefreshId(n => n + 1)
      }
    } catch (err) {
      setLoadError(errorText(err))
      toast.error(errorText(err))
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const queue = createTransferQueue((records, stats) => setSnapshot({ records, stats }), setLoading)
    queueRef.current = queue
    const off = onEvent<TransferProgress>('sftp:progress', queue.push)
    void refreshFromBackend()
    return () => {
      off()
      queue.close()
      childRequests.current.clear()
      queueRef.current = null
    }
  }, [open, refreshFromBackend])

  useEffect(() => {
    const requests = childRequests.current
    if (!Object.keys(expandedParents).length) return
    const active = new Set<string>()
    for (const parent of stats.layout) {
      const id = parent.transferId
      if (!expandedParents[id] || !parent.childrenCount) continue
      active.add(id)
      const key = refreshId + ':' + parent.status + ':' + parent.startedAt
      if (requests.get(id)?.key === key) continue
      const request = { key }
      requests.set(id, request)
      void sftpExtApi.sftpListTransferChildren(id).then(children => {
        if (requests.get(id) !== request) return
        setChildrenByParent(prev => ({ ...prev, [id]: children || [] }))
      }).catch(err => {
        if (requests.get(id) !== request) return
        toggleExpand(id)
        toast.error(errorText(err))
      })
    }
    for (const id of requests.keys()) if (!active.has(id)) toggleExpand(id)
  }, [stats.layout, expandedParents, refreshId])

  function toggleExpand(id: string) {
    childRequests.current.delete(id)
    setExpandedParents(prev => {
      const next = { ...prev }
      if (next[id]) delete next[id]
      else next[id] = true
      return next
    })
    setChildrenByParent(prev => {
      if (!prev[id]) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const hostLabel = useCallback((r: TransferRecord) => transferHostLabel(r, sessions), [sessions])
  const hostTitle = (name: string, id: string) =>
    stats.hostIds.get(name) === '' ? name + ' · ' + id.slice(-6) : name
  const totalEta = stats.totalBps > 0 ? Math.ceil(stats.totalRemaining / stats.totalBps) : 0
  const selection = useMemo(() => selectTransferRows(stats.layout, filter, query, hostLabel, hostFilter?.id),
    [stats.layout, filter, query, hostLabel, hostFilter])
  const batch = useMemo(() => {
    if (filter === 'active') return selection.pausable
    if (filter === 'paused') return selection.resumable.filter(r => !transferActions.busy(r.transferId))
    return []
  }, [selection, filter, actionsVersion])
  const flatRows = useMemo(() => {
    if (!Object.keys(childrenByParent).length) return selection.rows
    const rows: Array<number | TransferRecord> = []
    for (const index of selection.rows) {
      rows.push(index)
      const children = childrenByParent[stats.layout[index].transferId]
      if (children) for (const child of children) rows.push(child)
    }
    return rows
  }, [selection, stats.layout, childrenByParent])

  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: index => typeof flatRows[index] === 'number' ? 44 : 32,
    overscan: 8
  })

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [query, filter, hostFilter])

  if (!open) return null

  const handleAction = async (id: string, action: 'pause' | 'resume' | 'cancel' | 'remove') => {
    try {
      if (action === 'remove') {
        await runTransferAction(action, id, async () => {
          await sftpExtApi.sftpRemoveTransfer(id)
          queueRef.current?.remove(id)
          useTelemetryStore.getState().removeGlobalTransfers(id)
        })
        return
      }
      const command = action === 'pause' ? sftpExtApi.sftpPauseTransfer
        : action === 'resume' ? sftpExtApi.sftpResumeTransfer : backendApi.sftpCancelTransfer
      const result = await runTransferAction(action, id, command)
      if (result === 'busy') toast.info(isZh ? '上一项操作仍在处理中' : 'Previous action still in progress')
    } catch (err) {
      toast.error(errorText(err))
    }
  }

  const handleBatch = async () => {
    const pause = filter === 'active'
    if (pause) setPausing(true)
    const result = await runTransferBatch(batch, pause ? 'pause' : 'resume',
      pause ? sftpExtApi.sftpPauseTransfer : sftpExtApi.sftpResumeTransfer)
    if (pause) setPausing(false)
    const counts = [
      [pause ? (isZh ? '已接收' : 'Accepted') : (isZh ? '已完成' : 'Completed'), result.accepted],
      [isZh ? '已暂停' : 'Paused', result.paused],
      [isZh ? '已取消' : 'Cancelled', result.cancelled],
      [isZh ? '处理中' : 'In progress', result.busy],
      [isZh ? '失败' : 'Failed', result.errors.length]
    ].filter(([, count]) => count).map(([label, count]) => label + ' ' + count).join(isZh ? '，' : ', ')
    if (result.errors.length) toast.error(counts, { description: errorText(result.errors[0]) })
    else toast.success(counts)
  }

  const handleClearCompleted = async () => {
    const history = snapshotTransferHistory(records, ...Object.values(useTelemetryStore.getState().transfersBySession))
    setClearing(true)
    try {
      await sftpExtApi.sftpClearCompletedTransfers()
      await refreshFromBackend(history)
      queueRef.current?.clearHistory(history)
      useTelemetryStore.getState().removeGlobalTransfers(history)
    } catch (err) {
      toast.error(errorText(err))
    } finally {
      setClearing(false)
    }
  }

  return (
    <AppModal
      open={open}
      onOpenChange={setOpen}
      title={t('nav.transfers')}
      headerExtra={
        <>
          {batch.length > 1 && (
            <Button variant="secondary" size="xs" disabled={filter === 'active' && pausing}
              onClick={() => void handleBatch()}>
              {filter === 'active' ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
              {filter === 'active'
                ? (isZh ? `暂停 ${batch.length} 项` : `Pause ${batch.length}`)
                : (isZh ? `继续 ${batch.length} 项` : `Resume ${batch.length}`)}
            </Button>
          )}
          <div className="flex h-7 w-[min(36vw,220px)] items-center gap-1.5 rounded-md border border-line-subtle bg-surface-2 px-2 focus-within:border-brand/70">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={searchInput}
              aria-label={isZh ? '搜索传输任务' : 'Search transfers'}
              placeholder={isZh ? '文件、路径、主机或错误' : 'File, path, host or error'}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none"
              value={search}
              onChange={event => setSearch(event.target.value)}
            />
            {search && (
              <button type="button" aria-label={isZh ? '清除搜索' : 'Clear search'}
                className="rounded-sm text-muted-foreground hover:text-foreground"
                onClick={() => { setSearch(''); searchInput.current?.focus() }}>
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </>
      }
      onEscapeKeyDown={event => {
        if (event.isComposing || event.keyCode === 229) event.preventDefault()
        else if (search && document.activeElement === searchInput.current) {
          event.preventDefault()
          setSearch('')
        } else if (hostFilter) {
          event.preventDefault()
          setHostFilter(null)
        }
      }}
      icon={<ArrowLeftRight className="size-4" />}
      size="lg"
      height="md"
      bodyPadding="none"
      bodyScrollable={false}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-4 py-2">
        <div className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto text-xs">
          {(
            [
              { id: 'all', label: (isZh ? '全部' : 'All') + ' (' + records.length + ')' },
              { id: 'active', label: (isZh ? '传输中' : 'Active') + ' (' + stats.running + ')' },
              { id: 'paused', label: (isZh ? '已暂停' : 'Paused') + ' (' + stats.paused + ')' },
              { id: 'failed', label: (isZh ? '失败' : 'Failed') + ' (' + stats.failed + ')' },
              { id: 'done', label: (isZh ? '历史' : 'History') + ' (' + stats.done + ')' }
            ] as Array<{ id: TransferFilter; label: string }>
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={filter === tab.id}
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
          {hostFilter ? (
            <button
              type="button"
              className="flex h-6 max-w-[min(35vw,180px)] items-center gap-1 rounded-md bg-selected px-2 text-xs text-foreground hover:bg-hover"
              title={hostFilter.name + ' · ' + hostFilter.id}
              aria-label={(isZh ? '清除主机筛选 ' : 'Clear host filter ') + hostFilter.name}
              onClick={() => setHostFilter(null)}
            >
              <span className="truncate">{hostTitle(hostFilter.name, hostFilter.id)}</span>
              <span className="shrink-0 tabular-nums">({selection.rows.length})</span>
              <X className="size-3 shrink-0" />
            </button>
          ) : stats.running > 0 && (
            <span className="hidden max-w-44 truncate rounded-full bg-selected px-2 py-0.5 font-mono text-xs font-medium text-foreground tabular-nums sm:inline">
              {formatSpeed(stats.totalBps)}
              {totalEta > 0 ? ` · ${formatEta(totalEta, isZh)}` : ''}
            </span>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            title={isZh ? '刷新队列' : 'Refresh transfers'}
            aria-label={isZh ? '刷新队列' : 'Refresh transfers'}
            onClick={() => void refreshFromBackend()}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            title={isZh ? '清除全部传输历史' : 'Clear all transfer history'}
            aria-label={isZh ? '清除全部传输历史' : 'Clear all transfer history'}
            disabled={stats.done === 0 || clearing}
            onClick={() => void handleClearCompleted()}
          >
            <Eraser className="size-3.5" />
          </Button>
        </div>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {flatRows.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
            {loading ? (isZh ? '正在读取传输任务…' : 'Loading transfers…') : loadError ? (
              <>
                <span className="max-w-full truncate text-danger" title={loadError}>{loadError}</span>
                <Button variant="secondary" size="sm" onClick={() => void refreshFromBackend()}>
                  {isZh ? '重新加载' : 'Reload'}
                </Button>
              </>
            ) : query || hostFilter || filter !== 'all' ? (
              <>
                <Search className="size-5" />
                <span>{isZh ? '没有匹配的传输任务' : 'No matching transfers'}</span>
                <Button variant="secondary" size="sm" onClick={() => { setSearch(''); setFilter('all'); setHostFilter(null) }}>
                  {isZh ? '清除筛选' : 'Clear filters'}
                </Button>
              </>
            ) : t('transfer.empty')}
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
              if (typeof row !== 'number') {
                const child = row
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
                      title={child.remotePath || child.fileName}
                      className="min-w-0 flex-1 truncate font-mono text-foreground/85"
                    >
                      {child.fileName}
                    </span>
                    {child.status === 'error' && child.error && (
                      <span className="max-w-[40%] truncate text-danger" title={child.error}>{child.error}</span>
                    )}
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
                        ? (isZh ? '完成' : 'Done')
                        : child.status === 'paused'
                          ? (isZh ? '已暂停' : 'Paused')
                          : child.status === 'error'
                            ? (isZh ? '失败' : 'Failed')
                            : child.status === 'cancelled'
                              ? (isZh ? '已取消' : 'Cancelled')
                              : (isZh ? '进行中' : 'Active')}
                    </span>
                  </div>
                )
              }

              const rec = records[row]
              const host = hostLabel(rec) || (isZh ? '原主机未知' : 'Unknown host')
              const hostId = rec.hostId
              const hostName = rec.hostName
              const recovery = transferRecovery(rec)
              const reselect = recovery === 'reselect' ? transferSelectionHint(rec.direction, isZh) : ''
              const restartLabel = recovery === 'retry'
                ? (isZh ? '重试传输' : 'Retry transfer')
                : (isZh ? '断点续传' : 'Resume transfer')
              const removeLabel = rec.direction === 'download' && (rec.status === 'paused' || rec.status === 'error')
                ? (isZh ? '移除记录和未完成的下载' : 'Remove record and partial download')
                : (isZh ? '移除记录' : 'Remove record')
              const queued = transferActions.queued(rec.transferId)
              const busy = transferActions.busy(rec.transferId)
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
                          aria-expanded={isExpanded}
                          onClick={() => toggleExpand(rec.transferId)}
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                          title={isExpanded ? (isZh ? '收起子文件' : 'Collapse files') : (isZh ? `展开 ${rec.childrenCount} 个子文件` : `Show ${rec.childrenCount} files`)}
                          aria-label={isExpanded ? (isZh ? '收起子文件' : 'Collapse files') : (isZh ? `展开 ${rec.childrenCount} 个子文件` : `Show ${rec.childrenCount} files`)}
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

                      <div className="min-w-0 flex-1">
                        <span
                          title={rec.direction === 'download'
                            ? `${rec.remotePath} → ${rec.localPath}`
                            : `${rec.localPath || rec.srcPath || ''} → ${rec.remotePath}`}
                          className="block truncate text-sm font-medium text-foreground"
                        >
                          {rec.fileName}
                        </span>
                        <div className="flex items-center gap-2 text-xs">
                          {!hostFilter && hostId && hostName ? (
                            <button type="button"
                              title={(isZh ? '仅显示此主机的传输' : 'Show only this host') + ' · ' + hostId}
                              aria-label={(isZh ? '仅显示此主机的传输 ' : 'Show only this host ') + hostTitle(hostName, hostId)}
                              onClick={() => setHostFilter({ id: hostId, name: hostName })}
                              className="truncate text-info hover:underline">
                              {hostTitle(hostName, hostId)}
                            </button>
                          ) : (!hostFilter || hostName !== hostFilter.name) && (
                            <span title={host} className="truncate text-muted-foreground">{host}</span>
                          )}
                          {reselect && <span className="truncate text-warning" title={reselect}>{reselect}</span>}
                          {rec.status === 'error' && rec.error && (
                            <span title={rec.error} className="truncate text-danger">{rec.error}</span>
                          )}
                        </div>
                      </div>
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
                                  : rec.status === 'cancelled' ? 'bg-subtle-foreground' : 'bg-brand'
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      <span className="shrink-0 font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                        <span className="hidden sm:inline">{formatFileSize(rec.bytesDone)} / {formatFileSize(rec.bytesTotal)} · </span>{pct}%
                      </span>

                      <span className="w-16 shrink-0 truncate text-right font-mono text-xs tabular-nums sm:w-24">
                        {rec.status === 'running' ? (
                          <span className="text-foreground">
                            {formatSpeed(rec.bytesPerSec)}
                            {rec.etaSec ? ` · ${formatEta(rec.etaSec, isZh)}` : ''}
                          </span>
                        ) : rec.status === 'paused' ? (
                          <span className="text-warning">
                            {queued ? (isZh ? '等待续传' : 'Queued') : isZh ? '已暂停' : 'Paused'}
                          </span>
                        ) : rec.status === 'done' ? (
                          <span className="inline-flex items-center justify-end gap-1 text-success">
                            <CheckCircle2 className="size-3" />
                            <span>{isZh ? '完成' : 'Done'}</span>
                          </span>
                        ) : rec.status === 'cancelled' ? (
                          <span className="text-muted-foreground">{isZh ? '已取消' : 'Cancelled'}</span>
                        ) : (
                          <span
                            title={rec.error}
                            className="inline-flex items-center justify-end gap-1 text-danger"
                          >
                            <XCircle className="size-3 shrink-0" />
                            <span>{isZh ? '失败' : 'Failed'}</span>
                          </span>
                        )}
                      </span>

                      <div className="flex w-12 shrink-0 items-center justify-end gap-0.5">
                        {rec.status === 'running' && (
                          <>
                            {canResumeTransfer(rec) && (
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                title={isZh ? '暂停传输' : 'Pause transfer'}
                                aria-label={isZh ? '暂停传输' : 'Pause transfer'}
                                onClick={() => void handleAction(rec.transferId, 'pause')}
                              >
                                <Pause className="size-3" />
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title={isZh ? '取消传输' : 'Cancel transfer'}
                              aria-label={isZh ? '取消传输' : 'Cancel transfer'}
                              onClick={() => void handleAction(rec.transferId, 'cancel')}
                            >
                              <X className="size-3 text-danger" />
                            </Button>
                          </>
                        )}
                        {queued && (
                          <Button variant="ghost" size="icon-xs"
                            title={isZh ? '取消排队' : 'Cancel queued resume'}
                            aria-label={isZh ? '取消排队' : 'Cancel queued resume'}
                            onClick={() => transferActions.cancelQueued(rec.transferId)}>
                            <X className="size-3" />
                          </Button>
                        )}
                        {!queued && (recovery === 'resume' || recovery === 'retry') && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            title={restartLabel}
                            aria-label={restartLabel}
                            disabled={busy}
                            onClick={() => void handleAction(rec.transferId, 'resume')}
                          >
                            {recovery === 'retry'
                              ? <RotateCcw className="size-3" />
                              : <Play className="size-3 text-success" />}
                          </Button>
                        )}
                        {!queued && rec.status !== 'running' && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            title={removeLabel}
                            aria-label={removeLabel}
                            disabled={busy}
                            onClick={() => void handleAction(rec.transferId, 'remove')}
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
