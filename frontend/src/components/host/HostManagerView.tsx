import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  Activity,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Clock,
  Columns2,
  Copy,
  Eye,
  EyeOff,
  Flame,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  KeyRound,
  Layers,
  LayoutGrid,
  Loader2,
  Menu,
  MoreHorizontal,
  MoreVertical,
  PanelLeft,
  PanelLeftOpen,
  Pencil,
  Play,
  PlayCircle,
  Plus,
  Radar,
  RefreshCw,
  Search,
  Server,
  Star,
  Terminal,
  Trash2,
  X,
  Zap
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import {
  copyTextCrossPlatform,
  triggerHapticTick,
  useIsMobileViewport
} from '@/lib/platform'
import { formatQuickConnectTarget, parseQuickConnect } from '@/lib/quickConnect'
import { cn } from '@/lib/utils'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import {
  buildGroupTree,
  collectDescendantGroupIds,
  selectFilteredHosts,
  useHostsStore,
  type GroupTreeNode
} from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import {
  collectLeafPanes,
  useSessionsStore
} from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { AppPrefs, Group, HostColor, HostProbeResult, HostSummary } from '@/types/arcssh'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { DualSplitPickerModal } from '@/components/host/DualSplitPickerModal'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const VIRTUALIZE_THRESHOLD = 60
const DRAG_HOST_MIME = 'application/x-arcssh-host-ids'
const SIDEBAR_WIDTH_STORAGE_KEY = 'arcssh:host-sidebar-width'
const SIDEBAR_DEFAULT_PX = 232
const SIDEBAR_MIN_PX = 200
const SIDEBAR_MAX_PX = 320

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

const HOST_COLOR_META: Record<
  Exclude<HostColor, ''>,
  { label: string; dot: string }
> = {
  red: { label: '生产', dot: 'bg-env-red' },
  orange: { label: '预发', dot: 'bg-env-orange' },
  blue: { label: '测试', dot: 'bg-env-blue' },
  green: { label: '开发', dot: 'bg-env-green' },
  purple: { label: '核心', dot: 'bg-env-purple' }
}

function readStoredSidebarWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_DEFAULT_PX
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
    const parsed = raw ? Number.parseInt(raw, 10) : NaN
    if (Number.isFinite(parsed) && parsed >= SIDEBAR_MIN_PX && parsed <= SIDEBAR_MAX_PX) {
      return parsed
    }
  } catch {
    // 忽略存储不可用场景
  }
  return SIDEBAR_DEFAULT_PX
}

function quoteCliArg(value: string): string {
  if (/^[A-Za-z0-9._:@/\\~-]+$/.test(value)) return value
  return `'${value.replace(/'/g, "'\\''")}'`
}

function buildSshCommand(
  host: HostSummary,
  opts?: { privateKeyPath?: string; jumpChain?: HostSummary[] }
): string {
  const parts: string[] = ['ssh']
  if (host.port && host.port !== 22) {
    parts.push('-p', String(host.port))
  }
  const keyPath = opts?.privateKeyPath?.trim()
  if (keyPath) {
    parts.push('-i', quoteCliArg(keyPath))
  }
  if (opts?.jumpChain && opts.jumpChain.length > 0) {
    // OpenSSH -J 参数顺序为从最外层跳板到最内层跳板
    const jumpSpecs = [...opts.jumpChain].reverse().map((hop) => {
      const hopHost = hop.host.includes(':') ? `[${hop.host}]` : hop.host
      const hopPort = hop.port && hop.port !== 22 ? `:${hop.port}` : ''
      return `${hop.username}@${hopHost}${hopPort}`
    })
    parts.push('-J', quoteCliArg(jumpSpecs.join(',')))
  }
  const hostPart = host.host.includes(':') ? `[${host.host}]` : host.host
  const target = `${host.username}@${hostPart}`
  if (target.startsWith('-')) {
    parts.push('--', quoteCliArg(target))
  } else {
    parts.push(quoteCliArg(target))
  }
  return parts.join(' ')
}

function getHostColorMeta(color?: string) {
  if (!color) return null
  return HOST_COLOR_META[color as Exclude<HostColor, ''>] ?? null
}

