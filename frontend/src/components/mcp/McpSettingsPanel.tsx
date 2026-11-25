import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Folder,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Terminal,
  Trash2
} from 'lucide-react'
import { useHostsStore } from '@/stores/hostsStore'
import { useMcpStore } from '@/stores/mcpStore'
import type {
  McpAccessLevel,
  McpConfirmPolicy,
  McpCustomRule,
  McpPolicy
} from '@/types/arcssh'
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
import { StatusBadge } from '@/components/ui/status-badge'
import { FormField, SectionCard } from '@/components/ui/surface'
import { Switch } from '@/components/ui/switch'

type McpSubTab = 'connect' | 'access' | 'safety' | 'audit'

const MCP_SUB_TABS: SegmentedTabItem<McpSubTab>[] = [
  { value: 'connect', label: '客户端接入' },
  { value: 'access', label: '分级权限' },
  { value: 'safety', label: '审核规则' },
  { value: 'audit', label: '审计日志' }
]

const TOOL_CATALOG = [
  { name: 'arcssh_list_hosts', label: '列出受允许的 SSH 主机', risk: '只读' },
  { name: 'arcssh_host_status', label: '探测主机可达性与实时指标', risk: '只读' },
  { name: 'arcssh_list_services', label: '查看已挂载服务与状态', risk: '只读' },
  { name: 'arcssh_discover_services', label: '扫描远端监听进程与端口', risk: '只读' },
  { name: 'arcssh_sftp_list', label: '列举远端目录文件', risk: '只读' },
  { name: 'arcssh_sftp_read', label: '读取远端文本文件', risk: '只读' },
  { name: 'arcssh_sftp_write', label: '写入远端文本文件', risk: '读写 / 系统目录高危' },
  { name: 'arcssh_sftp_relay', label: '跨主机 SFTP 服务端直传', risk: '跨端读写' },
  { name: 'arcssh_exec', label: '执行远端 SSH Shell 命令', risk: '受策略与审核保护' }
] as const

const ACCESS_OPTIONS: Array<{ value: McpAccessLevel; label: string }> = [
  { value: 'none', label: '禁止访问 (none)' },
  { value: 'read', label: '只读检查 (read)' },
  { value: 'write', label: '标准运维读写 (write)' },
  { value: 'full', label: '完全权限含高危审核 (full)' }
]

function auditDecisionTone(decision: string): 'success' | 'warning' | 'danger' {
  if (decision === 'allowed' || decision === 'approved') return 'success'
  if (decision === 'denied' || decision === 'policy_denied' || decision === 'timeout') {
    return 'warning'
  }
  return 'danger'
}

/**
 * MCP 客户端接入模板、分级权限继承树、审核规则与审计日志面板
 */
