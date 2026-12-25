import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  Check,
  Clock,
  Copy,
  Loader2,
  ShieldAlert,
  XCircle
} from '@/components/icons'
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
  formatCompactTokens
} from '@/components/ai-elements'
import { localizeToolName } from '@/components/pi/acpTimeline'
import { AssistantMessageBody } from '@/components/pi/AssistantMessageBody'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatusBadge } from '@/components/ui/status-badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useI18n, type I18nKey, type I18nVars } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { isInlineDrawerApproval, useMcpStore } from '@/stores/mcpStore'
import { usePiStore, type PiChatMessage } from '@/stores/piStore'
import type { AiRunStatus, McpApprovalRequest } from '@/types/arcssh'

const QUICK_PROMPTS_ZH = [
  '扫描并分析当前关联主机的异常监听端口与进程',
  '排查系统内存占用、高 CPU 进程与近期报错日志',
  '检查当前主机磁盘占用与大日志文件（只读排查）',
  '核对 Nginx、Redis 或数据库进程状态与配置文件路径'
]

const QUICK_PROMPTS_EN = [
  'Inspect listening ports and suspicious processes on selected hosts',
  'Check high CPU/memory usage and recent system error logs',
  'Audit disk usage and oversized log files (read-only)',
  'Verify Nginx, Redis, or database service status and config paths'
]

function formatElapsedDuration(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 1000) return `${Math.round(safe)}ms`
  const sec = safe / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = (sec % 60).toFixed(0).padStart(2, '0')
  return `${m}m ${s}s`
}

const RAW_OP_KIND_RE = /^(execute|read|edit|write|search|fetch|delete|move|tool)$/i

function resolveRunStatusMeta(
  status: AiRunStatus | undefined,
  toolName: string | undefined,
  detail: string | undefined,
  isZh: boolean,
  t: (key: I18nKey, vars?: I18nVars) => string
): { label: string; toneClass: string; spinning: boolean } {
  const cleanDetail =
    detail && !RAW_OP_KIND_RE.test(detail.trim()) ? detail.trim() : ''
  const friendlyTool = toolName ? localizeToolName(toolName, isZh) : ''

  switch (status) {
    case 'waiting_long':
      return {
        label: cleanDetail || t('ai.statusWaitingLong'),
        toneClass: 'text-warning',
        spinning: true
      }
    case 'waiting_model':
      return {
        label: cleanDetail || t('ai.statusWaitingModel'),
        toneClass: 'text-brand',
        spinning: true
      }
    case 'analyzing':
      return {
        label: cleanDetail || t('ai.statusAnalyzing'),
        toneClass: 'text-brand',
        spinning: true
      }
    case 'answering':
      return {
        label: cleanDetail || t('ai.statusAnswering'),
        toneClass: 'text-brand',
        spinning: true
      }
    case 'using_tool':
      return {
        label: friendlyTool
          ? t('ai.statusRunningTool', { tool: friendlyTool })
          : cleanDetail || t('ai.statusUsingTool'),
        toneClass: 'text-info',
        spinning: true
      }
    case 'needs_approval':
      return {
        label: cleanDetail || t('ai.statusNeedsApproval'),
        toneClass: 'text-warning',
        spinning: false
      }
    case 'stopping':
      return {
        label: cleanDetail || t('ai.statusStopping'),
        toneClass: 'text-warning',
        spinning: true
      }
    case 'stopped':
      return {
        label: cleanDetail || t('ai.statusStopped'),
        toneClass: 'text-warning',
        spinning: false
      }
    case 'failed':
      return {
        label: cleanDetail || t('ai.statusFailed'),
        toneClass: 'text-danger',
        spinning: false
      }
    case 'completed':
      return {
        label: cleanDetail || t('ai.statusCompleted'),
        toneClass: 'text-success',
        spinning: false
      }
    default:
      return {
        label: t('ai.statusRunning'),
        toneClass: 'text-brand',
        spinning: true
      }
  }
}

