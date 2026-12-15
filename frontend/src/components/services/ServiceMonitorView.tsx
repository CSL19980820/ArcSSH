import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Copy,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  Radar,
  RefreshCw,
  Search,
  Server,
  Star,
  Terminal,
  Trash2,
  Zap
} from '@/components/icons'
import { copyTextCrossPlatform } from '@/lib/platform'
import { vaultOpsApi } from '@/lib/vaultOpsApi'
import { useShallow } from 'zustand/react/shallow'
import {
  APP_TYPE_OPTIONS,
  appTypeBadge,
  fmtMemBytes,
  fmtUptime,
  healthStatusMeta,
  processStatusMeta,
  resolveFrontendUrl
} from '@/components/services/serviceMeta'
import { ServiceDiscoveryDialog } from '@/components/services/ServiceDiscoveryDialog'
import { ServiceEditDialog } from '@/components/services/ServiceEditDialog'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { MountedService } from '@/types/arcssh'
import { ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

function shellQuote(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`
}

function isLikelyFilePath(raw: string): boolean {
  const p = raw.trim()
  if (!p || p.endsWith('/')) return false
  const base = p.slice(p.lastIndexOf('/') + 1)
  return base.includes('.') && !base.startsWith('.')
}

function parentDirOf(raw: string): string {
  const p = raw.trim().replace(/\/+$/, '')
  const idx = p.lastIndexOf('/')
  if (idx <= 0) return '/'
  return p.slice(0, idx)
}

export function ServiceMonitorView({ visible = true }: { visible?: boolean } = {}) {
  const hosts = useHostsStore((s) => s.hosts)
  const {
    services,
    probes,
    probing,
    filterHostId,
    setFilterHostId,
    refreshServices,
    saveService,
    deleteService,
    probeOnce,
    syncProbingLoop
  } = useServicesStore(
    useShallow((s) => ({
      services: s.services,
      probes: s.probes,
      probing: s.probing,
      filterHostId: s.filterHostId,
      setFilterHostId: s.setFilterHostId,
      refreshServices: s.refreshServices,
      saveService: s.saveService,
      deleteService: s.deleteService,
      probeOnce: s.probeOnce,
      syncProbingLoop: s.syncProbingLoop
    }))
  )
  const openSessionAtPath = useSessionsStore((s) => s.openSessionAtPath)

  const [hasLoaded, setHasLoaded] = useState(() => useServicesStore.getState().services.length > 0)
  const wasVisibleRef = useRef(visible)
  const [typeFilter, setTypeFilter] = useState('all')
  const [onlyAbnormal, setOnlyAbnormal] = useState(false)
  const [autoProbe, setAutoProbe] = useState(true)
  const [query, setQuery] = useState('')

  const [discoveryOpen, setDiscoveryOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editInitial, setEditInitial] = useState<Partial<MountedService> | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<MountedService | null>(null)

  const hostMap = useMemo(() => {
    const map: Record<string, (typeof hosts)[number]> = {}
    for (const h of hosts) map[h.id] = h
    return map
  }, [hosts])

  useEffect(() => {
    void refreshServices()
      .then(() => {
        const ids = useServicesStore.getState().services.map((s) => s.id)
        if (ids.length > 0) {
          void probeOnce(ids)
        }
      })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
      .finally(() => setHasLoaded(true))
    return () => {
      void syncProbingLoop([])
    }
  }, [])

  useEffect(() => {
    const prev = wasVisibleRef.current
    wasVisibleRef.current = visible
    if (visible && !prev && hasLoaded) {
      void refreshServices().catch(() => {})
    }
  }, [visible, hasLoaded, refreshServices])

  useEffect(() => {
    const ids = services.map((s) => s.id)
    if (visible && autoProbe && ids.length > 0) {
      void syncProbingLoop(ids, 10000).catch(() => {})
    } else {
      void syncProbingLoop([]).catch(() => {})
    }
  }, [visible, autoProbe, services.length])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return [...services]
      .sort((a, b) => {
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1
        return a.name.localeCompare(b.name, 'zh-CN')
      })
      .filter((svc) => {
        if (filterHostId && svc.hostId !== filterHostId) return false
        if (typeFilter !== 'all' && svc.appType !== typeFilter) return false
        const probe = probes[svc.id]
        if (onlyAbnormal) {
          const healthyOk =
            !probe || (probe.processStatus === 'running' && probe.healthStatus !== 'unhealthy')
          if (healthyOk) return false
        }
        if (!q) return true
        const hostName = hostMap[svc.hostId]?.name ?? ''
        return (
          svc.name.toLowerCase().includes(q) ||
          svc.appType.toLowerCase().includes(q) ||
          svc.workDir.toLowerCase().includes(q) ||
          svc.frontendUrl.toLowerCase().includes(q) ||
          String(svc.frontendPort).includes(q) ||
          svc.backendPorts.join(',').includes(q) ||
          hostName.toLowerCase().includes(q)
        )
      })
  }, [services, filterHostId, typeFilter, onlyAbnormal, query, probes, hostMap])

  const hasActiveFilters = Boolean(
    filterHostId || typeFilter !== 'all' || onlyAbnormal || query.trim()
  )

  const resetFilters = () => {
    setFilterHostId('')
    setTypeFilter('all')
    setOnlyAbnormal(false)
    setQuery('')
  }

  const abnormalCount = useMemo(() => {
    let count = 0
    for (const svc of services) {
      const p = probes[svc.id]
      if (!p) continue
      if (p.processStatus !== 'running' || p.healthStatus === 'unhealthy') count++
    }
    return count
  }, [services, probes])

  const handleOpenFrontend = (url: string) => {
    if (!url) return
    if (!/^https?:\/\//i.test(url)) {
      toast.warning('仅支持打开 HTTP 或 HTTPS 前台地址')
      return
    }
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  const handleQuickTunnelService = async (svc: MountedService) => {
    const probe = probes[svc.id]
    const targetPort =
      svc.frontendPort > 0
        ? svc.frontendPort
        : (probe?.activePorts?.[0] ?? svc.backendPorts?.[0] ?? 0)
    if (!targetPort) {
      toast.warning('该服务未配置或探测到可用监听端口')
      return
    }
    const isDb = ['mysql', 'postgresql', 'redis', 'dameng'].includes(
      (svc.appType || '').toLowerCase()
    )
    const scheme = isDb ? '' : svc.frontendUrl.startsWith('https://') ? 'https' : 'http'
    try {
      const res = await vaultOpsApi.startQuickServiceTunnel(
        svc.hostId,
        '127.0.0.1',
        targetPort,
        scheme,
        `Service: ${svc.name}`,
        !isDb
      )
      await copyTextCrossPlatform(isDb ? res.localAddr : res.url || res.localAddr)
      toast.success(
        isDb
          ? `已建数据库隧道：${res.localAddr}（已复制连接地址）`
          : res.launchedOs
            ? `已建内网穿透隧道并打开浏览器：${res.url}`
            : `已建内网穿透隧道：${res.url || res.localAddr}（已复制）`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleLaunchRemoteDesktop = async (svc: MountedService, protocol: 'rdp' | 'vnc') => {
    try {
      const res = await vaultOpsApi.launchRemoteDesktopViaTunnel(
        svc.hostId,
        protocol,
        '127.0.0.1',
        protocol === 'rdp' ? 3389 : 5900
      )
      await copyTextCrossPlatform(res.localAddr)
      toast.success(
        res.launchedOs
          ? `已通过 SSH 隧道拉起原生 ${protocol.toUpperCase()} (${res.localAddr})`
          : `已建立 ${protocol.toUpperCase()} 隧道：${res.localAddr}（已复制）`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleJumpDir = async (svc: MountedService, mode: 'files' | 'tail' | 'terminal') => {
    if (!svc.workDir && !svc.logPath) {
      toast.warning('该服务未配置部署目录或日志路径')
      return
    }
    try {
      let cmd: string | undefined
      const targetDir = svc.workDir || (svc.logPath ? parentDirOf(svc.logPath) : '/')
      if (mode === 'tail') {
        if (svc.logPath) {
          const quoted = shellQuote(svc.logPath)
          cmd = `if [ -d ${quoted} ]; then ls -lt ${quoted} | head -n 20; else tail -n 100 -f ${quoted}; fi\n`
        } else if (svc.workDir) {
          cmd = `cd ${shellQuote(svc.workDir)} && ls -lt\n`
        }
      } else if (mode === 'terminal' && targetDir) {
        cmd = `cd ${shellQuote(targetDir)}\n`
      }
      await openSessionAtPath(svc.hostId, targetDir, cmd)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleOpenServiceFile = async (svc: MountedService, directFilePath?: string) => {
    const fileToOpen = directFilePath?.trim()
    const targetDir = svc.workDir || (fileToOpen ? parentDirOf(fileToOpen) : '')
    if (!fileToOpen && !targetDir) {
      toast.warning('该服务未配置部署目录或日志路径')
      return
    }
    try {
      await openSessionAtPath(svc.hostId, targetDir || '/')
      const sid =
        useSessionsStore.getState().activeSessionId ||
        useSessionsStore
          .getState()
          .sessions.find((s) => s.hostId === svc.hostId && s.status === 'connected')?.sessionId
      if (!sid) return
      if (fileToOpen) {
        useUiStore.getState().openFileEditor(sid, fileToOpen)
      } else {
        useUiStore.getState().openQuickOpenFile(sid)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-surface-2">
      {/* 顶栏工具条 */}
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line-subtle bg-surface-2 px-4 py-2">
        <div className="flex items-center gap-2.5">
          <h2 className="text-md font-semibold text-foreground">服务监控</h2>
          <span className="text-base text-subtle-foreground tabular-nums">{services.length}</span>
          {abnormalCount > 0 && (
            <StatusBadge dot tone="danger">
              异常 {abnormalCount}
            </StatusBadge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground select-none">
            <Switch size="sm" checked={autoProbe} onCheckedChange={setAutoProbe} />
            <span>定时巡检</span>
          </label>

          <Button
            size="md"
            variant="secondary"
            disabled={probing || services.length === 0}
            onClick={() => void probeOnce(filtered.map((s) => s.id))}
          >
            <RefreshCw className={cn('size-4', probing && 'animate-spin')} />
            <span>刷新探测</span>
          </Button>

          <Button
            size="md"
            variant="secondary"
            onClick={() => {
              setEditInitial(filterHostId ? { hostId: filterHostId } : null)
              setEditOpen(true)
            }}
          >
            <Plus className="size-4" />
            <span>挂载服务</span>
          </Button>

          <Button size="md" onClick={() => setDiscoveryOpen(true)}>
            <Radar className="size-4" />
            <span>识别服务</span>
          </Button>
        </div>
      </header>

      {/* 筛选栏 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line-subtle bg-surface-2 px-4 py-2">
        <Select
          value={filterHostId || 'all'}
          onValueChange={(v) => setFilterHostId(v === 'all' ? '' : v)}
        >
          <SelectTrigger className="w-48">
            <SelectValue placeholder="全部主机" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部 SSH 主机</SelectItem>
            {hosts.map((h) => (
              <SelectItem key={h.id} value={h.id}>
                {h.name} ({h.host})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={typeFilter} onValueChange={setTypeFilter}>
          <SelectTrigger className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部类型</SelectItem>
            {APP_TYPE_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="relative min-w-44 max-w-72 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索服务名、端口、目录或地址"
            className="pl-8"
          />
        </div>

        <label className="ml-auto inline-flex cursor-pointer items-center gap-1.5 text-sm text-muted-foreground select-none">
          <Switch size="sm" checked={onlyAbnormal} onCheckedChange={setOnlyAbnormal} />
          <span>仅看异常</span>
        </label>
      </div>

      {/* 数据表（不透明粘性操作列，防止横向滚动透底重影） */}
      <div className="@container min-h-0 flex-1 overflow-auto bg-surface-2">
        {filtered.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            {services.length > 0 && hasActiveFilters ? (
              <EmptyState
                icon={Search}
                title="没有符合筛选条件的服务"
                action={
                  <Button size="md" variant="secondary" onClick={resetFilters}>
                    <span>重置筛选</span>
                  </Button>
                }
              />
            ) : !hasLoaded && services.length === 0 ? (
              <div className="flex h-48 w-full items-center justify-center">
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
              </div>
            ) : (
              <EmptyState
                icon={Server}
                title="暂无已挂载服务"
                action={
                  <>
                    <Button size="md" onClick={() => setDiscoveryOpen(true)}>
                      <Radar className="size-4" />
                      <span>识别服务</span>
                    </Button>
                    <Button
                      size="md"
                      variant="secondary"
                      onClick={() => {
                        setEditInitial(null)
                        setEditOpen(true)
                      }}
                    >
                      <Plus className="size-4" />
                      <span>挂载服务</span>
                    </Button>
                  </>
                }
              />
            )}
          </div>
        ) : (
          <table className="w-full min-w-[960px] table-fixed border-collapse text-center">
            <colgroup>
              <col className="w-[144px]" />
              <col />
              <col className="w-[144px]" />
              <col className="w-[172px]" />
              <col className="w-[96px]" />
              <col className="w-[164px]" />
              <col className="hidden w-[176px] @[1020px]:table-column" />
              <col className="w-[152px]" />
            </colgroup>
            <thead className="sticky top-0 z-20 border-b border-line-subtle bg-surface-2 text-sm font-medium text-muted-foreground">
              <tr className="h-8">
                <th className="px-3 text-center font-medium whitespace-nowrap">状态</th>
                <th className="px-3 text-left font-medium whitespace-nowrap">服务</th>
                <th className="px-3 text-left font-medium whitespace-nowrap">主机</th>
                <th className="px-3 text-center font-medium whitespace-nowrap">内存 / CPU</th>
                <th className="px-3 text-center font-medium whitespace-nowrap">端口</th>
                <th className="px-3 text-left font-medium whitespace-nowrap">访问入口</th>
                <th className="hidden px-3 text-left font-medium whitespace-nowrap @[1020px]:table-cell">
                  部署目录
                </th>
                <th className="sticky right-0 z-30 bg-surface-2 px-3 text-center font-medium whitespace-nowrap">
                  操作
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle">
              {filtered.map((svc) => {
                const host = hostMap[svc.hostId]
                const probe = probes[svc.id]
                const pMeta = processStatusMeta(probe)
                const hMeta = healthStatusMeta(probe)
                const badge = appTypeBadge(svc.appType)
                const frontUrl = resolveFrontendUrl(svc, host?.host)
                const displayPorts =
                  probe && probe.activePorts.length > 0 ? probe.activePorts : svc.backendPorts
                const subMetaText = `${probe?.pid ? `PID ${probe.pid}` : svc.matchPattern}${probe?.uptimeSeconds != null ? ` / 运行 ${fmtUptime(probe.uptimeSeconds)}` : ''}`
                const hostAddrText = host ? `${host.host}:${host.port}` : svc.hostId

                return (
                  <tr
                    key={svc.id}
                    className="group h-12 bg-surface-2 transition-colors hover:bg-hover"
                  >
                    <td className="px-3 text-center align-middle whitespace-nowrap">
                      <div className="inline-flex items-center justify-center gap-1.5 text-base whitespace-nowrap">
                        <span className={cn('size-1.5 shrink-0 rounded-full', pMeta.dotCls)} />
                        <span className={cn('font-medium', pMeta.textCls)}>{pMeta.label}</span>
                        {hMeta && <StatusBadge tone={hMeta.tone}>{hMeta.label}</StatusBadge>}
                      </div>
                      {probe?.error && (
                        <div
                          title={probe.error}
                          className="mx-auto mt-0.5 max-w-32 truncate text-xs text-danger"
                        >
                          {probe.error}
                        </div>
                      )}
                    </td>

                    <td className="px-3 text-left align-middle">
                      <div className="flex min-w-0 items-center justify-start gap-1.5">
                        <button
                          type="button"
                          onClick={() => void saveService({ ...svc, favorite: !svc.favorite })}
                          title={svc.favorite ? '取消收藏' : '收藏置顶'}
                          aria-label={svc.favorite ? '取消收藏' : '收藏置顶'}
                          className={cn(
                            'inline-flex size-5 shrink-0 items-center justify-center rounded-sm transition-[color,background-color] duration-150 hover:bg-hover',
                            svc.favorite
                              ? 'text-warning'
                              : 'text-subtle-foreground hover:text-warning'
                          )}
                        >
                          <Star className={cn('size-3.5', svc.favorite && 'fill-current')} />
                        </button>
                        <span
                          className={cn(
                            'inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-xs font-medium whitespace-nowrap',
                            badge.cls
                          )}
                        >
                          <span className={cn('size-1.5 rounded-full', badge.dotCls)} />
                          <span>{badge.label}</span>
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate text-base font-medium text-foreground"
                          title={svc.name}
                        >
                          {svc.name}
                        </span>
                      </div>
                      <div
                        className="mt-0.5 truncate pl-6 text-sm text-muted-foreground tabular-nums"
                        title={subMetaText}
                      >
                        {subMetaText}
                      </div>
                    </td>

                    <td className="px-3 text-left align-middle">
                      <div className="flex min-w-0 items-center justify-start gap-1.5">
                        <span
                          className="min-w-0 truncate text-base text-foreground"
                          title={host?.name ?? '未知主机'}
                        >
                          {host?.name ?? '未知主机'}
                        </span>
                        {host?.isProduction && <StatusBadge tone="danger">生产</StatusBadge>}
                      </div>
                      <div
                        className="truncate font-mono text-sm text-muted-foreground tabular-nums"
                        title={hostAddrText}
                      >
                        {hostAddrText}
                      </div>
                    </td>

                    <td className="px-3 text-center align-middle whitespace-nowrap tabular-nums">
                      <div className="inline-flex items-center justify-center gap-1.5 text-sm whitespace-nowrap">
                        <span className="font-medium text-foreground">{fmtMemBytes(probe?.memBytes)}</span>
                        {(probe?.memPercent != null || probe?.cpuPercent != null) && (
                          <span className="text-muted-foreground">
                            {probe?.memPercent != null ? `${probe.memPercent.toFixed(1)}%` : ''}
                            {probe?.memPercent != null && probe?.cpuPercent != null ? ' · ' : ''}
                            {probe?.cpuPercent != null ? `CPU ${probe.cpuPercent.toFixed(1)}%` : ''}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className="px-3 text-center align-middle">
                      {displayPorts.length > 0 ? (
                        <div className="flex flex-wrap justify-center gap-1">
                          {displayPorts.map((p) => (
                            <StatusBadge key={p} tone="neutral" mono>
                              :{p}
                            </StatusBadge>
                          ))}
                        </div>
                      ) : (
                        <span className="text-sm text-subtle-foreground">—</span>
                      )}
                    </td>

                    <td className="px-3 text-left align-middle">
                      {frontUrl ? (
                        <div className="relative flex min-w-0 items-center justify-start pr-5">
                          <button
                            type="button"
                            onClick={() => handleOpenFrontend(frontUrl)}
                            className="min-w-0 truncate text-left font-mono text-sm text-brand hover:underline"
                            title={frontUrl}
                          >
                            {frontUrl}
                          </button>
                          <button
                            type="button"
                            title="复制访问地址"
                            aria-label="复制访问地址"
                            onClick={() => {
                              void copyTextCrossPlatform(frontUrl).then((ok) => {
                                if (ok) toast.success('已复制访问地址')
                              })
                            }}
                            className="absolute top-1/2 right-0 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-sm bg-surface-2/90 text-muted-foreground opacity-0 backdrop-blur-xs transition-opacity hover:bg-hover hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                          >
                            <Copy className="size-3" />
                          </button>
                        </div>
                      ) : svc.frontendPort > 0 ? (
                        <div className="text-left">
                          <StatusBadge tone="neutral" mono>
                            :{svc.frontendPort}
                          </StatusBadge>
                        </div>
                      ) : (
                        <div className="text-left text-sm text-subtle-foreground">—</div>
                      )}
                    </td>

                    <td className="hidden px-3 text-left align-middle @[1020px]:table-cell">
                      {svc.workDir ? (
                        <div
                          className="truncate font-mono text-sm text-foreground"
                          title={svc.workDir}
                        >
                          {svc.workDir}
                        </div>
                      ) : (
                        <div className="text-left text-sm text-subtle-foreground">—</div>
                      )}
                      {svc.note && (
                        <div className="truncate text-xs text-muted-foreground" title={svc.note}>
                          {svc.note}
                        </div>
                      )}
                    </td>

                    {/* 不透明粘性列：悬停改用与整行一致的实色变量，消除浅色模式发白断层 */}
                    <td className="sticky right-0 z-10 bg-surface-2 px-3 text-center align-middle whitespace-nowrap transition-colors group-hover:bg-[var(--row-hover-solid)]">
                      <div className="inline-flex items-center justify-center gap-0.5">
                        {(svc.frontendPort > 0 ||
                          displayPorts.length > 0) && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label="一键 SSH 隧道直达内网服务"
                                onClick={() => void handleQuickTunnelService(svc)}
                              >
                                <Zap className="size-3.5 text-brand" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>一键 SSH 隧道直达内网服务</TooltipContent>
                          </Tooltip>
                        )}
                        {frontUrl && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label="打开前台页面"
                                onClick={() => handleOpenFrontend(frontUrl)}
                              >
                                <ExternalLink className="size-3.5" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>打开前台页面</TooltipContent>
                          </Tooltip>
                        )}

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label="定位服务目录"
                              onClick={() => void handleJumpDir(svc, 'files')}
                            >
                              <FolderOpen className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>定位服务目录</TooltipContent>
                        </Tooltip>

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label="查看实时日志"
                              onClick={() => void handleJumpDir(svc, 'tail')}
                            >
                              <Terminal className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>查看实时日志</TooltipContent>
                        </Tooltip>

                        <DropdownMenu openOnHover>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon-sm" aria-label="更多操作">
                              <MoreHorizontal className="size-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-48">
                            {svc.workDir && (
                              <DropdownMenuItem
                                onSelect={() => void handleOpenServiceFile(svc)}
                              >
                                <FileCode2 className="size-3.5" />
                                <span>快速打开配置文件</span>
                              </DropdownMenuItem>
                            )}
                            {svc.logPath && isLikelyFilePath(svc.logPath) && (
                              <DropdownMenuItem
                                onSelect={() => void handleOpenServiceFile(svc, svc.logPath)}
                              >
                                <FileCode2 className="size-3.5" />
                                <span>在线查看日志文件</span>
                              </DropdownMenuItem>
                            )}
                            {(svc.workDir || svc.logPath) && (
                              <DropdownMenuItem
                                onSelect={() => void handleJumpDir(svc, 'terminal')}
                              >
                                <Terminal className="size-3.5" />
                                <span>终端进入服务目录</span>
                              </DropdownMenuItem>
                            )}
                            {svc.workDir && (
                              <DropdownMenuItem
                                onSelect={() => {
                                  void copyTextCrossPlatform(svc.workDir).then((ok) => {
                                    if (ok) toast.success('已复制部署目录')
                                  })
                                }}
                              >
                                <Copy className="size-3.5" />
                                <span>复制部署目录</span>
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              onSelect={() => void handleLaunchRemoteDesktop(svc, 'rdp')}
                            >
                              <ExternalLink className="size-3.5" />
                              <span>隧道启动原生 RDP (3389)</span>
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() => void handleLaunchRemoteDesktop(svc, 'vnc')}
                            >
                              <ExternalLink className="size-3.5" />
                              <span>隧道启动原生 VNC (5900)</span>
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              onSelect={() => {
                                setEditInitial(svc)
                                setEditOpen(true)
                              }}
                            >
                              <Pencil className="size-3.5" />
                              <span>编辑服务配置</span>
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => setDeleteTarget(svc)}
                            >
                              <Trash2 className="size-3.5" />
                              <span>取消挂载</span>
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      <ServiceDiscoveryDialog
        open={discoveryOpen}
        defaultHostId={filterHostId}
        onOpenChange={setDiscoveryOpen}
        onPickToMount={(draft) => {
          setDiscoveryOpen(false)
          setEditInitial(draft)
          setEditOpen(true)
        }}
      />

      <ServiceEditDialog
        open={editOpen}
        initial={editInitial}
        onOpenChange={setEditOpen}
        onSaved={(saved) => void probeOnce([saved.id])}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
        tone="danger"
        title="取消挂载服务"
        description={
          deleteTarget
            ? `仅移除「${deleteTarget.name}」监控记录，不影响远端进程。`
            : undefined
        }
        confirmText="确认移除"
        onConfirm={() => {
          if (!deleteTarget) return
          void deleteService(deleteTarget.id)
            .then(() => toast.success('已移除服务监控'))
            .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
            .finally(() => setDeleteTarget(null))
        }}
      >
        {deleteTarget &&
          (() => {
            const targetHost = hostMap[deleteTarget.hostId]
            if (!targetHost) return null
            return (
              <div
                className={cn(
                  'flex items-center justify-between gap-2 rounded-md px-3 py-2 text-sm',
                  targetHost.isProduction
                    ? 'bg-[var(--status-danger-bg)] text-danger'
                    : 'bg-group text-muted-foreground'
                )}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium text-foreground">{targetHost.name}</span>
                  {targetHost.isProduction && <StatusBadge tone="danger">生产</StatusBadge>}
                </div>
                <span className="shrink-0 font-mono text-xs tabular-nums">
                  {targetHost.host}:{targetHost.port}
                </span>
              </div>
            )
          })()}
      </ConfirmDialog>
    </div>
  )
}

export default ServiceMonitorView
