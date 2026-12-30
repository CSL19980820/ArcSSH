import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { createPortal } from 'react-dom'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  Activity,
  BookMarked,
  Check,
  Columns2,
  Cpu,
  FileCode2,
  FolderOpen,
  HardDrive,
  Layers,
  List,
  MemoryStick,
  Palette,
  PanelBottom,
  PanelLeft,
  Radio,
  RefreshCw,
  Save,
  ScrollText,
  Terminal,
  Trash2,
  Wifi,
  X
} from '@/components/icons'
import { formatShortcutDisplay, resolveKeybindings } from '@/lib/keybindings'
import { useI18n } from '@/lib/i18n'
import { readMonitorMetrics } from '@/lib/monitorChart'
import { isLegacyNonUtf8Encoding } from '@/lib/inputCompat'
import { copyTextCrossPlatform } from '@/lib/platform'
import { probeTerminalIdleState, sendInputToTerminal } from '@/lib/terminalRegistry'
import {
  addTempHighlightRule,
  clearTempHighlightRules,
  getTempHighlightRules,
  makeTempHighlightScope,
  removeTempHighlightRule,
  subscribeTempHighlights,
  type HighlightColorKey
} from '@/lib/terminalHighlighter'
import { formatHostAddress } from '@/lib/hostAddress'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, resolveShellSeedCwd, useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import {
  getTerminalDimensions,
  OPEN_MUX_MODAL_EVENT,
  OPEN_SESSION_LOGS_EVENT,
  subscribeTerminalDimensions
} from '@/components/terminal/TerminalShellInstance'
import { SnippetsPopover } from '@/components/terminal/SnippetsPopover'
import {
  clearBroadcastProdConfirmations,
  collectBroadcastProductionTargets,
  markBroadcastProdPanesConfirmed,
  type BroadcastProdTarget
} from '@/components/workspace/BroadcastBar'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

export interface TerminalStatusBarProps {
  sessionId: string
  shellId: string
  tabId: string
  showFiles: boolean
  showEditor: boolean
  hasEditorTabs: boolean
  showMonitor: boolean
  dockMode: 'left' | 'bottom'
  onToggleFiles: () => void
  onToggleEditor: () => void
  onToggleMonitor: () => void
  onToggleDock: () => void
}

function formatCompactRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0B'
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)}B`
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(bytesPerSec >= 10240 ? 0 : 1)}K`
  if (bytesPerSec < 1024 * 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)}M`
  return `${(bytesPerSec / (1024 * 1024 * 1024)).toFixed(1)}G`
}

function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0B'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)}T`
  if (gb >= 1) return `${gb.toFixed(1)}G`
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${mb.toFixed(0)}M`
  return `${Math.round(bytes / 1024)}K`
}

function formatUptimeShort(sec: number): string {
  if (!sec || sec <= 0) return '--'
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days}天${hours}时`
  if (hours > 0) return `${hours}时${mins}分`
  return `${mins}分`
}

function getLevelColorClass(value: number, warnAt: number, dangerAt: number): string {
  if (value >= dangerAt) return 'text-danger font-semibold'
  if (value >= warnAt) return 'text-warning font-medium'
  return 'text-foreground'
}

type MeterTone = 'cpu' | 'mem' | 'disk'

function getMeterFillClass(pct: number, tone: MeterTone = 'cpu'): string {
  if (pct >= 90) return 'bg-danger'
  if (pct >= 70) return 'bg-warning'
  if (tone === 'mem') return 'bg-metric-mem'
  if (tone === 'disk') return 'bg-metric-disk'
  return 'bg-metric-cpu'
}

function withShortcutTitle(label: string, binding: string | undefined): string {
  if (!binding) return label
  const formatted = formatShortcutDisplay(binding)
  return formatted && formatted !== '未绑定' ? `${label} (${formatted})` : label
}

/**
 * 语义微进度条（正常态跟随所属资源色，70-90% 警告，>90% 危险，合成层 scaleX 零回流）。
 */
const MicroMeterBar = React.memo(function MicroMeterBar({
  percent,
  widthClass = 'w-9',
  tone = 'cpu'
}: {
  percent: number
  widthClass?: string
  tone?: MeterTone
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0))
  const scale = clamped > 0 ? Math.max(0.06, clamped / 100) : 0
  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative inline-flex h-[3px] shrink-0 overflow-hidden rounded-full bg-meter-track',
        widthClass
      )}
    >
      <span
        className={cn(
          'h-full w-full origin-left rounded-full transition-[transform,background-color] duration-300 ease-[var(--ease-spring)]',
          getMeterFillClass(clamped, tone)
        )}
        style={{ transform: `scaleX(${scale})` }}
      />
    </span>
  )
})

/**
 * 独立高频微监控速览：独自按 sessionId 订阅遥测数据，监控每 2s 刷新零扩散至状态条其他区域。
 */
