import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronRight, Copy, Download, Eye, EyeOff,
  FileCode2, FolderCog, History, Plus, RefreshCw, RotateCcw, Save, Search, Server,
  ShieldAlert, ShieldCheck, ShieldOff, Terminal, Trash2, Undo2, Wrench
} from '@/components/icons'
import { HTTP_CLIENT_TEMPLATES, STDIO_CLIENT_TEMPLATES, formatBinaryShortLabel, renderClientConfigSnippet, resolveMcpBinaryPath, type McpTransportKind } from '@/lib/mcpConfigTemplates'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { cloneMcpPolicy, useMcpStore } from '@/stores/mcpStore'
import type { McpAccessLevel, McpAuditEntry, McpCallConfirmation, McpClientTarget, McpClientWritePreview, McpCustomRule, McpPolicy } from '@/types/arcssh'
import { McpAccessTree } from '@/components/mcp/McpAccessTree'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { SegmentedTabs, type SegmentedTabItem } from '@/components/ui/segmented-tabs'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge'
import { SETTING_CONTROL_WIDTH, SectionCard, SettingRow } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

type McpMainTab = 'connect' | 'tools' | 'access'

const MAIN_TABS: SegmentedTabItem<McpMainTab>[] = [
  { value: 'connect', label: '接入方式' },
  { value: 'tools', label: '能力与工具' },
  { value: 'access', label: '权限与安全' }
]

const TRANSPORT_TABS: SegmentedTabItem<McpTransportKind>[] = [
  { value: 'stdio', label: '本地 stdio' },
  { value: 'http', label: 'HTTP 服务' }
]

interface ToolCatalogItem {
  name: string
  title: string
  risk: 'read' | 'write' | 'high_risk'
  paramsSummary: string
}

const TOOL_GROUPS: Array<{ id: string; label: string; tools: ToolCatalogItem[] }> = [
  {
    id: 'discovery',
    label: '主机与发现',
    tools: [
      { name: 'arcssh_list_hosts', title: '列出可用主机', risk: 'read', paramsSummary: 'hostId / hostName（可选）' },
      { name: 'arcssh_host_status', title: '探测主机实时指标', risk: 'read', paramsSummary: 'hostId / hostName' },
      { name: 'arcssh_list_services', title: '查看已挂载服务', risk: 'read', paramsSummary: 'hostId / hostName（可选）' },
      { name: 'arcssh_discover_services', title: '扫描远端监听进程', risk: 'read', paramsSummary: 'hostId / hostName' }
    ]
  },
  {
    id: 'sftp',
    label: 'SFTP 文件',
    tools: [
      { name: 'arcssh_sftp_list', title: '列举远端目录', risk: 'read', paramsSummary: 'hostId / hostName, path, showHidden' },
      { name: 'arcssh_sftp_read', title: '读取远端文本文件', risk: 'read', paramsSummary: 'hostId / hostName, path（上限 256 KiB）' },
      { name: 'arcssh_sftp_tail', title: '分段读取大日志', risk: 'read', paramsSummary: 'hostId / hostName, path, lines / offsetBytes' },
      { name: 'arcssh_sftp_write', title: '写入远端文件', risk: 'write', paramsSummary: 'hostId / hostName, path, content' },
      { name: 'arcssh_sftp_relay', title: '跨主机传输文件', risk: 'write', paramsSummary: 'srcHostId, srcPath, dstHostId, dstPath' }
    ]
  },
  {
    id: 'ssh',
    label: 'SSH 命令',
    tools: [
      { name: 'arcssh_exec_readonly', title: '执行只读诊断命令', risk: 'read', paramsSummary: 'hostId / hostName, command' },
      { name: 'arcssh_exec', title: '执行远端命令', risk: 'high_risk', paramsSummary: 'hostId / hostName, command, timeoutSec' },
      { name: 'arcssh_exec_start', title: '后台启动长耗时命令', risk: 'high_risk', paramsSummary: 'hostId / hostName, command, timeoutSec（支持 1–1800 秒）' },
      { name: 'arcssh_exec_poll', title: '轮询异步命令输出', risk: 'read', paramsSummary: 'jobId, offset' },
      { name: 'arcssh_exec_stop', title: '中止异步远端命令', risk: 'write', paramsSummary: 'jobId' },
      { name: 'arcssh_exec_batch_readonly', title: '多机并发只读巡检', risk: 'read', paramsSummary: 'hostIds（2–20 台）, command, timeoutSec' }
    ]
  },
  {
    id: 'desktop',
    label: '桌面终端',
    tools: [
      { name: 'arcssh_open_terminal', title: '在桌面端打开终端', risk: 'read', paramsSummary: 'hostId / hostName, remoteDir' }
    ]
  }
]

const GLOBAL_ACCESS_CARDS: Array<{
  value: Exclude<McpAccessLevel, 'inherit' | 'none'>
  title: string
  tone: StatusTone
  summary: string
}> = [
  { value: 'read', title: '只读检查', tone: 'info', summary: '读文件、查日志与只读诊断' },
  { value: 'write', title: '标准读写', tone: 'warning', summary: '常规读写，高危命令需确认' },
  { value: 'full', title: '完全权限', tone: 'danger', summary: '额外允许访问受限文件和系统路径' }
]

const RISK_META: Record<ToolCatalogItem['risk'], { label: string; tone: StatusTone }> = {
  high_risk: { label: '高危', tone: 'danger' },
  write: { label: '读写', tone: 'warning' },
  read: { label: '只读', tone: 'info' }
}

const AUDIT_DECISION_MAP: Record<string, { label: string; tone: StatusTone }> = {
  allowed: { label: '允许', tone: 'success' },
  approved: { label: '人工放行', tone: 'success' },
  denied: { label: '人工拒绝', tone: 'warning' },
  policy_denied: { label: '策略拒绝', tone: 'warning' },
  timeout: { label: '审批超时', tone: 'warning' }
}

function dataDirModeLabel(mode?: string): { text: string; tone: StatusTone } {
  const m = (mode ?? 'standard').toLowerCase()
  if (m === 'portable') return { text: '便携模式', tone: 'warning' }
  if (m === 'env') return { text: '自定义目录', tone: 'info' }
  return { text: '标准安装', tone: 'success' }
}