/** 独立流式耗时叶子组件：仅更新一个 <span> 文本，彻底隔离定时器重渲染 */
const LiveElapsedClock = memo(function LiveElapsedClock({ startedAt }: { startedAt: number }) {
  const [nowTs, setNowTs] = useState(() => Date.now())

  useEffect(() => {
    setNowTs(Date.now())
    const timer = window.setInterval(() => setNowTs(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [startedAt])

  return (
    <span className="font-mono text-muted-foreground">
      · {formatElapsedDuration(Math.max(0, nowTs - startedAt))}
    </span>
  )
})

const PiMessageRunFooter = memo(function PiMessageRunFooter({
  msg,
  isZh,
  t
}: {
  msg: PiChatMessage
  isZh: boolean
  t: (key: I18nKey, vars?: I18nVars) => string
}) {
  const isStreaming = msg.status === 'streaming'
  const [copied, setCopied] = useState(false)

  if (msg.role !== 'assistant') return null

  const staticElapsed =
    !isStreaming
      ? msg.elapsedMs ?? (msg.startedAt ? Math.max(0, (msg.createdAt ?? Date.now()) - msg.startedAt) : undefined)
      : undefined

  const statusMeta = resolveRunStatusMeta(
    msg.runStatus ??
      (isStreaming
        ? 'waiting_model'
        : msg.status === 'aborted'
          ? 'stopped'
          : msg.status === 'error'
            ? 'failed'
            : 'completed'),
    msg.runToolName,
    msg.runDetail,
    isZh,
    t
  )

  const hasAnyUsage =
    msg.inputTokens != null || msg.outputTokens != null || msg.totalTokens != null
  const canCopyText = !isStreaming && Boolean(msg.text.trim())

  const handleCopyFull = async () => {
    const ok = await copyTextCrossPlatform(msg.text)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1300)
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line-subtle/60 pt-1.5 text-[11px] tabular-nums">
      <span className={cn('inline-flex items-center gap-1 font-medium', statusMeta.toneClass)}>
        {statusMeta.spinning && <Loader2 className="size-3 animate-spin" />}
        <span>{statusMeta.label}</span>
        {isStreaming && msg.startedAt ? (
          <LiveElapsedClock startedAt={msg.startedAt} />
        ) : (
          staticElapsed !== undefined && (
            <span className="font-mono text-muted-foreground">
              · {formatElapsedDuration(staticElapsed)}
            </span>
          )
        )}
      </span>

      <div className="flex items-center gap-2">
        {!isStreaming && hasAnyUsage && (() => {
          const inCount = msg.inputTokens ?? 0
          const outCount = msg.outputTokens ?? 0
          const totCount = msg.totalTokens ?? 0
          const label =
            inCount > 0 || outCount > 0
              ? `↑${formatCompactTokens(inCount)} ↓${formatCompactTokens(outCount)}`
              : totCount > 0
                ? `${formatCompactTokens(totCount)} tok`
                : ''
          if (!label) return null
          return (
            <span className="font-mono text-subtle-foreground">{label}</span>
          )
        })()}
        {canCopyText && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => void handleCopyFull()}
                aria-label={t('ai.copyResponse')}
                className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
              >
                {copied ? (
                  <>
                    <Check className="size-3 text-success" />
                    <span className="text-success">{t('ai.copiedShort')}</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-3" />
                    <span>{t('ai.copyShort')}</span>
                  </>
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent>{copied ? t('ai.copiedShort') : t('ai.copyResponse')}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  )
})

const ChatMessageCard = memo(function ChatMessageCard({
  msg,
  isLive,
  driverName,
  hostsById,
  isZh,
  t,
  onInsertToTerminal
}: {
  msg: PiChatMessage
  isLive: boolean
  driverName: string
  hostsById: Map<string, string>
  isZh: boolean
  t: (key: I18nKey, vars?: I18nVars) => string
  onInsertToTerminal: (code: string) => void
}) {
  return (
    <div
      className={cn(
        'space-y-2 rounded-lg p-3 text-sm',
        isLive ? 'arc-ai-msg-item-live' : 'arc-ai-msg-item',
        msg.role === 'user' ? 'ml-6 bg-selected' : 'bg-surface-2'
      )}
    >
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          {msg.role === 'user'
            ? isZh
              ? '我的指令'
              : 'You'
            : driverName || 'AI'}
        </span>
        {msg.status === 'aborted' && (
          <span className="text-warning">{t('ai.statusStopped')}</span>
        )}
      </div>

      {msg.role === 'assistant' ? (
        <AssistantMessageBody
          msg={msg}
          hostsById={hostsById}
          isZh={isZh}
          onInsertToTerminal={onInsertToTerminal}
        />
      ) : (
        msg.text && (
          <div className="selectable leading-relaxed whitespace-pre-wrap break-words text-foreground">
            {msg.text}
          </div>
        )
      )}

      <PiMessageRunFooter msg={msg} isZh={isZh} t={t} />
    </div>
  )
})

/**
 * 抽屉行内紧凑审批卡片：仅承接来自内置 AI 助手、非生产主机、非高危的普通写操作。
 */
const InlineApprovalCard = memo(function InlineApprovalCard({
  req,
  onRespond
}: {
  req: McpApprovalRequest
  onRespond: (
    requestId: string,
    decision: 'once' | 'hour' | 'deny',
    confirmWord?: string
  ) => Promise<void>
}) {
  const { isZh, t } = useI18n()
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState(false)
  const [confirmInput, setConfirmInput] = useState('')

  useEffect(() => {
    setConfirmInput('')
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [req.requestId])

  const remainSec = Math.max(0, Math.ceil((req.expiresAt - now) / 1000))
  const urgent = remainSec <= 10
  const canAllowTimed = Boolean(req.allowTimed && req.risk !== 'high_risk' && !req.isProduction)
  const requiredWord = req.requireConfirmWord?.trim() || ''
  const confirmReady = !requiredWord || confirmInput.trim() === requiredWord

  const handleAction = async (decision: 'once' | 'hour' | 'deny') => {
    if (busy) return
    if (decision !== 'deny' && !confirmReady) {
      toast.warning(
        isZh
          ? `请输入精确确认词「${requiredWord}」`
          : `Type exact confirmation word "${requiredWord}"`
      )
      return
    }
    setBusy(true)
    try {
      await onRespond(req.requestId, decision, decision === 'deny' ? '' : confirmInput.trim())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const isExternalTool = req.callerSource === 'pi-agent-external'
  const cardTitle = isExternalTool
    ? `${isZh ? '外部工具确认' : 'External Tool Approval'} · ${req.hostName || req.tool}`
    : `${isZh ? '写操作确认' : 'Write Approval'} · ${req.hostName || req.hostId}`

  return (
    <div className="space-y-2 rounded-lg border border-warning/45 bg-[var(--status-warning-bg)] p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-warning">
          <ShieldAlert className="size-4 shrink-0" />
          <span className="truncate" title={cardTitle}>
            {cardTitle}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="max-w-28 truncate font-mono text-[11px] text-info" title={req.tool}>
            {req.tool}
          </span>
          <StatusBadge tone={urgent ? 'danger' : 'warning'} mono>
            <Clock className="size-3" />
            <span>{remainSec}s</span>
          </StatusBadge>
        </div>
      </div>

      {(req.reasons ?? []).length > 0 && (
        <div className="text-xs text-foreground/90">{req.reasons.join('；')}</div>
      )}

      {req.saferSuggestion?.trim() && (
        <div className="rounded-md border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-2.5 py-1.5 text-xs text-foreground">
          <span className="font-medium text-info">{t('ai.saferPrefix')}</span>
          <span className="font-mono">{req.saferSuggestion}</span>
        </div>
      )}

      {requiredWord && (
        <Input
          value={confirmInput}
          onChange={(e) => setConfirmInput(e.target.value)}
          placeholder={t('ai.confirmWordPlaceholder', { word: requiredWord })}
          className="h-7 font-mono text-xs"
          autoComplete="off"
        />
      )}

      <pre className="selectable max-h-28 overflow-auto rounded-md border border-line-subtle bg-terminal p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-foreground">
        {req.command || req.argumentsJson}
      </pre>

      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => void handleAction('deny')}
        >
          <XCircle className="size-3.5" />
          <span>{t('ai.deny')}</span>
        </Button>
        {canAllowTimed && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy || !confirmReady}
            onClick={() => void handleAction('hour')}
          >
            <Clock className="size-3.5" />
            <span>{isZh ? '1 小时放行' : 'Allow 1h'}</span>
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          disabled={busy || !confirmReady}
          onClick={() => void handleAction('once')}
        >
          <Check className="size-3.5" />
          <span>{t('ai.approveOnce')}</span>
        </Button>
      </div>
    </div>
  )
})

export interface DrawerConversationAreaProps {
  open: boolean
  activeDriverReady: boolean
  driverName: string
  hostsById: Map<string, string>
  resetSeq: number
  envCardNode: ReactNode
  onInsertToTerminal: (code: string) => void
  onSendQuickPrompt: (prompt: string) => void | Promise<void>
}

/**
 * 独立隔离的对话流区域：全抽屉仅此处订阅 messages 流式变化，
 * 避免流式输出时拖累顶栏、主机上下文栏与底部输入框重渲染。
 */
export const DrawerConversationArea = memo(function DrawerConversationArea({
  open,
  activeDriverReady,
  driverName,
  hostsById,
  resetSeq,
  envCardNode,
  onInsertToTerminal,
  onSendQuickPrompt
}: DrawerConversationAreaProps) {
  const { isZh, t } = useI18n()
  const hosts = useHostsStore((s) => s.hosts)
  const { messages, running, pendingQuestionsCount } = usePiStore(
    useShallow((s) => ({
      messages: s.messages,
      running: s.running,
      pendingQuestionsCount: s.pendingQuestions.length
    }))
  )
  const { approvalQueue, respondApproval } = useMcpStore(
    useShallow((s) => ({
      approvalQueue: s.approvalQueue,
      respondApproval: s.respondApproval
    }))
  )

  const inlineApprovals = useMemo(
    () => approvalQueue.filter((req) => isInlineDrawerApproval(req, hosts, open)),
    [approvalQueue, hosts, open]
  )

  const lastMessage = messages[messages.length - 1]
  const lastToolPayloadLen = lastMessage
    ? lastMessage.toolCalls.reduce(
        (sum, tc) => sum + (tc.resultText?.length ?? 0) + (tc.argsJson?.length ?? 0),
        0
      )
    : 0
  const conversationScrollSig = `${messages.length}:${lastMessage?.text.length ?? 0}:${lastMessage?.thinking.length ?? 0}:${lastMessage?.toolCalls.length ?? 0}:${lastToolPayloadLen}:${lastMessage?.plan.length ?? 0}:${inlineApprovals.length}:${pendingQuestionsCount}`

  const quickPrompts = isZh ? QUICK_PROMPTS_ZH : QUICK_PROMPTS_EN
  const handleQuickClick = useCallback(
    (chip: string) => {
      void onSendQuickPrompt(chip)
    },
    [onSendQuickPrompt]
  )

  return (
    <Conversation
      enabled={open}
      resetTrigger={resetSeq}
      scrollTrigger={conversationScrollSig}
    >
      <ConversationContent>
        {envCardNode}

        {messages.length === 0 ? (
          <div className="space-y-2 py-1">
            <div className="text-xs font-medium text-subtle-foreground">
              {isZh ? '常用排查' : 'Quick Prompts'}
            </div>
            <div className="divide-y divide-line-subtle overflow-hidden rounded-lg bg-surface-2">
              {quickPrompts.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={running || !activeDriverReady}
                  onClick={() => handleQuickClick(chip)}
                  className="w-full px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-hover disabled:opacity-45"
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => (
            <ChatMessageCard
              key={msg.id}
              msg={msg}
              isLive={idx === messages.length - 1 && msg.status === 'streaming'}
              driverName={driverName}
              hostsById={hostsById}
              isZh={isZh}
              t={t}
              onInsertToTerminal={onInsertToTerminal}
            />
          ))
        )}

        {inlineApprovals.map((req) => (
          <InlineApprovalCard key={req.requestId} req={req} onRespond={respondApproval} />
        ))}
      </ConversationContent>

      {messages.length > 0 && (
        <ConversationScrollButton label={t('ai.scrollToBottom')} />
      )}
    </Conversation>
  )
})