const TEMP_HIGHLIGHT_COLORS: ReadonlyArray<{ key: HighlightColorKey; label: string; dot: string }> = [
  { key: 'amber', label: '琥珀', dot: 'bg-warning' },
  { key: 'red', label: '红', dot: 'bg-danger' },
  { key: 'green', label: '绿', dot: 'bg-success' },
  { key: 'blue', label: '蓝', dot: 'bg-primary' },
  { key: 'cyan', label: '青', dot: 'bg-cyan-600 dark:bg-cyan-400' },
  { key: 'purple', label: '紫', dot: 'bg-env-purple' }
]

const StatusBarTempHighlight = React.memo(function StatusBarTempHighlight({
  hostId,
  sessionId
}: {
  hostId?: string
  sessionId: string
}) {
  const scopeKey = useMemo(() => makeTempHighlightScope(hostId, sessionId), [hostId, sessionId])
  const [open, setOpen] = useState(false)
  const [pattern, setPattern] = useState('')
  const [isRegex, setIsRegex] = useState(false)
  const [color, setColor] = useState<HighlightColorKey>('amber')
  const [errorText, setErrorText] = useState('')
  const [version, setVersion] = useState(0)

  useEffect(() => {
    return subscribeTempHighlights((changed) => {
      if (changed === scopeKey) setVersion((v) => v + 1)
    })
  }, [scopeKey])

  const rules = useMemo(() => {
    void version
    return getTempHighlightRules(scopeKey)
  }, [scopeKey, version])

  const handleAdd = () => {
    if (!pattern.trim()) return
    const res = addTempHighlightRule(scopeKey, pattern, color, isRegex)
    if (!res.ok) {
      setErrorText(res.error)
      return
    }
    setPattern('')
    setErrorText('')
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setErrorText('')
        setOpen(next)
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="当前主机临时高亮"
              className={cn('size-[22px]', rules.length > 0 && 'text-warning')}
            >
              <Palette className="size-3.5" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>临时关键词高亮（支持正则与视口即时标亮）</TooltipContent>
      </Tooltip>

      <PopoverContent
        align="end"
        side="top"
        collisionPadding={10}
        className="w-72 max-w-[calc(100vw-20px)] rounded-xl p-3 text-sm text-foreground"
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">
            临时高亮规则 {rules.length > 0 ? `(${rules.length})` : ''}
          </span>
          <div className="flex items-center gap-1">
            {rules.length > 0 && (
              <button
                type="button"
                onClick={() => clearTempHighlightRules(scopeKey)}
                className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-hover hover:text-danger"
              >
                清空
              </button>
            )}
            <button
              type="button"
              aria-label="关闭"
              title="关闭"
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-muted-foreground hover:bg-hover hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex gap-1.5">
            <input
              type="text"
              autoFocus
              value={pattern}
              onChange={(e) => {
                setPattern(e.target.value)
                if (errorText) setErrorText('')
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleAdd()
              }}
              placeholder={isRegex ? '输入安全正则表达式...' : '输入关键词（如订单号、追踪号）...'}
              className="h-7 min-w-0 flex-1 rounded-md border border-line bg-surface-2 px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
            />
            <Button size="xs" disabled={!pattern.trim()} onClick={handleAdd}>
              添加
            </Button>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {TEMP_HIGHLIGHT_COLORS.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  title={c.label}
                  aria-label={`选择${c.label}色`}
                  onClick={() => setColor(c.key)}
                  className={cn(
                    'size-4 rounded-full transition-transform',
                    c.dot,
                    color === c.key
                      ? 'scale-110 ring-2 ring-foreground ring-offset-1 ring-offset-surface-3'
                      : 'opacity-70 hover:opacity-100'
                  )}
                />
              ))}
            </div>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <Checkbox
                checked={isRegex}
                onCheckedChange={(checked) => setIsRegex(Boolean(checked))}
              />
              <span>正则</span>
            </label>
          </div>

          {errorText && <p className="text-xs text-danger">{errorText}</p>}

          {rules.length > 0 && (
            <div className="max-h-32 space-y-1 overflow-y-auto border-t border-line-subtle pt-2">
              {rules.map((r) => (
                <div
                  key={r.id}
                  className="flex items-center justify-between gap-2 rounded bg-surface-2 px-2 py-1 text-xs"
                >
                  <span className="min-w-0 truncate font-mono text-foreground">{r.name}</span>
                  <button
                    type="button"
                    title="删除规则"
                    aria-label={`删除规则 ${r.name}`}
                    onClick={() => removeTempHighlightRule(scopeKey, r.id)}
                    className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-hover hover:text-danger focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                  >
                    <Trash2 className="size-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
})

const StatusBarMetrics = React.memo(function StatusBarMetrics({
  sessionId,
  showMonitor,
  monitorTitle,
  onToggleMonitor
}: {
  sessionId: string
  showMonitor: boolean
  monitorTitle: string
  onToggleMonitor: () => void
}) {
  const snapshot = useTelemetryStore((s) => s.monitorsBySession[sessionId])
  const [hoverOpen, setHoverOpen] = useState(false)
  const [popoverPos, setPopoverPos] = useState<{ right: number; bottom: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const openTimerRef = useRef<number | null>(null)
  const closeTimerRef = useRef<number | null>(null)

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => clearTimers, [clearTimers])

  const scheduleOpen = useCallback(() => {
    if (!snapshot) return
    clearTimers()
    openTimerRef.current = window.setTimeout(() => {
      const el = triggerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const right = Math.max(10, window.innerWidth - rect.right)
      const bottom = Math.max(32, window.innerHeight - rect.top + 6)
      setPopoverPos({ right, bottom })
      setHoverOpen(true)
    }, 180)
  }, [snapshot, clearTimers])

  const scheduleClose = useCallback(() => {
    clearTimers()
    closeTimerRef.current = window.setTimeout(() => {
      setHoverOpen(false)
    }, 140)
  }, [clearTimers])

  if (!snapshot) return null

  const metrics = readMonitorMetrics(snapshot)
  const cpuPct = metrics.cpu ?? 0
  const memPct = metrics.mem ?? 0
  const upload = metrics.netTx === null ? '--' : formatCompactRate(metrics.netTx)
  const download = metrics.netRx === null ? '--' : formatCompactRate(metrics.netRx)
  const swapPct =
    snapshot.swapTotalBytes > 0
      ? Math.max(0, Math.min(100, (snapshot.swapUsedBytes / snapshot.swapTotalBytes) * 100))
      : 0
  const load1 = Number.isFinite(snapshot.load1) ? snapshot.load1 : 0
  const hasLoad = !snapshot.loadUnavailable && !/windows/i.test(snapshot.osName)
  const coreCount = snapshot.cpuCores?.length ?? 0
  const loadRatio = coreCount ? load1 / coreCount : 0

  const primaryDisk =
    snapshot.disks?.find((d) => d.mountPoint === '/') ??
    (snapshot.disks && snapshot.disks.length > 0
      ? [...snapshot.disks].sort((a, b) => b.percent - a.percent)[0]
      : null)

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          clearTimers()
          setHoverOpen(false)
          onToggleMonitor()
        }}
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        aria-label={monitorTitle}
        className={cn(
          'inline-flex h-5 items-center gap-2 rounded px-1.5 text-[11.5px] leading-none font-mono tabular-nums transition-[background-color,color] duration-150',
          showMonitor
            ? 'bg-selected text-foreground'
            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
        )}
      >
        <span className="inline-flex items-center gap-1.5">
          <span className="font-sans text-[11px] text-subtle-foreground">CPU</span>
          {metrics.cpu !== null && <MicroMeterBar percent={cpuPct} tone="cpu" />}
          <span className={cn('min-w-[2.1em] text-right', getLevelColorClass(cpuPct, 70, 90))}>
            {metrics.cpu === null ? '--' : Math.round(cpuPct) + '%'}
          </span>
        </span>

        <span className="hidden items-center gap-1.5 sm:inline-flex">
          <span className="font-sans text-[11px] text-subtle-foreground">内存</span>
          {metrics.mem !== null && <MicroMeterBar percent={memPct} tone="mem" />}
          <span className={cn('min-w-[2.1em] text-right', getLevelColorClass(memPct, 75, 90))}>
            {metrics.mem === null ? '--' : Math.round(memPct) + '%'}
          </span>
        </span>

        {hasLoad && <span className="hidden items-center gap-1 md:inline-flex">
          <span className="font-sans text-[11px] text-subtle-foreground">负载</span>
          <span className={getLevelColorClass(loadRatio, 0.8, 1.2)}>{load1.toFixed(2)}</span>
        </span>}

        <span className="hidden items-center gap-1.5 text-[11px] text-muted-foreground lg:inline-flex">
          <span>
            <span className="text-metric-net-up">↑</span>
            {upload}
          </span>
          <span>
            <span className="text-metric-net-down">↓</span>
            {download}
          </span>
        </span>
      </button>

      {hoverOpen &&
        popoverPos &&
        createPortal(
          <div
            onMouseEnter={clearTimers}
            onMouseLeave={scheduleClose}
            style={{ right: popoverPos.right, bottom: popoverPos.bottom }}
            data-state="open"
            className="fixed z-50 w-[276px] max-w-[calc(100vw-20px)] rounded-xl border border-line p-3.5 text-sm text-foreground shadow-[var(--shadow-popover)] arc-glass-popover arc-popover-anim"
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Activity className="size-3.5 shrink-0 text-brand" />
                <span className="truncate text-base font-medium text-foreground">
                  {snapshot.osName || 'Linux'}
                  {snapshot.osVersion ? ` ${snapshot.osVersion}` : ''}
                </span>
              </div>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                运行 {formatUptimeShort(snapshot.uptimeSeconds)}
              </span>
            </div>

            <div className="space-y-3 tabular-nums">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-sm">
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <Cpu className="size-3.5 text-metric-cpu" />
                    <span>处理器{snapshot.cpuCores.length ? ` (${coreCount} 核)` : ''}</span>
                  </span>
                  <span className={getLevelColorClass(cpuPct, 70, 90)}>
                    {metrics.cpu === null ? '--' : cpuPct.toFixed(1) + '%'}
                  </span>
                </div>
                {metrics.cpu !== null && <MicroMeterBar percent={cpuPct} widthClass="w-full" tone="cpu" />}
                {hasLoad && <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>平均负载（1/5/15 分钟）</span>
                  <span className="text-foreground">
                    {snapshot.load1.toFixed(2)} / {snapshot.load5.toFixed(2)} /{' '}
                    {snapshot.load15.toFixed(2)}
                  </span>
                </div>}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-sm">
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <MemoryStick className="size-3.5 text-metric-mem" />
                    <span>内存</span>
                  </span>
                  <span className={getLevelColorClass(memPct, 75, 90)}>
                    {metrics.mem === null ? '--' : `${formatBytesShort(snapshot.memUsedBytes)} / ${formatBytesShort(snapshot.memTotalBytes)} (${memPct.toFixed(0)}%)`}
                  </span>
                </div>
                {metrics.mem !== null && <MicroMeterBar percent={memPct} widthClass="w-full" tone="mem" />}
                {snapshot.swapTotalBytes > 0 && (
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>交换分区</span>
                    <span>
                      {formatBytesShort(snapshot.swapUsedBytes)} /{' '}
                      {formatBytesShort(snapshot.swapTotalBytes)} ({swapPct.toFixed(0)}%)
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between text-sm">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <Wifi className="size-3.5 text-metric-net-down" />
                  <span>网络速率</span>
                </span>
                <span className="flex items-center gap-2.5 text-xs text-foreground">
                  <span>
                    <span className="text-metric-net-up">↑</span>{' '}
                    {metrics.netTx === null ? '--' : upload + '/s'}
                  </span>
                  <span>
                    <span className="text-metric-net-down">↓</span>{' '}
                    {metrics.netRx === null ? '--' : download + '/s'}
                  </span>
                </span>
              </div>

              {primaryDisk && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      <HardDrive className="size-3.5 shrink-0 text-metric-disk" />
                      <span className="truncate font-mono text-sm">{primaryDisk.mountPoint}</span>
                    </span>
                    <span
                      className={cn('shrink-0', getLevelColorClass(primaryDisk.percent, 80, 90))}
                    >
                      {formatBytesShort(primaryDisk.usedBytes)} /{' '}
                      {formatBytesShort(primaryDisk.totalBytes)} ({primaryDisk.percent.toFixed(0)}%)
                    </span>
                  </div>
                  <MicroMeterBar percent={primaryDisk.percent} widthClass="w-full" tone="disk" />
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  )
})

const StatusBarDimensions = React.memo(function StatusBarDimensions({
  shellId
}: {
  shellId: string
}) {
  const subscribe = useCallback(
    (cb: () => void) => subscribeTerminalDimensions(shellId, cb),
    [shellId]
  )
  const getSnapshot = useCallback(() => getTerminalDimensions(shellId), [shellId])
  const dims = useSyncExternalStore(subscribe, getSnapshot, () => undefined)

  if (!dims) return null
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="hidden shrink-0 px-1 font-mono text-[11px] leading-none text-subtle-foreground tabular-nums sm:inline">
          {dims.cols}×{dims.rows}
        </span>
      </TooltipTrigger>
      <TooltipContent>终端行列数</TooltipContent>
    </Tooltip>
  )
})

const StatusBarCwd = React.memo(function StatusBarCwd({
  sessionId,
  shellId,
  fallbackCwd
}: {
  sessionId: string
  shellId: string
  fallbackCwd: string
}) {
  const cwdKey = makeShellCwdKey(sessionId, shellId)
  const trackedCwd = useTelemetryStore((s) => s.cwdByShell[cwdKey])
  const [copied, setCopied] = useState(false)

  const displayCwd = trackedCwd || fallbackCwd || ''
  if (!displayCwd) return null

  const handleClick = (e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey) {
      window.dispatchEvent(
        new CustomEvent('arcssh:sftp-reveal', {
          detail: { sessionId, path: displayCwd }
        })
      )
      return
    }
    void copyTextCrossPlatform(displayCwd).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1100)
    })
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={handleClick}
          onDoubleClick={() => {
            window.dispatchEvent(
              new CustomEvent('arcssh:sftp-reveal', {
                detail: { sessionId, path: displayCwd }
              })
            )
          }}
          aria-label={`当前目录 ${displayCwd}`}
          className="hidden h-5 min-w-0 max-w-[220px] shrink items-center gap-1 rounded px-1.5 font-mono text-[11.5px] leading-none text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground sm:inline-flex"
        >
          {copied && <Check className="size-3 shrink-0 text-success" />}
          <span className="truncate">{displayCwd}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{`当前目录：${displayCwd}（单击复制，双击在文件栏定位）`}</TooltipContent>
    </Tooltip>
  )
})

const StatusBarLatency = React.memo(function StatusBarLatency({ hostId }: { hostId: string }) {
  const latencyMs = useHostProbesStore((s) => (hostId ? s.probes[hostId]?.latencyMs : undefined))
  if (typeof latencyMs !== 'number' || latencyMs <= 0) return null
  const rounded = Math.round(latencyMs)
  return (
    <span
      className={cn(
        'shrink-0 font-mono text-[11px] leading-none tabular-nums',
        rounded >= 400
          ? 'text-danger'
          : rounded >= 150
            ? 'text-warning'
            : 'text-success'
      )}
    >
      {rounded}ms
    </span>
  )
})

const StatusBarBroadcastToggle = React.memo(function StatusBarBroadcastToggle({
  tabId,
  shortcutBinding
}: {
  tabId: string
  shortcutBinding?: string
}) {
  const { enabled, mode, targetPaneIds, targetCount, tabPaneCount } = useSessionsStore(
    useShallow((s) => {
      const tab = s.tabs.find((t) => t.tabId === tabId)
      const panes = tab ? collectLeafPanes(tab.root).length : 1
      return {
        enabled: s.broadcast.enabled,
        mode: s.broadcast.mode,
        targetPaneIds: s.broadcast.targetPaneIds,
        targetCount: s.broadcast.targetPaneIds.length,
        tabPaneCount: panes
      }
    })
  )

  const [pendingProdTargets, setPendingProdTargets] = useState<BroadcastProdTarget[] | null>(null)
  const count = mode === 'tab' ? tabPaneCount : targetCount

  const handleClickToggle = () => {
    const sessionsState = useSessionsStore.getState()
    if (enabled) {
      clearBroadcastProdConfirmations()
      sessionsState.setBroadcastEnabled(false)
      return
    }
    const prodTargets = collectBroadcastProductionTargets(tabId, mode, targetPaneIds)
    if (prodTargets.length > 0) {
      setPendingProdTargets(prodTargets)
      return
    }
    sessionsState.setBroadcastEnabled(true)
  }

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            onClick={handleClickToggle}
            aria-label={enabled ? '关闭广播输入' : '开启广播输入'}
            className={cn(
              'hidden h-5 shrink-0 gap-1 rounded px-1.5 text-[11.5px] leading-none whitespace-nowrap sm:inline-flex',
              enabled &&
                'bg-[var(--status-warning-bg)] text-warning hover:bg-[var(--status-warning-bg)] hover:text-warning'
            )}
          >
            <Radio className="size-3" />
            <span>
              {enabled ? (
                <>
                  广播 <span className="font-mono tabular-nums">{count}</span>
                </>
              ) : (
                '广播'
              )}
            </span>
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          {withShortcutTitle(enabled ? '关闭广播输入' : '开启广播输入', shortcutBinding)}
        </TooltipContent>
      </Tooltip>

      <ConfirmDialog
        open={pendingProdTargets !== null}
        onOpenChange={(open) => {
          if (!open) setPendingProdTargets(null)
        }}
        tone="danger"
        title="确认对生产主机开启广播输入"
        description={
          pendingProdTargets ? (
            <div className="space-y-2">
              <p>即将开启广播的目标中包含以下生产主机，请确认后继续：</p>
              <div className="flex flex-wrap gap-1.5">
                {Array.from(new Set(pendingProdTargets.map((t) => t.hostName))).map((name) => (
                  <span
                    key={name}
                    className="inline-flex items-center gap-1 rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 text-xs font-medium text-danger"
                  >
                    <span>生产</span>
                    <span className="font-mono text-foreground">{name}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : undefined
        }
        confirmText="确认开启广播"
        onConfirm={() => {
          if (pendingProdTargets) {
            markBroadcastProdPanesConfirmed(pendingProdTargets)
          }
          setPendingProdTargets(null)
          useSessionsStore.getState().setBroadcastEnabled(true)
        }}
      />
    </>
  )
})

export const TerminalStatusBar = React.memo(function TerminalStatusBar({
  sessionId,
  shellId,
  tabId,
  showFiles,
  showEditor,
  hasEditorTabs,
  showMonitor,
  dockMode,
  onToggleFiles,
  onToggleEditor,
  onToggleMonitor,
  onToggleDock
}: TerminalStatusBarProps) {
  const sessionInfo = useSessionsStore(
    useShallow((s) => {
      const item = s.sessionById[sessionId]
      if (!item) return null
      const activeShell = shellId
        ? item.shells.find((sh) => sh.shellId === shellId)
        : item.shells[0]
      return {
        hostId: item.hostId,
        hostName: item.hostName || item.host,
        host: item.host,
        port: item.port,
        username: item.username,
        status: item.status,
        initialCwd: resolveShellSeedCwd(item, activeShell),
        encoding: item.encoding || '',
        isLocal: Boolean(item.isLocal),
        localShell: item.localShell || ''
      }
    })
  )

  const tabMeta = useSessionsStore(
    useShallow((s) => {
      const t = s.tabs.find((item) => item.tabId === tabId)
      if (!t) return { paneCount: 1, viewMode: 'split' as const, title: '' }
      return {
        paneCount: collectLeafPanes(t.root).length,
        viewMode: t.viewMode ?? ('split' as const),
        title: t.title || ''
      }
    })
  )

  const privacyMask = useHostsStore((s) => s.prefs.privacyMask)
  const keybindingOverrides = useHostsStore((s) => s.prefs.keybindings)
  const resolvedBindings = useMemo(
    () => resolveKeybindings(keybindingOverrides),
    [keybindingOverrides]
  )
  const hostMeta = useHostsStore(
    useShallow((s) => {
      const hid = sessionInfo?.hostId
      if (!hid) return { encoding: '', isProduction: false }
      const found = s.hosts.find((h) => h.id === hid)
      return {
        encoding: found?.encoding ?? '',
        isProduction: Boolean(found?.isProduction)
      }
    })
  )
  const { isZh } = useI18n()
  const displayEncoding = (sessionInfo?.encoding || hostMeta.encoding || 'utf-8').toUpperCase()
  const isNonUtf8Session =
    isLegacyNonUtf8Encoding(sessionInfo?.encoding || hostMeta.encoding) &&
    sessionInfo?.status === 'connected'
  const [reconnecting, setReconnecting] = useState(false)
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false)
  const [templateName, setTemplateName] = useState('')
  const [savingTemplate, setSavingTemplate] = useState(false)
  const [utf8ConfirmOpen, setUtf8ConfirmOpen] = useState(false)
  const [utf8Applied, setUtf8Applied] = useState(false)

  useEffect(() => {
    setUtf8Applied(false)
  }, [sessionId, shellId])

  const handleRequestEnableUtf8 = useCallback(() => {
    if (!shellId) return
    const check = probeTerminalIdleState(shellId)
    if (!check.ok) {
      toast.warning(isZh ? check.reasonZh : check.reasonEn)
      return
    }
    setUtf8ConfirmOpen(true)
  }, [isZh, shellId])

  const handleConfirmEnableUtf8 = useCallback(() => {
    if (!shellId) return
    const check = probeTerminalIdleState(shellId)
    if (!check.ok) {
      setUtf8ConfirmOpen(false)
      toast.warning(isZh ? check.reasonZh : check.reasonEn)
      return
    }
    const ok = sendInputToTerminal(shellId, 'export LANG=C.UTF-8 LC_ALL=C.UTF-8\r')
    setUtf8ConfirmOpen(false)
    if (ok) {
      setUtf8Applied(true)
      useSessionsStore.setState((s) => {
        const target = s.sessionById[sessionId]
        if (!target) return s
        const updated = { ...target, encoding: 'utf-8' }
        return {
          sessions: s.sessions.map((item) => (item.sessionId === sessionId ? updated : item)),
          sessionById: { ...s.sessionById, [sessionId]: updated }
        }
      })
      toast.success(
        isZh
          ? '已向空闲终端发送启用 UTF-8 环境变量指令'
          : 'Sent UTF-8 locale command to idle shell'
      )
    }
  }, [isZh, sessionId, shellId])

  const handleReconnectClick = useCallback(async () => {
    if (reconnecting || !sessionId) return
    setReconnecting(true)
    try {
      const dims = getTerminalDimensions(shellId)
      await useSessionsStore.getState().reconnectSession(sessionId, dims?.cols, dims?.rows)
      toast.success('已重新连接会话')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setReconnecting(false)
    }
  }, [reconnecting, sessionId, shellId])

  const statusDotClass =
    sessionInfo?.status === 'connected'
      ? 'bg-success'
      : sessionInfo?.status === 'connecting' || reconnecting
        ? 'arc-status-pulse bg-warning text-warning'
        : 'bg-danger'

  const endpointText = sessionInfo
    ? sessionInfo.isLocal
      ? `本机 · ${sessionInfo.localShell || sessionInfo.hostName}`
      : `${sessionInfo.username}@${formatHostAddress(sessionInfo.host, sessionInfo.port, privacyMask)}`
    : '未连接'

  const handleOpenSaveWorkspaceTemplate = useCallback(() => {
    const defaultName =
      tabMeta.title || sessionInfo?.hostName || `工作区-${new Date().toLocaleTimeString()}`
    setTemplateName(defaultName)
    setTemplateDialogOpen(true)
  }, [tabMeta.title, sessionInfo?.hostName])

  const handleConfirmSaveWorkspaceTemplate = useCallback(async () => {
    const trimmed = templateName.trim()
    if (!trimmed) {
      toast.error('请输入工作区模板名称')
      return
    }
    setSavingTemplate(true)
    try {
      await useSessionsStore.getState().saveCurrentTabAsTemplate(tabId, trimmed)
      toast.success(`已保存工作区模板「${trimmed}」`)
      setTemplateDialogOpen(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingTemplate(false)
    }
  }, [tabId, templateName])

  const mobileHostLabel = sessionInfo
    ? sessionInfo.hostName || formatHostAddress(sessionInfo.host, undefined, privacyMask)
    : '未连接'

  const filesShortcutText = formatShortcutDisplay(resolvedBindings['workspace.toggleFiles'])
  const monitorShortcutText = formatShortcutDisplay(resolvedBindings['workspace.toggleMonitor'])
  const focusShortcutText = formatShortcutDisplay(resolvedBindings['workspace.toggleEditorFocus'])
  const quickOpenShortcutText = formatShortcutDisplay(resolvedBindings['workspace.quickOpenFile'])

  return (
    <>
      <div className="flex h-7 shrink-0 items-center justify-between gap-2 overflow-hidden border-t border-line-subtle bg-surface-1 px-2 text-xs select-none">
        {/* 左侧：状态指示灯、IP/延迟、维度、当前目录、广播（无笨重胶囊外框） */}
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex min-w-0 max-w-full shrink sm:max-w-[290px]">
                <button
                  type="button"
                  disabled={reconnecting || !sessionInfo}
                  onClick={() => void handleReconnectClick()}
                  aria-label="重新连接当前会话"
                  className="inline-flex h-5 min-w-0 max-w-full items-center gap-1.5 rounded px-1.5 text-foreground transition-[background-color,color] duration-150 hover:bg-hover disabled:opacity-50"
                >
                  {reconnecting ? (
                    <RefreshCw className="size-3 shrink-0 animate-spin text-warning" />
                  ) : sessionInfo?.isLocal ? (
                    <Terminal className="size-3 shrink-0 text-success" />
                  ) : (
                    <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass)} />
                  )}
                  {hostMeta.isProduction && (
                    <span className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1 py-px text-[11px] leading-none font-medium text-danger">
                      生产
                    </span>
                  )}
                  <span className="min-w-0 truncate text-xs font-medium sm:hidden">
                    {mobileHostLabel}
                  </span>
                  <span className="hidden min-w-0 truncate font-mono text-[11.5px] leading-none text-foreground/90 tabular-nums sm:inline">
                    {endpointText}
                  </span>
                  {sessionInfo?.hostId && <StatusBarLatency hostId={sessionInfo.hostId} />}
                </button>
              </span>
            </TooltipTrigger>
            <TooltipContent>{`点击原地重连当前会话 · 编码 ${displayEncoding}`}</TooltipContent>
          </Tooltip>

          <span className="hidden h-3 w-px shrink-0 bg-line-subtle sm:inline-block" aria-hidden="true" />

          <StatusBarDimensions shellId={shellId} />

          {sessionInfo && (
            <StatusBarCwd
              sessionId={sessionId}
              shellId={shellId}
              fallbackCwd={sessionInfo.initialCwd}
            />
          )}

          <StatusBarBroadcastToggle
            tabId={tabId}
            shortcutBinding={resolvedBindings['broadcast.toggle']}
          />

          {isNonUtf8Session && !utf8Applied && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={handleRequestEnableUtf8}
                  className="h-5 gap-1 rounded px-1.5 text-[11px] font-medium text-warning hover:bg-warning/15 hover:text-warning"
                >
                  {isZh ? '启用 UTF-8' : 'Enable UTF-8'}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {isZh
                  ? `当前编码为 ${displayEncoding}，在空闲提示符处点击切换为 UTF-8`
                  : `Session encoding is ${displayEncoding}; switch locale to UTF-8 on idle prompt`}
              </TooltipContent>
            </Tooltip>
          )}
        </div>

        {/* 右侧：CPU/内存微进度条 + 快捷工具 + 面板开关 */}
        <div className="flex shrink-0 items-center gap-0.5">
          <StatusBarMetrics
            sessionId={sessionId}
            showMonitor={showMonitor}
            monitorTitle={withShortcutTitle('实时监控', resolvedBindings['workspace.toggleMonitor'])}
            onToggleMonitor={onToggleMonitor}
          />
          <span className="mx-0.5 hidden h-3 w-px shrink-0 bg-line-subtle sm:inline-block" aria-hidden="true" />

          {!sessionInfo?.isLocal && sessionInfo?.status === 'connected' && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={isZh ? '远程复用器 (tmux/Zellij)' : 'Remote Multiplexer'}
                  className="size-[22px]"
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent(OPEN_MUX_MODAL_EVENT, {
                        detail: { sessionId, shellId }
                      })
                    )
                  }
                >
                  <Layers className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {isZh ? '远程终端复用器 (tmux / Zellij)' : 'Remote Multiplexer (tmux / Zellij)'}
              </TooltipContent>
            </Tooltip>
          )}

          <StatusBarTempHighlight hostId={sessionInfo?.hostId} sessionId={sessionId} />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="会话日志"
                className="size-[22px]"
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent(OPEN_SESSION_LOGS_EVENT, {
                      detail: { hostId: sessionInfo?.hostId || '' }
                    })
                  )
                }
              >
                <ScrollText className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>查看与全文搜索会话日志</TooltipContent>
          </Tooltip>

          {tabMeta.paneCount > 1 && (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={
                      tabMeta.viewMode === 'focus' ? '切换为分屏平铺视图' : '切换为专注侧栏视图'
                    }
                    className={cn('size-[22px]', tabMeta.viewMode === 'focus' && 'bg-selected text-foreground')}
                    onClick={() => useSessionsStore.getState().toggleTabViewMode(tabId)}
                  >
                    {tabMeta.viewMode === 'focus' ? (
                      <Columns2 className="size-3.5" />
                    ) : (
                      <List className="size-3.5" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {tabMeta.viewMode === 'focus' ? '切换为分屏平铺视图' : '切换为专注侧栏视图'}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="另存为命名工作区模板"
                    className="size-[22px]"
                    onClick={handleOpenSaveWorkspaceTemplate}
                  >
                    <Save className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>将当前多机分屏保存为工作区模板</TooltipContent>
              </Tooltip>
            </>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex">
                <SnippetsPopover
                  sessionId={sessionId}
                  shellId={shellId}
                  side="top"
                  align="end"
                  listenGlobalEvent
                  trigger={
                    <Button variant="ghost" size="icon-xs" aria-label="快捷命令" className="size-[22px]">
                      <BookMarked className="size-3.5" />
                    </Button>
                  }
                />
              </span>
            </TooltipTrigger>
            <TooltipContent>
              {withShortcutTitle('快捷命令', resolvedBindings['terminal.snippets'])}
            </TooltipContent>
          </Tooltip>

          {showFiles && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={dockMode === 'left' ? '切换文件栏到底部宽表' : '切换文件栏到左侧边栏'}
                  className="hidden size-[22px] sm:inline-flex"
                  onClick={onToggleDock}
                >
                  {dockMode === 'left' ? (
                    <PanelBottom className="size-3.5" />
                  ) : (
                    <PanelLeft className="size-3.5" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {dockMode === 'left' ? '切换文件栏到底部宽表' : '切换文件栏到左侧边栏'}
              </TooltipContent>
            </Tooltip>
          )}

          <>
            <div className="mx-0.5 h-3 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

            <div className="flex items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="文件面板"
                    aria-pressed={showFiles}
                    className="size-[22px] aria-pressed:bg-brand/12 aria-pressed:text-brand"
                    onClick={onToggleFiles}
                  >
                    <FolderOpen className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {filesShortcutText !== '未绑定'
                    ? `${showFiles ? '收起文件面板' : '展开文件面板'} (${filesShortcutText})`
                    : showFiles
                      ? '收起文件面板'
                      : '展开文件面板'}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="编辑器面板"
                      aria-pressed={showEditor}
                      disabled={!hasEditorTabs}
                      className="size-[22px] aria-pressed:bg-brand/12 aria-pressed:text-brand"
                      onClick={onToggleEditor}
                    >
                      <FileCode2 className="size-3.5" />
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {hasEditorTabs
                    ? focusShortcutText !== '未绑定'
                      ? `${showEditor ? '收起编辑器' : '展开编辑器'} (${focusShortcutText} 切焦点)`
                      : showEditor
                        ? '收起编辑器'
                        : '展开编辑器'
                    : quickOpenShortcutText !== '未绑定'
                      ? `编辑器（单击文件或按 ${quickOpenShortcutText} 打开）`
                      : '编辑器（单击文件打开）'}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="监控面板"
                    aria-pressed={showMonitor}
                    className="size-[22px] aria-pressed:bg-brand/12 aria-pressed:text-brand"
                    onClick={onToggleMonitor}
                  >
                    <Activity className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {monitorShortcutText !== '未绑定'
                    ? `${showMonitor ? '收起实时监控' : '展开实时监控'} (${monitorShortcutText})`
                    : showMonitor
                      ? '收起实时监控'
                      : '展开实时监控'}
                </TooltipContent>
              </Tooltip>
            </div>
          </>
        </div>
      </div>

      <PromptDialog
        open={templateDialogOpen}
        onOpenChange={setTemplateDialogOpen}
        title="保存工作区模板"
        label="模板名称"
        value={templateName}
        onValueChange={setTemplateName}
        placeholder="输入工作区模板名称"
        confirmText="保存模板"
        loading={savingTemplate}
        onSubmit={handleConfirmSaveWorkspaceTemplate}
      />

      <ConfirmDialog
        open={utf8ConfirmOpen}
        onOpenChange={setUtf8ConfirmOpen}
        title={isZh ? '在空闲终端启用 UTF-8 字符集' : 'Enable UTF-8 Locale on Idle Shell'}
        description={
          isZh
            ? '确认向当前空闲主 Shell 发送 export LANG=C.UTF-8 LC_ALL=C.UTF-8？仅会作用于当前会话，不会影响广播主机或未提交输入。'
            : 'Send `export LANG=C.UTF-8 LC_ALL=C.UTF-8` to the current idle shell? This will only affect the active shell.'
        }
        confirmText={isZh ? '确认启用 UTF-8' : 'Enable UTF-8'}
        tone="warning"
        onConfirm={handleConfirmEnableUtf8}
      />
    </>
  )
})
