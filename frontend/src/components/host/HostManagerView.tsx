import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  Activity, ArrowUpDown, Check, ChevronDown, ChevronRight, Clock, Columns2, Copy, Eye, EyeOff,
  Flame, Folder, FolderInput, FolderOpen, FolderPlus, FolderTree, KeyRound, Layers, LayoutGrid, List, Loader2,
  Menu, MoreHorizontal, MoreVertical, Pencil, Play, PlayCircle,
  Plus, Radar, RefreshCw, Search, Server, Star, Terminal, Trash2, X, Zap
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { DistroAvatar } from '@/components/host/DistroAvatar'
import { moveHostsToGroupShared, VAULT_HOST_DRAG_MIME } from '@/components/vault/VaultNavSidebar'
import { useI18n } from '@/lib/i18n'
import { createHostMatcher } from '@/lib/hostSearch'
import { copyTextCrossPlatform, triggerHapticTick, useIsMobileViewport } from '@/lib/platform'
import { formatQuickConnectTarget, parseQuickConnect } from '@/lib/quickConnect'
import { cn } from '@/lib/utils'
import { formatHostAddress } from '@/lib/hostAddress'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { buildGroupTree, collectDescendantGroupIds, useHostsStore, type GroupTreeNode } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { AppPrefs, Group, HostColor, HostProbeResult, HostSummary, HostViewMode } from '@/types/arcssh'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { DualSplitPickerModal } from '@/components/host/DualSplitPickerModal'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import {
  ARC_FLOATING_MENU_ATTR,
  FloatingContextSubMenu,
  claimHoverMenu,
  releaseHoverMenu,
  useSubmenuController,
  type MenuAnchorRect
} from '@/components/ui/hover-menu'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const VIRTUALIZE_THRESHOLD = 60
const GRID_VIRTUALIZE_THRESHOLD = 16
const MOBILE_CARD_SLOT_PX = 76
const IPV4_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/

const COLUMN_OPTIONS = [
  { key: 'address', labelZh: '地址', labelEn: 'Address' },
  { key: 'latency', labelZh: '延迟', labelEn: 'Latency' },
  { key: 'metrics', labelZh: '实时资源', labelEn: 'Metrics' },
  { key: 'note', labelZh: '备注', labelEn: 'Note' }
] as const

const DENSITY_ROW_PX: Record<AppPrefs['uiDensity'], number> = {
  compact: 36,
  default: 40,
  comfortable: 44
}

const HOST_COLOR_META: Record<
  Exclude<HostColor, ''>,
  { labelZh: string; labelEn: string; dot: string }
> = {
  red: { labelZh: '生产', labelEn: 'Prod', dot: 'bg-env-red' },
  orange: { labelZh: '预发', labelEn: 'Staging', dot: 'bg-env-orange' },
  blue: { labelZh: '测试', labelEn: 'Test', dot: 'bg-env-blue' },
  green: { labelZh: '开发', labelEn: 'Dev', dot: 'bg-env-green' },
  purple: { labelZh: '核心', labelEn: 'Core', dot: 'bg-env-purple' }
}

function getHostColorMeta(color?: string) {
  return color && color in HOST_COLOR_META ? HOST_COLOR_META[color as keyof typeof HOST_COLOR_META] : null
}

function TipBtn({ tip, size = 'icon-sm', ariaLabel, onClick, children }: {
  tip: string; size?: 'icon-sm' | 'icon-md'; ariaLabel?: string; onClick: () => void; children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size={size} aria-label={ariaLabel ?? tip} onClick={onClick}>{children}</Button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

function quoteCliArg(value: string): string {
  return /^[A-Za-z0-9._:@/\\~-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`
}

function buildSshCommand(
  host: HostSummary,
  opts?: { privateKeyPath?: string; jumpChain?: HostSummary[] }
): string {
  const parts: string[] = ['ssh']
  if (host.port && host.port !== 22) parts.push('-p', String(host.port))
  const keyPath = opts?.privateKeyPath?.trim()
  if (keyPath) parts.push('-i', quoteCliArg(keyPath))
  if (opts?.jumpChain && opts.jumpChain.length > 0) {
    const jumpSpecs = [...opts.jumpChain].reverse().map((hop) => {
      const hopHost = hop.host.includes(':') ? `[${hop.host}]` : hop.host
      return `${hop.username}@${hopHost}${hop.port && hop.port !== 22 ? `:${hop.port}` : ''}`
    })
    parts.push('-J', quoteCliArg(jumpSpecs.join(',')))
  }
  const hostPart = host.host.includes(':') ? `[${host.host}]` : host.host
  const target = `${host.username}@${hostPart}`
  if (target.startsWith('-')) parts.push('--', quoteCliArg(target))
  else parts.push(quoteCliArg(target))
  return parts.join(' ')
}

function fmtBytesShort(bytes: number): string {
  if (!bytes || bytes <= 0) return '0G'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)}T`
  if (gb >= 1) return `${Math.round(gb)}G`
  return `${Math.round(bytes / (1024 * 1024))}M`
}

function fmtRateShort(bps: number): string {
  if (!bps || bps <= 0) return '0B'
  if (bps >= 1024 * 1024 * 1024) return `${(bps / (1024 * 1024 * 1024)).toFixed(1)}G`
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)}M`
  if (bps >= 1024) {
    const kb = bps / 1024
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)}K`
  }
  return `${Math.round(bps)}B`
}

function metricLevelColor(pct: number, normalBarCls = 'bg-metric-cpu'): { bar: string; text: string } {
  if (pct >= 85) return { bar: 'bg-danger', text: 'font-semibold text-danger' }
  if (pct >= 70) return { bar: 'bg-warning', text: 'font-medium text-warning' }
  return { bar: normalBarCls, text: 'text-foreground' }
}

function resolveMetricBarClass(label: string): string {
  if (label.includes('内') || /\bMEM\b/i.test(label)) return 'bg-metric-mem'
  if (label.includes('盘') || /\bDisk\b/i.test(label)) return 'bg-metric-disk'
  return 'bg-metric-cpu'
}

// 系统返回的连接错误可能含明文主机、端口及代理地址。
function visibleProbeError(probe: HostProbeResult, privacyMask: boolean): string {
  return privacyMask ? '' : probe.error
}

function hostOnlineTitle(probe: HostProbeResult | undefined, privacyMask: boolean, isZh: boolean, activeSessionCount = 0): string {
  const error = probe && visibleProbeError(probe, privacyMask)
  const base = !probe
    ? isZh ? '等待状态探测' : 'Waiting for probe'
    : probe.reachable
      ? (isZh ? '在线 ' : 'Online ') + probe.latencyMs + ' ms'
      : error
        ? (isZh ? '离线：' : 'Offline: ') + error
        : isZh ? '主机离线或超时' : 'Host offline or timed out'
  if (!activeSessionCount) return base
  return isZh ? `${base}（已开 ${activeSessionCount} 个会话）` : `${base} (sessions: ${activeSessionCount})`
}

function detectQuickConnect(rawInput: string) {
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  const parsed = parseQuickConnect(trimmed)
  if (!parsed) return null
  const explicitSyntax =
    /^ssh(\s+|:\/\/)/i.test(trimmed) ||
    trimmed.includes('@') ||
    trimmed.includes(':') ||
    trimmed.startsWith('[') ||
    IPV4_REGEX.test(parsed.host) ||
    /\s+\d{1,5}$/.test(trimmed)
  if (!explicitSyntax) return null
  return { rawInput: trimmed, target: parsed, label: formatQuickConnectTarget(parsed) }
}

interface FlatGroupOption {
  id: string
  name: string
  depth: number
}

function flattenGroupTree(nodes: GroupTreeNode[]): FlatGroupOption[] {
  const out: FlatGroupOption[] = []
  const stack = [...nodes].reverse()
  while (stack.length) {
    const n = stack.pop()!
    out.push({ id: n.group.id, name: n.group.name, depth: n.depth })
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i])
  }
  return out
}

function LatencyCell({ probe }: { probe: HostProbeResult | undefined }) {
  const { isZh } = useI18n()
  if (!probe) return <span className="text-sm text-muted-foreground">{isZh ? '待检测' : 'Pending'}</span>
  if (!probe.reachable) {
    return <span className="text-sm font-medium text-danger">{isZh ? '离线' : 'Offline'}</span>
  }
  const ms = probe.latencyMs
  return (
    <span className={cn('font-mono text-sm whitespace-nowrap tabular-nums', ms < 150 ? 'text-success' : ms <= 400 ? 'text-warning' : 'text-danger')}>
      {ms} ms
    </span>
  )
}

function HostGuardBadges({ host, isZh = true }: { host: HostSummary; isZh?: boolean }) {
  if (!host.isProduction && !host.readOnly) return null
  return (
    <>
      {host.isProduction && (
        <span
          title={isZh ? '生产保护' : 'Production Guard'}
          className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger"
        >
          {isZh ? '生产' : 'PROD'}
        </span>
      )}
      {host.readOnly && (
        <span
          title={isZh ? '只读保护' : 'Read-Only'}
          className="shrink-0 whitespace-nowrap rounded-sm bg-hover px-1.5 text-xs font-medium text-muted-foreground"
        >
          {isZh ? '只读' : 'RO'}
        </span>
      )}
    </>
  )
}

function MetricProgressCell({
  label,
  pct,
  compact = false,
  fixedWidthClass
}: {
  label: string
  pct: number
  compact?: boolean
  fixedWidthClass?: string
}) {
  const level = metricLevelColor(pct, resolveMetricBarClass(label))
  const clamped = Math.min(100, Math.max(0, pct))
  return (
    <div className={cn('flex min-w-0 items-center justify-between gap-1.5 whitespace-nowrap', fixedWidthClass)}>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{label}</span>
      <div className="flex items-center gap-1">
        <span className={cn('h-1 overflow-hidden rounded-full bg-meter-track', compact ? 'w-7' : 'w-8')}>
          <span className={cn('block h-full rounded-full transition-[width] duration-200 ease-[var(--ease-spring)]', level.bar)} style={{ width: `${clamped}%` }} />
        </span>
        <span className={cn('text-right font-mono text-xs tabular-nums', compact ? cn('w-8', level.text) : cn('w-10', level.text))}>
          {pct.toFixed(compact ? 0 : 1)}%
        </span>
      </div>
    </div>
  )
}

const HostServiceCountBadge = React.memo(function HostServiceCountBadge({ hostId }: { hostId: string }) {
  const count = useServicesStore((s) => s.services.reduce((n, item) => (item.hostId === hostId ? n + 1 : n), 0))
  if (count <= 0) return null
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        useServicesStore.getState().setFilterHostId(hostId)
        useUiStore.getState().setActiveView('services')
        useSessionsStore.getState().switchToServices()
      }}
      title={`查看已挂载服务 (${count})`}
      className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-hover px-1.5 text-xs font-medium tabular-nums text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
    >
      <Radar className="size-3" />
      <span>{count}</span>
    </button>
  )
})

