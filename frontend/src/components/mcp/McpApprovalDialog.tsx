import { useEffect, useState } from 'react'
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
import { useMcpStore } from '@/stores/mcpStore'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { StatusBadge } from '@/components/ui/status-badge'
import { KeyValueGrid } from '@/components/ui/surface'

function formatCallerDisplay(source: string, clientName?: string): string {
  const channel =
    source === 'pi-agent'
      ? '内置 Pi 助手'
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
  const queue = useMcpStore((s) => s.approvalQueue)
  const respondApproval = useMcpStore((s) => s.respondApproval)

  const current = queue[0] ?? null
  const [now, setNow] = useState(Date.now())
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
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
  const matchedHost = hosts.find((h) => h.id === current.hostId)
  const isProduction = Boolean(current.isProduction || matchedHost?.isProduction)
  // 高危操作与生产主机严格禁止限时放行，仅提供拒绝与单次放行
  const canAllowTimed = Boolean(current.allowTimed && !isHighRisk && !isProduction)

  const handleDecision = async (decision: 'once' | 'hour' | 'deny') => {
    if (submitting) return
    setSubmitting(true)
    try {
      await respondApproval(current.requestId, decision)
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
          <span>MCP 操作人工审批</span>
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
              disabled={submitting}
              onClick={() => void handleDecision('hour')}
            >
              <Clock className="size-4" />
              <span>1 小时内放行相同请求</span>
            </Button>
          )}
          <Button
            type="button"
            size="lg"
            disabled={submitting}
            onClick={() => void handleDecision('once')}
          >
            <Check className="size-4" />
            <span>{isProduction ? '确认放行（生产）' : '仅放行本次'}</span>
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
            <span>目标为生产保护主机，请逐字核对以下完整命令后再决定是否放行。</span>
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
              label: '目标主机',
              value: (
                <span className="inline-flex items-center gap-2">
                  <span>{current.hostName || current.hostId}</span>
                  {isProduction && <StatusBadge tone="danger">生产</StatusBadge>}
                </span>
              )
            },
            {
              label: 'MCP 工具',
              value: <span className="font-mono text-sm text-info">{current.tool}</span>
            },
            {
              label: '风险评级',
              value: (
                <StatusBadge tone={isHighRisk ? 'danger' : 'warning'}>
                  {isHighRisk ? '高危操作' : '写入变更'}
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

        {/* 完整命令预览 */}
        <div className="space-y-2">
          <div className="text-sm font-medium text-muted-foreground">完整执行内容</div>
          <pre className="selectable max-h-60 overflow-auto rounded-lg bg-terminal p-3 font-mono text-sm leading-relaxed whitespace-pre-wrap break-all text-foreground">
            {current.command || current.argumentsJson}
          </pre>

          {current.command && current.argumentsJson && (
            <details className="rounded-lg bg-surface-1 px-3 py-2">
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

/** 门卫化组件：无待审请求直接 return null，零定时器零渲染开销 */
export function McpApprovalDialog() {
  const hasPending = useMcpStore((s) => s.approvalQueue.length > 0)
  if (!hasPending) return null
  return <McpApprovalDialogInner />
}

export default McpApprovalDialog
