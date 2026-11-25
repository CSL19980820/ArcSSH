import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, Check, Clock, ShieldAlert, XCircle } from 'lucide-react'
import { useMcpStore } from '@/stores/mcpStore'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { StatusBadge } from '@/components/ui/status-badge'
import { KeyValueGrid } from '@/components/ui/surface'

function callerLabel(source: string): string {
  if (source === 'pi-agent') return '内置 Pi Agent'
  if (source === 'http-mcp') return 'HTTP MCP 客户端'
  return '外部 MCP 客户端'
}

/**
 * MCP 桌面命令执行人工审核弹窗：展示完整上下文、风险原因及非截断执行内容
 */
export function McpApprovalDialog() {
  const pending = useMcpStore((s) => s.pendingApprovals)
  const respondApproval = useMcpStore((s) => s.respondApproval)

  const current = pending[0] ?? null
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

  const totalMs = Math.max(1000, current.expiresAt - current.createdAt)
  const remainMs = Math.max(0, current.expiresAt - now)
  const remainSec = Math.ceil(remainMs / 1000)
  const remainPct = Math.min(100, Math.max(0, Math.round((remainMs / totalMs) * 100)))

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
      title="MCP 命令执行审核"
      description="外部工具或 AI 助手请求在目标主机上执行变更/高危指令"
      icon={<ShieldAlert className="size-4" />}
      size="lg"
      tone="warning"
      showCloseButton={false}
      preventOutsideClose
      onEscapeKeyDown={(e) => {
        e.preventDefault()
        void handleDecision('deny')
      }}
      headerExtra={
        <div className="flex items-center gap-2">
          {pending.length > 1 && (
            <StatusBadge tone="warning">待审核 1 / {pending.length}</StatusBadge>
          )}
          <StatusBadge tone="neutral" mono>
            <Clock className="size-3" />
            <span>{remainSec} 秒</span>
          </StatusBadge>
        </div>
      }
      footerLeft={
        <Button
          variant="destructive"
          disabled={submitting}
          onClick={() => void handleDecision('deny')}
        >
          <XCircle className="size-3.5" />
          <span>拒绝执行</span>
        </Button>
      }
      footerRight={
        <>
          {current.allowTimed && (
            <Button
              variant="outline"
              disabled={submitting}
              onClick={() => void handleDecision('hour')}
            >
              <Clock className="size-3.5" />
              <span>1 小时内放行相同请求</span>
            </Button>
          )}
          <Button disabled={submitting} onClick={() => void handleDecision('once')}>
            <Check className="size-3.5" />
            <span>仅放行本次</span>
          </Button>
        </>
      }
    >
      <div className="space-y-3.5 text-xs">
        <Progress value={remainPct} className="h-1.5" />

        <KeyValueGrid
          columns={4}
          items={[
            { label: '调用来源', value: callerLabel(current.callerSource) },
            { label: '目标主机', value: current.hostName || current.hostId },
            {
              label: 'MCP 工具',
              value: <span className="font-mono text-[var(--status-info-fg)]">{current.tool}</span>
            },
            {
              label: '风险评级',
              value: (
                <StatusBadge tone={current.risk === 'high_risk' ? 'danger' : 'warning'}>
                  {current.risk === 'high_risk' ? '高危操作' : '写入 / 变更'}
                </StatusBadge>
              )
            }
          ]}
        />

        {(current.reasons ?? []).length > 0 && (
          <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3.5 py-2.5">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--status-warning-fg)]">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>触发审核原因</span>
            </div>
            <ul className="list-disc space-y-0.5 pl-4 text-foreground/90">
              {current.reasons.map((r, idx) => (
                <li key={idx}>{r}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-muted-foreground">
            完整执行内容（未经截断，请逐字核对后再放行）
          </div>
          <pre className="selectable max-h-52 overflow-auto rounded-lg border border-border/80 bg-terminal p-3 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
            {current.command || current.argumentsJson}
          </pre>
          {current.command && current.argumentsJson && (
            <details className="rounded-lg border border-border/70 bg-card/55 px-3 py-2">
              <summary className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground">
                查看原始完整 JSON 参数
              </summary>
              <pre className="selectable mt-2 max-h-36 overflow-auto font-mono text-[11px] text-muted-foreground whitespace-pre-wrap break-all">
                {current.argumentsJson}
              </pre>
            </details>
          )}
        </div>
      </div>
    </AppModal>
  )
}
