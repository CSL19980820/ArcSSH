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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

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

export function McpSettingsPanel() {
  const { groups, hosts } = useHostsStore()
  const { policy, status, audit, loading, saving, loadAll, savePolicy, rotateToken, refreshAudit } =
    useMcpStore()

  const [subTab, setSubTab] = useState<'connect' | 'access' | 'safety' | 'audit'>('connect')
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
      <div className="flex h-64 items-center justify-center text-xs text-muted-foreground">
        {loading ? '正在加载 MCP 配置...' : '未能加载 MCP 配置'}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3 text-xs">
      {/* Sub Tabs */}
      <div className="flex items-center justify-between border-b pb-2">
        <div className="flex items-center gap-1">
          {(
            [
              ['connect', '客户端接入'],
              ['access', '分级权限'],
              ['safety', '审核规则'],
              ['audit', '审计日志']
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setSubTab(key)
                if (key === 'audit') void refreshAudit(100)
              }}
              className={cn(
                'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                subTab === key
                  ? 'bg-primary/15 text-primary border border-primary/40'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <Badge
            variant="outline"
            className={
              status?.bridgeRunning
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-destructive/50 text-destructive'
            }
          >
            {status?.bridgeRunning ? '桌面审核桥已就绪' : '桌面桥未就绪'}
          </Badge>
          {saving && <span className="text-[11px] text-muted-foreground">正在保存...</span>}
        </div>
      </div>

      {/* Tab 1: Connection & Client Templates */}
      {subTab === 'connect' && (
        <div className="space-y-3">
          <div className="rounded-md border bg-card/50 p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">本地原生 Stdio MCP 二进制</span>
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
            </div>
            <div className="selectable rounded border bg-terminal px-2.5 py-1.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300 break-all">
              {status?.mcpBinaryPath || 'E:\\work_software\\ArcSSH\\arcssh-mcp.exe'}
            </div>
            <p className="text-[11px] text-muted-foreground">
              无需 Node.js，兼容 Claude Code、Codex、Cursor 及 Pi。所有调用均由运行中的 ArcSSH 桌面端执行权限判定、审核弹窗与凭据隔离；桌面关闭后自动拒绝调用。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="rounded-md border bg-card/50 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium">Claude Code / Cursor 配置</span>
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
              </div>
              <pre className="selectable max-h-40 overflow-auto rounded border bg-terminal p-2 font-mono text-[10.5px] text-foreground/80">
                {claudeConfigSnippet}
              </pre>
            </div>

            <div className="rounded-md border bg-card/50 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium">Codex config.toml 配置</span>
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
              </div>
              <pre className="selectable max-h-40 overflow-auto rounded border bg-terminal p-2 font-mono text-[10.5px] text-foreground/80">
                {codexTomlSnippet}
              </pre>
            </div>
          </div>

          {/* Streamable HTTP MCP */}
          <div className="rounded-md border bg-card/50 p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-medium">本地 Streamable HTTP MCP 服务</div>
                <div className="text-[11px] text-muted-foreground">
                  仅监听本机回环地址，强制校验证书 Token 与 Host/Origin
                </div>
              </div>
              <Switch
                checked={draft.httpEnabled}
                onCheckedChange={(checked) => void persistDraft({ ...draft, httpEnabled: checked })}
              />
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="space-y-1">
                <Label className="text-[11px]">监听地址</Label>
                <Input
                  value={draft.httpHost || '127.0.0.1'}
                  onChange={(e) => setDraft({ ...draft, httpHost: e.target.value })}
                  className="h-7 font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">端口</Label>
                <Input
                  type="number"
                  min={1024}
                  max={65535}
                  value={draft.httpPort || 18930}
                  onChange={(e) => setDraft({ ...draft, httpPort: Number(e.target.value) || 18930 })}
                  className="h-7 font-mono text-xs"
                />
              </div>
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
              <div className="flex flex-wrap items-center gap-2 rounded border bg-terminal px-2.5 py-1.5 font-mono text-[11px]">
                <Badge
                  variant="outline"
                  className={
                    status.httpRunning
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  }
                >
                  {status.httpRunning ? '监听中' : '未启动'}
                </Badge>
                <span className="selectable flex-1 truncate">{status.httpEndpoint}</span>
                {status.httpToken && (
                  <>
                    <span className="text-muted-foreground">
                      Bearer: {showToken ? status.httpToken : '••••••••••••••••'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowToken((v) => !v)}
                      title="显示或隐藏 Token"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      {showToken ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(status.httpToken)
                        toast.success('已复制 Bearer Token')
                      }}
                      title="复制 Token"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <Copy className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void rotateToken()
                          .then(() => toast.success('已轮换 HTTP MCP Token'))
                          .catch((err) =>
                            toast.error(err instanceof Error ? err.message : String(err))
                          )
                      }
                      title="轮换 Token"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <RotateCcw className="size-3.5" />
                    </button>
                  </>
                )}
              </div>
            )}
            {status?.httpError && (
              <div className="text-[11px] text-destructive">{status.httpError}</div>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Access Control Tree & Tool Toggles */}
      {subTab === 'access' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 rounded-md border bg-card/50 p-3">
            <div>
              <div className="font-medium">全局默认权限</div>
              <div className="text-[11px] text-muted-foreground">
                继承优先级：单台主机覆盖 &gt; 分组覆盖 &gt; 全局默认
              </div>
            </div>
            <Select
              value={draft.defaultAccess}
              onValueChange={(v) =>
                void persistDraft({ ...draft, defaultAccess: v as McpAccessLevel })
              }
            >
              <SelectTrigger className="h-8 w-56 text-xs">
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
          </div>

          <div className="rounded-md border bg-card/50 p-3 space-y-2">
            <div className="font-medium">分组与主机权限继承树</div>
            <div className="max-h-52 overflow-auto divide-y divide-border/50 rounded border bg-background/60">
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
                        className="flex items-center gap-1.5 font-medium"
                      >
                        {expanded ? (
                          <ChevronDown className="size-3.5" />
                        ) : (
                          <ChevronRight className="size-3.5" />
                        )}
                        <Folder className="size-3.5 text-amber-400" />
                        <span>{grp.name}</span>
                        <span className="text-[11px] text-muted-foreground">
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
                        <SelectTrigger className="h-6 w-44 text-[11px]">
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
                              <SelectTrigger className="h-6 w-44 text-[11px]">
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

              {hosts.filter((h) => !h.groupId || !groups.some((g) => g.id === h.groupId)).map((h) => (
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
                    <SelectTrigger className="h-6 w-44 text-[11px]">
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
          </div>

          <div className="rounded-md border bg-card/50 p-3 space-y-2">
            <div className="font-medium">开放工具能力开关</div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {TOOL_CATALOG.map((tool) => {
                const enabled = draft.enabledTools[tool.name] ?? true
                return (
                  <label
                    key={tool.name}
                    className="flex items-center justify-between gap-2 rounded border bg-background/60 px-2.5 py-1.5 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] truncate">{tool.name}</div>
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
          </div>
        </div>
      )}

      {/* Tab 3: Safety & Custom Approval Rules */}
      {subTab === 'safety' && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 rounded-md border bg-card/50 p-3">
            <div className="space-y-1.5">
              <Label>高危与特权命令审核方式</Label>
              <Select
                value={draft.confirmPolicy}
                onValueChange={(v) =>
                  void persistDraft({ ...draft, confirmPolicy: v as McpConfirmPolicy })
                }
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="high_risk">高危命令弹窗确认（推荐）</SelectItem>
                  <SelectItem value="confirm_full_tools">全部 Full 级命令确认</SelectItem>
                  <SelectItem value="off">关闭交互确认（仅按访问级别）</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label>审核等待超时（秒）</Label>
              <div className="flex gap-2">
                <Input
                  type="number"
                  min={15}
                  max={600}
                  value={draft.approvalTimeoutSec || 120}
                  onChange={(e) =>
                    setDraft({ ...draft, approvalTimeoutSec: Number(e.target.value) || 120 })
                  }
                  className="h-8 text-xs"
                />
                <Button size="sm" variant="secondary" onClick={() => void persistDraft(draft)}>
                  保存
                </Button>
              </div>
            </div>
          </div>

          <div className="rounded-md border bg-card/50 p-3 space-y-2.5">
            <div className="flex items-center gap-1.5 font-medium">
              <ShieldCheck className="size-4 text-primary" />
              <span>自定义特殊命令审核规则</span>
            </div>
            <p className="text-[11px] text-muted-foreground">
              自定义规则仅能提升风险或要求人工审核 / 直接禁止，不能放宽既有的访问控制策略。
            </p>

            <div className="grid grid-cols-12 gap-2">
              <Input
                value={ruleName}
                onChange={(e) => setRuleName(e.target.value)}
                placeholder="规则名，如：生产重启拦截"
                className="col-span-3 h-7 text-xs"
              />
              <Input
                value={rulePattern}
                onChange={(e) => setRulePattern(e.target.value)}
                placeholder="关键词或正则，如：systemctl restart|shutdown"
                className="col-span-4 h-7 font-mono text-xs"
              />
              <Select
                value={ruleAction}
                onValueChange={(v) => setRuleAction(v as 'require_approval' | 'deny')}
              >
                <SelectTrigger className="col-span-2 h-7 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="require_approval">人工审核</SelectItem>
                  <SelectItem value="deny">直接禁止</SelectItem>
                </SelectContent>
              </Select>
              <label className="col-span-1 flex items-center justify-center gap-1 text-[11px] cursor-pointer">
                <input
                  type="checkbox"
                  checked={ruleRegex}
                  onChange={(e) => setRuleRegex(e.target.checked)}
                />
                <span>正则</span>
              </label>
              <Button size="xs" className="col-span-2 h-7" onClick={() => void addCustomRule()}>
                <Plus className="size-3.5" />
                <span>添加</span>
              </Button>
            </div>

            <div className="max-h-44 overflow-auto divide-y divide-border/50 rounded border bg-background/60">
              {(draft.customRules ?? []).length === 0 ? (
                <div className="py-6 text-center text-[11px] text-muted-foreground">
                  暂无自定义规则（内置已拦截 rm -rf、mkfs、dd、kill、systemctl stop/restart 等高危指令）
                </div>
              ) : (
                draft.customRules.map((rule) => (
                  <div key={rule.id} className="flex items-center justify-between gap-2 px-2.5 py-2">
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
                      <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10.5px] text-amber-700 dark:text-amber-300 truncate max-w-52">
                        {rule.pattern}
                      </code>
                      <Badge variant="outline" className="h-4 px-1 text-[10px]">
                        {rule.isRegex ? '正则' : '关键词'}
                      </Badge>
                      <Badge
                        variant="outline"
                        className={
                          rule.action === 'deny'
                            ? 'h-4 border-destructive/50 px-1 text-[10px] text-destructive'
                            : 'h-4 border-amber-500/40 px-1 text-[10px] text-amber-700 dark:text-amber-300'
                        }
                      >
                        {rule.action === 'deny' ? '禁止' : '需审核'}
                      </Badge>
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
        </div>
      )}

      {/* Tab 4: Audit Log */}
      {subTab === 'audit' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-muted-foreground">
              最近 {audit.length} 条 MCP / Pi 工具执行与审核记录
            </span>
            <Button size="xs" variant="outline" onClick={() => void refreshAudit(100)}>
              <RefreshCw className="size-3" />
              <span>刷新</span>
            </Button>
          </div>
          <div className="max-h-80 overflow-auto rounded-md border">
            {audit.length === 0 ? (
              <div className="flex h-44 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Terminal className="size-4 opacity-40" />
                <span>暂无审计记录</span>
              </div>
            ) : (
              <table className="w-full border-collapse text-left text-[11px]">
                <thead className="sticky top-0 border-b bg-card text-muted-foreground">
                  <tr className="h-7">
                    <th className="px-2">时间</th>
                    <th className="px-2">来源</th>
                    <th className="px-2">主机</th>
                    <th className="px-2">工具 / 命令</th>
                    <th className="px-2">判定结果</th>
                    <th className="px-2 text-right">耗时</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {audit.map((entry) => (
                    <tr key={entry.id} className="hover:bg-accent/35">
                      <td className="px-2 py-1.5 whitespace-nowrap font-mono text-[10.5px] text-muted-foreground">
                        {new Date(entry.timestamp).toLocaleTimeString()}
                      </td>
                      <td className="px-2 py-1.5 whitespace-nowrap">
                        <Badge variant="outline" className="h-4 px-1 text-[10px]">
                          {entry.callerSource}
                        </Badge>
                      </td>
                      <td className="px-2 py-1.5 max-w-28 truncate">{entry.hostName || entry.hostId || '--'}</td>
                      <td className="px-2 py-1.5 max-w-64">
                        <div className="font-mono text-sky-600 dark:text-sky-300">{entry.tool}</div>
                        {entry.command && (
                          <div
                            className="truncate font-mono text-[10.5px] text-muted-foreground"
                            title={entry.command}
                          >
                            {entry.command}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-1.5 whitespace-nowrap">
                        <Badge
                          variant="outline"
                          className={
                            entry.decision === 'allowed' || entry.decision === 'approved'
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                              : entry.decision === 'denied' ||
                                  entry.decision === 'policy_denied' ||
                                  entry.decision === 'timeout'
                                ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                : 'border-destructive/50 text-destructive'
                          }
                        >
                          {entry.decision}
                        </Badge>
                        {entry.error && (
                          <div className="max-w-36 truncate text-[10px] text-destructive" title={entry.error}>
                            {entry.error}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right font-mono tabular-nums text-muted-foreground">
                        {entry.durationMs} ms
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