const MobileHostCard = React.memo(function MobileHostCard({
  host,
  isConnecting,
  privacyMask,
  offsetY,
  rowIndex,
  measureRef,
  onConnect,
  onOpenHostMenu
}: {
  host: HostSummary
  isConnecting: boolean
  privacyMask: boolean
  offsetY?: number
  rowIndex?: number
  measureRef?: (el: HTMLElement | null) => void
  onConnect: (host: HostSummary) => void
  onOpenHostMenu: (host: HostSummary, x: number, y: number) => void
}) {
  const { isZh } = useI18n()
  const probe = useHostProbesStore((s) => s.probes[host.id])
  const wrapperStyle = useMemo<React.CSSProperties | undefined>(
    () => (offsetY !== undefined ? { position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${offsetY}px)` } : undefined),
    [offsetY]
  )

  return (
    <div ref={measureRef} data-index={rowIndex} style={wrapperStyle} className="px-3 pb-2 arc-row-contain">
      <div className="flex min-h-17 items-center rounded-lg bg-surface-3 transition-[background-color,transform] duration-125 active:scale-[0.99] active:bg-selected">
        <button
          type="button"
          disabled={isConnecting}
          onClick={() => {
            triggerHapticTick()
            onConnect(host)
          }}
          className="flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5 text-left outline-none"
        >
          <div className="flex min-w-0 items-center gap-2">
            <DistroAvatar
              osName={probe?.osName}
              osHint={host.osHint}
              hostName={host.name}
              tags={host.tags}
              size={26}
              showTitle={false}
            />
            <span
              title={hostOnlineTitle(probe, privacyMask, isZh)}
              className={cn('size-1.5 shrink-0 rounded-full', !probe ? 'bg-subtle-foreground/45' : probe.reachable ? 'bg-success' : 'bg-danger')}
            />
            <span className="truncate text-base font-medium text-foreground">{host.name}</span>
            {host.favorite && <Star className="size-3.5 shrink-0 fill-warning text-warning" />}
            <HostGuardBadges host={host} />
            <span className="ml-auto shrink-0">
              {isConnecting ? <span className="text-sm font-medium text-muted-foreground">连接中</span> : <LatencyCell probe={probe} />}
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
            <span className="truncate font-mono tabular-nums">
              {host.username}@{formatHostAddress(host.host, host.port, privacyMask)}
            </span>
            {host.note && <span className="truncate text-xs text-subtle-foreground">{host.note}</span>}
          </div>
        </button>

        <div className="flex shrink-0 items-center pr-1 pl-0.5">
          <button
            type="button"
            aria-label="主机操作菜单"
            onClick={(e) => {
              e.stopPropagation()
              triggerHapticTick()
              const rect = e.currentTarget.getBoundingClientRect()
              onOpenHostMenu(host, rect.right, rect.bottom + 4)
            }}
            className="arc-touch-target inline-flex size-11 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground active:bg-pressed"
          >
            <MoreVertical className="size-4" />
          </button>
        </div>
      </div>
    </div>
  )
})

function readCssRowHeightPx(el: HTMLElement | null, fallbackPx: number): number {
  if (typeof window === 'undefined') return fallbackPx
  const raw = window.getComputedStyle(el ?? document.documentElement).getPropertyValue('--row-height').trim()
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed >= 24 ? Math.round(parsed) : fallbackPx
}

type MetricsTier = 'wide' | 'medium' | 'compact'

type TreeRow =
  | { id: string; title: string; indent: number; collapsed: boolean; count: number }
  | { host: HostSummary; indent: number; layout: TableLayoutConfig; last: boolean }

interface TableLayoutConfig {
  gridTemplateColumns: string
  minWidthPx: number
  showAddressCol: boolean
  showLatencyCol: boolean
  showMetricsCol: boolean
  metricsTier: MetricsTier
  showNoteCol: boolean
  stackAddress: boolean
}

function buildTableLayout(
  cols: { address: boolean; latency: boolean; metrics: boolean; note: boolean },
  containerWidth: number
): TableLayoutConfig {
  const isNarrow = containerWidth > 0 && containerWidth < 740
  const showNoteCol = cols.note && (containerWidth === 0 || containerWidth >= 1020)
  const showMetricsCol = cols.metrics && !isNarrow
  const showAddressCol = cols.address && !isNarrow
  const showLatencyCol = cols.latency
  const stackAddress = cols.address && isNarrow

  const nameTrack = isNarrow ? 'minmax(168px, 1fr)' : 'minmax(184px, 1.85fr)'
  const nameMinPx = isNarrow ? 168 : 184
  const otherMinPx =
    32 +
    nameMinPx +
    (showAddressCol ? 156 : 0) +
    (showLatencyCol ? 84 : 0) +
    (showNoteCol ? 112 : 0) +
    120

  const availForMetrics = containerWidth > 0 ? containerWidth - otherMinPx : 400
  const metricsTier: MetricsTier =
    availForMetrics >= 336 ? 'wide' : availForMetrics >= 240 ? 'medium' : 'compact'

  const tracks: string[] = ['32px', nameTrack]
  let minWidthPx = 32 + nameMinPx

  if (showAddressCol) { tracks.push('minmax(156px, 1.25fr)'); minWidthPx += 156 }
  if (showLatencyCol) { tracks.push('84px'); minWidthPx += 84 }
  if (showMetricsCol) {
    if (metricsTier === 'wide') {
      tracks.push('minmax(336px, 2.3fr)')
      minWidthPx += 336
    } else if (metricsTier === 'medium') {
      tracks.push('minmax(240px, 1.7fr)')
      minWidthPx += 240
    } else {
      tracks.push('minmax(184px, 1.2fr)')
      minWidthPx += 184
    }
  }
  if (showNoteCol) { tracks.push('minmax(112px, 0.9fr)'); minWidthPx += 112 }
  tracks.push('120px')
  minWidthPx += 120

  return { gridTemplateColumns: tracks.join(' '), minWidthPx, showAddressCol, showLatencyCol, showMetricsCol, metricsTier, showNoteCol, stackAddress }
}

const HostRow = React.memo(function HostRow({
  host,
  layout,
  isChecked,
  isSelected,
  isConnecting,
  activeSessionCount,
  metricsEnabled,
  privacyMask,
  showExtensions,
  isZh,
  stickyBgClass = 'bg-surface-2',
  offsetY,
  rowIndex,
  measureRef,
  onSelect,
  onToggleChecked,
  onToggleFavorite,
  onConnect,
  onOpenInSplit,
  onEdit,
  onCopyAddress,
  onOpenHostMenu,
  isMenuOpen,
  onHoverHostMenuEnter,
  onHoverHostMenuLeave,
  onClickHostMenu,
  onDragStartHost
}: {
  host: HostSummary
  layout: TableLayoutConfig
  isChecked: boolean
  isSelected: boolean
  isConnecting: boolean
  activeSessionCount: number
  metricsEnabled: boolean
  privacyMask: boolean
  showExtensions: boolean
  isZh: boolean
  stickyBgClass?: string
  offsetY?: number
  rowIndex?: number
  measureRef?: (el: HTMLElement | null) => void
  onSelect: (hostId: string) => void
  onToggleChecked: (hostId: string, checked: boolean) => void
  onToggleFavorite: (host: HostSummary) => void
  onConnect: (host: HostSummary, opts?: { forceNew?: boolean }) => void
  onOpenInSplit: (host: HostSummary) => void
  onEdit: (hostId: string) => void
  onCopyAddress: (host: HostSummary) => void
  onOpenHostMenu: (host: HostSummary, x: number, y: number) => void
  isMenuOpen: boolean
  onHoverHostMenuEnter: (host: HostSummary, el: HTMLElement) => void
  onHoverHostMenuLeave: () => void
  onClickHostMenu: (host: HostSummary, el: HTMLElement) => void
  onDragStartHost: (e: DragEvent<HTMLDivElement>, hostId: string) => void
}) {
  const probe = useHostProbesStore((s) => s.probes[host.id])
  const metrics = probe?.metrics
  const colorMeta = getHostColorMeta(host.color)
  const tags = host.tags ?? []
  const osDetail = probe?.osName || host.osHint
  const envLabel = colorMeta ? (isZh ? colorMeta.labelZh : colorMeta.labelEn) : ''
  const nameTooltip = [
    host.name,
    osDetail ? (isZh ? `系统 ${osDetail}` : `OS ${osDetail}`) : '',
    envLabel ? (isZh ? `环境 ${envLabel}` : `Env ${envLabel}`) : ''
  ].filter(Boolean).join(' / ')
  const needsTallRow = layout.stackAddress

  const rowStyle = useMemo<React.CSSProperties>(
    () =>
      offsetY !== undefined
        ? { position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${offsetY}px)`, gridTemplateColumns: layout.gridTemplateColumns }
        : { gridTemplateColumns: layout.gridTemplateColumns },
    [offsetY, layout.gridTemplateColumns]
  )

  const rowOverlayClass = isSelected
    ? 'bg-selected'
    : isChecked
      ? 'bg-hover group-hover/row:bg-selected'
      : 'bg-transparent group-hover/row:bg-hover'

  const metricsTooltip = metrics
    ? isZh
      ? `CPU ${metrics.cpuCores}核 ${metrics.cpuPercent.toFixed(1)}% · 内存 ${fmtBytesShort(metrics.memTotalBytes)} ${metrics.memPercent.toFixed(1)}% · 磁盘 ${fmtBytesShort(metrics.diskTotalBytes)} ${metrics.diskPercent.toFixed(1)}% · 网络 ↑${fmtRateShort(metrics.netTxBytesPerSec)}/s ↓${fmtRateShort(metrics.netRxBytesPerSec)}/s`
      : `CPU ${metrics.cpuCores}C ${metrics.cpuPercent.toFixed(1)}% · MEM ${fmtBytesShort(metrics.memTotalBytes)} ${metrics.memPercent.toFixed(1)}% · Disk ${fmtBytesShort(metrics.diskTotalBytes)} ${metrics.diskPercent.toFixed(1)}% · NET ↑${fmtRateShort(metrics.netTxBytesPerSec)}/s ↓${fmtRateShort(metrics.netRxBytesPerSec)}/s`
    : !probe
      ? isZh ? '探测实时资源中' : 'Collecting metrics…'
      : !probe.reachable
        ? visibleProbeError(probe, privacyMask) || (isZh ? '主机离线' : 'Host offline')
        : visibleProbeError(probe, privacyMask) || (isZh ? '不支持实时资源采集' : 'Metrics unavailable')

  const renderCopyBtn = (cls: string) => (
    <button
      type="button"
      title={isZh ? '复制地址' : 'Copy address'}
      aria-label={isZh ? '复制地址' : 'Copy address'}
      onClick={(e) => {
        e.stopPropagation()
        onCopyAddress(host)
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className={cls}
    >
      <Copy className="size-3.5" />
    </button>
  )

  return (
    <div
      ref={measureRef}
      data-index={rowIndex}
      role="row"
      data-host-id={host.id}
      draggable
      style={rowStyle}
      onDragStart={(e) => onDragStartHost(e, host.id)}
      onClick={() => onSelect(host.id)}
      onDoubleClick={(e) => onConnect(host, { forceNew: e.ctrlKey || e.metaKey })}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onSelect(host.id)
        onOpenHostMenu(host, e.clientX, e.clientY)
      }}
      className={cn(
        'group/row relative grid w-full items-center border-b border-line-subtle/45 last:border-b-0 rounded-md text-base cursor-pointer select-none arc-row-contain transition-colors duration-125',
        needsTallRow ? 'min-h-[max(var(--row-height),50px)] py-1.5' : 'min-h-[max(var(--row-height),40px)] py-1',
        isSelected ? 'bg-selected text-foreground' : isChecked ? 'bg-hover hover:bg-selected text-foreground' : 'hover:bg-hover text-foreground'
      )}
    >
      <div className="flex items-center justify-center px-1.5" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-center">
          <Checkbox checked={isChecked} aria-label={isZh ? `选择 ${host.name}` : `Select ${host.name}`} onCheckedChange={(v) => onToggleChecked(host.id, Boolean(v))} />
        </div>
      </div>

      <div className="flex min-w-0 flex-col items-start justify-center overflow-hidden px-2.5 py-0.5">
        <div className="flex max-w-full min-w-0 items-center justify-start gap-2">
          <button
            type="button"
            title={host.favorite ? (isZh ? '取消收藏' : 'Remove favorite') : isZh ? '加入收藏' : 'Add favorite'}
            aria-label={host.favorite ? (isZh ? '取消收藏' : 'Remove favorite') : isZh ? '加入收藏' : 'Add favorite'}
            onClick={(e) => { e.stopPropagation(); onToggleFavorite(host) }}
            onDoubleClick={(e) => e.stopPropagation()}
            className={cn(
              'inline-flex size-5 shrink-0 items-center justify-center rounded-sm transition-[color,background-color,transform] duration-125 ease-[var(--ease-press)] active:scale-75 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-brand/40',
              host.favorite ? 'text-warning' : 'text-muted-foreground/70 hover:text-warning'
            )}
          >
            <Star className={cn('size-3.5', host.favorite && 'fill-warning text-warning')} />
          </button>
          <div className="relative shrink-0">
            <DistroAvatar
              osName={probe?.osName}
              osHint={host.osHint}
              hostName={host.name}
              tags={host.tags}
              size={24}
            />
            <span
              title={hostOnlineTitle(probe, privacyMask, isZh, activeSessionCount)}
              className={cn(
                'absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2',
                stickyBgClass === 'bg-surface-1' ? 'ring-surface-1' : 'ring-surface-2',
                !probe ? 'bg-subtle-foreground/50' : probe.reachable ? 'bg-success' : 'bg-danger'
              )}
            />
          </div>
          <span className="min-w-16 truncate text-base font-medium text-foreground" title={nameTooltip}>{host.name}</span>
          <HostGuardBadges host={host} isZh={isZh} />
          {tags.length > 0 && (
            <div className="flex min-w-0 shrink-0 items-center gap-1">
              {tags.slice(0, 2).map((tag) => (
                <span key={tag} title={tag} className="max-w-20 truncate rounded-sm bg-hover px-1.5 text-xs font-medium text-muted-foreground">{tag}</span>
              ))}
              {tags.length > 2 && (
                <span title={tags.join(', ')} className="shrink-0 rounded-sm bg-hover px-1 text-xs font-medium text-subtle-foreground tabular-nums">
                  +{tags.length - 2}
                </span>
              )}
            </div>
          )}
          {showExtensions && <HostServiceCountBadge hostId={host.id} />}
        </div>

        {layout.stackAddress && (
          <div className="mt-0.5 flex max-w-full min-w-0 items-center justify-start gap-1.5 pl-7">
            <span className="truncate font-mono text-sm text-muted-foreground tabular-nums" title={`${host.username}@${formatHostAddress(host.host, host.port, privacyMask)}`}>
              {formatHostAddress(host.host, host.port, privacyMask)}
            </span>
            {renderCopyBtn('inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-125 hover:bg-hover hover:text-foreground')}
          </div>
        )}
      </div>

      {layout.showAddressCol && (
        <div className="flex min-w-0 items-center justify-start gap-1.5 overflow-hidden px-2.5">
          <span className="selectable min-w-0 flex-1 truncate text-left font-mono text-sm text-muted-foreground tabular-nums" title={`${host.username}@${formatHostAddress(host.host, host.port, privacyMask)}`}>
            {host.username}@{formatHostAddress(host.host, host.port, privacyMask)}
          </span>
          {renderCopyBtn('inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-125 hover:bg-hover hover:text-foreground')}
        </div>
      )}

      {layout.showLatencyCol && (
        <div className="flex min-w-0 items-center justify-center px-2.5 text-center">
          <LatencyCell probe={probe} />
        </div>
      )}

      {layout.showMetricsCol && (
        <div className="flex min-w-0 items-center justify-start overflow-hidden px-2.5" title={metricsEnabled ? metricsTooltip : isZh ? '已关闭实时资源采集' : 'Live metrics disabled'}>
          {metricsEnabled && !probe ? (
            <span className="text-xs text-subtle-foreground">{isZh ? '采集中…' : 'Sampling…'}</span>
          ) : !metricsEnabled || !probe || !probe.reachable || !metrics ? (
            <span className="text-sm text-subtle-foreground">—</span>
          ) : (
            <div className="flex items-center justify-start gap-2.5 whitespace-nowrap">
              <MetricProgressCell label={isZh ? '核' : 'CPU'} pct={metrics.cpuPercent} compact fixedWidthClass="w-[86px]" />
              <MetricProgressCell label={isZh ? '内' : 'MEM'} pct={metrics.memPercent} compact fixedWidthClass="w-[86px]" />
              {layout.metricsTier !== 'compact' && (
                <span className="inline-flex w-[54px] shrink-0 items-center justify-between gap-1 text-xs tabular-nums">
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <span className={cn('size-1.5 shrink-0 rounded-full', metrics.diskPercent >= 85 ? 'bg-danger' : metrics.diskPercent >= 70 ? 'bg-warning' : 'bg-metric-disk')} />
                    <span>{isZh ? '盘' : 'Disk'}</span>
                  </span>
                  <span className={cn('w-7 text-right font-mono', metricLevelColor(metrics.diskPercent).text)}>{metrics.diskPercent.toFixed(0)}%</span>
                </span>
              )}
              {layout.metricsTier === 'wide' && (
                <span className="inline-flex w-[92px] shrink-0 items-center justify-between font-mono text-xs tabular-nums">
                  <span className="w-[44px] truncate text-left text-success">↑{fmtRateShort(metrics.netTxBytesPerSec)}</span>
                  <span className="w-[44px] truncate text-left text-info">↓{fmtRateShort(metrics.netRxBytesPerSec)}</span>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {layout.showNoteCol && (
        <div className="min-w-0 truncate px-2.5 text-left text-sm text-muted-foreground" title={host.note}>
          {host.note || <span className="text-subtle-foreground">—</span>}
        </div>
      )}

      <div
        className={cn(
          'sticky right-0 z-10 h-full rounded-r-md transition-colors duration-125',
          stickyBgClass
        )}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <div
          className={cn(
            'flex h-full items-center justify-center rounded-r-md px-1.5 transition-colors duration-125',
            rowOverlayClass
          )}
        >
          <div className="flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={isConnecting}
              title={activeSessionCount > 0 ? (isZh ? '切换到活跃会话' : 'Switch to active session') : isZh ? '连接主机' : 'Connect host'}
              aria-label={isZh ? '连接主机' : 'Connect host'}
              className="text-foreground hover:bg-selected"
              onClick={(e) => onConnect(host, { forceNew: e.ctrlKey || e.metaKey })}
            >
              {isConnecting ? <Loader2 className="size-3.5 animate-spin text-brand" /> : <Terminal className="size-3.5" />}
            </Button>
            {[
              { key: 'split', title: isZh ? '右侧分屏打开' : 'Open in Split Pane', icon: Columns2, disabled: isConnecting, onClick: () => onOpenInSplit(host) },
              { key: 'edit', title: isZh ? '编辑主机' : 'Edit Host', icon: Pencil, disabled: false, onClick: () => onEdit(host.id) }
            ].map(({ key, title, icon: ActIcon, disabled, onClick }) => (
              <Button
                key={key}
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                title={title}
                aria-label={title}
                className="text-muted-foreground hover:text-foreground"
                onClick={onClick}
              >
                <ActIcon className="size-3.5" />
              </Button>
            ))}
            <Button
              variant="ghost"
              size="icon-sm"
              data-host-menu-trigger={host.id}
              aria-label={isZh ? '更多操作' : 'More actions'}
              aria-expanded={isMenuOpen}
              className={cn(
                'text-muted-foreground hover:text-foreground',
                isMenuOpen && 'bg-hover text-foreground'
              )}
              onPointerEnter={(e) => {
                if (e.pointerType !== 'mouse') return
                onHoverHostMenuEnter(host, e.currentTarget)
              }}
              onPointerLeave={(e) => {
                if (e.pointerType !== 'mouse') return
                onHoverHostMenuLeave()
              }}
              onClick={(e) => onClickHostMenu(host, e.currentTarget)}
            >
              <MoreHorizontal className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
})

/** 零依赖手写 SVG 平滑面积折线（复用于多机监控看板卡片） */
function buildSparklinePaths(series: number[], width: number, height: number): { line: string; area: string } {
  if (series.length === 0) return { line: '', area: '' }
  const padY = 3
  const usableH = Math.max(1, height - padY * 2)
  const step = series.length > 1 ? width / (series.length - 1) : width
  const pts = series.map((v, i) => ({
    x: series.length === 1 ? width : i * step,
    y: height - padY - (Math.min(100, Math.max(0, v)) / 100) * usableH
  }))
  if (pts.length === 1) {
    const line = `M 0,${pts[0].y.toFixed(1)} L ${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`
    return { line, area: `${line} L ${pts[0].x.toFixed(1)},${height} L 0,${height} Z` }
  }
  let line = `M ${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i]
    const p1 = pts[i + 1]
    const cx = ((p0.x + p1.x) / 2).toFixed(1)
    line += ` C ${cx},${p0.y.toFixed(1)} ${cx},${p1.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`
  }
  const area = `${line} L ${pts[pts.length - 1].x.toFixed(1)},${height} L ${pts[0].x.toFixed(1)},${height} Z`
  return { line, area }
}

/** 轻量内存历史采样池（仅在 useEffect 中写入，保持渲染函数纯净） */
const monitorSparkHistory = new Map<
  string,
  { cpu: number[]; mem: number[]; lastProbeRef: HostProbeResult | null }
>()

const HostGridCard = React.memo(function HostGridCard({
  host,
  isChecked,
  isSelected,
  isConnecting,
  activeSessionCount,
  metricsEnabled,
  privacyMask,
  showExtensions,
  isZh,
  onSelect,
  onToggleChecked,
  onToggleFavorite,
  onConnect,
  onOpenInSplit,
  onEdit,
  onCopyAddress,
  onOpenHostMenu,
  isMenuOpen,
  onHoverHostMenuEnter,
  onHoverHostMenuLeave,
  onClickHostMenu,
  onDragStartHost
}: {
  host: HostSummary
  isChecked: boolean
  isSelected: boolean
  isConnecting: boolean
  activeSessionCount: number
  metricsEnabled: boolean
  privacyMask: boolean
  showExtensions: boolean
  isZh: boolean
  onSelect: (hostId: string) => void
  onToggleChecked: (hostId: string, checked: boolean) => void
  onToggleFavorite: (host: HostSummary) => void
  onConnect: (host: HostSummary, opts?: { forceNew?: boolean }) => void
  onOpenInSplit: (host: HostSummary) => void
  onEdit: (hostId: string) => void
  onCopyAddress: (host: HostSummary) => void
  onOpenHostMenu: (host: HostSummary, x: number, y: number) => void
  isMenuOpen: boolean
  onHoverHostMenuEnter: (host: HostSummary, el: HTMLElement) => void
  onHoverHostMenuLeave: () => void
  onClickHostMenu: (host: HostSummary, el: HTMLElement) => void
  onDragStartHost: (e: DragEvent<HTMLDivElement>, hostId: string) => void
}) {
  const probe = useHostProbesStore((s) => s.probes[host.id])
  const metrics = probe?.metrics
  const tags = host.tags ?? []
  const action = activeSessionCount > 0
    ? isZh ? '返回会话' : 'Resume'
    : isZh ? '连接主机' : 'Connect host'

  return (
    <div
      data-host-id={host.id}
      data-selectable-host="true"
      draggable
      onDragStart={(e) => onDragStartHost(e, host.id)}
      onClick={() => onSelect(host.id)}
      onDoubleClick={(e) => onConnect(host, { forceNew: e.ctrlKey || e.metaKey })}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onSelect(host.id)
        onOpenHostMenu(host, e.clientX, e.clientY)
      }}
      className={cn(
        'group/card relative flex min-h-[124px] flex-col gap-3 overflow-hidden rounded-xl border p-3.5 cursor-pointer select-none transition-[border-color,background-color,box-shadow] motion-reduce:transition-none duration-150 focus-within:border-brand/60 hover:shadow-[var(--shadow-card)]',
        isSelected
          ? 'border-brand bg-selected ring-1 ring-inset ring-brand/30'
          : isChecked
            ? 'border-brand/50 bg-surface-3 shadow-[var(--shadow-card)]'
            : host.isProduction
              ? 'border-danger/35 bg-surface-3 shadow-[var(--shadow-card)] hover:border-danger/55'
              : 'border-line-subtle bg-surface-3 shadow-[var(--shadow-card)] hover:border-line-strong'
      )}
    >
      {/* 头部：发行版图标 + 主机名称与等宽地址 + 延迟/勾选 */}
      <div className="flex items-start gap-2.5">
        <div className="relative shrink-0">
          <DistroAvatar
            osName={probe?.osName}
            osHint={host.osHint}
            hostName={host.name}
            tags={host.tags}
            size={38}
          />
          <span
            title={hostOnlineTitle(probe, privacyMask, isZh, activeSessionCount)}
            className={cn(
              'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-surface-3',
              !probe ? 'bg-subtle-foreground/50' : probe.reachable ? 'bg-success' : 'bg-danger'
            )}
          />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-md font-semibold text-foreground" title={host.name}>
              {host.name}
            </span>
            <HostGuardBadges host={host} isZh={isZh} />
            {showExtensions && <HostServiceCountBadge hostId={host.id} />}
            <button
              type="button"
              title={host.favorite ? (isZh ? '取消收藏' : 'Remove favorite') : isZh ? '加入收藏' : 'Add favorite'}
              aria-label={host.favorite ? (isZh ? '取消收藏' : 'Remove favorite') : isZh ? '加入收藏' : 'Add favorite'}
              onClick={(e) => {
                e.stopPropagation()
                onToggleFavorite(host)
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              className={cn(
                'inline-flex size-5 shrink-0 items-center justify-center rounded-sm transition-[color,background-color] outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-brand/40',
                host.favorite ? 'text-warning' : 'text-muted-foreground/70 hover:text-warning'
              )}
            >
              <Star className={cn('size-3.5', host.favorite && 'fill-warning text-warning')} />
            </button>
          </div>
          <div className="mt-1 flex items-center gap-1 font-mono text-sm text-muted-foreground tabular-nums">
            <span className="truncate" title={`${host.username}@${formatHostAddress(host.host, host.port, privacyMask)}`}>
              {host.username}@{formatHostAddress(host.host, host.port, privacyMask)}
            </span>
            <button
              type="button"
              title={isZh ? '复制地址' : 'Copy address'}
              aria-label={isZh ? '复制地址' : 'Copy address'}
              onClick={(e) => {
                e.stopPropagation()
                onCopyAddress(host)
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand"
            >
              <Copy className="size-3" />
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 pt-0.5" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <div className={cn(
            'rounded-md px-1.5 py-0.5',
            !probe ? 'bg-hover' : !probe.reachable || probe.latencyMs > 400
              ? 'bg-[var(--status-danger-bg)]'
              : probe.latencyMs < 150 ? 'bg-[var(--status-success-bg)]' : 'bg-[var(--status-warning-bg)]'
          )}>
            <LatencyCell probe={probe} />
          </div>
          <div>
            <Checkbox checked={isChecked} aria-label={isZh ? `选择 ${host.name}` : `Select ${host.name}`} onCheckedChange={(v) => onToggleChecked(host.id, Boolean(v))} />
          </div>
        </div>
      </div>

      {/* 精简指标条：仅在采集到真实资源时呈现，告别多余灰字 */}
      {metricsEnabled && probe?.reachable && metrics ? (
        <div className="grid grid-cols-2 items-center gap-3 pt-0.5">
          <MetricProgressCell label={isZh ? '核' : 'CPU'} pct={metrics.cpuPercent} compact />
          <MetricProgressCell label={isZh ? '内' : 'MEM'} pct={metrics.memPercent} compact />
        </div>
      ) : null}

      {/* 底部：标签/备注与操作组 */}
      <div className="mt-auto flex items-center justify-between gap-2 border-t border-line-subtle pt-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-sm whitespace-nowrap">
          {tags.slice(0, 2).map((tag) => (
            <span key={tag} title={tag} className="max-w-20 shrink-0 truncate rounded-sm bg-hover px-1.5 py-0.5 text-muted-foreground">
              {tag}
            </span>
          ))}
          {tags.length > 2 && (
            <span title={tags.join(', ')} className="shrink-0 rounded-sm bg-hover px-1 py-0.5 text-subtle-foreground tabular-nums">
              +{tags.length - 2}
            </span>
          )}
          {host.note && (
            <span title={host.note} className="min-w-0 flex-1 truncate text-muted-foreground">
              {host.note}
            </span>
          )}
        </div>

        <div
          className="flex shrink-0 items-center gap-0.5"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <Button
            variant="ghost"
            size="sm"
            className="mr-1 bg-selected font-medium text-foreground hover:bg-brand/15 hover:text-foreground"
            disabled={isConnecting}
            title={action}
            aria-label={action}
            onClick={(e) => onConnect(host, { forceNew: e.ctrlKey || e.metaKey })}
          >
            {isConnecting ? <Loader2 className="size-3.5 animate-spin" /> : <Terminal className="size-3.5" />}
            {activeSessionCount > 0 ? (isZh ? '返回' : 'Resume') : isZh ? '连接' : 'Connect'}
          </Button>
          <Button variant="ghost" size="icon-sm" disabled={isConnecting} title={isZh ? '分屏打开' : 'Open in split'} aria-label={isZh ? '分屏打开' : 'Open in split'} onClick={() => onOpenInSplit(host)}>
            <Columns2 className="size-3.5" />
          </Button>
          <Button variant="ghost" size="icon-sm" title={isZh ? '编辑主机' : 'Edit host'} aria-label={isZh ? '编辑主机' : 'Edit host'} onClick={() => onEdit(host.id)}>
            <Pencil className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            data-host-menu-trigger={host.id}
            aria-label={isZh ? '更多操作' : 'More actions'}
            aria-expanded={isMenuOpen}
            className={cn(isMenuOpen && 'bg-hover text-foreground')}
            onPointerEnter={(e) => {
              if (e.pointerType !== 'mouse') return
              onHoverHostMenuEnter(host, e.currentTarget)
            }}
            onPointerLeave={(e) => {
              if (e.pointerType !== 'mouse') return
              onHoverHostMenuLeave()
            }}
            onClick={(e) => onClickHostMenu(host, e.currentTarget)}
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  )
})

const HostMonitorBoardCard = React.memo(function HostMonitorBoardCard({
  host,
  isChecked,
  isSelected,
  isConnecting,
  metricsEnabled,
  privacyMask,
  isZh,
  onEnableMetrics,
  onSelect,
  onToggleChecked,
  onConnect,
  onOpenInSplit,
  onEdit,
  onOpenHostMenu,
  isMenuOpen,
  onHoverHostMenuEnter,
  onHoverHostMenuLeave,
  onClickHostMenu
}: {
  host: HostSummary
  isChecked: boolean
  isSelected: boolean
  isConnecting: boolean
  metricsEnabled: boolean
  privacyMask: boolean
  isZh: boolean
  onEnableMetrics: () => void
  onSelect: (hostId: string) => void
  onToggleChecked: (hostId: string, checked: boolean) => void
  onConnect: (host: HostSummary, opts?: { forceNew?: boolean }) => void
  onOpenInSplit: (host: HostSummary) => void
  onEdit: (hostId: string) => void
  onOpenHostMenu: (host: HostSummary, x: number, y: number) => void
  isMenuOpen: boolean
  onHoverHostMenuEnter: (host: HostSummary, el: HTMLElement) => void
  onHoverHostMenuLeave: () => void
  onClickHostMenu: (host: HostSummary, el: HTMLElement) => void
}) {
  const probe = useHostProbesStore((s) => s.probes[host.id])
  const metrics = probe?.metrics
  const [series, setSeries] = useState<{ cpu: number[]; mem: number[] }>(() => {
    const cached = monitorSparkHistory.get(host.id)
    return cached ? { cpu: cached.cpu, mem: cached.mem } : { cpu: [], mem: [] }
  })

  useEffect(() => {
    let entry = monitorSparkHistory.get(host.id)
    if (!entry) {
      entry = { cpu: [], mem: [], lastProbeRef: null }
      monitorSparkHistory.set(host.id, entry)
    }
    if (probe?.reachable && probe.metrics && probe !== entry.lastProbeRef) {
      entry.lastProbeRef = probe
      entry.cpu = [...entry.cpu.slice(-15), Math.min(100, Math.max(0, probe.metrics.cpuPercent || 0))]
      entry.mem = [...entry.mem.slice(-15), Math.min(100, Math.max(0, probe.metrics.memPercent || 0))]
    }
    setSeries((prev) =>
      prev.cpu === entry!.cpu && prev.mem === entry!.mem
        ? prev
        : { cpu: entry!.cpu, mem: entry!.mem }
    )
  }, [host.id, probe])

  const cpuPath = useMemo(() => buildSparklinePaths(series.cpu, 220, 44), [series.cpu])
  const memPath = useMemo(() => buildSparklinePaths(series.mem, 220, 44), [series.mem])

  return (
    <div
      data-host-id={host.id}
      data-selectable-host="true"
      onClick={() => onSelect(host.id)}
      onDoubleClick={(e) => onConnect(host, { forceNew: e.ctrlKey || e.metaKey })}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onSelect(host.id)
        onOpenHostMenu(host, e.clientX, e.clientY)
      }}
      className={cn(
        'group/mcard relative flex flex-col gap-2.5 overflow-hidden rounded-xl border p-3.5 cursor-pointer select-none transition-[transform,border-color,background-color,box-shadow] duration-150 ease-[var(--ease-out)] hover:-translate-y-0.5 hover:shadow-[0_8px_20px_-8px_rgba(15,23,42,0.18)]',
        isSelected || isChecked
          ? 'border-brand/60 bg-selected shadow-[var(--shadow-card)]'
          : host.isProduction
            ? 'border-danger/35 bg-surface-3 shadow-[var(--shadow-card)] hover:border-danger/55'
            : 'border-line-subtle bg-surface-3 shadow-[var(--shadow-card)] hover:border-line-strong'
      )}
    >
      <div className="flex items-center gap-2.5">
        <DistroAvatar
          osName={probe?.osName}
          osHint={host.osHint}
          hostName={host.name}
          tags={host.tags}
          size={32}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={cn('size-2 shrink-0 rounded-full', !probe ? 'bg-subtle-foreground/45' : probe.reachable ? 'bg-success' : 'bg-danger')} />
            <span className="truncate text-base font-semibold text-foreground" title={host.name}>{host.name}</span>
            <HostGuardBadges host={host} isZh={isZh} />
          </div>
          <div className="truncate font-mono text-xs text-subtle-foreground tabular-nums">
            {formatHostAddress(host.host, host.port, privacyMask)}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <LatencyCell probe={probe} />
          <Checkbox checked={isChecked} aria-label={isZh ? `选择 ${host.name}` : `Select ${host.name}`} onCheckedChange={(v) => onToggleChecked(host.id, Boolean(v))} />
        </div>
      </div>

      {/* 手写 SVG 双趋势曲线画布 */}
      <div className="relative h-12 w-full overflow-hidden rounded-lg border border-line-subtle bg-surface-2/80">
        {metrics && probe?.reachable ? (
          <>
            <svg viewBox="0 0 220 44" preserveAspectRatio="none" className="size-full">
              {memPath.area && (
                <>
                  <path d={memPath.area} fill="color-mix(in srgb, var(--status-success-fg) 14%, transparent)" />
                  <path d={memPath.line} fill="none" stroke="var(--status-success-fg)" strokeWidth="1.4" />
                </>
              )}
              {cpuPath.area && (
                <>
                  <path d={cpuPath.area} fill="color-mix(in srgb, var(--brand) 18%, transparent)" />
                  <path d={cpuPath.line} fill="none" stroke="var(--brand)" strokeWidth="1.6" />
                </>
              )}
            </svg>
            <div className="pointer-events-none absolute top-1 right-1.5 flex items-center gap-2 rounded-sm bg-surface-2/80 px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <span className="size-1.5 rounded-full bg-brand" />
                <span>CPU</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="size-1.5 rounded-full bg-success" />
                <span>MEM</span>
              </span>
            </div>
          </>
        ) : !metricsEnabled && (!probe || probe.reachable) ? (
          <div
            className="flex h-full items-center justify-center"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <Button variant="secondary" size="xs" onClick={onEnableMetrics}>
              <Activity className="size-3" />
              <span>{isZh ? '开启实时采样' : 'Enable Sampling'}</span>
            </Button>
          </div>
        ) : (
          <div className="flex h-full items-center justify-center px-2 text-xs text-subtle-foreground">
            <span className="truncate">
              {!probe
                ? isZh ? '等待探针采集…' : 'Sampling…'
                : probe.reachable
                  ? isZh ? '采集中…' : 'Sampling…'
                  : visibleProbeError(probe, privacyMask) || (isZh ? '离线' : 'Offline')}
            </span>
          </div>
        )}
      </div>

      {/* CPU / MEM / 磁盘 / 网速明细 */}
      {metrics && probe?.reachable ? (
        <div className="space-y-1.5">
          <div className="grid grid-cols-2 items-center gap-x-3">
            <MetricProgressCell label={`${isZh ? '核' : 'CPU'}${metrics.cpuCores > 0 ? `(${metrics.cpuCores}C)` : ''}`} pct={metrics.cpuPercent} compact />
            <MetricProgressCell label={`${isZh ? '内' : 'MEM'}${metrics.memTotalBytes > 0 ? `(${fmtBytesShort(metrics.memTotalBytes)})` : ''}`} pct={metrics.memPercent} compact />
          </div>
          <div className="flex items-center justify-between gap-2 pt-0.5 font-mono text-xs tabular-nums">
            <span className="whitespace-nowrap text-muted-foreground">
              {isZh ? '磁盘' : 'Disk'}{metrics.diskTotalBytes > 0 ? `(${fmtBytesShort(metrics.diskTotalBytes)})` : ''} <span className={metricLevelColor(metrics.diskPercent).text}>{metrics.diskPercent.toFixed(0)}%</span>
            </span>
            <span className="inline-flex items-center gap-2 whitespace-nowrap">
              <span className="text-metric-net-up">↑{fmtRateShort(metrics.netTxBytesPerSec)}</span>
              <span className="text-metric-net-down">↓{fmtRateShort(metrics.netRxBytesPerSec)}</span>
            </span>
          </div>
        </div>
      ) : (
        <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-subtle-foreground">
          <span
            className="min-w-0 flex-1 truncate"
            title={probe?.osName || host.osHint || (isZh ? 'SSH 主机' : 'SSH Host')}
          >
            {probe?.osName || host.osHint || (isZh ? 'SSH 主机' : 'SSH Host')}
          </span>
          <span className="shrink-0">—</span>
        </div>
      )}

      <div className="mt-auto flex items-center justify-between gap-2 border-t border-line-subtle pt-2" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-0.5">
          <Button size="icon-sm" variant="ghost" title={isZh ? '编辑主机' : 'Edit host'} aria-label={isZh ? '编辑主机' : 'Edit host'} onClick={() => onEdit(host.id)}>
            <Pencil className="size-3.5" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            data-host-menu-trigger={host.id}
            aria-label={isZh ? '更多操作' : 'More actions'}
            aria-expanded={isMenuOpen}
            className={cn(isMenuOpen && 'bg-hover text-foreground')}
            onPointerEnter={(e) => {
              if (e.pointerType !== 'mouse') return
              onHoverHostMenuEnter(host, e.currentTarget)
            }}
            onPointerLeave={(e) => {
              if (e.pointerType !== 'mouse') return
              onHoverHostMenuLeave()
            }}
            onClick={(e) => onClickHostMenu(host, e.currentTarget)}
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="secondary" disabled={isConnecting} onClick={() => onOpenInSplit(host)}>
            <Columns2 className="size-3.5" />
            <span>{isZh ? '分屏' : 'Split'}</span>
          </Button>
          <Button size="sm" variant="secondary" disabled={isConnecting} onClick={(e) => onConnect(host, { forceNew: e.ctrlKey || e.metaKey })}>
            {isConnecting ? <Loader2 className="size-3.5 animate-spin" /> : <Terminal className="size-3.5" />}
            <span>{isZh ? '连接' : 'Connect'}</span>
          </Button>
        </div>
      </div>
    </div>
  )
})

type ContextMenuState =
  | { kind: 'host'; host: HostSummary; x: number; y: number; source?: 'context' | 'hover' | 'click'; anchorRect?: MenuAnchorRect }
  | { kind: 'group'; group: Group; x: number; y: number; source?: 'context' | 'click' }
  | null

interface MenuEntry {
  key: string
  label?: string
  icon?: ComponentType<{ className?: string }>
  iconClass?: string
  bold?: boolean
  danger?: boolean
  divider?: boolean
  onSelect?: () => void
}

function SharedContextMenu({
  menu,
  flatGroups,
  activeSessionCountByHost,
  isZh,
  onClose,
  onMenuPointerEnter,
  onMenuPointerLeave,
  onConnect,
  onOpenInSplit,
  onEditHost,
  onDuplicateHost,
  onToggleFavorite,
  onCopyAddress,
  onCopySshCommand,
  onCopyConnInfo,
  onMoveHostToGroup,
  onDeleteHost,
  onNewHostInGroup,
  onNewSubGroup,
  onRenameGroup,
  onDeleteGroup
}: {
  menu: ContextMenuState
  flatGroups: FlatGroupOption[]
  activeSessionCountByHost: Record<string, number>
  isZh: boolean
  onClose: () => void
  onMenuPointerEnter?: () => void
  onMenuPointerLeave?: () => void
  onConnect: (host: HostSummary, opts?: { forceNew?: boolean }) => void
  onOpenInSplit: (host: HostSummary) => void
  onEditHost: (hostId: string) => void
  onDuplicateHost: (host: HostSummary) => void
  onToggleFavorite: (host: HostSummary) => void
  onCopyAddress: (host: HostSummary) => void
  onCopySshCommand: (host: HostSummary) => void
  onCopyConnInfo: (hostId: string, includeSecret: boolean) => void
  onMoveHostToGroup: (hostIds: string[], groupId: string) => void
  onDeleteHost: (host: HostSummary) => void
  onNewHostInGroup: (groupId: string) => void
  onNewSubGroup: (parent: Group) => void
  onRenameGroup: (group: Group) => void
  onDeleteGroup: (group: Group) => void
}) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [layout, setLayout] = useState<{ left: number; top: number; flippedUp: boolean; ready: boolean }>({
    left: -9999,
    top: -9999,
    flippedUp: false,
    ready: false
  })
  const submenu = useSubmenuController()

  useEffect(() => {
    submenu.resetSubmenu()
  }, [menu, submenu.resetSubmenu])

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) {
      setLayout((prev) =>
        !prev.ready && prev.left === -9999
          ? prev
          : { left: -9999, top: -9999, flippedUp: false, ready: false }
      )
      return
    }
    const rect = menuRef.current.getBoundingClientRect()
    const margin = 8

    if (menu.kind === 'host' && menu.anchorRect) {
      const a = menu.anchorRect
      const left = Math.max(margin, Math.min(a.right - rect.width, window.innerWidth - rect.width - margin))
      const fitsBelow = a.bottom + 4 + rect.height + margin <= window.innerHeight
      const fitsAbove = a.top - 4 - rect.height >= margin
      const flippedUp = !fitsBelow && fitsAbove
      const top = flippedUp
        ? Math.max(margin, a.top - 4 - rect.height)
        : Math.max(margin, Math.min(a.bottom + 4, window.innerHeight - rect.height - margin))
      setLayout({ left, top, flippedUp, ready: true })
      return
    }

    setLayout({
      left: Math.min(Math.max(margin, menu.x), Math.max(margin, window.innerWidth - rect.width - margin)),
      top: Math.min(Math.max(margin, menu.y), Math.max(margin, window.innerHeight - rect.height - margin)),
      flippedUp: false,
      ready: true
    })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const targetEl = e.target instanceof Element ? e.target : null
      if (targetEl?.closest(`[${ARC_FLOATING_MENU_ATTR}="true"]`)) return
      if (menu.kind === 'host' && targetEl?.closest(`[data-host-menu-trigger="${menu.host.id}"]`)) return
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return
      onClose()
    }
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onScroll = (e: Event) => {
      if (menu.source !== 'hover') return
      const targetEl = e.target instanceof Element ? e.target : null
      if (targetEl?.closest(`[${ARC_FLOATING_MENU_ATTR}="true"]`)) return
      onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onClose)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu, onClose])

  if (!menu) return null

  const runAction = (fn: () => void) => () => {
    onClose()
    fn()
  }

  const hostEntries: MenuEntry[] =
    menu.kind === 'host'
      ? [
          {
            key: 'connect',
            icon: PlayCircle,
            label:
              (activeSessionCountByHost[menu.host.id] ?? 0) > 0
                ? isZh ? '切换到活跃会话' : 'Switch to Active Session'
                : isZh ? '连接主机' : 'Connect Host',
            bold: true,
            onSelect: runAction(() => onConnect(menu.host))
          },
          ...((activeSessionCountByHost[menu.host.id] ?? 0) > 0
            ? [{ key: 'new-sess', icon: Plus, label: isZh ? '新建独立会话' : 'New Separate Session', onSelect: runAction(() => onConnect(menu.host, { forceNew: true })) }]
            : []),
          { key: 'split', icon: Columns2, label: isZh ? '右侧分屏打开' : 'Open in Split Pane', onSelect: runAction(() => onOpenInSplit(menu.host)) },
          { key: 'div-1', divider: true },
          { key: 'edit', icon: Pencil, label: isZh ? '编辑主机' : 'Edit Host', onSelect: runAction(() => onEditHost(menu.host.id)) },
          { key: 'dup', icon: Copy, label: isZh ? '复制主机' : 'Duplicate Host', onSelect: runAction(() => onDuplicateHost(menu.host)) },
          {
            key: 'fav',
            icon: Star,
            iconClass: menu.host.favorite ? 'fill-warning text-warning!' : undefined,
            label: menu.host.favorite
              ? isZh ? '取消收藏' : 'Remove Favorite'
              : isZh ? '加入收藏' : 'Add Favorite',
            onSelect: runAction(() => onToggleFavorite(menu.host))
          }
        ]
      : []

  const hostBottomEntries: MenuEntry[] =
    menu.kind === 'host'
      ? [
          { key: 'div-2', divider: true },
          { key: 'copy-addr', icon: Copy, label: isZh ? '复制地址' : 'Copy Address', onSelect: runAction(() => onCopyAddress(menu.host)) },
          { key: 'copy-cmd', icon: Terminal, label: isZh ? '复制 SSH 命令' : 'Copy SSH Command', onSelect: runAction(() => onCopySshCommand(menu.host)) },
          { key: 'copy-info', icon: Server, label: isZh ? '复制连接信息' : 'Copy Connection Info', onSelect: runAction(() => onCopyConnInfo(menu.host.id, false)) },
          { key: 'copy-secret', icon: KeyRound, label: isZh ? '复制连接信息（含密码）' : 'Copy Info (with Secret)', onSelect: runAction(() => onCopyConnInfo(menu.host.id, true)) },
          { key: 'div-3', divider: true },
          { key: 'del', icon: Trash2, label: isZh ? '删除主机' : 'Delete Host', danger: true, onSelect: runAction(() => onDeleteHost(menu.host)) }
        ]
      : []

  const groupEntries: MenuEntry[] =
    menu.kind === 'group'
      ? [
          { key: 'new-host', icon: Plus, label: isZh ? '新建主机' : 'New Host', onSelect: runAction(() => onNewHostInGroup(menu.group.id)) },
          { key: 'new-sub', icon: FolderPlus, label: isZh ? '新建子分组' : 'New Subgroup', onSelect: runAction(() => onNewSubGroup(menu.group)) },
          { key: 'rename', icon: Pencil, label: isZh ? '重命名分组' : 'Rename Group', onSelect: runAction(() => onRenameGroup(menu.group)) },
          { key: 'div-g', divider: true },
          { key: 'del-g', icon: Trash2, label: isZh ? '删除分组' : 'Delete Group', danger: true, onSelect: runAction(() => onDeleteGroup(menu.group)) }
        ]
      : []

  const renderEntry = (entry: MenuEntry) => {
    if (entry.divider) return <div key={entry.key} className="my-1 h-px bg-line-subtle" />
    const Icon = entry.icon
    return (
      <button
        key={entry.key}
        type="button"
        role="menuitem"
        onPointerEnter={submenu.handleItemPointerEnter}
        onClick={entry.onSelect}
        className={cn(
          'flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-base outline-hidden select-none transition-[color,background-color,transform] duration-115 active:scale-[0.985] [&_svg]:size-3.5 [&_svg]:shrink-0',
          entry.danger
            ? 'text-danger hover:bg-[var(--status-danger-bg)] focus-visible:bg-[var(--status-danger-bg)] [&_svg]:text-danger'
            : 'text-popover-foreground hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground [&_svg]:text-muted-foreground',
          entry.bold && 'font-medium'
        )}
      >
        {Icon && <Icon className={entry.iconClass} />}
        <span>{entry.label}</span>
      </button>
    )
  }

  const showHoverBridge = menu.kind === 'host' && menu.source === 'hover' && Boolean(menu.anchorRect) && layout.ready

  return createPortal(
    <div
      {...{ [ARC_FLOATING_MENU_ATTR]: 'true' }}
      style={{
        left: layout.left,
        top: layout.top,
        visibility: layout.ready ? 'visible' : 'hidden'
      }}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return
        onMenuPointerEnter?.()
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse') return
        onMenuPointerLeave?.()
      }}
      onPointerMove={(e) => {
        if (e.pointerType !== 'mouse') return
        submenu.handleMenuPointerMove({ x: e.clientX, y: e.clientY })
      }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 overflow-visible"
    >
      {showHoverBridge && (
        <div
          aria-hidden="true"
          className={cn('absolute inset-x-0 h-2', layout.flippedUp ? '-bottom-2' : '-top-2')}
        />
      )}
      <div
        ref={menuRef}
        role="menu"
        data-state={layout.ready ? 'open' : undefined}
        className="min-w-48 rounded-lg p-1 text-popover-foreground shadow-[var(--shadow-popover)] arc-glass-popover arc-popover-anim"
      >
        {menu.kind === 'host' ? (
          <>
            {hostEntries.map(renderEntry)}
            <FloatingContextSubMenu
              icon={<FolderInput />}
              label={isZh ? '移动到分组' : 'Move to Group'}
              open={submenu.activeSubId === 'move-group'}
              onOpen={() => submenu.openSubmenuImmediate('move-group')}
              onClose={() => submenu.closeSubmenuById('move-group')}
              onTriggerPointerEnter={(e) => submenu.handleSubTriggerPointerEnter('move-group', e)}
              onMenuPointerEnter={onMenuPointerEnter}
              onMenuPointerLeave={onMenuPointerLeave}
              onAnchorPointerMove={(pt) => submenu.handleTriggerPointerMove('move-group', pt)}
              onSubmenuRectChange={submenu.handleSubmenuRectChange}
              onPanelPointerEnter={submenu.handleSubPanelPointerEnter}
            >
              <button
                type="button"
                role="menuitem"
                className={cn(
                  'flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-base outline-hidden select-none transition-colors hover:bg-accent hover:text-accent-foreground',
                  !menu.host.groupId ? 'font-medium text-foreground' : 'text-popover-foreground'
                )}
                onClick={runAction(() => onMoveHostToGroup([menu.host.id], ''))}
              >
                <span className="min-w-0 flex-1 truncate">{isZh ? '不分组' : 'Ungrouped'}</span>
                {!menu.host.groupId && <Check className="ml-auto size-3.5 shrink-0 text-brand" />}
              </button>
              {flatGroups.length > 0 && <div className="my-1 h-px bg-line-subtle" />}
              {flatGroups.map((g) => {
                const isCurrent = menu.host.groupId === g.id
                return (
                  <button
                    key={g.id}
                    type="button"
                    role="menuitem"
                    style={{ paddingLeft: `${g.depth * 12 + 8}px` }}
                    className={cn(
                      'flex h-7 w-full cursor-pointer items-center gap-1 rounded-md pr-2 text-left text-base outline-hidden select-none transition-colors hover:bg-accent hover:text-accent-foreground',
                      isCurrent ? 'font-medium text-foreground' : 'text-popover-foreground'
                    )}
                    onClick={runAction(() => onMoveHostToGroup([menu.host.id], g.id))}
                  >
                    {g.depth > 0 && <span className="shrink-0 text-subtle-foreground">└</span>}
                    <span className="min-w-0 flex-1 truncate">{g.name}</span>
                    {isCurrent && <Check className="ml-auto size-3.5 shrink-0 text-brand" />}
                  </button>
                )
              })}
            </FloatingContextSubMenu>
            {hostBottomEntries.map(renderEntry)}
          </>
        ) : (
          groupEntries.map(renderEntry)
        )}
      </div>
    </div>,
    document.body
  )
}

function DeleteHostList({ hosts, mask, hiddenCount }: { hosts: HostSummary[]; mask: boolean; hiddenCount: number }) {
  const { isZh } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const rows = useVirtualizer({
    count: hosts.length,
    getScrollElement: () => ref.current,
    estimateSize: () => 32,
    overscan: 3
  })
  return (
    <div ref={ref} tabIndex={0} className="max-h-48 overflow-y-auto rounded-md border border-line-subtle">
      <div role="list" className="relative" style={{ height: rows.getTotalSize() }}>
        {rows.getVirtualItems().map(({ index, start }) => {
          const host = hosts[index]
          const address = formatHostAddress(host.host, host.port, mask)
          return (
            <div role="listitem" key={host.id} aria-posinset={index + 1} aria-setsize={hosts.length}
              style={{ transform: `translateY(${start}px)` }}
              className="absolute inset-x-0 top-0 flex h-8 items-center gap-2 px-3 text-sm even:bg-surface-3">
              <span className="min-w-0 truncate font-medium" title={host.name}>{host.name}</span>
              {index < hiddenCount && <span className="shrink-0 text-warning">{isZh ? '已隐藏' : 'Hidden'}</span>}
              <span className="ml-auto max-w-1/2 truncate font-mono text-muted-foreground" title={address}>{address}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export const HostManagerView = React.memo(function HostManagerView({ visible }: { visible: boolean }) {
  const { t, isZh } = useI18n()
  const {
    groups, hosts, prefs, loading, hasLoaded, loadFailed, selectedNav, searchQuery, searchScope, setSelectedNav, setSearchQuery, setSearchScope,
    refreshList, saveGroup, deleteGroup, deleteHost, deleteHosts, duplicateHost, toggleFavorite, updatePrefs, probeHosts, syncProbingLoop, stopProbingLoop
  } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups, hosts: s.hosts, prefs: s.prefs, loading: s.loading, hasLoaded: s.hasLoaded, loadFailed: s.loadFailed, selectedNav: s.selectedNav, searchQuery: s.searchQuery,
      searchScope: s.searchScope, setSelectedNav: s.setSelectedNav, setSearchQuery: s.setSearchQuery, setSearchScope: s.setSearchScope,
      refreshList: s.refreshList, saveGroup: s.saveGroup, deleteGroup: s.deleteGroup, deleteHost: s.deleteHost, deleteHosts: s.deleteHosts,
      duplicateHost: s.duplicateHost, toggleFavorite: s.toggleFavorite, updatePrefs: s.updatePrefs, probeHosts: s.probeHosts,
      syncProbingLoop: s.syncProbingLoop, stopProbingLoop: s.stopProbingLoop
    }))
  )

  const sessions = useSessionsStore((s) => s.sessions)
  const activeSessionCountByHost = useMemo(() => {
    const map: Record<string, number> = {}
    for (const sess of sessions) {
      if (sess.hostId && (sess.status === 'connected' || sess.status === 'connecting')) {
        map[sess.hostId] = (map[sess.hostId] ?? 0) + 1
      }
    }
    return map
  }, [sessions])

  const isMobile = useIsMobileViewport()
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false)

  const mainSectionRef = useRef<HTMLElement | null>(null)
  const [mainWidth, setMainWidth] = useState(0)
  useEffect(() => {
    const el = mainSectionRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let lastWidth = Math.round(el.clientWidth)
    setMainWidth(lastWidth)

    let rafId = 0
    let debounceTimer = 0
    const commitWidth = () => {
      const next = Math.round(el.clientWidth)
      if (next === lastWidth) return
      lastWidth = next
      React.startTransition(() => setMainWidth(next))
    }
    const scheduleUpdate = () => {
      if (debounceTimer) window.clearTimeout(debounceTimer)
      debounceTimer = window.setTimeout(() => {
        debounceTimer = 0
        if (rafId) window.cancelAnimationFrame(rafId)
        rafId = window.requestAnimationFrame(() => {
          rafId = 0
          commitWidth()
        })
      }, 90)
    }
    const ro = new ResizeObserver(scheduleUpdate)
    ro.observe(el)
    return () => {
      ro.disconnect()
      if (debounceTimer) window.clearTimeout(debounceTimer)
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [])

  useEffect(() => {
    if (!isMobile && mobileDrawerOpen) setMobileDrawerOpen(false)
  }, [isMobile, mobileDrawerOpen])

  const [moreMenuOpen, setMoreMenuOpen] = useState(false)

  const [pageVisible, setPageVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible'
  )
  useEffect(() => {
    const onVisibility = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  const groupNameById = useMemo(() => {
    const map: Record<string, string> = {}
    for (const g of groups) map[g.id] = g.name
    return map
  }, [groups])

  const favoriteHosts = useMemo(() => hosts.filter((h) => h.favorite), [hosts])
  const recentHosts = useMemo(
    () => hosts.filter((h) => h.lastConnectedAt > 0).sort((a, b) => b.lastConnectedAt - a.lastConnectedAt).slice(0, 15),
    [hosts]
  )
  const frequentHosts = useMemo(
    () => hosts.filter((h) => h.useCount > 0).sort((a, b) => b.useCount - a.useCount).slice(0, 15),
    [hosts]
  )

  const navHosts = useMemo(() => {
    switch (selectedNav) {
      case 'all': return hosts
      case 'favorites': return favoriteHosts
      case 'recent': return recentHosts
      case 'frequent': return frequentHosts
      default: {
        const groupIds = collectDescendantGroupIds(groups, selectedNav)
        return hosts.filter((host) => groupIds.has(host.groupId))
      }
    }
  }, [selectedNav, hosts, favoriteHosts, recentHosts, frequentHosts, groups])

  const filteredHosts = useMemo(() => {
    if (!searchQuery.trim()) return navHosts
    const matches = createHostMatcher(searchQuery)
    const base = searchScope === 'all' ? hosts : navHosts
    return base.filter((host) => matches(host, groupNameById[host.groupId]))
  }, [navHosts, hosts, searchQuery, searchScope, groupNameById])

  const hostViewMode: HostViewMode = prefs.hostViewMode || 'grid'
  const [treeCollapsedGroups, setTreeCollapsedGroups] = useState<Record<string, boolean>>({})

  // 空白区鼠标拖拽框选多选（Marquee）
  const [marqueeRect, setMarqueeRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const marqueeStartRef = useRef<{
    clientX: number
    clientY: number
    additive: boolean
    baseSelected: Set<string>
    active: boolean
  } | null>(null)

  const handleMarqueePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (isMobile || e.button !== 0) return
      const target = e.target as HTMLElement | null
      if (!target) return
      if (
        target.closest(
          'button, input, textarea, select, a, [role="checkbox"], [role="menuitem"], [data-host-id], [data-no-marquee="true"]'
        )
      ) {
        return
      }
      marqueeStartRef.current = {
        clientX: e.clientX,
        clientY: e.clientY,
        additive: e.ctrlKey || e.metaKey || e.shiftKey,
        baseSelected: new Set(checkedSetRef.current),
        active: false
      }
    },
    [isMobile]
  )

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const st = marqueeStartRef.current
      const container = tableScrollRef.current
      if (!st || !container) return
      const dx = Math.abs(e.clientX - st.clientX)
      const dy = Math.abs(e.clientY - st.clientY)
      if (!st.active && dx < 6 && dy < 6) return
      st.active = true

      const cRect = container.getBoundingClientRect()
      const x1 = Math.min(st.clientX, e.clientX)
      const y1 = Math.min(st.clientY, e.clientY)
      const x2 = Math.max(st.clientX, e.clientX)
      const y2 = Math.max(st.clientY, e.clientY)

      setMarqueeRect({
        left: x1 - cRect.left + container.scrollLeft,
        top: y1 - cRect.top + container.scrollTop,
        width: x2 - x1,
        height: y2 - y1
      })

      const nextSet = st.additive ? new Set(st.baseSelected) : new Set<string>()
      const nodes = container.querySelectorAll<HTMLElement>('[data-host-id]')
      nodes.forEach((node) => {
        const id = node.dataset.hostId
        if (!id) return
        const r = node.getBoundingClientRect()
        const hit = !(r.right < x1 || r.left > x2 || r.bottom < y1 || r.top > y2)
        if (hit) nextSet.add(id)
      })
      setCheckedIds(Array.from(nextSet))
    }

    const onUp = () => {
      if (marqueeStartRef.current) {
        marqueeStartRef.current = null
        setMarqueeRect(null)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])
  const quickConnect = useMemo(() => detectQuickConnect(searchQuery), [searchQuery])
  const groupTree = useMemo(() => buildGroupTree(groups, hosts), [groups, hosts])
  const flatGroups = useMemo(() => flattenGroupTree(groupTree), [groupTree])
  const searchingEverywhere = Boolean(searchQuery.trim()) && searchScope === 'all'
  const currentNavTitle = useMemo(() => {
    if (searchingEverywhere) return t('hosts.allHosts')
    const staticNames: Record<string, string> = {
      all: t('hosts.allHosts'),
      favorites: t('hosts.favorites'),
      recent: t('hosts.recent'),
      frequent: t('hosts.frequent')
    }
    return staticNames[selectedNav] ?? groups.find((g) => g.id === selectedNav)?.name ?? t('hosts.allHosts')
  }, [selectedNav, groups, t, searchingEverywhere])

  const probeTargetIds = useMemo(() => navHosts.map((h) => h.id), [navHosts])
  const probeTargetKey = useMemo(() => probeTargetIds.join(','), [probeTargetIds])
  const probeTargetIdsRef = useRef<string[]>(probeTargetIds)
  probeTargetIdsRef.current = probeTargetIds

  const [checkedIds, setCheckedIds] = useState<string[]>([])
  const checkedSet = useMemo(() => new Set(checkedIds), [checkedIds])
  const checkedSetRef = useRef(checkedSet)
  checkedSetRef.current = checkedSet

  const [selectedHostId, setSelectedHostId] = useState<string | null>(null)
  const quickConnectFocused = Boolean(quickConnect && !selectedHostId)
  const changeSearch = (value: string) => {
    setSelectedHostId(null)
    setSearchQuery(value)
  }
  const [probingNow, setProbingNow] = useState(false)
  const [connectingIds, setConnectingIds] = useState<Set<string>>(() => new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)
  const contextMenuRef = useRef<ContextMenuState>(null)
  contextMenuRef.current = contextMenu
  const hostHoverOpenTimerRef = useRef<number | null>(null)
  const hostHoverCloseTimerRef = useRef<number | null>(null)
  const hostHoverMenuIdRef = useRef(Symbol('host-more-menu'))

  const [groupDialogOpen, setGroupDialogOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<Group | null>(null)
  const [newGroupParent, setNewGroupParent] = useState<Group | null>(null)
  const [groupNameInput, setGroupNameInput] = useState('')
  const [splitPickerSource, setSplitPickerSource] = useState<HostSummary | null>(null)
  const [splitOpening, setSplitOpening] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState<
    | { kind: 'host'; host: HostSummary }
    | { kind: 'group'; group: Group }
    | { kind: 'batch'; hosts: HostSummary[]; hiddenCount: number }
    | null
  >(null)

  const tableScrollRef = useRef<HTMLDivElement | null>(null)
  const searchBoxRef = useRef<HTMLInputElement | null>(null)
  const [connectionDraft, setConnectionDraft] = useState('')

  useLayoutEffect(() => {
    if (tableScrollRef.current) tableScrollRef.current.scrollTop = 0
  }, [selectedNav, searchQuery, searchScope, hostViewMode])
  useEffect(() => {
    if (checkedIds.length === 0) return
    const valid = new Set(hosts.map((h) => h.id))
    const pruned = checkedIds.filter((id) => valid.has(id))
    if (pruned.length !== checkedIds.length) setCheckedIds(pruned)
  }, [hosts, checkedIds])

  const reloadHosts = useCallback(() => {
    void refreshList().catch((err) => {
      if (useHostsStore.getState().hasLoaded) toast.error(err instanceof Error ? err.message : String(err))
    })
  }, [refreshList])

  useEffect(() => {
    useHostsStore.getState().initEvents()
    useHostProbesStore.getState().initEvents()
    const st = useHostsStore.getState()
    if (!st.hasLoaded && !st.loading) {
      reloadHosts()
    }
  }, [reloadHosts])

  useEffect(() => {
    const ids = probeTargetIdsRef.current
    if (!visible || !pageVisible || ids.length === 0) {
      void stopProbingLoop().catch(() => {})
      return
    }
    const timerId = window.setTimeout(() => {
      void syncProbingLoop(ids).catch(() => {})
    }, 150)
    return () => {
      window.clearTimeout(timerId)
      void stopProbingLoop().catch(() => {})
    }
  }, [visible, pageVisible, probeTargetKey, prefs.showHostMetrics, syncProbingLoop, stopProbingLoop])

  const colVisibleSet = useMemo(() => new Set(prefs.visibleColumns), [prefs.visibleColumns])
  const columns = useMemo(() => ({
    address: colVisibleSet.has('address'),
    latency: colVisibleSet.has('latency'),
    metrics: colVisibleSet.has('metrics'),
    note: colVisibleSet.has('note')
  }), [colVisibleSet])
  const tableLayout = useMemo(() => buildTableLayout(columns, mainWidth), [columns, mainWidth])

  // 组标题和主机共用一个滚动窗口，方向键只遍历实际展开的主机。
  const tree = useMemo(() => {
    if (isMobile || hostViewMode !== 'tree') return null
    const buckets = new Map<string, HostSummary[]>()
    for (const host of filteredHosts) {
      const id = host.groupId || ''
      const list = buckets.get(id)
      if (list) list.push(host)
      else buckets.set(id, [host])
    }
    const rows: TreeRow[] = []
    const visibleHosts: HostSummary[] = []
    const rowIndices: number[] = []
    const addGroup = (id: string, title: string, depth: number) => {
      const list = buckets.get(id)
      if (!list) return
      buckets.delete(id)
      const indent = Math.min(depth, 4) * 14
      const collapsed = Boolean(treeCollapsedGroups[id])
      rows.push({ id, title, indent, collapsed, count: list.length })
      if (collapsed) return
      const layout = buildTableLayout(columns, mainWidth ? Math.max(360, mainWidth - 46 - indent) : 0)
      for (const host of list) {
        rowIndices.push(rows.length)
        visibleHosts.push(host)
        rows.push({ host, indent, layout, last: host === list[list.length - 1] })
      }
    }
    for (const g of flatGroups) addGroup(g.id, g.name, g.depth)
    addGroup('', t('hosts.ungrouped'), 0)
    for (const id of buckets.keys()) addGroup(id, t('hosts.ungrouped'), 0)
    return { rows, visibleHosts, rowIndices }
  }, [isMobile, hostViewMode, filteredHosts, flatGroups, treeCollapsedGroups, mainWidth, columns, t])
  const navigableHosts = tree?.visibleHosts ?? filteredHosts
  const highlightedId = selectedHostId ?? (!quickConnect && searchQuery.trim() ? navigableHosts[0]?.id : null)
  const isGridOrMonitor = !isMobile && (hostViewMode === 'grid' || hostViewMode === 'monitor')
  const rowCount = tree?.rows.length ?? filteredHosts.length
  const useVirtual = !isGridOrMonitor && rowCount > VIRTUALIZE_THRESHOLD
  const fallbackRowPx = DENSITY_ROW_PX[prefs.uiDensity] ?? 36
  const [cssRowHeightPx, setCssRowHeightPx] = useState(() => fallbackRowPx)

  useEffect(() => {
    const syncRowHeight = () => {
      const measured = readCssRowHeightPx(tableScrollRef.current, fallbackRowPx)
      setCssRowHeightPx((prev) => (prev === measured ? prev : measured))
    }
    syncRowHeight()
    const rafId = window.requestAnimationFrame(syncRowHeight)
    return () => window.cancelAnimationFrame(rafId)
  }, [prefs.uiDensity, prefs.uiFontSize, fallbackRowPx])

  const estimatedRowPx = useMemo(() => {
    const uiScale = Math.min(1.25, Math.max(0.85, (prefs.uiFontSize || 13) / 13))
    if (isMobile) return Math.ceil(MOBILE_CARD_SLOT_PX * uiScale)
    const needsTall = tableLayout.stackAddress
    const base = Math.max(cssRowHeightPx, needsTall ? 50 : 40)
    return Math.ceil(base * Math.max(1, uiScale))
  }, [isMobile, cssRowHeightPx, tableLayout.stackAddress, prefs.uiFontSize])

  const rowVirtualizer = useVirtualizer({
    count: useVirtual ? rowCount : 0,
    getScrollElement: () => tableScrollRef.current,
    estimateSize: (index) => {
      const row = tree?.rows[index]
      if (!row) return estimatedRowPx
      if (!('host' in row)) return 48
      return Math.max(estimatedRowPx, row.layout.stackAddress ? 50 : 40) + (row.last ? 5 : 0)
    },
    scrollPaddingStart: !isMobile && hostViewMode === 'list' ? 34 : 0,
    measureElement: (el) => Math.ceil(el.getBoundingClientRect().height),
    overscan: 10
  })

  useEffect(() => {
    if (useVirtual) rowVirtualizer.measure()
  }, [useVirtual, estimatedRowPx, hostViewMode, rowVirtualizer, tree])

  const minCardWidth = hostViewMode === 'monitor' ? 296 : 276
  // 未测宽和切到后台时仍走虚拟列表，避免瞬间挂载全部卡片。
  const gridCols = Math.max(1, Math.floor((mainWidth - 32 + 12) / (minCardWidth + 12)))
  const useGridVirtual = isGridOrMonitor && filteredHosts.length > GRID_VIRTUALIZE_THRESHOLD
  const gridRowVirtualizer = useVirtualizer({
    count: useGridVirtual ? Math.ceil(filteredHosts.length / gridCols) : 0,
    getScrollElement: () => tableScrollRef.current,
    estimateSize: () => (hostViewMode === 'monitor' ? 212 : 168),
    measureElement: (el) => Math.ceil(el.getBoundingClientRect().height),
    overscan: 4
  })

  useEffect(() => {
    if (useGridVirtual) gridRowVirtualizer.measure()
  }, [useGridVirtual, gridCols, hostViewMode, prefs.showHostMetrics, gridRowVirtualizer])

  const scrollHostIntoView = useCallback(
    (hostId: string, idx: number) => {
      if (useGridVirtual) {
        gridRowVirtualizer.scrollToIndex(Math.floor(idx / gridCols), { align: 'auto' })
      } else if (useVirtual) {
        rowVirtualizer.scrollToIndex(tree?.rowIndices[idx] ?? idx, { align: 'auto' })
      } else {
        tableScrollRef.current?.querySelector<HTMLElement>(`[data-host-id="${CSS.escape(hostId)}"]`)?.scrollIntoView({ block: 'nearest' })
      }
    },
    [tree, useGridVirtual, gridCols, gridRowVirtualizer, useVirtual, rowVirtualizer]
  )

  const activeGroupForCreate =
    selectedNav !== 'all' && selectedNav !== 'favorites' && selectedNav !== 'recent' && selectedNav !== 'frequent'
      ? selectedNav
      : ''

  const toggleColumn = useCallback(
    (key: string, checked: boolean) => {
      const next = new Set(prefs.visibleColumns)
      if (checked) next.add(key)
      else next.delete(key)
      void updatePrefs({ visibleColumns: Array.from(next) })
    },
    [prefs.visibleColumns, updatePrefs]
  )

  const allChecked = filteredHosts.length > 0 && filteredHosts.every((h) => checkedSet.has(h.id))
  const visibleChecked = useMemo(
    () => checkedSet.size > 0 ? navigableHosts.filter((host) => checkedSet.has(host.id)) : [],
    [navigableHosts, checkedSet]
  )
  const outside = checkedIds.length - visibleChecked.length
  const someChecked = visibleChecked.length > 0 && !allChecked
  const checkFiltered = (checked: boolean) => {
    const next = new Set(checkedIds)
    for (const host of filteredHosts) {
      if (checked) next.add(host.id)
      else next.delete(host.id)
    }
    setCheckedIds(Array.from(next))
  }

  const setConnecting = (ids: string[], busy: boolean) => {
    setConnectingIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) busy ? next.add(id) : next.delete(id)
      return next
    })
  }

  const handleConnect = useCallback(async (row: HostSummary, opts?: { forceNew?: boolean }) => {
    setConnecting([row.id], true)
    try {
      await useSessionsStore.getState().connectHost(row.id, {
        openFiles: row.openFilesByDefault,
        openMonitor: row.openMonitorByDefault,
        reuseExisting: !opts?.forceNew
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConnecting([row.id], false)
    }
  }, [])

  const handleConfirmDualSplit = useCallback(
    async (leftHost: HostSummary, rightHost: HostSummary) => {
      if (splitOpening) return
      setSplitOpening(true)
      const ids = leftHost.id === rightHost.id ? [leftHost.id] : [leftHost.id, rightHost.id]
      setConnecting(ids, true)
      try {
        const leftSession = await useSessionsStore.getState().connectHost(leftHost.id, {
          openFiles: true,
          openMonitor: false,
          reuseExisting: false
        })
        const afterLeft = useSessionsStore.getState()
        const tab = afterLeft.tabs.find(
          (t) => collectLeafPanes(t.root).some((l) => l.sessionId === leftSession.sessionId)
        )
        const leftLeaf = tab && collectLeafPanes(tab.root).find((l) => l.sessionId === leftSession.sessionId)
        if (tab && leftLeaf) {
          useSessionsStore.getState().setPaneVisibility(leftSession.sessionId, 'showFiles', true)
          const rightPaneId = await useSessionsStore.getState().splitPane(tab.tabId, leftLeaf.paneId, 'horizontal', { hostId: rightHost.id })
          if (rightPaneId) {
            const latestTab = useSessionsStore.getState().tabs.find((t) => t.tabId === tab.tabId)
            const rightLeaf = latestTab ? collectLeafPanes(latestTab.root).find((l) => l.paneId === rightPaneId) : null
            if (rightLeaf) useSessionsStore.getState().setPaneVisibility(rightLeaf.sessionId, 'showFiles', true)
          }
          useSessionsStore.getState().switchToTab(tab.tabId)
        }
        setSplitPickerSource(null)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setConnecting(ids, false)
        setSplitOpening(false)
      }
    },
    [splitOpening]
  )

  const checkedHosts = useMemo(() => {
    if (outside <= 0) return visibleChecked
    const seen = new Set(visibleChecked.map((h) => h.id))
    return visibleChecked.concat(hosts.filter((h) => checkedSet.has(h.id) && !seen.has(h.id)))
  }, [visibleChecked, hosts, checkedSet, outside])

  const reviewDeletion = () => {
    // 把当前列表外仍选中的主机排到最前，确认期间保持名单及顺序不变。
    const hidden = checkedHosts.slice(visibleChecked.length)
    setConfirmTarget({ kind: 'batch', hosts: hidden.concat(visibleChecked), hiddenCount: hidden.length })
  }

  const moveSelected = async (groupId: string) => {
    setBatchBusy(true)
    try {
      if (await moveHostsToGroupShared(checkedIds, groupId, isZh)) {
        setCheckedIds((current) => current.filter((id) => !checkedSet.has(id)))
      }
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchConnect = useCallback(async () => {
    if (checkedHosts.length === 0 || batchBusy) return
    setBatchBusy(true)
    const ids = checkedHosts.map((h) => h.id)
    setConnecting(ids, true)
    try {
      const failures = await useSessionsStore.getState().connectHostsStaggered(ids, { immediateNavigate: false })
      const okCount = ids.length - failures.size
      if (!failures.size) {
        toast.success(isZh ? `已连接 ${okCount} 台主机` : `Connected to ${okCount} hosts`)
      } else {
        const message = isZh
          ? `已连接 ${okCount} 台，保留 ${failures.size} 台失败主机供重试`
          : `Connected to ${okCount}. Kept ${failures.size} failed hosts selected for retry.`
        if (okCount) toast.warning(message)
        else toast.error(message)
      }
      const succeeded = new Set(ids.filter(id => !failures.has(id)))
      setCheckedIds(current => current.filter(id => !succeeded.has(id)))
    } finally {
      setConnecting(ids, false)
      setBatchBusy(false)
    }
  }, [checkedHosts, batchBusy, isZh])

  const handleBatchSplitOpen = useCallback(async () => {
    if (checkedHosts.length === 0 || batchBusy) return
    if (checkedHosts.length === 1) {
      setSplitPickerSource(checkedHosts[0])
      setCheckedIds([])
      return
    }
    const targets = checkedHosts.slice(0, 4)
    setBatchBusy(true)
    const ids = targets.map((h) => h.id)
    setConnecting(ids, true)
    try {
      const first = targets[0]
      const firstSession = await useSessionsStore.getState().connectHost(first.id)
      const tab = useSessionsStore.getState().tabs.find(t => t.primarySessionId === firstSession.sessionId)
      const tabId = tab?.tabId
      const pane1 = tab && collectLeafPanes(tab.root).find(l => l.sessionId === firstSession.sessionId)?.paneId
      if (!tabId || !pane1) return

      let pane2: string | null = null
      if (targets.length >= 2) {
        pane2 = await useSessionsStore
          .getState()
          .splitPane(tabId, pane1, 'horizontal', { hostId: targets[1].id })
          .catch((err) => {
            toast.error(`${targets[1].name}: ${err instanceof Error ? err.message : String(err)}`)
            return null
          })
      }
      if (targets.length === 3) {
        await useSessionsStore
          .getState()
          .splitPane(tabId, pane2 ?? pane1, 'vertical', { hostId: targets[2].id })
          .catch((err) => toast.error(`${targets[2].name}: ${err instanceof Error ? err.message : String(err)}`))
      } else if (targets.length === 4) {
        await Promise.allSettled([
          useSessionsStore.getState().splitPane(tabId, pane1, 'vertical', { hostId: targets[2].id }).catch((err) => toast.error(`${targets[2].name}: ${err instanceof Error ? err.message : String(err)}`)),
          pane2 ? useSessionsStore.getState().splitPane(tabId, pane2, 'vertical', { hostId: targets[3].id }).catch((err) => toast.error(`${targets[3].name}: ${err instanceof Error ? err.message : String(err)}`)) : Promise.resolve()
        ])
      }
      useSessionsStore.getState().switchToTab(tabId)
      if (checkedHosts.length > 4) toast.info('同页最多分屏打开 4 台，已打开前 4 台')
      setCheckedIds([])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConnecting(ids, false)
      setBatchBusy(false)
    }
  }, [checkedHosts, batchBusy])

  const handleProbeNow = useCallback(async () => {
    setProbingNow(true)
    try {
      await probeHosts(probeTargetIdsRef.current)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setProbingNow(false)
    }
  }, [probeHosts])

  const handleToggleMetrics = useCallback(
    async (val: boolean) => {
      if (val && !prefs.visibleColumns.includes('metrics')) {
        await updatePrefs({ showHostMetrics: val, visibleColumns: [...prefs.visibleColumns, 'metrics'] })
        return
      }
      await updatePrefs({ showHostMetrics: val })
    },
    [prefs.visibleColumns, updatePrefs]
  )

  const handleCopyAddress = useCallback(async (row: HostSummary) => {
    try {
      const addr = `${row.host}:${row.port}`
      if (await copyTextCrossPlatform(addr)) toast.success(`已复制 ${addr}`)
      else toast.error('剪贴板不可用')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleCopySshCommand = useCallback(async (row: HostSummary) => {
    try {
      const allHosts = useHostsStore.getState().hosts
      let privateKeyPath: string | undefined
      const jumpChain: HostSummary[] = []
      if (row.hasPrivateKey || row.jumpEnabled) {
        const fullCfg = await backendApi.getHostForEdit(row.id)
        privateKeyPath = fullCfg.auth?.privateKeyPath
        if (fullCfg.jump?.enabled && fullCfg.jump.hostId) {
          const visited = new Set<string>([row.id])
          let nextJumpId: string | undefined = fullCfg.jump.hostId
          while (nextJumpId && !visited.has(nextJumpId) && jumpChain.length < 8) {
            visited.add(nextJumpId)
            const hopSummary = allHosts.find((h) => h.id === nextJumpId)
            if (!hopSummary) break
            jumpChain.push(hopSummary)
            if (!hopSummary.jumpEnabled) break
            const hopCfg = await backendApi.getHostForEdit(hopSummary.id).catch(() => null)
            nextJumpId = hopCfg?.jump?.enabled ? hopCfg.jump.hostId : undefined
          }
        }
      }
      const cmd = buildSshCommand(row, { privateKeyPath, jumpChain })
      if (await copyTextCrossPlatform(cmd)) toast.success(`已复制命令：${cmd}`)
      else toast.error('剪贴板不可用')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleCopyConnInfo = useCallback(async (hostId: string, includeSecret: boolean) => {
    try {
      const text = await backendApi.copyConnectionInfo(hostId, includeSecret)
      if (await copyTextCrossPlatform(text)) toast.success(includeSecret ? '已复制连接信息（含密码）' : '已复制连接信息')
      else toast.error('剪贴板不可用')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleDragStartHost = useCallback((e: DragEvent<HTMLElement>, hostId: string) => {
    const draggingIds = checkedSetRef.current.has(hostId) ? Array.from(checkedSetRef.current) : [hostId]
    e.dataTransfer.setData(VAULT_HOST_DRAG_MIME, JSON.stringify(draggingIds))
    e.dataTransfer.effectAllowed = 'move'
  }, [])

  const openCreateGroupDialog = useCallback((parent: Group | null = null) => {
    setEditingGroup(null)
    setNewGroupParent(parent)
    setGroupNameInput('')
    setGroupDialogOpen(true)
  }, [])

  const openRenameGroupDialog = useCallback((grp: Group) => {
    setEditingGroup(grp)
    setNewGroupParent(null)
    setGroupNameInput(grp.name)
    setGroupDialogOpen(true)
  }, [])

  const submitGroup = async () => {
    const name = groupNameInput.trim()
    if (!name) {
      toast.warning('请填写分组名称')
      return
    }
    try {
      await saveGroup(
        editingGroup ? { ...editingGroup, name } : { id: '', name, parentId: newGroupParent?.id ?? '', sortOrder: groups.length + 1, createdAt: Date.now() }
      )
      setGroupDialogOpen(false)
      toast.success(editingGroup ? '已重命名分组' : '已创建分组')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const executeConfirm = async () => {
    if (!confirmTarget || batchBusy) return
    setBatchBusy(true)
    try {
      if (confirmTarget.kind === 'host') {
        await deleteHost(confirmTarget.host.id)
        setCheckedIds((prev) => prev.filter((id) => id !== confirmTarget.host.id))
        toast.success(isZh ? '已删除主机' : 'Host deleted')
      } else if (confirmTarget.kind === 'group') {
        await deleteGroup(confirmTarget.group.id)
        toast.success(isZh ? '已删除分组' : 'Group deleted')
      } else if (confirmTarget.kind === 'batch') {
        const ids = confirmTarget.hosts.map((h) => h.id)
        await deleteHosts(ids)
        toast.success(isZh ? `已删除 ${ids.length} 台主机` : `Deleted ${ids.length} hosts`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBatchBusy(false)
      setConfirmTarget(null)
    }
  }

  const handleKeyboardNavigation = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing || e.target !== e.currentTarget) return
    if (e.key === 'Escape' && e.currentTarget === searchBoxRef.current) {
      if (!searchQuery) return searchBoxRef.current.blur()
      e.preventDefault()
      changeSearch('')
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!navigableHosts.length) return
      const current = navigableHosts.findIndex(h => h.id === highlightedId)
      if (e.key === 'ArrowUp' && current <= 0 && quickConnect) {
        setSelectedHostId(null)
        return
      }
      const last = navigableHosts.length - 1
      const index = e.key === 'ArrowDown' ? Math.min(last, current + 1) : current <= 0 ? last : current - 1
      const host = navigableHosts[index]
      setSelectedHostId(host.id)
      scrollHostIntoView(host.id, index)
      return
    }
    if (e.key !== 'Enter' || e.repeat) return
    if (quickConnectFocused && quickConnect) {
      e.preventDefault()
      useUiStore.getState().openQuickConnectModal(quickConnect.rawInput)
      return
    }
    const target = navigableHosts.find(h => h.id === highlightedId)
    if (!target) return
    e.preventDefault()
    if (e.shiftKey) setSplitPickerSource(target)
    else void handleConnect(target, { forceNew: e.ctrlKey || e.metaKey })
  }

  useEffect(() => {
    if (!visible) return
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || groupDialogOpen || splitPickerSource || confirmTarget !== null) return
      const ui = useUiStore.getState()
      if (ui.commandPaletteOpen || ui.settingsModalOpen || ui.editModalOpen || ui.quickConnectOpen || ui.importExportModalOpen || ui.quitConfirmOpen || ui.authPromptQueue.length > 0) return
      const target = e.target as HTMLElement | null
      const inEditable = target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      const isModF = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f'
      const isSlash = !inEditable && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === '/'
      if (isModF || isSlash) {
        e.preventDefault()
        e.stopPropagation()
        searchBoxRef.current?.focus()
        searchBoxRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [visible, groupDialogOpen, splitPickerSource, confirmTarget])

  const hasSearchFilter = Boolean(searchQuery.trim())
  const firstConnection = !isMobile && hasLoaded && hosts.length === 0 && selectedNav === 'all' && !hasSearchFilter
  const isCustomGroupNav = Boolean(activeGroupForCreate)
  const compactToolbarActions = mainWidth > 0 && mainWidth < 860
  const stackedToolbar = mainWidth > 0 && mainWidth < 710
  const clearFilters = useCallback(() => {
    setSelectedHostId(null)
    setSearchQuery('')
    if (selectedNav !== 'all') setSelectedNav('all')
    searchBoxRef.current?.focus()
  }, [selectedNav, setSearchQuery, setSelectedNav])

  const handleSelectRow = useCallback((hostId: string) => {
    setSelectedHostId(hostId)
  }, [])
  const toggleRowChecked = useCallback((id: string, checked: boolean) => {
    setCheckedIds((prev) => (checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)))
  }, [])
  const handleToggleFav = useCallback(
    (host: HostSummary) => void toggleFavorite(host).catch((err) => toast.error(err instanceof Error ? err.message : String(err))),
    [toggleFavorite]
  )
  const handleEditHost = useCallback((hostId: string) => useUiStore.getState().openEditHostModal(hostId), [])
  const handleDuplicate = useCallback(
    (row: HostSummary) =>
      void duplicateHost(row.id)
        .then(() => toast.success(`已复制主机「${row.name}」`))
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err))),
    [duplicateHost]
  )
  const handleOpenInSplit = useCallback((row: HostSummary) => setSplitPickerSource(row), [])

  const clearHostMenuTimers = useCallback(() => {
    if (hostHoverOpenTimerRef.current !== null) {
      window.clearTimeout(hostHoverOpenTimerRef.current)
      hostHoverOpenTimerRef.current = null
    }
    if (hostHoverCloseTimerRef.current !== null) {
      window.clearTimeout(hostHoverCloseTimerRef.current)
      hostHoverCloseTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    const id = hostHoverMenuIdRef.current
    return () => {
      clearHostMenuTimers()
      releaseHoverMenu(id)
    }
  }, [clearHostMenuTimers])

  const closeHostContextMenu = useCallback(() => {
    clearHostMenuTimers()
    releaseHoverMenu(hostHoverMenuIdRef.current)
    setContextMenu(null)
  }, [clearHostMenuTimers])

  const handleOpenHostMenu = useCallback(
    (host: HostSummary, x: number, y: number) => {
      clearHostMenuTimers()
      claimHoverMenu(hostHoverMenuIdRef.current, () => {
        clearHostMenuTimers()
        setContextMenu(null)
      })
      setContextMenu({ kind: 'host', host, x, y, source: 'context' })
    },
    [clearHostMenuTimers]
  )

  const handleOpenGroupMenu = useCallback(
    (group: Group, x: number, y: number, source: 'context' | 'click' = 'context') => {
      clearHostMenuTimers()
      claimHoverMenu(hostHoverMenuIdRef.current, () => {
        clearHostMenuTimers()
        setContextMenu(null)
      })
      setContextMenu({ kind: 'group', group, x, y, source })
    },
    [clearHostMenuTimers]
  )

  const handleHoverHostMenuEnter = useCallback(
    (host: HostSummary, el: HTMLElement) => {
      if (hostHoverCloseTimerRef.current !== null) {
        window.clearTimeout(hostHoverCloseTimerRef.current)
        hostHoverCloseTimerRef.current = null
      }
      const cur = contextMenuRef.current
      if (cur?.kind === 'host' && cur.host.id === host.id) return

      if (hostHoverOpenTimerRef.current !== null) {
        window.clearTimeout(hostHoverOpenTimerRef.current)
      }
      const delay = cur?.kind === 'host' && cur.source === 'hover' ? 40 : 90
      hostHoverOpenTimerRef.current = window.setTimeout(() => {
        hostHoverOpenTimerRef.current = null
        if (!el.isConnected) return
        const r = el.getBoundingClientRect()
        const anchorRect: MenuAnchorRect = {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom
        }
        claimHoverMenu(hostHoverMenuIdRef.current, () => {
          clearHostMenuTimers()
          setContextMenu(null)
        })
        setContextMenu({
          kind: 'host',
          host,
          x: anchorRect.right,
          y: anchorRect.bottom + 4,
          source: 'hover',
          anchorRect
        })
      }, delay)
    },
    [clearHostMenuTimers]
  )

  const handleHoverHostMenuLeave = useCallback(() => {
    if (hostHoverOpenTimerRef.current !== null) {
      window.clearTimeout(hostHoverOpenTimerRef.current)
      hostHoverOpenTimerRef.current = null
    }
    if (contextMenuRef.current?.source !== 'hover') return
    if (hostHoverCloseTimerRef.current !== null) {
      window.clearTimeout(hostHoverCloseTimerRef.current)
    }
    hostHoverCloseTimerRef.current = window.setTimeout(() => {
      hostHoverCloseTimerRef.current = null
      if (contextMenuRef.current?.source === 'hover') {
        releaseHoverMenu(hostHoverMenuIdRef.current)
        setContextMenu(null)
      }
    }, 190)
  }, [])

  const handleClickHostMenu = useCallback(
    (host: HostSummary, el: HTMLElement) => {
      clearHostMenuTimers()
      const cur = contextMenuRef.current
      const r = el.getBoundingClientRect()
      const anchorRect: MenuAnchorRect = {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom
      }
      if (cur?.kind === 'host' && cur.host.id === host.id) {
        if (cur.source === 'hover') {
          setContextMenu({ ...cur, source: 'click', anchorRect })
          return
        }
        releaseHoverMenu(hostHoverMenuIdRef.current)
        setContextMenu(null)
        return
      }
      handleSelectRow(host.id)
      claimHoverMenu(hostHoverMenuIdRef.current, () => {
        clearHostMenuTimers()
        setContextMenu(null)
      })
      setContextMenu({
        kind: 'host',
        host,
        x: anchorRect.right,
        y: anchorRect.bottom + 4,
        source: 'click',
        anchorRect
      })
    },
    [clearHostMenuTimers, handleSelectRow]
  )

  const handleHostMenuPointerEnter = useCallback(() => {
    if (hostHoverCloseTimerRef.current !== null) {
      window.clearTimeout(hostHoverCloseTimerRef.current)
      hostHoverCloseTimerRef.current = null
    }
  }, [])

  const handleHostMenuPointerLeave = useCallback(() => {
    handleHoverHostMenuLeave()
  }, [handleHoverHostMenuLeave])

  const activeMenuHostId = contextMenu?.kind === 'host' ? contextMenu.host.id : null

  const navItems = [
    { id: 'all', label: t('hosts.allHosts'), count: hosts.length, icon: Layers, tone: 'text-info', droppable: true },
    { id: 'favorites', label: t('hosts.favorites'), count: favoriteHosts.length, icon: Star, tone: 'text-warning', droppable: false },
    { id: 'recent', label: t('hosts.recent'), count: recentHosts.length, icon: Clock, tone: 'text-success', droppable: false },
    { id: 'frequent', label: t('hosts.frequent'), count: frequentHosts.length, icon: Flame, tone: 'text-env-orange', droppable: false }
  ] as const

  const renderMobileCard = (
    row: HostSummary,
    offsetY?: number,
    rowIndex?: number,
    measureRef?: (el: HTMLElement | null) => void
  ) => (
    <MobileHostCard
      key={row.id}
      host={row}
      offsetY={offsetY}
      rowIndex={rowIndex}
      measureRef={measureRef}
      isConnecting={connectingIds.has(row.id)}
      privacyMask={prefs.privacyMask}
      onConnect={handleConnect}
      onOpenHostMenu={handleOpenHostMenu}
    />
  )

  const renderDesktopRow = (
    row: HostSummary,
    opts?: {
      offsetY?: number
      rowIndex?: number
      measureRef?: (el: HTMLElement | null) => void
      layout?: TableLayoutConfig
      stickyBgClass?: string
    }
  ) => (
    <HostRow
      key={row.id}
      host={row}
      layout={opts?.layout ?? tableLayout}
      stickyBgClass={opts?.stickyBgClass}
      offsetY={opts?.offsetY}
      rowIndex={opts?.rowIndex}
      measureRef={opts?.measureRef}
      isChecked={checkedSet.has(row.id)}
      isSelected={highlightedId === row.id}
      isConnecting={connectingIds.has(row.id)}
      activeSessionCount={activeSessionCountByHost[row.id] ?? 0}
      metricsEnabled={prefs.showHostMetrics}
      privacyMask={prefs.privacyMask}
      showExtensions={prefs.showExtensions}
      isZh={isZh}
      onSelect={handleSelectRow}
      onToggleChecked={toggleRowChecked}
      onToggleFavorite={handleToggleFav}
      onConnect={handleConnect}
      onOpenInSplit={handleOpenInSplit}
      onEdit={handleEditHost}
      onCopyAddress={handleCopyAddress}
      onOpenHostMenu={handleOpenHostMenu}
      isMenuOpen={activeMenuHostId === row.id}
      onHoverHostMenuEnter={handleHoverHostMenuEnter}
      onHoverHostMenuLeave={handleHoverHostMenuLeave}
      onClickHostMenu={handleClickHostMenu}
      onDragStartHost={handleDragStartHost}
    />
  )

  const renderTreeRow = (row: TreeRow, index: number, offset?: number) => (
    <div
      key={'host' in row ? row.host.id : 'group-' + row.id}
      ref={useVirtual ? rowVirtualizer.measureElement : undefined}
      data-index={index}
      style={{
        paddingLeft: row.indent,
        ...(offset === undefined ? {} : { position: 'absolute', top: offset, width: '100%' })
      }}
    >
      {'host' in row ? (
        <div className={cn('border-x border-line-subtle bg-surface-3 px-1', row.last && 'rounded-b-xl border-b pb-1')}>
          {renderDesktopRow(row.host, { layout: row.layout, stickyBgClass: 'bg-surface-3' })}
        </div>
      ) : (
        <div className="pt-3">
          <button
            type="button"
            aria-expanded={!row.collapsed}
            onClick={() => setTreeCollapsedGroups(prev => ({ ...prev, [row.id]: !row.collapsed }))}
            className={cn(
              'flex h-9 w-full items-center gap-2 border border-line-subtle bg-surface-3 px-3 text-left text-base font-medium text-foreground outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/60',
              row.collapsed ? 'rounded-xl' : 'rounded-t-xl'
            )}
          >
            {row.collapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            <FolderOpen className="size-4 text-info" />
            <span className="min-w-0 flex-1 truncate">{row.title}</span>
            <span className="font-mono text-sm text-muted-foreground tabular-nums">{row.count}</span>
          </button>
        </div>
      )}
    </div>
  )

  return (
    <div className="flex h-full w-full overflow-hidden bg-surface-2">
      {isMobile && mobileDrawerOpen && (
        <div className="fixed inset-0 z-40 flex bg-[var(--overlay)]" onClick={() => setMobileDrawerOpen(false)}>
          <aside className="flex h-full w-72 max-w-[82vw] flex-col border-r border-line-subtle bg-surface-1 pt-safe pb-safe shadow-[var(--shadow-dialog)]" onClick={(e) => e.stopPropagation()}>
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3">
              <span className="text-base font-semibold text-foreground">主机</span>
              <div className="flex items-center gap-1">
                <TipBtn tip="新建分组" size="icon-md" onClick={() => { setMobileDrawerOpen(false); openCreateGroupDialog(null) }}><FolderPlus className="size-4" /></TipBtn>
                <TipBtn tip="关闭分组抽屉" size="icon-md" onClick={() => setMobileDrawerOpen(false)}><X className="size-4" /></TipBtn>
              </div>
            </div>

            <div className="flex-1 space-y-1 overflow-y-auto p-2 arc-touch-scroll">
              {navItems.map((navItem) => {
                const NavIcon = navItem.icon
                const active = selectedNav === navItem.id
                return (
                  <button
                    key={navItem.id}
                    type="button"
                    onClick={() => { setSelectedNav(navItem.id); setMobileDrawerOpen(false) }}
                    className={cn(
                      'flex min-h-10 w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-base transition-colors',
                      active ? 'bg-selected font-medium text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    <NavIcon className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{navItem.label}</span>
                    <span className="text-sm text-subtle-foreground tabular-nums">{navItem.count}</span>
                  </button>
                )
              })}

              {flatGroups.length > 0 && (
                <div className="mt-3 space-y-0.5">
                  <div className="px-3 py-1 text-xs font-medium tracking-[0.02em] text-subtle-foreground">分组</div>
                  {flatGroups.map((g) => {
                    const grpObj = groups.find((item) => item.id === g.id)
                    const active = selectedNav === g.id
                    return (
                      <div
                        key={g.id}
                        role="button"
                        tabIndex={0}
                        style={{ paddingLeft: `${g.depth * 14 + 12}px` }}
                        onClick={() => { setSelectedNav(g.id); setMobileDrawerOpen(false) }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setSelectedNav(g.id)
                            setMobileDrawerOpen(false)
                          }
                        }}
                        className={cn(
                          'flex min-h-10 w-full items-center gap-2 rounded-md pr-2 py-1.5 text-base cursor-pointer transition-colors',
                          active ? 'bg-selected font-medium text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                        )}
                      >
                        <Folder className="size-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate">{g.name}</span>
                        {grpObj && (
                          <button
                            type="button"
                            aria-label="分组操作"
                            onClick={(e) => {
                              e.stopPropagation()
                              setMobileDrawerOpen(false)
                              const rect = e.currentTarget.getBoundingClientRect()
                              handleOpenGroupMenu(grpObj, rect.right, rect.bottom + 4, 'click')
                            }}
                            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                          >
                            <MoreVertical className="size-4" />
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </aside>
        </div>
      )}

      <section ref={mainSectionRef} className="@container flex min-w-0 flex-1 flex-col bg-surface-2">
        {firstConnection ? null : isMobile ? (
          <header className="shrink-0 bg-surface-2">
            <div className="flex h-11 items-center justify-between gap-2 px-3">
              <button type="button" onClick={() => setMobileDrawerOpen(true)} className="inline-flex min-w-0 items-center gap-1.5 rounded-md py-1 pr-2 text-md font-semibold text-foreground active:bg-hover">
                <Menu className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{currentNavTitle}</span>
              </button>
              <div className="flex shrink-0 items-center gap-1">
                {[
                  { label: '刷新延迟', icon: <RefreshCw className={cn('size-4', probingNow && 'animate-spin')} />, onClick: handleProbeNow },
                  { label: '切换隐私打码', icon: prefs.privacyMask ? <EyeOff className="size-4" /> : <Eye className="size-4" />, pressed: prefs.privacyMask, onClick: () => void updatePrefs({ privacyMask: !prefs.privacyMask }) },
                  { label: '导入或导出', icon: <ArrowUpDown className="size-4" />, onClick: () => useUiStore.getState().openImportExportModal('ssh-config') }
                ].map((act) => (
                  <Button key={act.label} variant="ghost" size="icon-lg" aria-pressed={act.pressed} aria-label={act.label} onClick={act.onClick}>{act.icon}</Button>
                ))}
                <Button size="lg" onClick={() => useUiStore.getState().openNewHostModal(activeGroupForCreate)}>
                  <Plus className="size-4" /><span>新建主机</span>
                </Button>
              </div>
            </div>

            <div className="px-3 pb-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  ref={searchBoxRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => changeSearch(e.target.value)}
                  onKeyDown={handleKeyboardNavigation}
                  placeholder="搜索主机或输入 user@host:port 直连"
                  className="h-9 w-full rounded-md border border-line bg-[var(--control-bg)] pl-8 pr-8 text-base text-foreground placeholder:text-subtle-foreground outline-none focus:border-brand/80"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => { changeSearch(''); searchBoxRef.current?.focus() }}
                    className="absolute right-2 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto px-3 pb-2">
              {navItems.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setSelectedNav(chip.id)}
                  className={cn('shrink-0 rounded-full px-2.5 py-1 text-sm transition-colors', selectedNav === chip.id ? 'bg-selected font-medium text-foreground' : 'bg-hover text-muted-foreground')}
                >
                  {chip.label} {chip.count}
                </button>
              ))}
              {flatGroups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => setSelectedNav(g.id)}
                  className={cn('shrink-0 rounded-full px-2.5 py-1 text-sm transition-colors', selectedNav === g.id ? 'bg-selected font-medium text-foreground' : 'bg-hover text-muted-foreground')}
                >
                  {g.name}
                </button>
              ))}
            </div>
          </header>
        ) : (
          <header className={cn(
            'flex shrink-0 justify-between border-b border-line-subtle bg-surface-2',
            stackedToolbar ? 'flex-col gap-2 px-3 py-2' : 'h-14 items-center gap-3 px-4'
          )}>
            <div className={cn('flex min-w-0 items-center gap-3', !stackedToolbar && 'flex-1')}>
              <div className="flex min-w-0 items-center gap-1.5">
                <h2 title={currentNavTitle} className="max-w-44 truncate text-md font-semibold tracking-[-0.01em] text-foreground">{currentNavTitle}</h2>
                <span role="status" className="rounded-md bg-hover px-1.5 py-0.5 font-mono text-sm text-muted-foreground tabular-nums">{filteredHosts.length}</span>
              </div>

              <div className="flex h-8 min-w-36 flex-1 max-w-100 items-center rounded-md border border-line bg-[var(--control-bg)] shadow-[var(--btn-secondary-shadow)] transition-[border-color,background-color,box-shadow] duration-130 ease-[var(--ease-out)] hover:border-line-strong hover:bg-[var(--control-bg-hover)] focus-within:border-brand/80 focus-within:bg-[var(--control-bg-focus)] focus-within:ring-2 focus-within:ring-brand/25">
                <Search className="ml-2.5 size-3.5 shrink-0 text-subtle-foreground" />
                <input
                  ref={searchBoxRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => changeSearch(e.target.value)}
                  onKeyDown={handleKeyboardNavigation}
                  placeholder={stackedToolbar ? (isZh ? '搜索主机' : 'Search hosts') : t('hosts.searchPlaceholder')}
                  aria-label={t('hosts.searchPlaceholder')}
                  className="min-w-0 flex-1 bg-transparent px-2 text-base text-foreground placeholder:text-subtle-foreground outline-none"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label={isZh ? '清空搜索' : 'Clear search'}
                    onClick={() => { changeSearch(''); searchBoxRef.current?.focus() }}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
                <span className="mx-1 h-3.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button type="button" title={isZh ? '切换搜索范围' : 'Switch search scope'} className="mr-1 inline-flex h-5 shrink-0 items-center gap-0.5 rounded-sm px-1.5 text-sm whitespace-nowrap text-muted-foreground transition-colors outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/40">
                      <span>{searchScope === 'all' ? t('common.all') : isZh ? '当前组' : 'Group'}</span>
                      <ChevronDown className="size-3" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-36">
                    <DropdownMenuCheckboxItem checked={searchScope === 'current'} onCheckedChange={() => setSearchScope('current')}>{isZh ? '当前组' : 'Current Group'}</DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem checked={searchScope === 'all'} onCheckedChange={() => setSearchScope('all')}>{t('hosts.allHosts')}</DropdownMenuCheckboxItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {/* 4 视图切换：网格卡片 / 列表表格 / 树形分组 / 监控看板 */}
              <div
                role="tablist"
                aria-label={isZh ? '切换主机视图' : 'Switch host view'}
                className={cn('flex h-7 items-center rounded-md border border-line-subtle bg-surface-1 p-0.5', stackedToolbar && 'mr-auto')}
              >
                {(
                  [
                    { id: 'grid', label: t('hosts.viewGrid'), icon: LayoutGrid },
                    { id: 'list', label: t('hosts.viewList'), icon: List },
                    { id: 'tree', label: t('hosts.viewTree'), icon: FolderTree },
                    { id: 'monitor', label: t('hosts.viewMonitor'), icon: Activity }
                  ] as const
                ).map((mode) => {
                  const ModeIcon = mode.icon
                  const active = hostViewMode === mode.id
                  return (
                    <Tooltip key={mode.id}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={active}
                          aria-label={mode.label}
                          onClick={() => void updatePrefs({ hostViewMode: mode.id })}
                          className={cn(
                            'inline-flex h-6 items-center justify-center rounded-sm px-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                            active
                              ? 'bg-surface-3 text-foreground shadow-[var(--btn-secondary-shadow)]'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                        >
                          <ModeIcon className="size-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{mode.label}</TooltipContent>
                    </Tooltip>
                  )
                })}
              </div>

              <Button variant="default" size="md" onClick={() => useUiStore.getState().openNewHostModal(activeGroupForCreate)}>
                <Plus className="size-3.5" /><span>{t('hosts.newHost')}</span>
              </Button>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="secondary"
                    size={compactToolbarActions ? 'icon-md' : 'md'}
                    aria-pressed={prefs.showHostMetrics}
                    aria-label={isZh ? '实时资源' : 'Live Metrics'}
                    className="relative"
                    onClick={() => void handleToggleMetrics(!prefs.showHostMetrics)}
                  >
                    <Activity className="size-3.5" />
                    {!compactToolbarActions && <span>{isZh ? '资源' : 'Metrics'}</span>}
                    {prefs.showHostMetrics && (
                      <span
                        className={cn(
                          'arc-status-pulse size-1.5 rounded-full bg-success text-success',
                          compactToolbarActions && 'absolute top-1 right-1'
                        )}
                      />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {prefs.showHostMetrics
                    ? isZh ? '关闭实时资源采集' : 'Disable live metrics'
                    : isZh ? '开启实时资源采集' : 'Enable live metrics'}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="secondary"
                    size={compactToolbarActions ? 'icon-md' : 'md'}
                    aria-pressed={prefs.privacyMask}
                    aria-label={isZh ? '隐私打码' : 'Privacy Mask'}
                    onClick={() => void updatePrefs({ privacyMask: !prefs.privacyMask })}
                  >
                    {prefs.privacyMask ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    {!compactToolbarActions && <span>{isZh ? '隐私' : 'Mask'}</span>}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {prefs.privacyMask
                    ? isZh ? '恢复显示主机地址' : 'Show full addresses'
                    : isZh ? '隐藏地址尾段' : 'Mask host addresses'}
                </TooltipContent>
              </Tooltip>
              <DropdownMenu openOnHover open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="secondary"
                    size={compactToolbarActions ? 'icon-md' : 'md'}
                    aria-label={isZh ? '更多操作' : 'More actions'}
                  >
                    <MoreHorizontal className="size-3.5" />
                    {!compactToolbarActions && (
                      <>
                        <span>{t('common.more')}</span>
                        <ChevronDown className={cn('size-3 text-muted-foreground transition-transform duration-140 ease-[var(--ease-spring)]', moreMenuOpen && 'rotate-180')} />
                      </>
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" sideOffset={6} className="w-48">
                  {[
                    { key: 'ie', icon: ArrowUpDown, label: t('hosts.importExport'), onClick: () => useUiStore.getState().openImportExportModal('ssh-config') },
                    { key: 'probe', icon: RefreshCw, iconCls: probingNow ? 'animate-spin' : undefined, label: t('hosts.probeAll'), onClick: () => void handleProbeNow() },
                    { key: 'list', icon: Server, iconCls: loading ? 'opacity-60' : undefined, label: isZh ? '刷新主机列表' : 'Refresh Host List', onClick: reloadHosts }
                  ].map(({ key, icon: ItemIcon, iconCls, label, onClick }) => (
                    <DropdownMenuItem key={key} onClick={onClick}>
                      <ItemIcon className={cn('size-3.5', iconCls)} /><span>{label}</span>
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>{isZh ? '显示列' : 'Columns'}</DropdownMenuLabel>
                  {COLUMN_OPTIONS.map((opt) => (
                    <DropdownMenuCheckboxItem key={opt.key} checked={colVisibleSet.has(opt.key)} onSelect={(e) => e.preventDefault()} onCheckedChange={(v) => toggleColumn(opt.key, Boolean(v))}>
                      {isZh ? opt.labelZh : opt.labelEn}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </header>
        )}

        {quickConnect && (
          <div className="shrink-0 px-4 pb-2">
            <button
              type="button"
              onClick={() => useUiStore.getState().openQuickConnectModal(quickConnect.rawInput)}
              className={cn(
                'flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-base transition-[color,background-color,transform] duration-125 active:scale-[0.995]',
                quickConnectFocused ? 'bg-selected text-foreground' : 'bg-hover text-foreground hover:bg-selected'
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Zap className="size-4 shrink-0 text-warning" />
                <span className="shrink-0 font-medium whitespace-nowrap">{t('nav.quickConnect')}</span>
                <code className="truncate font-mono text-sm font-medium text-foreground">{quickConnect.label}</code>
                {quickConnect.target.identityFile && (
                  <span className="truncate font-mono text-sm text-muted-foreground">
                    {isZh ? `私钥 ${quickConnect.target.identityFile}` : `Key ${quickConnect.target.identityFile}`}
                  </span>
                )}
              </span>
              <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs text-muted-foreground">Enter</span>
            </button>
          </div>
        )}

        {!isMobile && checkedIds.length > 0 && (
          <div className="mx-4 mb-2 flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-lg bg-surface-3 px-3 py-1.5 text-base">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
              <span className="font-medium whitespace-nowrap text-foreground tabular-nums">
                {t('hosts.selectedCount', { count: checkedIds.length })}
              </span>
              {outside > 0 && (
                <button type="button" disabled={batchBusy} className="text-sm text-warning hover:underline"
                  onClick={() => setCheckedIds(visibleChecked.map((h) => h.id))}>
                  {isZh ? `取消选中隐藏的 ${outside} 台` : `Deselect ${outside} hidden`}
                </button>
              )}
              <Button variant="secondary" size="sm" disabled={batchBusy} onClick={() => void handleBatchConnect()}>
                <Play className="size-3.5" />
                <span>{isZh ? '连接选中' : 'Connect Selected'}</span>
              </Button>
              <Button variant="secondary" size="sm" disabled={batchBusy} onClick={() => void handleBatchSplitOpen()}>
                <LayoutGrid className="size-3.5" />
                <span>
                  {checkedIds.length > 4
                    ? isZh ? '分屏打开前4台' : 'Split First 4'
                    : isZh ? '分屏打开' : 'Split Open'}
                </span>
              </Button>
              <DropdownMenu openOnHover>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="sm" disabled={batchBusy}>
                    <FolderInput className="size-3.5" />
                    <span>{isZh ? '移动分组' : 'Move Group'}</span>
                    <ChevronDown className="size-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-64 w-48 overflow-y-auto">
                  <DropdownMenuItem onClick={() => void moveSelected('')}>
                    <span>{t('hosts.ungrouped')}</span>
                  </DropdownMenuItem>
                  {flatGroups.length > 0 && <DropdownMenuSeparator />}
                  {flatGroups.map((g) => (
                    <DropdownMenuItem key={g.id} onClick={() => void moveSelected(g.id)}>
                      <span style={{ paddingLeft: `${g.depth * 12}px` }} className="inline-flex min-w-0 items-center gap-1 truncate">
                        {g.depth > 0 && <span className="text-subtle-foreground">└</span>}
                        <span className="truncate">{g.name}</span>
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button variant="destructive-outline" size="sm" disabled={batchBusy} onClick={reviewDeletion}>
                <Trash2 className="size-3.5" />
                <span>{isZh ? '删除选中' : 'Delete Selected'}</span>
              </Button>
            </div>
            <Button variant="secondary" size="sm" onClick={() => setCheckedIds([])}>
              {isZh ? '取消选择' : 'Clear Selection'}
            </Button>
          </div>
        )}

        <div
          ref={tableScrollRef}
          tabIndex={0}
          onKeyDown={handleKeyboardNavigation}
          onPointerDown={handleMarqueePointerDown}
          data-section="host-list"
          data-host-view={hostViewMode}
          className="relative min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/50 arc-list-contain"
        >
          {marqueeRect && (
            <div
              className="arc-marquee-rect absolute z-30"
              style={{
                left: `${marqueeRect.left}px`,
                top: `${marqueeRect.top}px`,
                width: `${marqueeRect.width}px`,
                height: `${marqueeRect.height}px`
              }}
            />
          )}
          {filteredHosts.length === 0 ? (
            !hasLoaded ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-4">
                {loadFailed ? (
                  <>
                    <p role="alert" className="text-md font-medium">{isZh ? '主机列表加载失败' : 'Could not load hosts'}</p>
                    <Button variant="secondary" onClick={reloadHosts}>
                      <RefreshCw className="size-4" />{isZh ? '重试' : 'Retry'}
                    </Button>
                  </>
                ) : <Loader2 className="size-5 animate-spin text-muted-foreground" />}
              </div>
            ) : firstConnection ? (
              <div className="mx-auto flex min-h-full max-w-[520px] flex-col items-center justify-center px-5 py-8">
                <div className="mb-5 flex items-center gap-2 text-brand" aria-hidden="true">
                  <Terminal className="size-7" />
                  <span className="w-10 border-t border-dashed border-brand/60" />
                  <Server className="size-6" />
                </div>
                <h2 className="mb-5 text-xl font-semibold text-foreground">
                  {isZh ? '连接到服务器' : 'Connect to a server'}
                </h2>
                <form
                  className="flex w-full items-center gap-2 rounded-lg border border-line bg-[var(--control-bg)] p-1.5 pl-3 shadow-[var(--btn-secondary-shadow)] focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/20"
                  onSubmit={(event) => {
                    event.preventDefault()
                    useUiStore.getState().openQuickConnectModal(connectionDraft.trim())
                  }}
                >
                  <input
                    ref={searchBoxRef}
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={isZh ? '主机地址' : 'Host address'}
                    placeholder="user@host:port"
                    value={connectionDraft}
                    onChange={(event) => setConnectionDraft(event.target.value)}
                    className="h-8 min-w-0 flex-1 bg-transparent font-mono text-base text-foreground outline-none placeholder:text-subtle-foreground"
                  />
                  <Button type="submit" size="lg">
                    <Zap className="size-3.5" />{t('nav.quickConnect')}
                  </Button>
                </form>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <Button variant="ghost" size="lg" onClick={() => useUiStore.getState().openNewHostModal('')}>
                    <Plus className="size-4" />{t('hosts.newHost')}
                  </Button>
                  <Button variant="ghost" size="lg" onClick={() => useUiStore.getState().openImportExportModal('ssh-config')}>
                    <ArrowUpDown className="size-4" />{t('hosts.importExport')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-muted-foreground">
                <div className="grid size-12 place-items-center rounded-xl bg-surface-3 text-muted-foreground">
                  {hasSearchFilter ? <Search className="size-6" /> : <Server className="size-6" />}
                </div>
                <p className="text-md font-medium text-foreground">
                  {hasSearchFilter
                    ? isZh ? '没有匹配的主机' : 'No matching hosts'
                    : isCustomGroupNav
                      ? isZh ? '该分组暂无主机' : 'No hosts in this group'
                      : selectedNav === 'favorites'
                        ? isZh ? '暂无收藏主机' : 'No favorite hosts'
                        : selectedNav === 'recent'
                          ? isZh ? '暂无最近连接' : 'No recent connections'
                          : selectedNav === 'frequent'
                            ? isZh ? '暂无高频主机' : 'No frequently used hosts'
                            : isZh ? '暂无主机' : 'No hosts yet'}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {hasSearchFilter ? (
                    <>
                      {!searchingEverywhere && selectedNav !== 'all' && (
                        <Button size="md" onClick={() => { setSearchScope('all'); searchBoxRef.current?.focus() }}>
                          <Search className="size-4" />
                          {isZh ? '搜索全部主机' : 'Search all hosts'}
                        </Button>
                      )}
                      <Button variant="secondary" size="md" onClick={() => { changeSearch(''); searchBoxRef.current?.focus() }}>
                        <X className="size-4" />
                        {isZh ? '清空搜索' : 'Clear search'}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button size="md" onClick={() => useUiStore.getState().openNewHostModal(activeGroupForCreate)}>
                        <Plus className="size-4" />
                        {t('hosts.newHost')}
                      </Button>
                      {selectedNav === 'all' ? (
                        <Button variant="secondary" size="md" onClick={() => useUiStore.getState().openImportExportModal('ssh-config')}>
                          <ArrowUpDown className="size-4" />
                          {t('hosts.importExport')}
                        </Button>
                      ) : hosts.length > 0 && (
                        <Button variant="secondary" size="md" onClick={clearFilters}>
                          {t('hosts.allHosts')}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </div>
            )
          ) : isMobile ? (
            <div className="pt-2 pb-safe arc-touch-scroll">
              {useVirtual ? (
                <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
                  {rowVirtualizer.getVirtualItems().map((vRow) => {
                    const row = filteredHosts[vRow.index]
                    return row ? renderMobileCard(row, vRow.start, vRow.index, rowVirtualizer.measureElement) : null
                  })}
                </div>
              ) : (
                filteredHosts.map((row) => renderMobileCard(row))
              )}
            </div>
          ) : hostViewMode === 'grid' || hostViewMode === 'monitor' ? (
            (() => {
              const renderCard = (row: HostSummary) =>
                hostViewMode === 'monitor' ? (
                  <HostMonitorBoardCard
                    key={row.id}
                    host={row}
                    isChecked={checkedSet.has(row.id)}
                    isSelected={highlightedId === row.id}
                    isConnecting={connectingIds.has(row.id)}
                    metricsEnabled={prefs.showHostMetrics}
                    privacyMask={prefs.privacyMask}
                    isZh={isZh}
                    onEnableMetrics={() => void handleToggleMetrics(true)}
                    onSelect={handleSelectRow}
                    onToggleChecked={toggleRowChecked}
                    onConnect={handleConnect}
                    onOpenInSplit={handleOpenInSplit}
                    onEdit={handleEditHost}
                    onOpenHostMenu={handleOpenHostMenu}
                    isMenuOpen={activeMenuHostId === row.id}
                    onHoverHostMenuEnter={handleHoverHostMenuEnter}
                    onHoverHostMenuLeave={handleHoverHostMenuLeave}
                    onClickHostMenu={handleClickHostMenu}
                  />
                ) : (
                  <HostGridCard
                    key={row.id}
                    host={row}
                    isChecked={checkedSet.has(row.id)}
                    isSelected={highlightedId === row.id}
                    isConnecting={connectingIds.has(row.id)}
                    activeSessionCount={activeSessionCountByHost[row.id] ?? 0}
                    metricsEnabled={prefs.showHostMetrics}
                    privacyMask={prefs.privacyMask}
                    showExtensions={prefs.showExtensions}
                    isZh={isZh}
                    onSelect={handleSelectRow}
                    onToggleChecked={toggleRowChecked}
                    onToggleFavorite={handleToggleFav}
                    onConnect={handleConnect}
                    onOpenInSplit={handleOpenInSplit}
                    onEdit={handleEditHost}
                    onCopyAddress={handleCopyAddress}
                    onOpenHostMenu={handleOpenHostMenu}
                    isMenuOpen={activeMenuHostId === row.id}
                    onHoverHostMenuEnter={handleHoverHostMenuEnter}
                    onHoverHostMenuLeave={handleHoverHostMenuLeave}
                    onClickHostMenu={handleClickHostMenu}
                    onDragStartHost={handleDragStartHost}
                  />
                )

              if (useGridVirtual) {
                return (
                  <div className="p-4">
                    <div style={{ height: `${gridRowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
                      {gridRowVirtualizer.getVirtualItems().map((vRow) => {
                        const first = vRow.index * gridCols
                        const rowItems = filteredHosts.slice(first, first + gridCols)
                        return (
                          <div
                            key={vRow.key}
                            ref={gridRowVirtualizer.measureElement}
                            data-index={vRow.index}
                            className="grid gap-3 pb-3"
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              width: '100%',
                              transform: `translateY(${vRow.start}px)`,
                              gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`
                            }}
                          >
                            {rowItems.map(renderCard)}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              }

              return (
                <div
                  className={
                    hostViewMode === 'monitor'
                      ? 'grid grid-cols-[repeat(auto-fill,minmax(296px,1fr))] gap-3 p-4'
                      : 'grid grid-cols-[repeat(auto-fill,minmax(276px,1fr))] gap-3 p-4'
                  }
                >
                  {filteredHosts.map(renderCard)}
                </div>
              )
            })()
          ) : tree ? (
            <div className="px-4 pb-4">
              {useVirtual ? (
                <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
                  {rowVirtualizer.getVirtualItems().map((vRow) =>
                    renderTreeRow(tree.rows[vRow.index], vRow.index, vRow.start)
                  )}
                </div>
              ) : tree.rows.map((row, index) => renderTreeRow(row, index))}
            </div>
          ) : (
            <div style={{ minWidth: `${tableLayout.minWidthPx}px` }} className="w-full px-3 pb-3">
              <div
                role="row"
                style={{ gridTemplateColumns: tableLayout.gridTemplateColumns }}
                className="sticky top-0 z-20 grid h-8 w-full items-center border-b border-line-subtle bg-surface-2 text-xs font-medium tracking-[0.01em] text-muted-foreground"
              >
                <div className="flex items-center justify-center px-1.5">
                  <div className="flex items-center justify-center">
                    <Checkbox checked={allChecked ? true : someChecked ? 'indeterminate' : false} aria-label={isZh ? '全选主机' : 'Select all hosts'} onCheckedChange={(v) => checkFiltered(v === true)} />
                  </div>
                </div>
                <div className="px-2.5 text-left">{isZh ? '名称' : 'Name'}</div>
                {tableLayout.showAddressCol && <div className="px-2.5 text-left">{t('hosts.hostAddress')}</div>}
                {tableLayout.showLatencyCol && <div className="px-2.5 text-center">{t('hosts.latency')}</div>}
                {tableLayout.showMetricsCol && (
                  <div className="flex items-center justify-start gap-1.5 px-2.5">
                    <span>{isZh ? '实时资源' : 'Metrics'}</span>
                    <Switch size="sm" aria-label={isZh ? '开关实时资源采集' : 'Toggle live metrics'} checked={prefs.showHostMetrics} onCheckedChange={(v) => void handleToggleMetrics(v)} />
                  </div>
                )}
                {tableLayout.showNoteCol && <div className="px-2.5 text-left">{isZh ? '备注' : 'Note'}</div>}
                <div className="sticky right-0 z-20 flex h-full items-center justify-center bg-surface-2 px-2">
                  {isZh ? '操作' : 'Actions'}
                </div>
              </div>

              <div className="pt-0.5">
                {useVirtual ? (
                  <div role="rowgroup" style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
                    {rowVirtualizer.getVirtualItems().map((vRow) => {
                      const row = filteredHosts[vRow.index]
                      return row
                        ? renderDesktopRow(row, {
                            offsetY: vRow.start,
                            rowIndex: vRow.index,
                            measureRef: rowVirtualizer.measureElement
                          })
                        : null
                    })}
                  </div>
                ) : (
                  <div role="rowgroup">
                    {filteredHosts.map((row) => renderDesktopRow(row))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </section>

      <SharedContextMenu
        menu={contextMenu}
        flatGroups={flatGroups}
        activeSessionCountByHost={activeSessionCountByHost}
        isZh={isZh}
        onClose={closeHostContextMenu}
        onMenuPointerEnter={handleHostMenuPointerEnter}
        onMenuPointerLeave={handleHostMenuPointerLeave}
        onConnect={handleConnect}
        onOpenInSplit={handleOpenInSplit}
        onEditHost={handleEditHost}
        onDuplicateHost={handleDuplicate}
        onToggleFavorite={handleToggleFav}
        onCopyAddress={handleCopyAddress}
        onCopySshCommand={handleCopySshCommand}
        onCopyConnInfo={handleCopyConnInfo}
        onMoveHostToGroup={(ids, groupId) => void moveHostsToGroupShared(ids, groupId, isZh)}
        onDeleteHost={(host) => setConfirmTarget({ kind: 'host', host })}
        onNewHostInGroup={(groupId) => useUiStore.getState().openNewHostModal(groupId)}
        onNewSubGroup={openCreateGroupDialog}
        onRenameGroup={openRenameGroupDialog}
        onDeleteGroup={(group) => setConfirmTarget({ kind: 'group', group })}
      />

      <PromptDialog
        open={groupDialogOpen} onOpenChange={setGroupDialogOpen}
        title={
          editingGroup
            ? isZh ? '重命名分组' : 'Rename Group'
            : newGroupParent
              ? isZh ? `新建子分组（${newGroupParent.name}）` : `New Subgroup (${newGroupParent.name})`
              : t('hosts.newGroup')
        }
        label={isZh ? '分组名称' : 'Group Name'}
        value={groupNameInput}
        onValueChange={setGroupNameInput}
        placeholder={isZh ? '生产集群' : 'Production Cluster'}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        onSubmit={submitGroup}
      />

      <DualSplitPickerModal
        sourceHost={splitPickerSource} hosts={hosts} busy={splitOpening} onClose={() => setSplitPickerSource(null)}
        onConfirm={(leftHost, rightHost) => void handleConfirmDualSplit(leftHost, rightHost)}
      />

      <ConfirmDialog
        open={confirmTarget !== null} onOpenChange={(open) => { if (!open) setConfirmTarget(null) }} tone="danger"
        title={
          confirmTarget?.kind === 'group'
            ? isZh ? '删除分组' : 'Delete Group'
            : confirmTarget?.kind === 'batch'
              ? isZh ? '批量删除主机' : 'Delete Selected Hosts'
              : t('hosts.deleteHost')
        }
        description={
          confirmTarget?.kind === 'host'
            ? isZh ? `永久删除「${confirmTarget.host.name}」，不可恢复。` : `Permanently delete "${confirmTarget.host.name}"? This cannot be undone.`
            : confirmTarget?.kind === 'group'
              ? isZh ? `删除分组「${confirmTarget.group.name}」，主机将移至顶级。` : `Delete group "${confirmTarget.group.name}"? Its hosts will become ungrouped.`
              : confirmTarget?.kind === 'batch'
                ? isZh ? `永久删除选中的 ${confirmTarget.hosts.length} 台主机？` : `Permanently delete ${confirmTarget.hosts.length} selected hosts?`
                : undefined
        }
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        loading={batchBusy}
        onConfirm={executeConfirm}
      >
        {confirmTarget?.kind === 'batch' && (
          <DeleteHostList hosts={confirmTarget.hosts} mask={prefs.privacyMask} hiddenCount={confirmTarget.hiddenCount} />
        )}
      </ConfirmDialog>
    </div>
  )
})
