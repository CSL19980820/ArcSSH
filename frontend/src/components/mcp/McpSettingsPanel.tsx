import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  FolderCog,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Trash2,
  Undo2,
  Wrench
} from '@/components/icons'
import {
  HTTP_CLIENT_TEMPLATES,
  STDIO_CLIENT_TEMPLATES,
  formatBinaryShortLabel,
  renderClientConfigSnippet,
  resolveMcpBinaryPath,
  type McpTransportKind
} from '@/lib/mcpConfigTemplates'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { cloneMcpPolicy, useMcpStore } from '@/stores/mcpStore'
import type {
  McpAccessLevel,
  McpAuditEntry,
  McpCallConfirmation,
  McpClientTarget,
  McpClientWritePreview,
  McpCustomRule,
  McpPolicy
} from '@/types/arcssh'
import { McpAccessTree } from '@/components/mcp/McpAccessTree'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { SegmentedTabs, type SegmentedTabItem } from '@/components/ui/segmented-tabs'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge'
import {
  SETTING_CONTROL_WIDTH,
  SectionCard,
  SettingRow
} from '@/components/ui/surface'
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

interface ToolCatalogGroup {
  id: string
  label: string
  tools: ToolCatalogItem[]
}

const TOOL_GROUPS: ToolCatalogGroup[] = [
  {
    id: 'discovery',
    label: '主机与发现',
    tools: [
      {
        name: 'arcssh_list_hosts',
        title: '列出受允许主机',
        risk: 'read',
        paramsSummary: '可选 hostId / hostName 过滤，不返回凭据'
      },
      {
        name: 'arcssh_host_status',
        title: '探测主机实时指标',
        risk: 'read',
        paramsSummary: 'hostId / hostName，返回延迟、CPU、内存与磁盘状态'
      },
      {
        name: 'arcssh_list_services',
        title: '查看已挂载服务',
        risk: 'read',
        paramsSummary: '可选 hostId / hostName 过滤，返回端口与运行状态'
      },
      {
        name: 'arcssh_discover_services',
        title: '发现远端监听进程',
        risk: 'read',
        paramsSummary: 'hostId / hostName，扫描监听端口、工作目录与日志路径'
      }
    ]
  },
  {
    id: 'sftp',
    label: 'SFTP 文件',
    tools: [
      {
        name: 'arcssh_sftp_list',
        title: '列举远端目录',
        risk: 'read',
        paramsSummary: 'hostId / hostName, path, showHidden?（受目录白名单约束）'
      },
      {
        name: 'arcssh_sftp_read',
        title: '读取远端文本文件',
        risk: 'read',
        paramsSummary: 'hostId / hostName, path（含 256 KiB 截断与脱敏）'
      },
      {
        name: 'arcssh_sftp_tail',
        title: '尾读/分段读大日志',
        risk: 'read',
        paramsSummary: 'hostId / hostName, path, lines?(100-1000) 或 offsetBytes + maxBytes'
      },
      {
        name: 'arcssh_sftp_write',
        title: '原子写入远端文件',
        risk: 'write',
        paramsSummary: 'hostId / hostName, path, content（系统敏感路径触发高危审核）'
      },
      {
        name: 'arcssh_sftp_relay',
        title: '跨主机 SFTP 直传',
        risk: 'write',
        paramsSummary: 'srcHostId, srcPath, dstHostId, dstPath, timeoutSec?'
      }
    ]
  },
  {
    id: 'ssh',
    label: 'SSH 命令',
    tools: [
      {
        name: 'arcssh_exec_readonly',
        title: '执行只读诊断命令',
        risk: 'read',
        paramsSummary: 'hostId / hostName, command（仅放行静态只读白名单命令）'
      },
      {
        name: 'arcssh_exec',
        title: '执行远端 Shell 命令',
        risk: 'high_risk',
        paramsSummary: 'hostId / hostName, command, timeoutSec?（受分级权限与桌面审批保护）'
      }
    ]
  },
  {
    id: 'desktop',
    label: '桌面联动',
    tools: [
      {
        name: 'arcssh_open_terminal',
        title: '在桌面端打开主机终端',
        risk: 'read',
        paramsSummary: 'hostId / hostName, remoteDir?（需 ArcSSH 桌面端运行）'
      }
    ]
  }
]

const GLOBAL_ACCESS_CARDS: Array<{
  value: Exclude<McpAccessLevel, 'inherit' | 'none'>
  title: string
  tone: StatusTone
  summary: string
}> = [
  {
    value: 'read',
    title: '只读检查',
    tone: 'info',
    summary: '查看主机、读日志与只读诊断，禁止写入'
  },
  {
    value: 'write',
    title: '标准运维读写',
    tone: 'warning',
    summary: '允许常规文件写入、跨机传输与非高危命令'
  },
  {
    value: 'full',
    title: '完全权限',
    tone: 'danger',
    summary: '允许高危命令，仍受调用确认与只读/生产红线保护'
  }
]

function riskBadgeMeta(risk: ToolCatalogItem['risk']): { label: string; tone: StatusTone } {
  if (risk === 'high_risk') return { label: '高危', tone: 'danger' }
  if (risk === 'write') return { label: '读写', tone: 'warning' }
  return { label: '只读', tone: 'info' }
}

function dataDirModeLabel(mode?: string): { text: string; tone: StatusTone } {
  const m = (mode ?? 'standard').toLowerCase()
  if (m === 'portable') return { text: '便携模式', tone: 'warning' }
  if (m === 'env') return { text: '自定义目录', tone: 'info' }
  return { text: '标准安装', tone: 'success' }
}

function auditDecisionMeta(decision: string): { label: string; tone: StatusTone } {
  switch (decision) {
    case 'allowed':
      return { label: '允许', tone: 'success' }
    case 'approved':
      return { label: '人工放行', tone: 'success' }
    case 'denied':
      return { label: '人工拒绝', tone: 'warning' }
    case 'policy_denied':
      return { label: '策略拒绝', tone: 'warning' }
    case 'timeout':
      return { label: '审批超时', tone: 'warning' }
    default:
      return { label: '执行错误', tone: 'danger' }
  }
}

