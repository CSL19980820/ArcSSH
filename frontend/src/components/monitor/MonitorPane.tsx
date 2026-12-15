import React, { useEffect, useId, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Activity,
  ChevronRight,
  ClipboardCopy,
  Copy,
  Cpu,
  Globe,
  HardDrive,
  MemoryStick,
  MoreHorizontal,
  Pause,
  Play,
  RefreshCw,
  Server,
  Terminal,
  X,
  Zap
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { focusTerminal, sendInputToTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import type { MonitorSnapshot } from '@/types/arcssh'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  MonitorProcPortTab,
  MonitorServiceContainerTab
} from '@/components/monitor/MonitorOpsTabs'

const EMPTY_SERIES: number[] = []
const PRESET_INTERVALS = [1000, 2000, 5000, 10000] as const

interface ChartPoint {
  x: number
  y: number
  value: number
}

function buildChartCoords(
  series: number[],
  width: number,
  height: number,
  maxVal?: number
): ChartPoint[] {
  if (series.length === 0) return []
  const peak = Math.max(1, maxVal ?? Math.max(10, ...series))
  const padY = 4
  const usableH = Math.max(1, height - padY * 2)
  const step = series.length > 1 ? width / (series.length - 1) : width
  return series.map((value, i) => ({
    x: series.length === 1 ? width : i * step,
    y: height - padY - (Math.min(Math.max(0, value), peak) / peak) * usableH,
    value
  }))
}

function buildSmoothPath(pts: ChartPoint[]): string {
  if (pts.length === 0) return ''
  if (pts.length === 1) return `M 0,${pts[0].y.toFixed(1)} L ${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`
  let d = `M ${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i]
    const p1 = pts[i + 1]
    const cx = ((p0.x + p1.x) / 2).toFixed(1)
    d += ` C ${cx},${p0.y.toFixed(1)} ${cx},${p1.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`
  }
  return d
}

function buildAreaPath(pts: ChartPoint[], height: number): string {
  if (pts.length === 0) return ''
  const line = buildSmoothPath(pts)
  const firstX = pts.length === 1 ? 0 : pts[0].x
  const lastX = pts[pts.length - 1].x
  return `${line} L ${lastX.toFixed(1)},${height} L ${firstX.toFixed(1)},${height} Z`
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
  if (days > 0) return `${days}天 ${hours}小时`
  if (hours > 0) return `${hours}小时 ${mins}分`
  return `${mins}分钟`
}

function fmtAgo(stepsFromEnd: number, intervalMs: number): string {
  if (stepsFromEnd <= 0) return '当前'
  const sec = Math.round((stepsFromEnd * intervalMs) / 1000)
  if (sec < 60) return `${sec}秒前`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s > 0 ? `${m}分${s}秒前` : `${m}分钟前`
}

function loadLevelClass(load: number, cores: number): string {
  const safeCores = Math.max(1, cores)
  if (load >= safeCores) return 'text-danger font-semibold'
  if (load >= safeCores * 0.7) return 'text-warning font-medium'
  return 'text-foreground'
}

function usageColorVar(
  pct: number,
  warnAt: number,
  dangerAt: number,
  normalVar = 'var(--metric-cpu)'
): string {
  if (pct >= dangerAt) return 'var(--status-danger-fg)'
  if (pct >= warnAt) return 'var(--status-warning-fg)'
  return normalVar
}

function usageBarBgClass(
  pct: number,
  warnAt: number,
  dangerAt: number,
  normalCls = 'bg-metric-cpu'
): string {
  if (pct >= dangerAt) return 'bg-danger'
  if (pct >= warnAt) return 'bg-warning'
  return normalCls
}

function coreTileStyle(pct: number): string {
  if (pct >= 85) return 'bg-destructive text-destructive-foreground'
  if (pct >= 65) {
    return 'bg-[var(--status-warning-bg)] text-warning ring-1 ring-inset ring-[var(--status-warning-border)]'
  }
  if (pct >= 30) return 'bg-metric-cpu/45 text-foreground'
  if (pct >= 8) return 'bg-metric-cpu/22 text-foreground'
  return 'bg-meter-track text-subtle-foreground'
}

function isPseudoFilesystemMount(mountPoint: string, percent: number): boolean {
  if (percent >= 0.5) return false
  return (
    mountPoint === '/dev' ||
    mountPoint.startsWith('/dev/') ||
    mountPoint === '/sys' ||
    mountPoint.startsWith('/sys/') ||
    mountPoint === '/proc' ||
    mountPoint.startsWith('/proc/') ||
    mountPoint === '/run' ||
    mountPoint.startsWith('/run/')
  )
}

function SectionIcon({
  colorVar,
  children
}: {
  colorVar: string
  children: React.ReactNode
}) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-[5px]"
      style={{
        color: colorVar,
        backgroundColor: `color-mix(in srgb, ${colorVar} 12%, transparent)`
      }}
    >
      {children}
    </span>
  )
}

const MONITOR_CARD_CLS =
  'rounded-lg border border-line-subtle bg-surface-3/90 px-3 py-2.5 shadow-[var(--surface-card-shadow)] dark:bg-surface-2/75'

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

type MemSegmentKey = 'used' | 'cached' | 'free'

function MonitorPaneContent({
  sessionId,
  intervalMs,
  onClose
}: Omit<MonitorPaneProps, 'visible'>) {
  const { isZh } = useI18n()
  const uid = useId().replace(/:/g, '')
  const currentSession = useSessionsStore((s) => s.sessionById[sessionId])
  const isLocalSession = Boolean(currentSession?.isLocal)

  const [streamActive, setStreamActive] = useState(false)
  const [streamBusy, setStreamBusy] = useState(false)
  const [wslDistros, setWslDistros] = useState<string[]>([])
  const [selectedDistro, setSelectedDistro] = useState('')
  const [wslMonitorId, setWslMonitorId] = useState('')

  const effectiveTelemetryKey = isLocalSession && wslMonitorId ? wslMonitorId : sessionId
  const snap = useTelemetryStore((s) => s.monitorsBySession[effectiveTelemetryKey])
  const history = useTelemetryStore((s) => s.historyBySession[effectiveTelemetryKey])
  const paused = useTelemetryStore((s) => Boolean(s.monitorPausedBySession[sessionId]))
  const overrideIntervalMs = useTelemetryStore((s) => s.monitorIntervalOverrideBySession[sessionId])

  const sessionHost = currentSession?.host ?? ''
  const sessionHostName = currentSession?.hostName ?? ''
  const activeShellId = useSessionsStore((s) => s.activeShellBySession[sessionId])
  const fallbackShellId = currentSession?.shells[0]?.shellId ?? ''
  const effectiveShellId = activeShellId || fallbackShellId

  useEffect(() => {
    if (!isLocalSession) return
    let alive = true
    void backendApi
      .listWslDistros()
      .then((list) => {
        if (!alive || !Array.isArray(list)) return
        setWslDistros(list)
        if (list.length > 0 && !selectedDistro) {
          setSelectedDistro(list[0])
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [isLocalSession])

  useEffect(() => {
    return () => {
      if (isLocalSession) {
        if (wslMonitorId) void backendApi.stopWslStreamMonitor(wslMonitorId).catch(() => {})
      } else if (streamActive) {
        void backendApi.stopStreamMonitor(sessionId).catch(() => {})
      }
    }
  }, [isLocalSession, sessionId, streamActive, wslMonitorId])

  const activeIntervalMs =
    overrideIntervalMs && overrideIntervalMs > 0
      ? overrideIntervalMs
      : intervalMs > 0
        ? intervalMs
        : 2000

  const [refreshing, setRefreshing] = useState(false)
  const [monitorError, setMonitorError] = useState<string | null>(null)
  const [activeLayer, setActiveLayer] = useState<'overview' | 'proc-port' | 'svc-ctr'>('overview')
  const [procsExpanded, setProcsExpanded] = useState(true)
  const [procSortBy, setProcSortBy] = useState<'cpu' | 'mem'>('cpu')
  const [virtualDisksExpanded, setVirtualDisksExpanded] = useState(false)

  // 悬停交互状态（滑过图表、核心矩阵、内存分段、磁盘行、进程行即时呈现更丰富详情）
  const [cpuHoverIdx, setCpuHoverIdx] = useState<number | null>(null)
  const [coreHoverIdx, setCoreHoverIdx] = useState<number | null>(null)
  const [memHoverSeg, setMemHoverSeg] = useState<MemSegmentKey | null>(null)
  const [netHoverIdx, setNetHoverIdx] = useState<number | null>(null)
  const [diskHoverMount, setDiskHoverMount] = useState<string | null>(null)
  const [procHover, setProcHover] = useState<NonNullable<MonitorSnapshot['topProcs']>[number] | null>(null)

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

  const chartW = 240
  const cpuChartH = 52
  const netChartH = 46

  const cpuCoords = useMemo(
    () => buildChartCoords(cpuHistory, chartW, cpuChartH, 100),
    [cpuHistory]
  )
  const cpuLinePath = useMemo(() => buildSmoothPath(cpuCoords), [cpuCoords])
  const cpuAreaPath = useMemo(() => buildAreaPath(cpuCoords, cpuChartH), [cpuCoords])

  const netPeak = useMemo(
    () => Math.max(1024, ...netTxHistory, ...netRxHistory),
    [netTxHistory, netRxHistory]
  )
  const netTxCoords = useMemo(
    () => buildChartCoords(netTxHistory, chartW, netChartH, netPeak),
    [netTxHistory, netPeak]
  )
  const netRxCoords = useMemo(
    () => buildChartCoords(netRxHistory, chartW, netChartH, netPeak),
    [netRxHistory, netPeak]
  )
  const netTxLine = useMemo(() => buildSmoothPath(netTxCoords), [netTxCoords])
  const netTxArea = useMemo(() => buildAreaPath(netTxCoords, netChartH), [netTxCoords])
  const netRxLine = useMemo(() => buildSmoothPath(netRxCoords), [netRxCoords])
  const netRxArea = useMemo(() => buildAreaPath(netRxCoords, netChartH), [netRxCoords])

  const memStats = useMemo(() => {
    if (!snap || snap.memTotalBytes <= 0) {
      return { usedPct: 0, cachedPct: 0, freePct: 100 }
    }
    const usedPct = Math.min(100, Math.max(0, (snap.memUsedBytes / snap.memTotalBytes) * 100))
    const cachedPct = Math.min(
      100 - usedPct,
      Math.max(0, (snap.memCachedBytes / snap.memTotalBytes) * 100)
    )
    const freePct = Math.max(0, 100 - usedPct - cachedPct)
    return { usedPct, cachedPct, freePct }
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
    return copy.slice(0, 8)
  }, [snap?.topProcs, procSortBy])

  const { primaryDisks, virtualDisks } = useMemo(() => {
    const disks = snap?.disks ?? []
    if (disks.length === 0) return { primaryDisks: [], virtualDisks: [] }
    const primary: typeof disks = []
    const virtual: typeof disks = []
    for (const d of disks) {
      if (isPseudoFilesystemMount(d.mountPoint, d.percent)) {
        virtual.push(d)
      } else {
        primary.push(d)
      }
    }
    if (primary.length === 0) {
      return { primaryDisks: disks, virtualDisks: [] }
    }
    return { primaryDisks: primary, virtualDisks: virtual }
  }, [snap?.disks])

  const refreshOnce = async () => {
    if (isLocalSession) {
      toast.info(isZh ? '本地会话请开启 WSL 流式采集以实时查看指标' : 'Use WSL stream monitor for local sessions')
      return
    }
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

  const toggleStreamMonitor = async () => {
    if (streamBusy) return
    setStreamBusy(true)
    try {
      if (isLocalSession) {
        if (wslMonitorId) {
          await backendApi.stopWslStreamMonitor(wslMonitorId)
          setWslMonitorId('')
          toast.info(isZh ? '已停止 WSL 流式监控' : 'Stopped WSL stream monitor')
        } else {
          const monitorId = await backendApi.startWslStreamMonitor(selectedDistro)
          setWslMonitorId(monitorId)
          setMonitorError(null)
          toast.success(isZh ? `已启动 WSL 流式监控 (${monitorId})` : `WSL stream started (${monitorId})`)
        }
      } else if (streamActive) {
        await backendApi.stopStreamMonitor(sessionId)
        setStreamActive(false)
        toast.info(isZh ? '已切换回常规采样' : 'Switched to polling mode')
      } else {
        await backendApi.startStreamMonitor(sessionId)
        setStreamActive(true)
        setMonitorError(null)
        toast.success(isZh ? '已启用持久单会话流式监控' : 'Persistent stream monitor started')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setMonitorError(msg)
      toast.error(msg)
    } finally {
      setStreamBusy(false)
    }
  }

  const togglePause = () => {
    const nextPaused = !paused
    if (nextPaused && streamActive && !isLocalSession) {
      void backendApi.stopStreamMonitor(sessionId).catch(() => {})
      setStreamActive(false)
    }
    if (nextPaused && wslMonitorId && isLocalSession) {
      void backendApi.stopWslStreamMonitor(wslMonitorId).catch(() => {})
      setWslMonitorId('')
    }
    useTelemetryStore.getState().setMonitorPaused(sessionId, nextPaused)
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
  const cpuPeakCore = useMemo(
    () => (snap?.cpuCores?.length ? Math.max(...snap.cpuCores) : 0),
    [snap?.cpuCores]
  )
  const cpuPct = snap?.cpuTotalPercent ?? 0
  const cpuColorClass =
    cpuPct >= 90 ? 'text-danger' : cpuPct >= 70 ? 'text-warning' : 'text-foreground'
  const memAlertClass =
    memStats.usedPct > 90
      ? 'text-danger'
      : memStats.usedPct >= 80
        ? 'text-warning'
        : 'text-foreground'
  const osFullLabel = [snap?.osName || 'Linux', snap?.osVersion].filter(Boolean).join(' ')

  const activeCpuPoint =
    cpuHoverIdx !== null && cpuCoords[cpuHoverIdx] ? cpuCoords[cpuHoverIdx] : null
  const activeNetIdx =
    netHoverIdx !== null && netHoverIdx >= 0 && netHoverIdx < netRxCoords.length
      ? netHoverIdx
      : null
  const activeNetTx = activeNetIdx !== null ? netTxCoords[activeNetIdx] : null
  const activeNetRx = activeNetIdx !== null ? netRxCoords[activeNetIdx] : null

  const resolveHoverIndex = (e: React.MouseEvent<SVGSVGElement>, len: number): number | null => {
    if (len <= 0) return null
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return null
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
    return len === 1 ? 0 : Math.round(ratio * (len - 1))
  }

  const loadHealthSummary = useMemo(() => {
    if (!snap) return ''
    const cores = Math.max(1, cpuCoresCount)
    const ratio = (snap.load1 / cores) * 100
    const status = ratio >= 100 ? '高负荷排队' : ratio >= 70 ? '负载偏高' : '负载充裕'
    return `${cores} 核  1m 利用率 ${ratio.toFixed(0)}%  ${status}`
  }, [snap, cpuCoresCount])

  const memDetail = useMemo(() => {
    if (!snap || !memHoverSeg) return null
    if (memHoverSeg === 'used') {
      return {
        label: '活跃已用',
        value: `${fmtBytes(snap.memUsedBytes)} (${memStats.usedPct.toFixed(1)}%)`,
        note: '进程与内核占用'
      }
    }
    if (memHoverSeg === 'cached') {
      return {
        label: '系统缓存',
        value: `${fmtBytes(snap.memCachedBytes)} (${memStats.cachedPct.toFixed(1)}%)`,
        note: '可快速回收缓存'
      }
    }
    return {
      label: '完全空闲',
      value: `${fmtBytes(snap.memFreeBytes)} (${memStats.freePct.toFixed(1)}%)`,
      note: '可直接分配空闲'
    }
  }, [snap, memHoverSeg, memStats])

  return (
    <div className="@container arc-slide-in-right flex h-full w-full flex-col overflow-hidden bg-surface-1">
      {/* 顶栏 36px：适配 220–280px 窄宽，低频动作收纳进更多菜单 */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-1.5 border-b border-line-subtle px-2.5 @[260px]:px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              'size-2 shrink-0 rounded-full',
              paused
                ? 'bg-warning'
                : snap
                  ? 'arc-status-pulse bg-success text-success'
                  : 'bg-subtle-foreground'
            )}
          />
          <span className="truncate text-base font-semibold text-foreground">监控</span>
          {paused && (
            <span
              title="已暂停采集"
              className="shrink-0 rounded-sm bg-[var(--status-warning-bg)] px-1 py-0.5 text-xs font-medium leading-none whitespace-nowrap text-warning"
            >
              暂停
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant={streamActive || wslMonitorId ? 'secondary' : 'ghost'}
                size="icon-xs"
                disabled={streamBusy}
                aria-label={isZh ? '切换持久流式监控' : 'Toggle stream monitor'}
                onClick={() => void toggleStreamMonitor()}
              >
                <Zap
                  className={cn(
                    'size-3.5',
                    (streamActive || wslMonitorId) && 'text-brand'
                  )}
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {isLocalSession
                ? wslMonitorId
                  ? isZh
                    ? '停止 WSL 流式监控'
                    : 'Stop WSL stream'
                  : isZh
                    ? '启动 WSL 流式监控'
                    : 'Start WSL stream'
                : streamActive
                  ? isZh
                    ? '持久流式采集中（点击切回轮询）'
                    : 'Streaming active (click to stop)'
                  : isZh
                    ? '启用持久流式采集 (1s 流)'
                    : 'Enable persistent stream'}
            </TooltipContent>
          </Tooltip>

          {!isLocalSession && (
            <Select value={String(activeIntervalMs)} onValueChange={handleIntervalChange}>
            <SelectTrigger
              size="xs"
              aria-label="采样频率"
              className="w-auto min-w-[54px] px-2 font-mono text-xs tabular-nums"
            >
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
          )}

          {isLocalSession && wslDistros.length > 0 && (
            <Select
              value={selectedDistro}
              onValueChange={(val) => {
                if (wslMonitorId) {
                  void backendApi.stopWslStreamMonitor(wslMonitorId).catch(() => {})
                  setWslMonitorId('')
                }
                setSelectedDistro(val)
              }}
            >
              <SelectTrigger
                size="xs"
                aria-label={isZh ? 'WSL 发行版' : 'WSL Distro'}
                className="w-auto max-w-28 min-w-[68px] px-2 font-mono text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {wslDistros.map((d) => (
                  <SelectItem key={d} value={d}>
                    {d}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="立即刷新"
                onClick={() => void refreshOnce()}
              >
                <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>立即刷新</TooltipContent>
          </Tooltip>

          <DropdownMenu openOnHover>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-xs" aria-label="更多监控操作">
                <MoreHorizontal className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuItem onSelect={togglePause}>
                {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                <span>{paused ? '恢复采集' : '暂停采集'}</span>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!snap} onSelect={copyInspectionSummary}>
                <ClipboardCopy className="size-3.5" />
                <span>复制巡检摘要</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-xs" aria-label="收起监控栏" onClick={handleClose}>
                <X className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>收起监控栏</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* 双层受控运维切换栏：全宽短标签，220px 窄栏完整可点不裁切 */}
      <div className="shrink-0 border-b border-line-subtle bg-surface-1 px-2.5 py-1.5">
        <SegmentedTabs<'overview' | 'proc-port' | 'svc-ctr'>
          size="xs"
          fullWidth
          value={activeLayer}
          onChange={setActiveLayer}
          items={[
            { value: 'overview', label: '总览' },
            { value: 'proc-port', label: '进程' },
            { value: 'svc-ctr', label: '服务' }
          ]}
        />
      </div>

      {activeLayer === 'proc-port' ? (
        <MonitorProcPortTab sessionId={sessionId} />
      ) : activeLayer === 'svc-ctr' ? (
        <MonitorServiceContainerTab sessionId={sessionId} />
      ) : (
      /* 连贯指标流（发丝分隔、无硬割裂盒框、滑过呈现深层指标） */
      <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
        {monitorError && (
          <div className="rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3 py-2 text-xs text-danger break-all">
            采集异常：{monitorError}
          </div>
        )}

        {/* 1. 精简主机概览（系统 + 运行时长 + 一键复制 IP + 负载评估） */}
        <section className={cn(MONITOR_CARD_CLS, 'space-y-1.5')}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
              <SectionIcon colorVar="var(--brand)">
                <Server className="size-3.5" />
              </SectionIcon>
              <span className="truncate" title={osFullLabel}>
                {osFullLabel}
              </span>
            </span>
            {displayIp && (
              <button
                type="button"
                title="点击复制 IP 地址"
                onClick={() => {
                  void copyTextCrossPlatform(displayIp)
                  toast.success(`已复制 ${displayIp}`)
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-surface-1 px-1.5 py-0.5 font-mono text-xs text-muted-foreground tabular-nums transition-[color,background-color,transform] duration-150 active:scale-95 hover:bg-selected hover:text-foreground"
              >
                <span>{displayIp}</span>
                <Copy className="size-2.5 opacity-75" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs tabular-nums">
            <span className="whitespace-nowrap text-muted-foreground">
              运行 <span className="text-foreground">{fmtUptime(snap?.uptimeSeconds ?? 0)}</span>
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <div className="inline-flex cursor-default items-center gap-1 whitespace-nowrap rounded-sm px-1 py-0.5 transition-colors hover:bg-hover">
                  <span className="text-muted-foreground">负载</span>
                  <span className={snap ? loadLevelClass(snap.load1, cpuCoresCount) : 'text-subtle-foreground'}>
                    {snap ? snap.load1.toFixed(2) : '--'}
                  </span>
                  <span className="text-subtle-foreground">/</span>
                  <span className={snap ? loadLevelClass(snap.load5, cpuCoresCount) : 'text-subtle-foreground'}>
                    {snap ? snap.load5.toFixed(2) : '--'}
                  </span>
                  <span className="text-subtle-foreground">/</span>
                  <span className={snap ? loadLevelClass(snap.load15, cpuCoresCount) : 'text-subtle-foreground'}>
                    {snap ? snap.load15.toFixed(2) : '--'}
                  </span>
                </div>
              </TooltipTrigger>
              {loadHealthSummary && <TooltipContent>{loadHealthSummary}</TooltipContent>}
            </Tooltip>
          </div>
        </section>

        {/* 2. CPU：可交互全宽平滑面积曲线 + 紧凑核心热力矩阵 */}
        <section className={cn(MONITOR_CARD_CLS, 'space-y-2')}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
              <SectionIcon colorVar="var(--metric-cpu)">
                <Cpu className="size-3.5" />
              </SectionIcon>
              <span>CPU</span>
              <span className={cn('font-mono text-md font-semibold tabular-nums transition-colors duration-200', cpuColorClass)}>
                {activeCpuPoint
                  ? `${activeCpuPoint.value.toFixed(1)}%`
                  : snap
                    ? `${cpuPct.toFixed(1)}%`
                    : '--'}
              </span>
            </span>
            <span className="truncate text-xs text-muted-foreground tabular-nums">
              {activeCpuPoint && cpuHoverIdx !== null
                ? fmtAgo(cpuCoords.length - 1 - cpuHoverIdx, activeIntervalMs)
                : coreHoverIdx !== null && snap?.cpuCores[coreHoverIdx] !== undefined
                  ? `核 #${coreHoverIdx} ${snap.cpuCores[coreHoverIdx].toFixed(1)}%`
                  : cpuCoresCount > 0
                    ? `${cpuCoresCount} 核 峰值 ${cpuPeakCore.toFixed(0)}%`
                    : '采样中'}
            </span>
          </div>

          {/* 交互面积波形图：鼠标滑过显示十字准线与历史采样点 */}
          <div className="relative overflow-hidden rounded-md bg-surface-1/85 dark:bg-surface-1/75">
            {cpuCoords.length > 0 ? (
              <svg
                className="block h-[52px] w-full cursor-crosshair select-none"
                viewBox={`0 0 ${chartW} ${cpuChartH}`}
                preserveAspectRatio="none"
                onMouseMove={(e) => setCpuHoverIdx(resolveHoverIndex(e, cpuCoords.length))}
                onMouseLeave={() => setCpuHoverIdx(null)}
              >
                <defs>
                  <linearGradient id={`cpu-fill-${uid}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={usageColorVar(cpuPct, 70, 90, 'var(--metric-cpu)')} stopOpacity="0.30" />
                    <stop offset="100%" stopColor={usageColorVar(cpuPct, 70, 90, 'var(--metric-cpu)')} stopOpacity="0.02" />
                  </linearGradient>
                </defs>
                <line
                  x1="0"
                  y1={cpuChartH / 2}
                  x2={chartW}
                  y2={cpuChartH / 2}
                  stroke="var(--line-subtle)"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
                <path d={cpuAreaPath} fill={`url(#cpu-fill-${uid})`} />
                <path
                  d={cpuLinePath}
                  fill="none"
                  stroke={usageColorVar(cpuPct, 70, 90, 'var(--metric-cpu)')}
                  strokeWidth="1.65"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {activeCpuPoint && (
                  <>
                    <line
                      x1={activeCpuPoint.x}
                      y1={0}
                      x2={activeCpuPoint.x}
                      y2={cpuChartH}
                      stroke="var(--line-strong)"
                      strokeDasharray="2 2"
                      strokeWidth="1"
                    />
                    <circle
                      cx={activeCpuPoint.x}
                      cy={activeCpuPoint.y}
                      r="3.2"
                      fill={usageColorVar(activeCpuPoint.value, 70, 90, 'var(--metric-cpu)')}
                      stroke="var(--surface-3)"
                      strokeWidth="1.5"
                    />
                  </>
                )}
              </svg>
            ) : (
              <div className="arc-shimmer-track flex h-[52px] items-center justify-center text-xs text-subtle-foreground">
                正在采集 CPU 波形...
              </div>
            )}
          </div>

          {/* 紧凑核心热力带：多核不再刷屏，滑过单核即显精确使用率 */}
          {snap && snap.cpuCores.length > 0 && (
            <div
              className="grid gap-1"
              style={{
                gridTemplateColumns: `repeat(${Math.min(snap.cpuCores.length, 8)}, minmax(0, 1fr))`
              }}
              onMouseLeave={() => setCoreHoverIdx(null)}
            >
              {snap.cpuCores.map((pct, idx) => {
                const isHovered = coreHoverIdx === idx
                return (
                  <div
                    key={idx}
                    onMouseEnter={() => setCoreHoverIdx(idx)}
                    className={cn(
                      'relative h-4 cursor-default overflow-hidden rounded-[3px] transition-[transform,box-shadow,opacity] duration-150 ease-[var(--ease-spring)]',
                      coreTileStyle(pct),
                      isHovered
                        ? 'z-10 scale-[1.08] ring-1 ring-foreground/50'
                        : coreHoverIdx !== null
                          ? 'opacity-55'
                          : 'opacity-95'
                    )}
                  >
                    <span className="flex h-full items-center justify-center font-mono text-[10px] font-medium leading-none tabular-nums">
                      {snap.cpuCores.length <= 8 ? `${Math.round(pct)}` : idx}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* 3. 内存：丝滑三段堆叠占比条 + 悬停任意段实时呈现精确字节说明（未启用 Swap 不占位） */}
        <section className={cn(MONITOR_CARD_CLS, 'space-y-2')}>
          <div className="flex items-center justify-between gap-2 tabular-nums">
            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
              <SectionIcon colorVar="var(--metric-mem)">
                <MemoryStick className="size-3.5" />
              </SectionIcon>
              <span>内存</span>
              {snap && snap.memTotalBytes > 0 && (
                <span className={cn('font-mono text-md font-semibold transition-colors duration-200', memAlertClass)}>
                  {memStats.usedPct.toFixed(1)}%
                </span>
              )}
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              {snap
                ? `${fmtBytesCompact(snap.memUsedBytes)} / ${fmtBytesCompact(snap.memTotalBytes)}`
                : '--'}
            </span>
          </div>

          {/* 交互三段占比条 */}
          <div
            className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-meter-track p-0.5"
            onMouseLeave={() => setMemHoverSeg(null)}
          >
            <div
              onMouseEnter={() => setMemHoverSeg('used')}
              style={{ width: `${memStats.usedPct}%` }}
              className={cn(
                'h-full rounded-full transition-[width,opacity,filter] duration-300 ease-[var(--ease-spring)]',
                usageBarBgClass(memStats.usedPct, 80, 90, 'bg-metric-mem'),
                memHoverSeg && memHoverSeg !== 'used' ? 'opacity-35' : 'opacity-100'
              )}
            />
            <div
              onMouseEnter={() => setMemHoverSeg('cached')}
              style={{ width: `${memStats.cachedPct}%` }}
              className={cn(
                'h-full rounded-full bg-metric-cache/65 transition-[width,opacity] duration-300 ease-[var(--ease-spring)]',
                memHoverSeg && memHoverSeg !== 'cached' ? 'opacity-35' : 'opacity-100'
              )}
            />
            <div
              onMouseEnter={() => setMemHoverSeg('free')}
              style={{ width: `${memStats.freePct}%` }}
              className={cn(
                'h-full rounded-full bg-metric-net-up/45 transition-[width,opacity] duration-300 ease-[var(--ease-spring)]',
                memHoverSeg && memHoverSeg !== 'free' ? 'opacity-35' : 'opacity-100'
              )}
            />
          </div>

          {/* 紧凑图例行（同样可滑过联动高亮） */}
          <div
            className="grid grid-cols-3 gap-1 text-xs tabular-nums"
            onMouseLeave={() => setMemHoverSeg(null)}
          >
            {(
              [
                {
                  key: 'used' as const,
                  label: '已用',
                  dotCls: usageBarBgClass(memStats.usedPct, 80, 90, 'bg-metric-mem'),
                  val: snap ? fmtBytesCompact(snap.memUsedBytes) : '--'
                },
                {
                  key: 'cached' as const,
                  label: '缓存',
                  dotCls: 'bg-metric-cache',
                  val: snap ? fmtBytesCompact(snap.memCachedBytes) : '--'
                },
                {
                  key: 'free' as const,
                  label: '空闲',
                  dotCls: 'bg-metric-net-up/75',
                  val: snap ? fmtBytesCompact(snap.memFreeBytes) : '--'
                }
              ] as const
            ).map((seg) => (
              <div
                key={seg.key}
                onMouseEnter={() => setMemHoverSeg(seg.key)}
                className={cn(
                  'flex min-w-0 cursor-default flex-col items-start gap-0.5 rounded-sm px-1.5 py-0.5 transition-colors duration-150 @[270px]:flex-row @[270px]:items-center @[270px]:justify-between',
                  memHoverSeg === seg.key ? 'bg-selected text-foreground' : 'hover:bg-hover'
                )}
              >
                <span className="inline-flex items-center gap-1 whitespace-nowrap text-muted-foreground">
                  <span className={cn('size-1.5 shrink-0 rounded-full', seg.dotCls)} />
                  <span>{seg.label}</span>
                </span>
                <span className="font-mono font-medium whitespace-nowrap text-foreground">
                  {seg.val}
                </span>
              </div>
            ))}
          </div>

          {/* 滑过内存分段时平滑展开精确明细 */}
          <div className="arc-collapsible" data-open={memDetail ? 'true' : 'false'}>
            <div>
              {memDetail && (
                <div className="flex items-center justify-between gap-2 rounded-md bg-surface-1/85 px-2 py-1 text-xs dark:bg-surface-1/75">
                  <span className="truncate text-muted-foreground">{memDetail.note}</span>
                  <span className="shrink-0 font-mono font-medium text-foreground tabular-nums">
                    {memDetail.value}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* 仅当系统真正启用 Swap 时展示，不显示“未启用”占高 */}
          {snap && snap.swapTotalBytes > 0 && (
            <div className="space-y-1 pt-0.5 tabular-nums">
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Swap</span>
                <span
                  className={cn(
                    'font-mono',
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
              </div>
              <div className="h-1 w-full overflow-hidden rounded-full bg-meter-track">
                <div
                  className={cn(
                    'h-full rounded-full transition-[width] duration-300 ease-[var(--ease-spring)]',
                    usageBarBgClass(swapPct, 75, 90, 'bg-metric-mem/80')
                  )}
                  style={{ width: `${swapPct}%` }}
                />
              </div>
            </div>
          )}
        </section>

        {/* 4. 网络：实时双速 + 全宽可交互双轨面积图（滑过即查瞬时速率） */}
        <section className={cn(MONITOR_CARD_CLS, 'space-y-2')}>
          <div className="flex items-center justify-between gap-2 tabular-nums">
            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
              <SectionIcon colorVar="var(--metric-net-down)">
                <Globe className="size-3.5" />
              </SectionIcon>
              <span>网络</span>
            </span>
            <span className="text-xs text-muted-foreground">
              {activeNetIdx !== null
                ? fmtAgo(netRxCoords.length - 1 - activeNetIdx, activeIntervalMs)
                : `峰值 ${fmtSpeed(netPeak)}`}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-1.5 tabular-nums @[240px]:grid-cols-2">
            <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 rounded-md bg-surface-1/85 px-2 py-1 dark:bg-surface-1/75">
              <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
                <span className="size-1.5 shrink-0 rounded-full bg-metric-net-up" />
                <span>上传</span>
              </span>
              <span className="font-mono text-xs font-semibold whitespace-nowrap text-foreground">
                {activeNetTx
                  ? fmtSpeed(activeNetTx.value)
                  : snap
                    ? fmtSpeed(snap.netTxBytesPerSec)
                    : '--'}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 rounded-md bg-surface-1/85 px-2 py-1 dark:bg-surface-1/75">
              <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
                <span className="size-1.5 shrink-0 rounded-full bg-metric-net-down" />
                <span>下载</span>
              </span>
              <span className="font-mono text-xs font-semibold whitespace-nowrap text-foreground">
                {activeNetRx
                  ? fmtSpeed(activeNetRx.value)
                  : snap
                    ? fmtSpeed(snap.netRxBytesPerSec)
                    : '--'}
              </span>
            </div>
          </div>

          <div className="relative overflow-hidden rounded-md bg-surface-1/85 dark:bg-surface-1/75">
            {netRxCoords.length > 0 ? (
              <svg
                className="block h-[46px] w-full cursor-crosshair select-none"
                viewBox={`0 0 ${chartW} ${netChartH}`}
                preserveAspectRatio="none"
                onMouseMove={(e) => setNetHoverIdx(resolveHoverIndex(e, netRxCoords.length))}
                onMouseLeave={() => setNetHoverIdx(null)}
              >
                <defs>
                  <linearGradient id={`net-tx-${uid}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--metric-net-up)" stopOpacity="0.24" />
                    <stop offset="100%" stopColor="var(--metric-net-up)" stopOpacity="0.01" />
                  </linearGradient>
                  <linearGradient id={`net-rx-${uid}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--metric-net-down)" stopOpacity="0.24" />
                    <stop offset="100%" stopColor="var(--metric-net-down)" stopOpacity="0.01" />
                  </linearGradient>
                </defs>
                <path d={netRxArea} fill={`url(#net-rx-${uid})`} />
                <path d={netTxArea} fill={`url(#net-tx-${uid})`} />
                <path
                  d={netRxLine}
                  fill="none"
                  stroke="var(--metric-net-down)"
                  strokeWidth="1.55"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d={netTxLine}
                  fill="none"
                  stroke="var(--metric-net-up)"
                  strokeWidth="1.55"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {activeNetRx && activeNetTx && (
                  <>
                    <line
                      x1={activeNetRx.x}
                      y1={0}
                      x2={activeNetRx.x}
                      y2={netChartH}
                      stroke="var(--line-strong)"
                      strokeDasharray="2 2"
                      strokeWidth="1"
                    />
                    <circle
                      cx={activeNetRx.x}
                      cy={activeNetRx.y}
                      r="3"
                      fill="var(--metric-net-down)"
                      stroke="var(--surface-3)"
                      strokeWidth="1.4"
                    />
                    <circle
                      cx={activeNetTx.x}
                      cy={activeNetTx.y}
                      r="3"
                      fill="var(--metric-net-up)"
                      stroke="var(--surface-3)"
                      strokeWidth="1.4"
                    />
                  </>
                )}
              </svg>
            ) : (
              <div className="arc-shimmer-track flex h-[46px] items-center justify-center text-xs text-subtle-foreground">
                正在采集网络流量...
              </div>
            )}
          </div>

          {snap && (
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs text-subtle-foreground tabular-nums">
              <span className="whitespace-nowrap">
                累计 <span className="text-metric-net-up">↑</span> {fmtBytes(snap.netTxTotalBytes)}
              </span>
              <span className="whitespace-nowrap">
                <span className="text-metric-net-down">↓</span> {fmtBytes(snap.netRxTotalBytes)}
              </span>
            </div>
          )}
        </section>

        {/* 5. 磁盘：精简高密度条 + 伪文件系统分组折叠 + 滑过展开精确容量详情 */}
        <section className={cn(MONITOR_CARD_CLS, 'space-y-2')}>
          <div className="flex items-center justify-between gap-2 tabular-nums">
            <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
              <SectionIcon colorVar="var(--metric-disk)">
                <HardDrive className="size-3.5" />
              </SectionIcon>
              <span>磁盘</span>
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              {snap
                ? `${fmtBytesCompact(snap.diskUsedBytes)} / ${fmtBytesCompact(snap.diskTotalBytes)}`
                : '--'}
            </span>
          </div>

          {snap && ((snap.diskReadBps ?? 0) > 0 || (snap.diskWriteBps ?? 0) > 0) && (
            <div className="grid grid-cols-2 gap-1.5 font-mono text-xs tabular-nums">
              <span className="inline-flex items-center justify-between gap-1 rounded-md bg-surface-1/85 px-2 py-1 text-muted-foreground dark:bg-surface-1/75">
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  <span className="size-1.5 shrink-0 rounded-full bg-metric-disk" />
                  <span>读取</span>
                </span>
                <span className="whitespace-nowrap font-medium text-foreground">
                  {fmtSpeed(snap.diskReadBps ?? 0)}
                </span>
              </span>
              <span className="inline-flex items-center justify-between gap-1 rounded-md bg-surface-1/85 px-2 py-1 text-muted-foreground dark:bg-surface-1/75">
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  <span className="size-1.5 shrink-0 rounded-full bg-metric-proc" />
                  <span>写入</span>
                </span>
                <span className="whitespace-nowrap font-medium text-foreground">
                  {fmtSpeed(snap.diskWriteBps ?? 0)}
                </span>
              </span>
            </div>
          )}

          {snap && primaryDisks.length > 0 ? (
            <div className="space-y-1.5" onMouseLeave={() => setDiskHoverMount(null)}>
              {primaryDisks.map((d) => {
                const pct = Math.min(100, Math.max(0, d.percent))
                const freeBytes = Math.max(0, d.totalBytes - d.usedBytes)
                const hovered = diskHoverMount === d.mountPoint
                const pctTextClass =
                  pct >= 90
                    ? 'font-semibold text-danger'
                    : pct >= 70
                      ? 'font-medium text-warning'
                      : pct > 0
                        ? 'font-medium text-foreground/85'
                        : 'text-muted-foreground'
                return (
                  <div
                    key={d.mountPoint}
                    onMouseEnter={() => setDiskHoverMount(d.mountPoint)}
                    className={cn(
                      'space-y-1 rounded-md px-1.5 py-1 tabular-nums transition-colors duration-150',
                      hovered ? 'bg-hover' : ''
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-mono text-foreground" title={d.mountPoint}>
                        {d.mountPoint}
                      </span>
                      <span className={cn('shrink-0 font-mono', pctTextClass)}>
                        {pct.toFixed(1)}%
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-meter-track">
                      <div
                        className={cn(
                          'h-full rounded-full transition-[width] duration-300 ease-[var(--ease-spring)]',
                          pct >= 90
                            ? 'bg-danger'
                            : pct >= 70
                              ? 'bg-warning'
                              : 'bg-gradient-to-r from-metric-disk/85 to-metric-disk'
                        )}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="arc-collapsible" data-open={hovered ? 'true' : 'false'}>
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 pt-0.5 font-mono text-[11px] text-muted-foreground">
                          <span className="whitespace-nowrap">已用 {fmtBytes(d.usedBytes)}</span>
                          <span className="whitespace-nowrap">可用 {fmtBytes(freeBytes)}</span>
                          <span className="whitespace-nowrap">共 {fmtBytes(d.totalBytes)}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}

              {virtualDisks.length > 0 && (
                <div className="pt-0.5">
                  <button
                    type="button"
                    onClick={() => setVirtualDisksExpanded((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-subtle-foreground transition-colors hover:bg-hover hover:text-muted-foreground"
                  >
                    <ChevronRight
                      className={cn(
                        'size-3 transition-transform duration-160 ease-[var(--ease-spring)]',
                        virtualDisksExpanded && 'rotate-90'
                      )}
                    />
                    <span>系统虚拟挂载 ({virtualDisks.length})</span>
                  </button>
                  <div className="arc-collapsible" data-open={virtualDisksExpanded ? 'true' : 'false'}>
                    <div>
                      <div className="mt-1 space-y-1 pl-1">
                        {virtualDisks.map((d) => {
                          const pct = Math.min(100, Math.max(0, d.percent))
                          return (
                            <div
                              key={d.mountPoint}
                              title={`${d.mountPoint} · ${fmtBytes(d.usedBytes)} / ${fmtBytes(d.totalBytes)}`}
                              className="flex items-center justify-between gap-2 rounded-sm px-1.5 py-0.5 font-mono text-[11px] text-subtle-foreground tabular-nums hover:bg-hover"
                            >
                              <span className="truncate">{d.mountPoint}</span>
                              <span className="shrink-0">{pct.toFixed(1)}%</span>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="text-xs text-subtle-foreground">等待磁盘采样...</div>
          )}
        </section>

        {/* 5.5 GPU / 华为昇腾 NPU 加速卡监控（按需探测到时自动展现） */}
        {snap?.gpus && snap.gpus.length > 0 && (
          <section className={cn(MONITOR_CARD_CLS, 'space-y-2')}>
            <div className="flex items-center justify-between text-sm font-medium text-foreground">
              <span className="inline-flex items-center gap-1.5">
                <SectionIcon colorVar="var(--metric-mem)">
                  <Cpu className="size-3.5" />
                </SectionIcon>
                <span>GPU / NPU</span>
              </span>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {snap.gpus.length} 卡
              </span>
            </div>
            <div className="space-y-2">
              {snap.gpus.map((gpu, idx) => {
                const memPct = gpu.memTotalMB > 0 ? (gpu.memUsedMB / gpu.memTotalMB) * 100 : 0
                return (
                  <div
                    key={`${gpu.name}-${idx}`}
                    className="space-y-1 rounded-md bg-surface-1/85 px-2 py-1.5 text-xs tabular-nums dark:bg-surface-1/75"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono font-medium text-foreground">
                        {gpu.name}
                      </span>
                      <span className="shrink-0 font-mono text-muted-foreground">
                        {gpu.tempC > 0 ? `${gpu.tempC.toFixed(0)}°C` : ''}
                      </span>
                    </div>
                    <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground">
                      <span>核心 {gpu.utilPct.toFixed(0)}%</span>
                      <span>
                        显存 {(gpu.memUsedMB / 1024).toFixed(1)} /{' '}
                        {(gpu.memTotalMB / 1024).toFixed(1)} GB
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-meter-track">
                      <div
                        className={cn(
                          'h-full rounded-full transition-[width] duration-300',
                          usageBarBgClass(Math.max(gpu.utilPct, memPct), 70, 90, 'bg-metric-mem')
                        )}
                        style={{ width: `${Math.min(100, Math.max(0, gpu.utilPct))}%` }}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {/* 6. 热门进程：丝滑折叠 + 背景热力占比条 + 滑过底部呈现完整命令/PID/快捷操作 */}
        <section className={cn(MONITOR_CARD_CLS, 'space-y-2')}>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setProcsExpanded((v) => !v)}
              className="inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-foreground transition-colors hover:text-foreground/85"
            >
              <SectionIcon colorVar="var(--metric-proc)">
                <Activity className="size-3.5" />
              </SectionIcon>
              <span>热门进程</span>
              <ChevronRight
                className={cn(
                  'size-3.5 shrink-0 text-muted-foreground transition-transform duration-180 ease-[var(--ease-spring)]',
                  procsExpanded && 'rotate-90'
                )}
              />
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

          <div className="arc-collapsible" data-open={procsExpanded ? 'true' : 'false'}>
            <div>
              {sortedProcs.length > 0 ? (
                <div className="space-y-0.5 text-xs tabular-nums" onMouseLeave={() => setProcHover(null)}>
                  {sortedProcs.map((proc) => {
                    const metricVal = procSortBy === 'cpu' ? proc.cpuPercent : proc.memPercent
                    const barWidth = Math.min(100, Math.max(0, metricVal))
                    const visualBarWidth = metricVal > 0 ? Math.max(4, barWidth) : 0
                    const isHovered = procHover?.pid === proc.pid
                    const dotClass =
                      metricVal >= 75
                        ? 'bg-danger'
                        : metricVal >= 35
                          ? 'bg-warning'
                          : procSortBy === 'cpu'
                            ? 'bg-metric-cpu/75'
                            : 'bg-metric-mem/75'
                    return (
                      <div
                        key={`${proc.pid}-${proc.command}`}
                        onMouseEnter={() => setProcHover(proc)}
                        className="group relative flex items-center gap-1.5 overflow-hidden rounded-md px-1.5 py-1 transition-colors duration-150 hover:bg-hover"
                      >
                        {/* 柔和占比热力底条 */}
                        <div
                          aria-hidden="true"
                          style={{ width: `${visualBarWidth}%` }}
                          className={cn(
                            'pointer-events-none absolute inset-y-0 left-0 rounded-md transition-[width] duration-300 ease-[var(--ease-spring)]',
                            metricVal >= 75
                              ? 'bg-danger/16'
                              : metricVal >= 35
                                ? 'bg-warning/14'
                                : procSortBy === 'cpu'
                                  ? 'bg-metric-cpu/14'
                                  : 'bg-metric-mem/14'
                          )}
                        />
                        <span className={cn('relative size-1.5 shrink-0 rounded-full', dotClass)} />
                        <span className="relative min-w-0 flex-1 truncate font-mono text-foreground">
                          {proc.command}
                        </span>
                        <span
                          className={cn(
                            'relative w-11 shrink-0 text-right font-mono transition-opacity duration-120 group-focus-within:pointer-events-none group-focus-within:opacity-0',
                            isHovered ? 'opacity-0 pointer-events-none' : 'opacity-100',
                            proc.cpuPercent >= 80
                              ? 'font-semibold text-danger'
                              : proc.cpuPercent >= 40
                                ? 'text-warning'
                                : proc.cpuPercent > 0
                                  ? 'text-metric-cpu/90'
                                  : 'text-subtle-foreground'
                          )}
                        >
                          {proc.cpuPercent.toFixed(1)}%
                        </span>
                        <span
                          className={cn(
                            'relative w-10 shrink-0 text-right font-mono transition-opacity duration-120 group-focus-within:pointer-events-none group-focus-within:opacity-0',
                            isHovered ? 'opacity-0 pointer-events-none' : 'opacity-100',
                            proc.memPercent >= 50
                              ? 'text-warning'
                              : proc.memPercent > 0
                                ? 'text-metric-mem/90'
                                : 'text-subtle-foreground'
                          )}
                        >
                          {proc.memPercent.toFixed(1)}%
                        </span>

                        {/* 悬停或键盘聚焦时无抖动浮现的快捷操作 */}
                        <div
                          className={cn(
                            'absolute right-1 flex items-center gap-0.5 transition-[opacity,transform] duration-140 ease-[var(--ease-spring)] group-focus-within:pointer-events-auto group-focus-within:translate-x-0 group-focus-within:opacity-100',
                            isHovered
                              ? 'translate-x-0 opacity-100'
                              : 'pointer-events-none translate-x-1 opacity-0'
                          )}
                        >
                          <button
                            type="button"
                            title={`复制 PID (${proc.pid})`}
                            aria-label={`复制 PID ${proc.pid}`}
                            className="inline-flex size-5 items-center justify-center rounded-sm bg-surface-3/90 text-muted-foreground shadow-xs transition-[color,background-color,transform] duration-120 outline-none active:scale-90 hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/40"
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
                            aria-label={`在终端查看 PID ${proc.pid}`}
                            className="inline-flex size-5 items-center justify-center rounded-sm bg-surface-3/90 text-muted-foreground shadow-xs transition-[color,background-color,transform] duration-120 outline-none active:scale-90 hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/40"
                            onClick={() => inspectProcessInTerminal(proc.pid)}
                          >
                            <Terminal className="size-3" />
                          </button>
                        </div>
                      </div>
                    )
                  })}

                  {/* 悬停进程明细卡片：完整展示被截断的命令、PID 与用户 */}
                  <div className="arc-collapsible" data-open={procHover ? 'true' : 'false'}>
                    <div>
                      {procHover && (
                        <div className="mt-1.5 space-y-1 rounded-md bg-surface-1/85 px-2 py-1.5 dark:bg-surface-1/75">
                          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                            <span>PID {procHover.pid}</span>
                            <span>{procHover.user || 'root'}</span>
                            <span>
                              CPU {procHover.cpuPercent.toFixed(1)}% / 内存{' '}
                              {procHover.memPercent.toFixed(1)}%
                            </span>
                          </div>
                          <div className="break-all font-mono text-xs text-foreground">
                            {procHover.command}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-xs text-subtle-foreground">等待进程采样</div>
              )}
            </div>
          </div>
        </section>
      </div>
      )}
    </div>
  )
}
