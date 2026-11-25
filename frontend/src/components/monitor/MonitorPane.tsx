import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Copy,
  Cpu,
  Globe,
  HardDrive,
  MemoryStick,
  Pause,
  Play,
  RefreshCw,
  Server,
  X
} from 'lucide-react'
import { backendApi } from '@/api/backend'
import { useSessionsStore } from '@/stores/sessionsStore'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

const LED_TOTAL = 24

function ledColor(idx: number, litCount: number): string {
  if (idx >= litCount) return 'var(--secondary)'
  if (idx >= 20) return '#ef4444'
  if (idx >= 15) return '#d97706'
  return 'var(--primary)'
}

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
  const units = ['B', 'KB', 'M', 'G', 'T']
  let val = bytes
  let i = 0
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024
    i++
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`
}

function fmtBytesCompact(bytes: number): string {
  if (!bytes || bytes <= 0) return '0G'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)} T`
  if (gb >= 1) return `${gb.toFixed(1)}G`
  return `${(bytes / (1024 * 1024)).toFixed(0)}M`
}

function fmtSpeed(bps: number): string {
  if (!bps || bps <= 0) return '0 B/s'
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)}MB/s`
  if (bps >= 1024) return `${(bps / 1024).toFixed(1)}KB/s`
  return `${Math.round(bps)}B/s`
}

function fmtUptime(sec: number): string {
  if (!sec || sec <= 0) return '--'
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days} 天`
  if (hours > 0) return `${hours} 小时 ${mins} 分`
  return `${mins} 分钟`
}

