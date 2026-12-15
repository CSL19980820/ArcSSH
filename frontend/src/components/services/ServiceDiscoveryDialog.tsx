import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { AlertTriangle, CheckCircle2, Loader2, Pin, Radar, Search } from '@/components/icons'
import { appTypeBadge, fmtMemBytes } from '@/components/services/serviceMeta'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import type { DiscoveredService, MountedService } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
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
 * 将后端服务发现返回的英文诊断告警转换为平实中文
 */
function formatDiscoveryWarning(raw: string): string {
  const text = raw.trim()
  const lower = text.toLowerCase()
  if (lower === 'listener pid unavailable' || lower.includes('listener pid unavailable')) {
    return '部分监听端口因当前 SSH 账号权限不足，未能读取进程 PID 与启动参数'
  }
  if (lower.includes('permission denied')) {
    return '当前账号权限受限，部分进程工作目录或命令行参数未能读取'
  }
  if (lower.includes('command not found')) {
    return '远端主机缺少端口探测命令（ss / netstat），扫描结果可能不完整'
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return '部分探测步骤超时，扫描结果可能不完整'
  }
  return text
}

/**
 * 扫描目标主机监听端口与服务实例弹窗
 */
export function ServiceDiscoveryDialog({
  open,
  defaultHostId,
  onOpenChange,
  onPickToMount
}: ServiceDiscoveryDialogProps) {
  const hosts = useHostsStore((s) => s.hosts)
  const { services: mounted, discovering, discoveryResult, discoverHost } = useServicesStore(
    useShallow((s) => ({
      services: s.services,
      discovering: s.discovering,
      discoveryResult: s.discoveryResult,
      discoverHost: s.discoverHost
    }))
  )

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
    const ports = Array.from(
      new Set((svc.listeners ?? []).map((l) => l.port).filter((p) => p > 0))
    )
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
      title="扫描主机运行服务"
      icon={<Radar className="size-4" />}
      size="xl"
      height="lg"
      bodyPadding="none"
      bodyScrollable={false}
      footerLeft={
        <span className="text-sm text-muted-foreground tabular-nums">
          {discoveryResult && discoveryResult.hostId === hostId
            ? `已识别 ${discoveryResult.services?.length ?? 0} 项，显示 ${rows.length} 项`
            : '选择主机开始扫描'}
        </span>
      }
      footerRight={
        <Button size="lg" variant="secondary" onClick={() => onOpenChange(false)}>
          关闭窗口
        </Button>
      }
    >
      <div className="shrink-0 space-y-2.5 border-b border-line-subtle bg-surface-2 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={hostId} onValueChange={setHostId}>
            <SelectTrigger className="w-60">
              <SelectValue placeholder="选择 SSH 主机" />
            </SelectTrigger>
            <SelectContent>
              {hosts.map((h) => (
                <SelectItem key={h.id} value={h.id}>
                  {h.name} ({h.host}:{h.port})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button size="md" disabled={!hostId || discovering} onClick={() => void runScan(hostId)}>
            {discovering ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Radar className="size-4" />
            )}
            <span>{discovering ? '扫描中' : '开始扫描'}</span>
          </Button>

          <div className="relative min-w-44 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="过滤端口、应用名称或目录"
              className="pl-8"
            />
          </div>
        </div>

        {scanError && (
          <div className="flex items-center justify-between gap-2 rounded-md bg-[var(--status-danger-bg)] px-3 py-2 text-sm text-danger">
            <span className="truncate">{scanError}</span>
            <Button size="sm" variant="secondary" onClick={() => void runScan(hostId)}>
              重试
            </Button>
          </div>
        )}

        {discoveryResult &&
          discoveryResult.hostId === hostId &&
          (discoveryResult.warnings ?? []).length > 0 && (
            <div className="flex items-start gap-2 rounded-md bg-[var(--status-warning-bg)] px-3 py-2 text-sm text-warning">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <div className="space-y-0.5">
                {discoveryResult.warnings.map((w, i) => (
                  <div key={i}>{formatDiscoveryWarning(w)}</div>
                ))}
              </div>
            </div>
          )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto bg-surface-2">
        {discovering && rows.length === 0 ? (
          <div className="flex h-full items-center justify-center gap-2 text-base text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-brand" />
            <span>正在扫描监听端口与进程...</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState icon={Radar} title="暂无扫描结果" />
          </div>
        ) : (
          <table className="w-full table-fixed border-collapse text-center">
            <colgroup>
              <col className="w-24" />
              <col className="w-56" />
              <col className="w-28" />
              <col className="w-32" />
              <col />
              <col className="w-28" />
            </colgroup>
            <thead className="sticky top-0 z-10 border-b border-line-subtle bg-surface-2 text-sm font-medium text-muted-foreground">
              <tr className="h-8">
                <th className="px-3 text-center font-medium whitespace-nowrap">类型</th>
                <th className="px-3 text-left font-medium whitespace-nowrap">服务 / PID</th>
                <th className="px-3 text-center font-medium whitespace-nowrap">监听端口</th>
                <th className="px-3 text-center font-medium whitespace-nowrap">内存</th>
                <th className="px-3 text-left font-medium whitespace-nowrap">路径与启动参数</th>
                <th className="px-3 text-center font-medium whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle">
              {rows.map((svc, idx) => {
                const badge = appTypeBadge(svc.appType)
                const already = isAlreadyMounted(svc)
                return (
                  <tr
                    key={`${svc.pid ?? 'nopid'}-${idx}`}
                    className="transition-colors hover:bg-hover"
                  >
                    <td className="px-3 py-2.5 text-center align-middle whitespace-nowrap">
                      <span
                        className={cn(
                          'inline-flex h-5 items-center gap-1 rounded-sm px-1.5 text-xs font-medium whitespace-nowrap',
                          badge.cls
                        )}
                      >
                        <span className={cn('size-1.5 rounded-full', badge.dotCls)} />
                        <span>{badge.label}</span>
                      </span>
                    </td>
                    <td className="px-3 py-2 text-left align-middle">
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <span
                          className="min-w-0 truncate text-base font-medium text-foreground"
                          title={svc.javaAppName || svc.name}
                        >
                          {svc.javaAppName || svc.name}
                        </span>
                        <div className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
                          <span className="whitespace-nowrap">
                            {svc.pid != null ? `PID ${svc.pid}` : 'PID 受限'}
                          </span>
                          {svc.user && <span className="max-w-14 truncate">· {svc.user}</span>}
                          {svc.javaXmx && (
                            <StatusBadge tone="neutral" className="whitespace-nowrap">
                              Xmx {svc.javaXmx}
                            </StatusBadge>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-2 text-center align-middle">
                      <div className="flex flex-wrap justify-center gap-1">
                        {(svc.listeners ?? []).map((l, i) => (
                          <StatusBadge key={i} tone="neutral" mono className="whitespace-nowrap" title={`${l.addr}:${l.port}`}>
                            :{l.port}
                          </StatusBadge>
                        ))}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-center align-middle whitespace-nowrap tabular-nums">
                      <div className="inline-flex items-baseline justify-center gap-1.5">
                        <span className="text-base text-foreground">{fmtMemBytes(svc.memBytes)}</span>
                        {svc.memPercent != null && (
                          <span className="text-xs text-muted-foreground">
                            {svc.memPercent.toFixed(1)}%
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-left align-middle">
                      {svc.workDir && (
                        <div
                          className="truncate font-mono text-sm text-foreground"
                          title={svc.workDir}
                        >
                          {svc.workDir}
                        </div>
                      )}
                      <div
                        className="truncate font-mono text-xs text-muted-foreground"
                        title={svc.cmdline}
                      >
                        {svc.cmdline || svc.execPath || '—'}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-center align-middle whitespace-nowrap">
                      {already ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            toast.info('已存在匹配该端口或路径的挂载服务，可继续补充编辑')
                            handleMount(svc)
                          }}
                        >
                          <CheckCircle2 className="size-3.5 text-success" />
                          <span>已挂载</span>
                        </Button>
                      ) : (
                        <Button size="sm" variant="secondary" onClick={() => handleMount(svc)}>
                          <Pin className="size-3.5" />
                          <span>挂载服务</span>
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
