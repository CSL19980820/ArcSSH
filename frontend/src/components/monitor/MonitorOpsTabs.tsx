import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { createMonitorList, type MonitorList } from '@/lib/monitorControl'
import { toast } from 'sonner'
import {
  Network,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  ShieldAlert,
  Square,
  Terminal
} from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import {
  vaultOpsApi,
  type ContainerInfo,
  type ListeningPort,
  type SysProcess,
  type SystemdUnit
} from '@/lib/vaultOpsApi'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge'

const OPS_ACTION_LABELS: Record<'start' | 'stop' | 'restart' | 'reload', string> = {
  start: '启动',
  stop: '停止',
  restart: '重启',
  reload: '重载'
}

function getContainerStateMeta(rawState: string): { label: string; tone: StatusTone } {
  const key = rawState.trim().toLowerCase()
  switch (key) {
    case 'running':
      return { label: '运行中', tone: 'success' }
    case 'exited':
      return { label: '已退出', tone: 'neutral' }
    case 'paused':
      return { label: '已暂停', tone: 'warning' }
    case 'restarting':
      return { label: '重启中', tone: 'info' }
    case 'created':
      return { label: '已创建', tone: 'neutral' }
    case 'dead':
      return { label: '已异常', tone: 'danger' }
    case 'removing':
      return { label: '移除中', tone: 'warning' }
    default:
      return { label: rawState || '未知', tone: 'neutral' }
  }
}

interface OpsTabProps {
  sessionId: string
}

interface PendingConfirm {
  title: string
  description: string
  run: (confirmProduction: boolean) => Promise<void>
}

function useSessionHostSafety(sessionId: string) {
  const hostId = useSessionsStore((s) => s.sessionById[sessionId]?.hostId ?? '')
  const host = useHostsStore((s) => s.hosts.find((h) => h.id === hostId))
  return {
    hostId,
    hostName: host?.name ?? '',
    readOnly: Boolean(host?.readOnly),
    isProduction: Boolean(host?.isProduction)
  }
}

function useMonitorList<T>(sessionId: string, read: (id: string) => Promise<T[]>) {
  const [list, setList] = useState<MonitorList<T>>({ rows: [], loading: true, error: '' })
  const reader = useRef<ReturnType<typeof createMonitorList<T>> | null>(null)
  useEffect(() => {
    const current = createMonitorList(() => read(sessionId), setList)
    reader.current = current
    void current.refresh()
    return () => {
      current.close()
      reader.current = null
    }
  }, [sessionId, read])
  return { ...list, refresh: () => reader.current?.refresh() }
}

function ListError({ error, retry }: { error: string; retry: () => void }) {
  const { isZh } = useI18n()
  return (
    <div role="alert" className="flex items-center gap-2 rounded-md bg-[var(--status-danger-bg)] px-2 py-1 text-xs text-danger">
      <span className="min-w-0 flex-1 break-words">{error}</span>
      <Button size="xs" variant="ghost" onClick={retry}>{isZh ? '重试' : 'Retry'}</Button>
    </div>
  )
}

function listCount(list: MonitorList<unknown>, visible: number) {
  if (list.loading || list.error) return ''
  return visible === list.rows.length ? ` (${visible})` : ` (${visible}/${list.rows.length})`
}

const readProcesses = (sessionId: string) => vaultOpsApi.listSessionProcesses(sessionId, 100)

