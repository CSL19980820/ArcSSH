import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  Activity, ArrowUpDown, ChevronDown, ChevronRight, Clock, Columns2, Copy, Eye, EyeOff,
  Flame, Folder, FolderInput, FolderOpen, FolderPlus, KeyRound, Layers, LayoutGrid, Loader2,
  Menu, MoreHorizontal, MoreVertical, PanelLeft, PanelLeftOpen, Pencil, Play, PlayCircle,
  Plus, Radar, RefreshCw, Search, Server, Star, Terminal, Trash2, X, Zap
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { copyTextCrossPlatform, triggerHapticTick, useIsMobileViewport } from '@/lib/platform'
import { formatQuickConnectTarget, parseQuickConnect } from '@/lib/quickConnect'
import { cn } from '@/lib/utils'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { buildGroupTree, collectDescendantGroupIds, selectFilteredHosts, useHostsStore, type GroupTreeNode } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { AppPrefs, Group, HostColor, HostProbeResult, HostSummary } from '@/types/arcssh'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { DualSplitPickerModal } from '@/components/host/DualSplitPickerModal'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const VIRTUALIZE_THRESHOLD = 60
const DRAG_HOST_MIME = 'application/x-arcssh-host-ids'
const SIDEBAR_WIDTH_STORAGE_KEY = 'arcssh:host-sidebar-width'
const SIDEBAR_DEFAULT_PX = 232
const SIDEBAR_MIN_PX = 200
const SIDEBAR_MAX_PX = 320
const MOBILE_CARD_SLOT_PX = 76
const IPV4_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/

const COLUMN_OPTIONS = [
  { key: 'address', label: '地址' },
  { key: 'latency', label: '延迟' },
  { key: 'metrics', label: '实时资源' },
  { key: 'note', label: '备注' }
] as const

const DENSITY_ROW_PX: Record<AppPrefs['uiDensity'], number> = {
  compact: 36,
  default: 40,
  comfortable: 44
}

const HOST_COLOR_META: Record<Exclude<HostColor, ''>, { label: string; dot: string }> = {
  red: { label: '生产', dot: 'bg-env-red' },
  orange: { label: '预发', dot: 'bg-env-orange' },
  blue: { label: '测试', dot: 'bg-env-blue' },
  green: { label: '开发', dot: 'bg-env-green' },
  purple: { label: '核心', dot: 'bg-env-purple' }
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

function readStoredSidebarWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_DEFAULT_PX
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
    const parsed = raw ? Number.parseInt(raw, 10) : NaN
    if (Number.isFinite(parsed) && parsed >= SIDEBAR_MIN_PX && parsed <= SIDEBAR_MAX_PX) return parsed
  } catch {
    // 忽略存储异常
  }
  return SIDEBAR_DEFAULT_PX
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

