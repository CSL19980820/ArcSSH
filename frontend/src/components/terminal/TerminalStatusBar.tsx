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
  Cpu,
  FileCode2,
  FolderOpen,
  HardDrive,
  MemoryStick,
  PanelBottom,
  PanelLeft,
  Radio,
  RefreshCw,
  Wifi
} from 'lucide-react'
import { formatShortcutDisplay, resolveKeybindings } from '@/lib/keybindings'
import { copyTextCrossPlatform } from '@/lib/platform'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import {
  getTerminalDimensions,
  subscribeTerminalDimensions
} from '@/components/terminal/TerminalShellInstance'
import { SnippetsPopover } from '@/components/terminal/SnippetsPopover'
import {
  clearBroadcastProdConfirmations,
  collectBroadcastProductionTargets,
  markBroadcastProdPanesConfirmed,
  type BroadcastProdTarget
} from '@/components/workspace/BroadcastBar'
import { ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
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

function maskHostAddress(host: string): string {
  const parts = host.split('.')
  if (parts.length === 4) {
    return `${parts[0]}.*.*.${parts[3]}`
  }
  if (host.length <= 4) return '****'
  return `${host.slice(0, 2)}***${host.slice(-2)}`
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

function getMeterFillClass(pct: number): string {
  if (pct >= 90) return 'bg-danger'
  if (pct >= 70) return 'bg-warning'
  return 'bg-muted-foreground'
}

function withShortcutTitle(label: string, binding: string | undefined): string {
  if (!binding) return label
  const formatted = formatShortcutDisplay(binding)
  return formatted && formatted !== '未绑定' ? `${label} (${formatted})` : label
}

/**
 * 克制中性微进度条（<70% 中性灰，70-90% 警告，>90% 危险，合成层 scaleX 零回流）。
 */
const MicroMeterBar = React.memo(function MicroMeterBar({
  percent,
  widthClass = 'w-10'
}: {
  percent: number
  widthClass?: string
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0))
  const scale = clamped > 0 ? Math.max(0.06, clamped / 100) : 0
  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative inline-flex h-1 shrink-0 overflow-hidden rounded-full bg-selected',
        widthClass
      )}
    >
      <span
        className={cn(
          'h-full w-full origin-left rounded-full transition-transform duration-150 ease-out',
          getMeterFillClass(clamped)
        )}
        style={{ transform: `scaleX(${scale})` }}
      />
    </span>
  )
})