export const MonitorProcPortTab = memo(function MonitorProcPortTab({ sessionId }: OpsTabProps) {
  const { isZh } = useI18n()
  const { hostId, readOnly, isProduction } = useSessionHostSafety(sessionId)
  const processes = useMonitorList(sessionId, readProcesses)
  const listeners = useMonitorList(sessionId, vaultOpsApi.listSessionListeningPorts)
  const procs = processes.rows
  const ports = listeners.rows
  const [query, setQuery] = useState('')
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)
  const loading = processes.loading || listeners.loading
  const refresh = () => Promise.all([processes.refresh(), listeners.refresh()])

  const filteredProcs = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return procs.slice(0, 40)
    return procs.filter(
      (p) =>
        String(p.pid).includes(q) ||
        p.user.toLowerCase().includes(q) ||
        p.command.toLowerCase().includes(q)
    )
  }, [procs, query])

  const filteredPorts = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return ports
    return ports.filter(
      (p) =>
        String(p.port).includes(q) ||
        p.address.toLowerCase().includes(q) ||
        (p.process ?? '').toLowerCase().includes(q)
    )
  }, [ports, query])

  const requestSignal = (proc: SysProcess, signal: 'TERM' | 'KILL') => {
    if (readOnly) {
      toast.warning('当前主机处于只读保护模式，已拦截进程终止操作')
      return
    }
    const exec = async (confirmProd: boolean) => {
      try {
        await vaultOpsApi.signalSessionProcess(sessionId, proc.pid, signal, confirmProd)
        toast.success(`已向 PID ${proc.pid} 发送 SIG${signal}`)
        await refresh()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
    setPendingConfirm({
      title: isProduction
        ? `生产主机确认：终止进程 PID ${proc.pid}`
        : `确认向进程发送 SIG${signal}`,
      description: `${proc.command}（用户 ${proc.user}）`,
      run: exec
    })
  }

  const handleQuickForward = async (lp: ListeningPort) => {
    if (!hostId) {
      toast.warning('当前会话未绑定主机，无法建立隧道')
      return
    }
    const remoteHost =
      lp.address === '0.0.0.0' || lp.address === '::' || lp.address === '*'
        ? '127.0.0.1'
        : lp.address
    try {
      const res = await vaultOpsApi.startQuickServiceTunnel(
        hostId,
        remoteHost,
        lp.port,
        '',
        `Port ${lp.port} (${lp.process || lp.proto})`,
        false
      )
      await copyTextCrossPlatform(res.localAddr)
      toast.success(`已建本地 -L 隧道：${res.localAddr} -> ${remoteHost}:${lp.port}（已复制地址）`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line-subtle px-2.5 py-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="过滤 PID / 进程 / 端口..."
            className="h-7 pl-7 text-xs"
          />
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="刷新进程与端口"
          title="刷新"
          disabled={loading}
          onClick={() => void refresh()}
        >
          <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {readOnly && (
        <div className="flex shrink-0 items-center gap-1.5 bg-[var(--status-warning-bg)] px-2.5 py-1.5 text-xs text-warning">
          <ShieldAlert className="size-3.5 shrink-0" />
          <span>只读保护主机：已禁用进程控制操作</span>
        </div>
      )}

      <div className="flex-1 divide-y divide-line-subtle overflow-y-auto">
        {/* 监听端口 + 一键本地 -L 隧道 */}
        <section className="space-y-1.5 px-2.5 py-2">
          <div className="text-xs font-medium text-muted-foreground">
            监听端口{listCount(listeners, filteredPorts.length)}
          </div>
          {listeners.error ? (
            <ListError error={listeners.error} retry={listeners.refresh} />
          ) : filteredPorts.length === 0 ? (
            <div className="py-2 text-xs text-subtle-foreground">
              {listeners.loading ? '正在加载端口…' : query.trim() ? '暂无匹配端口' : '暂无监听端口'}
            </div>
          ) : (
            <div className="space-y-1">
              {filteredPorts.map((lp, idx) => (
                <div
                  key={`${lp.proto}-${lp.address}-${lp.port}-${idx}`}
                  title={`${lp.proto.toUpperCase()} ${lp.address}:${lp.port}${lp.process ? ` · ${lp.process}` : ''}${lp.pid ? ` (#${lp.pid})` : ''}`}
                  className="flex items-center justify-between gap-2 rounded-md border border-line-subtle bg-surface-3/90 px-2 py-1 text-xs dark:bg-surface-2/80"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 font-mono">
                    <StatusBadge tone="info" mono>
                      :{lp.port}
                    </StatusBadge>
                    <span className="shrink-0 text-[11px] text-subtle-foreground">
                      {lp.proto.toUpperCase()}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {lp.process || lp.address}
                    </span>
                    {lp.pid ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                        #{lp.pid}
                      </span>
                    ) : null}
                  </div>
                  <Button
                    size="xs"
                    variant="secondary"
                    title="一键建立本地 -L 端口转发"
                    onClick={() => void handleQuickForward(lp)}
                  >
                    <Network className="size-3" />
                    <span>转发</span>
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 全量进程 + 受控 TERM / KILL */}
        <section className="space-y-1.5 px-2.5 py-2">
          <div className="text-xs font-medium text-muted-foreground">
            系统进程{listCount(processes, filteredProcs.length)}
          </div>
          {processes.error ? (
            <ListError error={processes.error} retry={processes.refresh} />
          ) : filteredProcs.length === 0 ? (
            <div className="py-2 text-xs text-subtle-foreground">
              {processes.loading ? '正在加载进程…' : query.trim() ? '暂无匹配进程' : '暂无运行进程'}
            </div>
          ) : (
            <div className="space-y-0.5">
              {filteredProcs.map((proc) => {
                const end = isZh ? '结束' : 'End'
                const force = isZh ? '强制结束' : 'Force stop'
                return (
                  <div
                    key={proc.pid}
                    className="flex items-center gap-1.5 rounded-md px-1 py-1 text-xs hover:bg-hover"
                  >
                    <div className="min-w-0 flex-1 space-y-1 tabular-nums" title={`${proc.command}\nPID ${proc.pid}  ${proc.user}`}>
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-sm font-medium text-foreground">{proc.command}</span>
                        <span className="shrink-0 text-muted-foreground">PID {proc.pid}</span>
                      </div>
                      <div className="flex flex-wrap gap-x-2 text-muted-foreground">
                        <span className="whitespace-nowrap">CPU <span className="text-foreground">{proc.cpuPercent.toFixed(1)}%</span></span>
                        <span className="whitespace-nowrap">{isZh ? '内存' : 'RAM'} <span className="text-foreground">{proc.memPercent.toFixed(1)}%</span></span>
                      </div>
                    </div>
                    <div className="grid shrink-0">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={readOnly}
                        className="px-1 text-xs"
                        title={isZh ? '请求进程正常退出（SIGTERM）' : 'Request exit (SIGTERM)'}
                        aria-label={`${end} PID ${proc.pid} (SIGTERM)`}
                        onClick={() => requestSignal(proc, 'TERM')}
                      >
                        {end}
                      </Button>
                      <Button
                        size="xs"
                        variant="destructive-ghost"
                        disabled={readOnly}
                        className="px-1 text-xs"
                        title={isZh ? '强制结束进程（SIGKILL）' : 'Force stop (SIGKILL)'}
                        aria-label={`${force} PID ${proc.pid} (SIGKILL)`}
                        onClick={() => requestSignal(proc, 'KILL')}
                      >
                        {force}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={pendingConfirm !== null}
        onOpenChange={(o) => {
          if (!o) setPendingConfirm(null)
        }}
        tone="danger"
        title={pendingConfirm?.title ?? ''}
        description={pendingConfirm?.description}
        confirmText={isProduction ? '我已知晓生产风险，确认执行' : '确认执行'}
        onConfirm={() => {
          const act = pendingConfirm
          setPendingConfirm(null)
          if (act) void act.run(true)
        }}
      />
    </div>
  )
})

export const MonitorServiceContainerTab = memo(function MonitorServiceContainerTab({ sessionId }: OpsTabProps) {
  const { t } = useI18n()
  const { readOnly, isProduction } = useSessionHostSafety(sessionId)
  const services = useMonitorList(sessionId, vaultOpsApi.listSessionSystemdUnits)
  const runtime = useMonitorList(sessionId, vaultOpsApi.listSessionContainers)
  const units = services.rows
  const containers = runtime.rows
  const [query, setQuery] = useState('')
  const [openingShellId, setOpeningShellId] = useState<string | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)
  const [logsModal, setLogsModal] = useState<{ title: string; content: string } | null>(null)
  const loading = services.loading || runtime.loading
  const refresh = () => Promise.all([services.refresh(), runtime.refresh()])

  const filteredUnits = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return units.slice(0, 50)
    return units.filter(
      (u) => u.unit.toLowerCase().includes(q) || u.description.toLowerCase().includes(q)
    )
  }, [units, query])

  const filteredContainers = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return containers
    return containers.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q)
    )
  }, [containers, query])

  const requestUnitAction = (
    unit: SystemdUnit,
    action: 'start' | 'stop' | 'restart' | 'reload'
  ) => {
    if (readOnly) {
      toast.warning('当前主机处于只读保护模式，已拦截服务启停操作')
      return
    }
    const actionLabel = OPS_ACTION_LABELS[action]
    const exec = async (confirmProd: boolean) => {
      try {
        await vaultOpsApi.controlSessionSystemdUnit(sessionId, unit.unit, action, confirmProd)
        toast.success(`已${actionLabel}服务 ${unit.unit}`)
        await refresh()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
    if (isProduction || action === 'stop' || action === 'restart') {
      setPendingConfirm({
        title: `${isProduction ? '生产主机确认：' : ''}${actionLabel}服务`,
        description: `${unit.unit}（当前状态：${unit.active}/${unit.sub}）`,
        run: exec
      })
    } else {
      void exec(false)
    }
  }

  const requestContainerAction = (c: ContainerInfo, action: 'start' | 'stop' | 'restart') => {
    if (readOnly) {
      toast.warning('当前主机处于只读保护模式，已拦截容器变更操作')
      return
    }
    const actionLabel = OPS_ACTION_LABELS[action]
    const exec = async (confirmProd: boolean) => {
      try {
        await vaultOpsApi.controlSessionContainer(sessionId, c.runtime, c.id, action, confirmProd)
        toast.success(`已${actionLabel}容器 ${c.name}`)
        await refresh()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
    if (isProduction || action === 'stop' || action === 'restart') {
      setPendingConfirm({
        title: `${isProduction ? '生产主机确认：' : ''}${actionLabel}容器`,
        description: `${c.name} (${c.image})`,
        run: exec
      })
    } else {
      void exec(false)
    }
  }

  const openLogs = async (c: ContainerInfo) => {
    try {
      const content = await vaultOpsApi.fetchSessionContainerLogs(sessionId, c.runtime, c.id, 200)
      setLogsModal({ title: `容器日志 · ${c.name}`, content: content || '(无日志输出)' })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const openContainerTerminal = async (c: ContainerInfo) => {
    if (openingShellId) return
    setOpeningShellId(c.id)
    try {
      await useSessionsStore
        .getState()
        .openContainerShellTab(sessionId, c.runtime, c.id, c.name)
      toast.success(t('monitor.openedContainerShell', { name: c.name }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setOpeningShellId(null)
    }
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line-subtle px-2.5 py-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="过滤 systemd 服务或容器..."
            className="h-7 pl-7 text-xs"
          />
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="刷新服务与容器"
          title="刷新"
          disabled={loading}
          onClick={() => void refresh()}
        >
          <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {readOnly && (
        <div className="flex shrink-0 items-center gap-1.5 bg-[var(--status-warning-bg)] px-2.5 py-1.5 text-xs text-warning">
          <ShieldAlert className="size-3.5 shrink-0" />
          <span>只读主机，已禁用服务与容器控制</span>
        </div>
      )}

      <div className="flex-1 divide-y divide-line-subtle overflow-y-auto">
        {/* Docker / Podman 容器 */}
        <section className="space-y-1.5 px-2.5 py-2">
          <div className="text-xs font-medium text-muted-foreground">
            Docker / Podman 容器{listCount(runtime, filteredContainers.length)}
          </div>
          {runtime.error ? (
            <ListError error={runtime.error} retry={runtime.refresh} />
          ) : filteredContainers.length === 0 ? (
            <div className="py-1.5 text-xs text-subtle-foreground">
              {runtime.loading ? '正在加载容器…' : query.trim() ? '暂无匹配容器' : '未检测到容器'}
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredContainers.map((c) => {
                const running = c.state.toLowerCase() === 'running'
                const stateMeta = getContainerStateMeta(c.state)
                return (
                  <div
                    key={c.id}
                    className="space-y-1 rounded-md border border-line-subtle bg-surface-3/90 px-2 py-1.5 text-xs dark:bg-surface-2/80"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-mono font-medium text-foreground" title={c.name}>
                        {c.name}
                      </span>
                      <StatusBadge tone={stateMeta.tone}>{stateMeta.label}</StatusBadge>
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted-foreground" title={c.image}>
                      {c.image}
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-1 pt-0.5">
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={!running || openingShellId === c.id}
                        title={t('monitor.openContainerShellTip')}
                        onClick={() => void openContainerTerminal(c)}
                      >
                        <Terminal className="size-3" />
                        <span>{t('monitor.containerShellBtn')}</span>
                      </Button>
                      <Button size="xs" variant="secondary" onClick={() => void openLogs(c)}>
                        <ScrollText className="size-3" />
                        <span>日志</span>
                      </Button>
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={readOnly}
                        aria-label={running ? `停止容器 ${c.name}` : `启动容器 ${c.name}`}
                        onClick={() => requestContainerAction(c, running ? 'stop' : 'start')}
                      >
                        {running ? <Square className="size-3" /> : <Play className="size-3" />}
                        <span>{running ? '停止' : '启动'}</span>
                      </Button>
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={readOnly}
                        aria-label={`重启容器 ${c.name}`}
                        onClick={() => requestContainerAction(c, 'restart')}
                      >
                        <RotateCcw className="size-3" />
                        <span>重启</span>
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* Systemd 服务 */}
        <section className="space-y-1.5 px-2.5 py-2">
          <div className="text-xs font-medium text-muted-foreground">
            Systemd 服务{listCount(services, filteredUnits.length)}
          </div>
          {services.error ? (
            <ListError error={services.error} retry={services.refresh} />
          ) : filteredUnits.length === 0 ? (
            <div className="py-1.5 text-xs text-subtle-foreground">
              {services.loading ? '正在加载服务…' : query.trim() ? '暂无匹配服务' : '未检测到 systemd 服务'}
            </div>
          ) : (
            <div className="space-y-1">
              {filteredUnits.map((u) => {
                const active = u.active === 'active'
                return (
                  <div
                    key={u.unit}
                    className="flex items-center justify-between gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-hover"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`size-1.5 shrink-0 rounded-full ${
                            active ? 'bg-success' : 'bg-subtle-foreground'
                          }`}
                        />
                        <span className="truncate font-mono text-foreground">{u.unit}</span>
                      </div>
                      <div className="truncate text-[11px] text-subtle-foreground">
                        {u.sub} · {u.description}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        disabled={readOnly}
                        title={active ? '停止服务' : '启动服务'}
                        aria-label={active ? `停止服务 ${u.unit}` : `启动服务 ${u.unit}`}
                        onClick={() => requestUnitAction(u, active ? 'stop' : 'start')}
                      >
                        {active ? <Square className="size-3" /> : <Play className="size-3" />}
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        disabled={readOnly}
                        title="重启服务"
                        aria-label={`重启服务 ${u.unit}`}
                        onClick={() => requestUnitAction(u, 'restart')}
                      >
                        <RotateCcw className="size-3" />
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={pendingConfirm !== null}
        onOpenChange={(o) => {
          if (!o) setPendingConfirm(null)
        }}
        tone="danger"
        title={pendingConfirm?.title ?? ''}
        description={pendingConfirm?.description}
        confirmText={isProduction ? '我已知晓生产风险，确认执行' : '确认执行'}
        onConfirm={() => {
          const act = pendingConfirm
          setPendingConfirm(null)
          if (act) void act.run(true)
        }}
      />

      <AppModal
        open={logsModal !== null}
        onOpenChange={(o) => {
          if (!o) setLogsModal(null)
        }}
        title={logsModal?.title ?? '容器日志'}
        size="lg"
        footerRight={
          <Button size="lg" variant="secondary" onClick={() => setLogsModal(null)}>
            关闭
          </Button>
        }
      >
        <pre className="max-h-[60vh] overflow-auto rounded-lg border border-line-subtle bg-terminal p-3 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
          {logsModal?.content}
        </pre>
      </AppModal>
    </div>
  )
})
