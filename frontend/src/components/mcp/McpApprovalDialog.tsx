import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Check,
  Clock,
  ShieldAlert,
  XCircle
} from '@/components/icons'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { isInlineDrawerApproval, useMcpStore } from '@/stores/mcpStore'
import { useUiStore } from '@/stores/uiStore'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatusBadge } from '@/components/ui/status-badge'
import { KeyValueGrid } from '@/components/ui/surface'

function formatCallerDisplay(source: string, clientName?: string): string {
  const channel =
    source === 'pi-agent'
      ? '内置 Pi 助手'
      : source === 'pi-agent-external'
        ? '内置 AI 助手（外部工具）'
        : source === 'http-mcp'
          ? 'HTTP MCP'
          : 'stdio MCP'
  if (clientName?.trim()) {
    return `${clientName.trim()} (${channel})`
  }
  return channel
}

function McpApprovalDialogInner() {
  const hosts = useHostsStore((s) => s.hosts)
  const rawQueue = useMcpStore((s) => s.approvalQueue)
  const respondApproval = useMcpStore((s) => s.respondApproval)
  const piDrawerOpen = useUiStore((s) => s.piDrawerOpen)

  // 风险分层协同：已由打开的 AI 抽屉行内承接的非生产普通写操作不重复弹窗；
  // 生产主机、高危操作、外部 MCP 或抽屉收起态一律由强阻断弹窗承接。
  const queue = useMemo(
    () => rawQueue.filter((req) => !isInlineDrawerApproval(req, hosts, piDrawerOpen)),
    [rawQueue, hosts, piDrawerOpen]
  )

  const current = queue[0] ?? null
  const [now, setNow] = useState(Date.now())
  const [submitting, setSubmitting] = useState(false)
  const [confirmWordInput, setConfirmWordInput] = useState('')

  useEffect(() => {
    setConfirmWordInput('')
    if (!current) return
    setNow(Date.now())
    const timer = window.setInterval(() => {
      setNow(Date.now())
    }, 250)
    return () => window.clearInterval(timer)
  }, [current?.requestId])

  if (!current) return null

  const fallbackTotal = 90_000
  const totalMs = Math.max(
    1000,
    current.expiresAt > current.createdAt
      ? current.expiresAt - current.createdAt
      : fallbackTotal
  )
  const remainMs = Math.max(0, current.expiresAt - now)
  const remainSec = Math.ceil(remainMs / 1000)
  const remainPct = Math.min(100, Math.max(0, (remainMs / totalMs) * 100))
  const urgent = remainSec <= 10

  const isHighRisk = current.risk === 'high_risk'
  const isExternalTool = current.callerSource === 'pi-agent-external'
  const matchedHost = hosts.find((h) => h.id === current.hostId)
  const isProduction = Boolean(current.isProduction || matchedHost?.isProduction)
  // 高危操作与生产主机严格禁止限时放行，仅提供拒绝与单次放行
  const canAllowTimed = Boolean(current.allowTimed && !isHighRisk && !isProduction)
  const requiredConfirmWord = current.requireConfirmWord?.trim() || ''
  const confirmWordReady = !requiredConfirmWord || confirmWordInput.trim() === requiredConfirmWord

  const handleDecision = async (decision: 'once' | 'hour' | 'deny') => {
    if (submitting) return
    if (decision !== 'deny' && !confirmWordReady) {
      toast.warning(`请输入精确确认词「${requiredConfirmWord}」`)
      return
    }
    setSubmitting(true)
    try {
      await respondApproval(
        current.requestId,
        decision,
        decision === 'deny' ? '' : confirmWordInput.trim()
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AppModal
      open
      title={
        <span className="inline-flex items-center gap-2">
          <span>{isExternalTool ? '外部工具权限审批' : 'MCP 操作人工审批'}</span>
          {isProduction && <StatusBadge tone="danger">生产</StatusBadge>}
        </span>
      }
      icon={<ShieldAlert className="size-4" />}
      size="lg"
      tone={isProduction || isHighRisk ? 'danger' : 'warning'}
      showCloseButton={false}
      preventOutsideClose
      onEscapeKeyDown={(e) => {
        e.preventDefault()
        void handleDecision('deny')
      }}
      headerExtra={
        <div className="flex items-center gap-2">
          <StatusBadge tone={queue.length > 1 ? 'warning' : 'neutral'} mono>
            1 / {queue.length}
          </StatusBadge>
          <StatusBadge tone={urgent ? 'danger' : 'neutral'} mono>
            <Clock className="size-3" />
            <span>{remainSec}s</span>
          </StatusBadge>
        </div>
      }
      footerLeft={
        <Button
          type="button"
          size="lg"
          variant="destructive"
          disabled={submitting}
          onClick={() => void handleDecision('deny')}
        >
          <XCircle className="size-4" />
          <span>拒绝 (Esc)</span>
        </Button>
      }
      footerRight={
        <>
          {canAllowTimed && (
            <Button
              type="button"
              size="lg"
              variant="secondary"
              disabled={submitting || !confirmWordReady}
              onClick={() => void handleDecision('hour')}
            >
              <Clock className="size-4" />
              <span>1 小时内免审</span>
            </Button>
          )}
          <Button
            type="button"
            size="lg"
            disabled={submitting || !confirmWordReady}
            onClick={() => void handleDecision('once')}
          >
            <Check className="size-4" />
            <span>{isProduction ? '确认放行（生产）' : '放行本次'}</span>
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {/* 倒计时进度条 */}
        <div className="h-1 w-full overflow-hidden rounded-full bg-hover">
          <div
            className={cn(
              'h-full rounded-full transition-transform duration-100 ease-linear',
              urgent ? 'bg-danger' : 'bg-brand'
            )}
            style={{
              width: '100%',
              transformOrigin: 'left center',
              transform: `scaleX(${remainPct / 100})`
            }}
          />
        </div>

        {/* 生产主机警报条 */}
        {isProduction && (
          <div className="flex items-center gap-2 rounded-lg bg-[var(--status-danger-bg)] px-3.5 py-2.5 text-base font-medium text-danger">
            <ShieldAlert className="size-4 shrink-0" />
            <span>目标为生产主机，请核对命令后放行。</span>
          </div>
        )}

        {/* 单列清晰左右键值行，避免窄列挤爆折行 */}
        <KeyValueGrid
          columns={2}
          items={[
            {
              label: '调用客户端',
              value: formatCallerDisplay(current.callerSource, current.clientName)
            },
            {
              label: isExternalTool ? '调用范围' : '目标主机',
              value: (
                <span className="inline-flex max-w-full min-w-0 items-center gap-2">
                  <span className="min-w-0 truncate" title={current.hostName || current.hostId}>
                    {current.hostName || current.hostId}
                  </span>
                  {isProduction && <StatusBadge tone="danger" className="shrink-0 whitespace-nowrap">生产</StatusBadge>}
                </span>
              )
            },
            {
              label: 'MCP 工具',
              value: <span className="font-mono text-sm break-all text-info">{current.tool}</span>
            },
            {
              label: '风险评级',
              value: (
                <StatusBadge tone={isHighRisk ? 'danger' : 'warning'}>
                  {isHighRisk ? '高危操作' : isExternalTool ? '外部工具调用' : '写入变更'}
                </StatusBadge>
              )
            }
          ]}
        />

        {(current.reasons ?? []).length > 0 && (
          <div className="rounded-lg bg-[var(--status-warning-bg)] px-3.5 py-2.5 text-sm">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-warning">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>触发审批原因</span>
            </div>
            <ul className="list-disc space-y-0.5 pl-4 text-foreground">
              {current.reasons.map((reason, idx) => (
                <li key={idx}>{reason}</li>
              ))}
            </ul>
          </div>
        )}

        {current.saferSuggestion?.trim() && (
          <div className="rounded-lg border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-3.5 py-2.5 text-sm">
            <div className="mb-1 font-medium text-info">安全替代建议</div>
            <div className="selectable font-mono text-xs whitespace-pre-wrap text-foreground">
              {current.saferSuggestion}
            </div>
          </div>
        )}

        {requiredConfirmWord && (
          <div className="space-y-2 rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3.5 py-2.5 text-sm">
            <div className="font-medium text-danger">
              极高危操作二次验证：请输入精确确认词{' '}
              <code className="rounded-sm bg-surface-1 px-1.5 py-0.5 font-mono text-xs">
                {requiredConfirmWord}
              </code>{' '}
              以解锁放行
            </div>
            <Input
              value={confirmWordInput}
              onChange={(e) => setConfirmWordInput(e.target.value)}
              placeholder={`输入 ${requiredConfirmWord}`}
              className="font-mono text-xs"
              autoComplete="off"
            />
          </div>
        )}

        {/* 完整命令预览 */}
        <div className="space-y-2">
          <div className="text-sm font-medium text-muted-foreground">完整执行内容</div>
          <pre className="selectable max-h-60 overflow-auto rounded-lg border border-line-subtle bg-terminal p-3 font-mono text-sm leading-relaxed whitespace-pre-wrap break-all text-foreground">
            {current.command || current.argumentsJson}
          </pre>

          {current.command && current.argumentsJson && (
            <details className="rounded-lg border border-line-subtle bg-surface-1 px-3 py-2">
              <summary className="text-sm text-muted-foreground hover:text-foreground">
                查看原始参数 JSON
              </summary>
              <pre className="selectable mt-2 max-h-40 overflow-auto font-mono text-xs whitespace-pre-wrap break-all text-muted-foreground">
                {current.argumentsJson}
              </pre>
            </details>
          )}
        </div>
      </div>
    </AppModal>
  )
}

/** 门卫化组件：无须弹窗承接的待审请求时直接 return null，零定时器零渲染开销 */
export function McpApprovalDialog() {
  const hosts = useHostsStore((s) => s.hosts)
  const rawQueue = useMcpStore((s) => s.approvalQueue)
  const piDrawerOpen = useUiStore((s) => s.piDrawerOpen)
  const hasModalPending = rawQueue.some((req) => !isInlineDrawerApproval(req, hosts, piDrawerOpen))
  if (!hasModalPending) return null
  return <McpApprovalDialogInner />
}

export default McpApprovalDialog