/**
 * 独立高频微监控速览：独自按 sessionId 订阅遥测数据，监控每 2s 刷新零扩散至状态条其他区域。
 */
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
      const bottom = Math.max(36, window.innerHeight - rect.top + 8)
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

  const cpuPct = Math.max(0, Math.min(100, snapshot.cpuTotalPercent || 0))
  const memPct =
    snapshot.memTotalBytes > 0
      ? Math.max(0, Math.min(100, (snapshot.memUsedBytes / snapshot.memTotalBytes) * 100))
      : 0
  const swapPct =
    snapshot.swapTotalBytes > 0
      ? Math.max(0, Math.min(100, (snapshot.swapUsedBytes / snapshot.swapTotalBytes) * 100))
      : 0
  const load1 = Number.isFinite(snapshot.load1) ? snapshot.load1 : 0
  const coreCount = Math.max(1, snapshot.cpuCores?.length || 1)
  const loadRatio = load1 / coreCount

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
        title={monitorTitle}
        className={cn(
          'inline-flex h-6 items-center gap-2.5 rounded-md px-2 text-xs tabular-nums transition-[background-color,color] duration-150',
          showMonitor
            ? 'bg-selected text-foreground'
            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
        )}
      >
        <span className="inline-flex items-center gap-1.5">
          <span className="text-xs text-subtle-foreground">CPU</span>
          <MicroMeterBar percent={cpuPct} />
          <span className={cn('min-w-7 text-right', getLevelColorClass(cpuPct, 70, 90))}>
            {Math.round(cpuPct)}%
          </span>
        </span>

        <span className="hidden items-center gap-1.5 sm:inline-flex">
          <span className="text-xs text-subtle-foreground">内存</span>
          <MicroMeterBar percent={memPct} />
          <span className={cn('min-w-7 text-right', getLevelColorClass(memPct, 75, 90))}>
            {Math.round(memPct)}%
          </span>
        </span>

        <span className="hidden items-center gap-1 md:inline-flex">
          <span className="text-xs text-subtle-foreground">负载</span>
          <span className={getLevelColorClass(loadRatio, 0.8, 1.2)}>{load1.toFixed(2)}</span>
        </span>

        <span className="hidden items-center gap-1.5 text-xs text-muted-foreground lg:inline-flex">
          <span>↑{formatCompactRate(snapshot.netTxBytesPerSec)}</span>
          <span>↓{formatCompactRate(snapshot.netRxBytesPerSec)}</span>
        </span>
      </button>

      {hoverOpen &&
        popoverPos &&
        createPortal(
          <div
            onMouseEnter={clearTimers}
            onMouseLeave={scheduleClose}
            style={{ right: popoverPos.right, bottom: popoverPos.bottom }}
            className="fixed z-50 w-[272px] rounded-lg border border-line bg-surface-3 p-3.5 text-sm text-foreground shadow-[var(--shadow-popover)]"
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Activity className="size-3.5 shrink-0 text-muted-foreground" />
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
                    <Cpu className="size-3.5" />
                    <span>处理器 ({coreCount} 核)</span>
                  </span>
                  <span className={getLevelColorClass(cpuPct, 70, 90)}>
                    {cpuPct.toFixed(1)}%
                  </span>
                </div>
                <MicroMeterBar percent={cpuPct} widthClass="w-full" />
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>平均负载 (1/5/15m)</span>
                  <span className="text-foreground">
                    {snapshot.load1.toFixed(2)} / {snapshot.load5.toFixed(2)} /{' '}
                    {snapshot.load15.toFixed(2)}
                  </span>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-sm">
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <MemoryStick className="size-3.5" />
                    <span>内存</span>
                  </span>
                  <span className={getLevelColorClass(memPct, 75, 90)}>
                    {formatBytesShort(snapshot.memUsedBytes)} /{' '}
                    {formatBytesShort(snapshot.memTotalBytes)} ({memPct.toFixed(0)}%)
                  </span>
                </div>
                <MicroMeterBar percent={memPct} widthClass="w-full" />
                {snapshot.swapTotalBytes > 0 && (
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Swap</span>
                    <span>
                      {formatBytesShort(snapshot.swapUsedBytes)} /{' '}
                      {formatBytesShort(snapshot.swapTotalBytes)} ({swapPct.toFixed(0)}%)
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between text-sm">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <Wifi className="size-3.5" />
                  <span>网络速率</span>
                </span>
                <span className="flex items-center gap-2.5 text-xs text-foreground">
                  <span>↑ {formatCompactRate(snapshot.netTxBytesPerSec)}/s</span>
                  <span>↓ {formatCompactRate(snapshot.netRxBytesPerSec)}/s</span>
                </span>
              </div>

              {primaryDisk && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-sm">
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      <HardDrive className="size-3.5 shrink-0" />
                      <span className="truncate font-mono text-sm">{primaryDisk.mountPoint}</span>
                    </span>
                    <span
                      className={cn('shrink-0', getLevelColorClass(primaryDisk.percent, 80, 90))}
                    >
                      {formatBytesShort(primaryDisk.usedBytes)} /{' '}
                      {formatBytesShort(primaryDisk.totalBytes)} ({primaryDisk.percent.toFixed(0)}%)
                    </span>
                  </div>
                  <MicroMeterBar percent={primaryDisk.percent} widthClass="w-full" />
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
    <span
      title="终端行列数"
      className="hidden shrink-0 font-mono text-xs text-subtle-foreground tabular-nums sm:inline"
    >
      {dims.cols}×{dims.rows}
    </span>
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
      title={`当前目录：${displayCwd}（单击复制，双击在左侧定位）`}
      className="hidden h-6 max-w-[210px] items-center gap-1 rounded-md px-1.5 font-mono text-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground sm:inline-flex"
    >
      {copied && <Check className="size-3.5 shrink-0 text-success" />}
      <span className="truncate">{displayCwd}</span>
    </button>
  )
})

const StatusBarLatency = React.memo(function StatusBarLatency({ hostId }: { hostId: string }) {
  const latencyMs = useHostProbesStore((s) => (hostId ? s.probes[hostId]?.latencyMs : undefined))
  if (typeof latencyMs !== 'number' || latencyMs <= 0) return null
  const rounded = Math.round(latencyMs)
  return (
    <span
      className={cn(
        'shrink-0 text-xs leading-none tabular-nums',
        rounded >= 400
          ? 'text-danger'
          : rounded >= 150
            ? 'text-warning'
            : 'text-success'
      )}
    >
      {rounded} ms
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
      <Button
        variant="ghost"
        size="xs"
        onClick={handleClickToggle}
        title={withShortcutTitle(enabled ? '关闭广播输入' : '开启广播输入', shortcutBinding)}
        className={cn(
          'hidden shrink-0 sm:inline-flex',
          enabled &&
            'bg-[var(--status-warning-bg)] text-warning hover:bg-[var(--status-warning-bg)] hover:text-warning'
        )}
      >
        <Radio className="size-3.5" />
        <span>{enabled ? `广播 ${count}` : '广播'}</span>
      </Button>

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
            markBroadcastProdPanesConfirmed(pendingProdTargets.map((t) => t.paneId))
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
      return {
        hostId: item.hostId,
        hostName: item.hostName || item.host,
        host: item.host,
        port: item.port,
        username: item.username,
        status: item.status,
        initialCwd: item.initialCwd,
        encoding: item.encoding || ''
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
  const displayEncoding = (sessionInfo?.encoding || hostMeta.encoding || 'utf-8').toUpperCase()
  const [reconnecting, setReconnecting] = useState(false)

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
        ? 'bg-warning animate-pulse'
        : 'bg-danger'

  const endpointText = sessionInfo
    ? `${sessionInfo.username}@${privacyMask ? maskHostAddress(sessionInfo.host) : sessionInfo.host}:${sessionInfo.port}`
    : '未连接'

  const mobileHostLabel = sessionInfo
    ? sessionInfo.hostName || (privacyMask ? maskHostAddress(sessionInfo.host) : sessionInfo.host)
    : '未连接'

  const filesShortcutText = formatShortcutDisplay(resolvedBindings['workspace.toggleFiles'])
  const monitorShortcutText = formatShortcutDisplay(resolvedBindings['workspace.toggleMonitor'])
  const focusShortcutText = formatShortcutDisplay(resolvedBindings['workspace.toggleEditorFocus'])
  const quickOpenShortcutText = formatShortcutDisplay(resolvedBindings['workspace.quickOpenFile'])

  return (
    <div className="flex h-7 shrink-0 items-center justify-between gap-2 overflow-hidden border-t border-line-subtle bg-surface-1 px-2 text-sm select-none">
      {/* 左侧：连接状态与地址、生产微标、延迟、编码、行列、当前目录、广播 */}
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <button
          type="button"
          disabled={reconnecting || !sessionInfo}
          onClick={() => void handleReconnectClick()}
          title="点击原地重连当前会话"
          className="inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-md px-1.5 text-foreground transition-[background-color,color] duration-150 hover:bg-hover disabled:opacity-50 sm:max-w-[310px]"
        >
          {reconnecting ? (
            <RefreshCw className="size-3.5 shrink-0 animate-spin text-warning" />
          ) : (
            <span className={cn('size-1.5 shrink-0 rounded-full', statusDotClass)} />
          )}
          {hostMeta.isProduction && (
            <span
              title="生产主机"
              className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger"
            >
              生产
            </span>
          )}
          <span className="min-w-0 truncate text-sm font-medium sm:hidden">
            {mobileHostLabel}
          </span>
          <span className="hidden min-w-0 truncate font-mono text-sm sm:inline">
            {endpointText}
          </span>
          {sessionInfo?.hostId && <StatusBarLatency hostId={sessionInfo.hostId} />}
        </button>

        <span
          title={`终端字符编码：${displayEncoding}`}
          className="hidden shrink-0 font-mono text-xs text-subtle-foreground md:inline"
        >
          {displayEncoding}
        </span>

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
      </div>

      {/* 右侧：微监控速览 + 快捷命令 + 右端 24px 图标开关【文件】【编辑器】【监控】 */}
      <div className="flex shrink-0 items-center gap-1">
        <StatusBarMetrics
          sessionId={sessionId}
          showMonitor={showMonitor}
          monitorTitle={withShortcutTitle('实时监控', resolvedBindings['workspace.toggleMonitor'])}
          onToggleMonitor={onToggleMonitor}
        />

        <SnippetsPopover
          sessionId={sessionId}
          shellId={shellId}
          side="top"
          align="end"
          listenGlobalEvent
          trigger={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="快捷命令"
              title={withShortcutTitle('快捷命令', resolvedBindings['terminal.snippets'])}
            >
              <BookMarked className="size-3.5" />
            </Button>
          }
        />

        {showFiles && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className="hidden sm:inline-flex"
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

        <div className="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />

        <div className="flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="文件面板"
                aria-pressed={showFiles}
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
      </div>
    </div>
  )
})