function maskAddress(host: string, port: number, masked: boolean): string {
  if (!masked) return `${host}:${port}`
  const portStr = String(port)
  const maskedPort = portStr.length > 1 ? `${portStr[0]}***` : portStr
  const parts = host.split('.')
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.***:${maskedPort}`
  if (host.length > 6) return `${host.slice(0, 4)}***:${maskedPort}`
  return `${host}:${maskedPort}`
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

function metricLevelColor(pct: number): { bar: string; text: string } {
  if (pct >= 85) return { bar: 'bg-danger', text: 'font-semibold text-danger' }
  if (pct >= 70) return { bar: 'bg-warning', text: 'font-medium text-warning' }
  return { bar: 'bg-info', text: 'text-foreground' }
}

function hostOnlineTitle(probe: HostProbeResult | undefined, activeSessionCount = 0): string {
  const base = !probe
    ? '等待状态探测'
    : probe.reachable
      ? `在线 ${probe.latencyMs} ms`
      : probe.error
        ? `离线：${probe.error}`
        : '主机离线或超时'
  return activeSessionCount > 0 ? `${base}（已开 ${activeSessionCount} 个会话）` : base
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

function getNavHostIds(hosts: HostSummary[], groups: Group[], selectedNav: string): string[] {
  if (selectedNav === 'all') return hosts.map((h) => h.id)
  if (selectedNav === 'favorites') return hosts.filter((h) => h.favorite).map((h) => h.id)
  if (selectedNav === 'recent') {
    return [...hosts].filter((h) => h.lastConnectedAt > 0).sort((a, b) => b.lastConnectedAt - a.lastConnectedAt).slice(0, 15).map((h) => h.id)
  }
  if (selectedNav === 'frequent') {
    return [...hosts].filter((h) => h.useCount > 0).sort((a, b) => b.useCount - a.useCount).slice(0, 15).map((h) => h.id)
  }
  const desc = collectDescendantGroupIds(groups, selectedNav)
  return hosts.filter((h) => desc.has(h.groupId)).map((h) => h.id)
}

interface FlatGroupOption {
  id: string
  name: string
  depth: number
}

function flattenGroupTree(nodes: GroupTreeNode[]): FlatGroupOption[] {
  const out: FlatGroupOption[] = []
  for (const n of nodes) {
    out.push({ id: n.group.id, name: n.group.name, depth: n.depth })
    if (n.children.length > 0) out.push(...flattenGroupTree(n.children))
  }
  return out
}

function LatencyCell({ probe }: { probe: HostProbeResult | undefined }) {
  if (!probe || !probe.reachable) {
    return (
      <span title={probe ? probe.error || '离线' : '等待探测'} className="text-base text-subtle-foreground tabular-nums">
        —
      </span>
    )
  }
  const ms = probe.latencyMs
  const textCls = ms < 150 ? 'text-success' : ms <= 400 ? 'text-warning' : 'text-danger'
  return <span className={cn('text-base tabular-nums whitespace-nowrap', textCls)}>{ms} ms</span>
}

function HostGuardBadges({ host }: { host: HostSummary }) {
  if (!host.isProduction && !host.readOnly) return null
  return (
    <>
      {host.isProduction && <span title="生产保护：高危操作需人工审核" className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger">生产</span>}
      {host.readOnly && <span title="只读保护：禁止外部工具写入" className="shrink-0 rounded-sm bg-hover px-1.5 text-xs font-medium text-muted-foreground">只读</span>}
    </>
  )
}

function MetricProgressCell({ label, pct, compact = false }: { label: string; pct: number; compact?: boolean }) {
  const level = metricLevelColor(pct)
  const clamped = Math.min(100, Math.max(0, pct))
  return (
    <div className={cn('flex min-w-0 items-center gap-1.5', compact ? '' : 'justify-between')}>
      <span className={cn('shrink-0 text-xs tabular-nums', compact ? 'text-subtle-foreground' : 'text-muted-foreground')}>{label}</span>
      <div className="flex items-center gap-1.5">
        <span className={cn('h-1 overflow-hidden rounded-full bg-hover', compact ? 'w-9' : 'w-8')}>
          <span className={cn('block h-full rounded-full transition-[width] duration-200 ease-[var(--ease-spring)]', level.bar)} style={{ width: `${clamped}%` }} />
        </span>
        <span className={cn('text-right font-mono text-xs tabular-nums', compact ? 'w-9 text-foreground' : cn('w-10', level.text))}>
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
  onConnect,
  onOpenHostMenu
}: {
  host: HostSummary
  isConnecting: boolean
  privacyMask: boolean
  offsetY?: number
  onConnect: (host: HostSummary) => void
  onOpenHostMenu: (host: HostSummary, x: number, y: number) => void
}) {
  const probe = useHostProbesStore((s) => s.probes[host.id])
  const wrapperStyle = useMemo<React.CSSProperties | undefined>(
    () => (offsetY !== undefined ? { position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${offsetY}px)` } : undefined),
    [offsetY]
  )

  return (
    <div style={wrapperStyle} className="px-3 pb-2 arc-row-contain">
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
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              title={hostOnlineTitle(probe)}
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
              {host.username}@{maskAddress(host.host, host.port, privacyMask)}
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

interface TableLayoutConfig {
  gridTemplateColumns: string
  minWidthPx: number
  showAddressCol: boolean
  showLatencyCol: boolean
  showMetricsCol: boolean
  compactMetrics: boolean
  showNoteCol: boolean
  stackAddress: boolean
}

function buildTableLayout(
  cols: { address: boolean; latency: boolean; metrics: boolean; note: boolean },
  containerWidth: number
): TableLayoutConfig {
  const isNarrow = containerWidth > 0 && containerWidth < 760
  const compactMetrics = containerWidth > 0 && containerWidth < 900 && !isNarrow
  const showNoteCol = cols.note && (containerWidth === 0 || containerWidth >= 1020)
  const showMetricsCol = cols.metrics && !isNarrow
  const showAddressCol = cols.address && !isNarrow
  const showLatencyCol = cols.latency
  const stackAddress = cols.address && isNarrow

  const tracks: string[] = ['32px', isNarrow ? 'minmax(180px, 1fr)' : 'minmax(196px, 1.8fr)']
  let minWidthPx = 32 + (isNarrow ? 180 : 196)

  if (showAddressCol) { tracks.push('minmax(156px, 1.3fr)'); minWidthPx += 156 }
  if (showLatencyCol) { tracks.push('72px'); minWidthPx += 72 }
  if (showMetricsCol) {
    tracks.push(compactMetrics ? 'minmax(188px, 1.35fr)' : 'minmax(276px, 2.2fr)')
    minWidthPx += compactMetrics ? 188 : 276
  }
  if (showNoteCol) { tracks.push('minmax(112px, 0.9fr)'); minWidthPx += 112 }
  tracks.push('136px')
  minWidthPx += 136

  return { gridTemplateColumns: tracks.join(' '), minWidthPx, showAddressCol, showLatencyCol, showMetricsCol, compactMetrics, showNoteCol, stackAddress }
}

const HostRow = React.memo(function HostRow({
  host,
  layout,
  isChecked,
  hasAnyChecked,
  isSelected,
  isConnecting,
  activeSessionCount,
  metricsEnabled,
  privacyMask,
  showExtensions,
  offsetY,
  onSelect,
  onToggleChecked,
  onToggleFavorite,
  onConnect,
  onOpenInSplit,
  onEdit,
  onCopyAddress,
  onOpenHostMenu,
  onDragStartHost
}: {
  host: HostSummary
  layout: TableLayoutConfig
  isChecked: boolean
  hasAnyChecked: boolean
  isSelected: boolean
  isConnecting: boolean
  activeSessionCount: number
  metricsEnabled: boolean
  privacyMask: boolean
  showExtensions: boolean
  offsetY?: number
  onSelect: (hostId: string) => void
  onToggleChecked: (hostId: string, checked: boolean) => void
  onToggleFavorite: (host: HostSummary) => void
  onConnect: (host: HostSummary, opts?: { forceNew?: boolean }) => void
  onOpenInSplit: (host: HostSummary) => void
  onEdit: (hostId: string) => void
  onCopyAddress: (host: HostSummary) => void
  onOpenHostMenu: (host: HostSummary, x: number, y: number) => void
  onDragStartHost: (e: DragEvent<HTMLDivElement>, hostId: string) => void
}) {
  const probe = useHostProbesStore((s) => s.probes[host.id])
  const metrics = probe?.metrics
  const colorMeta = getHostColorMeta(host.color)
  const tags = host.tags ?? []
  const osDetail = probe?.osName || host.osHint
  const nameTooltip = [host.name, osDetail ? `系统 ${osDetail}` : '', colorMeta ? `环境 ${colorMeta.label}` : ''].filter(Boolean).join(' / ')
  const needsTallRow = (layout.showMetricsCol && metricsEnabled && !layout.compactMetrics) || layout.stackAddress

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
    ? `CPU ${metrics.cpuCores}核 ${metrics.cpuPercent.toFixed(1)}% / 内存 ${fmtBytesShort(metrics.memTotalBytes)} ${metrics.memPercent.toFixed(1)}% / 磁盘 ${fmtBytesShort(metrics.diskTotalBytes)} ${metrics.diskPercent.toFixed(0)}%`
    : !probe
      ? '探测实时资源中'
      : !probe.reachable
        ? probe.error || '主机离线'
        : probe.error || '不支持实时资源采集'

  const renderCopyBtn = (cls: string) => (
    <button
      type="button"
      title="复制地址"
      aria-label="复制地址"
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
        'group/row relative grid w-full items-center rounded-md text-base cursor-pointer select-none arc-row-contain transition-colors duration-125',
        needsTallRow ? 'min-h-[max(var(--row-height),48px)] py-1.5' : 'h-[var(--row-height)]',
        isSelected ? 'bg-selected text-foreground' : isChecked ? 'bg-hover hover:bg-selected text-foreground' : 'hover:bg-hover text-foreground'
      )}
    >
      <div className="flex items-center justify-center px-1.5" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <div className={cn('flex items-center justify-center transition-opacity duration-125', isChecked || hasAnyChecked ? 'opacity-100' : 'opacity-0 group-hover/row:opacity-100 focus-within:opacity-100')}>
          <Checkbox checked={isChecked} aria-label={`选择 ${host.name}`} onCheckedChange={(v) => onToggleChecked(host.id, Boolean(v))} />
        </div>
      </div>

      <div className="flex min-w-0 flex-col items-start justify-center overflow-hidden px-2.5">
        <div className="flex max-w-full min-w-0 items-center justify-start gap-2">
          <button
            type="button"
            title={host.favorite ? '取消收藏' : '加入收藏'}
            aria-label={host.favorite ? '取消收藏' : '加入收藏'}
            onClick={(e) => { e.stopPropagation(); onToggleFavorite(host) }}
            onDoubleClick={(e) => e.stopPropagation()}
            className={cn(
              'inline-flex size-5 shrink-0 items-center justify-center rounded-sm transition-[color,background-color,transform] duration-125 ease-[var(--ease-press)] active:scale-75 hover:bg-hover',
              host.favorite ? 'text-warning' : 'text-subtle-foreground hover:text-warning'
            )}
          >
            <Star className={cn('size-3.5', host.favorite && 'fill-warning text-warning')} />
          </button>
          <span
            title={hostOnlineTitle(probe, activeSessionCount)}
            className={cn('size-1.5 shrink-0 rounded-full', !probe ? 'bg-subtle-foreground/45' : probe.reachable ? 'bg-success' : 'bg-danger')}
          />
          <span className="truncate text-base font-medium text-foreground" title={nameTooltip}>{host.name}</span>
          <HostGuardBadges host={host} />
          {tags.length > 0 && (
            <div className="flex shrink-0 items-center gap-1">
              {tags.slice(0, 2).map((tag) => (
                <span key={tag} className="rounded-sm bg-hover px-1.5 text-xs font-medium text-muted-foreground">{tag}</span>
              ))}
              {tags.length > 2 && (
                <span title={tags.join(', ')} className="rounded-sm bg-hover px-1 text-xs font-medium text-subtle-foreground tabular-nums">
                  +{tags.length - 2}
                </span>
              )}
            </div>
          )}
          {showExtensions && <HostServiceCountBadge hostId={host.id} />}
        </div>

        {layout.stackAddress && (
          <div className="mt-0.5 flex max-w-full min-w-0 items-center justify-start gap-1.5 pl-7">
            <span className="truncate font-mono text-sm text-muted-foreground tabular-nums" title={`${host.username}@${host.host}:${host.port}`}>
              {maskAddress(host.host, host.port, privacyMask)}
            </span>
            {renderCopyBtn('inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity duration-125 group-hover/row:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100')}
          </div>
        )}
      </div>

      {layout.showAddressCol && (
        <div className="flex min-w-0 items-center justify-center gap-1.5 overflow-hidden px-2.5">
          <span className="selectable truncate font-mono text-sm text-muted-foreground tabular-nums" title={`${host.username}@${host.host}:${host.port}`}>
            {maskAddress(host.host, host.port, privacyMask)}
          </span>
          {renderCopyBtn('inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity duration-125 group-hover/row:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100')}
        </div>
      )}

      {layout.showLatencyCol && (
        <div className="flex min-w-0 items-center justify-center px-2.5">
          <LatencyCell probe={probe} />
        </div>
      )}

      {layout.showMetricsCol && (
        <div className="flex min-w-0 items-center justify-center overflow-hidden px-2.5" title={metricsEnabled ? metricsTooltip : '已关闭实时资源采集'}>
          {metricsEnabled && !probe ? (
            <span className="text-xs text-subtle-foreground">采集中…</span>
          ) : !metricsEnabled || !probe || !probe.reachable || !metrics ? (
            <span className="text-sm text-subtle-foreground">—</span>
          ) : layout.compactMetrics ? (
            <div className="flex items-center gap-2.5 whitespace-nowrap">
              <MetricProgressCell label="CPU" pct={metrics.cpuPercent} compact />
              <MetricProgressCell label="内存" pct={metrics.memPercent} compact />
            </div>
          ) : (
            <div className="grid w-full max-w-[332px] grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)] gap-x-3.5 gap-y-1 whitespace-nowrap">
              <MetricProgressCell label={`核心${metrics.cpuCores > 0 ? `(${metrics.cpuCores}C)` : ''}`} pct={metrics.cpuPercent} />
              <div className="flex min-w-0 items-center justify-between gap-1.5 font-mono text-xs tabular-nums">
                <span className="shrink-0 font-sans text-muted-foreground">网速</span>
                <span className="inline-flex items-center gap-1.5 truncate">
                  <span className="text-success">↑{fmtRateShort(metrics.netTxBytesPerSec)}</span>
                  <span className="text-info">↓{fmtRateShort(metrics.netRxBytesPerSec)}</span>
                </span>
              </div>
              <MetricProgressCell label={`内存${metrics.memTotalBytes > 0 ? `(${fmtBytesShort(metrics.memTotalBytes)})` : ''}`} pct={metrics.memPercent} />
              <div className="flex min-w-0 items-center justify-between gap-1.5 tabular-nums">
                <span className="shrink-0 text-xs text-muted-foreground">
                  磁盘{metrics.diskTotalBytes > 0 ? `(${fmtBytesShort(metrics.diskTotalBytes)})` : ''}
                </span>
                <span className="inline-flex items-center gap-1 font-mono text-xs">
                  <span className={cn('size-1.5 shrink-0 rounded-full', metrics.diskPercent >= 85 ? 'bg-danger' : metrics.diskPercent >= 70 ? 'bg-warning' : 'bg-success')} />
                  <span className={metricLevelColor(metrics.diskPercent).text}>{metrics.diskPercent.toFixed(1)}%</span>
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {layout.showNoteCol && (
        <div className="min-w-0 truncate px-2.5 text-center text-sm text-muted-foreground" title={host.note}>
          {host.note || <span className="text-subtle-foreground">—</span>}
        </div>
      )}

      <div className="sticky right-0 z-10 h-full rounded-r-md bg-surface-2" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <div className={cn('flex h-full items-center justify-center gap-1 rounded-r-md px-1.5 transition-colors duration-125', rowOverlayClass)}>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={isConnecting}
            title={activeSessionCount > 0 ? '切换到活跃会话' : '连接主机'}
            aria-label="连接主机"
            className="text-foreground hover:bg-selected"
            onClick={(e) => onConnect(host, { forceNew: e.ctrlKey || e.metaKey })}
          >
            {isConnecting ? <Loader2 className="size-3.5 animate-spin text-brand" /> : <Terminal className="size-3.5" />}
          </Button>
          {[
            { key: 'split', title: '右侧分屏打开', icon: Columns2, disabled: isConnecting, onClick: () => onOpenInSplit(host) },
            { key: 'edit', title: '编辑主机', icon: Pencil, disabled: false, onClick: () => onEdit(host.id) },
            {
              key: 'more',
              title: '更多操作',
              icon: MoreHorizontal,
              disabled: false,
              onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
                const rect = e.currentTarget.getBoundingClientRect()
                onSelect(host.id)
                onOpenHostMenu(host, rect.right, rect.bottom + 4)
              }
            }
          ].map(({ key, title, icon: ActIcon, disabled, onClick }) => (
            <Button
              key={key}
              variant="ghost"
              size="icon-sm"
              disabled={disabled}
              title={title}
              aria-label={title}
              className="text-muted-foreground group-hover/row:text-foreground"
              onClick={onClick}
            >
              <ActIcon className="size-3.5" />
            </Button>
          ))}
        </div>
      </div>
    </div>
  )
})

type ContextMenuState =
  | { kind: 'host'; host: HostSummary; x: number; y: number }
  | { kind: 'group'; group: Group; x: number; y: number }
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
  trailing?: React.ReactNode
}

function SharedContextMenu({
  menu,
  flatGroups,
  activeSessionCountByHost,
  onClose,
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
  onClose: () => void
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
  const [pos, setPos] = useState({ left: -9999, top: -9999 })
  const [showMoveList, setShowMoveList] = useState(false)

  useEffect(() => {
    setShowMoveList(false)
  }, [menu])

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return
    const rect = menuRef.current.getBoundingClientRect()
    const margin = 8
    setPos({
      left: Math.min(Math.max(margin, menu.x), Math.max(margin, window.innerWidth - rect.width - margin)),
      top: Math.min(Math.max(margin, menu.y), Math.max(margin, window.innerHeight - rect.height - margin))
    })
  }, [menu, showMoveList])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (e: globalThis.MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose()
    }
    const onKeyDown = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onClose)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onClose)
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
            label: (activeSessionCountByHost[menu.host.id] ?? 0) > 0 ? '切换到活跃会话' : '连接主机',
            bold: true,
            onSelect: runAction(() => onConnect(menu.host))
          },
          ...((activeSessionCountByHost[menu.host.id] ?? 0) > 0
            ? [{ key: 'new-sess', icon: Plus, label: '新建独立会话', onSelect: runAction(() => onConnect(menu.host, { forceNew: true })) }]
            : []),
          { key: 'split', icon: Columns2, label: '右侧分屏打开', onSelect: runAction(() => onOpenInSplit(menu.host)) },
          { key: 'div-1', divider: true },
          { key: 'edit', icon: Pencil, label: '编辑主机', onSelect: runAction(() => onEditHost(menu.host.id)) },
          { key: 'dup', icon: Copy, label: '复制主机', onSelect: runAction(() => onDuplicateHost(menu.host)) },
          {
            key: 'fav',
            icon: Star,
            iconClass: menu.host.favorite ? 'fill-warning text-warning!' : undefined,
            label: menu.host.favorite ? '取消收藏' : '加入收藏',
            onSelect: runAction(() => onToggleFavorite(menu.host))
          },
          {
            key: 'move',
            icon: FolderInput,
            label: '移动到分组',
            onSelect: () => setShowMoveList((v) => !v),
            trailing: <ChevronRight className={cn('ml-auto size-3 transition-transform', showMoveList && 'rotate-90')} />
          }
        ]
      : []

  const hostBottomEntries: MenuEntry[] =
    menu.kind === 'host'
      ? [
          { key: 'div-2', divider: true },
          { key: 'copy-addr', icon: Copy, label: '复制地址', onSelect: runAction(() => onCopyAddress(menu.host)) },
          { key: 'copy-cmd', icon: Terminal, label: '复制 SSH 命令', onSelect: runAction(() => onCopySshCommand(menu.host)) },
          { key: 'copy-info', icon: Server, label: '复制连接信息', onSelect: runAction(() => onCopyConnInfo(menu.host.id, false)) },
          { key: 'copy-secret', icon: KeyRound, label: '复制连接信息（含密码）', onSelect: runAction(() => onCopyConnInfo(menu.host.id, true)) },
          { key: 'div-3', divider: true },
          { key: 'del', icon: Trash2, label: '删除主机', danger: true, onSelect: runAction(() => onDeleteHost(menu.host)) }
        ]
      : []

  const groupEntries: MenuEntry[] =
    menu.kind === 'group'
      ? [
          { key: 'new-host', icon: Plus, label: '新建主机', onSelect: runAction(() => onNewHostInGroup(menu.group.id)) },
          { key: 'new-sub', icon: FolderPlus, label: '新建子分组', onSelect: runAction(() => onNewSubGroup(menu.group)) },
          { key: 'rename', icon: Pencil, label: '重命名分组', onSelect: runAction(() => onRenameGroup(menu.group)) },
          { key: 'div-g', divider: true },
          { key: 'del-g', icon: Trash2, label: '删除分组', danger: true, onSelect: runAction(() => onDeleteGroup(menu.group)) }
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
        onClick={entry.onSelect}
        className={cn(
          'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-base transition-[color,background-color,transform] duration-115 active:scale-[0.985] [&_svg]:size-3.5 [&_svg]:shrink-0',
          entry.danger
            ? 'text-danger hover:bg-[var(--status-danger-bg)] [&_svg]:text-danger'
            : 'text-popover-foreground hover:bg-accent hover:text-accent-foreground [&_svg]:text-muted-foreground',
          entry.bold && 'font-medium'
        )}
      >
        {Icon && <Icon className={entry.iconClass} />}
        <span>{entry.label}</span>
        {entry.trailing}
      </button>
    )
  }

  return (
    <div
      ref={menuRef}
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-50 min-w-48 rounded-lg p-1 text-popover-foreground shadow-[var(--shadow-popover)] arc-glass-popover arc-popover-anim"
    >
      {menu.kind === 'host' ? (
        <>
          {hostEntries.map(renderEntry)}
          {showMoveList && (
            <div className="my-1 max-h-40 space-y-0.5 overflow-y-auto rounded-md bg-surface-2 p-1">
              <button
                type="button"
                role="menuitem"
                className={cn('flex h-6 w-full items-center rounded-sm px-2 text-left text-sm hover:bg-hover', !menu.host.groupId && 'font-medium text-foreground')}
                onClick={runAction(() => onMoveHostToGroup([menu.host.id], ''))}
              >
                不分组
              </button>
              {flatGroups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  role="menuitem"
                  style={{ paddingLeft: `${g.depth * 12 + 8}px` }}
                  className={cn('flex h-6 w-full items-center gap-1 truncate rounded-sm pr-2 text-left text-sm hover:bg-hover', menu.host.groupId === g.id && 'font-medium text-foreground')}
                  onClick={runAction(() => onMoveHostToGroup([menu.host.id], g.id))}
                >
                  {g.depth > 0 && <span className="text-subtle-foreground">└</span>}
                  <span className="truncate">{g.name}</span>
                </button>
              ))}
            </div>
          )}
          {hostBottomEntries.map(renderEntry)}
        </>
      ) : (
        groupEntries.map(renderEntry)
      )}
    </div>
  )
}