function parseListInput(raw: string): string[] {
  return Array.from(new Set(raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)))
}

function formatTransportBadge(entry: McpAuditEntry): string {
  const t = (entry.transport || '').toLowerCase()
  if (t === 'http' || entry.callerSource === 'http-mcp') return 'HTTP'
  if (entry.callerSource === 'pi-agent-external') return 'Pi(外部)'
  if (t === 'pi' || entry.callerSource === 'pi-agent') return 'Pi'
  return 'stdio'
}

function UnitNumberInput({ value, min, max, unit, onChange }: { value: number; min: number; max: number; unit: string; onChange: (next: number) => void }) {
  return (
    <div className="relative flex w-28 items-center">
      <Input
        type="number" min={min} max={max} title={`范围 ${min}–${max} ${unit}`} value={value}
        onChange={(e) => onChange(Math.max(min, Math.min(max, Number(e.target.value) || min)))}
        className="w-full pr-8 text-right font-mono tabular-nums"
      />
      <span className="pointer-events-none absolute right-2.5 text-xs text-subtle-foreground select-none">{unit}</span>
    </div>
  )
}

function ClientTemplateCard({
  title, templates, selectedId, onSelect, configHint, formatLabel, content, onCopy, headerAction, warningText, footer
}: {
  title: string; templates: ReadonlyArray<{ id: string; name: string }>; selectedId: string; onSelect: (id: string) => void
  configHint: string; formatLabel?: string; content: string; onCopy: () => void; headerAction?: React.ReactNode
  warningText?: string; footer?: React.ReactNode
}) {
  return (
    <SectionCard
      title={title}
      padding="compact"
      action={
        <div className="flex items-center gap-3">
          {headerAction}
          <Button type="button" size="sm" variant="secondary" onClick={onCopy}>
            <Copy className="size-3.5" /><span>复制配置</span>
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {templates.map((tpl) => {
            const active = tpl.id === selectedId
            return (
              <button
                key={tpl.id} type="button" onClick={() => onSelect(tpl.id)}
                className={cn('h-7 rounded-md px-2.5 text-sm transition-[color,background-color,transform] duration-125 active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40', active ? 'bg-selected font-medium text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground')}
              >
                {tpl.name}
              </button>
            )
          })}
        </div>
        {warningText && (
          <div className="flex items-center gap-1.5 rounded-md bg-[var(--status-warning-bg)] px-3 py-1.5 text-sm text-warning">
            <AlertTriangle className="size-3.5 shrink-0" /><span>{warningText}</span>
          </div>
        )}
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="truncate font-mono">{configHint}</span>
          {formatLabel && <span className="shrink-0 font-mono uppercase">{formatLabel}</span>}
        </div>
        <pre className="selectable max-h-48 overflow-auto rounded-md border border-line-subtle bg-terminal p-3 font-mono text-sm leading-relaxed text-foreground">{content}</pre>
        {footer}
      </div>
    </SectionCard>
  )
}

export function McpSettingsPanel() {
  const { groups, hosts, mcpPseudonymize } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups,
      hosts: s.hosts,
      mcpPseudonymize: Boolean(s.prefs.mcpPseudonymize)
    }))
  )
  const [pseudonymBusy, setPseudonymBusy] = useState(false)
  const {
    policy, status, effectiveAccess, audit, diagnostics, clientTargets, lastTemplateClient, loading, saving, checking, installingBinary
  } = useMcpStore(
    useShallow((s) => ({
      policy: s.policy, status: s.status, effectiveAccess: s.effectiveAccess, audit: s.audit, diagnostics: s.diagnostics,
      clientTargets: s.clientTargets, lastTemplateClient: s.lastTemplateClient, loading: s.loading, saving: s.saving,
      checking: s.checking, installingBinary: s.installingBinary
    }))
  )

  const [viewMode, setViewMode] = useState<'settings' | 'audit'>('settings')
  const [mainTab, setMainTab] = useState<McpMainTab>('connect')
  const [transportTab, setTransportTab] = useState<McpTransportKind>('stdio')
  const [httpTemplateClient, setHttpTemplateClient] = useState('claude-code')
  const [embedPlainToken, setEmbedPlainToken] = useState(false)

  const [draft, setDraft] = useState<McpPolicy | null>(null)
  const [allowedHostsText, setAllowedHostsText] = useState('')
  const [allowedOriginsText, setAllowedOriginsText] = useState('')

  const [showToken, setShowToken] = useState(false)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [safetyOpen, setSafetyOpen] = useState(false)
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({})

  const [confirmGlobalFull, setConfirmGlobalFull] = useState(false)
  const [confirmClearAudit, setConfirmClearAudit] = useState(false)

  const [previewState, setPreviewState] = useState<McpClientWritePreview | null>(null)
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null)
  const [applyingClient, setApplyingClient] = useState(false)

  const [ruleName, setRuleName] = useState('')
  const [rulePattern, setRulePattern] = useState('')
  const [ruleRegex, setRuleRegex] = useState(false)
  const [ruleAction, setRuleAction] = useState<'require_approval' | 'deny'>('require_approval')

  const [auditHostFilter, setAuditHostFilter] = useState('__all')
  const [auditTransportFilter, setAuditTransportFilter] = useState('__all')
  const [auditDecisionFilter, setAuditDecisionFilter] = useState('__all')
  const [auditKeyword, setAuditKeyword] = useState('')
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null)

  useEffect(() => {
    void useMcpStore
      .getState()
      .loadAll()
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
  }, [])

  const syncedBaseRef = useRef('')
  const draftSerializedRef = useRef('')
  const savedSerialized = useMemo(() => (policy ? JSON.stringify(policy) : ''), [policy])
  const draftSerialized = useMemo(() => (draft ? JSON.stringify(draft) : ''), [draft])
  draftSerializedRef.current = draftSerialized

  const syncDraftFromSaved = (nextPolicy: McpPolicy) => {
    const cloned = cloneMcpPolicy(nextPolicy)
    const serialized = JSON.stringify(cloned)
    syncedBaseRef.current = serialized
    draftSerializedRef.current = serialized
    setDraft(cloned)
    setAllowedHostsText((cloned.http.allowedHosts ?? []).join('\n'))
    setAllowedOriginsText((cloned.http.allowedOrigins ?? []).join('\n'))
  }

  useEffect(() => {
    if (!policy || !savedSerialized) return
    const cur = draftSerializedRef.current
    if (!cur || cur === syncedBaseRef.current) {
      syncDraftFromSaved(policy)
      return
    }
    setDraft((prev) => {
      if (!prev) return prev
      if (prev.emergencyReadOnly === policy.emergencyReadOnly && prev.generation === policy.generation) return prev
      return { ...prev, emergencyReadOnly: policy.emergencyReadOnly, generation: policy.generation }
    })
  }, [policy, savedSerialized])

  const isDirty = Boolean(policy && draft && savedSerialized !== draftSerialized)

  const updateDraft = (updater: (next: McpPolicy) => void) => {
    setDraft((prev) => {
      if (!prev) return prev
      const next = cloneMcpPolicy(prev)
      updater(next)
      return next
    })
  }

  const handleApplyDraft = async () => {
    if (!draft) return
    if (draft.http.enabled && draft.http.allowRemote && ((draft.http.allowedHosts?.length ?? 0) === 0 || (draft.http.allowedOrigins?.length ?? 0) === 0)) {
      toast.warning('开启远程访问须配置 AllowedHosts 与 AllowedOrigins')
      setMainTab('connect')
      setTransportTab('http')
      return
    }
    try {
      const saved = await useMcpStore.getState().savePolicy(draft)
      syncDraftFromSaved(saved)
      toast.success('已应用 MCP 配置')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleOpenPreview = async (target: McpClientTarget, transport: McpTransportKind) => {
    setPreviewLoadingId(`${target.id}:${transport}`)
    try {
      setPreviewState(await useMcpStore.getState().previewClientConfig(target.id, transport))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setPreviewLoadingId(null)
    }
  }

  const handleConfirmApplyClient = async () => {
    if (!previewState || applyingClient) return
    setApplyingClient(true)
    try {
      const res = await useMcpStore.getState().applyClientConfig(previewState.clientId, previewState.transport)
      toast.success(res.backupPath ? `已写入 ${previewState.clientName}，已备份原配置` : res.message || `已写入 ${previewState.clientName}`)
      setPreviewState(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setApplyingClient(false)
    }
  }

  const handleCopyText = async (text: string, label: string) => {
    const ok = await copyTextCrossPlatform(text)
    if (ok) toast.success(`已复制${label}`)
    else toast.error(`复制${label}失败`)
  }

  const handleAddCustomRule = () => {
    if (!draft) return
    const name = ruleName.trim()
    const pattern = rulePattern.trim()
    if (!name || !pattern) {
      toast.warning('请填写规则名称与表达式')
      return
    }
    if (ruleRegex) {
      try {
        new RegExp(pattern)
      } catch {
        toast.error('正则表达式格式无效')
        return
      }
    }
    const nextRule: McpCustomRule = { id: `rule-${Date.now()}`, name, pattern, isRegex: ruleRegex, action: ruleAction, enabled: true }
    updateDraft((next) => {
      next.customRules = [...(next.customRules ?? []), nextRule]
    })
    setRuleName('')
    setRulePattern('')
  }

  const stdioRendered = useMemo(() => renderClientConfigSnippet(lastTemplateClient, 'stdio', status), [lastTemplateClient, status])
  const httpRendered = useMemo(
    () => renderClientConfigSnippet(httpTemplateClient, 'http', status, { embedPlainToken }),
    [httpTemplateClient, status, embedPlainToken]
  )
  const stdioTargets = useMemo(
    () => clientTargets.filter((t) => !t.supportedTransport?.length || t.supportedTransport.includes('stdio')),
    [clientTargets]
  )
  const httpTargets = useMemo(() => clientTargets.filter((t) => t.supportedTransport?.includes('http')), [clientTargets])

  const filteredAudit = useMemo(() => {
    const kw = auditKeyword.trim().toLowerCase()
    return audit.filter((entry) => {
      if (auditHostFilter !== '__all' && entry.hostId !== auditHostFilter) return false
      if (auditTransportFilter !== '__all' && formatTransportBadge(entry).toLowerCase() !== auditTransportFilter) return false
      if (auditDecisionFilter !== '__all' && entry.decision !== auditDecisionFilter) return false
      if (kw) {
        const hay = [entry.hostName, entry.hostId, entry.tool, entry.command, entry.summary, entry.clientName, entry.error].filter(Boolean).join(' ').toLowerCase()
        if (!hay.includes(kw)) return false
      }
      return true
    })
  }, [audit, auditHostFilter, auditTransportFilter, auditDecisionFilter, auditKeyword])

  if (!draft) {
    return (
      <div className="flex h-full min-h-64 items-center justify-center text-sm text-muted-foreground">
        {loading ? '正在加载配置' : '未能加载配置'}
      </div>
    )
  }

  const emergencyReadOnly = Boolean(policy?.emergencyReadOnly || status?.emergencyReadOnly)
  const resolvedBinPath = resolveMcpBinaryPath(status)
  const modeMeta = dataDirModeLabel(status?.dataDirMode)
  const httpEndpointDisplay = status?.httpEndpoint || `http://${draft.http.host}:${draft.http.port}${draft.http.path || '/mcp'}`

  return (
    <div className="flex h-full min-h-0 flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <StatusBadge dot tone={emergencyReadOnly ? 'danger' : status?.bridgeRunning || status?.httpRunning ? 'success' : 'neutral'}>
            {emergencyReadOnly ? '急停只读锁' : status?.bridgeRunning || status?.httpRunning ? 'MCP 已就绪' : '未就绪'}
          </StatusBadge>
          <span className="truncate font-mono text-sm text-muted-foreground" title={resolvedBinPath}>
            {formatBinaryShortLabel(status)}
          </span>
          {status?.stableBinaryInstalled && <StatusBadge tone="success">稳定版</StatusBadge>}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={checking}
            onClick={() =>
              void useMcpStore
                .getState()
                .recheckStatus()
                .then(() => toast.success('已刷新运行状态'))
                .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
            }
          >
            <RefreshCw className={cn('size-3.5', checking && 'animate-spin')} />
            <span>刷新状态</span>
          </Button>
          {viewMode === 'settings' ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                setViewMode('audit')
                void useMcpStore.getState().refreshAudit(200)
              }}
            >
              <History className="size-3.5" />
              <span>查看审计</span>
            </Button>
          ) : (
            <Button type="button" size="sm" variant="secondary" onClick={() => setViewMode('settings')}>
              <ArrowLeft className="size-3.5" />
              <span>返回设置</span>
            </Button>
          )}
        </div>
      </div>

      {viewMode === 'settings' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedTabs size="sm" items={MAIN_TABS} value={mainTab} onChange={setMainTab} />
              {mainTab === 'connect' && <SegmentedTabs size="sm" items={TRANSPORT_TABS} value={transportTab} onChange={setTransportTab} />}
            </div>
            {isDirty && <span className="text-sm font-medium text-warning">有未应用更改</span>}
          </div>

          {mainTab === 'connect' && transportTab === 'stdio' && (
            <div className="space-y-4">
              <SectionCard
                title="本地原生服务"
                padding="none"
                action={
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <StatusBadge tone={modeMeta.tone} className="whitespace-nowrap">{modeMeta.text}</StatusBadge>
                    <Button type="button" size="sm" variant="secondary" className="whitespace-nowrap" onClick={() => void handleCopyText(resolvedBinPath, '程序路径')}>
                      <Copy className="size-3.5" />
                      <span>复制路径</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="whitespace-nowrap"
                      disabled={installingBinary}
                      onClick={() =>
                        void useMcpStore
                          .getState()
                          .installBinary()
                          .then((res) => toast.success(res.message || `已同步到 ${res.targetPath}`))
                          .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                      }
                    >
                      <Download className="size-3.5" />
                      <span>{installingBinary ? '同步中' : status?.stableBinaryInstalled ? '同步文件' : '安装工具'}</span>
                    </Button>
                  </div>
                }
              >
                <div className="selectable border-b border-line-subtle bg-surface-1 px-3.5 py-2 font-mono text-sm break-all text-foreground">
                  {resolvedBinPath}
                </div>
                <SettingRow label="默认命令超时">
                  <UnitNumberInput
                    value={draft.defaultExecTimeoutSec || 30}
                    min={5}
                    max={300}
                    unit="秒"
                    onChange={(val) => updateDraft((next) => { next.defaultExecTimeoutSec = val })}
                  />
                </SettingRow>
              </SectionCard>

              {stdioTargets.length > 0 && (
                <SectionCard title="本机客户端写入" padding="none">
                  {stdioTargets.map((target) => {
                    const busy = previewLoadingId === `${target.id}:stdio`
                    return (
                      <div key={target.id} className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-base font-medium text-foreground">{target.name}</span>
                            <StatusBadge tone={target.configured ? 'success' : target.detected ? 'info' : 'neutral'}>
                              {target.configured ? '已配置' : target.detected ? '已检测' : '未检测到'}
                            </StatusBadge>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground" title={target.configPath}>
                            {target.configPath}
                          </div>
                        </div>
                        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void handleOpenPreview(target, 'stdio')}>
                          <FileCode2 className="size-3.5" />
                          <span>{busy ? '加载中' : '预览写入'}</span>
                        </Button>
                      </div>
                    )
                  })}
                </SectionCard>
              )}

              <ClientTemplateCard
                title="客户端配置模板 (stdio)"
                templates={STDIO_CLIENT_TEMPLATES}
                selectedId={stdioRendered.template.id}
                onSelect={(id) => useMcpStore.getState().setLastTemplateClient(id)}
                configHint={stdioRendered.template.configHint}
                formatLabel={stdioRendered.template.format}
                content={stdioRendered.content}
                onCopy={() => void handleCopyText(stdioRendered.content, `${stdioRendered.template.name} 配置`)}
              />
            </div>
          )}

          {mainTab === 'connect' && transportTab === 'http' && (
            <div className="space-y-4">
              <SectionCard
                title="HTTP 服务"
                padding="none"
                action={
                  <StatusBadge dot tone={status?.httpRunning ? 'success' : draft.http.enabled ? 'warning' : 'neutral'}>
                    {status?.httpRunning ? '监听中' : draft.http.enabled ? '待启动' : '已关闭'}
                  </StatusBadge>
                }
              >
                <SettingRow label="启用 HTTP 服务">
                  <Switch checked={draft.http.enabled} onCheckedChange={(checked) => updateDraft((next) => { next.http.enabled = checked; next.httpEnabled = checked })} />
                </SettingRow>
                <SettingRow label="监听地址">
                  <Input value={draft.http.host} onChange={(e) => updateDraft((next) => { next.http.host = e.target.value; next.httpHost = e.target.value })} className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')} />
                </SettingRow>
                <SettingRow label="监听端口">
                  <Input
                    type="number" min={1024} max={65535} value={draft.http.port}
                    onChange={(e) => { const port = Number(e.target.value) || 18930; updateDraft((next) => { next.http.port = port; next.httpPort = port }) }}
                    className={cn(SETTING_CONTROL_WIDTH.number, 'text-right font-mono tabular-nums')}
                  />
                </SettingRow>
                <SettingRow label="服务路径">
                  <Input value={draft.http.path || '/mcp'} onChange={(e) => updateDraft((next) => { next.http.path = e.target.value })} className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')} />
                </SettingRow>
                <SettingRow label="允许远程访问">
                  <Switch checked={Boolean(draft.http.allowRemote)} onCheckedChange={(checked) => updateDraft((next) => { next.http.allowRemote = checked })} />
                </SettingRow>

                {draft.http.allowRemote && (
                  <SettingRow label="远程访问白名单" wide>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {[
                        { label: '允许主机 (Host)', value: allowedHostsText, placeholder: '192.168.1.10:18930', onUpdate: (v: string) => { setAllowedHostsText(v); updateDraft((next) => { next.http.allowedHosts = parseListInput(v) }) } },
                        { label: '允许来源 (Origin)', value: allowedOriginsText, placeholder: 'https://client.example.com', onUpdate: (v: string) => { setAllowedOriginsText(v); updateDraft((next) => { next.http.allowedOrigins = parseListInput(v) }) } }
                      ].map((item) => (
                        <div key={item.label} className="space-y-1">
                          <div className="text-xs font-medium text-muted-foreground">{item.label}</div>
                          <Textarea rows={2} value={item.value} placeholder={item.placeholder} className="min-h-14 font-mono text-sm" onChange={(e) => item.onUpdate(e.target.value)} />
                        </div>
                      ))}
                    </div>
                  </SettingRow>
                )}

                {(status?.httpEndpoint || status?.httpToken) && (
                  <>
                    <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                      <span className="w-32 shrink-0 text-base text-muted-foreground">服务地址</span>
                      <span className="selectable min-w-0 flex-1 truncate font-mono text-sm text-foreground">
                        {httpEndpointDisplay}
                      </span>
                      <Button type="button" size="icon-sm" variant="ghost" title="复制地址" onClick={() => void handleCopyText(httpEndpointDisplay, '服务地址')}>
                        <Copy className="size-3.5" />
                      </Button>
                    </div>
                    {status?.httpToken && (
                      <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
                        <span className="w-32 shrink-0 text-base text-muted-foreground">访问密钥</span>
                        <span className="selectable min-w-0 flex-1 truncate font-mono text-sm text-muted-foreground">
                          {showToken ? status.httpToken : '••••••••••••••••••••'}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button type="button" size="icon-sm" variant="secondary" title={showToken ? '隐藏密钥' : '显示密钥'} onClick={() => setShowToken((v) => !v)}>
                            {showToken ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                          </Button>
                          <Button type="button" size="icon-sm" variant="secondary" title="复制密钥" onClick={() => void handleCopyText(status.httpToken, '访问密钥')}>
                            <Copy className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              void useMcpStore
                                .getState()
                                .rotateToken()
                                .then(() => toast.success('已轮换访问密钥'))
                                .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                            }
                          >
                            <RotateCcw className="size-3.5" />
                            <span>轮换密钥</span>
                          </Button>
                        </div>
                      </div>
                    )}
                  </>
                )}

                {status?.httpError && (
                  <div className="bg-[var(--status-danger-bg)] px-4 py-2.5 text-sm text-danger">{status.httpError}</div>
                )}
              </SectionCard>

              <ClientTemplateCard
                title="HTTP 客户端配置模板"
                templates={HTTP_CLIENT_TEMPLATES}
                selectedId={httpRendered.template.id}
                onSelect={setHttpTemplateClient}
                configHint={httpRendered.template.configHint}
                content={httpRendered.content}
                onCopy={() => void handleCopyText(httpRendered.content, `${httpRendered.template.name} HTTP 配置`)}
                headerAction={
                  httpRendered.template.supportsEnvToken ? (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-sm text-foreground select-none">
                      <Checkbox checked={embedPlainToken} onCheckedChange={(v) => setEmbedPlainToken(Boolean(v))} />
                      <span>填入明文密钥</span>
                    </label>
                  ) : undefined
                }
                warningText={
                  httpRendered.template.plainTokenWarning || embedPlainToken
                    ? '含明文密钥，切勿提交版本库'
                    : undefined
                }
                footer={
                  httpTargets.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 border-t border-line-subtle pt-2.5">
                      <span className="text-sm text-muted-foreground">快捷写入</span>
                      {httpTargets.map((target) => (
                        <Button
                          key={target.id}
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={previewLoadingId === `${target.id}:http`}
                          onClick={() => void handleOpenPreview(target, 'http')}
                        >
                          <FileCode2 className="size-3.5" />
                          <span>{target.name}</span>
                        </Button>
                      ))}
                    </div>
                  ) : undefined
                }
              />

              <SectionCard padding="none">
                <div className="flex min-h-11 items-center justify-between gap-2 px-4 py-2">
                  <button
                    type="button"
                    onClick={() => {
                      const next = !diagnosticsOpen
                      setDiagnosticsOpen(next)
                      if (next) void useMcpStore.getState().refreshDiagnostics()
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-base font-medium text-foreground transition-colors hover:text-brand"
                  >
                    {diagnosticsOpen ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
                    <span>运行诊断日志</span>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">({diagnostics.length})</span>
                  </button>
                  {diagnosticsOpen && (
                    <Button type="button" size="sm" variant="ghost" onClick={() => void useMcpStore.getState().refreshDiagnostics()}>
                      <RefreshCw className="size-3.5" />
                      <span>刷新日志</span>
                    </Button>
                  )}
                </div>

                {diagnosticsOpen && (
                  <div className="p-3">
                    {diagnostics.length === 0 ? (
                      <div className="py-3 text-center text-sm text-muted-foreground">暂无诊断日志</div>
                    ) : (
                      <pre className="selectable max-h-40 overflow-auto rounded-md border border-line-subtle bg-terminal p-2.5 font-mono text-xs leading-relaxed text-foreground">
                        {diagnostics.join('\n')}
                      </pre>
                    )}
                  </div>
                )}
              </SectionCard>
            </div>
          )}

          {mainTab === 'tools' && (
            <div className="space-y-4">
              {TOOL_GROUPS.map((group) => (
                <SectionCard key={group.id} title={group.label} padding="none">
                  {group.tools.map((tool) => {
                    const enabled = draft.enabledTools?.[tool.name] ?? true
                    const expanded = Boolean(expandedTools[tool.name])
                    const badge = RISK_META[tool.risk]
                    return (
                      <div key={tool.name} className={cn('px-4 py-2.5 transition-opacity', !enabled && 'opacity-55')}>
                        <div className="flex items-center justify-between gap-4">
                          <button
                            type="button"
                            onClick={() => setExpandedTools((prev) => ({ ...prev, [tool.name]: !prev[tool.name] }))}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            {expanded ? <ChevronDown className="size-3 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3 shrink-0 text-muted-foreground" />}
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <span className="shrink-0 truncate text-base font-medium text-foreground">{tool.title}</span>
                              <StatusBadge tone={badge.tone} className="shrink-0 whitespace-nowrap">{badge.label}</StatusBadge>
                              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{tool.name}</span>
                            </div>
                          </button>
                          <Switch
                            size="sm"
                            checked={enabled}
                            onCheckedChange={(checked) =>
                              updateDraft((next) => {
                                next.enabledTools = { ...(next.enabledTools ?? {}), [tool.name]: checked }
                              })
                            }
                          />
                        </div>
                        {expanded && <div className="mt-2 pl-5 font-mono text-xs text-muted-foreground">{tool.paramsSummary}</div>}
                      </div>
                    )
                  })}
                </SectionCard>
              ))}
            </div>
          )}

          {mainTab === 'access' && (
            <div className="space-y-4">
              {emergencyReadOnly && (
                <div className="flex items-center justify-between gap-3 rounded-lg bg-[var(--status-danger-bg)] px-4 py-2.5 text-base text-danger">
                  <div className="flex items-center gap-2 font-medium">
                    <ShieldOff className="size-4 shrink-0" />
                    <span>全局急停只读锁已生效，全部写操作已拦截</span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={saving}
                    onClick={() =>
                      void useMcpStore
                        .getState()
                        .setEmergencyReadOnly(false)
                        .then((saved) => {
                          syncDraftFromSaved(saved)
                          toast.success('已解除急停只读锁')
                        })
                        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                    }
                  >
                    解除锁定
                  </Button>
                </div>
              )}

              <SectionCard
                title="全局默认权限"
                padding="compact"
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant={draft.defaultAccess === 'none' ? 'secondary' : 'ghost'}
                    onClick={() => updateDraft((next) => { next.defaultAccess = 'none' })}
                  >
                    全部禁用
                  </Button>
                }
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {GLOBAL_ACCESS_CARDS.map((card) => {
                    const active = draft.defaultAccess === card.value
                    return (
                      <button
                        key={card.value}
                        type="button"
                        onClick={() => {
                          if (card.value === 'full' && draft.defaultAccess !== 'full') {
                            setConfirmGlobalFull(true)
                            return
                          }
                          updateDraft((next) => { next.defaultAccess = card.value })
                        }}
                        className={cn(
                          'flex flex-col items-start gap-1.5 rounded-md p-3 text-left transition-[color,background-color,box-shadow,transform] duration-125 active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                          active ? 'bg-selected ring-1 ring-brand/60' : 'bg-surface-1 hover:bg-hover'
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-base font-medium text-foreground">{card.title}</span>
                          <StatusBadge tone={card.tone} className="shrink-0 whitespace-nowrap">
                            {card.value === 'read' ? '只读' : card.value === 'write' ? '读写' : '完全'}
                          </StatusBadge>
                        </div>
                        <span className="text-sm leading-snug text-muted-foreground">{card.summary}</span>
                      </button>
                    )
                  })}
                </div>
              </SectionCard>

              <SectionCard title="主机与分组访问控制" padding="none">
                <McpAccessTree
                  draft={draft}
                  onChange={setDraft}
                  groups={groups}
                  hosts={hosts}
                  effectiveFallback={effectiveAccess}
                  onOpenHostAudit={(hostId) => {
                    setAuditHostFilter(hostId)
                    setViewMode('audit')
                    void useMcpStore.getState().refreshAudit(200)
                  }}
                />
              </SectionCard>

              <SectionCard title="传输数据脱敏" padding="none">
                <SettingRow
                  label="会话级双向 IP 假名脱敏"
                  description="输出返回给外部 AI 前自动替换为临时假名，执行命令前在本地内存精准还原"
                >
                  <Switch
                    checked={mcpPseudonymize}
                    disabled={pseudonymBusy}
                    onCheckedChange={(checked) => {
                      setPseudonymBusy(true)
                      void useMcpStore
                        .getState()
                        .setPseudonymize(checked)
                        .then(() =>
                          toast.success(
                            checked ? '已开启双向 IP 假名脱敏' : '已关闭双向 IP 假名脱敏'
                          )
                        )
                        .catch((err) =>
                          toast.error(err instanceof Error ? err.message : String(err))
                        )
                        .finally(() => setPseudonymBusy(false))
                    }}
                  />
                </SettingRow>
              </SectionCard>

              <SectionCard padding="none">
                <button
                  type="button"
                  onClick={() => setSafetyOpen((v) => !v)}
                  className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2 text-left transition-colors hover:bg-hover"
                >
                  <span className="flex items-center gap-2 text-base font-medium text-foreground">
                    {safetyOpen ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                    <ShieldCheck className="size-4 text-muted-foreground" />
                    <span>调用安全与自定义规则</span>
                  </span>
                  <span className="text-sm text-muted-foreground tabular-nums">
                    {draft.callConfirmation === 'high_risk' ? '高危确认' : draft.callConfirmation === 'write_and_high_risk' ? '写入与高危确认' : '关闭确认'}，{draft.customRules?.length ?? 0} 条规则
                  </span>
                </button>

                {safetyOpen && (
                  <>
                    <SettingRow label="人工审批策略">
                      <Select
                        value={draft.callConfirmation}
                        onValueChange={(v) => updateDraft((next) => { next.callConfirmation = v as McpCallConfirmation })}
                      >
                        <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="high_risk">高危操作确认</SelectItem>
                          <SelectItem value="write_and_high_risk">全部写入与高危操作确认</SelectItem>
                          <SelectItem value="off">关闭交互确认</SelectItem>
                        </SelectContent>
                      </Select>
                    </SettingRow>

                    <SettingRow label="审批等待超时">
                      <UnitNumberInput
                        value={draft.approvalTimeoutSec || 90}
                        min={15}
                        max={600}
                        unit="秒"
                        onChange={(val) => updateDraft((next) => { next.approvalTimeoutSec = val })}
                      />
                    </SettingRow>

                    <SettingRow label="自定义拦截规则" controlClassName="max-w-[78%] flex-1">
                      <div className="flex w-full flex-wrap items-center justify-end gap-2">
                        <Input value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder="规则名称" className="w-28 shrink-0" />
                        <Input
                          value={rulePattern}
                          onChange={(e) => setRulePattern(e.target.value)}
                          placeholder="关键词或正则，如 systemctl restart"
                          className="min-w-36 flex-1 font-mono"
                        />
                        <Select value={ruleAction} onValueChange={(v) => setRuleAction(v as 'require_approval' | 'deny')}>
                          <SelectTrigger className="w-auto min-w-28 shrink-0">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="require_approval">人工审核</SelectItem>
                            <SelectItem value="deny">直接禁止</SelectItem>
                          </SelectContent>
                        </Select>
                        <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-sm whitespace-nowrap text-foreground select-none">
                          <Checkbox checked={ruleRegex} onCheckedChange={(v) => setRuleRegex(Boolean(v))} />
                          <span>正则</span>
                        </label>
                        <Button type="button" size="md" variant="secondary" className="shrink-0" onClick={handleAddCustomRule}>
                          <Plus className="size-4" />
                          <span>添加规则</span>
                        </Button>
                      </div>
                    </SettingRow>

                    {(draft.customRules ?? []).length > 0 && (
                      <div className="divide-y divide-line-subtle bg-surface-1/50">
                        {(draft.customRules ?? []).map((rule) => (
                          <div key={rule.id} className="flex items-center justify-between gap-3 px-4 py-2">
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <Switch
                                size="sm"
                                className="shrink-0"
                                checked={rule.enabled}
                                onCheckedChange={(checked) =>
                                  updateDraft((next) => {
                                    next.customRules = (next.customRules ?? []).map((r) => (r.id === rule.id ? { ...r, enabled: checked } : r))
                                  })
                                }
                              />
                              <span className="shrink-0 truncate text-base font-medium text-foreground">{rule.name}</span>
                              <StatusBadge tone="neutral" className="shrink-0 whitespace-nowrap">{rule.isRegex ? '正则' : '关键词'}</StatusBadge>
                              <StatusBadge tone={rule.action === 'deny' ? 'danger' : 'warning'} className="shrink-0 whitespace-nowrap">
                                {rule.action === 'deny' ? '禁止' : '需审核'}
                              </StatusBadge>
                              <code className="min-w-0 flex-1 truncate rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs text-warning" title={rule.pattern}>
                                {rule.pattern}
                              </code>
                            </div>
                            <Button
                              type="button"
                              variant="destructive-ghost"
                              size="icon-sm"
                              title="删除规则"
                              onClick={() =>
                                updateDraft((next) => {
                                  next.customRules = (next.customRules ?? []).filter((r) => r.id !== rule.id)
                                })
                              }
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </SectionCard>
            </div>
          )}

          {isDirty && (
            <div className="sticky bottom-0 z-10 flex items-center justify-between gap-3 rounded-lg border border-line bg-surface-3 px-4 py-2.5 shadow-[var(--shadow-popover)]">
              <div className="flex items-center gap-2 text-base text-foreground">
                <FolderCog className="size-4 text-warning" />
                <span>有未应用的配置更改</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  size="md"
                  variant="secondary"
                  disabled={saving}
                  onClick={() => {
                    if (policy) {
                      syncDraftFromSaved(policy)
                      toast.info('已还原草稿')
                    }
                  }}
                >
                  <Undo2 className="size-3.5" />
                  <span>还原草稿</span>
                </Button>
                <Button type="button" size="md" disabled={saving} onClick={() => void handleApplyDraft()}>
                  <Save className="size-3.5" />
                  <span>{saving ? '应用中' : '应用配置'}</span>
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {[
              { value: auditHostFilter, onChange: setAuditHostFilter, placeholder: '全部主机', width: 'w-auto min-w-32 max-w-52', options: [{ value: '__all', label: '全部主机' }, ...hosts.map((h) => ({ value: h.id, label: h.name }))] },
              { value: auditTransportFilter, onChange: setAuditTransportFilter, placeholder: '方式', width: 'w-auto min-w-28', options: [{ value: '__all', label: '全部方式' }, { value: 'stdio', label: 'stdio' }, { value: 'http', label: 'HTTP' }, { value: 'pi', label: 'Pi 助手' }] },
              { value: auditDecisionFilter, onChange: setAuditDecisionFilter, placeholder: '结果', width: 'w-auto min-w-28', options: [{ value: '__all', label: '全部结果' }, { value: 'allowed', label: '允许' }, { value: 'approved', label: '人工放行' }, { value: 'denied', label: '人工拒绝' }, { value: 'policy_denied', label: '策略拒绝' }, { value: 'timeout', label: '审批超时' }, { value: 'error', label: '执行错误' }] }
            ].map((f, idx) => (
              <Select key={idx} value={f.value} onValueChange={f.onChange}>
                <SelectTrigger className={f.width}><SelectValue placeholder={f.placeholder} /></SelectTrigger>
                <SelectContent>{f.options.map((opt) => <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>)}</SelectContent>
              </Select>
            ))}

            <div className="relative min-w-32 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={auditKeyword} onChange={(e) => setAuditKeyword(e.target.value)} placeholder="搜索工具、命令或客户端" className="pl-8" />
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button type="button" size="md" variant="secondary" className="whitespace-nowrap" onClick={() => void useMcpStore.getState().refreshAudit(200)}>
                <RefreshCw className="size-3.5" /><span>刷新</span>
              </Button>
              <Button type="button" size="md" variant="destructive-outline" className="whitespace-nowrap" disabled={audit.length === 0} onClick={() => setConfirmClearAudit(true)}>
                <Trash2 className="size-3.5" /><span>清空</span>
              </Button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden rounded-lg border border-line-subtle bg-surface-2">
            {filteredAudit.length === 0 ? (
              <EmptyState compact icon={Terminal} title={audit.length === 0 ? '暂无调用审计记录' : '没有符合条件的记录'} />
            ) : (
              <table className="w-full table-fixed border-collapse text-left">
                <colgroup>
                  <col className="w-[106px]" />
                  <col className="w-[116px]" />
                  <col className="w-[104px]" />
                  <col />
                  <col className="w-[74px]" />
                  <col className="w-[68px]" />
                </colgroup>
                <thead className="sticky top-0 z-10 border-b border-line-subtle bg-surface-2 text-sm font-medium text-muted-foreground">
                  <tr className="h-8">
                    <th className="px-2.5 font-medium whitespace-nowrap text-center">时间</th>
                    <th className="px-2 font-medium whitespace-nowrap text-center">客户端</th>
                    <th className="px-2 font-medium whitespace-nowrap text-center">目标主机</th>
                    <th className="px-2 font-medium whitespace-nowrap text-left">工具与命令</th>
                    <th className="px-2 font-medium whitespace-nowrap text-center">判定</th>
                    <th className="px-2.5 font-medium whitespace-nowrap text-center">耗时</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-subtle">
                  {filteredAudit.map((entry) => (
                    <AuditRow
                      key={entry.id}
                      entry={entry}
                      expanded={expandedAuditId === entry.id}
                      decision={AUDIT_DECISION_MAP[entry.decision] ?? { label: '执行错误', tone: 'danger' }}
                      transportLabel={formatTransportBadge(entry)}
                      clientLabel={
                        entry.clientName
                          ? entry.clientVersion
                            ? `${entry.clientName} ${entry.clientVersion}`
                            : entry.clientName
                          : entry.callerSource
                      }
                      onToggle={() => setExpandedAuditId((cur) => (cur === entry.id ? null : entry.id))}
                    />
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmGlobalFull} onOpenChange={setConfirmGlobalFull} tone="warning" icon={<ShieldAlert className="size-4" />}
        title="授予全局完全权限" description="开启后全部主机均允许执行高危命令。" confirmText="确认授予" cancelText="取消"
        onConfirm={() => { updateDraft((next) => { next.defaultAccess = 'full' }); setConfirmGlobalFull(false) }}
      />

      <ConfirmDialog
        open={confirmClearAudit} onOpenChange={setConfirmClearAudit} tone="danger" icon={<Trash2 className="size-4" />}
        title="清空所有审计记录" description="清空后不可恢复。" confirmText="确认清空" cancelText="取消"
        onConfirm={async () => {
          try { await useMcpStore.getState().clearAudit(); setConfirmClearAudit(false); toast.success('已清空审计记录') }
          catch (err) { toast.error(err instanceof Error ? err.message : String(err)) }
        }}
      />

      <AppModal
        open={previewState !== null} onOpenChange={(open) => { if (!open) setPreviewState(null) }}
        title={previewState ? `写入配置预览（${previewState.clientName}）` : '写入配置预览'} description={previewState?.configPath}
        icon={<Wrench className="size-4" />} size="lg"
        footerLeft={<span className="text-sm text-muted-foreground">写入前自动创建 .bak 备份</span>}
        footerRight={
          <>
            <Button type="button" variant="secondary" size="lg" disabled={applyingClient} onClick={() => setPreviewState(null)}>取消</Button>
            <Button type="button" size="lg" disabled={applyingClient} onClick={() => void handleConfirmApplyClient()}>
              <Check className="size-4" /><span>{applyingClient ? '写入中' : '写入配置'}</span>
            </Button>
          </>
        }
      >
        {previewState && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {[
              { label: previewState.exists ? '当前内容' : '新建文件', text: previewState.before || '(空)', cls: 'text-muted-foreground', labelCls: 'text-muted-foreground' },
              { label: '写入后预览', text: previewState.after || previewState.snippet, cls: 'text-foreground', labelCls: 'text-success' }
            ].map((pane) => (
              <div key={pane.label} className="space-y-1.5">
                <div className={cn('text-sm font-medium', pane.labelCls)}>{pane.label}</div>
                <pre className={cn('selectable max-h-64 overflow-auto rounded-md border border-line-subtle bg-terminal p-2.5 font-mono text-xs leading-relaxed', pane.cls)}>{pane.text}</pre>
              </div>
            ))}
          </div>
        )}
      </AppModal>
    </div>
  )
}

function formatAuditShortTime(ts: number | string): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function AuditRow({ entry, expanded, decision, transportLabel, clientLabel, onToggle }: {
  entry: McpAuditEntry; expanded: boolean; decision: { label: string; tone: StatusTone }; transportLabel: string; clientLabel: string; onToggle: () => void
}) {
  return (
    <>
      <tr onClick={onToggle} className="cursor-pointer transition-colors hover:bg-hover">
        <td className="px-2.5 py-2 text-center font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums" title={new Date(entry.timestamp).toLocaleString()}>
          {formatAuditShortTime(entry.timestamp)}
        </td>
        <td className="px-2 py-2 text-center whitespace-nowrap">
          <div className="flex min-w-0 items-center justify-center gap-1">
            <StatusBadge tone="neutral" className="shrink-0 whitespace-nowrap">{transportLabel}</StatusBadge>
            <span className="min-w-0 truncate text-xs text-foreground" title={clientLabel}>{clientLabel}</span>
          </div>
        </td>
        <td className="px-2 py-2 text-center text-sm text-foreground">
          <span className="inline-flex max-w-full min-w-0 items-center justify-center gap-1" title={entry.hostName || entry.hostId || '—'}>
            <Server className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{entry.hostName || entry.hostId || '—'}</span>
          </span>
        </td>
        <td className="px-2 py-2 text-left">
          <div className="truncate font-mono text-sm text-info" title={entry.tool}>{entry.tool}</div>
          {(entry.command || entry.summary) && (
            <div className="truncate font-mono text-xs text-muted-foreground" title={entry.command || entry.summary}>
              {entry.command || entry.summary}
            </div>
          )}
        </td>
        <td className="px-2 py-2 text-center whitespace-nowrap">
          <StatusBadge tone={decision.tone} className="whitespace-nowrap">{decision.label}</StatusBadge>
        </td>
        <td className="px-2.5 py-2 text-center font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">{entry.durationMs} ms</td>
      </tr>
      {expanded && (
        <tr className="bg-surface-1">
          <td colSpan={6} className="px-4 py-3 text-left">
            <div className="space-y-2 text-sm">
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span>请求 ID：<code className="font-mono text-foreground">{entry.requestId || '—'}</code></span>
                <span>风险：<code className="font-mono text-foreground">{entry.risk || '—'}</code></span>
                {entry.approvalDecision && (
                  <span>审批：<span className="text-foreground">{entry.approvalDecision === 'approved_session' ? '本次会话放行同类' : entry.approvalDecision === 'cached_session' ? '沿用本次会话授权' : entry.approvalDecision}</span></span>
                )}
              </div>
              {[
                { label: '完整命令', text: entry.command },
                { label: '参数摘要', text: entry.summary }
              ].map((blk) => blk.text && (
                <div key={blk.label} className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">{blk.label}</div>
                  <pre className="selectable max-h-36 overflow-auto rounded-md border border-line-subtle bg-terminal p-2.5 font-mono text-xs whitespace-pre-wrap break-all text-foreground">{blk.text}</pre>
                </div>
              ))}
              {entry.error && (
                <div className="rounded-md bg-[var(--status-danger-bg)] px-2.5 py-1.5 font-mono text-xs break-all text-danger">
                  {entry.error}
                </div>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  )
}
