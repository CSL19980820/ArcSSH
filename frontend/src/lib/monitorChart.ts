import type { MonitorSnapshot } from '@/types/arcssh'
import type { TelemetryHistory } from '@/stores/telemetryStore'

export type MonitorFrame = {
  at: number
  interval: number
  network?: string
  txTotal?: number
  rxTotal?: number
}
export type ChartPoint = { x: number; y: number; value: number }
type Tick = { x: number; index: number; gapMs: number; frame: MonitorFrame }

function rate(value: number, unavailable?: boolean) {
  return !unavailable && Number.isFinite(value) && value >= 0 ? value : null
}

export function readMonitorMetrics(snap: MonitorSnapshot & { streamed?: boolean }) {
  const cpu = rate(snap.cpuTotalPercent, snap.cpuUnavailable)
  const mem = snap.memTotalBytes > 0 ? rate(100 * snap.memUsedBytes / snap.memTotalBytes) : null
  const noTotals = snap.networkTotalsUnavailable || (snap.streamed && /windows/i.test(snap.osName))
  return {
    cpu: cpu === null ? null : Math.min(100, cpu),
    mem: mem === null ? null : Math.min(100, mem),
    netTx: rate(snap.netTxBytesPerSec, snap.netTxUnavailable),
    netRx: rate(snap.netRxBytesPerSec, snap.netRxUnavailable),
    txTotal: noTotals ? undefined : snap.netTxTotalBytes,
    rxTotal: noTotals ? undefined : snap.netRxTotalBytes
  }
}

function timeline(frames: MonitorFrame[], width: number) {
  const ticks: Tick[] = []
  let elapsed = 0
  frames.forEach((frame, index) => {
    if (index) {
      const prev = frames[index - 1]
      const delta = frame.at - prev.at
      // 流式采样沿用后端的 4 秒断点，慢轮询按各段实际周期放宽。
      const threshold = 4 * Math.max(frame.interval, prev.interval)
      if (delta > threshold) {
        // 压缩长时间离线的空白，保留两侧趋势和实际间隔。
        ticks.push({ x: elapsed + threshold / 2, index, gapMs: delta, frame })
      }
      elapsed += Math.min(delta, threshold)
    }
    ticks.push({ x: elapsed, index, gapMs: 0, frame })
  })
  for (const tick of ticks) tick.x = 3 + (width - 6) * (elapsed ? tick.x / elapsed : 1)
  return ticks
}

function buildSeries(ticks: Tick[], values: (number | null)[], height: number, peak: number, network = false) {
  const points: (ChartPoint | null)[] = []
  const singles: ChartPoint[] = []
  let line = '', area = '', segment = ''
  let first: ChartPoint | null = null, prev: ChartPoint | null = null
  function finish() {
    if (first && prev) {
      if (first === prev) singles.push(first)
      else {
        line += segment
        area += segment + ' L ' + prev.x.toFixed(1) + ',' + height + ' L ' + first.x.toFixed(1) + ',' + height + ' Z'
      }
    }
    first = prev = null
  }
  for (const [i, tick] of ticks.entries()) {
    const value = tick.gapMs ? null : values[tick.index]
    if (value == null || (network && tick.frame.network !== ticks[i - 1]?.frame.network)) finish()
    if (value == null) {
      points.push(null)
      continue
    }
    const point = { x: tick.x, y: height - 4 - value / peak * (height - 8), value }
    points.push(point)
    const xy = point.x.toFixed(1) + ',' + point.y.toFixed(1)
    if (prev) {
      const cx = ((prev.x + point.x) / 2).toFixed(1)
      segment += ' C ' + cx + ',' + prev.y.toFixed(1) + ' ' + cx + ',' + point.y.toFixed(1) + ' ' + xy
    } else {
      first = point
      segment = 'M ' + xy
    }
    prev = point
  }
  finish()
  return { points, singles, line, area }
}

export function buildMonitorCharts(history: TelemetryHistory | undefined, width: number, cpuHeight: number, netHeight: number) {
  const ticks = timeline(history?.frames ?? [], width)
  const tx = history?.netTx ?? []
  const rx = history?.netRx ?? []
  let netPeak: number | null = null
  for (const series of [tx, rx]) {
    for (const value of series) if (value !== null && (netPeak === null || value > netPeak)) netPeak = value
  }
  const scale = Math.max(1, netPeak ?? 0)
  return {
    ticks, netPeak,
    cpu: buildSeries(ticks, history?.cpu ?? [], cpuHeight, 100),
    tx: buildSeries(ticks, tx, netHeight, scale, true),
    rx: buildSeries(ticks, rx, netHeight, scale, true)
  }
}

export function nearestTick(ticks: Tick[], x: number) {
  if (!ticks.length) return null
  for (let i = 1; i < ticks.length; i++) {
    if (x < (ticks[i - 1].x + ticks[i].x) / 2) return i - 1
  }
  return ticks.length - 1
}

export function tickLabel(tick: Tick) {
  if (!tick.gapMs) return new Date(tick.frame.at).toTimeString().slice(0, 8)
  const seconds = Math.round(tick.gapMs / 1000)
  const mins = Math.floor(seconds / 60)
  return '间隔 ' + (mins ? mins + '分' : '') + (seconds % 60 ? seconds % 60 + '秒' : '')
}