export const HostManagerView = React.memo(function HostManagerView({ visible }: { visible: boolean }) {
  const {
    groups, hosts, prefs, loading, selectedNav, searchQuery, searchScope, setSelectedNav, setSearchQuery, setSearchScope,
    refreshList, saveGroup, deleteGroup, saveHost, deleteHost, duplicateHost, toggleFavorite, updatePrefs, probeHosts, syncProbingLoop, stopProbingLoop
  } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups, hosts: s.hosts, prefs: s.prefs, loading: s.loading, selectedNav: s.selectedNav, searchQuery: s.searchQuery,
      searchScope: s.searchScope, setSelectedNav: s.setSelectedNav, setSearchQuery: s.setSearchQuery, setSearchScope: s.setSearchScope,
      refreshList: s.refreshList, saveGroup: s.saveGroup, deleteGroup: s.deleteGroup, saveHost: s.saveHost, deleteHost: s.deleteHost,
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
  const [sidebarWidth, setSidebarWidth] = useState<number>(readStoredSidebarWidth)
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const resizeStartRef = useRef<{ x: number; width: number } | null>(null)

  const handleSidebarResizeStart = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      resizeStartRef.current = { x: e.clientX, width: sidebarWidth }
      setResizingSidebar(true)
    },
    [sidebarWidth]
  )

  useEffect(() => {
    if (!resizingSidebar) return
    const onMove = (e: PointerEvent) => {
      const start = resizeStartRef.current
      if (start) setSidebarWidth(Math.min(SIDEBAR_MAX_PX, Math.max(SIDEBAR_MIN_PX, start.width + (e.clientX - start.x))))
    }
    const onUp = () => {
      setResizingSidebar(false)
      resizeStartRef.current = null
    }
    const evts = ['pointerup', 'pointercancel', 'blur'] as const
    window.addEventListener('pointermove', onMove)
    evts.forEach((ev) => window.addEventListener(ev, onUp))
    return () => {
      window.removeEventListener('pointermove', onMove)
      evts.forEach((ev) => window.removeEventListener(ev, onUp))
    }
  }, [resizingSidebar])

  useEffect(() => {
    if (resizingSidebar) return
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth))
    } catch {
      // 忽略存储异常
    }
  }, [sidebarWidth, resizingSidebar])

  const mainSectionRef = useRef<HTMLElement | null>(null)
  const [mainWidth, setMainWidth] = useState(0)
  useEffect(() => {
    const el = mainSectionRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => setMainWidth(Math.round(el.clientWidth))
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (!isMobile && mobileDrawerOpen) setMobileDrawerOpen(false)
  }, [isMobile, mobileDrawerOpen])

  const [searchInput, setSearchInput] = useState(searchQuery)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const moreMenuCloseTimerRef = useRef<number | null>(null)

  const openMoreMenuHover = useCallback(() => {
    if (moreMenuCloseTimerRef.current !== null) {
      window.clearTimeout(moreMenuCloseTimerRef.current)
      moreMenuCloseTimerRef.current = null
    }
    setMoreMenuOpen(true)
  }, [])

  const scheduleCloseMoreMenu = useCallback(() => {
    if (moreMenuCloseTimerRef.current !== null) window.clearTimeout(moreMenuCloseTimerRef.current)
    moreMenuCloseTimerRef.current = window.setTimeout(() => {
      moreMenuCloseTimerRef.current = null
      setMoreMenuOpen(false)
    }, 160)
  }, [])

  useEffect(() => () => {
    if (moreMenuCloseTimerRef.current !== null) window.clearTimeout(moreMenuCloseTimerRef.current)
  }, [])

  useEffect(() => { setSearchInput(searchQuery) }, [searchQuery])
  useEffect(() => {
    if (searchInput === searchQuery) return
    const timer = window.setTimeout(() => setSearchQuery(searchInput), 120)
    return () => window.clearTimeout(timer)
  }, [searchInput, searchQuery, setSearchQuery])

  const [pageVisible, setPageVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible'
  )
  useEffect(() => {
    const onVisibility = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  const filteredHosts = useMemo(
    () => selectFilteredHosts({ groups, hosts, selectedNav, searchQuery, searchScope }),
    [groups, hosts, selectedNav, searchQuery, searchScope]
  )
  const quickConnect = useMemo(() => detectQuickConnect(searchInput), [searchInput])
  const groupTree = useMemo(() => buildGroupTree(groups, hosts), [groups, hosts])
  const flatGroups = useMemo(() => flattenGroupTree(groupTree), [groupTree])
  const favoriteHosts = useMemo(() => hosts.filter((h) => h.favorite), [hosts])
  const recentHosts = useMemo(
    () => [...hosts].filter((h) => h.lastConnectedAt > 0).sort((a, b) => b.lastConnectedAt - a.lastConnectedAt).slice(0, 15),
    [hosts]
  )
  const frequentHosts = useMemo(
    () => [...hosts].filter((h) => h.useCount > 0).sort((a, b) => b.useCount - a.useCount).slice(0, 15),
    [hosts]
  )

  const currentNavTitle = useMemo(() => {
    const staticNames: Record<string, string> = { all: '全部主机', favorites: '收藏', recent: '最近', frequent: '常用' }
    return staticNames[selectedNav] ?? groups.find((g) => g.id === selectedNav)?.name ?? '全部主机'
  }, [selectedNav, groups])

  const probeTargetIds = useMemo(() => getNavHostIds(hosts, groups, selectedNav), [hosts, groups, selectedNav])
  const probeTargetKey = useMemo(() => probeTargetIds.join(','), [probeTargetIds])
  const probeTargetIdsRef = useRef<string[]>(probeTargetIds)
  probeTargetIdsRef.current = probeTargetIds

  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [checkedIds, setCheckedIds] = useState<string[]>([])
  const checkedSet = useMemo(() => new Set(checkedIds), [checkedIds])
  const checkedSetRef = useRef(checkedSet)
  checkedSetRef.current = checkedSet

  const [selectedHostId, setSelectedHostId] = useState<string | null>(null)
  const [quickConnectFocused, setQuickConnectFocused] = useState(false)
  const [probingNow, setProbingNow] = useState(false)
  const [connectingIds, setConnectingIds] = useState<Set<string>>(() => new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)

  const [groupDialogOpen, setGroupDialogOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<Group | null>(null)
  const [newGroupParent, setNewGroupParent] = useState<Group | null>(null)
  const [groupNameInput, setGroupNameInput] = useState('')
  const [splitPickerSource, setSplitPickerSource] = useState<HostSummary | null>(null)
  const [splitOpening, setSplitOpening] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState<
    | { kind: 'host'; host: HostSummary }
    | { kind: 'group'; group: Group }
    | { kind: 'batch'; ids: string[] }
    | null
  >(null)

  const tableScrollRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const pendingScrollHostIdRef = useRef<string | null>(null)

  useEffect(() => { setQuickConnectFocused(Boolean(quickConnect)) }, [quickConnect?.rawInput])
  useEffect(() => {
    if (checkedIds.length === 0) return
    const valid = new Set(hosts.map((h) => h.id))
    const pruned = checkedIds.filter((id) => valid.has(id))
    if (pruned.length !== checkedIds.length) setCheckedIds(pruned)
  }, [hosts, checkedIds])

  useEffect(() => {
    useHostsStore.getState().initEvents()
    useHostProbesStore.getState().initEvents()
    void refreshList().catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
  }, [refreshList])

  useEffect(() => {
    const ids = probeTargetIdsRef.current
    if (visible && pageVisible && ids.length > 0) void syncProbingLoop(ids).catch(() => {})
    else void stopProbingLoop().catch(() => {})
    return () => { void stopProbingLoop().catch(() => {}) }
  }, [visible, pageVisible, probeTargetKey, prefs.showHostMetrics, syncProbingLoop, stopProbingLoop])

  const colVisibleSet = useMemo(() => new Set(prefs.visibleColumns), [prefs.visibleColumns])
  const tableLayout = useMemo(
    () =>
      buildTableLayout(
        {
          address: colVisibleSet.has('address'),
          latency: colVisibleSet.has('latency'),
          metrics: colVisibleSet.has('metrics'),
          note: colVisibleSet.has('note')
        },
        mainWidth
      ),
    [colVisibleSet, mainWidth]
  )

  const useVirtual = filteredHosts.length > VIRTUALIZE_THRESHOLD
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
    if (isMobile) return MOBILE_CARD_SLOT_PX
    const needsTall = (tableLayout.showMetricsCol && prefs.showHostMetrics && !tableLayout.compactMetrics) || tableLayout.stackAddress
    return needsTall ? Math.max(cssRowHeightPx, 48) : cssRowHeightPx
  }, [isMobile, cssRowHeightPx, tableLayout.showMetricsCol, tableLayout.compactMetrics, tableLayout.stackAddress, prefs.showHostMetrics])

  const rowVirtualizer = useVirtualizer({
    count: useVirtual ? filteredHosts.length : 0,
    getScrollElement: () => tableScrollRef.current,
    estimateSize: () => estimatedRowPx,
    overscan: 10
  })

  useEffect(() => {
    if (useVirtual) rowVirtualizer.measure()
  }, [useVirtual, estimatedRowPx, rowVirtualizer])

  const scrollHostIntoView = useCallback(
    (hostId: string, indexHint?: number) => {
      const idx = typeof indexHint === 'number' ? indexHint : filteredHosts.findIndex((h) => h.id === hostId)
      if (idx < 0) return
      if (useVirtual) {
        rowVirtualizer.scrollToIndex(idx, { align: 'auto' })
      } else {
        tableScrollRef.current?.querySelector<HTMLElement>(`[data-host-id="${CSS.escape(hostId)}"]`)?.scrollIntoView({ block: 'nearest' })
      }
    },
    [filteredHosts, useVirtual, rowVirtualizer]
  )

  useEffect(() => {
    const pendingId = pendingScrollHostIdRef.current
    if (!pendingId) return
    const idx = filteredHosts.findIndex((h) => h.id === pendingId)
    if (idx >= 0) {
      pendingScrollHostIdRef.current = null
      scrollHostIntoView(pendingId, idx)
    }
  }, [filteredHosts, scrollHostIntoView])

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
  const someChecked = checkedIds.length > 0 && !allChecked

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
          (t) => t.tabId === afterLeft.activeTabId || collectLeafPanes(t.root).some((l) => l.sessionId === leftSession.sessionId)
        )
        const leftLeaf = tab ? collectLeafPanes(tab.root)[0] : null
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
    if (checkedSet.size === 0) return []
    const ordered = filteredHosts.filter((h) => checkedSet.has(h.id))
    const seen = new Set(ordered.map((h) => h.id))
    for (const h of hosts) if (checkedSet.has(h.id) && !seen.has(h.id)) ordered.push(h)
    return ordered
  }, [filteredHosts, hosts, checkedSet])

  const handleBatchConnect = useCallback(async () => {
    if (checkedHosts.length === 0 || batchBusy) return
    setBatchBusy(true)
    const ids = checkedHosts.map((h) => h.id)
    setConnecting(ids, true)
    try {
      const results = await Promise.allSettled(
        checkedHosts.map((row) =>
          useSessionsStore.getState().connectHost(row.id, { openFiles: row.openFilesByDefault, openMonitor: row.openMonitorByDefault })
        )
      )
      const okCount = results.filter((r) => r.status === 'fulfilled').length
      const failCount = results.length - okCount
      if (okCount > 0 && failCount === 0) toast.success(`已连接 ${okCount} 台主机`)
      else if (okCount > 0) toast.warning(`已连接 ${okCount} 台，${failCount} 台失败`)
      else toast.error('批量连接失败，请检查网络或凭据')
      setCheckedIds([])
    } finally {
      setConnecting(ids, false)
      setBatchBusy(false)
    }
  }, [checkedHosts, batchBusy])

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
      await useSessionsStore.getState().connectHost(first.id, { openFiles: first.openFilesByDefault, openMonitor: first.openMonitorByDefault })
      const afterFirst = useSessionsStore.getState()
      const tabId = afterFirst.activeTabId
      const tab = afterFirst.tabs.find((t) => t.tabId === tabId)
      const pane1 = tab ? collectLeafPanes(tab.root)[0]?.paneId : undefined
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

  const handleMoveHostsToGroup = useCallback(
    async (hostIds: string[], targetGroupId: string) => {
      const allHosts = useHostsStore.getState().hosts
      const targets = hostIds.map((id) => allHosts.find((h) => h.id === id)).filter((h): h is HostSummary => Boolean(h && h.groupId !== targetGroupId))
      if (targets.length === 0) return
      const targetGroupName = targetGroupId === '' ? '未分组' : useHostsStore.getState().groups.find((g) => g.id === targetGroupId)?.name ?? '目标分组'
      let moved = 0
      for (const item of targets) {
        try {
          const fullCfg = await backendApi.getHostForEdit(item.id)
          await saveHost({ ...fullCfg, groupId: targetGroupId })
          moved += 1
        } catch (err) {
          toast.error(`移动「${item.name}」失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (moved > 0) {
        toast.success(moved === 1 ? `已将「${targets[0].name}」归入「${targetGroupName}」` : `已将 ${moved} 台主机归入「${targetGroupName}」`)
      }
    },
    [saveHost]
  )

  const handleDragStartHost = useCallback((e: DragEvent<HTMLElement>, hostId: string) => {
    const draggingIds = checkedSetRef.current.has(hostId) ? Array.from(checkedSetRef.current) : [hostId]
    e.dataTransfer.setData(DRAG_HOST_MIME, JSON.stringify(draggingIds))
    e.dataTransfer.effectAllowed = 'move'
  }, [])

  const handleGroupDragOver = useCallback((e: DragEvent<HTMLElement>, targetKey: string) => {
    if (!e.dataTransfer.types.includes(DRAG_HOST_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverTarget((prev) => (prev === targetKey ? prev : targetKey))
  }, [])

  const handleGroupDrop = useCallback(
    (e: DragEvent<HTMLElement>, targetGroupId: string) => {
      setDragOverTarget(null)
      const raw = e.dataTransfer.getData(DRAG_HOST_MIME)
      if (!raw) return
      e.preventDefault()
      try {
        const ids = JSON.parse(raw) as unknown
        if (Array.isArray(ids) && ids.length > 0) {
          void handleMoveHostsToGroup(ids.filter((x): x is string => typeof x === 'string'), targetGroupId)
        }
      } catch {
        // 忽略非法拖拽数据
      }
    },
    [handleMoveHostsToGroup]
  )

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
      if (newGroupParent) setExpandedGroups((prev) => ({ ...prev, [newGroupParent.id]: true }))
      setGroupDialogOpen(false)
      toast.success(editingGroup ? '已重命名分组' : '已创建分组')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const executeConfirm = async () => {
    if (!confirmTarget) return
    try {
      if (confirmTarget.kind === 'host') {
        await deleteHost(confirmTarget.host.id)
        setCheckedIds((prev) => prev.filter((id) => id !== confirmTarget.host.id))
        toast.success('已删除主机')
      } else if (confirmTarget.kind === 'group') {
        await deleteGroup(confirmTarget.group.id)
        toast.success('已删除分组')
      } else if (confirmTarget.kind === 'batch') {
        for (const id of confirmTarget.ids) await deleteHost(id)
        setCheckedIds([])
        toast.success(`已删除 ${confirmTarget.ids.length} 台主机`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConfirmTarget(null)
    }
  }

  const handleKeyboardNavigation = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      if (e.nativeEvent.isComposing) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (filteredHosts.length === 0) return
        if (quickConnectFocused) {
          setQuickConnectFocused(false)
          setSelectedHostId(filteredHosts[0].id)
          scrollHostIntoView(filteredHosts[0].id, 0)
          return
        }
        const curIdx = filteredHosts.findIndex((h) => h.id === selectedHostId)
        const nextIdx = curIdx < 0 ? 0 : Math.min(filteredHosts.length - 1, curIdx + 1)
        setSelectedHostId(filteredHosts[nextIdx].id)
        scrollHostIntoView(filteredHosts[nextIdx].id, nextIdx)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (quickConnectFocused || filteredHosts.length === 0) return
        const curIdx = filteredHosts.findIndex((h) => h.id === selectedHostId)
        if (curIdx <= 0) {
          if (quickConnect) {
            setQuickConnectFocused(true)
            setSelectedHostId(null)
            return
          }
          const lastIdx = filteredHosts.length - 1
          setSelectedHostId(filteredHosts[lastIdx].id)
          scrollHostIntoView(filteredHosts[lastIdx].id, lastIdx)
          return
        }
        const prevIdx = curIdx - 1
        setSelectedHostId(filteredHosts[prevIdx].id)
        scrollHostIntoView(filteredHosts[prevIdx].id, prevIdx)
        return
      }
      if (e.key === 'Escape' && e.currentTarget === searchInputRef.current) {
        if (searchInput) {
          e.preventDefault()
          setSearchInput('')
          setSearchQuery('')
        } else {
          searchInputRef.current?.blur()
        }
        return
      }
      if (e.key === 'Enter') {
        if (quickConnect && quickConnectFocused) {
          e.preventDefault()
          useUiStore.getState().openQuickConnectModal(quickConnect.rawInput)
          return
        }
        const target = filteredHosts.find((h) => h.id === selectedHostId) ?? (searchInput.trim() && filteredHosts.length > 0 ? filteredHosts[0] : null)
        if (!target) {
          if (quickConnect) {
            e.preventDefault()
            useUiStore.getState().openQuickConnectModal(quickConnect.rawInput)
          }
          return
        }
        e.preventDefault()
        if (e.shiftKey) setSplitPickerSource(target)
        else void handleConnect(target, { forceNew: e.ctrlKey || e.metaKey })
      }
    },
    [filteredHosts, quickConnect, quickConnectFocused, selectedHostId, searchInput, scrollHostIntoView, handleConnect, setSearchQuery]
  )

  useEffect(() => {
    if (!visible) return
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || groupDialogOpen || confirmTarget !== null) return
      const ui = useUiStore.getState()
      if (ui.commandPaletteOpen || ui.settingsModalOpen || ui.editModalOpen || ui.quickConnectOpen || ui.importExportModalOpen || ui.quitConfirmOpen || ui.authPromptQueue.length > 0) return
      const target = e.target as HTMLElement | null
      const inEditable = target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      const isModF = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f'
      const isSlash = !inEditable && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === '/'
      if (isModF || isSlash) {
        e.preventDefault()
        e.stopPropagation()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [visible, groupDialogOpen, confirmTarget])

  const hasActiveFilter = Boolean(searchQuery.trim() || (selectedNav !== 'all' && hosts.length > 0))
  const clearFilters = useCallback(() => {
    setSearchInput('')
    setSearchQuery('')
    if (selectedNav !== 'all') setSelectedNav('all')
    searchInputRef.current?.focus()
  }, [selectedNav, setSearchQuery, setSelectedNav])

  const handleSelectRow = useCallback((hostId: string) => {
    setQuickConnectFocused(false)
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
  const handleOpenHostMenu = useCallback((host: HostSummary, x: number, y: number) => setContextMenu({ kind: 'host', host, x, y }), [])

  const renderGroupTreeNodes = (nodes: GroupTreeNode[]) =>
    nodes.map((node) => {
      const grp = node.group
      const hasChildren = node.children.length > 0
      const expanded = Boolean(expandedGroups[grp.id])
      const active = selectedNav === grp.id
      const isDragOver = dragOverTarget === grp.id

      return (
        <div key={grp.id}>
          <div
            role="button"
            tabIndex={0}
            style={{ paddingLeft: `${node.depth * 16 + 8}px` }}
            onClick={() => setSelectedNav(grp.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                setSelectedNav(grp.id)
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setContextMenu({ kind: 'group', group: grp, x: e.clientX, y: e.clientY })
            }}
            onDragOver={(e) => handleGroupDragOver(e, grp.id)}
            onDragLeave={() => setDragOverTarget((prev) => (prev === grp.id ? null : prev))}
            onDrop={(e) => handleGroupDrop(e, grp.id)}
            className={cn(
              'group/grp flex h-7 w-full items-center gap-2 rounded-md pr-2 text-base cursor-pointer transition-[color,background-color,transform] duration-125 active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
              isDragOver ? 'bg-selected text-foreground ring-1 ring-brand/60' : active ? 'bg-selected font-medium text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground'
            )}
          >
            {active || expanded ? (
              <FolderOpen className={cn('size-4 shrink-0 transition-colors duration-125', active ? 'text-info' : 'text-info/80')} />
            ) : (
              <Folder className="size-4 shrink-0 text-info/70 transition-colors duration-125 group-hover/grp:text-info" />
            )}
            <span className="min-w-0 flex-1 truncate">{grp.name}</span>
            {hasChildren && (
              <button
                type="button"
                aria-label={expanded ? '折叠子分组' : '展开子分组'}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                onClick={(e) => {
                  e.stopPropagation()
                  setExpandedGroups((prev) => ({ ...prev, [grp.id]: !prev[grp.id] }))
                }}
              >
                {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              </button>
            )}
            <span className="shrink-0 text-sm text-subtle-foreground tabular-nums group-hover/grp:hidden">{node.totalHostCount}</span>
            <div className="hidden shrink-0 items-center gap-0.5 group-hover/grp:flex" onClick={(e) => e.stopPropagation()}>
              <button type="button" title="新建子分组" aria-label="新建子分组" className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground" onClick={() => openCreateGroupDialog(grp)}>
                <FolderPlus className="size-3.5" />
              </button>
              <button type="button" title="重命名分组" aria-label="重命名分组" className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground" onClick={() => openRenameGroupDialog(grp)}>
                <Pencil className="size-3.5" />
              </button>
              <button type="button" title="删除分组" aria-label="删除分组" className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-[var(--status-danger-bg)] hover:text-danger" onClick={() => setConfirmTarget({ kind: 'group', group: grp })}>
                <Trash2 className="size-3.5" />
              </button>
            </div>
          </div>
          {hasChildren && expanded && <div className="space-y-0.5">{renderGroupTreeNodes(node.children)}</div>}
        </div>
      )
    })

  const navItems = [
    { id: 'all', label: '全部主机', count: hosts.length, icon: Layers, tone: 'text-info', droppable: true },
    { id: 'favorites', label: '收藏', count: favoriteHosts.length, icon: Star, tone: 'text-warning', droppable: false },
    { id: 'recent', label: '最近', count: recentHosts.length, icon: Clock, tone: 'text-success', droppable: false },
    { id: 'frequent', label: '常用', count: frequentHosts.length, icon: Flame, tone: 'text-env-orange', droppable: false }
  ] as const

  const renderMobileCard = (row: HostSummary, offsetY?: number) => (
    <MobileHostCard
      key={row.id}
      host={row}
      offsetY={offsetY}
      isConnecting={connectingIds.has(row.id)}
      privacyMask={prefs.privacyMask}
      onConnect={handleConnect}
      onOpenHostMenu={handleOpenHostMenu}
    />
  )

  const renderDesktopRow = (row: HostSummary, offsetY?: number) => (
    <HostRow
      key={row.id}
      host={row}
      layout={tableLayout}
      offsetY={offsetY}
      isChecked={checkedSet.has(row.id)}
      hasAnyChecked={checkedIds.length > 0}
      isSelected={selectedHostId === row.id}
      isConnecting={connectingIds.has(row.id)}
      activeSessionCount={activeSessionCountByHost[row.id] ?? 0}
      metricsEnabled={prefs.showHostMetrics}
      privacyMask={prefs.privacyMask}
      showExtensions={prefs.showExtensions}
      onSelect={handleSelectRow}
      onToggleChecked={toggleRowChecked}
      onToggleFavorite={handleToggleFav}
      onConnect={handleConnect}
      onOpenInSplit={handleOpenInSplit}
      onEdit={handleEditHost}
      onCopyAddress={handleCopyAddress}
      onOpenHostMenu={handleOpenHostMenu}
      onDragStartHost={handleDragStartHost}
    />
  )

  return (
    <div className="flex h-full w-full overflow-hidden bg-surface-2">
      {!isMobile && !prefs.sidebarCollapsed && (
        <>
          <aside style={{ width: `${sidebarWidth}px` }} className="flex h-full shrink-0 flex-col bg-surface-1 select-none">
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 px-3">
              <span className="text-base font-semibold text-foreground">主机</span>
              <div className="flex items-center gap-0.5">
                <TipBtn tip="新建分组" onClick={() => openCreateGroupDialog(null)}><FolderPlus className="size-3.5" /></TipBtn>
                <TipBtn tip="收起侧栏" onClick={() => void updatePrefs({ sidebarCollapsed: true })}><PanelLeft className="size-3.5" /></TipBtn>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              <div className="space-y-0.5">
                {navItems.map((item) => {
                  const Icon = item.icon
                  const active = selectedNav === item.id
                  const isDragOver = item.droppable && dragOverTarget === '__ungroup__'
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedNav(item.id)}
                      onDragOver={item.droppable ? (e) => handleGroupDragOver(e, '__ungroup__') : undefined}
                      onDragLeave={item.droppable ? () => setDragOverTarget((prev) => (prev === '__ungroup__' ? null : prev)) : undefined}
                      onDrop={item.droppable ? (e) => handleGroupDrop(e, '') : undefined}
                      className={cn(
                        'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-base transition-[color,background-color,box-shadow,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                        isDragOver
                          ? 'bg-selected text-foreground ring-1 ring-brand/60'
                          : active
                            ? 'bg-selected font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
                            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                      )}
                    >
                      <Icon className={cn('size-4 shrink-0 transition-opacity duration-125', item.tone, active ? 'opacity-100' : 'opacity-80 group-hover:opacity-100')} />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      <span className="shrink-0 text-sm text-subtle-foreground tabular-nums">{item.count}</span>
                    </button>
                  )
                })}
              </div>

              <div className="mx-2 my-3 h-px bg-line-subtle" aria-hidden="true" />

              <div>
                <div className="group/sec flex h-6 items-center justify-between px-2">
                  <span className="text-xs font-medium tracking-[0.02em] text-subtle-foreground">分组</span>
                  <button
                    type="button"
                    title="新建分组"
                    aria-label="新建分组"
                    onClick={() => openCreateGroupDialog(null)}
                    className="inline-flex size-5 items-center justify-center rounded-sm text-subtle-foreground opacity-0 transition-opacity duration-125 group-hover/sec:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>
                {groupTree.length > 0 && <div className="mt-0.5 space-y-0.5">{renderGroupTreeNodes(groupTree)}</div>}
              </div>
            </div>
          </aside>

          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧栏宽度"
            data-separator={resizingSidebar ? 'active' : undefined}
            onPointerDown={handleSidebarResizeStart}
            className="arc-split-handle-v"
          />
        </>
      )}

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
                              setContextMenu({ kind: 'group', group: grpObj, x: rect.right, y: rect.bottom + 4 })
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
        {isMobile ? (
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
                  ref={searchInputRef}
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={handleKeyboardNavigation}
                  placeholder="搜索主机或输入 user@host:port 直连"
                  className="h-9 w-full rounded-md border border-line bg-[var(--control-bg)] pl-8 pr-8 text-base text-foreground placeholder:text-subtle-foreground outline-none focus:border-brand/80"
                />
                {searchInput && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => { setSearchInput(''); setSearchQuery(''); searchInputRef.current?.focus() }}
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
          <header className="flex h-11 shrink-0 items-center justify-between gap-3 bg-surface-2 px-4">
            <div className="flex min-w-0 items-center gap-2.5">
              {prefs.sidebarCollapsed && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <TipBtn tip="展开侧栏" size="icon-md" onClick={() => void updatePrefs({ sidebarCollapsed: false })}><PanelLeftOpen className="size-4" /></TipBtn>
                  <h2 className="text-md font-semibold tracking-[-0.01em] text-foreground whitespace-nowrap">{currentNavTitle}</h2>
                </div>
              )}

              <div className="flex h-7 w-70 min-w-50 shrink items-center rounded-md border border-line bg-[var(--control-bg)] shadow-[var(--btn-secondary-shadow)] transition-[border-color,background-color,box-shadow] duration-130 ease-[var(--ease-out)] hover:border-line-strong hover:bg-[var(--control-bg-hover)] focus-within:border-brand/80 focus-within:bg-[var(--control-bg-focus)] focus-within:ring-2 focus-within:ring-brand/25">
                <Search className="ml-2.5 size-3.5 shrink-0 text-subtle-foreground" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={handleKeyboardNavigation}
                  placeholder="搜索主机或 user@host 直连"
                  aria-label="搜索主机或输入 user@host:port 直连"
                  className="min-w-0 flex-1 bg-transparent px-2 text-base text-foreground placeholder:text-subtle-foreground outline-none"
                />
                {searchInput && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => { setSearchInput(''); setSearchQuery(''); searchInputRef.current?.focus() }}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
                <span className="mx-1 h-3.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button type="button" title="切换搜索范围" className="mr-1 inline-flex h-5 shrink-0 items-center gap-0.5 rounded-sm px-1.5 text-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground outline-none">
                      <span>{searchScope === 'all' ? '全部' : '当前组'}</span>
                      <ChevronDown className="size-3" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-32">
                    <DropdownMenuCheckboxItem checked={searchScope === 'current'} onCheckedChange={() => setSearchScope('current')}>当前组</DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem checked={searchScope === 'all'} onCheckedChange={() => setSearchScope('all')}>全部主机</DropdownMenuCheckboxItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button variant="default" size="md" onClick={() => useUiStore.getState().openNewHostModal(activeGroupForCreate)}>
                <Plus className="size-3.5" /><span>新建主机</span>
              </Button>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="secondary" size="md" aria-pressed={prefs.showHostMetrics} aria-label="实时资源" onClick={() => void handleToggleMetrics(!prefs.showHostMetrics)}>
                    <Activity className="size-3.5" /><span>资源</span>
                    {prefs.showHostMetrics && <span className="arc-status-pulse size-1.5 rounded-full bg-success text-success" />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{prefs.showHostMetrics ? '关闭实时资源采集' : '开启实时资源采集'}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="secondary" size="md" aria-pressed={prefs.privacyMask} aria-label="隐私打码" onClick={() => void updatePrefs({ privacyMask: !prefs.privacyMask })}>
                    {prefs.privacyMask ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}<span>隐私</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{prefs.privacyMask ? '恢复显示主机地址' : '隐藏地址尾段'}</TooltipContent>
              </Tooltip>
              <DropdownMenu modal={false} open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="md" aria-label="更多操作" onMouseEnter={openMoreMenuHover} onMouseLeave={scheduleCloseMoreMenu}>
                    <MoreHorizontal className="size-3.5" /><span>更多</span>
                    <ChevronDown className={cn('size-3 text-muted-foreground transition-transform duration-140 ease-[var(--ease-spring)]', moreMenuOpen && 'rotate-180')} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" sideOffset={6} className="w-48" onMouseEnter={openMoreMenuHover} onMouseLeave={scheduleCloseMoreMenu}>
                  {[
                    { key: 'ie', icon: ArrowUpDown, label: '导入导出主机', onClick: () => useUiStore.getState().openImportExportModal('ssh-config') },
                    { key: 'probe', icon: RefreshCw, iconCls: probingNow ? 'animate-spin' : undefined, label: '刷新延迟状态', onClick: () => void handleProbeNow() },
                    { key: 'list', icon: Server, iconCls: loading ? 'opacity-60' : undefined, label: '刷新主机列表', onClick: () => void refreshList() }
                  ].map(({ key, icon: ItemIcon, iconCls, label, onClick }) => (
                    <DropdownMenuItem key={key} onClick={onClick}>
                      <ItemIcon className={cn('size-3.5', iconCls)} /><span>{label}</span>
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>显示列</DropdownMenuLabel>
                  {COLUMN_OPTIONS.map((opt) => (
                    <DropdownMenuCheckboxItem key={opt.key} checked={colVisibleSet.has(opt.key)} onSelect={(e) => e.preventDefault()} onCheckedChange={(v) => toggleColumn(opt.key, Boolean(v))}>
                      {opt.label}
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
                <span className="font-medium">快速直连</span>
                <code className="truncate font-mono text-sm font-medium text-foreground">{quickConnect.label}</code>
                {quickConnect.target.identityFile && (
                  <span className="truncate font-mono text-sm text-muted-foreground">私钥 {quickConnect.target.identityFile}</span>
                )}
              </span>
              <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs text-muted-foreground">Enter</span>
            </button>
          </div>
        )}

        {!isMobile && checkedIds.length > 0 && (
          <div className="mx-4 mb-2 flex shrink-0 items-center justify-between gap-3 rounded-lg bg-surface-3 px-3 py-1.5 text-base">
            <div className="flex items-center gap-2">
              <span className="font-medium text-foreground tabular-nums">已选 {checkedIds.length} 台</span>
              <Button variant="secondary" size="sm" disabled={batchBusy} onClick={() => void handleBatchConnect()}>
                <Play className="size-3.5" />
                <span>连接选中</span>
              </Button>
              <Button variant="secondary" size="sm" disabled={batchBusy} onClick={() => void handleBatchSplitOpen()}>
                <LayoutGrid className="size-3.5" />
                <span>{checkedIds.length > 4 ? '分屏打开前4台' : '分屏打开'}</span>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="sm" disabled={batchBusy}>
                    <FolderInput className="size-3.5" />
                    <span>移动分组</span>
                    <ChevronDown className="size-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-64 w-48 overflow-y-auto">
                  <DropdownMenuItem onClick={() => void handleMoveHostsToGroup([...checkedIds], '').then(() => setCheckedIds([]))}>
                    <span>不分组</span>
                  </DropdownMenuItem>
                  {flatGroups.length > 0 && <DropdownMenuSeparator />}
                  {flatGroups.map((g) => (
                    <DropdownMenuItem key={g.id} onClick={() => void handleMoveHostsToGroup([...checkedIds], g.id).then(() => setCheckedIds([]))}>
                      <span style={{ paddingLeft: `${g.depth * 12}px` }} className="inline-flex min-w-0 items-center gap-1 truncate">
                        {g.depth > 0 && <span className="text-subtle-foreground">└</span>}
                        <span className="truncate">{g.name}</span>
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button variant="destructive-outline" size="sm" disabled={batchBusy} onClick={() => setConfirmTarget({ kind: 'batch', ids: checkedIds })}>
                <Trash2 className="size-3.5" />
                <span>删除选中</span>
              </Button>
            </div>
            <Button variant="secondary" size="sm" onClick={() => setCheckedIds([])}>取消选择</Button>
          </div>
        )}

        <div ref={tableScrollRef} tabIndex={0} onKeyDown={handleKeyboardNavigation} className="min-h-0 flex-1 overflow-auto outline-none arc-list-contain">
          {filteredHosts.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-muted-foreground">
              <Server className="size-8 text-subtle-foreground" />
              <p className="text-base text-muted-foreground">{searchQuery.trim() ? '没有匹配的主机' : '暂无主机'}</p>
              <div className="flex items-center gap-2">
                {quickConnect && (
                  <Button size="md" onClick={() => useUiStore.getState().openQuickConnectModal(quickConnect.rawInput)}>
                    <Zap className="size-4" />
                    <span>直连 {quickConnect.label}</span>
                  </Button>
                )}
                {hasActiveFilter ? (
                  <Button variant="secondary" size="md" onClick={clearFilters}>
                    <X className="size-4" />
                    <span>清空筛选</span>
                  </Button>
                ) : (
                  !quickConnect && (
                    <>
                      <Button variant="secondary" size="md" onClick={() => useUiStore.getState().openNewHostModal(activeGroupForCreate)}>
                        <Plus className="size-4" />
                        <span>新建主机</span>
                      </Button>
                      <Button variant="secondary" size="md" onClick={() => useUiStore.getState().openImportExportModal('ssh-config')}>
                        <ArrowUpDown className="size-4" />
                        <span>导入主机</span>
                      </Button>
                    </>
                  )
                )}
              </div>
            </div>
          ) : isMobile ? (
            <div className="pt-2 pb-safe arc-touch-scroll">
              {useVirtual ? (
                <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
                  {rowVirtualizer.getVirtualItems().map((vRow) => {
                    const row = filteredHosts[vRow.index]
                    return row ? renderMobileCard(row, vRow.start) : null
                  })}
                </div>
              ) : (
                filteredHosts.map((row) => renderMobileCard(row))
              )}
            </div>
          ) : (
            <div key={selectedNav} style={{ minWidth: `${tableLayout.minWidthPx}px` }} className="w-full px-2 pb-2 arc-view-enter">
              <div
                role="row"
                style={{ gridTemplateColumns: tableLayout.gridTemplateColumns }}
                className="group/thead sticky top-0 z-20 grid h-8 w-full items-center border-b border-line-subtle bg-surface-2 text-sm font-medium tracking-[0.01em] text-muted-foreground"
              >
                <div className="flex items-center justify-center px-1.5">
                  <div className={cn('flex items-center justify-center transition-opacity duration-125', checkedIds.length > 0 ? 'opacity-100' : 'opacity-0 group-hover/thead:opacity-100 focus-within:opacity-100')}>
                    <Checkbox checked={allChecked ? true : someChecked ? 'indeterminate' : false} aria-label="全选主机" onCheckedChange={(v) => setCheckedIds(v ? filteredHosts.map((h) => h.id) : [])} />
                  </div>
                </div>
                <div className="px-2.5 text-center">名称</div>
                {tableLayout.showAddressCol && <div className="px-2.5 text-center">地址</div>}
                {tableLayout.showLatencyCol && <div className="px-2.5 text-center">延迟</div>}
                {tableLayout.showMetricsCol && (
                  <div className="flex items-center justify-center gap-1.5 px-2.5">
                    <span>实时资源</span>
                    <Switch size="sm" aria-label="开关实时资源采集" checked={prefs.showHostMetrics} onCheckedChange={(v) => void handleToggleMetrics(v)} />
                  </div>
                )}
                {tableLayout.showNoteCol && <div className="px-2.5 text-center">备注</div>}
                <div className="sticky right-0 z-20 flex h-full items-center justify-center bg-surface-2 px-1.5">操作</div>
              </div>

              <div className="pt-1">
                {useVirtual ? (
                  <div role="rowgroup" style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}>
                    {rowVirtualizer.getVirtualItems().map((vRow) => {
                      const row = filteredHosts[vRow.index]
                      return row ? renderDesktopRow(row, vRow.start) : null
                    })}
                  </div>
                ) : (
                  <div role="rowgroup" className="space-y-0.5">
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
        onClose={() => setContextMenu(null)}
        onConnect={handleConnect}
        onOpenInSplit={handleOpenInSplit}
        onEditHost={handleEditHost}
        onDuplicateHost={handleDuplicate}
        onToggleFavorite={handleToggleFav}
        onCopyAddress={handleCopyAddress}
        onCopySshCommand={handleCopySshCommand}
        onCopyConnInfo={handleCopyConnInfo}
        onMoveHostToGroup={(ids, groupId) => void handleMoveHostsToGroup(ids, groupId)}
        onDeleteHost={(host) => setConfirmTarget({ kind: 'host', host })}
        onNewHostInGroup={(groupId) => useUiStore.getState().openNewHostModal(groupId)}
        onNewSubGroup={openCreateGroupDialog}
        onRenameGroup={openRenameGroupDialog}
        onDeleteGroup={(group) => setConfirmTarget({ kind: 'group', group })}
      />

      <PromptDialog
        open={groupDialogOpen} onOpenChange={setGroupDialogOpen}
        title={editingGroup ? '重命名分组' : newGroupParent ? `新建子分组（${newGroupParent.name}）` : '新建分组'}
        label="分组名称" value={groupNameInput} onValueChange={setGroupNameInput} placeholder="生产集群" onSubmit={submitGroup}
      />

      <DualSplitPickerModal
        sourceHost={splitPickerSource} hosts={hosts} busy={splitOpening} onClose={() => setSplitPickerSource(null)}
        onConfirm={(leftHost, rightHost) => void handleConfirmDualSplit(leftHost, rightHost)}
      />

      <ConfirmDialog
        open={confirmTarget !== null} onOpenChange={(open) => { if (!open) setConfirmTarget(null) }} tone="danger"
        title={confirmTarget?.kind === 'group' ? '删除分组' : confirmTarget?.kind === 'batch' ? '批量删除主机' : '删除主机'}
        description={
          confirmTarget?.kind === 'host' ? `永久删除「${confirmTarget.host.name}」，不可恢复。`
            : confirmTarget?.kind === 'group' ? `删除分组「${confirmTarget.group.name}」，主机将移至顶级。`
            : confirmTarget?.kind === 'batch' ? `永久删除选中的 ${confirmTarget.ids.length} 台主机？` : undefined
        }
        confirmText="删除" onConfirm={executeConfirm}
      />
    </div>
  )
})
