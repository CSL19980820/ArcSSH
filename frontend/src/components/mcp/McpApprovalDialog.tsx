import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, Check, Clock, ShieldAlert, XCircle } from 'lucide-react'
import { useMcpStore } from '@/stores/mcpStore'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Progress } from '@/components/ui/progress'

function callerLabel(source: string): string {
  if (source === 'pi-agent') return '内置 Pi Agent'
  if (source === 'http-mcp') return 'HTTP MCP 客户端'
  return '外部 MCP 客户端'
}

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
    <Dialog open>
      <DialogContent
        className="sm:max-w-2xl border-amber-500/50"
        onEscapeKeyDown={(e) => {
          e.preventDefault()
          void handleDecision('deny')
        }}
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <div className="flex items-center justify-between gap-2">
            <DialogTitle className="flex items-center gap-2 text-amber-700 dark:text-amber-300">
              <ShieldAlert className="size-5 shrink-0 text-amber-500" />
              <span>MCP 命令执行审核</span>
            </DialogTitle>
            <div className="flex items-center gap-2">
              {pending.length > 1 && (
                <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300 text-xs">
                  待审核 1 / {pending.length}
                </Badge>
              )}
              <Badge variant="outline" className="gap-1 font-mono text-xs tabular-nums">
                <Clock className="size-3" />
                <span>{remainSec} 秒</span>
              </Badge>
            </div>
          </div>
        </DialogHeader>

        <Progress value={remainPct} className="h-1.5" />

        <div className="space-y-3 py-1 text-xs">
          {/* Call Context Metadata */}
          <div className="grid grid-cols-2 gap-2 rounded-md border bg-card/70 p-2.5 sm:grid-cols-4">
            <div>
              <div className="text-[11px] text-muted-foreground">调用来源</div>
              <div className="mt-0.5 font-medium text-foreground">
                {callerLabel(current.callerSource)}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">目标主机</div>
              <div className="mt-0.5 font-medium text-foreground truncate" title={current.hostName}>
                {current.hostName || current.hostId}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">MCP 工具</div>
              <div className="mt-0.5 font-mono text-sky-600 dark:text-sky-300 truncate">{current.tool}</div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">风险评级</div>
              <div className="mt-0.5">
                <Badge
                  variant="outline"
                  className={
                    current.risk === 'high_risk'
                      ? 'border-destructive/60 bg-destructive/15 text-destructive'
                      : 'border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  }
                >
                  {current.risk === 'high_risk' ? '高危操作' : '写入 / 变更'}
                </Badge>
              </div>
            </div>
          </div>

          {/* Risk Reasons */}
          {(current.reasons ?? []).length > 0 && (
            <div className="rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2">
              <div className="mb-1 flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
                <AlertTriangle className="size-3.5" />
                <span>触发审核原因</span>
              </div>
              <ul className="list-disc space-y-0.5 pl-4 text-amber-800 dark:text-amber-200/90">
                {current.reasons.map((r, idx) => (
                  <li key={idx}>{r}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Full Untruncated Command & Arguments */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>完整执行内容（未经截断，请逐字核对后再放行）</span>
            </div>
            <pre className="selectable max-h-52 overflow-auto rounded-md border bg-terminal p-3 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
              {current.command || current.argumentsJson}
            </pre>
            {current.command && current.argumentsJson && (
              <details className="rounded border bg-card/40 px-2.5 py-1.5">
                <summary className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground">
                  查看原始完整 JSON 参数
                </summary>
                <pre className="selectable mt-1.5 max-h-36 overflow-auto font-mono text-[11px] text-muted-foreground whitespace-pre-wrap break-all">
                  {current.argumentsJson}
                </pre>
              </details>
            )}
          </div>
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            variant="destructive"
            disabled={submitting}
            onClick={() => void handleDecision('deny')}
          >
            <XCircle className="size-4" />
            <span>拒绝执行</span>
          </Button>

          <div className="flex items-center gap-2">
            {current.allowTimed && (
              <Button
                variant="outline"
                disabled={submitting}
                onClick={() => void handleDecision('hour')}
              >
                <Clock className="size-4" />
                <span>1 小时内放行相同请求</span>
              </Button>
            )}
            <Button disabled={submitting} onClick={() => void handleDecision('once')}>
              <Check className="size-4" />
              <span>仅放行本次</span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
