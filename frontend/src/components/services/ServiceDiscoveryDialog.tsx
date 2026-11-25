import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, CheckCircle2, Loader2, Pin, Radar, Search } from 'lucide-react'
import { appTypeBadge, fmtMemBytes } from '@/components/services/serviceMeta'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import type { DiscoveredService, MountedService } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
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
import { cn } from '@/lib/utils'

interface ServiceDiscoveryDialogProps {
  open: boolean
  defaultHostId?: string
  onOpenChange: (open: boolean) => void
  onPickToMount: (draft: Partial<MountedService>) => void
}

/**
 * 一键扫描目标主机监听端口与服务实例弹窗（固定高度防止表格跳动）
 */
export function ServiceDiscoveryDialog({
  open,
  defaultHostId,
  onOpenChange,
  onPickToMount
}: ServiceDiscoveryDialogProps) {
  const hosts = useHostsStore((s) => s.hosts)
  const { services: mounted, discovering, discoveryResult, discoverHost } = useServicesStore()

  const [hostId, setHostId] = useState('')
  const [filterText, setFilterText] = useState('')
  const [scanError, setScanError] = useState('')

  useEffect(() => {
    if (!open) return
    const initialHost = defaultHostId || hosts[0]?.id || ''
    setHostId(initialHost)
    setScanError('')
    if (initialHost) {
      void runScan(initialHost)
    }
  }, [open, defaultHostId])

  const runScan = async (targetId: string) => {
    if (!targetId) return
    setScanError('')
    try {
      await discoverHost(targetId)
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err))
    }
  }

  const rows = useMemo(() => {
    if (!discoveryResult || discoveryResult.hostId !== hostId) return []
    const q = filterText.trim().toLowerCase()
    if (!q) return discoveryResult.services ?? []
    return (discoveryResult.services ?? []).filter((item) => {
      const ports = (item.listeners ?? []).map((l) => String(l.port)).join(' ')
      return (
        item.name.toLowerCase().includes(q) ||
        item.appType.toLowerCase().includes(q) ||
        item.cmdline.toLowerCase().includes(q) ||
        (item.workDir ?? '').toLowerCase().includes(q) ||
        ports.includes(q)
      )
    })
  }, [discoveryResult, hostId, filterText])

  const isAlreadyMounted = (svc: DiscoveredService): boolean => {
    const ports = new Set((svc.listeners ?? []).map((l) => l.port))
    return mounted.some((m) => {
      if (m.hostId !== hostId) return false
      if (m.matchMode === 'listen_port' && ports.has(Number(m.matchPattern))) return true
      if (m.matchMode === 'exe_exact' && svc.execPath && m.matchPattern === svc.execPath) return true
      return false
    })
  }

  const handleMount = (svc: DiscoveredService) => {
    const ports = Array.from(new Set((svc.listeners ?? []).map((l) => l.port).filter((p) => p > 0)))
    const primaryPort = svc.javaPort || ports[0] || 0
    const matchMode =
      primaryPort > 0 ? 'listen_port' : svc.execPath ? 'exe_exact' : 'cmdline_contains'
    const matchPattern =
      primaryPort > 0
        ? String(primaryPort)
        : svc.execPath || svc.javaJar || svc.javaAppName || svc.name
    const targetHost = hosts.find((h) => h.id === hostId)
    const suggestedUrl =
      primaryPort > 0 && targetHost ? `http://${targetHost.host}:${primaryPort}` : ''

    onPickToMount({
      hostId,
      name: svc.javaAppName || svc.name,
      appType: svc.appType || 'other',
      matchMode,
      matchPattern,
      backendPorts: ports,
      frontendPort: primaryPort,
      frontendUrl: suggestedUrl,
      workDir: svc.workDir ?? '',
      logPath: svc.workDir ? `${svc.workDir.replace(/\/+$/, '')}/logs` : '',
      healthUrl: '',
      note: svc.javaXmx ? `JVM -Xmx${svc.javaXmx}` : ''
    })
  }

  return (
    <AppModal
      open={open}
      onOpenChange={onOpenChange}
      title="一键扫描主机运行服务"
      description="免终端探测监听端口、Java 启动参数、部署目录与实时内存"
      icon={<Radar className="size-4" />}
      size="xl"
      height="lg"
      bodyPadding="none"
      bodyScrollable={false}
      footerLeft={
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {discoveryResult && discoveryResult.hostId === hostId
            ? `共识别 ${discoveryResult.services?.length ?? 0} 个运行实例，当前匹配 ${rows.length} 条`
            : '选择目标 SSH 主机后开始免终端服务采样'}
        </span>
      }
      footerRight={
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          关闭
        </Button>
      }
    >
      {/* Top Pinned Scan Controls */}
      <div className="shrink-0 space-y-2.5 border-b border-border/80 bg-card/45 px-5 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={hostId} onValueChange={setHostId}>
            <SelectTrigger className="w-64">
              <SelectValue placeholder="选择目标 SSH 主机" />
            </SelectTrigger>
            <SelectContent>
              {hosts.map((h) => (
                <SelectItem key={h.id} value={h.id}>
                  {h.name} ({h.host}:{h.port})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            disabled={!hostId || discovering}
            onClick={() => void runScan(hostId)}
          >
            {discovering ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Radar className="size-3.5" />
            )}
            <span>{discovering ? '扫描中' : '扫描监听服务'}</span>
          </Button>

          <div className="relative flex-1 min-w-44">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="过滤端口、应用名称、Java Jar、目录..."
              className="pl-8"
            />
          </div>
        </div>

        {scanError && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3 py-2 text-xs text-[var(--status-danger-fg)]">
            <span className="truncate">{scanError}</span>
            <Button size="xs" variant="outline" onClick={() => void runScan(hostId)}>
              重试
            </Button>
          </div>
        )}

        {discoveryResult &&
          discoveryResult.hostId === hostId &&
          (discoveryResult.warnings ?? []).length > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-[11px] text-[var(--status-warning-fg)]">
              <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                {discoveryResult.warnings.map((w, i) => (
                  <div key={i}>{w}</div>
                ))}
              </div>
            </div>
          )}
      </div>

      {/* Fixed-Flex Table Viewport */}
      <div className="min-h-0 flex-1 overflow-auto">
        {discovering && rows.length === 0 ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            <span>正在免终端采样目标主机监听端口与进程详情...</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              icon={Radar}
              title="尚未显示扫描结果"
              description="点击“扫描监听服务”拉取目标主机上的 Java、Redis、达梦、Nginx 等运行实例"
            />
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-border/80 bg-card text-[11px] font-medium text-muted-foreground">
              <tr className="h-8.5">
                <th className="w-20 px-4">类型</th>
                <th className="min-w-40 px-2.5">服务名称 / PID</th>
                <th className="w-32 px-2.5">监听端口</th>
                <th className="w-24 px-2.5">内存占用</th>
                <th className="min-w-52 px-2.5">位置与启动参数</th>
                <th className="w-28 px-4 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {rows.map((svc, idx) => {
                const badge = appTypeBadge(svc.appType)
                const already = isAlreadyMounted(svc)
                return (
                  <tr key={`${svc.pid ?? 'nopid'}-${idx}`} className="hover:bg-accent/35">
                    <td className="px-4 py-2.5 align-top">
                      <Badge variant="outline" className={cn('text-[10px]', badge.cls)}>
                        {badge.label}
                      </Badge>
                    </td>
                    <td className="px-2.5 py-2.5 align-top">
                      <div className="font-medium text-foreground">
                        {svc.javaAppName || svc.name}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
                        <span>{svc.pid != null ? `PID ${svc.pid}` : 'PID 受限'}</span>
                        {svc.user && <span>{svc.user}</span>}
                        {svc.javaXmx && <StatusBadge tone="neutral">Xmx {svc.javaXmx}</StatusBadge>}
                      </div>
                    </td>
                    <td className="px-2.5 py-2.5 align-top font-mono text-[11px] tabular-nums">
                      <div className="flex flex-wrap gap-1">
                        {(svc.listeners ?? []).map((l, i) => (
                          <StatusBadge key={i} tone="success" mono title={`${l.addr}:${l.port}`}>
                            :{l.port}
                          </StatusBadge>
                        ))}
                      </div>
                    </td>
                    <td className="px-2.5 py-2.5 align-top tabular-nums">
                      <div>{fmtMemBytes(svc.memBytes)}</div>
                      {svc.memPercent != null && (
                        <div className="text-[11px] text-muted-foreground">
                          {svc.memPercent.toFixed(1)}%
                        </div>
                      )}
                    </td>
                    <td className="px-2.5 py-2.5 align-top max-w-72">
                      {svc.workDir && (
                        <div className="truncate font-mono text-[11px] text-foreground/90" title={svc.workDir}>
                          {svc.workDir}
                        </div>
                      )}
                      <div className="truncate font-mono text-[10.5px] text-muted-foreground" title={svc.cmdline}>
                        {svc.cmdline || svc.execPath || '--'}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 align-top text-right">
                      {already ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            toast.info('已存在匹配该端口或路径的挂载服务，可继续补充编辑')
                            handleMount(svc)
                          }}
                        >
                          <CheckCircle2 className="size-3 text-[var(--status-success-fg)]" />
                          <span>已挂载</span>
                        </Button>
                      ) : (
                        <Button size="xs" onClick={() => handleMount(svc)}>
                          <Pin className="size-3" />
                          <span>收藏挂载</span>
                        </Button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </AppModal>
  )
}