export function MonitorPane({
  sessionId,
  hostIp,
  defaultIntervalMs
}: {
  sessionId: string
  hostIp: string
  defaultIntervalMs: number
}) {
  const togglePane = useSessionsStore((s) => s.togglePane)
  const snap = useSessionsStore((s) => s.monitorsBySession[sessionId])
  const paused = useSessionsStore((s) => Boolean(s.monitorPausedBySession[sessionId]))
  const setMonitorSnapshot = useSessionsStore((s) => s.setMonitorSnapshot)
  const setMonitorPaused = useSessionsStore((s) => s.setMonitorPaused)

  const [intervalMs, setIntervalMs] = useState(defaultIntervalMs || 2000)
  const [refreshing, setRefreshing] = useState(false)
  const [monitorError, setMonitorError] = useState<string | null>(null)
  const [cpuHistory, setCpuHistory] = useState<number[]>([])
  const [netTxHistory, setNetTxHistory] = useState<number[]>([])
  const [netRxHistory, setNetRxHistory] = useState<number[]>([])

  useEffect(() => {
    let active = true
    setMonitorError(null)
    void backendApi
      .startMonitor(sessionId, intervalMs)
      .then(() => backendApi.getMonitorSnapshot(sessionId))
      .then((first) => {
        if (!active) return
        setMonitorError(null)
        setMonitorSnapshot(sessionId, first)
      })
      .catch((err) => {
        if (!active) return
        setMonitorError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      active = false
      if (useSessionsStore.getState().sessions.some((s) => s.sessionId === sessionId)) {
        void backendApi.stopMonitor(sessionId).catch(() => {})
      }
    }
  }, [sessionId])

  useEffect(() => {
    if (!snap) return
    setMonitorError(null)
    setCpuHistory((h) => [...h.slice(-23), snap.cpuTotalPercent])
    setNetTxHistory((h) => [...h.slice(-23), snap.netTxBytesPerSec])
    setNetRxHistory((h) => [...h.slice(-23), snap.netRxBytesPerSec])
  }, [snap])

  const cpuSparkPoints = useMemo(() => buildSparkPoints(cpuHistory, 132, 24, 100), [cpuHistory])
  const netPeak = Math.max(1024, ...netTxHistory, ...netRxHistory)
  const netTxPoints = useMemo(
    () => buildSparkPoints(netTxHistory, 132, 24, netPeak),
    [netTxHistory, netPeak]
  )
  const netRxPoints = useMemo(
    () => buildSparkPoints(netRxHistory, 132, 24, netPeak),
    [netRxHistory, netPeak]
  )

  const memDonut = useMemo(() => {
    const r = 24
    const c = 2 * Math.PI * r
    if (!snap || snap.memTotalBytes <= 0) {
      return { c, usedLen: 0, cachedLen: 0, freeLen: c, cachedOffset: 0, freeOffset: 0 }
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
      freeOffset: -(usedLen + cachedLen)
    }
  }, [snap])

  const refreshOnce = async () => {
    setRefreshing(true)
    try {
      const s = await backendApi.getMonitorSnapshot(sessionId)
      setMonitorError(null)
      setMonitorSnapshot(sessionId, s)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setMonitorError(msg)
      toast.error(msg)
    } finally {
      setRefreshing(false)
    }
  }

  const togglePause = async () => {
    const next = !paused
    setMonitorPaused(sessionId, next)
    if (next) await backendApi.stopMonitor(sessionId)
    else await backendApi.startMonitor(sessionId, intervalMs)
  }

  const handleIntervalChange = async (val: string) => {
    const ms = Number(val) || 2000
    setIntervalMs(ms)
    if (!paused) await backendApi.startMonitor(sessionId, ms)
  }

  const displayIp = snap?.ip || hostIp

  return (
    <div className="flex h-full w-full flex-col border-l bg-background/95 overflow-hidden">
      <div className="flex h-8 shrink-0 items-center justify-between border-b bg-background px-2">
        <div className="inline-flex h-6 items-center gap-2 rounded border border-primary/40 bg-card px-2.5 text-xs font-medium">
          <span>监控</span>
          <button
            type="button"
            title="收起监控栏"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => togglePane(sessionId, 'showMonitor')}
          >
            <X className="size-3" />
          </button>
        </div>

        <div className="flex items-center gap-1">
          <Select value={String(intervalMs)} onValueChange={(v) => void handleIntervalChange(v)}>
            <SelectTrigger size="sm" className="h-6 w-14 px-1.5 text-[11px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="1000">1s</SelectItem>
              <SelectItem value="2000">2s</SelectItem>
              <SelectItem value="5000">5s</SelectItem>
            </SelectContent>
          </Select>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-xs" onClick={() => void togglePause()}>
                {paused ? <Play /> : <Pause />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{paused ? '恢复采集' : '暂停采集'}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-xs" onClick={() => void refreshOnce()}>
                <RefreshCw className={cn(refreshing && 'animate-spin')} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>立即刷新</TooltipContent>
          </Tooltip>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-2">
        {monitorError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive break-all">
            采集异常：{monitorError}
          </div>
        )}
        {/* 1. System Card */}
        <div className="rounded-lg border border-border/80 bg-card/80 p-2.5 shadow-[var(--shadow-card)] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <Server className="size-3.5 text-primary" />
              <span>系统</span>
            </span>
            <Badge variant="secondary" className="gap-1.5 rounded px-2 py-0.5 font-mono text-[11px]">
              <span className="tabular-nums">{displayIp}</span>
              <button
                type="button"
                title="复制 IP"
                className="text-muted-foreground hover:text-primary"
                onClick={() => {
                  void navigator.clipboard.writeText(displayIp)
                  toast.success(`已复制 ${displayIp}`)
                }}
              >
                <Copy className="size-3" />
              </button>
            </Badge>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <Badge variant="outline" className="rounded px-2 py-0.5 text-[11px]">
              {snap?.osName || 'Linux'}
            </Badge>
            {snap?.osVersion && (
              <Badge variant="outline" className="rounded px-2 py-0.5 text-[11px]">
                {snap.osVersion}
              </Badge>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
            <span>
              <span className="text-muted-foreground mr-1">时区</span>
              {snap?.timezone || '--'}
            </span>
            <span>
              <span className="text-muted-foreground mr-1">运行时间</span>
              {fmtUptime(snap?.uptimeSeconds ?? 0)}
            </span>
          </div>
        </div>

        {/* 2. CPU Card */}
        <div className="rounded-lg border border-border/80 bg-card/80 p-2.5 shadow-[var(--shadow-card)] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <Cpu className="size-3.5 text-primary" />
              <span>CPU</span>
              <span className="text-[var(--status-success-fg)] tabular-nums">
                {snap ? `${snap.cpuTotalPercent.toFixed(1)}%` : '--'}
              </span>
            </span>
            {cpuSparkPoints && (
              <svg
                className="h-6 w-32 rounded border bg-background/70"
                viewBox="0 0 132 24"
              >
                <polyline fill="none" stroke="#3fb950" strokeWidth="1.5" points={cpuSparkPoints} />
              </svg>
            )}
          </div>

          {snap && snap.cpuCores.length > 0 ? (
            <div className="max-h-44 overflow-y-auto space-y-1 pr-0.5">
              {snap.cpuCores.map((pct, idx) => {
                const lit = Math.round((pct / 100) * LED_TOTAL)
                return (
                  <div key={idx} className="flex items-center gap-1.5 text-[11px] tabular-nums">
                    <span className="w-4 text-right text-muted-foreground">{idx}</span>
                    <div className="grid flex-1 grid-cols-24 gap-0.5 h-2.5">
                      {Array.from({ length: LED_TOTAL }, (_, tick) => (
                        <span
                          key={tick}
                          className="block rounded-[1px]"
                          style={{ backgroundColor: ledColor(tick, lit) }}
                        />
                      ))}
                    </div>
                    <span className="w-10 text-right text-foreground/90">{pct.toFixed(1)}%</span>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="text-[11px] text-muted-foreground">等待 CPU 采样...</div>
          )}
        </div>

        {/* 3. Memory Card */}
        <div className="rounded-lg border border-border/80 bg-card/80 p-2.5 shadow-[var(--shadow-card)] space-y-2">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <MemoryStick className="size-3.5 text-primary" />
              <span>内存</span>
            </span>
            <Badge variant="secondary" className="rounded px-2 py-0.5 text-[11px] tabular-nums">
              {snap ? fmtBytesCompact(snap.memTotalBytes) : '--'}
            </Badge>
          </div>

          <div className="flex items-center gap-3">
            <svg className="size-14 shrink-0" viewBox="0 0 64 64">
              <circle cx="32" cy="32" r="24" fill="none" stroke="var(--secondary)" strokeWidth="7" />
              <circle
                cx="32"
                cy="32"
                r="24"
                fill="none"
                stroke="#3fb950"
                strokeWidth="7"
                strokeDasharray={`${memDonut.freeLen} ${memDonut.c}`}
                strokeDashoffset={memDonut.freeOffset}
                transform="rotate(-90 32 32)"
              />
              <circle
                cx="32"
                cy="32"
                r="24"
                fill="none"
                stroke="#58a6ff"
                strokeWidth="7"
                strokeDasharray={`${memDonut.cachedLen} ${memDonut.c}`}
                strokeDashoffset={memDonut.cachedOffset}
                transform="rotate(-90 32 32)"
              />
              <circle
                cx="32"
                cy="32"
                r="24"
                fill="none"
                stroke="#f85149"
                strokeWidth="7"
                strokeDasharray={`${memDonut.usedLen} ${memDonut.c}`}
                strokeDashoffset="0"
                transform="rotate(-90 32 32)"
              />
            </svg>

            <div className="grid flex-1 grid-cols-3 gap-1.5 tabular-nums">
              <div>
                <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <span className="size-1.5 rounded-full bg-rose-500" />
                  已用
                </div>
                <div className="text-xs font-semibold mt-0.5">
                  {snap ? fmtBytesCompact(snap.memUsedBytes) : '--'}
                </div>
              </div>
              <div>
                <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <span className="size-1.5 rounded-full bg-sky-400" />
                  缓存
                </div>
                <div className="text-xs font-semibold mt-0.5">
                  {snap ? fmtBytesCompact(snap.memCachedBytes) : '--'}
                </div>
              </div>
              <div>
                <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <span className="size-1.5 rounded-full bg-emerald-400" />
                  空闲
                </div>
                <div className="text-xs font-semibold mt-0.5">
                  {snap ? fmtBytesCompact(snap.memFreeBytes) : '--'}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 4. Network Card */}
        <div className="rounded-lg border border-border/80 bg-card/80 p-2.5 shadow-[var(--shadow-card)] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <Globe className="size-3.5 text-primary" />
              <span>网络</span>
            </span>
            {netRxPoints && (
              <svg
                className="h-6 w-32 rounded border bg-background/70"
                viewBox="0 0 132 24"
              >
                <polyline fill="none" stroke="#3fb950" strokeWidth="1.4" points={netTxPoints} />
                <polyline fill="none" stroke="#58a6ff" strokeWidth="1.4" points={netRxPoints} />
              </svg>
            )}
          </div>

          <div className="space-y-1 text-[11.5px] tabular-nums">
            <div className="grid grid-cols-3 text-[10.5px] text-muted-foreground">
              <span />
              <span>速度</span>
              <span>已用流量</span>
            </div>
            <div className="grid grid-cols-3 items-center">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span className="size-1.5 rounded-full bg-emerald-400" />
                上传
              </span>
              <span>{snap ? fmtSpeed(snap.netTxBytesPerSec) : '--'}</span>
              <span>{snap ? fmtBytes(snap.netTxTotalBytes) : '--'}</span>
            </div>
            <div className="grid grid-cols-3 items-center">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span className="size-1.5 rounded-full bg-sky-400" />
                下载
              </span>
              <span>{snap ? fmtSpeed(snap.netRxBytesPerSec) : '--'}</span>
              <span>{snap ? fmtBytes(snap.netRxTotalBytes) : '--'}</span>
            </div>
          </div>
        </div>

        {/* 5. Disk Card */}
        <div className="rounded-lg border border-border/80 bg-card/80 p-2.5 shadow-[var(--shadow-card)] space-y-2">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <HardDrive className="size-3.5 text-primary" />
              <span>磁盘</span>
            </span>
            <Badge variant="secondary" className="rounded px-2 py-0.5 text-[11px] tabular-nums">
              {snap
                ? `${fmtBytesCompact(snap.diskUsedBytes)} / ${fmtBytesCompact(snap.diskTotalBytes)}`
                : '--'}
            </Badge>
          </div>

          {snap && snap.disks.length > 0 && (
            <div className="space-y-2">
              {snap.disks.map((d) => (
                <div key={d.mountPoint} className="space-y-1 tabular-nums">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-mono text-foreground/90 truncate">{d.mountPoint}</span>
                    <span className="text-muted-foreground">
                      {fmtBytesCompact(d.usedBytes)} / {fmtBytesCompact(d.totalBytes)} (
                      {d.percent.toFixed(1)}%)
                    </span>
                  </div>
                  <Progress value={Math.min(100, d.percent)} className="h-1.5" />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