function parseListInput(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  )
}

function formatListInput(list?: string[]): string {
  return (list ?? []).join('\n')
}

function formatTransportBadge(entry: McpAuditEntry): string {
  const t = (entry.transport || '').toLowerCase()
  if (t === 'http' || entry.callerSource === 'http-mcp') return 'HTTP'
  if (t === 'pi' || entry.callerSource === 'pi-agent') return 'Pi'
  return 'stdio'
}

/**
 * SSH MCP 管理面板（单层分组结构，压平套娃）
 */
export function McpSettingsPanel() {
  const { groups, hosts } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups,
      hosts: s.hosts
    }))
  )

  const {
    policy,
    status,
    effectiveAccess,
    audit,
    diagnostics,
    clientTargets,
    lastTemplateClient,
    loading,
    saving,
    checking,
    installingBinary
  } = useMcpStore(
    useShallow((s) => ({
      policy: s.policy,
      status: s.status,
      effectiveAccess: s.effectiveAccess,
      audit: s.audit,
      diagnostics: s.diagnostics,
      clientTargets: s.clientTargets,
      lastTemplateClient: s.lastTemplateClient,
      loading: s.loading,
      saving: s.saving,
      checking: s.checking,
      installingBinary: s.installingBinary
    }))
  )

  const [viewMode, setViewMode] = useState<'settings' | 'audit'>('settings')
  const [mainTab, setMainTab] = useState<McpMainTab>('connect')
  const [transportTab, setTransportTab] = useState<McpTransportKind>('stdio')
  const [httpTemplateClient, setHttpTemplateClient] = useState<string>('claude-code')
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

  const [auditHostFilter, setAuditHostFilter] = useState<string>('__all')
  const [auditTransportFilter, setAuditTransportFilter] = useState<string>('__all')
  const [auditDecisionFilter, setAuditDecisionFilter] = useState<string>('__all')
  const [auditKeyword, setAuditKeyword] = useState('')
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null)

  useEffect(() => {
    void useMcpStore
      .getState()
      .loadAll()
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
  }, [])

  const syncedBaseRef = useRef<string>('')
  const draftSerializedRef = useRef<string>('')

  const savedSerialized = useMemo(() => (policy ? JSON.stringify(policy) : ''), [policy])
  const draftSerialized = useMemo(() => (draft ? JSON.stringify(draft) : ''), [draft])
  draftSerializedRef.current = draftSerialized

  const syncDraftFromSaved = (nextPolicy: McpPolicy) => {
    const cloned = cloneMcpPolicy(nextPolicy)
    const serialized = JSON.stringify(cloned)
    syncedBaseRef.current = serialized
    draftSerializedRef.current = serialized
    setDraft(cloned)
    setAllowedHostsText(formatListInput(cloned.http.allowedHosts))
    setAllowedOriginsText(formatListInput(cloned.http.allowedOrigins))
  }

  useEffect(() => {
    if (!policy || !savedSerialized) return
    const curDraftSerialized = draftSerializedRef.current
    if (!curDraftSerialized || curDraftSerialized === syncedBaseRef.current) {
      syncDraftFromSaved(policy)
      return
    }
    setDraft((prev) => {
      if (!prev) return prev
      if (
        prev.emergencyReadOnly === policy.emergencyReadOnly &&
        prev.generation === policy.generation
      ) {
        return prev
      }
      return {
        ...prev,
        emergencyReadOnly: policy.emergencyReadOnly,
        generation: policy.generation
      }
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
    if (draft.http.enabled && draft.http.allowRemote) {
      if (
        (draft.http.allowedHosts?.length ?? 0) === 0 ||
        (draft.http.allowedOrigins?.length ?? 0) === 0
      ) {
        toast.warning('开启远程访问时，必须同时配置 AllowedHosts 与 AllowedOrigins')
        setMainTab('connect')
        setTransportTab('http')
        return
      }
    }
    try {
      const saved = await useMcpStore.getState().savePolicy(draft)
      syncDraftFromSaved(saved)
      toast.success('MCP 配置已应用')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRevertDraft = () => {
    if (!policy) return
    syncDraftFromSaved(policy)
    toast.info('已还原未保存的草稿')
  }

  const handleRecheck = async () => {
    try {
      await useMcpStore.getState().recheckStatus()
      toast.success('已重新检测 MCP 运行环境')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleInstallBinary = async () => {
    try {
      const res = await useMcpStore.getState().installBinary()
      toast.success(res.message || `已同步到 ${res.targetPath}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleOpenPreview = async (target: McpClientTarget, transport: McpTransportKind) => {
    setPreviewLoadingId(`${target.id}:${transport}`)
    try {
      const preview = await useMcpStore
        .getState()
        .previewClientConfig(target.id, transport)
      setPreviewState(preview)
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
      const res = await useMcpStore
        .getState()
        .applyClientConfig(previewState.clientId, previewState.transport)
      toast.success(
        res.backupPath
          ? `已写入 ${previewState.clientName}，原配置已备份至 ${res.backupPath}`
          : res.message || `已写入 ${previewState.clientName} 配置`
      )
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
      toast.warning('请填写规则名称与匹配表达式')
      return
    }
    if (ruleRegex) {
      try {
        new RegExp(pattern)
      } catch {
        toast.error('正则表达式语法无效')
        return
      }
    }
    const nextRule: McpCustomRule = {
      id: `rule-${Date.now()}`,
      name,
      pattern,
      isRegex: ruleRegex,
      action: ruleAction,
      enabled: true
    }
    updateDraft((next) => {
      next.customRules = [...(next.customRules ?? []), nextRule]
    })
    setRuleName('')
    setRulePattern('')
  }

  const handleJumpHostAudit = (hostId: string) => {
    setAuditHostFilter(hostId)
    setViewMode('audit')
    void useMcpStore.getState().refreshAudit(200)
  }

  const stdioRendered = useMemo(
    () => renderClientConfigSnippet(lastTemplateClient, 'stdio', status),
    [lastTemplateClient, status]
  )

  const httpRendered = useMemo(
    () =>
      renderClientConfigSnippet(httpTemplateClient, 'http', status, {
        embedPlainToken
      }),
    [httpTemplateClient, status, embedPlainToken]
  )

  const stdioTargets = useMemo(
    () =>
      clientTargets.filter(
        (t) =>
          !t.supportedTransport ||
          t.supportedTransport.length === 0 ||
          t.supportedTransport.includes('stdio')
      ),
    [clientTargets]
  )

  const httpTargets = useMemo(
    () => clientTargets.filter((t) => t.supportedTransport?.includes('http')),
    [clientTargets]
  )

  const filteredAudit = useMemo(() => {
    const kw = auditKeyword.trim().toLowerCase()
    return audit.filter((entry) => {
      if (auditHostFilter !== '__all' && entry.hostId !== auditHostFilter) return false
      if (auditTransportFilter !== '__all') {
        const tr = formatTransportBadge(entry).toLowerCase()
        if (tr !== auditTransportFilter) return false
      }
      if (auditDecisionFilter !== '__all' && entry.decision !== auditDecisionFilter) return false
      if (kw) {
        const hay = [
          entry.hostName,
          entry.hostId,
          entry.tool,
          entry.command,
          entry.summary,
          entry.clientName,
          entry.error
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!hay.includes(kw)) return false
      }
      return true
    })
  }, [audit, auditHostFilter, auditTransportFilter, auditDecisionFilter, auditKeyword])

  if (!draft) {
    return (
      <div className="flex h-full min-h-64 items-center justify-center text-sm text-muted-foreground">
        {loading ? '正在加载 MCP 配置...' : '未能加载 MCP 配置'}
      </div>
    )
  }

  const emergencyReadOnly = Boolean(
    policy?.emergencyReadOnly || status?.emergencyReadOnly
  )
  const resolvedBinPath = resolveMcpBinaryPath(status)
  const modeMeta = dataDirModeLabel(status?.dataDirMode)
  const showHttpPlainWarning =
    Boolean(httpRendered.template.plainTokenWarning) || embedPlainToken

  const httpEndpointDisplay =
    status?.httpEndpoint ||
    `http://${draft.http.host}:${draft.http.port}${draft.http.path || '/mcp'}`

  return (
    <div className="flex h-full min-h-0 flex-col gap-5">
      {/* 顶栏无外框状态行 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <StatusBadge
            dot
            tone={
              emergencyReadOnly
                ? 'danger'
                : status?.bridgeRunning || status?.httpRunning
                  ? 'success'
                  : 'neutral'
            }
          >
            {emergencyReadOnly
              ? '急停只读锁'
              : status?.bridgeRunning || status?.httpRunning
                ? 'MCP 已就绪'
                : '未就绪'}
          </StatusBadge>
          <span
            className="truncate font-mono text-sm text-muted-foreground"
            title={resolvedBinPath}
          >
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
            onClick={() => void handleRecheck()}
          >
            <RefreshCw className={cn('size-3.5', checking && 'animate-spin')} />
            <span>重新检查</span>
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
              <span>调用审计</span>
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setViewMode('settings')}
            >
              <ArrowLeft className="size-3.5" />
              <span>返回设置</span>
            </Button>
          )}
        </div>
      </div>

      {viewMode === 'settings' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-5">
          {/* 一级分段导航 + 二级传输切换同排收口，减少层叠 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedTabs size="sm" items={MAIN_TABS} value={mainTab} onChange={setMainTab} />
              {mainTab === 'connect' && (
                <SegmentedTabs
                  size="sm"
                  items={TRANSPORT_TABS}
                  value={transportTab}
                  onChange={setTransportTab}
                />
              )}
            </div>
            {isDirty && (
              <span className="text-sm font-medium text-warning">有未应用的更改</span>
            )}
          </div>

          {/* 页签 1：接入方式 */}
          {mainTab === 'connect' && transportTab === 'stdio' && (
            <div className="space-y-6">
              <SectionCard
                title="本地原生二进制 (arcssh-mcp)"
                padding="none"
                action={
                  <div className="flex items-center gap-1.5">
                    <StatusBadge tone={modeMeta.tone}>{modeMeta.text}</StatusBadge>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => void handleCopyText(resolvedBinPath, '二进制路径')}
                    >
                      <Copy className="size-3.5" />
                      <span>复制路径</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={installingBinary}
                      onClick={() => void handleInstallBinary()}
                    >
                      <Download className="size-3.5" />
                      <span>
                        {installingBinary
                          ? '同步中...'
                          : status?.stableBinaryInstalled
                            ? '重新同步到 ~/.arcssh/bin'
                            : '安装到 ~/.arcssh/bin'}
                      </span>
                    </Button>
                  </div>
                }
              >
                <div className="selectable bg-surface-1 px-4 py-2.5 font-mono text-sm break-all text-success">
                  {resolvedBinPath}
                </div>
                <SettingRow label="默认命令超时">
                  <div className="relative flex w-28 items-center">
                    <Input
                      type="number"
                      min={5}
                      max={300}
                      title="范围 5–300 秒"
                      value={draft.defaultExecTimeoutSec || 30}
                      onChange={(e) =>
                        updateDraft((next) => {
                          next.defaultExecTimeoutSec = Math.max(
                            5,
                            Math.min(300, Number(e.target.value) || 30)
                          )
                        })
                      }
                      className="w-full pr-8 text-right font-mono tabular-nums"
                    />
                    <span className="pointer-events-none absolute right-2.5 text-xs text-subtle-foreground select-none">
                      秒
                    </span>
                  </div>
                </SettingRow>
              </SectionCard>

              {stdioTargets.length > 0 && (
                <SectionCard title="本机客户端一键写入" padding="none">
                  {stdioTargets.map((target) => {
                    const busy = previewLoadingId === `${target.id}:stdio`
                    return (
                      <div
                        key={target.id}
                        className="flex min-h-11 items-center justify-between gap-4 px-4 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-base font-medium text-foreground">
                              {target.name}
                            </span>
                            {target.configured ? (
                              <StatusBadge tone="success">已配置</StatusBadge>
                            ) : target.detected ? (
                              <StatusBadge tone="info">已检测</StatusBadge>
                            ) : (
                              <StatusBadge tone="neutral">未检测到</StatusBadge>
                            )}
                          </div>
                          <div
                            className="mt-0.5 truncate font-mono text-xs text-muted-foreground"
                            title={target.configPath}
                          >
                            {target.configPath}
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => void handleOpenPreview(target, 'stdio')}
                        >
                          <FileCode2 className="size-3.5" />
                          <span>{busy ? '加载...' : '预览写入'}</span>
                        </Button>
                      </div>
                    )
                  })}
                </SectionCard>
              )}

              <SectionCard
                title="客户端配置模板 (stdio)"
                padding="compact"
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      void handleCopyText(
                        stdioRendered.content,
                        `${stdioRendered.template.name} 配置`
                      )
                    }
                  >
                    <Copy className="size-3.5" />
                    <span>复制配置</span>
                  </Button>
                }
              >
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-1.5">
                    {STDIO_CLIENT_TEMPLATES.map((tpl) => {
                      const active = tpl.id === stdioRendered.template.id
                      return (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() =>
                            useMcpStore.getState().setLastTemplateClient(tpl.id)
                          }
                          className={cn(
                            'h-7 rounded-md px-2.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
                            active
                              ? 'bg-selected font-medium text-foreground'
                              : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                          )}
                        >
                          {tpl.name}
                        </button>
                      )
                    })}
                  </div>

                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="truncate font-mono">
                      {stdioRendered.template.configHint}
                    </span>
                    <span className="shrink-0 font-mono uppercase">
                      {stdioRendered.template.format}
                    </span>
                  </div>

                  <pre className="selectable max-h-48 overflow-auto rounded-md bg-terminal p-3 font-mono text-sm leading-relaxed text-foreground">
                    {stdioRendered.content}
                  </pre>
                </div>
              </SectionCard>
            </div>
          )}

          {mainTab === 'connect' && transportTab === 'http' && (
            <div className="space-y-6">
              <SectionCard
                title="Streamable HTTP 服务"
                padding="none"
                action={
                  <StatusBadge
                    dot
                    tone={
                      status?.httpRunning
                        ? 'success'
                        : draft.http.enabled
                          ? 'warning'
                          : 'neutral'
                    }
                  >
                    {status?.httpRunning ? '监听中' : draft.http.enabled ? '待启动' : '已关闭'}
                  </StatusBadge>
                }
              >
                <SettingRow label="启用 HTTP 服务">
                  <Switch
                    checked={draft.http.enabled}
                    onCheckedChange={(checked) =>
                      updateDraft((next) => {
                        next.http.enabled = checked
                        next.httpEnabled = checked
                      })
                    }
                  />
                </SettingRow>

                <SettingRow label="监听地址">
                  <Input
                    value={draft.http.host}
                    onChange={(e) =>
                      updateDraft((next) => {
                        next.http.host = e.target.value
                        next.httpHost = e.target.value
                      })
                    }
                    className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
                  />
                </SettingRow>

                <SettingRow label="监听端口">
                  <Input
                    type="number"
                    min={1024}
                    max={65535}
                    value={draft.http.port}
                    onChange={(e) => {
                      const port = Number(e.target.value) || 18930
                      updateDraft((next) => {
                        next.http.port = port
                        next.httpPort = port
                      })
                    }}
                    className={cn(SETTING_CONTROL_WIDTH.number, 'text-right font-mono tabular-nums')}
                  />
                </SettingRow>

                <SettingRow label="服务路径">
                  <Input
                    value={draft.http.path || '/mcp'}
                    onChange={(e) =>
                      updateDraft((next) => {
                        next.http.path = e.target.value
                      })
                    }
                    className={cn(SETTING_CONTROL_WIDTH.text, 'font-mono')}
                  />
                </SettingRow>

                <SettingRow label="允许非回环远程访问">
                  <Switch
                    checked={Boolean(draft.http.allowRemote)}
                    onCheckedChange={(checked) =>
                      updateDraft((next) => {
                        next.http.allowRemote = checked
                      })
                    }
                  />
                </SettingRow>

                {draft.http.allowRemote && (
                  <SettingRow label="远程访问白名单" wide>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-muted-foreground">
                          AllowedHosts
                        </div>
                        <Textarea
                          rows={2}
                          value={allowedHostsText}
                          placeholder="192.168.1.10:18930"
                          className="min-h-14 font-mono text-sm"
                          onChange={(e) => {
                            const val = e.target.value
                            setAllowedHostsText(val)
                            updateDraft((next) => {
                              next.http.allowedHosts = parseListInput(val)
                            })
                          }}
                        />
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs font-medium text-muted-foreground">
                          AllowedOrigins
                        </div>
                        <Textarea
                          rows={2}
                          value={allowedOriginsText}
                          placeholder="https://client.example.com"
                          className="min-h-14 font-mono text-sm"
                          onChange={(e) => {
                            const val = e.target.value
                            setAllowedOriginsText(val)
                            updateDraft((next) => {
                              next.http.allowedOrigins = parseListInput(val)
                            })
                          }}
                        />
                      </div>
                    </div>
                  </SettingRow>
                )}

                {(status?.httpEndpoint || status?.httpToken) && (
                  <>
                    <div className="flex min-h-11 items-center justify-between gap-4 px-4 py-2">
                      <span className="w-35 shrink-0 text-base text-muted-foreground">
                        端点地址
                      </span>
                      <span className="selectable min-w-0 flex-1 truncate font-mono text-sm text-foreground">
                        {httpEndpointDisplay}
                      </span>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        title="复制端点"
                        onClick={() => void handleCopyText(httpEndpointDisplay, 'HTTP 端点')}
                      >
                        <Copy className="size-3.5" />
                      </Button>
                    </div>

                    {status?.httpToken && (
                      <div className="flex min-h-11 items-center justify-between gap-4 px-4 py-2">
                        <span className="w-35 shrink-0 text-base text-muted-foreground">
                          Bearer Token
                        </span>
                        <span className="selectable min-w-0 flex-1 truncate font-mono text-sm text-muted-foreground">
                          {showToken ? status.httpToken : '••••••••••••••••••••'}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            title={showToken ? '隐藏 Token' : '显示 Token'}
                            onClick={() => setShowToken((v) => !v)}
                          >
                            {showToken ? (
                              <EyeOff className="size-3.5" />
                            ) : (
                              <Eye className="size-3.5" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            title="复制 Token"
                            onClick={() =>
                              void handleCopyText(status.httpToken, 'Bearer Token')
                            }
                          >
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
                                .then(() => toast.success('已轮换 HTTP Bearer Token'))
                                .catch((err) =>
                                  toast.error(err instanceof Error ? err.message : String(err))
                                )
                            }
                          >
                            <RotateCcw className="size-3.5" />
                            <span>轮换</span>
                          </Button>
                        </div>
                      </div>
                    )}
                  </>
                )}

                {status?.httpError && (
                  <div className="bg-[var(--status-danger-bg)] px-4 py-2.5 text-sm text-danger">
                    {status.httpError}
                  </div>
                )}
              </SectionCard>

              <SectionCard
                title="HTTP 客户端配置模板"
                padding="compact"
                action={
                  <div className="flex items-center gap-3">
                    {httpRendered.template.supportsEnvToken && (
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-sm text-foreground select-none">
                        <Checkbox
                          checked={embedPlainToken}
                          onCheckedChange={(v) => setEmbedPlainToken(Boolean(v))}
                        />
                        <span>填入明文 Token</span>
                      </label>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        void handleCopyText(
                          httpRendered.content,
                          `${httpRendered.template.name} HTTP 配置`
                        )
                      }
                    >
                      <Copy className="size-3.5" />
                      <span>复制配置</span>
                    </Button>
                  </div>
                }
              >
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-1.5">
                    {HTTP_CLIENT_TEMPLATES.map((tpl) => {
                      const active = tpl.id === httpRendered.template.id
                      return (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() => setHttpTemplateClient(tpl.id)}
                          className={cn(
                            'h-7 rounded-md px-2.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
                            active
                              ? 'bg-selected font-medium text-foreground'
                              : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                          )}
                        >
                          {tpl.name}
                        </button>
                      )
                    })}
                  </div>

                  {showHttpPlainWarning && (
                    <div className="flex items-center gap-1.5 rounded-md bg-[var(--status-warning-bg)] px-3 py-1.5 text-sm text-warning">
                      <AlertTriangle className="size-3.5 shrink-0" />
                      <span>当前配置含明文 Token，勿提交到版本库或公开分享。</span>
                    </div>
                  )}

                  <div className="font-mono text-xs text-muted-foreground">
                    {httpRendered.template.configHint}
                  </div>

                  <pre className="selectable max-h-48 overflow-auto rounded-md bg-terminal p-3 font-mono text-sm leading-relaxed text-foreground">
                    {httpRendered.content}
                  </pre>

                  {httpTargets.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 border-t border-line-subtle pt-2.5">
                      <span className="text-sm text-muted-foreground">快捷写入：</span>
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
                  )}
                </div>
              </SectionCard>

              {/* 诊断日志：修复非法嵌套按钮，折叠按钮与刷新按钮平级摆放 */}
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
                    {diagnosticsOpen ? (
                      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span>HTTP / Bridge 诊断日志</span>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      ({diagnostics.length})
                    </span>
                  </button>

                  {diagnosticsOpen && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void useMcpStore.getState().refreshDiagnostics()}
                    >
                      <RefreshCw className="size-3.5" />
                      <span>刷新</span>
                    </Button>
                  )}
                </div>

                {diagnosticsOpen && (
                  <div className="p-3">
                    {diagnostics.length === 0 ? (
                      <div className="py-3 text-center text-sm text-muted-foreground">
                        暂无诊断日志
                      </div>
                    ) : (
                      <pre className="selectable max-h-40 overflow-auto rounded-md bg-terminal p-2.5 font-mono text-xs leading-relaxed text-foreground">
                        {diagnostics.join('\n')}
                      </pre>
                    )}
                  </div>
                )}
              </SectionCard>
            </div>
          )}

          {/* 页签 2：能力与工具（单层分组列表，彻底消除内层子卡片套娃） */}
          {mainTab === 'tools' && (
            <div className="space-y-6">
              {TOOL_GROUPS.map((group) => (
                <SectionCard key={group.id} title={group.label} padding="none">
                  {group.tools.map((tool) => {
                    const enabled = draft.enabledTools?.[tool.name] ?? true
                    const expanded = Boolean(expandedTools[tool.name])
                    const badge = riskBadgeMeta(tool.risk)
                    return (
                      <div
                        key={tool.name}
                        className={cn(
                          'px-4 py-2.5 transition-opacity',
                          !enabled && 'opacity-55'
                        )}
                      >
                        <div className="flex items-center justify-between gap-4">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedTools((prev) => ({
                                ...prev,
                                [tool.name]: !prev[tool.name]
                              }))
                            }
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            {expanded ? (
                              <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                            )}
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="truncate text-base font-medium text-foreground">
                                  {tool.title}
                                </span>
                                <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                              </div>
                              <div className="truncate font-mono text-xs text-muted-foreground">
                                {tool.name}
                              </div>
                            </div>
                          </button>

                          <Switch
                            size="sm"
                            checked={enabled}
                            onCheckedChange={(checked) =>
                              updateDraft((next) => {
                                next.enabledTools = {
                                  ...(next.enabledTools ?? {}),
                                  [tool.name]: checked
                                }
                              })
                            }
                          />
                        </div>

                        {expanded && (
                          <div className="mt-2 pl-5 font-mono text-xs text-muted-foreground">
                            {tool.paramsSummary}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </SectionCard>
              ))}
            </div>
          )}

          {/* 页签 3：权限与安全 */}
          {mainTab === 'access' && (
            <div className="space-y-6">
              {emergencyReadOnly && (
                <div className="flex items-center justify-between gap-3 rounded-lg bg-[var(--status-danger-bg)] px-4 py-2.5 text-base text-danger">
                  <div className="flex items-center gap-2 font-medium">
                    <ShieldOff className="size-4 shrink-0" />
                    <span>全局急停只读锁已生效，所有主机写操作均已封顶为只读</span>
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
                        .catch((err) =>
                          toast.error(err instanceof Error ? err.message : String(err))
                        )
                    }
                  >
                    解除急停锁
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
                    onClick={() =>
                      updateDraft((next) => {
                        next.defaultAccess = 'none'
                      })
                    }
                  >
                    全部禁止 (none)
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
                          updateDraft((next) => {
                            next.defaultAccess = card.value
                          })
                        }}
                        className={cn(
                          'flex flex-col items-start gap-1.5 rounded-md p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
                          active
                            ? 'bg-selected ring-1 ring-brand/60'
                            : 'bg-surface-1 hover:bg-hover'
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-base font-medium text-foreground">
                            {card.title}
                          </span>
                          <StatusBadge tone={card.tone}>{card.value}</StatusBadge>
                        </div>
                        <span className="text-sm leading-snug text-muted-foreground">
                          {card.summary}
                        </span>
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
                  onOpenHostAudit={handleJumpHostAudit}
                />
              </SectionCard>

              <SectionCard padding="none">
                <button
                  type="button"
                  onClick={() => setSafetyOpen((v) => !v)}
                  className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2 text-left transition-colors hover:bg-hover"
                >
                  <span className="flex items-center gap-2 text-base font-medium text-foreground">
                    {safetyOpen ? (
                      <ChevronDown className="size-3.5 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 text-muted-foreground" />
                    )}
                    <ShieldCheck className="size-4 text-muted-foreground" />
                    <span>调用安全与自定义拦截规则</span>
                  </span>
                  <span className="text-sm text-muted-foreground tabular-nums">
                    {draft.callConfirmation === 'high_risk'
                      ? '高危确认'
                      : draft.callConfirmation === 'write_and_high_risk'
                        ? '写入与高危确认'
                        : '关闭确认'}{' '}
                    · {draft.customRules?.length ?? 0} 条规则
                  </span>
                </button>

                {safetyOpen && (
                  <>
                    <SettingRow label="桌面人工确认策略">
                      <Select
                        value={draft.callConfirmation}
                        onValueChange={(v) =>
                          updateDraft((next) => {
                            next.callConfirmation = v as McpCallConfirmation
                          })
                        }
                      >
                        <SelectTrigger className={SETTING_CONTROL_WIDTH.select}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="high_risk">高危操作逐次确认</SelectItem>
                          <SelectItem value="write_and_high_risk">
                            全部写入与高危操作确认
                          </SelectItem>
                          <SelectItem value="off">关闭交互确认</SelectItem>
                        </SelectContent>
                      </Select>
                    </SettingRow>

                    <SettingRow label="审批等待超时">
                      <div className="relative flex w-28 items-center">
                        <Input
                          type="number"
                          min={15}
                          max={600}
                          title="范围 15–600 秒"
                          value={draft.approvalTimeoutSec || 90}
                          onChange={(e) =>
                            updateDraft((next) => {
                              next.approvalTimeoutSec = Math.max(
                                15,
                                Math.min(600, Number(e.target.value) || 90)
                              )
                            })
                          }
                          className="w-full pr-8 text-right font-mono tabular-nums"
                        />
                        <span className="pointer-events-none absolute right-2.5 text-xs text-subtle-foreground select-none">
                          秒
                        </span>
                      </div>
                    </SettingRow>

                    {/* 自定义拦截规则：两行舒展布局，不再被 12 列网格挤爆折行 */}
                    <SettingRow label="自定义拦截规则" wide>
                      <div className="space-y-3">
                        <div className="space-y-2">
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-5">
                            <Input
                              value={ruleName}
                              onChange={(e) => setRuleName(e.target.value)}
                              placeholder="规则名称"
                              className="sm:col-span-2"
                            />
                            <Input
                              value={rulePattern}
                              onChange={(e) => setRulePattern(e.target.value)}
                              placeholder="关键词或正则，如 systemctl restart"
                              className="font-mono sm:col-span-3"
                            />
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-3">
                              <Select
                                value={ruleAction}
                                onValueChange={(v) =>
                                  setRuleAction(v as 'require_approval' | 'deny')
                                }
                              >
                                <SelectTrigger className="w-36">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="require_approval">人工审核</SelectItem>
                                  <SelectItem value="deny">直接禁止</SelectItem>
                                </SelectContent>
                              </Select>

                              <label className="inline-flex cursor-pointer items-center gap-1.5 text-sm text-foreground select-none">
                                <Checkbox
                                  checked={ruleRegex}
                                  onCheckedChange={(v) => setRuleRegex(Boolean(v))}
                                />
                                <span>使用正则</span>
                              </label>
                            </div>

                            <Button
                              type="button"
                              size="md"
                              variant="secondary"
                              onClick={handleAddCustomRule}
                            >
                              <Plus className="size-4" />
                              <span>添加规则</span>
                            </Button>
                          </div>
                        </div>

                        {(draft.customRules ?? []).length > 0 && (
                          <div className="divide-y divide-line-subtle rounded-md bg-surface-1">
                            {(draft.customRules ?? []).map((rule) => (
                              <div
                                key={rule.id}
                                className="flex items-center justify-between gap-2 px-3 py-2"
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <Switch
                                    size="sm"
                                    checked={rule.enabled}
                                    onCheckedChange={(checked) =>
                                      updateDraft((next) => {
                                        next.customRules = (next.customRules ?? []).map((r) =>
                                          r.id === rule.id ? { ...r, enabled: checked } : r
                                        )
                                      })
                                    }
                                  />
                                  <span className="truncate text-base font-medium text-foreground">
                                    {rule.name}
                                  </span>
                                  <code className="max-w-48 truncate rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs text-warning">
                                    {rule.pattern}
                                  </code>
                                  <StatusBadge tone="neutral">
                                    {rule.isRegex ? '正则' : '关键词'}
                                  </StatusBadge>
                                  <StatusBadge
                                    tone={rule.action === 'deny' ? 'danger' : 'warning'}
                                  >
                                    {rule.action === 'deny' ? '禁止' : '需审核'}
                                  </StatusBadge>
                                </div>
                                <Button
                                  type="button"
                                  variant="destructive-ghost"
                                  size="icon-sm"
                                  onClick={() =>
                                    updateDraft((next) => {
                                      next.customRules = (next.customRules ?? []).filter(
                                        (r) => r.id !== rule.id
                                      )
                                    })
                                  }
                                >
                                  <Trash2 className="size-3.5" />
                                </Button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </SettingRow>
                  </>
                )}
              </SectionCard>
            </div>
          )}

          {isDirty && (
            <div className="sticky bottom-0 z-10 flex items-center justify-between gap-3 rounded-lg bg-surface-3 px-4 py-2.5 shadow-[var(--shadow-popover)]">
              <div className="flex items-center gap-2 text-base text-foreground">
                <FolderCog className="size-4 text-warning" />
                <span>有未应用的 MCP 配置更改</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  size="md"
                  variant="secondary"
                  disabled={saving}
                  onClick={handleRevertDraft}
                >
                  <Undo2 className="size-3.5" />
                  <span>还原</span>
                </Button>
                <Button
                  type="button"
                  size="md"
                  disabled={saving}
                  onClick={() => void handleApplyDraft()}
                >
                  <Save className="size-3.5" />
                  <span>{saving ? '应用中...' : '应用更改'}</span>
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : (
        /* 调用审计独立视图 */
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={auditHostFilter} onValueChange={setAuditHostFilter}>
              <SelectTrigger className="w-36">
                <SelectValue placeholder="全部主机" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">全部主机</SelectItem>
                {hosts.map((h) => (
                  <SelectItem key={h.id} value={h.id}>
                    {h.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={auditTransportFilter} onValueChange={setAuditTransportFilter}>
              <SelectTrigger className="w-28">
                <SelectValue placeholder="传输方式" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">全部方式</SelectItem>
                <SelectItem value="stdio">stdio</SelectItem>
                <SelectItem value="http">HTTP</SelectItem>
                <SelectItem value="pi">Pi 助手</SelectItem>
              </SelectContent>
            </Select>

            <Select value={auditDecisionFilter} onValueChange={setAuditDecisionFilter}>
              <SelectTrigger className="w-28">
                <SelectValue placeholder="判定结果" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all">全部结果</SelectItem>
                <SelectItem value="allowed">允许</SelectItem>
                <SelectItem value="approved">人工放行</SelectItem>
                <SelectItem value="denied">人工拒绝</SelectItem>
                <SelectItem value="policy_denied">策略拒绝</SelectItem>
                <SelectItem value="timeout">审批超时</SelectItem>
                <SelectItem value="error">执行错误</SelectItem>
              </SelectContent>
            </Select>

            <div className="relative min-w-36 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={auditKeyword}
                onChange={(e) => setAuditKeyword(e.target.value)}
                placeholder="搜索工具、命令、客户端或报错"
                className="pl-8"
              />
            </div>

            <Button
              type="button"
              size="md"
              variant="secondary"
              onClick={() => void useMcpStore.getState().refreshAudit(200)}
            >
              <RefreshCw className="size-3.5" />
              <span>刷新</span>
            </Button>

            <Button
              type="button"
              size="md"
              variant="destructive-outline"
              disabled={audit.length === 0}
              onClick={() => setConfirmClearAudit(true)}
            >
              <Trash2 className="size-3.5" />
              <span>清空</span>
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-auto rounded-lg bg-surface-2">
            {filteredAudit.length === 0 ? (
              <EmptyState
                compact
                icon={Terminal}
                title={audit.length === 0 ? '暂无调用审计记录' : '没有符合条件的记录'}
              />
            ) : (
              <table className="w-full border-collapse text-center">
                <thead className="sticky top-0 z-10 border-b border-line-subtle bg-surface-2 text-sm font-medium text-muted-foreground">
                  <tr className="h-8">
                    <th className="px-3 text-center font-medium">时间</th>
                    <th className="px-2 text-center font-medium">客户端 / 传输</th>
                    <th className="px-2 text-center font-medium">目标主机</th>
                    <th className="px-2 text-center font-medium">工具与命令</th>
                    <th className="px-2 text-center font-medium">判定</th>
                    <th className="px-3 text-center font-medium">耗时</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-subtle">
                  {filteredAudit.map((entry) => {
                    const expanded = expandedAuditId === entry.id
                    const decision = auditDecisionMeta(entry.decision)
                    const transportLabel = formatTransportBadge(entry)
                    const clientLabel = entry.clientName
                      ? entry.clientVersion
                        ? `${entry.clientName} ${entry.clientVersion}`
                        : entry.clientName
                      : entry.callerSource
                    return (
                      <AuditRow
                        key={entry.id}
                        entry={entry}
                        expanded={expanded}
                        decision={decision}
                        transportLabel={transportLabel}
                        clientLabel={clientLabel}
                        onToggle={() =>
                          setExpandedAuditId((cur) => (cur === entry.id ? null : entry.id))
                        }
                      />
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmGlobalFull}
        onOpenChange={setConfirmGlobalFull}
        tone="warning"
        icon={<ShieldAlert className="size-4" />}
        title="确认将全局默认权限设为完全权限 (full)？"
        description="所有未单独覆盖的可见主机都将开放高危命令能力（高危仍会按调用安全策略触发桌面审批）。"
        confirmText="确认设置"
        cancelText="取消"
        onConfirm={() => {
          updateDraft((next) => {
            next.defaultAccess = 'full'
          })
          setConfirmGlobalFull(false)
        }}
      />

      <ConfirmDialog
        open={confirmClearAudit}
        onOpenChange={setConfirmClearAudit}
        tone="danger"
        icon={<Trash2 className="size-4" />}
        title="确认清空所有 MCP 调用审计记录？"
        description="清空后不可恢复。"
        confirmText="确认清空"
        cancelText="取消"
        onConfirm={async () => {
          try {
            await useMcpStore.getState().clearAudit()
            setConfirmClearAudit(false)
            toast.success('已清空 MCP 审计日志')
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          }
        }}
      />

      <AppModal
        open={previewState !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewState(null)
        }}
        title={previewState ? `写入配置预览 · ${previewState.clientName}` : '写入配置预览'}
        description={previewState?.configPath}
        icon={<Wrench className="size-4" />}
        size="lg"
        footerLeft={
          <span className="text-sm text-muted-foreground">
            写入前自动创建 .bak 备份，不破坏其他配置项
          </span>
        }
        footerRight={
          <>
            <Button
              type="button"
              variant="secondary"
              size="lg"
              disabled={applyingClient}
              onClick={() => setPreviewState(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="lg"
              disabled={applyingClient}
              onClick={() => void handleConfirmApplyClient()}
            >
              <Check className="size-4" />
              <span>{applyingClient ? '写入中...' : '确认写入'}</span>
            </Button>
          </>
        }
      >
        {previewState && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <div className="text-sm font-medium text-muted-foreground">
                {previewState.exists ? '当前内容' : '当前文件不存在（将新建）'}
              </div>
              <pre className="selectable max-h-64 overflow-auto rounded-md bg-terminal p-2.5 font-mono text-xs leading-relaxed text-muted-foreground">
                {previewState.before || '(空)'}
              </pre>
            </div>
            <div className="space-y-1.5">
              <div className="text-sm font-medium text-success">写入后预览</div>
              <pre className="selectable max-h-64 overflow-auto rounded-md bg-terminal p-2.5 font-mono text-xs leading-relaxed text-foreground">
                {previewState.after || previewState.snippet}
              </pre>
            </div>
          </div>
        )}
      </AppModal>
    </div>
  )
}

function AuditRow({
  entry,
  expanded,
  decision,
  transportLabel,
  clientLabel,
  onToggle
}: {
  entry: McpAuditEntry
  expanded: boolean
  decision: { label: string; tone: StatusTone }
  transportLabel: string
  clientLabel: string
  onToggle: () => void
}) {
  return (
    <>
      <tr onClick={onToggle} className="cursor-pointer transition-colors hover:bg-hover">
        <td className="px-3 py-2 text-center font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          {new Date(entry.timestamp).toLocaleString()}
        </td>
        <td className="px-2 py-2 text-center whitespace-nowrap">
          <div className="flex items-center justify-center gap-1.5">
            <StatusBadge tone="neutral">{transportLabel}</StatusBadge>
            <span className="max-w-28 truncate text-sm text-foreground" title={clientLabel}>
              {clientLabel}
            </span>
          </div>
        </td>
        <td className="max-w-28 truncate px-2 py-2 text-center text-sm text-foreground">
          <span className="inline-flex items-center justify-center gap-1">
            <Server className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{entry.hostName || entry.hostId || '—'}</span>
          </span>
        </td>
        <td className="max-w-60 px-2 py-2 text-left">
          <div className="truncate font-mono text-sm text-info">{entry.tool}</div>
          {(entry.command || entry.summary) && (
            <div className="truncate font-mono text-xs text-muted-foreground">
              {entry.command || entry.summary}
            </div>
          )}
        </td>
        <td className="px-2 py-2 text-center whitespace-nowrap">
          <StatusBadge tone={decision.tone}>{decision.label}</StatusBadge>
        </td>
        <td className="px-3 py-2 text-center font-mono text-xs text-muted-foreground tabular-nums">
          {entry.durationMs} ms
        </td>
      </tr>
      {expanded && (
        <tr className="bg-surface-1">
          <td colSpan={6} className="px-4 py-3">
            <div className="space-y-2 text-sm">
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span>
                  请求 ID: <code className="font-mono text-foreground">{entry.requestId || '—'}</code>
                </span>
                <span>
                  风险: <code className="font-mono text-foreground">{entry.risk || '—'}</code>
                </span>
                {entry.approvalDecision && (
                  <span>
                    审批决策:{' '}
                    <code className="font-mono text-foreground">{entry.approvalDecision}</code>
                  </span>
                )}
              </div>
              {entry.command && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">完整命令</div>
                  <pre className="selectable max-h-36 overflow-auto rounded-md bg-terminal p-2.5 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
                    {entry.command}
                  </pre>
                </div>
              )}
              {entry.summary && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">调用参数 / 摘要</div>
                  <pre className="selectable max-h-36 overflow-auto rounded-md bg-terminal p-2.5 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
                    {entry.summary}
                  </pre>
                </div>
              )}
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
