import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Copy,
  ExternalLink,
  Loader2,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Square,
  Trash2,
  Zap
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { vaultOpsApi } from '@/lib/vaultOpsApi'
import { useHostsStore } from '@/stores/hostsStore'
import type { TunnelRule, TunnelStatus } from '@/types/arcssh'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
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
import { SectionCard, SettingRow } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'

function fmtTraffic(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

export function TunnelPanel({ visible = true }: { visible?: boolean } = {}) {
  const { t, isZh } = useI18n()
  const hosts = useHostsStore((s) => s.hosts)

  const [rules, setRules] = useState<TunnelRule[]>([])
  const [statusMap, setStatusMap] = useState<Record<string, TunnelStatus>>({})
  const [hasLoaded, setHasLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const wasVisibleRef = useRef(visible)

  // Rule create/edit modal
  const [editOpen, setEditOpen] = useState(false)
  const [draft, setDraft] = useState<Partial<TunnelRule>>({})
  const [saving, setSaving] = useState(false)

  // Quick RDP/VNC native launcher modal
  const [rdpOpen, setRdpOpen] = useState(false)
  const [rdpHostId, setRdpHostId] = useState('')
  const [rdpProto, setRdpProto] = useState<'rdp' | 'vnc'>('rdp')
  const [rdpTargetHost, setRdpTargetHost] = useState('127.0.0.1')
  const [rdpPort, setRdpPort] = useState(3389)
  const [rdpLaunching, setRdpLaunching] = useState(false)

  const [deleteTarget, setDeleteTarget] = useState<TunnelRule | null>(null)

  const hostMap = useMemo(() => {
    const m: Record<string, (typeof hosts)[number]> = {}
    for (const h of hosts) m[h.id] = h
    return m
  }, [hosts])

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const [rList, sList] = await Promise.all([
        vaultOpsApi.listTunnelRules(),
        vaultOpsApi.listTunnelStatuses()
      ])
      setRules(rList ?? [])
      const next: Record<string, TunnelStatus> = {}
      for (const s of sList ?? []) {
        next[s.ruleId] = s
      }
      setStatusMap(next)
      setHasLoaded(true)
    } catch (err) {
      if (!silent) toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh(false)
    const unsub = vaultOpsApi.onTunnelStatus((st) => {
      setStatusMap((prev) => ({ ...prev, [st.ruleId]: st }))
    })
    return unsub
  }, [refresh])

  useEffect(() => {
    const prev = wasVisibleRef.current
    wasVisibleRef.current = visible
    if (visible && !prev && hasLoaded) {
      void refresh(true)
    }
  }, [visible, hasLoaded, refresh])

  const openEditor = (rule?: TunnelRule) => {
    if (rule) {
      setDraft({ ...rule })
    } else {
      setDraft({
        name: '',
        hostId: hosts[0]?.id ?? '',
        type: 'local',
        localHost: '127.0.0.1',
        localPort: 8080,
        remoteHost: '127.0.0.1',
        remotePort: 80,
        allowNonLoopback: false,
        maxStreams: 0,
        autoStart: false,
        enabled: true
      })
    }
    setEditOpen(true)
  }

  const handleSave = async () => {
    if (!draft.hostId || !draft.type) {
      toast.warning('请选择关联主机与隧道类型')
      return
    }
    setSaving(true)
    try {
      await backendApi.saveTunnelRule({
        id: draft.id ?? '',
        name: draft.name?.trim() || `${draft.type}-${draft.localPort}`,
        hostId: draft.hostId,
        type: draft.type,
        localHost: draft.localHost?.trim() || '127.0.0.1',
        localPort: Number(draft.localPort) || 0,
        remoteHost: draft.remoteHost?.trim() || '127.0.0.1',
        remotePort: Number(draft.remotePort) || 0,
        allowNonLoopback: Boolean(draft.allowNonLoopback),
        maxStreams: Math.max(0, Math.floor(Number(draft.maxStreams) || 0)),
        autoStart: Boolean(draft.autoStart),
        enabled: draft.enabled !== false
      })
      toast.success('端口转发规则已保存')
      setEditOpen(false)
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleToggle = async (rule: TunnelRule) => {
    const st = statusMap[rule.id]
    const active = st?.state === 'running' || st?.state === 'starting' || st?.state === 'reconnecting'
    setBusyId(rule.id)
    try {
      if (active) {
        await vaultOpsApi.stopTunnel(rule.id)
        toast.info(`已停止「${rule.name}」`)
      } else {
        const res = await vaultOpsApi.startTunnel(rule.id)
        setStatusMap((prev) => ({ ...prev, [rule.id]: res }))
        toast.success(`已启动「${rule.name}」`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleLaunchRdp = async () => {
    if (!rdpHostId) {
      toast.warning('请选择跳板/目标主机')
      return
    }
    setRdpLaunching(true)
    try {
      const res = await vaultOpsApi.launchRemoteDesktopViaTunnel(
        rdpHostId,
        rdpProto,
        rdpTargetHost.trim() || '127.0.0.1',
        Number(rdpPort) || (rdpProto === 'rdp' ? 3389 : 5900)
      )
      await copyTextCrossPlatform(res.localAddr)
      toast.success(
        res.launchedOs
          ? `隧道已就绪 (${res.localAddr}) 并已唤起系统原生客户端`
          : `隧道已就绪，本地地址 ${res.localAddr} 已复制`
      )
      setRdpOpen(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRdpLaunching(false)
    }
  }

  const renderStateBadge = (st?: TunnelStatus) => {
    if (!st || st.state === 'stopped') {
      return <StatusBadge tone="neutral">{t('tunnel.stopped')}</StatusBadge>
    }
    if (st.state === 'running') {
      return (
        <StatusBadge dot tone="success">
          {t('tunnel.running')}
        </StatusBadge>
      )
    }
    if (st.state === 'reconnecting' || st.state === 'starting') {
      return (
        <StatusBadge dot tone="warning">
          {st.state === 'starting' ? '启动中' : t('tunnel.reconnecting')}
        </StatusBadge>
      )
    }
    return <StatusBadge tone="danger">异常</StatusBadge>
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-surface-2">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line-subtle bg-surface-2 px-4 py-2">
        <div className="flex items-center gap-2.5">
          <h2 className="text-md font-semibold text-foreground">{t('tunnel.title')}</h2>
          <span className="text-base text-subtle-foreground tabular-nums">{rules.length}</span>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="md" disabled={loading} onClick={() => void refresh()}>
            <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
            <span>{t('common.refresh')}</span>
          </Button>
          <Button
            variant="secondary"
            size="md"
            disabled={hosts.length === 0}
            title={hosts.length === 0 ? (isZh ? '请先在主机列表中添加至少一台 SSH 主机' : 'Add at least one SSH host first') : undefined}
            onClick={() => {
              setRdpHostId(hosts[0]?.id ?? '')
              setRdpOpen(true)
            }}
          >
            <Zap className="size-4" />
            <span>{t('tunnel.quickRdp')}</span>
          </Button>
          <Button
            size="md"
            disabled={hosts.length === 0}
            title={hosts.length === 0 ? (isZh ? '请先在主机列表中添加至少一台 SSH 主机' : 'Add at least one SSH host first') : undefined}
            onClick={() => openEditor()}
          >
            <Plus className="size-4" />
            <span>{t('tunnel.newRule')}</span>
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {rules.length === 0 ? (
          !hasLoaded ? (
            <div className="flex h-48 items-center justify-center">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <EmptyState
            icon={Network}
            title={
              hosts.length === 0
                ? isZh
                  ? '请先添加 SSH 主机'
                  : 'Add an SSH host first'
                : isZh
                  ? '暂无端口转发规则'
                  : 'No port forwarding rules'
            }
            description={
              hosts.length === 0
                ? isZh
                  ? '端口转发需要依托已有 SSH 主机。请先在左侧主机列表新增至少一台主机，再返回此处创建规则。'
                  : 'Port forwarding relies on an existing SSH host. Add at least one host in the sidebar first.'
                : isZh
                  ? '支持 -L 本地转发、-R 远程转发与 -D 动态 SOCKS5 代理，自动复用已有 SSH 连接。'
                  : 'Supports -L local, -R remote, and -D dynamic SOCKS5 forwarding over existing SSH connections.'
            }
            action={
              hosts.length > 0 ? (
                <Button onClick={() => openEditor()}>
                  <Plus className="size-4" />
                  <span>{t('tunnel.newRule')}</span>
                </Button>
              ) : undefined
            }
          />
          )
        ) : (
          <div className="space-y-2.5">
            {hosts.length === 0 && (
              <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3.5 py-2.5 text-sm text-warning">
                {isZh
                  ? '当前主机列表为空，请先在左侧添加至少一台 SSH 主机后再新建或启动转发规则。'
                  : 'No SSH hosts available. Add at least one host in the sidebar before creating or starting tunnels.'}
              </div>
            )}
            {rules.map((r) => {
              const st = statusMap[r.id]
              const host = hostMap[r.hostId]
              const isActive =
                st?.state === 'running' || st?.state === 'starting' || st?.state === 'reconnecting'
              const routeSummary =
                r.type === 'dynamic'
                  ? `SOCKS5 ${r.localHost}:${r.localPort}`
                  : r.type === 'http'
                    ? `HTTP CONNECT ${r.localHost}:${r.localPort}`
                    : r.type === 'remote'
                      ? `${r.remoteHost}:${r.remotePort} → ${r.localHost}:${r.localPort}`
                      : `${r.localHost}:${r.localPort} → ${r.remoteHost}:${r.remotePort}`
              return (
                <SectionCard
                  key={r.id}
                  divided={false}
                  contentClassName="flex items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span
                      className="max-w-44 shrink-0 truncate text-base font-semibold text-foreground"
                      title={r.name}
                    >
                      {r.name}
                    </span>
                    <StatusBadge tone="info" mono>
                      {r.type === 'local'
                        ? '-L'
                        : r.type === 'remote'
                          ? '-R'
                          : r.type === 'http'
                            ? 'HTTP'
                            : '-D'}
                    </StatusBadge>
                    {r.allowNonLoopback && (
                      <StatusBadge tone="warning">
                        {isZh ? '非回环监听' : 'Non-loopback'}
                      </StatusBadge>
                    )}
                    {renderStateBadge(st)}
                    {r.autoStart && (
                      <StatusBadge tone="neutral">{t('tunnel.autoStart')}</StatusBadge>
                    )}
                    <span
                      className="max-w-40 shrink-0 truncate text-xs text-muted-foreground"
                      title={host ? `${host.name} (${host.host})` : r.hostId}
                    >
                      {host ? `${host.name} (${host.host})` : r.hostId}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground tabular-nums"
                      title={routeSummary}
                    >
                      {routeSummary}
                    </span>
                    {st?.error && (
                      <span
                        title={st.error}
                        className="max-w-36 shrink-0 truncate text-xs text-danger"
                      >
                        {st.error}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {st && st.state === 'running' && (
                      <span className="shrink-0 font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                        {st.activeConns} · ↑{fmtTraffic(st.bytesOut)} ↓{fmtTraffic(st.bytesIn)}
                      </span>
                    )}
                    <Button
                      size="sm"
                      variant={isActive ? 'secondary' : 'default'}
                      disabled={busyId === r.id}
                      onClick={() => void handleToggle(r)}
                    >
                      {isActive ? <Square className="size-3.5" /> : <Play className="size-3.5" />}
                      <span>{isActive ? t('tunnel.stop') : t('tunnel.start')}</span>
                    </Button>
                    <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-line-subtle" />
                    <div className="flex items-center gap-0.5">
                      {r.type !== 'remote' && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          title={isZh ? '复制本地地址' : `${t('common.copy')} ${t('tunnel.localAddr')}`}
                          aria-label={isZh ? `复制 ${r.name} 本地地址` : `Copy local address for ${r.name}`}
                          onClick={() => {
                            void copyTextCrossPlatform(`${r.localHost}:${r.localPort}`).then((ok) => {
                              if (ok) {
                                toast.success(
                                  isZh
                                    ? `已复制 ${r.localHost}:${r.localPort}`
                                    : `${t('common.copied')} ${r.localHost}:${r.localPort}`
                                )
                              }
                            })
                          }}
                        >
                          <Copy className="size-3.5" />
                        </Button>
                      )}
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title={t('common.edit')}
                        aria-label={`${t('common.edit')} ${r.name}`}
                        onClick={() => openEditor(r)}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="destructive-ghost"
                        title={t('common.delete')}
                        aria-label={`${t('common.delete')} ${r.name}`}
                        onClick={() => setDeleteTarget(r)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                </SectionCard>
              )
            })}
          </div>
        )}
      </div>

      {/* 新建 / 编辑转发规则弹窗 */}
      <AppModal
        open={editOpen}
        onOpenChange={setEditOpen}
        title={draft.id ? `${t('common.edit')} ${t('tunnel.title')}` : t('tunnel.newRule')}
        size="md"
        footerRight={
          <>
            <Button size="lg" variant="secondary" onClick={() => setEditOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="lg" disabled={saving} onClick={() => void handleSave()}>
              {saving ? (isZh ? '保存中...' : 'Saving...') : t('common.save')}
            </Button>
          </>
        }
      >
        <SectionCard padding="none">
          <SettingRow label="规则名称">
            <Input
              className="w-64"
              value={draft.name ?? ''}
              onChange={(e) => setDraft((p) => ({ ...p, name: e.target.value }))}
              placeholder="例如：内网 MySQL 穿透"
            />
          </SettingRow>
          <SettingRow label="经由 SSH 主机">
            <Select
              value={draft.hostId ?? ''}
              onValueChange={(v) => setDraft((p) => ({ ...p, hostId: v }))}
            >
              <SelectTrigger className="w-64">
                <SelectValue placeholder="选择主机" />
              </SelectTrigger>
              <SelectContent>
                {hosts.map((h) => (
                  <SelectItem key={h.id} value={h.id}>
                    {h.name} ({h.host})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingRow label="转发模式">
            <Select
              value={draft.type ?? 'local'}
              onValueChange={(v) =>
                setDraft((p) => ({ ...p, type: v as TunnelRule['type'] }))
              }
            >
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="local">{t('tunnel.local')}</SelectItem>
                <SelectItem value="remote">{t('tunnel.remote')}</SelectItem>
                <SelectItem value="dynamic">{t('tunnel.dynamic')}</SelectItem>
                <SelectItem value="http">
                  {isZh ? 'HTTP CONNECT 代理' : 'HTTP CONNECT Proxy'}
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingRow label={t('tunnel.localAddr')}>
            <div className="flex w-64 items-center gap-1.5">
              <Input
                className="flex-1 font-mono text-xs"
                value={draft.localHost ?? '127.0.0.1'}
                onChange={(e) => setDraft((p) => ({ ...p, localHost: e.target.value }))}
              />
              <Input
                type="number"
                className="w-24 font-mono text-xs"
                value={draft.localPort ?? 8080}
                onChange={(e) => setDraft((p) => ({ ...p, localPort: Number(e.target.value) }))}
              />
            </div>
          </SettingRow>
          {draft.type !== 'dynamic' && draft.type !== 'http' && (
            <SettingRow label={t('tunnel.remoteAddr')}>
              <div className="flex w-64 items-center gap-1.5">
                <Input
                  className="flex-1 font-mono text-xs"
                  value={draft.remoteHost ?? '127.0.0.1'}
                  onChange={(e) => setDraft((p) => ({ ...p, remoteHost: e.target.value }))}
                />
                <Input
                  type="number"
                  className="w-24 font-mono text-xs"
                  value={draft.remotePort ?? 80}
                  onChange={(e) => setDraft((p) => ({ ...p, remotePort: Number(e.target.value) }))}
                />
              </div>
            </SettingRow>
          )}
          <SettingRow label={isZh ? '最大并发流数' : 'Max Streams'}>
            <Input
              type="number"
              min={0}
              max={4096}
              className="w-32 font-mono text-xs tabular-nums"
              value={draft.maxStreams ?? 0}
              placeholder={isZh ? '0 不限' : '0 unlimited'}
              onChange={(e) => setDraft((p) => ({ ...p, maxStreams: Number(e.target.value) }))}
            />
          </SettingRow>
          <SettingRow label={isZh ? '允许非回环地址监听' : 'Allow Non-Loopback Listen'}>
            <Switch
              checked={Boolean(draft.allowNonLoopback)}
              onCheckedChange={(v) => setDraft((p) => ({ ...p, allowNonLoopback: v }))}
            />
          </SettingRow>
          {draft.allowNonLoopback && (
            <div className="flex items-center gap-1.5 bg-[var(--status-warning-bg)] px-4 py-2 text-xs text-warning">
              <ShieldAlert className="size-3.5 shrink-0" />
              <span>
                {isZh
                  ? '开放 0.0.0.0 或局域网地址会使同网段设备可直接连接该端口'
                  : 'Listening on non-loopback exposes this forwarded port to the local network'}
              </span>
            </div>
          )}
          <SettingRow label={t('tunnel.autoStart')}>
            <Switch
              checked={Boolean(draft.autoStart)}
              onCheckedChange={(v) => setDraft((p) => ({ ...p, autoStart: v }))}
            />
          </SettingRow>
        </SectionCard>
      </AppModal>

      {/* 一键隧道唤起原生 RDP / VNC 客户端 */}
      <AppModal
        open={rdpOpen}
        onOpenChange={setRdpOpen}
        title={t('tunnel.quickRdp')}
        size="md"
        footerRight={
          <>
            <Button size="lg" variant="secondary" onClick={() => setRdpOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button size="lg" disabled={rdpLaunching} onClick={() => void handleLaunchRdp()}>
              <ExternalLink className="size-4" />
              <span>{rdpLaunching ? (isZh ? '建连中...' : 'Connecting...') : t('tunnel.quickRdp')}</span>
            </Button>
          </>
        }
      >
        <SectionCard padding="none">
          <SettingRow label="SSH 跳板主机">
            <Select value={rdpHostId} onValueChange={setRdpHostId}>
              <SelectTrigger className="w-64">
                <SelectValue placeholder="选择主机" />
              </SelectTrigger>
              <SelectContent>
                {hosts.map((h) => (
                  <SelectItem key={h.id} value={h.id}>
                    {h.name} ({h.host})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingRow label="桌面协议">
            <Select
              value={rdpProto}
              onValueChange={(v) => {
                const proto = v as 'rdp' | 'vnc'
                setRdpProto(proto)
                setRdpPort(proto === 'rdp' ? 3389 : 5900)
              }}
            >
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="rdp">RDP (mstsc / xfreerdp)</SelectItem>
                <SelectItem value="vnc">VNC (Screen Sharing / vncviewer)</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingRow label="内网目标主机与端口">
            <div className="flex w-64 items-center gap-1.5">
              <Input
                className="flex-1 font-mono text-xs"
                value={rdpTargetHost}
                onChange={(e) => setRdpTargetHost(e.target.value)}
              />
              <Input
                type="number"
                className="w-24 font-mono text-xs"
                value={rdpPort}
                onChange={(e) => setRdpPort(Number(e.target.value))}
              />
            </div>
          </SettingRow>
        </SectionCard>
      </AppModal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(o) => {
          if (!o) setDeleteTarget(null)
        }}
        tone="danger"
        title={isZh ? '删除转发规则' : `${t('common.delete')} ${t('tunnel.title')}`}
        description={
          deleteTarget
            ? isZh
              ? `确认删除并停止「${deleteTarget.name}」？`
              : `Delete and stop "${deleteTarget.name}"?`
            : ''
        }
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        onConfirm={() => {
          if (!deleteTarget) return
          void vaultOpsApi
            .deleteTunnelRule(deleteTarget.id)
            .then(() => {
              toast.success('已删除转发规则')
              setDeleteTarget(null)
              return refresh()
            })
            .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
        }}
      />
    </div>
  )
}

export default TunnelPanel
