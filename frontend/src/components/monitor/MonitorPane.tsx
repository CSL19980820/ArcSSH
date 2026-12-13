import React, { type CSSProperties, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Activity,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Copy,
  Cpu,
  Globe,
  HardDrive,
  MemoryStick,
  Pause,
  Play,
  RefreshCw,
  Server,
  Terminal,
  X
} from 'lucide-react'
import { backendApi } from '@/api/backend'
import { copyTextCrossPlatform } from '@/lib/platform'
import { focusTerminal, sendInputToTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const EMPTY_SERIES: number[] = []
const PRESET_INTERVALS = [1000, 2000, 5000, 10000] as const

function buildSparkPoints(series: number[], width: number, height: number, maxVal?: number): string {
  if (series.length === 0) return ''
  const peak = maxVal ?? Math.max(10, ...series)
  const step = series.length > 1 ? width / (series.length - 1) : width
  return series
    .map((v, i) => {
      const x = (i * step).toFixed(1)
      const y = (height - (Math.min(v, peak) / peak) * (height - 4) - 2).toFixed(1)
      return `${x},${y}`
    })
    .join(' ')
}

function fmtBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let i = 0
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024
    i += 1
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`
}

function fmtBytesCompact(bytes: number): string {
  if (!bytes || bytes <= 0) return '0G'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)}T`
  if (gb >= 1) return `${gb.toFixed(1)}G`
  return `${(bytes / (1024 * 1024)).toFixed(0)}M`
}

function fmtSpeed(bps: number): string {
  if (!bps || bps <= 0) return '0 B/s'
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
  if (bps >= 1024) return `${(bps / 1024).toFixed(1)} KB/s`
  return `${Math.round(bps)} B/s`
}

