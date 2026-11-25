import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Copy,
  ExternalLink,
  FolderOpen,
  Pencil,
  Plus,
  Radar,
  RefreshCw,
  Search,
  Server,
  Star,
  Terminal,
  Trash2
} from 'lucide-react'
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
import type { MountedService } from '@/types/arcssh'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

function shellQuote(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`
}

export function ServiceMonitorView() {
  const hosts = useHostsStore((s) => s.hosts)
  const {
    services,
    probes,
    loading,
    probing,
    filterHostId,
    setFilterHostId,
    refreshServices,
    saveService,
    deleteService,
    probeOnce,
    syncProbingLoop
  } = useServicesStore()
  const openSessionAtPath = useSessionsStore((s) => s.openSessionAtPath)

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
          if (autoProbe) void syncProbingLoop(ids, 10000)
        }
      })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    return () => {
      void syncProbingLoop([])
    }
  }, [])

  useEffect(() => {
    const ids = services.map((s) => s.id)
    if (autoProbe && ids.length > 0) {
      void syncProbingLoop(ids, 10000).catch(() => {})
    } else {
      void syncProbingLoop([]).catch(() => {})
    }
  }, [autoProbe, services.length])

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
          const healthyOk = !probe || (probe.processStatus === 'running' && probe.healthStatus !== 'unhealthy')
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

  const stats = useMemo(() => {
    let running = 0
    let stopped = 0
    let abnormal = 0
    for (const svc of services) {
      const p = probes[svc.id]
      if (!p) continue
      if (p.processStatus === 'running' && p.healthStatus !== 'unhealthy') running++
      else if (p.processStatus === 'stopped') stopped++
      else abnormal++
    }
    return { total: services.length, running, stopped, abnormal }
  }, [services, probes])

  const handleOpenFrontend = (url: string) => {
    if (!url) return
    if (!/^https?:\/\//i.test(url)) {
      toast.warning('仅支持打开 HTTP 或 HTTPS 前台地址')
      return
    }
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  const handleJumpDir = async (svc: MountedService, autoTail: boolean) => {
    if (!svc.workDir && !svc.logPath) {
      toast.warning('该服务未配置部署目录或日志路径')
      return
    }
    try {
      let cmd: string | undefined
      if (autoTail) {
        if (svc.logPath) {
          const quoted = shellQuote(svc.logPath)
          cmd = `if [ -d ${quoted} ]; then ls -lt ${quoted} | head -n 20; else tail -n 100 -f ${quoted}; fi\n`
        } else if (svc.workDir) {
          cmd = `cd ${shellQuote(svc.workDir)} && ls -lt\n`
        }
      }
      await openSessionAtPath(svc.hostId, svc.workDir || '/', cmd)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      {/* Header & Summary */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b bg-card/70 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-3">
          <div>
            <h2 className="text-sm font-semibold">服务监控与端口台账</h2>
            <p className="text-[11px] text-muted-foreground">
              无需长期挂起交互终端，定时采样监听端口、内存占用来定位主机异常与前后台入口
            </p>
          </div>

          <div className="flex items-center gap-2 text-xs tabular-nums">
            <Badge variant="outline" className="h-6 px-2">
              总计 {stats.total}
            </Badge>
            <Badge
              variant="outline"
              className="h-6 border-emerald-500/40 bg-emerald-500/10 px-2 text-emerald-700 dark:text-emerald-300"
            >
              运行 {stats.running}
            </Badge>
            {stats.stopped > 0 && (
              <Badge
                variant="outline"
                className="h-6 border-destructive/50 bg-destructive/15 px-2 text-destructive"
              >
                停止 {stats.stopped}
              </Badge>
            )}
            {stats.abnormal > 0 && (
              <Badge
                variant="outline"
                className="h-6 border-amber-500/40 bg-amber-500/10 px-2 text-amber-700 dark:text-amber-300"
              >
                异常或未知 {stats.abnormal}
              </Badge>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 rounded-md border bg-background px-2.5 py-1 text-xs cursor-pointer">
            <Switch size="sm" checked={autoProbe} onCheckedChange={setAutoProbe} />
            <span>免连接巡检</span>
          </label>

          <Button
            size="sm"
            variant="outline"
            disabled={probing || services.length === 0}
            onClick={() => void probeOnce(filtered.map((s) => s.id))}
          >
            <RefreshCw className={cn('size-3.5', probing && 'animate-spin')} />
            <span>立即探测</span>
          </Button>

          <Button size="sm" onClick={() => setDiscoveryOpen(true)}>
            <Radar className="size-3.5" />
            <span>一键识别服务</span>
          </Button>

          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setEditInitial(filterHostId ? { hostId: filterHostId } : null)
              setEditOpen(true)
            }}
          >
            <Plus className="size-3.5" />
            <span>手动挂载</span>
          </Button>
        </div>
      </header>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 border-b bg-card/30 px-4 py-2">
        <Select
          value={filterHostId || 'all'}
          onValueChange={(v) => setFilterHostId(v === 'all' ? '' : v)}
        >
          <SelectTrigger className="h-7 w-52 text-xs">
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
          <SelectTrigger className="h-7 w-36 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部应用类型</SelectItem>
            {APP_TYPE_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="relative flex-1 min-w-48 max-w-80">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索服务名、端口、目录、访问地址..."
            className="h-7 pl-8 text-xs"
          />
        </div>

        <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer ml-auto">
          <Switch size="sm" checked={onlyAbnormal} onCheckedChange={setOnlyAbnormal} />
          <span>仅看异常或停止</span>
        </label>
      </div>

      {/* Table */}
      <div className="flex-1 overflow-auto">
        {filtered.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
            <Server className="size-10 opacity-30" />
            <p className="text-sm">
              {loading
                ? '正在加载已挂载服务...'
                : '尚未挂载任何服务，点击“一键识别服务”自动扫描并收藏到此处'}
            </p>
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => setDiscoveryOpen(true)}>
                <Radar className="size-4" />
                一键识别服务
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setEditInitial(null)
                  setEditOpen(true)
                }}
              >
                <Plus className="size-4" />
                手动挂载
              </Button>
            </div>
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b bg-card/95 backdrop-blur-xs text-[11.5px] font-medium text-muted-foreground">
              <tr className="h-8">
                <th className="w-8 px-2" />
                <th className="w-28 px-2.5">状态</th>
                <th className="min-w-44 px-2.5">服务名称 / 类型</th>
                <th className="w-40 px-2.5">所属 SSH</th>
                <th className="w-36 px-2.5">内存 / CPU</th>
                <th className="w-28 px-2.5">后台端口</th>
                <th className="min-w-48 px-2.5">前台端口 / 访问地址</th>
                <th className="min-w-48 px-2.5">部署位置</th>
                <th className="sticky right-0 w-48 bg-card/95 px-2.5 text-right">快捷操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {filtered.map((svc) => {
                const host = hostMap[svc.hostId]
                const probe = probes[svc.id]
                const pMeta = processStatusMeta(probe)
                const hMeta = healthStatusMeta(probe)
                const badge = appTypeBadge(svc.appType)
                const frontUrl = resolveFrontendUrl(svc, host?.host)
                const displayPorts =
                  probe && probe.activePorts.length > 0 ? probe.activePorts : svc.backendPorts

                return (
                  <tr key={svc.id} className="group h-12 hover:bg-accent/35 transition-colors">
                    <td className="px-2 text-center">
                      <button
                        type="button"
                        onClick={() => void saveService({ ...svc, favorite: !svc.favorite })}
                        title={svc.favorite ? '取消置顶收藏' : '置顶收藏'}
                        className="rounded p-1 text-muted-foreground hover:text-amber-400"
                      >
                        <Star
                          className={cn(
                            'size-3.5',
                            svc.favorite && 'fill-amber-400 text-amber-400'
                          )}
                        />
                      </button>
                    </td>

                    <td className="px-2.5">
                      <div className="flex items-center gap-1.5">
                        <span className={cn('size-2 rounded-full', pMeta.dotCls)} />
                        <span className={cn('font-medium', pMeta.textCls)}>{pMeta.label}</span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-1">
                        {hMeta && (
                          <Badge variant="outline" className={cn('h-4 px-1 text-[10px]', hMeta.cls)}>
                            {hMeta.label}
                          </Badge>
                        )}
                        {probe?.error && (
                          <span
                            title={probe.error}
                            className="max-w-28 truncate text-[10.5px] text-destructive"
                          >
                            {probe.error}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className="px-2.5">
                      <div className="flex items-center gap-1.5">
                        <Badge variant="outline" className={cn('h-4 px-1 text-[10px]', badge.cls)}>
                          {badge.label}
                        </Badge>
                        <span className="font-medium text-foreground truncate max-w-44">
                          {svc.name}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[10.5px] text-muted-foreground tabular-nums">
                        {probe?.pid ? `PID ${probe.pid}` : `规则 ${svc.matchPattern}`}
                        {probe?.uptimeSeconds != null && ` 运行 ${fmtUptime(probe.uptimeSeconds)}`}
                      </div>
                    </td>

                    <td className="px-2.5">
                      <div className="font-medium truncate max-w-36">
                        {host?.name ?? '未知主机'}
                      </div>
                      <div className="font-mono text-[10.5px] text-muted-foreground">
                        {host ? `${host.host}:${host.port}` : svc.hostId}
                      </div>
                    </td>

                    <td className="px-2.5 tabular-nums">
                      <div className="font-medium text-foreground">
                        {fmtMemBytes(probe?.memBytes)}
                      </div>
                      <div className="text-[10.5px] text-muted-foreground">
                        {probe?.memPercent != null ? `内存 ${probe.memPercent.toFixed(1)}%` : '--'}
                        {probe?.cpuPercent != null ? ` CPU ${probe.cpuPercent.toFixed(1)}%` : ''}
                      </div>
                    </td>

                    <td className="px-2.5 font-mono tabular-nums">
                      {displayPorts.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {displayPorts.map((p) => (
                            <span
                              key={p}
                              className="rounded bg-secondary px-1.5 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-300"
                            >
                              :{p}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-muted-foreground">--</span>
                      )}
                    </td>

                    <td className="px-2.5">
                      {frontUrl ? (
                        <div className="flex items-center gap-1">
                          {svc.frontendPort > 0 && (
                            <Badge variant="secondary" className="h-4 px-1 font-mono text-[10px]">
                              :{svc.frontendPort}
                            </Badge>
                          )}
                          <button
                            type="button"
                            onClick={() => handleOpenFrontend(frontUrl)}
                            className="truncate max-w-40 font-mono text-[11px] text-sky-600 dark:text-sky-400 hover:underline text-left"
                            title={frontUrl}
                          >
                            {frontUrl}
                          </button>
                          <button
                            type="button"
                            title="复制访问地址"
                            onClick={() => {
                              void navigator.clipboard.writeText(frontUrl)
                              toast.success('已复制访问地址')
                            }}
                            className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                          >
                            <Copy className="size-3" />
                          </button>
                        </div>
                      ) : svc.frontendPort > 0 ? (
                        <Badge variant="secondary" className="font-mono text-[11px]">
                          :{svc.frontendPort}
                        </Badge>
                      ) : (
                        <span className="text-muted-foreground">未配置前台入口</span>
                      )}
                    </td>

                    <td className="px-2.5 max-w-52">
                      {svc.workDir ? (
                        <div
                          className="truncate font-mono text-[11px] text-foreground/85"
                          title={svc.workDir}
                        >
                          {svc.workDir}
                        </div>
                      ) : (
                        <span className="text-muted-foreground">--</span>
                      )}
                      {svc.note && (
                        <div
                          className="truncate text-[10.5px] text-muted-foreground"
                          title={svc.note}
                        >
                          {svc.note}
                        </div>
                      )}
                    </td>

                    <td className="sticky right-0 bg-background/95 group-hover:bg-accent/35 px-2.5 text-right">
                      <div className="inline-flex items-center gap-1">
                        {frontUrl && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                onClick={() => handleOpenFrontend(frontUrl)}
                              >
                                <ExternalLink className="size-3.5 text-sky-600 dark:text-sky-400" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>打开前台页面</TooltipContent>
                          </Tooltip>
                        )}

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              onClick={() => void handleJumpDir(svc, false)}
                            >
                              <FolderOpen className="size-3.5 text-amber-600 dark:text-amber-400" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>定位服务目录</TooltipContent>
                        </Tooltip>

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              onClick={() => void handleJumpDir(svc, true)}
                            >
                              <Terminal className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>打开终端查看实时日志</TooltipContent>
                        </Tooltip>

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              onClick={() => {
                                setEditInitial(svc)
                                setEditOpen(true)
                              }}
                            >
                              <Pencil className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>编辑服务配置</TooltipContent>
                        </Tooltip>

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              className="text-destructive/80 hover:text-destructive"
                              onClick={() => setDeleteTarget(svc)}
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>取消挂载</TooltipContent>
                        </Tooltip>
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

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>取消挂载服务</AlertDialogTitle>
            <AlertDialogDescription>
              确定将「{deleteTarget?.name}」从监控台账中移除吗？这不会影响远端服务器上的运行进程。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!deleteTarget) return
                void deleteService(deleteTarget.id)
                  .then(() => toast.success('已移除服务监控'))
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                  .finally(() => setDeleteTarget(null))
              }}
            >
              移除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
