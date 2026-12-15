import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowRight,
  Copy,
  KeyRound,
  Plug,
  ShieldAlert,
  ShieldOff
} from '@/components/icons'
import {
  STDIO_CLIENT_TEMPLATES,
  renderClientConfigSnippet
} from '@/lib/mcpConfigTemplates'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { cloneMcpPolicy, useMcpStore } from '@/stores/mcpStore'
import { useUiStore } from '@/stores/uiStore'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { StatusBadge, StatusDot } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'

function accessLevelShortLabel(level?: string): string {
  switch (level) {
    case 'none':
      return '默认禁止'
    case 'write':
      return '标准读写'
    case 'full':
      return '完全权限'
    default:
      return '默认只读'
  }
}

export function McpQuickPopoverBody({ onClose }: { onClose: () => void }) {
  const {
    status,
    policy,
    effectiveAccess,
    approvalCount,
    lastTemplateClient,
    saving
  } = useMcpStore(
    useShallow((s) => ({
      status: s.status,
      policy: s.policy,
      effectiveAccess: s.effectiveAccess,
      approvalCount: s.approvalQueue.length,
      lastTemplateClient: s.lastTemplateClient,
      saving: s.saving
    }))
  )

  const totalHostCount = useHostsStore((s) => s.hosts.length)
  const [togglingHttp, setTogglingHttp] = useState(false)

  useEffect(() => {
    void useMcpStore.getState().loadSummary()
  }, [])

  const emergencyReadOnly = Boolean(
    policy?.emergencyReadOnly || status?.emergencyReadOnly
  )
  const bridgeReady = Boolean(status?.bridgeRunning || status?.httpRunning)
  const httpEnabled = Boolean(policy?.http?.enabled ?? status?.httpEnabled)

  const openHostCount = useMemo(() => {
    const entries = Object.values(effectiveAccess)
    if (entries.length === 0) {
      if (!policy) return 0
      if (policy.visibility === 'selected') {
        return policy.allowedHostIds?.length ?? 0
      }
      return policy.defaultAccess === 'none' ? 0 : totalHostCount
    }
    return entries.filter((item) => item.visible && item.effective !== 'none').length
  }, [effectiveAccess, policy, totalHostCount])

  const selectedTemplate = useMemo(() => {
    return (
      STDIO_CLIENT_TEMPLATES.find((t) => t.id === lastTemplateClient) ??
      STDIO_CLIENT_TEMPLATES[0]
    )
  }, [lastTemplateClient])

  const handleToggleEmergency = async (checked: boolean) => {
    try {
      await useMcpStore.getState().setEmergencyReadOnly(checked)
      toast.success(checked ? '已开启全局急停只读锁' : '已解除全局急停只读锁')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCopyConfig = async () => {
    const { template, content } = renderClientConfigSnippet(
      selectedTemplate.id,
      'stdio',
      status
    )
    const ok = await copyTextCrossPlatform(content)
    if (ok) toast.success(`已复制 ${template.name} MCP 配置`)
    else toast.error('复制配置失败，请检查剪贴板权限')
  }

  const handleToggleHttp = async (checked: boolean) => {
    if (!policy || togglingHttp) return
    setTogglingHttp(true)
    try {
      const next = cloneMcpPolicy(policy)
      next.http.enabled = checked
      next.httpEnabled = checked
      await useMcpStore.getState().savePolicy(next)
      toast.success(checked ? 'HTTP MCP 服务已开启' : 'HTTP MCP 服务已关闭')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setTogglingHttp(false)
    }
  }

  const handleCopyText = async (value: string, label: string) => {
    if (!value) return
    const ok = await copyTextCrossPlatform(value)
    if (ok) toast.success(`已复制${label}`)
    else toast.error(`复制${label}失败`)
  }

  const handleOpenSettings = () => {
    onClose()
    useUiStore.getState().openSettingsModal('mcp')
  }

  const endpointUrl =
    status?.httpEndpoint ||
    `http://${policy?.http.host || '127.0.0.1'}:${policy?.http.port || 18930}${policy?.http.path || '/mcp'}`

  return (
    <div className="space-y-3">
      {/* 头部状态概览 */}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Plug className="size-4 shrink-0 text-muted-foreground" />
            <span className="whitespace-nowrap text-base font-semibold text-foreground">SSH MCP</span>
            <StatusBadge
              dot
              className="shrink-0 whitespace-nowrap"
              tone={emergencyReadOnly ? 'danger' : bridgeReady ? 'success' : 'neutral'}
            >
              {emergencyReadOnly ? '急停锁定' : bridgeReady ? '就绪' : '未启用'}
            </StatusBadge>
          </div>
          <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
            {openHostCount}/{totalHostCount} 台 · {accessLevelShortLabel(policy?.defaultAccess)}
          </span>
        </div>
      </div>

      {approvalCount > 0 && (
        <div className="flex items-center gap-1.5 rounded-md bg-[var(--status-warning-bg)] px-2.5 py-1.5 text-sm font-medium text-warning">
          <ShieldAlert className="size-3.5 shrink-0" />
          <span>{approvalCount} 条操作等待桌面审批</span>
        </div>
      )}

      {/* 核心控制单层无框表面块：急停锁 + HTTP 开关 */}
      <div className="divide-y divide-line-subtle overflow-hidden rounded-lg bg-surface-2">
        <div
          className={cn(
            'flex items-center justify-between gap-2 px-3 py-2 transition-colors',
            emergencyReadOnly && 'bg-[var(--status-danger-bg)]'
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <ShieldOff
              className={cn(
                'size-3.5 shrink-0',
                emergencyReadOnly ? 'text-danger' : 'text-muted-foreground'
              )}
            />
            <span
              className={cn(
                'text-base font-medium',
                emergencyReadOnly ? 'text-danger' : 'text-foreground'
              )}
            >
              急停只读锁
            </span>
          </div>
          <Switch
            size="sm"
            checked={emergencyReadOnly}
            disabled={saving}
            onCheckedChange={(checked) => void handleToggleEmergency(checked)}
            aria-label="切换全局急停只读锁"
          />
        </div>

        <div className="space-y-2 px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <StatusDot
                tone={status?.httpRunning ? 'success' : httpEnabled ? 'warning' : 'neutral'}
              />
              <span className="text-base font-medium text-foreground">HTTP 服务</span>
            </div>
            <Switch
              size="sm"
              checked={httpEnabled}
              disabled={!policy || togglingHttp || saving}
              onCheckedChange={(checked) => void handleToggleHttp(checked)}
              aria-label="切换 HTTP MCP 服务"
            />
          </div>

          {httpEnabled && (
            <div className="space-y-1.5 rounded-md border border-line-subtle bg-surface-1 px-2.5 py-1.5">
              <div className="flex items-center justify-between gap-1.5">
                <span className="selectable min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                  {endpointUrl}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="复制 HTTP 端点"
                  onClick={() => void handleCopyText(endpointUrl, 'HTTP 端点')}
                >
                  <Copy className="size-3.5" />
                </Button>
              </div>
              {status?.httpToken && (
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-mono text-xs text-muted-foreground">
                    密钥 ••••••••••••
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => void handleCopyText(status.httpToken, '访问密钥')}
                  >
                    <KeyRound className="size-3.5" />
                    <span>复制密钥</span>
                  </Button>
                </div>
              )}
              {status?.httpError && (
                <div className="text-xs break-all text-danger">{status.httpError}</div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 快捷复制客户端配置 */}
      <div className="flex items-center gap-1.5">
        <Select
          value={selectedTemplate.id}
          onValueChange={(val) =>
            useMcpStore.getState().setLastTemplateClient(val)
          }
        >
          <SelectTrigger className="min-w-0 flex-1">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STDIO_CLIENT_TEMPLATES.map((tpl) => (
              <SelectItem key={tpl.id} value={tpl.id}>
                {tpl.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="md" variant="secondary" className="shrink-0 whitespace-nowrap" onClick={() => void handleCopyConfig()}>
          <Copy className="size-3.5" />
          <span>复制</span>
        </Button>
      </div>

      {/* 底部入口 */}
      <button
        type="button"
        onClick={handleOpenSettings}
        className="flex h-7 w-full items-center justify-between rounded-md px-2 text-sm font-medium text-brand transition-[background-color,transform] duration-125 active:scale-[0.985] hover:bg-hover"
      >
        <span>完整权限与配置</span>
        <ArrowRight className="size-3.5" />
      </button>
    </div>
  )
}

export default McpQuickPopoverBody