function fmtUptime(sec: number): string {
  if (!sec || sec <= 0) return '--'
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${mins} 分`
  return `${mins} 分钟`
}

function loadLevelClass(load: number, cores: number): string {
  const safeCores = Math.max(1, cores)
  if (load >= safeCores) return 'text-danger font-semibold'
  if (load >= safeCores * 0.7) return 'text-warning font-medium'
  return 'text-foreground'
}

function usageStrokeToken(pct: number, warnAt: number, dangerAt: number): string {
  if (pct >= dangerAt) return 'var(--status-danger-fg)'
  if (pct >= warnAt) return 'var(--status-warning-fg)'
  return 'var(--muted-foreground)'
}

function usageBarBgClass(pct: number, warnAt: number, dangerAt: number): string {
  if (pct >= dangerAt) return 'bg-danger'
  if (pct >= warnAt) return 'bg-warning'
  return 'bg-muted-foreground'
}

export interface MonitorPaneProps {
  sessionId: string
  visible: boolean
  intervalMs: number
  onClose?: () => void
}

/**
 * 轻量化实时监控面板：门卫模式，visible === false 时零订阅零渲染。
 */
export const MonitorPane = React.memo(function MonitorPane({
  sessionId,
  visible,
  intervalMs,
  onClose
}: MonitorPaneProps) {
  if (!visible) return null
  return (
    <MonitorPaneContent
      sessionId={sessionId}
      intervalMs={intervalMs}
      onClose={onClose}
    />
  )
})

function MonitorPaneContent({
  sessionId,
  intervalMs,
  onClose
}: Omit<MonitorPaneProps, 'visible'>) {
  const snap = useTelemetryStore((s) => s.monitorsBySession[sessionId])
  const history = useTelemetryStore((s) => s.historyBySession[sessionId])
  const paused = useTelemetryStore((s) => Boolean(s.monitorPausedBySession[sessionId]))
  const overrideIntervalMs = useTelemetryStore((s) => s.monitorIntervalOverrideBySession[sessionId])

  const sessionHost = useSessionsStore((s) => s.sessionById[sessionId]?.host ?? '')
  const sessionHostName = useSessionsStore((s) => s.sessionById[sessionId]?.hostName ?? '')
  const activeShellId = useSessionsStore((s) => s.activeShellBySession[sessionId])
  const fallbackShellId = useSessionsStore((s) => s.sessionById[sessionId]?.shells[0]?.shellId ?? '')
  const effectiveShellId = activeShellId || fallbackShellId

  const activeIntervalMs =
    overrideIntervalMs && overrideIntervalMs > 0
      ? overrideIntervalMs
      : intervalMs > 0
        ? intervalMs
        : 2000
  const [refreshing, setRefreshing] = useState(false)
  const [monitorError, setMonitorError] = useState<string | null>(null)
  const [procsExpanded, setProcsExpanded] = useState(true)
  const [procSortBy, setProcSortBy] = useState<'cpu' | 'mem'>('cpu')

  useEffect(() => {
    if (snap && monitorError) {
      setMonitorError(null)
    }
  }, [snap, monitorError])

  const intervalOptions = useMemo(() => {
    const set = new Set<number>(PRESET_INTERVALS)
    if (activeIntervalMs > 0) set.add(activeIntervalMs)
    return Array.from(set).sort((a, b) => a - b)
  }, [activeIntervalMs])

  const cpuHistory = history?.cpu ?? EMPTY_SERIES
  const netTxHistory = history?.netTx ?? EMPTY_SERIES
  const netRxHistory = history?.netRx ?? EMPTY_SERIES

  const cpuSparkPoints = useMemo(() => buildSparkPoints(cpuHistory, 132, 24, 100), [cpuHistory])
  const netPeak = useMemo(
    () => Math.max(1024, ...netTxHistory, ...netRxHistory),
    [netTxHistory, netRxHistory]
  )
  const netTxPoints = useMemo(
    () => buildSparkPoints(netTxHistory, 132, 24, netPeak),
    [netTxHistory, netPeak]
  )
  const netRxPoints = useMemo(
    () => buildSparkPoints(netRxHistory, 132, 24, netPeak),
    [netRxHistory, netPeak]
  )

  const memStats = useMemo(() => {
    const r = 24
    const c = 2 * Math.PI * r
    if (!snap || snap.memTotalBytes <= 0) {
      return {
        c,
        usedLen: 0,
        cachedLen: 0,
        freeLen: c,
        cachedOffset: 0,
        freeOffset: 0,
        usedPct: 0
      }
    }
    const usedRatio = snap.memUsedBytes / snap.memTotalBytes
    const cachedRatio = snap.memCachedBytes / snap.memTotalBytes
    const freeRatio = Math.max(0, 1 - usedRatio - cachedRatio)
    const usedLen = usedRatio * c
    const cachedLen = cachedRatio * c
    return {
      c,
      usedLen,
      cachedLen,
      freeLen: freeRatio * c,
      cachedOffset: -usedLen,
      freeOffset: -(usedLen + cachedLen),
      usedPct: Math.min(100, Math.max(0, usedRatio * 100))
    }
  }, [snap])

  const swapPct = useMemo(() => {
    if (!snap || snap.swapTotalBytes <= 0) return 0
    return Math.min(100, Math.max(0, (snap.swapUsedBytes / snap.swapTotalBytes) * 100))
  }, [snap])

  const sortedProcs = useMemo(() => {
    const list = snap?.topProcs
    if (!list || list.length === 0) return []
    const copy = [...list]
    copy.sort((a, b) =>
      procSortBy === 'cpu'
        ? b.cpuPercent - a.cpuPercent || b.memPercent - a.memPercent
        : b.memPercent - a.memPercent || b.cpuPercent - a.cpuPercent
    )
    return copy.slice(0, 10)
  }, [snap?.topProcs, procSortBy])

  const refreshOnce = async () => {
    setRefreshing(true)
    try {
      const sample = await backendApi.getMonitorSnapshot(sessionId)
      setMonitorError(null)
      useTelemetryStore.getState().setMonitorSnapshot(sessionId, sample)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setMonitorError(msg)
      toast.error(msg)
    } finally {
      setRefreshing(false)
    }
  }

  const togglePause = () => {
    useTelemetryStore.getState().setMonitorPaused(sessionId, !paused)
  }

  const handleIntervalChange = (val: string) => {
    const nextMs = Number(val) || 2000
    useTelemetryStore.getState().setMonitorIntervalOverride(sessionId, nextMs)
  }

  const handleClose = () => {
    if (onClose) onClose()
    else useSessionsStore.getState().togglePane(sessionId, 'showMonitor')
  }

  const inspectProcessInTerminal = (pid: number) => {
    if (!effectiveShellId || !sendInputToTerminal(effectiveShellId, `ps -fp ${pid}\r`)) {
      toast.warning('当前没有活动的终端')
      return
    }
    focusTerminal(effectiveShellId)
  }

  const copyInspectionSummary = () => {
    if (!snap) {
      toast.info('暂无监控采样数据')
      return
    }
    const hostTitle = sessionHostName ? `${sessionHostName} (${displayIp})` : displayIp || sessionId
    const osLine = [snap.osName || 'Linux', snap.osVersion].filter(Boolean).join(' ')
    const swapLine =
      snap.swapTotalBytes > 0
        ? `${fmtBytesCompact(snap.swapUsedBytes)} / ${fmtBytesCompact(snap.swapTotalBytes)} (${swapPct.toFixed(0)}%)`
        : '未启用'
    const diskLine =
      snap.disks.length > 0
        ? snap.disks
            .map(
              (d) =>
                `${d.mountPoint} ${fmtBytesCompact(d.usedBytes)}/${fmtBytesCompact(d.totalBytes)} (${d.percent.toFixed(1)}%)`
            )
            .join('；')
        : `${fmtBytesCompact(snap.diskUsedBytes)} / ${fmtBytesCompact(snap.diskTotalBytes)}`
    const top3 = sortedProcs.slice(0, 3)
    const procLine =
      top3.length > 0
        ? top3
            .map(
              (p, i) =>
                `${i + 1}. ${p.command} (PID ${p.pid}) CPU ${p.cpuPercent.toFixed(1)}% MEM ${p.memPercent.toFixed(1)}%`
            )
            .join('；')
        : '无'

    const lines = [
      `【巡检摘要】${hostTitle}`,
      `系统：${osLine} | 运行：${fmtUptime(snap.uptimeSeconds)}`,
      `负载：${snap.load1.toFixed(2)} / ${snap.load5.toFixed(2)} / ${snap.load15.toFixed(2)}${cpuCoresCount > 0 ? ` (${cpuCoresCount} 核)` : ''}`,
      `CPU：${snap.cpuTotalPercent.toFixed(1)}%`,
      `内存：${fmtBytesCompact(snap.memUsedBytes)} / ${fmtBytesCompact(snap.memTotalBytes)} (${memStats.usedPct.toFixed(1)}%) | Swap：${swapLine}`,
      `网络：上传 ${fmtSpeed(snap.netTxBytesPerSec)} (累计 ${fmtBytes(snap.netTxTotalBytes)}) | 下载 ${fmtSpeed(snap.netRxBytesPerSec)} (累计 ${fmtBytes(snap.netRxTotalBytes)})`,
      `磁盘：${diskLine}`,
      `热门进程：${procLine}`
    ]
    void copyTextCrossPlatform(lines.join('\n'))
    toast.success('已复制巡检摘要')
  }

  const displayIp = snap?.ip || sessionHost
  const cpuCoresCount = snap?.cpuCores?.length ?? 0
  const cpuPct = snap?.cpuTotalPercent ?? 0
  const cpuColorClass =
    cpuPct >= 90 ? 'text-danger' : cpuPct >= 70 ? 'text-warning' : 'text-foreground'

  const memAlertClass =
    memStats.usedPct > 90 ? 'text-danger' : memStats.usedPct >= 80 ? 'text-warning' : 'text-foreground'

  const cardCls = 'space-y-2.5 rounded-lg bg-surface-2 p-3'

  return (
    <div className="@container flex h-full w-full flex-col overflow-hidden bg-surface-1">
      {/* 顶栏（高 36px，1px 细底线） */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-line-subtle px-2.5">
        <div className="flex items-center gap-1.5">
          <span className="text-base font-semibold text-foreground">监控</span>
          {paused && (
            <span className="rounded-sm bg-[var(--status-warning-bg)] px-1.5 py-0.5 text-xs font-medium leading-none text-warning">
              已暂停
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          <Select value={String(activeIntervalMs)} onValueChange={handleIntervalChange}>
            <SelectTrigger size="xs" className="mr-0.5 w-14 font-mono text-xs tabular-nums">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {intervalOptions.map((ms) => (
                <SelectItem key={ms} value={String(ms)}>
                  {ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-xs" onClick={togglePause}>
                {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{paused ? '恢复采集' : '暂停采集'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={!snap}
                onClick={copyInspectionSummary}
              >
                <ClipboardCopy className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>复制巡检摘要</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-xs" onClick={() => void refreshOnce()}>
                <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>立即刷新</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-xs" onClick={handleClose}>
                <X className="size-3" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>收起监控栏</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* 卡片内容区 */}
      <div className="flex-1 space-y-2.5 overflow-y-auto p-2.5">
        {monitorError && (
          <div className="rounded-lg bg-[var(--status-danger-bg)] px-2.5 py-2 text-xs text-danger break-all">
            采集异常：{monitorError}
          </div>
        )}

        {/* 1. 系统与平均负载 */}
        <div className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-base font-medium text-foreground">
              <Server className="size-3.5 text-muted-foreground" />
              <span>系统</span>
            </span>
            {displayIp && (
              <Badge variant="secondary" className="gap-1.5 font-mono font-normal">
                <span className="tabular-nums">{displayIp}</span>
                <button
                  type="button"
                  title="复制地址"
                  className="text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => {
                    void copyTextCrossPlatform(displayIp)
                    toast.success(`已复制 ${displayIp}`)
                  }}
                >
                  <Copy className="size-3" />
                </button>
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap gap-1.5">
            <Badge variant="secondary" className="font-normal text-foreground">
              {snap?.osName || 'Linux'}
            </Badge>
            {snap?.osVersion && (
              <Badge variant="secondary" className="font-normal text-foreground">
                {snap.osVersion}
              </Badge>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 text-sm tabular-nums">
            <span className="truncate">
              <span className="mr-1 text-muted-foreground">时区</span>
              <span className="text-foreground">{snap?.timezone || '--'}</span>
            </span>
            <span className="shrink-0">
              <span className="mr-1 text-muted-foreground">运行</span>
              <span className="text-foreground">{fmtUptime(snap?.uptimeSeconds ?? 0)}</span>
            </span>
          </div>

          <div className="flex items-center justify-between gap-2 text-sm tabular-nums">
            <span className="text-muted-foreground">
              负载{cpuCoresCount > 0 ? ` (${cpuCoresCount} 核)` : ''}
            </span>
            <div className="flex items-center gap-1.5">
              <span
                title="1 分钟平均负载"
                className={snap ? loadLevelClass(snap.load1, cpuCoresCount) : 'text-subtle-foreground'}
              >
                {snap ? snap.load1.toFixed(2) : '--'}
              </span>
              <span className="text-subtle-foreground">/</span>
              <span
                title="5 分钟平均负载"
                className={snap ? loadLevelClass(snap.load5, cpuCoresCount) : 'text-subtle-foreground'}
              >
                {snap ? snap.load5.toFixed(2) : '--'}
              </span>
              <span className="text-subtle-foreground">/</span>
              <span
                title="15 分钟平均负载"
                className={snap ? loadLevelClass(snap.load15, cpuCoresCount) : 'text-subtle-foreground'}
              >
                {snap ? snap.load15.toFixed(2) : '--'}
              </span>
            </div>
          </div>
        </div>

        {/* 2. CPU 卡片 */}
        <div className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-base font-medium text-foreground">
              <Cpu className="size-3.5 text-muted-foreground" />
              <span>CPU</span>
              <span className={cn('text-sm tabular-nums', cpuColorClass)}>
                {snap ? `${cpuPct.toFixed(1)}%` : '--'}
              </span>
            </span>
            {cpuSparkPoints && (
              <svg className="h-6 w-20 shrink-0 rounded-md bg-hover" viewBox="0 0 132 24">
                <polyline
                  fill="none"
                  stroke={usageStrokeToken(cpuPct, 70, 90)}
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={cpuSparkPoints}
                />
              </svg>
            )}
          </div>

          {snap && snap.cpuCores.length > 0 ? (
            <div className="arc-list-contain max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
              {snap.cpuCores.map((pct, idx) => {
                const level = pct >= 90 ? 'high' : pct >= 70 ? 'mid' : 'low'
                const ratio = Math.min(1, Math.max(0, pct / 100))
                return (
                  <div key={idx} className="flex items-center gap-1.5 text-xs tabular-nums">
                    <span className="w-5 shrink-0 text-right font-mono text-subtle-foreground">
                      {idx}
                    </span>
                    <div
                      className="cpu-led-bar flex-1"
                      data-level={level}
                      style={{ '--cpu-pct': ratio } as CSSProperties}
                    />
                    <span className="w-10 shrink-0 text-right text-foreground">
                      {pct.toFixed(1)}%
                    </span>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">等待 CPU 采样...</div>
          )}
        </div>

        {/* 3. 内存与 Swap 卡片 */}
        <div className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-base font-medium text-foreground">
              <MemoryStick className="size-3.5 text-muted-foreground" />
              <span>内存</span>
              {snap && snap.memTotalBytes > 0 && (
                <span className={cn('text-sm tabular-nums', memAlertClass)}>
                  {memStats.usedPct.toFixed(1)}%
                </span>
              )}
            </span>
            <Badge variant="secondary" className="font-normal tabular-nums">
              {snap ? fmtBytesCompact(snap.memTotalBytes) : '--'}
            </Badge>
          </div>

          <div className="flex items-center gap-3">
            <svg className="size-14 shrink-0" viewBox="0 0 64 64">
              <circle cx="32" cy="32" r="24" fill="none" stroke="var(--selected)" strokeWidth="7" />
              <circle
                cx="32"
                cy="32"
                r="24"
                fill="none"
                stroke="var(--status-success-fg)"
                strokeWidth="7"
                strokeDasharray={`${memStats.freeLen} ${memStats.c}`}
                strokeDashoffset={memStats.freeOffset}
                transform="rotate(-90 32 32)"
              />
              <circle
                cx="32"
                cy="32"
                r="24"
                fill="none"
                stroke="var(--status-info-fg)"
                strokeWidth="7"
                strokeDasharray={`${memStats.cachedLen} ${memStats.c}`}
                strokeDashoffset={memStats.cachedOffset}
                transform="rotate(-90 32 32)"
              />
              <circle
                cx="32"
                cy="32"
                r="24"
                fill="none"
                stroke={
                  memStats.usedPct > 90
                    ? 'var(--status-danger-fg)'
                    : memStats.usedPct >= 80
                      ? 'var(--status-warning-fg)'
                      : 'var(--muted-foreground)'
                }
                strokeWidth="7"
                strokeDasharray={`${memStats.usedLen} ${memStats.c}`}
                strokeDashoffset="0"
                transform="rotate(-90 32 32)"
              />
            </svg>

            <div className="min-w-0 flex-1 space-y-1.5 text-xs tabular-nums">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-muted-foreground">
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      memStats.usedPct > 90
                        ? 'bg-danger'
                        : memStats.usedPct >= 80
                          ? 'bg-warning'
                          : 'bg-muted-foreground'
                    )}
                  />
                  <span>已用</span>
                </span>
                <span
                  className={cn(
                    'shrink-0 whitespace-nowrap text-sm font-medium',
                    memStats.usedPct > 90 ? 'text-danger' : 'text-foreground'
                  )}
                >
                  {snap ? fmtBytesCompact(snap.memUsedBytes) : '--'}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-muted-foreground">
                  <span className="size-1.5 shrink-0 rounded-full bg-info" />
                  <span>缓存</span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-sm font-medium text-foreground">
                  {snap ? fmtBytesCompact(snap.memCachedBytes) : '--'}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-muted-foreground">
                  <span className="size-1.5 shrink-0 rounded-full bg-success" />
                  <span>空闲</span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-sm font-medium text-foreground">
                  {snap ? fmtBytesCompact(snap.memFreeBytes) : '--'}
                </span>
              </div>
            </div>
          </div>

          <div className="space-y-1.5 pt-0.5 tabular-nums">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">Swap</span>
              {snap && snap.swapTotalBytes > 0 ? (
                <span
                  className={cn(
                    swapPct >= 90
                      ? 'font-semibold text-danger'
                      : swapPct >= 75
                        ? 'text-warning'
                        : 'text-muted-foreground'
                  )}
                >
                  {fmtBytesCompact(snap.swapUsedBytes)} / {fmtBytesCompact(snap.swapTotalBytes)} (
                  {swapPct.toFixed(0)}%)
                </span>
              ) : (
                <span className="text-subtle-foreground">未启用</span>
              )}
            </div>
            {snap && snap.swapTotalBytes > 0 && (
              <div className="h-1 w-full overflow-hidden rounded-full bg-selected">
                <div
                  className={cn(
                    'h-full w-full origin-left rounded-full transition-transform duration-150',
                    usageBarBgClass(swapPct, 75, 90)
                  )}
                  style={{ transform: `scaleX(${swapPct / 100})` }}
                />
              </div>
            )}
          </div>
        </div>

        {/* 4. 网络卡片 */}
        <div className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-base font-medium text-foreground">
              <Globe className="size-3.5 text-muted-foreground" />
              <span>网络</span>
            </span>
            {netRxPoints && (
              <svg className="h-6 w-20 shrink-0 rounded-md bg-hover" viewBox="0 0 132 24">
                <polyline
                  fill="none"
                  stroke="var(--status-success-fg)"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={netTxPoints}
                />
                <polyline
                  fill="none"
                  stroke="var(--status-info-fg)"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={netRxPoints}
                />
              </svg>
            )}
          </div>

          <div className="space-y-1 text-sm tabular-nums">
            <div className="grid grid-cols-[54px_minmax(0,1fr)_minmax(0,1fr)] text-xs text-subtle-foreground">
              <span />
              <span className="text-right whitespace-nowrap">速度</span>
              <span className="text-right whitespace-nowrap">累计</span>
            </div>
            <div className="grid grid-cols-[54px_minmax(0,1fr)_minmax(0,1fr)] items-center">
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
                <span className="size-1.5 shrink-0 rounded-full bg-success" />
                上传
              </span>
              <span className="truncate text-right text-foreground">
                {snap ? fmtSpeed(snap.netTxBytesPerSec) : '--'}
              </span>
              <span className="truncate text-right text-muted-foreground">
                {snap ? fmtBytes(snap.netTxTotalBytes) : '--'}
              </span>
            </div>
            <div className="grid grid-cols-[54px_minmax(0,1fr)_minmax(0,1fr)] items-center">
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
                <span className="size-1.5 shrink-0 rounded-full bg-info" />
                下载
              </span>
              <span className="truncate text-right text-foreground">
                {snap ? fmtSpeed(snap.netRxBytesPerSec) : '--'}
              </span>
              <span className="truncate text-right text-muted-foreground">
                {snap ? fmtBytes(snap.netRxTotalBytes) : '--'}
              </span>
            </div>
          </div>
        </div>

        {/* 5. 热门进程 TOP 10（容器查询自适应：默认 280px 窄栏隐藏 PID 列给进程名留足空间，>=320px 展开 5 列） */}
        <div className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setProcsExpanded((v) => !v)}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-base font-medium text-foreground"
            >
              {procsExpanded ? (
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <Activity className="size-3.5 shrink-0 text-muted-foreground" />
              <span>热门进程</span>
            </button>

            {procsExpanded && (
              <SegmentedTabs<'cpu' | 'mem'>
                size="xs"
                className="shrink-0"
                value={procSortBy}
                onChange={setProcSortBy}
                items={[
                  { value: 'cpu', label: 'CPU' },
                  { value: 'mem', label: '内存' }
                ]}
              />
            )}
          </div>

          {procsExpanded &&
            (sortedProcs.length > 0 ? (
              <div className="space-y-0.5 text-xs tabular-nums">
                <div className="grid grid-cols-[minmax(0,1fr)_38px_38px_46px] items-center gap-1 pb-1 text-xs font-medium text-muted-foreground @[320px]:grid-cols-[44px_minmax(0,1fr)_38px_38px_46px]">
                  <span className="hidden text-center whitespace-nowrap @[320px]:inline">PID</span>
                  <span className="text-center whitespace-nowrap">进程</span>
                  <span className="text-center whitespace-nowrap">CPU</span>
                  <span className="text-center whitespace-nowrap">内存</span>
                  <span className="text-center whitespace-nowrap">操作</span>
                </div>
                {sortedProcs.map((proc) => (
                  <div
                    key={`${proc.pid}-${proc.command}`}
                    className="group grid grid-cols-[minmax(0,1fr)_38px_38px_46px] items-center gap-1 rounded-md px-1 py-1 transition-colors duration-150 hover:bg-hover @[320px]:grid-cols-[44px_minmax(0,1fr)_38px_38px_46px]"
                  >
                    <span className="hidden truncate text-center font-mono text-subtle-foreground @[320px]:inline">
                      {proc.pid}
                    </span>
                    <span
                      className="truncate font-mono text-foreground"
                      title={`PID ${proc.pid} · ${proc.command} (${proc.user})`}
                    >
                      {proc.command}
                    </span>
                    <span
                      className={cn(
                        'text-center',
                        proc.cpuPercent >= 80
                          ? 'font-semibold text-danger'
                          : proc.cpuPercent >= 40
                            ? 'text-warning'
                            : 'text-foreground'
                      )}
                    >
                      {proc.cpuPercent.toFixed(1)}
                    </span>
                    <span
                      className={cn(
                        'text-center',
                        proc.memPercent >= 50 ? 'text-warning' : 'text-foreground'
                      )}
                    >
                      {proc.memPercent.toFixed(1)}
                    </span>
                    <div className="flex items-center justify-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
                      <button
                        type="button"
                        title={`复制 PID (${proc.pid})`}
                        className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
                        onClick={() => {
                          void copyTextCrossPlatform(String(proc.pid))
                          toast.success(`已复制 PID ${proc.pid}`)
                        }}
                      >
                        <Copy className="size-3" />
                      </button>
                      <button
                        type="button"
                        title={`在终端执行 ps -fp ${proc.pid}`}
                        className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
                        onClick={() => inspectProcessInTerminal(proc.pid)}
                      >
                        <Terminal className="size-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">等待进程采样...</div>
            ))}
        </div>

        {/* 6. 磁盘卡片 */}
        <div className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-base font-medium text-foreground">
              <HardDrive className="size-3.5 text-muted-foreground" />
              <span>磁盘</span>
            </span>
            <Badge variant="secondary" className="font-normal tabular-nums">
              {snap
                ? `${fmtBytesCompact(snap.diskUsedBytes)} / ${fmtBytesCompact(snap.diskTotalBytes)}`
                : '--'}
            </Badge>
          </div>

          {snap && snap.disks.length > 0 ? (
            <div className="space-y-2.5">
              {snap.disks.map((d) => {
                const pct = Math.min(100, Math.max(0, d.percent))
                const pctTextClass =
                  pct >= 90
                    ? 'font-semibold text-danger'
                    : pct >= 70
                      ? 'font-medium text-warning'
                      : 'text-muted-foreground'
                return (
                  <div key={d.mountPoint} className="space-y-1.5 tabular-nums">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span
                        className="truncate font-mono text-sm text-foreground"
                        title={d.mountPoint}
                      >
                        {d.mountPoint}
                      </span>
                      <span className={cn('shrink-0', pctTextClass)}>
                        {fmtBytesCompact(d.usedBytes)} / {fmtBytesCompact(d.totalBytes)} (
                        {pct.toFixed(1)}%)
                      </span>
                    </div>
                    <div className="h-1 w-full overflow-hidden rounded-full bg-selected">
                      <div
                        className={cn(
                          'h-full w-full origin-left rounded-full transition-transform duration-150',
                          usageBarBgClass(pct, 70, 90)
                        )}
                        style={{ transform: `scaleX(${pct / 100})` }}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">等待磁盘采样...</div>
          )}
        </div>
      </div>
    </div>
  )
}