export function McpSettingsPanel() {
  const { groups, hosts } = useHostsStore()
  const { policy, status, audit, loading, saving, loadAll, savePolicy, rotateToken, refreshAudit } =
    useMcpStore()

  const [subTab, setSubTab] = useState<McpSubTab>('connect')
  const [draft, setDraft] = useState<McpPolicy | null>(null)
  const [showToken, setShowToken] = useState(false)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})

  const [ruleName, setRuleName] = useState('')
  const [rulePattern, setRulePattern] = useState('')
  const [ruleRegex, setRuleRegex] = useState(false)
  const [ruleAction, setRuleAction] = useState<'require_approval' | 'deny'>('require_approval')

  useEffect(() => {
    void loadAll().catch((err) =>
      toast.error(err instanceof Error ? err.message : String(err))
    )
  }, [])

  useEffect(() => {
    if (policy) {
      setDraft({
        ...policy,
        groupRules: { ...(policy.groupRules ?? {}) },
        hostRules: { ...(policy.hostRules ?? {}) },
        enabledTools: { ...(policy.enabledTools ?? {}) },
        customRules: [...(policy.customRules ?? [])]
      })
    }
  }, [policy])

  const claudeConfigSnippet = useMemo(() => {
    const bin = status?.mcpBinaryPath || 'E:\\work_software\\ArcSSH\\arcssh-mcp.exe'
    return JSON.stringify(
      {
        mcpServers: {
          arcssh: {
            command: bin,
            args: [],
            env: status?.dataDir ? { ARCSSH_DATA_DIR: status.dataDir } : {}
          }
        }
      },
      null,
      2
    )
  }, [status])

  const codexTomlSnippet = useMemo(() => {
    const bin = (status?.mcpBinaryPath || 'E:\\work_software\\ArcSSH\\arcssh-mcp.exe').replace(
      /\\/g,
      '\\\\'
    )
    const dir = (status?.dataDir || '').replace(/\\/g, '\\\\')
    return `[mcp_servers.arcssh]\ncommand = "${bin}"\n${dir ? `env = { ARCSSH_DATA_DIR = "${dir}" }\n` : ''}`
  }, [status])

  const persistDraft = async (next: McpPolicy) => {
    setDraft(next)
    try {
      await savePolicy(next)
      toast.success('MCP 安全策略已保存')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const addCustomRule = async () => {
    if (!draft) return
    if (!ruleName.trim() || !rulePattern.trim()) {
      toast.warning('请填写规则名称与匹配表达式')
      return
    }
    const nextRule: McpCustomRule = {
      id: `rule-${Date.now()}`,
      name: ruleName.trim(),
      pattern: rulePattern.trim(),
      isRegex: ruleRegex,
      action: ruleAction,
      enabled: true
    }
    await persistDraft({
      ...draft,
      customRules: [...(draft.customRules ?? []), nextRule]
    })
    setRuleName('')
    setRulePattern('')
  }

  if (!draft) {
    return (
      <div className="flex h-full min-h-64 items-center justify-center text-xs text-muted-foreground">
        {loading ? '正在加载 MCP 配置...' : '未能加载 MCP 配置'}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3.5 text-xs">
      {/* Unified Segmented Sub-Tab Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedTabs
          size="sm"
          items={MCP_SUB_TABS}
          value={subTab}
          onChange={(tab) => {
            setSubTab(tab)
            if (tab === 'audit') void refreshAudit(100)
          }}
        />
        <div className="flex items-center gap-2">
          <StatusBadge dot tone={status?.bridgeRunning ? 'success' : 'danger'}>
            {status?.bridgeRunning ? '桌面审核桥已就绪' : '桌面桥未就绪'}
          </StatusBadge>
          {saving && <span className="text-[11px] text-muted-foreground">正在保存...</span>}
        </div>
      </div>

      {/* Tab 1: Connection & Client Templates */}
      {subTab === 'connect' && (
        <div className="space-y-3.5">
          <SectionCard
            title="本地原生 Stdio MCP 二进制"
            description="兼容 Claude Code、Codex、Cursor 及 Pi，调用均受运行中 ArcSSH 桌面审核与凭据隔离保护"
            action={
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  if (status?.mcpBinaryPath) {
                    void navigator.clipboard.writeText(status.mcpBinaryPath)
                    toast.success('已复制 arcssh-mcp.exe 路径')
                  }
                }}
              >
                <Copy className="size-3" />
                <span>复制绝对路径</span>
              </Button>
            }
            padding="compact"
          >
            <div className="selectable rounded-md border border-border/70 bg-terminal px-2.5 py-1.5 font-mono text-[11px] text-[var(--status-success-fg)] break-all">
              {status?.mcpBinaryPath || 'E:\\work_software\\ArcSSH\\arcssh-mcp.exe'}
            </div>
          </SectionCard>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <SectionCard
              title="Claude Code / Cursor 配置"
              action={
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    void navigator.clipboard.writeText(claudeConfigSnippet)
                    toast.success('已复制 JSON 配置')
                  }}
                >
                  <Copy className="size-3" />
                  <span>复制</span>
                </Button>
              }
              padding="compact"
            >
              <pre className="selectable max-h-36 overflow-auto rounded-md border border-border/70 bg-terminal p-2.5 font-mono text-[10.5px] text-foreground/85">
                {claudeConfigSnippet}
              </pre>
            </SectionCard>

            <SectionCard
              title="Codex config.toml 配置"
              action={
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    void navigator.clipboard.writeText(codexTomlSnippet)
                    toast.success('已复制 TOML 配置')
                  }}
                >
                  <Copy className="size-3" />
                  <span>复制</span>
                </Button>
              }
              padding="compact"
            >
              <pre className="selectable max-h-36 overflow-auto rounded-md border border-border/70 bg-terminal p-2.5 font-mono text-[10.5px] text-foreground/85">
                {codexTomlSnippet}
              </pre>
            </SectionCard>
          </div>

          <SectionCard
            title="本地 Streamable HTTP MCP 服务"
            description="仅监听本机回环地址，强制校验证书 Token 与 Host/Origin"
            action={
              <Switch
                checked={draft.httpEnabled}
                onCheckedChange={(checked) => void persistDraft({ ...draft, httpEnabled: checked })}
              />
            }
            padding="compact"
          >
            <div className="space-y-2.5">
              <div className="grid grid-cols-3 gap-2">
                <FormField label="监听地址">
                  <Input
                    value={draft.httpHost || '127.0.0.1'}
                    onChange={(e) => setDraft({ ...draft, httpHost: e.target.value })}
                    className="h-7 font-mono"
                  />
                </FormField>
                <FormField label="端口">
                  <Input
                    type="number"
                    min={1024}
                    max={65535}
                    value={draft.httpPort || 18930}
                    onChange={(e) =>
                      setDraft({ ...draft, httpPort: Number(e.target.value) || 18930 })
                    }
                    className="h-7 font-mono tabular-nums"
                  />
                </FormField>
                <div className="flex items-end">
                  <Button
                    size="sm"
                    variant="secondary"
                    className="h-7 w-full"
                    onClick={() => void persistDraft(draft)}
                  >
                    应用端口设置
                  </Button>
                </div>
              </div>

              {status?.httpEndpoint && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-terminal px-2.5 py-1.5 font-mono text-[11px]">
                  <StatusBadge dot tone={status.httpRunning ? 'success' : 'warning'}>
                    {status.httpRunning ? '监听中' : '未启动'}
                  </StatusBadge>
                  <span className="selectable flex-1 truncate">{status.httpEndpoint}</span>
                  {status.httpToken && (
                    <>
                      <span className="text-muted-foreground">
                        Bearer: {showToken ? status.httpToken : '••••••••••••••••'}
                      </span>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        onClick={() => setShowToken((v) => !v)}
                        title="显示或隐藏 Token"
                      >
                        {showToken ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        onClick={() => {
                          void navigator.clipboard.writeText(status.httpToken)
                          toast.success('已复制 Bearer Token')
                        }}
                        title="复制 Token"
                      >
                        <Copy className="size-3.5" />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        onClick={() =>
                          void rotateToken()
                            .then(() => toast.success('已轮换 HTTP MCP Token'))
                            .catch((err) =>
                              toast.error(err instanceof Error ? err.message : String(err))
                            )
                        }
                        title="轮换 Token"
                      >
                        <RotateCcw className="size-3.5" />
                      </Button>
                    </>
                  )}
                </div>
              )}
              {status?.httpError && (
                <div className="text-[11px] text-[var(--status-danger-fg)]">{status.httpError}</div>
              )}
            </div>
          </SectionCard>
        </div>
      )}

      {/* Tab 2: Access Control Tree & Tool Toggles */}
      {subTab === 'access' && (
        <div className="space-y-3.5">
          <SectionCard
            title="全局默认权限"
            description="继承优先级：单台主机覆盖 > 分组覆盖 > 全局默认"
            action={
              <Select
                value={draft.defaultAccess}
                onValueChange={(v) =>
                  void persistDraft({ ...draft, defaultAccess: v as McpAccessLevel })
                }
              >
                <SelectTrigger className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ACCESS_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          >
            <div />
          </SectionCard>

          <SectionCard title="分组与主机权限继承树" padding="compact">
            <div className="max-h-48 overflow-auto divide-y divide-border/60 rounded-md border border-border/70 bg-background/55">
              {groups.map((grp) => {
                const grpHosts = hosts.filter((h) => h.groupId === grp.id)
                const grpRule = draft.groupRules[grp.id]
                const expanded = expandedGroups[grp.id] ?? true
                return (
                  <div key={grp.id} className="p-2">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedGroups((p) => ({ ...p, [grp.id]: !expanded }))
                        }
                        className="flex items-center gap-1.5 font-medium text-foreground"
                      >
                        {expanded ? (
                          <ChevronDown className="size-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="size-3.5 text-muted-foreground" />
                        )}
                        <Folder className="size-3.5 text-[var(--status-warning-fg)]" />
                        <span>{grp.name}</span>
                        <span className="text-[11px] text-muted-foreground tabular-nums">
                          ({grpHosts.length})
                        </span>
                      </button>
                      <Select
                        value={grpRule ?? '__inherit'}
                        onValueChange={(v) => {
                          const nextRules = { ...draft.groupRules }
                          if (v === '__inherit') delete nextRules[grp.id]
                          else nextRules[grp.id] = v as McpAccessLevel
                          void persistDraft({ ...draft, groupRules: nextRules })
                        }}
                      >
                        <SelectTrigger size="sm" className="w-44 text-[11px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__inherit">继承全局 ({draft.defaultAccess})</SelectItem>
                          {ACCESS_OPTIONS.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    {expanded && grpHosts.length > 0 && (
                      <div className="mt-1.5 space-y-1 pl-6">
                        {grpHosts.map((h) => (
                          <div key={h.id} className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 truncate text-[11px]">
                              <Server className="size-3 text-muted-foreground" />
                              <span>{h.name}</span>
                              <span className="font-mono text-muted-foreground">{h.host}</span>
                            </span>
                            <Select
                              value={draft.hostRules[h.id] ?? '__inherit'}
                              onValueChange={(v) => {
                                const nextRules = { ...draft.hostRules }
                                if (v === '__inherit') delete nextRules[h.id]
                                else nextRules[h.id] = v as McpAccessLevel
                                void persistDraft({ ...draft, hostRules: nextRules })
                              }}
                            >
                              <SelectTrigger size="sm" className="w-44 text-[11px]">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="__inherit">
                                  继承 ({grpRule ?? draft.defaultAccess})
                                </SelectItem>
                                {ACCESS_OPTIONS.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}

              {hosts
                .filter((h) => !h.groupId || !groups.some((g) => g.id === h.groupId))
                .map((h) => (
                  <div key={h.id} className="flex items-center justify-between gap-2 p-2">
                    <span className="flex items-center gap-1.5 truncate text-[11px]">
                      <Server className="size-3 text-muted-foreground" />
                      <span>{h.name}</span>
                      <span className="font-mono text-muted-foreground">{h.host}</span>
                    </span>
                    <Select
                      value={draft.hostRules[h.id] ?? '__inherit'}
                      onValueChange={(v) => {
                        const nextRules = { ...draft.hostRules }
                        if (v === '__inherit') delete nextRules[h.id]
                        else nextRules[h.id] = v as McpAccessLevel
                        void persistDraft({ ...draft, hostRules: nextRules })
                      }}
                    >
                      <SelectTrigger size="sm" className="w-44 text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__inherit">继承全局 ({draft.defaultAccess})</SelectItem>
                        {ACCESS_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
            </div>
          </SectionCard>

          <SectionCard title="开放工具能力开关" padding="compact">
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {TOOL_CATALOG.map((tool) => {
                const enabled = draft.enabledTools[tool.name] ?? true
                return (
                  <label
                    key={tool.name}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-border/70 bg-background/55 px-2.5 py-1.5 transition-colors hover:border-border"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] truncate text-foreground">
                        {tool.name}
                      </div>
                      <div className="text-[10.5px] text-muted-foreground truncate">
                        {tool.label} ({tool.risk})
                      </div>
                    </div>
                    <Switch
                      size="sm"
                      checked={enabled}
                      onCheckedChange={(checked) =>
                        void persistDraft({
                          ...draft,
                          enabledTools: { ...draft.enabledTools, [tool.name]: checked }
                        })
                      }
                    />
                  </label>
                )
              })}
            </div>
          </SectionCard>
        </div>
      )}

      {/* Tab 3: Safety & Custom Approval Rules */}
      {subTab === 'safety' && (
        <div className="space-y-3.5">
          <SectionCard title="执行确认策略" padding="compact">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label="高危与特权命令审核方式">
                <Select
                  value={draft.confirmPolicy}
                  onValueChange={(v) =>
                    void persistDraft({ ...draft, confirmPolicy: v as McpConfirmPolicy })
                  }
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="high_risk">高危命令弹窗确认（推荐）</SelectItem>
                    <SelectItem value="confirm_full_tools">全部 Full 级命令确认</SelectItem>
                    <SelectItem value="off">关闭交互确认（仅按访问级别）</SelectItem>
                  </SelectContent>
                </Select>
              </FormField>

              <FormField label="审核等待超时（秒）">
                <div className="flex gap-2">
                  <Input
                    type="number"
                    min={15}
                    max={600}
                    value={draft.approvalTimeoutSec || 120}
                    onChange={(e) =>
                      setDraft({ ...draft, approvalTimeoutSec: Number(e.target.value) || 120 })
                    }
                    className="font-mono tabular-nums"
                  />
                  <Button size="default" variant="secondary" onClick={() => void persistDraft(draft)}>
                    保存
                  </Button>
                </div>
              </FormField>
            </div>
          </SectionCard>

          <SectionCard
            title="自定义特殊命令审核规则"
            description="仅能提升风险或要求人工审核 / 直接禁止，不能放宽既有的访问控制策略"
            action={<ShieldCheck className="size-4 text-primary" />}
            padding="compact"
          >
            <div className="space-y-2.5">
              <div className="grid grid-cols-12 gap-2 items-center">
                <Input
                  value={ruleName}
                  onChange={(e) => setRuleName(e.target.value)}
                  placeholder="规则名，如：生产重启拦截"
                  className="col-span-3 h-7"
                />
                <Input
                  value={rulePattern}
                  onChange={(e) => setRulePattern(e.target.value)}
                  placeholder="关键词或正则，如：systemctl restart|shutdown"
                  className="col-span-4 h-7 font-mono"
                />
                <Select
                  value={ruleAction}
                  onValueChange={(v) => setRuleAction(v as 'require_approval' | 'deny')}
                >
                  <SelectTrigger size="sm" className="col-span-2 w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="require_approval">人工审核</SelectItem>
                    <SelectItem value="deny">直接禁止</SelectItem>
                  </SelectContent>
                </Select>
                <label className="col-span-1 flex cursor-pointer items-center justify-center gap-1.5 text-[11px]">
                  <Checkbox
                    checked={ruleRegex}
                    onCheckedChange={(checked) => setRuleRegex(Boolean(checked))}
                  />
                  <span>正则</span>
                </label>
                <Button size="sm" className="col-span-2 h-7" onClick={() => void addCustomRule()}>
                  <Plus className="size-3.5" />
                  <span>添加</span>
                </Button>
              </div>

              <div className="max-h-48 overflow-auto divide-y divide-border/60 rounded-md border border-border/70 bg-background/55">
                {(draft.customRules ?? []).length === 0 ? (
                  <EmptyState
                    compact
                    title="暂无自定义规则"
                    description="内置默认拦截 rm -rf、mkfs、dd、kill、systemctl stop/restart 等高危指令"
                  />
                ) : (
                  draft.customRules.map((rule) => (
                    <div key={rule.id} className="flex items-center justify-between gap-2 px-3 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <Switch
                          size="sm"
                          checked={rule.enabled}
                          onCheckedChange={(checked) =>
                            void persistDraft({
                              ...draft,
                              customRules: draft.customRules.map((r) =>
                                r.id === rule.id ? { ...r, enabled: checked } : r
                              )
                            })
                          }
                        />
                        <span className="font-medium truncate">{rule.name}</span>
                        <code className="max-w-52 truncate rounded border border-border/60 bg-muted/75 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--status-warning-fg)]">
                          {rule.pattern}
                        </code>
                        <StatusBadge tone="neutral">
                          {rule.isRegex ? '正则' : '关键词'}
                        </StatusBadge>
                        <StatusBadge tone={rule.action === 'deny' ? 'danger' : 'warning'}>
                          {rule.action === 'deny' ? '禁止' : '需审核'}
                        </StatusBadge>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="text-destructive/80 hover:text-destructive"
                        onClick={() =>
                          void persistDraft({
                            ...draft,
                            customRules: draft.customRules.filter((r) => r.id !== rule.id)
                          })
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </SectionCard>
        </div>
      )}

      {/* Tab 4: Audit Log */}
      {subTab === 'audit' && (
        <SectionCard
          title="执行与审核审计日志"
          description={`最近 ${audit.length} 条 MCP / Pi 工具调用记录`}
          action={
            <Button size="xs" variant="outline" onClick={() => void refreshAudit(100)}>
              <RefreshCw className="size-3" />
              <span>刷新</span>
            </Button>
          }
        >
          <div className="max-h-96 overflow-auto">
            {audit.length === 0 ? (
              <EmptyState
                compact
                icon={Terminal}
                title="暂无审计记录"
                description="当外部 MCP 客户端或内置 Pi Agent 调用主机工具时，此处将保留可追溯日志"
              />
            ) : (
              <table className="w-full border-collapse text-left text-[11px]">
                <thead className="sticky top-0 border-b border-border/80 bg-card text-muted-foreground">
                  <tr className="h-7.5">
                    <th className="px-3">时间</th>
                    <th className="px-2.5">来源</th>
                    <th className="px-2.5">主机</th>
                    <th className="px-2.5">工具与命令</th>
                    <th className="px-2.5">判定结果</th>
                    <th className="px-3 text-right">耗时</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {audit.map((entry) => (
                    <tr key={entry.id} className="hover:bg-accent/35">
                      <td className="px-3 py-2 whitespace-nowrap font-mono text-[10.5px] text-muted-foreground tabular-nums">
                        {new Date(entry.timestamp).toLocaleTimeString()}
                      </td>
                      <td className="px-2.5 py-2 whitespace-nowrap">
                        <StatusBadge tone="neutral">{entry.callerSource}</StatusBadge>
                      </td>
                      <td className="px-2.5 py-2 max-w-28 truncate">
                        {entry.hostName || entry.hostId || '--'}
                      </td>
                      <td className="px-2.5 py-2 max-w-64">
                        <div className="font-mono text-[var(--status-info-fg)]">{entry.tool}</div>
                        {entry.command && (
                          <div
                            className="truncate font-mono text-[10.5px] text-muted-foreground"
                            title={entry.command}
                          >
                            {entry.command}
                          </div>
                        )}
                      </td>
                      <td className="px-2.5 py-2 whitespace-nowrap">
                        <StatusBadge tone={auditDecisionTone(entry.decision)}>
                          {entry.decision}
                        </StatusBadge>
                        {entry.error && (
                          <div
                            className="mt-0.5 max-w-36 truncate text-[10px] text-[var(--status-danger-fg)]"
                            title={entry.error}
                          >
                            {entry.error}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-muted-foreground">
                        {entry.durationMs} ms
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </SectionCard>
      )}
    </div>
  )
}