function maskAddress(host: string, port: number, masked: boolean): string {
  if (!masked) return `${host}:${port}`
  const portStr = String(port)
  const maskedPort = portStr.length > 1 ? `${portStr[0]}***` : portStr
  const parts = host.split('.')
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.***:${maskedPort}`
  }
  if (host.length > 6) {
    return `${host.slice(0, 4)}***:${maskedPort}`
  }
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

function metricBarColor(pct: number): string {
  if (pct >= 85) return 'bg-danger'
  if (pct >= 70) return 'bg-warning'
  return 'bg-info'
}

function hostOnlineDotClass(probe: HostProbeResult | undefined): string {
  if (!probe) return 'bg-subtle-foreground/45'
  return probe.reachable ? 'bg-success' : 'bg-danger'
}

function hostOnlineTitle(
  probe: HostProbeResult | undefined,
  activeSessionCount = 0
): string {
  const base = !probe
    ? '等待状态探测'
    : probe.reachable
      ? `在线 · 延迟 ${probe.latencyMs} ms`
      : probe.error
        ? `离线：${probe.error}`
        : '主机离线或连接超时'
  return activeSessionCount > 0 ? `${base} · 已打开 ${activeSessionCount} 个会话` : base
}

const IPV4_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/

/**
 * 精准识别用户输入是否具备快速直连意图（避免普通英文主机名关键词误触发）。
 */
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

  return {
    rawInput: trimmed,
    target: parsed,
    label: formatQuickConnectTarget(parsed)
  }
}

function getNavHostIds(hosts: HostSummary[], groups: Group[], selectedNav: string): string[] {
  if (selectedNav === 'all') return hosts.map((h) => h.id)
  if (selectedNav === 'favorites') return hosts.filter((h) => h.favorite).map((h) => h.id)
  if (selectedNav === 'recent') {
    return [...hosts]
      .filter((h) => h.lastConnectedAt > 0)
      .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
      .slice(0, 15)
      .map((h) => h.id)
  }
  if (selectedNav === 'frequent') {
    return [...hosts]
      .filter((h) => h.useCount > 0)
      .sort((a, b) => b.useCount - a.useCount)
      .slice(0, 15)
      .map((h) => h.id)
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

// ============================================================================
// 延迟数值展示（13px sans + tabular-nums + 右对齐，三档语义色；离线/未测显示弱色 —）
// ============================================================================
function LatencyCell({ probe }: { probe: HostProbeResult | undefined }) {
  if (!probe) {
    return (
      <span title="等待探测" className="text-base text-subtle-foreground tabular-nums">
        —
      </span>
    )
  }
  if (!probe.reachable) {
    return (
      <span
        title={probe.error || '主机离线或不可达'}
        className="text-base text-subtle-foreground tabular-nums"
      >
        —
      </span>
    )
  }
  const ms = probe.latencyMs
  const textCls = ms < 150 ? 'text-success' : ms <= 400 ? 'text-warning' : 'text-danger'

  return <span className={cn('text-base tabular-nums whitespace-nowrap', textCls)}>{ms} ms</span>
}

// ============================================================================
// 主机级安全保护微标（4px 圆角、11px 微标签）
// ============================================================================
function HostGuardBadges({ host }: { host: HostSummary }) {
  if (!host.isProduction && !host.readOnly) return null
  return (
    <>
      {host.isProduction && (
        <span
          title="生产保护：高危操作强制逐次人工审核"
          className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger"
        >
          生产
        </span>
      )}
      {host.readOnly && (
        <span
          title="只读保护：禁止 MCP 写入或修改"
          className="shrink-0 rounded-sm bg-hover px-1.5 text-xs font-medium text-muted-foreground"
        >
          只读
        </span>
      )}
    </>
  )
}

// ============================================================================
// 移动端单列触控友好主机卡片
// ============================================================================
interface MobileHostCardProps {
  host: HostSummary
  isConnecting: boolean
  privacyMask: boolean
  offsetY?: number
  onConnect: (host: HostSummary) => void
  onOpenHostMenu: (host: HostSummary, x: number, y: number) => void
}

const MOBILE_CARD_SLOT_PX = 76

const MobileHostCard = React.memo(function MobileHostCard({
  host,
  isConnecting,
  privacyMask,
  offsetY,
  onConnect,
  onOpenHostMenu
}: MobileHostCardProps) {
  const probe = useHostProbesStore((s) => s.probes[host.id])

  const wrapperStyle = useMemo<React.CSSProperties | undefined>(
    () =>
      offsetY !== undefined
        ? {
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            transform: `translateY(${offsetY}px)`
          }
        : undefined,
    [offsetY]
  )

  return (
    <div style={wrapperStyle} className="px-3 pb-2 arc-row-contain">
      <div className="flex min-h-17 items-center rounded-lg bg-surface-3 transition-colors duration-150 active:bg-selected">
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
              className={cn('size-1.5 shrink-0 rounded-full', hostOnlineDotClass(probe))}
            />
            <span className="truncate text-base font-medium text-foreground">{host.name}</span>
            {host.favorite && <Star className="size-3.5 shrink-0 fill-warning text-warning" />}
            <HostGuardBadges host={host} />
            <span className="ml-auto shrink-0">
              {isConnecting ? (
                <span className="text-sm font-medium text-muted-foreground">连接中...</span>
              ) : (
                <LatencyCell probe={probe} />
              )}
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

// ============================================================================
// 仅在 showExtensions === true 时才挂载并订阅 servicesStore 的极轻徽章
// ============================================================================
const HostServiceCountBadge = React.memo(function HostServiceCountBadge({
  hostId
}: {
  hostId: string
}) {
  const count = useServicesStore((s) => {
    let total = 0
    for (const item of s.services) {
      if (item.hostId === hostId) total += 1
    }
    return total
  })

  if (count <= 0) return null

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        useServicesStore.getState().setFilterHostId(hostId)
        useSessionsStore.getState().switchToServices()
      }}
      title={`查看该主机已挂载的 ${count} 个服务`}
      className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-hover px-1.5 text-xs font-medium tabular-nums text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
    >
      <Radar className="size-3" />
      <span>{count}</span>
    </button>
  )
})

function readCssRowHeightPx(el: HTMLElement | null, fallbackPx: number): number {
  if (typeof window === 'undefined') return fallbackPx
  const target = el ?? document.documentElement
  const raw = window.getComputedStyle(target).getPropertyValue('--row-height').trim()
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed >= 24 ? Math.round(parsed) : fallbackPx
}

// ============================================================================
// 表格列宽统一网格计算（配合主区宽度断点：表头、行、sticky 操作列 100% 像素对齐且永不裁切）
// ============================================================================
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
  cols: {
    address: boolean
    latency: boolean
    metrics: boolean
    note: boolean
  },
  _showHostMetrics: boolean,
  containerWidth: number
): TableLayoutConfig {
  // 容器宽度断点：<1020 隐藏备注，<900 资源压单行，<760 隐藏资源并将地址折至名称下
  const isNarrow = containerWidth > 0 && containerWidth < 760
  const compactMetrics = containerWidth > 0 && containerWidth < 900 && !isNarrow
  const showNoteCol = cols.note && (containerWidth === 0 || containerWidth >= 1020)
  // 实时资源列默认常驻展示（表头内置开关控制是否采集，避免开关时整列跳闪）
  const showMetricsCol = cols.metrics && !isNarrow
  const showAddressCol = cols.address && !isNarrow
  const showLatencyCol = cols.latency
  const stackAddress = cols.address && isNarrow

  const tracks: string[] = ['32px']
  let minWidthPx = 32

  // 名称列始终显示
  tracks.push(isNarrow ? 'minmax(180px, 1fr)' : 'minmax(196px, 1.8fr)')
  minWidthPx += isNarrow ? 180 : 196

  if (showAddressCol) {
    tracks.push('minmax(156px, 1.3fr)')
    minWidthPx += 156
  }
  if (showLatencyCol) {
    tracks.push('72px')
    minWidthPx += 72
  }
  if (showMetricsCol) {
    tracks.push(compactMetrics ? 'minmax(188px, 1.35fr)' : 'minmax(276px, 2.2fr)')
    minWidthPx += compactMetrics ? 188 : 276
  }
  if (showNoteCol) {
    tracks.push('minmax(112px, 0.9fr)')
    minWidthPx += 112
  }

  // 操作列固定 136px sticky right-0
  tracks.push('136px')
  minWidthPx += 136

  return {
    gridTemplateColumns: tracks.join(' '),
    minWidthPx,
    showAddressCol,
    showLatencyCol,
    showMetricsCol,
    compactMetrics,
    showNoteCol,
    stackAddress
  }
}

// ============================================================================
// 行级隔离的主机行组件：独立订阅 useHostProbesStore(s => s.probes[host.id])
// ============================================================================
interface HostRowProps {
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
}: HostRowProps) {
  const probe = useHostProbesStore((s) => s.probes[host.id])
  const metrics = probe?.metrics
  const colorMeta = getHostColorMeta(host.color)
  const tags = host.tags ?? []
  const osDetail = probe?.osName || host.osHint
  const nameTooltip = [
    host.name,
    osDetail ? `系统：${osDetail}` : '',
    colorMeta ? `环境：${colorMeta.label}` : ''
  ]
    .filter(Boolean)
    .join(' · ')

  const needsTallRow =
    (layout.showMetricsCol && metricsEnabled && !layout.compactMetrics) || layout.stackAddress

  const rowStyle = useMemo<React.CSSProperties>(
    () =>
      offsetY !== undefined
        ? {
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            transform: `translateY(${offsetY}px)`,
            gridTemplateColumns: layout.gridTemplateColumns
          }
        : { gridTemplateColumns: layout.gridTemplateColumns },
    [offsetY, layout.gridTemplateColumns]
  )

  const rowOverlayClass = isSelected
    ? 'bg-selected'
    : isChecked
      ? 'bg-hover group-hover/row:bg-selected'
      : 'bg-transparent group-hover/row:bg-hover'

  const metricsTooltip = metrics
    ? `CPU ${metrics.cpuCores}核 ${metrics.cpuPercent.toFixed(1)}% · 内存 ${fmtBytesShort(metrics.memTotalBytes)} ${metrics.memPercent.toFixed(1)}% · 磁盘 ${fmtBytesShort(metrics.diskTotalBytes)} ${metrics.diskPercent.toFixed(0)}% · ↑${fmtRateShort(metrics.netTxBytesPerSec)} ↓${fmtRateShort(metrics.netRxBytesPerSec)}`
    : !probe
      ? '正在探测实时资源...'
      : !probe.reachable
        ? probe.error || '主机离线，无法采集实时资源'
        : probe.error || '当前主机不支持实时资源采集'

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
        'group/row relative grid w-full items-center rounded-md text-base cursor-pointer select-none arc-row-contain transition-colors duration-150',
        needsTallRow ? 'min-h-[max(var(--row-height),48px)] py-1.5' : 'h-[var(--row-height)]',
        isSelected
          ? 'bg-selected text-foreground'
          : isChecked
            ? 'bg-hover hover:bg-selected text-foreground'
            : 'hover:bg-hover text-foreground'
      )}
    >
      {/* 勾选列：行悬停或已有勾选时才显示 */}
      <div
        className="flex items-center justify-center px-1.5"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <div
          className={cn(
            'flex items-center justify-center transition-opacity duration-150',
            isChecked || hasAnyChecked
              ? 'opacity-100'
              : 'opacity-0 group-hover/row:opacity-100 focus-within:opacity-100'
          )}
        >
          <Checkbox
            checked={isChecked}
            aria-label={`选择 ${host.name}`}
            onCheckedChange={(v) => onToggleChecked(host.id, Boolean(v))}
          />
        </div>
      </div>

      {/* 名称列：收藏星标（常显）+ 单状态圆点 + 名称 + 标签（窄屏折行显示地址），严格居左对齐 */}
      <div className="flex min-w-0 flex-col items-start justify-center overflow-hidden px-2.5">
        <div className="flex max-w-full min-w-0 items-center justify-start gap-2">
          <button
            type="button"
            title={host.favorite ? '取消收藏' : '加入收藏'}
            aria-label={host.favorite ? '取消收藏' : '加入收藏'}
            onClick={(e) => {
              e.stopPropagation()
              onToggleFavorite(host)
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className={cn(
              'inline-flex size-5 shrink-0 items-center justify-center rounded-sm transition-[color,background-color,transform] duration-150 ease-[var(--ease-spring)] active:scale-75 hover:bg-hover',
              host.favorite
                ? 'text-warning'
                : 'text-subtle-foreground hover:text-warning'
            )}
          >
            <Star className={cn('size-3.5', host.favorite && 'fill-warning text-warning')} />
          </button>
          <span
            title={hostOnlineTitle(probe, activeSessionCount)}
            className={cn('size-1.5 shrink-0 rounded-full', hostOnlineDotClass(probe))}
          />
          <span className="truncate text-base font-medium text-foreground" title={nameTooltip}>
            {host.name}
          </span>
          <HostGuardBadges host={host} />
          {tags.length > 0 && (
            <div className="flex shrink-0 items-center gap-1">
              {tags.slice(0, 2).map((tag) => (
                <span
                  key={tag}
                  className="rounded-sm bg-hover px-1.5 text-xs font-medium text-muted-foreground"
                >
                  {tag}
                </span>
              ))}
              {tags.length > 2 && (
                <span
                  title={tags.join(', ')}
                  className="rounded-sm bg-hover px-1 text-xs font-medium text-subtle-foreground tabular-nums"
                >
                  +{tags.length - 2}
                </span>
              )}
            </div>
          )}
          {showExtensions && <HostServiceCountBadge hostId={host.id} />}
        </div>

        {layout.stackAddress && (
          <div className="mt-0.5 flex max-w-full min-w-0 items-center justify-start gap-1.5 pl-7">
            <span
              className="truncate font-mono text-sm text-muted-foreground tabular-nums"
              title={`${host.username}@${host.host}:${host.port}`}
            >
              {maskAddress(host.host, host.port, privacyMask)}
            </span>
            <button
              type="button"
              title="复制地址"
              aria-label="复制地址"
              onClick={(e) => {
                e.stopPropagation()
                onCopyAddress(host)
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-[opacity,color,background-color] duration-150 group-hover/row:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100"
            >
              <Copy className="size-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* 地址列（居中） */}
      {layout.showAddressCol && (
        <div className="flex min-w-0 items-center justify-center gap-1.5 overflow-hidden px-2.5">
          <span
            className="selectable truncate font-mono text-sm text-muted-foreground tabular-nums"
            title={`${host.username}@${host.host}:${host.port}`}
          >
            {maskAddress(host.host, host.port, privacyMask)}
          </span>
          <button
            type="button"
            title="复制地址"
            aria-label="复制地址"
            onClick={(e) => {
              e.stopPropagation()
              onCopyAddress(host)
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-[opacity,color,background-color] duration-150 group-hover/row:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100"
          >
            <Copy className="size-3.5" />
          </button>
        </div>
      )}

      {/* 延迟列（居中） */}
      {layout.showLatencyCol && (
        <div className="flex min-w-0 items-center justify-center px-2.5">
          <LatencyCell probe={probe} />
        </div>
      )}

      {/* 实时资源列：开启时优雅展示核心/内存/网速/磁盘四维实时状态且绝不裁切；关闭采集或离线显示轻柔 — */}
      {layout.showMetricsCol && (
        <div
          className="flex min-w-0 items-center justify-center overflow-hidden px-2.5"
          title={metricsEnabled ? metricsTooltip : '已关闭实时资源采集（可点击表头开关开启）'}
        >
          {!metricsEnabled ? (
            <span className="text-sm text-subtle-foreground">—</span>
          ) : !probe || !probe.reachable || !metrics ? (
            <span className="text-sm text-subtle-foreground">—</span>
          ) : layout.compactMetrics ? (
            <div className="flex items-center gap-2.5 whitespace-nowrap">
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-subtle-foreground">CPU</span>
                <span className="h-1 w-9 overflow-hidden rounded-full bg-hover">
                  <span
                    className={cn(
                      'block h-full rounded-full transition-[width] duration-300 ease-[var(--ease-spring)]',
                      metricBarColor(metrics.cpuPercent)
                    )}
                    style={{ width: `${Math.min(100, Math.max(0, metrics.cpuPercent))}%` }}
                  />
                </span>
                <span className="w-9 text-right font-mono text-xs text-foreground tabular-nums">
                  {metrics.cpuPercent.toFixed(0)}%
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-subtle-foreground">内存</span>
                <span className="h-1 w-9 overflow-hidden rounded-full bg-hover">
                  <span
                    className={cn(
                      'block h-full rounded-full transition-[width] duration-300 ease-[var(--ease-spring)]',
                      metricBarColor(metrics.memPercent)
                    )}
                    style={{ width: `${Math.min(100, Math.max(0, metrics.memPercent))}%` }}
                  />
                </span>
                <span className="w-9 text-right font-mono text-xs text-foreground tabular-nums">
                  {metrics.memPercent.toFixed(0)}%
                </span>
              </div>
            </div>
          ) : (
            <div className="grid w-full max-w-[332px] grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)] gap-x-3.5 gap-y-1 whitespace-nowrap">
              {/* 左上：核心 */}
              <div className="flex min-w-0 items-center justify-between gap-1.5">
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  核心{metrics.cpuCores > 0 ? `(${metrics.cpuCores}C)` : ''}
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="h-1 w-8 overflow-hidden rounded-full bg-hover">
                    <span
                      className={cn(
                        'block h-full rounded-full transition-[width] duration-300 ease-[var(--ease-spring)]',
                        metricBarColor(metrics.cpuPercent)
                      )}
                      style={{ width: `${Math.min(100, Math.max(0, metrics.cpuPercent))}%` }}
                    />
                  </span>
                  <span
                    className={cn(
                      'w-10 text-right font-mono text-xs tabular-nums',
                      metrics.cpuPercent >= 85
                        ? 'font-semibold text-danger'
                        : metrics.cpuPercent >= 70
                          ? 'font-medium text-warning'
                          : 'text-foreground'
                    )}
                  >
                    {metrics.cpuPercent.toFixed(1)}%
                  </span>
                </div>
              </div>

              {/* 右上：网速 */}
              <div className="flex min-w-0 items-center justify-between gap-1.5 font-mono text-xs tabular-nums">
                <span className="shrink-0 font-sans text-muted-foreground">网速</span>
                <span className="inline-flex items-center gap-1.5 truncate">
                  <span className="text-success">↑{fmtRateShort(metrics.netTxBytesPerSec)}</span>
                  <span className="text-info">↓{fmtRateShort(metrics.netRxBytesPerSec)}</span>
                </span>
              </div>

              {/* 左下：内存 */}
              <div className="flex min-w-0 items-center justify-between gap-1.5">
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  内存{metrics.memTotalBytes > 0 ? `(${fmtBytesShort(metrics.memTotalBytes)})` : ''}
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="h-1 w-8 overflow-hidden rounded-full bg-hover">
                    <span
                      className={cn(
                        'block h-full rounded-full transition-[width] duration-300 ease-[var(--ease-spring)]',
                        metricBarColor(metrics.memPercent)
                      )}
                      style={{ width: `${Math.min(100, Math.max(0, metrics.memPercent))}%` }}
                    />
                  </span>
                  <span
                    className={cn(
                      'w-10 text-right font-mono text-xs tabular-nums',
                      metrics.memPercent >= 85
                        ? 'font-semibold text-danger'
                        : metrics.memPercent >= 70
                          ? 'font-medium text-warning'
                          : 'text-foreground'
                    )}
                  >
                    {metrics.memPercent.toFixed(1)}%
                  </span>
                </div>
              </div>

              {/* 右下：磁盘 */}
              <div className="flex min-w-0 items-center justify-between gap-1.5 tabular-nums">
                <span className="shrink-0 text-xs text-muted-foreground">
                  磁盘{metrics.diskTotalBytes > 0 ? `(${fmtBytesShort(metrics.diskTotalBytes)})` : ''}
                </span>
                <span className="inline-flex items-center gap-1 font-mono text-xs">
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      metrics.diskPercent >= 85
                        ? 'bg-danger'
                        : metrics.diskPercent >= 70
                          ? 'bg-warning'
                          : 'bg-success'
                    )}
                  />
                  <span
                    className={cn(
                      metrics.diskPercent >= 85
                        ? 'font-semibold text-danger'
                        : metrics.diskPercent >= 70
                          ? 'text-warning'
                          : 'text-foreground'
                    )}
                  >
                    {metrics.diskPercent.toFixed(1)}%
                  </span>
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 备注列（居中） */}
      {layout.showNoteCol && (
        <div
          className="min-w-0 truncate px-2.5 text-center text-sm text-muted-foreground"
          title={host.note}
        >
          {host.note || <span className="text-subtle-foreground">—</span>}
        </div>
      )}

      {/* 操作列：136px sticky right-0，统一纯图标按钮 [连接][分屏][编辑][⋯] 严格居中对齐表头「操作」 */}
      <div
        className="sticky right-0 z-10 h-full rounded-r-md bg-surface-2"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <div
          className={cn(
            'flex h-full items-center justify-center gap-1 rounded-r-md px-1.5 transition-colors duration-150',
            rowOverlayClass
          )}
        >
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={isConnecting}
            title={
              activeSessionCount > 0
                ? '切换到活跃会话（Ctrl/⌘+点击新建独立会话）'
                : '连接主机'
            }
            aria-label="连接主机"
            className="text-foreground hover:bg-selected"
            onClick={(e) => onConnect(host, { forceNew: e.ctrlKey || e.metaKey })}
          >
            {isConnecting ? (
              <Loader2 className="size-3.5 animate-spin text-brand" />
            ) : (
              <Terminal className="size-3.5" />
            )}
          </Button>

          <Button
            variant="ghost"
            size="icon-sm"
            disabled={isConnecting}
            title="在右侧分屏打开"
            aria-label="在右侧分屏打开"
            className="text-muted-foreground group-hover/row:text-foreground"
            onClick={() => onOpenInSplit(host)}
          >
            <Columns2 className="size-3.5" />
          </Button>

          <Button
            variant="ghost"
            size="icon-sm"
            title="编辑主机"
            aria-label="编辑主机"
            className="text-muted-foreground group-hover/row:text-foreground"
            onClick={() => onEdit(host.id)}
          >
            <Pencil className="size-3.5" />
          </Button>

          <Button
            variant="ghost"
            size="icon-sm"
            title="更多操作"
            aria-label="更多操作"
            className="text-muted-foreground group-hover/row:text-foreground"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              onSelect(host.id)
              onOpenHostMenu(host, rect.right, rect.bottom + 4)
            }}
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  )
})

// ============================================================================
// 全表/全树共享的唯一浮动上下文菜单
// ============================================================================
type ContextMenuState =
  | { kind: 'host'; host: HostSummary; x: number; y: number }
  | { kind: 'group'; group: Group; x: number; y: number }
  | null

interface SharedContextMenuProps {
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
}: SharedContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 })
  const [showMoveList, setShowMoveList] = useState(false)

  useEffect(() => {
    setShowMoveList(false)
  }, [menu])

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return
    const rect = menuRef.current.getBoundingClientRect()
    const margin = 8
    const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin)
    const maxTop = Math.max(margin, window.innerHeight - rect.height - margin)
    setPos({
      left: Math.min(Math.max(margin, menu.x), maxLeft),
      top: Math.min(Math.max(margin, menu.y), maxTop)
    })
  }, [menu, showMoveList])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (e: globalThis.MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onScrollOrResize = () => onClose()
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [menu, onClose])

  if (!menu) return null

  const itemCls =
    'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-base text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground'
  const dangerCls =
    'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-base text-danger transition-colors hover:bg-[var(--status-danger-bg)] hover:text-danger [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-danger'

  return (
    <div
      ref={menuRef}
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-50 min-w-48 rounded-lg bg-popover p-1 text-popover-foreground shadow-[var(--shadow-popover)] arc-popover-anim"
    >
      {menu.kind === 'host' ? (
        <>
          <button
            type="button"
            role="menuitem"
            className={cn(itemCls, 'font-medium')}
            onClick={() => {
              onClose()
              onConnect(menu.host)
            }}
          >
            <PlayCircle />
            <span>
              {(activeSessionCountByHost[menu.host.id] ?? 0) > 0 ? '切换到活跃会话' : '连接主机'}
            </span>
          </button>
          {(activeSessionCountByHost[menu.host.id] ?? 0) > 0 && (
            <button
              type="button"
              role="menuitem"
              className={itemCls}
              onClick={() => {
                onClose()
                onConnect(menu.host, { forceNew: true })
              }}
            >
              <Plus />
              <span>新建独立会话</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onOpenInSplit(menu.host)
            }}
          >
            <Columns2 />
            <span>在右侧分屏打开</span>
          </button>
          <div className="my-1 h-px bg-line-subtle" />
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onEditHost(menu.host.id)
            }}
          >
            <Pencil />
            <span>编辑主机</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onDuplicateHost(menu.host)
            }}
          >
            <Copy />
            <span>复制主机</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onToggleFavorite(menu.host)
            }}
          >
            <Star className={cn(menu.host.favorite && 'fill-warning text-warning!')} />
            <span>{menu.host.favorite ? '取消收藏' : '加入收藏'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => setShowMoveList((v) => !v)}
          >
            <FolderInput />
            <span>移动到分组</span>
            <ChevronRight
              className={cn('ml-auto size-3 transition-transform', showMoveList && 'rotate-90')}
            />
          </button>
          {showMoveList && (
            <div className="my-1 max-h-40 space-y-0.5 overflow-y-auto rounded-md bg-surface-2 p-1">
              <button
                type="button"
                role="menuitem"
                className={cn(
                  'flex h-6 w-full items-center rounded-sm px-2 text-left text-sm hover:bg-hover',
                  !menu.host.groupId && 'font-medium text-foreground'
                )}
                onClick={() => {
                  onClose()
                  onMoveHostToGroup([menu.host.id], '')
                }}
              >
                不分组
              </button>
              {flatGroups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  role="menuitem"
                  style={{ paddingLeft: `${g.depth * 12 + 8}px` }}
                  className={cn(
                    'flex h-6 w-full items-center gap-1 truncate rounded-sm pr-2 text-left text-sm hover:bg-hover',
                    menu.host.groupId === g.id && 'font-medium text-foreground'
                  )}
                  onClick={() => {
                    onClose()
                    onMoveHostToGroup([menu.host.id], g.id)
                  }}
                >
                  {g.depth > 0 && <span className="text-subtle-foreground">└</span>}
                  <span className="truncate">{g.name}</span>
                </button>
              ))}
            </div>
          )}
          <div className="my-1 h-px bg-line-subtle" />
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onCopyAddress(menu.host)
            }}
          >
            <Copy />
            <span>复制地址</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onCopySshCommand(menu.host)
            }}
          >
            <Terminal />
            <span>复制 SSH 命令</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onCopyConnInfo(menu.host.id, false)
            }}
          >
            <Server />
            <span>复制连接信息</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onCopyConnInfo(menu.host.id, true)
            }}
          >
            <KeyRound />
            <span>复制连接信息（含密码）</span>
          </button>
          <div className="my-1 h-px bg-line-subtle" />
          <button
            type="button"
            role="menuitem"
            className={dangerCls}
            onClick={() => {
              onClose()
              onDeleteHost(menu.host)
            }}
          >
            <Trash2 />
            <span>删除主机</span>
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onNewHostInGroup(menu.group.id)
            }}
          >
            <Plus />
            <span>新建 SSH 主机</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onNewSubGroup(menu.group)
            }}
          >
            <FolderPlus />
            <span>新建子分组</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onClose()
              onRenameGroup(menu.group)
            }}
          >
            <Pencil />
            <span>重命名分组</span>
          </button>
          <div className="my-1 h-px bg-line-subtle" />
          <button
            type="button"
            role="menuitem"
            className={dangerCls}
            onClick={() => {
              onClose()
              onDeleteGroup(menu.group)
            }}
          >
            <Trash2 />
            <span>删除分组</span>
          </button>
        </>
      )}
    </div>
  )
}

// ============================================================================
// 主机管理主视图（仅在 visible === true 且窗口前台可见时运行探活）
// ============================================================================
export const HostManagerView = React.memo(function HostManagerView({
  visible
}: {
  visible: boolean
}) {
  const {
    groups,
    hosts,
    prefs,
    loading,
    selectedNav,
    searchQuery,
    searchScope,
    setSelectedNav,
    setSearchQuery,
    setSearchScope,
    refreshList,
    saveGroup,
    deleteGroup,
    saveHost,
    deleteHost,
    duplicateHost,
    toggleFavorite,
    updatePrefs,
    probeHosts,
    syncProbingLoop,
    stopProbingLoop
  } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups,
      hosts: s.hosts,
      prefs: s.prefs,
      loading: s.loading,
      selectedNav: s.selectedNav,
      searchQuery: s.searchQuery,
      searchScope: s.searchScope,
      setSelectedNav: s.setSelectedNav,
      setSearchQuery: s.setSearchQuery,
      setSearchScope: s.setSearchScope,
      refreshList: s.refreshList,
      saveGroup: s.saveGroup,
      deleteGroup: s.deleteGroup,
      saveHost: s.saveHost,
      deleteHost: s.deleteHost,
      duplicateHost: s.duplicateHost,
      toggleFavorite: s.toggleFavorite,
      updatePrefs: s.updatePrefs,
      probeHosts: s.probeHosts,
      syncProbingLoop: s.syncProbingLoop,
      stopProbingLoop: s.stopProbingLoop
    }))
  )

  // 统计每台主机当前的活跃会话数（用于复用判断与状态点 tooltip）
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

  // 响应式移动端视口（< 768px 切换为抽屉 + 分组胶囊 + 单列触控卡片）
  const isMobile = useIsMobileViewport()
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false)

  // 侧栏可拖拽宽度（默认 232px，范围 200–320px）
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
      if (!start) return
      const next = Math.min(SIDEBAR_MAX_PX, Math.max(SIDEBAR_MIN_PX, start.width + (e.clientX - start.x)))
      setSidebarWidth(next)
    }
    const onUp = () => {
      setResizingSidebar(false)
      resizeStartRef.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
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

  // 主内容区宽度观测（驱动表格响应式断点，确保 1280px+ 永不裁切操作列）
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
    if (!isMobile && mobileDrawerOpen) {
      setMobileDrawerOpen(false)
    }
  }, [isMobile, mobileDrawerOpen])

  // 搜索框本地即时态 + 120ms 防抖写入 Store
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
    if (moreMenuCloseTimerRef.current !== null) {
      window.clearTimeout(moreMenuCloseTimerRef.current)
    }
    moreMenuCloseTimerRef.current = window.setTimeout(() => {
      moreMenuCloseTimerRef.current = null
      setMoreMenuOpen(false)
    }, 160)
  }, [])

  useEffect(() => {
    return () => {
      if (moreMenuCloseTimerRef.current !== null) {
        window.clearTimeout(moreMenuCloseTimerRef.current)
      }
    }
  }, [])
  useEffect(() => {
    setSearchInput(searchQuery)
  }, [searchQuery])

  useEffect(() => {
    if (searchInput === searchQuery) return
    const timer = window.setTimeout(() => {
      setSearchQuery(searchInput)
    }, 120)
    return () => window.clearTimeout(timer)
  }, [searchInput, searchQuery, setSearchQuery])

  // 页面前后台可见性追踪
  const [pageVisible, setPageVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible'
  )
  useEffect(() => {
    const onVisibility = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  const filteredHosts = useMemo(
    () =>
      selectFilteredHosts({
        groups,
        hosts,
        selectedNav,
        searchQuery,
        searchScope
      }),
    [groups, hosts, selectedNav, searchQuery, searchScope]
  )

  const quickConnect = useMemo(() => detectQuickConnect(searchInput), [searchInput])

  const groupTree = useMemo(() => buildGroupTree(groups, hosts), [groups, hosts])
  const flatGroups = useMemo(() => flattenGroupTree(groupTree), [groupTree])

  const favoriteHosts = useMemo(() => hosts.filter((h) => h.favorite), [hosts])
  const recentHosts = useMemo(
    () =>
      [...hosts]
        .filter((h) => h.lastConnectedAt > 0)
        .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
        .slice(0, 15),
    [hosts]
  )
  const frequentHosts = useMemo(
    () =>
      [...hosts]
        .filter((h) => h.useCount > 0)
        .sort((a, b) => b.useCount - a.useCount)
        .slice(0, 15),
    [hosts]
  )

  const currentNavTitle = useMemo(() => {
    if (selectedNav === 'all') return '全部主机'
    if (selectedNav === 'favorites') return '收藏'
    if (selectedNav === 'recent') return '最近'
    if (selectedNav === 'frequent') return '常用'
    return groups.find((g) => g.id === selectedNav)?.name ?? '全部主机'
  }, [selectedNav, groups])

  // 探活目标仅随分组与主机集合变化，绝不因打字搜索重启
  const probeTargetIds = useMemo(
    () => getNavHostIds(hosts, groups, selectedNav),
    [hosts, groups, selectedNav]
  )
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

  useEffect(() => {
    setQuickConnectFocused(Boolean(quickConnect))
  }, [quickConnect?.rawInput])

  useEffect(() => {
    if (checkedIds.length === 0) return
    const valid = new Set(hosts.map((h) => h.id))
    const pruned = checkedIds.filter((id) => valid.has(id))
    if (pruned.length !== checkedIds.length) setCheckedIds(pruned)
  }, [hosts, checkedIds])

  useEffect(() => {
    useHostsStore.getState().initEvents()
    useHostProbesStore.getState().initEvents()
    void refreshList().catch((err) => {
      toast.error(err instanceof Error ? err.message : String(err))
    })
  }, [refreshList])

  useEffect(() => {
    const ids = probeTargetIdsRef.current
    if (visible && pageVisible && ids.length > 0) {
      void syncProbingLoop(ids).catch(() => {})
    } else {
      void stopProbingLoop().catch(() => {})
    }
    return () => {
      void stopProbingLoop().catch(() => {})
    }
  }, [visible, pageVisible, probeTargetKey, prefs.showHostMetrics, syncProbingLoop, stopProbingLoop])

  const colVisibleSet = useMemo(() => new Set(prefs.visibleColumns), [prefs.visibleColumns])
  const colLatency = colVisibleSet.has('latency')
  const colAddress = colVisibleSet.has('address')
  const colMetrics = colVisibleSet.has('metrics')
  const colNote = colVisibleSet.has('note')

  const tableLayout = useMemo(
    () =>
      buildTableLayout(
        {
          address: colAddress,
          latency: colLatency,
          metrics: colMetrics,
          note: colNote
        },
        prefs.showHostMetrics,
        mainWidth
      ),
    [colAddress, colLatency, colMetrics, colNote, prefs.showHostMetrics, mainWidth]
  )

  // 虚拟滚动（主机数 > 60 自动启用）
  const useVirtual = filteredHosts.length > VIRTUALIZE_THRESHOLD
  const fallbackRowPx = DENSITY_ROW_PX[prefs.uiDensity] ?? 36
  const [cssRowHeightPx, setCssRowHeightPx] = useState<number>(() => fallbackRowPx)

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
    const needsTall =
      (tableLayout.showMetricsCol && prefs.showHostMetrics && !tableLayout.compactMetrics) ||
      tableLayout.stackAddress
    if (needsTall) {
      return Math.max(cssRowHeightPx, 48)
    }
    return cssRowHeightPx
  }, [
    isMobile,
    cssRowHeightPx,
    tableLayout.showMetricsCol,
    tableLayout.compactMetrics,
    tableLayout.stackAddress,
    prefs.showHostMetrics
  ])

  const rowVirtualizer = useVirtualizer({
    count: useVirtual ? filteredHosts.length : 0,
    getScrollElement: () => tableScrollRef.current,
    estimateSize: () => estimatedRowPx,
    overscan: 10
  })

  useEffect(() => {
    if (useVirtual) {
      rowVirtualizer.measure()
    }
  }, [useVirtual, estimatedRowPx, rowVirtualizer])

  const scrollHostIntoView = useCallback(
    (hostId: string, indexHint?: number) => {
      const idx =
        typeof indexHint === 'number'
          ? indexHint
          : filteredHosts.findIndex((h) => h.id === hostId)
      if (idx < 0) return
      if (useVirtual) {
        rowVirtualizer.scrollToIndex(idx, { align: 'auto' })
      } else {
        const container = tableScrollRef.current
        if (!container) return
        const el = container.querySelector<HTMLElement>(`[data-host-id="${CSS.escape(hostId)}"]`)
        el?.scrollIntoView({ block: 'nearest' })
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
    selectedNav !== 'all' &&
    selectedNav !== 'favorites' &&
    selectedNav !== 'recent' &&
    selectedNav !== 'frequent'
      ? selectedNav
      : ''

  const toggleGroupNode = useCallback((key: string) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }, [])

  const toggleColumn = useCallback(
    (key: string, checked: boolean) => {
      const next = new Set(prefs.visibleColumns)
      if (checked) next.add(key)
      else next.delete(key)
      void updatePrefs({ visibleColumns: Array.from(next) })
    },
    [prefs.visibleColumns, updatePrefs]
  )

  const allChecked =
    filteredHosts.length > 0 && filteredHosts.every((h) => checkedSet.has(h.id))
  const someChecked = checkedIds.length > 0 && !allChecked

  const toggleAllChecked = useCallback(
    (checked: boolean) => {
      setCheckedIds(checked ? filteredHosts.map((h) => h.id) : [])
    },
    [filteredHosts]
  )

  const toggleRowChecked = useCallback((id: string, checked: boolean) => {
    setCheckedIds((prev) =>
      checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)
    )
  }, [])

  const handleConnect = useCallback(
    async (row: HostSummary, opts?: { forceNew?: boolean }) => {
      setConnectingIds((prev) => {
        if (prev.has(row.id)) return prev
        const next = new Set(prev)
        next.add(row.id)
        return next
      })
      try {
        await useSessionsStore.getState().connectHost(row.id, {
          openFiles: row.openFilesByDefault,
          openMonitor: row.openMonitorByDefault,
          reuseExisting: !opts?.forceNew
        })
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setConnectingIds((prev) => {
          if (!prev.has(row.id)) return prev
          const next = new Set(prev)
          next.delete(row.id)
          return next
        })
      }
    },
    []
  )

  // 点击主机分屏按钮：弹窗选择右栏对比主机，开启左右各自带独立文件栏的双栏工作区
  const handleOpenInSplit = useCallback((row: HostSummary) => {
    setSplitPickerSource(row)
  }, [])

  const handleConfirmDualSplit = useCallback(
    async (leftHost: HostSummary, rightHost: HostSummary) => {
      if (splitOpening) return
      setSplitOpening(true)
      const ids = leftHost.id === rightHost.id ? [leftHost.id] : [leftHost.id, rightHost.id]
      setConnectingIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.add(id)
        return next
      })
      try {
        // 左栏始终新建独立会话并展开独立文件栏
        const leftSession = await useSessionsStore.getState().connectHost(leftHost.id, {
          openFiles: true,
          openMonitor: false,
          reuseExisting: false
        })
        const afterLeft = useSessionsStore.getState()
        const tab = afterLeft.tabs.find(
          (t) =>
            t.tabId === afterLeft.activeTabId ||
            collectLeafPanes(t.root).some((l) => l.sessionId === leftSession.sessionId)
        )
        const leftLeaf = tab ? collectLeafPanes(tab.root)[0] : null
        if (tab && leftLeaf) {
          useSessionsStore.getState().setPaneVisibility(leftSession.sessionId, 'showFiles', true)
          const rightPaneId = await useSessionsStore
            .getState()
            .splitPane(tab.tabId, leftLeaf.paneId, 'horizontal', { hostId: rightHost.id })
          if (rightPaneId) {
            const latestTab = useSessionsStore
              .getState()
              .tabs.find((t) => t.tabId === tab.tabId)
            const rightLeaf = latestTab
              ? collectLeafPanes(latestTab.root).find((l) => l.paneId === rightPaneId)
              : null
            if (rightLeaf) {
              useSessionsStore.getState().setPaneVisibility(rightLeaf.sessionId, 'showFiles', true)
            }
          }
          useSessionsStore.getState().switchToTab(tab.tabId)
        }
        setSplitPickerSource(null)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setConnectingIds((prev) => {
          const next = new Set(prev)
          for (const id of ids) next.delete(id)
          return next
        })
        setSplitOpening(false)
      }
    },
    [splitOpening]
  )

  const checkedHosts = useMemo(() => {
    if (checkedSet.size === 0) return []
    const ordered: HostSummary[] = []
    const added = new Set<string>()
    for (const h of filteredHosts) {
      if (checkedSet.has(h.id)) {
        ordered.push(h)
        added.add(h.id)
      }
    }
    for (const h of hosts) {
      if (checkedSet.has(h.id) && !added.has(h.id)) {
        ordered.push(h)
      }
    }
    return ordered
  }, [filteredHosts, hosts, checkedSet])

  const handleBatchConnect = useCallback(async () => {
    if (checkedHosts.length === 0 || batchBusy) return
    setBatchBusy(true)
    const ids = checkedHosts.map((h) => h.id)
    setConnectingIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
    try {
      const results = await Promise.allSettled(
        checkedHosts.map((row) =>
          useSessionsStore.getState().connectHost(row.id, {
            openFiles: row.openFilesByDefault,
            openMonitor: row.openMonitorByDefault
          })
        )
      )
      const okCount = results.filter((r) => r.status === 'fulfilled').length
      const failCount = results.length - okCount
      if (okCount > 0 && failCount === 0) {
        toast.success(`已连接 ${okCount} 台主机`)
      } else if (okCount > 0) {
        toast.warning(`已连接 ${okCount} 台，${failCount} 台失败`)
      } else {
        toast.error('批量连接失败，请检查网络或认证配置')
      }
      setCheckedIds([])
    } finally {
      setConnectingIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
      setBatchBusy(false)
    }
  }, [checkedHosts, batchBusy])

  const handleBatchSplitOpen = useCallback(async () => {
    if (checkedHosts.length === 0 || batchBusy) return
    if (checkedHosts.length === 1) {
      await handleOpenInSplit(checkedHosts[0])
      setCheckedIds([])
      return
    }

    const targets = checkedHosts.slice(0, 4)
    const truncated = checkedHosts.length > 4
    setBatchBusy(true)
    const ids = targets.map((h) => h.id)
    setConnectingIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })

    try {
      const first = targets[0]
      await useSessionsStore.getState().connectHost(first.id, {
        openFiles: first.openFilesByDefault,
        openMonitor: first.openMonitorByDefault
      })

      const afterFirst = useSessionsStore.getState()
      const tabId = afterFirst.activeTabId
      const tab = afterFirst.tabs.find((t) => t.tabId === tabId)
      if (!tabId || !tab) return
      const pane1 = collectLeafPanes(tab.root)[0]?.paneId
      if (!pane1) return

      let pane2: string | null = null
      if (targets.length >= 2) {
        try {
          pane2 = await useSessionsStore
            .getState()
            .splitPane(tabId, pane1, 'horizontal', { hostId: targets[1].id })
        } catch (err) {
          toast.error(`${targets[1].name}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (targets.length === 3) {
        const anchor = pane2 ?? pane1
        try {
          await useSessionsStore
            .getState()
            .splitPane(tabId, anchor, 'vertical', { hostId: targets[2].id })
        } catch (err) {
          toast.error(`${targets[2].name}: ${err instanceof Error ? err.message : String(err)}`)
        }
      } else if (targets.length === 4) {
        await Promise.allSettled([
          useSessionsStore
            .getState()
            .splitPane(tabId, pane1, 'vertical', { hostId: targets[2].id })
            .catch((err) => {
              toast.error(`${targets[2].name}: ${err instanceof Error ? err.message : String(err)}`)
            }),
          pane2
            ? useSessionsStore
                .getState()
                .splitPane(tabId, pane2, 'vertical', { hostId: targets[3].id })
                .catch((err) => {
                  toast.error(
                    `${targets[3].name}: ${err instanceof Error ? err.message : String(err)}`
                  )
                })
            : Promise.resolve()
        ])
      }

      useSessionsStore.getState().switchToTab(tabId)
      if (truncated) {
        toast.info('同页网格分屏最多 4 台，已分屏打开前 4 台主机')
      }
      setCheckedIds([])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConnectingIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
      setBatchBusy(false)
    }
  }, [checkedHosts, batchBusy, handleOpenInSplit])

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
        await updatePrefs({
          showHostMetrics: val,
          visibleColumns: [...prefs.visibleColumns, 'metrics']
        })
        return
      }
      await updatePrefs({ showHostMetrics: val })
    },
    [prefs.visibleColumns, updatePrefs]
  )

  const handleCopyAddress = useCallback(async (row: HostSummary) => {
    try {
      const addr = `${row.host}:${row.port}`
      const ok = await copyTextCrossPlatform(addr)
      if (ok) toast.success(`已复制 ${addr}`)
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
      const ok = await copyTextCrossPlatform(cmd)
      if (ok) toast.success(`已复制命令：${cmd}`)
      else toast.error('剪贴板不可用')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleCopyConnInfo = useCallback(async (hostId: string, includeSecret: boolean) => {
    try {
      const text = await backendApi.copyConnectionInfo(hostId, includeSecret)
      const ok = await copyTextCrossPlatform(text)
      if (ok) toast.success(includeSecret ? '已复制连接信息（含密码）' : '已复制连接信息')
      else toast.error('剪贴板不可用')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleDuplicate = useCallback(
    async (row: HostSummary) => {
      try {
        await duplicateHost(row.id)
        toast.success(`已创建「${row.name}」的副本`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [duplicateHost]
  )

  const handleEditHost = useCallback((hostId: string) => {
    useUiStore.getState().openEditHostModal(hostId)
  }, [])

  const handleToggleFav = useCallback(
    (host: HostSummary) => {
      void toggleFavorite(host).catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err))
      })
    },
    [toggleFavorite]
  )

  const handleMoveHostsToGroup = useCallback(
    async (hostIds: string[], targetGroupId: string) => {
      const allHosts = useHostsStore.getState().hosts
      const targets = hostIds
        .map((id) => allHosts.find((h) => h.id === id))
        .filter((h): h is HostSummary => h !== undefined && h.groupId !== targetGroupId)

      if (targets.length === 0) return

      const targetGroupName =
        targetGroupId === ''
          ? '未分组'
          : useHostsStore.getState().groups.find((g) => g.id === targetGroupId)?.name ?? '目标分组'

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
        toast.success(
          moved === 1
            ? `已将「${targets[0].name}」归入「${targetGroupName}」`
            : `已将 ${moved} 台主机归入「${targetGroupName}」`
        )
      }
    },
    [saveHost]
  )

  const handleDragStartHost = useCallback(
    (e: DragEvent<HTMLElement>, hostId: string) => {
      const draggingIds = checkedSetRef.current.has(hostId)
        ? Array.from(checkedSetRef.current)
        : [hostId]
      e.dataTransfer.setData(DRAG_HOST_MIME, JSON.stringify(draggingIds))
      e.dataTransfer.effectAllowed = 'move'
    },
    []
  )

  const handleGroupDragOver = useCallback((e: DragEvent<HTMLElement>, targetKey: string) => {
    if (!e.dataTransfer.types.includes(DRAG_HOST_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverTarget((prev) => (prev === targetKey ? prev : targetKey))
  }, [])

  const handleGroupDragLeave = useCallback((targetKey: string) => {
    setDragOverTarget((prev) => (prev === targetKey ? null : prev))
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
          void handleMoveHostsToGroup(
            ids.filter((x): x is string => typeof x === 'string'),
            targetGroupId
          )
        }
      } catch {
        // 忽略非法拖拽载荷
      }
    },
    [handleMoveHostsToGroup]
  )

  const handleSelectRow = useCallback((hostId: string) => {
    setQuickConnectFocused(false)
    setSelectedHostId(hostId)
  }, [])

  const handleOpenHostMenu = useCallback((host: HostSummary, x: number, y: number) => {
    setContextMenu({ kind: 'host', host, x, y })
  }, [])

  const handleOpenGroupMenu = useCallback((group: Group, e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu({ kind: 'group', group, x: e.clientX, y: e.clientY })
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
      toast.warning('请输入分组名称')
      return
    }
    try {
      await saveGroup(
        editingGroup
          ? { ...editingGroup, name }
          : {
              id: '',
              name,
              parentId: newGroupParent?.id ?? '',
              sortOrder: groups.length + 1,
              createdAt: Date.now()
            }
      )
      if (newGroupParent) {
        setExpandedGroups((prev) => ({ ...prev, [newGroupParent.id]: true }))
      }
      setGroupDialogOpen(false)
      toast.success(editingGroup ? '分组已重命名' : '分组已创建')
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
        toast.success('分组已删除')
      } else if (confirmTarget.kind === 'batch') {
        for (const id of confirmTarget.ids) {
          await deleteHost(id)
        }
        setCheckedIds([])
        toast.success(`已删除 ${confirmTarget.ids.length} 台主机`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConfirmTarget(null)
    }
  }

  // 全键盘操控：↑/↓ 选行、Enter 直连 / 快速直连、Shift+Enter 右侧分屏打开
  const handleKeyboardNavigation = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      if (e.nativeEvent.isComposing) return

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (filteredHosts.length === 0) return
        if (quickConnectFocused) {
          setQuickConnectFocused(false)
          const first = filteredHosts[0]
          setSelectedHostId(first.id)
          scrollHostIntoView(first.id, 0)
          return
        }
        const curIdx = filteredHosts.findIndex((h) => h.id === selectedHostId)
        const nextIdx = curIdx < 0 ? 0 : Math.min(filteredHosts.length - 1, curIdx + 1)
        const next = filteredHosts[nextIdx]
        setSelectedHostId(next.id)
        scrollHostIntoView(next.id, nextIdx)
        return
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (quickConnectFocused) return
        if (filteredHosts.length === 0) return
        const curIdx = filteredHosts.findIndex((h) => h.id === selectedHostId)
        if (curIdx <= 0) {
          if (quickConnect) {
            setQuickConnectFocused(true)
            setSelectedHostId(null)
            return
          }
          const lastIdx = filteredHosts.length - 1
          const last = filteredHosts[lastIdx]
          setSelectedHostId(last.id)
          scrollHostIntoView(last.id, lastIdx)
          return
        }
        const prevIdx = curIdx - 1
        const prev = filteredHosts[prevIdx]
        setSelectedHostId(prev.id)
        scrollHostIntoView(prev.id, prevIdx)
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
        const target =
          filteredHosts.find((h) => h.id === selectedHostId) ??
          (searchInput.trim() && filteredHosts.length > 0 ? filteredHosts[0] : null)
        if (!target) {
          if (quickConnect) {
            e.preventDefault()
            useUiStore.getState().openQuickConnectModal(quickConnect.rawInput)
          }
          return
        }
        e.preventDefault()
        if (e.shiftKey) {
          void handleOpenInSplit(target)
        } else {
          void handleConnect(target, { forceNew: e.ctrlKey || e.metaKey })
        }
      }
    },
    [
      filteredHosts,
      quickConnect,
      quickConnectFocused,
      selectedHostId,
      searchInput,
      scrollHostIntoView,
      handleConnect,
      handleOpenInSplit
    ]
  )

  // 主机页快捷键：/ 或 Ctrl/Cmd+F 快速聚焦搜索框并选中文本
  useEffect(() => {
    if (!visible) return
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || groupDialogOpen || confirmTarget !== null) return
      const ui = useUiStore.getState()
      if (
        ui.commandPaletteOpen ||
        ui.settingsModalOpen ||
        ui.editModalOpen ||
        ui.quickConnectOpen ||
        ui.importExportModalOpen ||
        ui.quitConfirmOpen ||
        ui.authPromptQueue.length > 0
      ) {
        return
      }

      const target = e.target as HTMLElement | null
      const inEditable =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)

      const isModF =
        (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f'
      const isSlash =
        !inEditable && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key === '/'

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
            onContextMenu={(e) => handleOpenGroupMenu(grp, e)}
            onDragOver={(e) => handleGroupDragOver(e, grp.id)}
            onDragLeave={() => handleGroupDragLeave(grp.id)}
            onDrop={(e) => handleGroupDrop(e, grp.id)}
            className={cn(
              'group/grp flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-base cursor-pointer transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
              isDragOver
                ? 'bg-selected text-foreground ring-1 ring-brand/60'
                : active
                  ? 'bg-selected font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-hover hover:text-foreground'
            )}
          >
            {hasChildren ? (
              <button
                type="button"
                aria-label={expanded ? '折叠子分组' : '展开子分组'}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                onClick={(e) => {
                  e.stopPropagation()
                  toggleGroupNode(grp.id)
                }}
              >
                {expanded ? (
                  <ChevronDown className="size-3" />
                ) : (
                  <ChevronRight className="size-3" />
                )}
              </button>
            ) : (
              <span className="size-4 shrink-0" aria-hidden="true" />
            )}

            {active || expanded ? (
              <FolderOpen
                className={cn(
                  'size-4 shrink-0 transition-colors duration-150',
                  active ? 'text-info' : 'text-info/80'
                )}
              />
            ) : (
              <Folder className="size-4 shrink-0 text-info/70 transition-colors duration-150 group-hover/grp:text-info" />
            )}

            <span className="min-w-0 flex-1 truncate">{grp.name}</span>

            <span className="shrink-0 text-sm text-subtle-foreground tabular-nums group-hover/grp:hidden">
              {node.totalHostCount}
            </span>

            <div
              className="hidden shrink-0 items-center gap-0.5 group-hover/grp:flex"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                title="新建子分组"
                aria-label="新建子分组"
                className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                onClick={() => openCreateGroupDialog(grp)}
              >
                <FolderPlus className="size-3.5" />
              </button>
              <button
                type="button"
                title="重命名分组"
                aria-label="重命名分组"
                className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                onClick={() => openRenameGroupDialog(grp)}
              >
                <Pencil className="size-3.5" />
              </button>
              <button
                type="button"
                title="删除分组"
                aria-label="删除分组"
                className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-[var(--status-danger-bg)] hover:text-danger"
                onClick={() => setConfirmTarget({ kind: 'group', group: grp })}
              >
                <Trash2 className="size-3.5" />
              </button>
            </div>
          </div>

          {hasChildren && expanded && (
            <div className="space-y-0.5">{renderGroupTreeNodes(node.children)}</div>
          )}
        </div>
      )
    })

  const navItems = [
    {
      id: 'all',
      label: '全部主机',
      count: hosts.length,
      icon: Layers,
      tone: 'text-info',
      droppable: true
    },
    {
      id: 'favorites',
      label: '收藏',
      count: favoriteHosts.length,
      icon: Star,
      tone: 'text-warning',
      droppable: false
    },
    {
      id: 'recent',
      label: '最近',
      count: recentHosts.length,
      icon: Clock,
      tone: 'text-success',
      droppable: false
    },
    {
      id: 'frequent',
      label: '常用',
      count: frequentHosts.length,
      icon: Flame,
      tone: 'text-env-orange',
      droppable: false
    }
  ] as const

  return (
    <div className="flex h-full w-full overflow-hidden bg-surface-2">
      {/* 左侧侧栏（232px 可拖 200–320，与标题栏同为 L1 一体） */}
      {!isMobile && !prefs.sidebarCollapsed && (
        <>
          <aside
            style={{ width: `${sidebarWidth}px` }}
            className="flex h-full shrink-0 flex-col bg-surface-1 select-none"
          >
            {/* 侧栏头部 40px：「主机」13px/600 + 24px 幽灵图标「新建分组」「收起」 */}
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 px-3">
              <span className="text-base font-semibold text-foreground">主机</span>
              <div className="flex items-center gap-0.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="新建分组"
                      onClick={() => openCreateGroupDialog(null)}
                    >
                      <FolderPlus className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>新建分组</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="收起侧栏"
                      onClick={() => void updatePrefs({ sidebarCollapsed: true })}
                    >
                      <PanelLeft className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>收起侧栏</TooltipContent>
                </Tooltip>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              {/* 固定筛选视图（不再展开重复主机列表） */}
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
                      onDragOver={
                        item.droppable ? (e) => handleGroupDragOver(e, '__ungroup__') : undefined
                      }
                      onDragLeave={
                        item.droppable ? () => handleGroupDragLeave('__ungroup__') : undefined
                      }
                      onDrop={item.droppable ? (e) => handleGroupDrop(e, '') : undefined}
                      className={cn(
                        'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-base transition-[color,background-color,box-shadow,transform] duration-150 ease-[var(--ease-spring)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
                        isDragOver
                          ? 'bg-selected text-foreground ring-1 ring-brand/60'
                          : active
                            ? 'bg-selected font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
                            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                      )}
                    >
                      <Icon
                        className={cn(
                          'size-4 shrink-0 transition-opacity duration-150',
                          item.tone,
                          active ? 'opacity-100' : 'opacity-80 group-hover:opacity-100'
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      <span className="shrink-0 text-sm text-subtle-foreground tabular-nums">
                        {item.count}
                      </span>
                    </button>
                  )
                })}
              </div>

              {/* 分组小节头 + 用户分组树 */}
              <div className="mt-3">
                <div className="group/sec flex h-6 items-center justify-between px-2">
                  <span className="text-xs font-medium tracking-[0.02em] text-subtle-foreground">
                    分组
                  </span>
                  <button
                    type="button"
                    title="新建分组"
                    aria-label="新建分组"
                    onClick={() => openCreateGroupDialog(null)}
                    className="inline-flex size-5 items-center justify-center rounded-sm text-subtle-foreground opacity-0 transition-[opacity,color,background-color] duration-150 group-hover/sec:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>

                {groupTree.length > 0 && (
                  <div className="mt-0.5 space-y-0.5">{renderGroupTreeNodes(groupTree)}</div>
                )}
              </div>
            </div>
          </aside>

          {/* 侧栏可拖拽分隔细线 */}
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

      {/* 移动端侧滑分组抽屉（< 768px） */}
      {isMobile && mobileDrawerOpen && (
        <div
          className="fixed inset-0 z-40 flex bg-[var(--overlay)]"
          onClick={() => setMobileDrawerOpen(false)}
        >
          <aside
            className="flex h-full w-72 max-w-[82vw] flex-col border-r border-line-subtle bg-surface-1 pt-safe pb-safe shadow-[var(--shadow-dialog)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3">
              <span className="text-base font-semibold text-foreground">主机</span>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon-md"
                  aria-label="新建分组"
                  onClick={() => {
                    setMobileDrawerOpen(false)
                    openCreateGroupDialog(null)
                  }}
                >
                  <FolderPlus className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-md"
                  aria-label="关闭分组抽屉"
                  onClick={() => setMobileDrawerOpen(false)}
                >
                  <X className="size-4" />
                </Button>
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
                    onClick={() => {
                      setSelectedNav(navItem.id)
                      setMobileDrawerOpen(false)
                    }}
                    className={cn(
                      'flex min-h-10 w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-base transition-colors',
                      active
                        ? 'bg-selected font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    <NavIcon className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{navItem.label}</span>
                    <span className="text-sm text-subtle-foreground tabular-nums">
                      {navItem.count}
                    </span>
                  </button>
                )
              })}

              {flatGroups.length > 0 && (
                <div className="mt-3 space-y-0.5">
                  <div className="px-3 py-1 text-xs font-medium tracking-[0.02em] text-subtle-foreground">
                    分组
                  </div>
                  {flatGroups.map((g) => {
                    const grpObj = groups.find((item) => item.id === g.id)
                    const active = selectedNav === g.id
                    return (
                      <div
                        key={g.id}
                        role="button"
                        tabIndex={0}
                        style={{ paddingLeft: `${g.depth * 14 + 12}px` }}
                        onClick={() => {
                          setSelectedNav(g.id)
                          setMobileDrawerOpen(false)
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setSelectedNav(g.id)
                            setMobileDrawerOpen(false)
                          }
                        }}
                        className={cn(
                          'flex min-h-10 w-full items-center gap-2 rounded-md pr-2 py-1.5 text-base cursor-pointer transition-colors',
                          active
                            ? 'bg-selected font-medium text-foreground'
                            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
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
                              setContextMenu({
                                kind: 'group',
                                group: grpObj,
                                x: rect.right,
                                y: rect.bottom + 4
                              })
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

      {/* 右侧主机表格 / 移动端触控卡片主区域（L2 底色 + 容器查询） */}
      <section
        ref={mainSectionRef}
        className="@container flex min-w-0 flex-1 flex-col bg-surface-2"
      >
        {isMobile ? (
          /* 移动端顶部导航 + 全宽搜索 + 横向分组胶囊 */
          <header className="shrink-0 bg-surface-2">
            <div className="flex h-11 items-center justify-between gap-2 px-3">
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(true)}
                className="inline-flex min-w-0 items-center gap-1.5 rounded-md py-1 pr-2 text-md font-semibold text-foreground active:bg-hover"
              >
                <Menu className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{currentNavTitle}</span>
              </button>

              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon-lg"
                  aria-label="刷新延迟"
                  onClick={handleProbeNow}
                >
                  <RefreshCw className={cn('size-4', probingNow && 'animate-spin')} />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-lg"
                  aria-pressed={prefs.privacyMask}
                  aria-label="切换隐私打码"
                  onClick={() => void updatePrefs({ privacyMask: !prefs.privacyMask })}
                >
                  {prefs.privacyMask ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </Button>
                <Button
                  variant="ghost"
                  size="icon-lg"
                  aria-label="导入或导出"
                  onClick={() => useUiStore.getState().openImportExportModal('ssh-config')}
                >
                  <ArrowUpDown className="size-4" />
                </Button>
                <Button
                  size="lg"
                  onClick={() => useUiStore.getState().openNewHostModal(activeGroupForCreate)}
                >
                  <Plus className="size-4" />
                  <span>新建</span>
                </Button>
              </div>
            </div>

            <div className="px-3 pb-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={searchInputRef}
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={handleKeyboardNavigation}
                  placeholder="搜索主机或输入 user@host:port 直连"
                  className="h-9 w-full pl-8 pr-8"
                />
                {searchInput && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => {
                      setSearchInput('')
                      setSearchQuery('')
                      searchInputRef.current?.focus()
                    }}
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
                  className={cn(
                    'shrink-0 rounded-full px-2.5 py-1 text-sm transition-colors',
                    selectedNav === chip.id
                      ? 'bg-selected font-medium text-foreground'
                      : 'bg-hover text-muted-foreground'
                  )}
                >
                  {chip.label} {chip.count}
                </button>
              ))}
              {flatGroups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => setSelectedNav(g.id)}
                  className={cn(
                    'shrink-0 rounded-full px-2.5 py-1 text-sm transition-colors',
                    selectedNav === g.id
                      ? 'bg-selected font-medium text-foreground'
                      : 'bg-hover text-muted-foreground'
                  )}
                >
                  {g.name}
                </button>
              ))}
            </div>
          </header>
        ) : (
          /* 桌面端工具栏 44px L2 底，左右 16px（侧栏展开时不再重复展示当前组名与统计） */
          <header className="flex h-11 shrink-0 items-center justify-between gap-3 bg-surface-2 px-4">
            <div className="flex min-w-0 items-center gap-2.5">
              {prefs.sidebarCollapsed && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-md"
                        aria-label="展开侧栏"
                        onClick={() => void updatePrefs({ sidebarCollapsed: false })}
                      >
                        <PanelLeftOpen className="size-4" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>展开侧栏</TooltipContent>
                  </Tooltip>
                  <h2 className="text-md font-semibold tracking-[-0.01em] text-foreground whitespace-nowrap">
                    {currentNavTitle}
                  </h2>
                </div>
              )}

              {/* 280px 搜索框（可缩到 200px），框内右侧幽灵下拉切换范围 */}
              <div className="flex h-7 w-70 min-w-50 shrink items-center rounded-md border border-line bg-[var(--control-bg)] shadow-[var(--btn-secondary-shadow)] transition-[border-color,background-color,box-shadow] duration-180 ease-[var(--ease-spring)] hover:border-line-strong hover:bg-[var(--control-bg-hover)] focus-within:border-brand/80 focus-within:bg-[var(--control-bg-focus)] focus-within:ring-[3px] focus-within:ring-brand/20">
                <Search className="ml-2.5 size-3.5 shrink-0 text-subtle-foreground" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={handleKeyboardNavigation}
                  placeholder="搜索主机"
                  aria-label="搜索主机或输入 user@host:port 直连"
                  className="min-w-0 flex-1 bg-transparent px-2 text-base text-foreground placeholder:text-subtle-foreground outline-none"
                />
                {searchInput && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => {
                      setSearchInput('')
                      setSearchQuery('')
                      searchInputRef.current?.focus()
                    }}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
                <span className="mx-1 h-3.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      title="切换搜索范围"
                      className="mr-1 inline-flex h-5 shrink-0 items-center gap-0.5 rounded-sm px-1.5 text-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground outline-none"
                    >
                      <span>{searchScope === 'all' ? '全部' : '当前组'}</span>
                      <ChevronDown className="size-3" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-32">
                    <DropdownMenuCheckboxItem
                      checked={searchScope === 'current'}
                      onCheckedChange={() => setSearchScope('current')}
                    >
                      当前组
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem
                      checked={searchScope === 'all'}
                      onCheckedChange={() => setSearchScope('all')}
                    >
                      全部主机
                    </DropdownMenuCheckboxItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            {/* 工具栏右侧：新建置左（简约二字）+ 实体按钮组（资源、隐私）+ 最右侧「更多」悬停即展 */}
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                variant="default"
                size="md"
                onClick={() => useUiStore.getState().openNewHostModal(activeGroupForCreate)}
              >
                <Plus className="size-3.5" />
                <span>新建</span>
              </Button>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="secondary"
                    size="md"
                    aria-pressed={prefs.showHostMetrics}
                    aria-label="实时资源"
                    onClick={() => void handleToggleMetrics(!prefs.showHostMetrics)}
                  >
                    <Activity className="size-3.5" />
                    <span>资源</span>
                    {prefs.showHostMetrics && (
                      <span className="arc-status-pulse size-1.5 rounded-full bg-success text-success" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {prefs.showHostMetrics ? '点击关闭实时资源采集' : '开启主机实时资源采集'}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="secondary"
                    size="md"
                    aria-pressed={prefs.privacyMask}
                    aria-label="隐私打码"
                    onClick={() => void updatePrefs({ privacyMask: !prefs.privacyMask })}
                  >
                    {prefs.privacyMask ? (
                      <EyeOff className="size-3.5" />
                    ) : (
                      <Eye className="size-3.5" />
                    )}
                    <span>隐私</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {prefs.privacyMask ? '已隐藏地址尾段（点击恢复显示）' : '隐藏主机地址尾段'}
                </TooltipContent>
              </Tooltip>

              <DropdownMenu modal={false} open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="secondary"
                    size="md"
                    aria-label="更多操作"
                    onMouseEnter={openMoreMenuHover}
                    onMouseLeave={scheduleCloseMoreMenu}
                  >
                    <MoreHorizontal className="size-3.5" />
                    <span>更多</span>
                    <ChevronDown
                      className={cn(
                        'size-3 text-muted-foreground transition-transform duration-180 ease-[var(--ease-spring)]',
                        moreMenuOpen && 'rotate-180'
                      )}
                    />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  sideOffset={6}
                  className="w-48"
                  onMouseEnter={openMoreMenuHover}
                  onMouseLeave={scheduleCloseMoreMenu}
                >
                  <DropdownMenuItem
                    onClick={() => useUiStore.getState().openImportExportModal('ssh-config')}
                  >
                    <ArrowUpDown className="size-3.5" />
                    <span>导入 / 导出</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleProbeNow()}>
                    <RefreshCw className={cn('size-3.5', probingNow && 'animate-spin')} />
                    <span>刷新延迟与状态</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void refreshList()}>
                    <Server className={cn('size-3.5', loading && 'opacity-60')} />
                    <span>刷新主机列表</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>显示列</DropdownMenuLabel>
                  {COLUMN_OPTIONS.map((opt) => (
                    <DropdownMenuCheckboxItem
                      key={opt.key}
                      checked={colVisibleSet.has(opt.key)}
                      onSelect={(e) => e.preventDefault()}
                      onCheckedChange={(v) => toggleColumn(opt.key, Boolean(v))}
                    >
                      {opt.label}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </header>
        )}

        {/* 即输即连高亮动作条 */}
        {quickConnect && (
          <div className="shrink-0 px-4 pb-2">
            <button
              type="button"
              onClick={() => useUiStore.getState().openQuickConnectModal(quickConnect.rawInput)}
              className={cn(
                'flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-base transition-colors duration-150',
                quickConnectFocused
                  ? 'bg-selected text-foreground'
                  : 'bg-hover text-foreground hover:bg-selected'
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Zap className="size-4 shrink-0 text-warning" />
                <span className="font-medium">快速直连</span>
                <code className="truncate font-mono text-sm font-medium text-foreground">
                  {quickConnect.label}
                </code>
                {quickConnect.target.identityFile && (
                  <span className="truncate font-mono text-sm text-muted-foreground">
                    私钥 {quickConnect.target.identityFile}
                  </span>
                )}
              </span>
              <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                Enter 直连
              </span>
            </button>
          </div>
        )}

        {/* 多选批量操作条（桌面端） */}
        {!isMobile && checkedIds.length > 0 && (
          <div className="mx-4 mb-2 flex shrink-0 items-center justify-between gap-3 rounded-lg bg-surface-3 px-3 py-1.5 text-base">
            <div className="flex items-center gap-2">
              <span className="font-medium text-foreground tabular-nums">
                已选 {checkedIds.length} 台
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={batchBusy}
                onClick={() => void handleBatchConnect()}
              >
                <Play className="size-3.5" />
                <span>批量连接</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={batchBusy}
                onClick={() => void handleBatchSplitOpen()}
              >
                <LayoutGrid className="size-3.5" />
                <span>{checkedIds.length > 4 ? '分屏打开 (前4台)' : '分屏打开'}</span>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="sm" disabled={batchBusy}>
                    <FolderInput className="size-3.5" />
                    <span>移动到分组</span>
                    <ChevronDown className="size-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-64 w-48 overflow-y-auto">
                  <DropdownMenuItem
                    onClick={() => {
                      const ids = [...checkedIds]
                      void handleMoveHostsToGroup(ids, '').then(() => setCheckedIds([]))
                    }}
                  >
                    <span>不分组</span>
                  </DropdownMenuItem>
                  {flatGroups.length > 0 && <DropdownMenuSeparator />}
                  {flatGroups.map((g) => (
                    <DropdownMenuItem
                      key={g.id}
                      onClick={() => {
                        const ids = [...checkedIds]
                        void handleMoveHostsToGroup(ids, g.id).then(() => setCheckedIds([]))
                      }}
                    >
                      <span
                        style={{ paddingLeft: `${g.depth * 12}px` }}
                        className="inline-flex min-w-0 items-center gap-1 truncate"
                      >
                        {g.depth > 0 && <span className="text-subtle-foreground">└</span>}
                        <span className="truncate">{g.name}</span>
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="destructive-outline"
                size="sm"
                disabled={batchBusy}
                onClick={() => setConfirmTarget({ kind: 'batch', ids: checkedIds })}
              >
                <Trash2 className="size-3.5" />
                <span>删除</span>
              </Button>
            </div>
            <Button variant="secondary" size="sm" onClick={() => setCheckedIds([])}>
              取消选择
            </Button>
          </div>
        )}

        {/* 主机表格区域（>60 台自动启用虚拟滚动） */}
        <div
          ref={tableScrollRef}
          tabIndex={0}
          onKeyDown={handleKeyboardNavigation}
          className="min-h-0 flex-1 overflow-auto outline-none arc-list-contain"
        >
          {filteredHosts.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-muted-foreground">
              <Server className="size-8 text-subtle-foreground" />
              <p className="text-base text-muted-foreground">
                {searchQuery.trim() ? '没有匹配的主机' : '暂无 SSH 主机'}
              </p>
              <div className="flex items-center gap-2">
                {quickConnect && (
                  <Button
                    size="md"
                    onClick={() =>
                      useUiStore.getState().openQuickConnectModal(quickConnect.rawInput)
                    }
                  >
                    <Zap className="size-4" />
                    <span>快速直连 {quickConnect.label}</span>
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
                      <Button
                        variant="secondary"
                        size="md"
                        onClick={() => useUiStore.getState().openNewHostModal(activeGroupForCreate)}
                      >
                        <Plus className="size-4" />
                        <span>新建 SSH 主机</span>
                      </Button>
                      <Button
                        variant="secondary"
                        size="md"
                        onClick={() => useUiStore.getState().openImportExportModal('ssh-config')}
                      >
                        <ArrowUpDown className="size-4" />
                        <span>导入配置</span>
                      </Button>
                    </>
                  )
                )}
              </div>
            </div>
          ) : isMobile ? (
            /* 移动端单列触控友好主机卡片列表 */
            <div className="pt-2 pb-safe arc-touch-scroll">
              {useVirtual ? (
                <div
                  style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}
                >
                  {rowVirtualizer.getVirtualItems().map((vRow) => {
                    const row = filteredHosts[vRow.index]
                    if (!row) return null
                    return (
                      <MobileHostCard
                        key={row.id}
                        host={row}
                        offsetY={vRow.start}
                        isConnecting={connectingIds.has(row.id)}
                        privacyMask={prefs.privacyMask}
                        onConnect={handleConnect}
                        onOpenHostMenu={handleOpenHostMenu}
                      />
                    )
                  })}
                </div>
              ) : (
                <div>
                  {filteredHosts.map((row) => (
                    <MobileHostCard
                      key={row.id}
                      host={row}
                      isConnecting={connectingIds.has(row.id)}
                      privacyMask={prefs.privacyMask}
                      onConnect={handleConnect}
                      onOpenHostMenu={handleOpenHostMenu}
                    />
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div
              key={selectedNav}
              style={{ minWidth: `${tableLayout.minWidthPx}px` }}
              className="w-full px-2 pb-2 arc-view-enter"
            >
              {/* 吸顶表头：32px 高，12px/500 次色，下缘 1px 细线；操作格留空不放齿轮 */}
              <div
                role="row"
                style={{ gridTemplateColumns: tableLayout.gridTemplateColumns }}
                className="group/thead sticky top-0 z-20 grid h-8 w-full items-center border-b border-line-subtle bg-surface-2 text-sm font-medium tracking-[0.01em] text-muted-foreground"
              >
                <div className="flex items-center justify-center px-1.5">
                  <div
                    className={cn(
                      'flex items-center justify-center transition-opacity duration-150',
                      checkedIds.length > 0
                        ? 'opacity-100'
                        : 'opacity-0 group-hover/thead:opacity-100 focus-within:opacity-100'
                    )}
                  >
                    <Checkbox
                      checked={allChecked ? true : someChecked ? 'indeterminate' : false}
                      aria-label="全选主机"
                      onCheckedChange={(v) => toggleAllChecked(Boolean(v))}
                    />
                  </div>
                </div>
                <div className="px-2.5 text-center">名称</div>
                {tableLayout.showAddressCol && <div className="px-2.5 text-center">地址</div>}
                {tableLayout.showLatencyCol && <div className="px-2.5 text-center">延迟</div>}
                {tableLayout.showMetricsCol && (
                  <div className="flex items-center justify-center gap-1.5 px-2.5">
                    <span>实时资源</span>
                    <Switch
                      size="sm"
                      aria-label="开关实时资源采集"
                      checked={prefs.showHostMetrics}
                      onCheckedChange={(v) => void handleToggleMetrics(v)}
                    />
                  </div>
                )}
                {tableLayout.showNoteCol && <div className="px-2.5 text-center">备注</div>}
                <div className="sticky right-0 z-20 flex h-full items-center justify-center bg-surface-2 px-1.5">
                  操作
                </div>
              </div>

              {/* 列表主体 */}
              <div className="pt-1">
                {useVirtual ? (
                  <div
                    role="rowgroup"
                    style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}
                  >
                    {rowVirtualizer.getVirtualItems().map((vRow) => {
                      const row = filteredHosts[vRow.index]
                      if (!row) return null
                      return (
                        <HostRow
                          key={row.id}
                          host={row}
                          layout={tableLayout}
                          offsetY={vRow.start}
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
                    })}
                  </div>
                ) : (
                  <div role="rowgroup" className="space-y-0.5">
                    {filteredHosts.map((row) => (
                      <HostRow
                        key={row.id}
                        host={row}
                        layout={tableLayout}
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
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 全表与侧边树共享的唯一浮动操作/右键菜单 */}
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

      {/* 新建 / 新建子分组 / 重命名分组弹窗 */}
      <PromptDialog
        open={groupDialogOpen}
        onOpenChange={setGroupDialogOpen}
        title={
          editingGroup
            ? '重命名分组'
            : newGroupParent
              ? `新建子分组（上级：${newGroupParent.name}）`
              : '新建分组'
        }
        label="分组名称"
        value={groupNameInput}
        onValueChange={setGroupNameInput}
        placeholder="例如：生产集群"
        onSubmit={submitGroup}
      />

      {/* 选择双栏对比主机弹窗 */}
      <DualSplitPickerModal
        sourceHost={splitPickerSource}
        hosts={hosts}
        busy={splitOpening}
        onClose={() => setSplitPickerSource(null)}
        onConfirm={(leftHost, rightHost) => void handleConfirmDualSplit(leftHost, rightHost)}
      />

      {/* 删除二次确认弹窗 */}
      <ConfirmDialog
        open={confirmTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmTarget(null)
        }}
        tone="danger"
        title={
          confirmTarget?.kind === 'group'
            ? '删除分组'
            : confirmTarget?.kind === 'batch'
              ? '批量删除主机'
              : '删除主机连接'
        }
        description={
          confirmTarget?.kind === 'host'
            ? `确定永久删除「${confirmTarget.host.name} (${confirmTarget.host.host}:${confirmTarget.host.port})」吗？`
            : confirmTarget?.kind === 'group'
              ? `确定删除分组「${confirmTarget.group.name}」吗？组内主机及子分组将移至顶级保留。`
              : confirmTarget?.kind === 'batch'
                ? `确定删除选中的 ${confirmTarget.ids.length} 台主机吗？`
                : undefined
        }
        confirmText="删除"
        onConfirm={executeConfirm}
      />
    </div>
  )
})
