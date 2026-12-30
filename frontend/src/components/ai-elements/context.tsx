import { createContext, memo, useContext, useMemo, useState, type ReactNode } from 'react'
import { formatCompactDuration } from '@/components/pi/acpTimeline'
import { Badge } from '@/components/ui/badge'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import type { PiChatMessage } from '@/stores/piStore'

const KNOWN_CONTEXT_WINDOWS: Array<{ pattern: RegExp; size: number }> = [
  { pattern: /gpt-4\.1/i, size: 1_047_576 },
  { pattern: /gpt-5|codex/i, size: 400_000 },
  { pattern: /o[134]-|gpt-4o/i, size: 200_000 },
  { pattern: /claude/i, size: 200_000 },
  { pattern: /gemini/i, size: 1_048_576 },
  { pattern: /deepseek/i, size: 128_000 },
  { pattern: /qwen/i, size: 131_072 }
]

export function resolveReferenceContextWindow(modelId: string): number | undefined {
  const clean = (modelId || '').trim()
  if (!clean || clean === 'default') return undefined
  const hit = KNOWN_CONTEXT_WINDOWS.find((item) => item.pattern.test(clean))
  return hit?.size
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

function formatFullTokens(n: number): string {
  return Math.round(Math.max(0, n)).toLocaleString('en-US')
}

function formatUsagePercent(exactPct: number | undefined, roundedPct: number | undefined, compact = false): string {
  if (exactPct != null && exactPct > 0 && exactPct < 1) {
    return '<1%'
  }
  if (!compact && exactPct != null && exactPct >= 1 && exactPct < 10) {
    return `${exactPct.toFixed(1)}%`
  }
  if (roundedPct != null) {
    return `${roundedPct}%`
  }
  return '0%'
}

export interface ContextMetrics {
  hasAnyUsage: boolean
  turnCount: number
  stepCount: number
  modelId: string
  /** 当前最新上下文总量与窗口 */
  contextUsed: number
  contextLimit?: number
  isEstimatedLimit: boolean
  usagePercent?: number
  exactUsagePercent?: number
  newInputTokens: number
  cachedReadTokens: number
  cacheHitRate?: number
  /** 本轮输出与延迟 */
  turnInputTotal: number
  turnOutputTotal: number
  turnThoughtTokens: number
  turnAnswerTokens: number
  elapsedMs?: number
  firstTokenMs?: number
  streamDurationMs?: number
  tokensPerSec?: number
  /** 会话累计 */
  sessionNewInput: number
  sessionCachedRead: number
  sessionTotalInput: number
  sessionCacheHitRate?: number
  sessionThoughtTokens: number
  sessionAnswerTokens: number
  sessionTotalOutput: number
}

function splitInputAndCache(msg: PiChatMessage): { newIn: number; cached: number; totalIn: number } {
  const rawIn = Math.max(0, msg.inputTokens ?? 0)
  const cached = Math.max(0, msg.cacheReadTokens ?? 0)
  if (cached <= 0) {
    return { newIn: rawIn, cached: 0, totalIn: rawIn }
  }
  const ctxUsed = msg.contextUsed ?? 0
  if (rawIn < cached || (ctxUsed > 0 && Math.abs(rawIn + cached - ctxUsed) <= 64)) {
    return { newIn: rawIn, cached, totalIn: rawIn + cached }
  }
  return { newIn: rawIn - cached, cached, totalIn: rawIn }
}

function splitOutputAndThought(msg: PiChatMessage): { thought: number; answer: number; totalOut: number } {
  const rawOut = Math.max(0, msg.outputTokens ?? 0)
  const thought = Math.max(0, msg.thoughtTokens ?? 0)
  if (thought <= 0) {
    return { thought: 0, answer: rawOut, totalOut: rawOut }
  }
  const rawIn = Math.max(0, msg.inputTokens ?? 0)
  const totalTok = Math.max(0, msg.totalTokens ?? 0)
  if (totalTok >= rawIn + rawOut + thought) {
    return { thought, answer: rawOut, totalOut: rawOut + thought }
  }
  if (rawOut >= thought) {
    return { thought, answer: rawOut - thought, totalOut: rawOut }
  }
  return { thought, answer: rawOut, totalOut: rawOut + thought }
}

export function deriveContextMetrics(messages: PiChatMessage[], selectedModel: string): ContextMetrics {
  const userTurns = messages.filter((m) => m.role === 'user').length
  const assistantMsgs = messages.filter((m) => m.role === 'assistant')

  let sessionNewInput = 0
  let sessionCachedRead = 0
  let sessionTotalInput = 0
  let sessionThoughtTokens = 0
  let sessionAnswerTokens = 0
  let sessionTotalOutput = 0
  let totalSteps = 0

  let latestWithUsage: PiChatMessage | undefined
  for (const m of assistantMsgs) {
    const inPart = splitInputAndCache(m)
    const outPart = splitOutputAndThought(m)
    const hasUsage =
      m.inputTokens != null ||
      m.outputTokens != null ||
      m.totalTokens != null ||
      (m.contextUsed ?? 0) > 0 ||
      (m.cacheReadTokens ?? 0) > 0 ||
      (m.thoughtTokens ?? 0) > 0
    if (hasUsage) {
      latestWithUsage = m
      sessionNewInput += inPart.newIn
      sessionCachedRead += inPart.cached
      sessionTotalInput += inPart.totalIn
      sessionThoughtTokens += outPart.thought
      sessionAnswerTokens += outPart.answer
      sessionTotalOutput += outPart.totalOut
    }
    totalSteps += Math.max(m.stepCount ?? 0, m.toolCalls.length > 0 ? m.toolCalls.length : 1)
  }

  if (!latestWithUsage) {
    return {
      hasAnyUsage: false,
      turnCount: userTurns || assistantMsgs.length,
      stepCount: totalSteps,
      modelId: selectedModel,
      contextUsed: 0,
      isEstimatedLimit: false,
      newInputTokens: 0,
      cachedReadTokens: 0,
      turnInputTotal: 0,
      turnOutputTotal: 0,
      turnThoughtTokens: 0,
      turnAnswerTokens: 0,
      sessionNewInput: 0,
      sessionCachedRead: 0,
      sessionTotalInput: 0,
      sessionThoughtTokens: 0,
      sessionAnswerTokens: 0,
      sessionTotalOutput: 0
    }
  }

  const latestIn = splitInputAndCache(latestWithUsage)
  const latestOut = splitOutputAndThought(latestWithUsage)
  const contextUsed =
    (latestWithUsage.contextUsed ?? 0) > 0
      ? latestWithUsage.contextUsed!
      : latestIn.totalIn

  const realLimit =
    latestWithUsage.contextSize && latestWithUsage.contextSize > 0
      ? latestWithUsage.contextSize
      : undefined
  const refLimit = realLimit ? undefined : resolveReferenceContextWindow(selectedModel)
  const contextLimit = realLimit ?? refLimit
  const isEstimatedLimit = Boolean(!realLimit && refLimit)

  const exactUsagePercent =
    contextLimit && contextLimit > 0 && contextUsed > 0
      ? Math.min(100, (contextUsed / contextLimit) * 100)
      : undefined
  const usagePercent =
    exactUsagePercent != null ? Math.min(100, Math.round(exactUsagePercent)) : undefined

  const cacheHitRate =
    latestIn.cached > 0 && latestIn.totalIn > 0
      ? (latestIn.cached / latestIn.totalIn) * 100
      : undefined

  const sessionCacheHitRate =
    sessionCachedRead > 0 && sessionTotalInput > 0
      ? (sessionCachedRead / sessionTotalInput) * 100
      : undefined

  const elapsedMs = latestWithUsage.elapsedMs
  const firstTokenMs = latestWithUsage.firstTokenMs
  const streamDurationMs =
    elapsedMs != null && firstTokenMs != null && elapsedMs > firstTokenMs
      ? elapsedMs - firstTokenMs
      : elapsedMs
  const tokensPerSec =
    latestOut.totalOut > 0 && streamDurationMs != null && streamDurationMs >= 150
      ? latestOut.totalOut / (streamDurationMs / 1000)
      : undefined

  return {
    hasAnyUsage: true,
    turnCount: userTurns || assistantMsgs.length,
    stepCount: latestWithUsage.stepCount ?? totalSteps,
    modelId: selectedModel,
    contextUsed,
    contextLimit,
    isEstimatedLimit,
    usagePercent,
    exactUsagePercent,
    newInputTokens: latestIn.newIn,
    cachedReadTokens: latestIn.cached,
    cacheHitRate,
    turnInputTotal: latestIn.totalIn,
    turnOutputTotal: latestOut.totalOut,
    turnThoughtTokens: latestOut.thought,
    turnAnswerTokens: latestOut.answer,
    elapsedMs,
    firstTokenMs,
    streamDurationMs,
    tokensPerSec,
    sessionNewInput,
    sessionCachedRead,
    sessionTotalInput,
    sessionCacheHitRate,
    sessionThoughtTokens,
    sessionAnswerTokens,
    sessionTotalOutput
  }
}

const ContextMetricsCtx = createContext<ContextMetrics | null>(null)

function useContextMetrics() {
  const ctx = useContext(ContextMetricsCtx)
  if (!ctx) {
    throw new Error('Context subcomponents must be used inside <Context>')
  }
  return ctx
}

export interface ContextProps {
  messages: PiChatMessage[]
  modelId: string
  children?: ReactNode
}

export const Context = memo(function Context({ messages, modelId, children }: ContextProps) {
  const [pinnedOpen, setPinnedOpen] = useState(false)
  const [hoverOpen, setHoverOpen] = useState(false)
  const isOpen = pinnedOpen || hoverOpen

  const metrics = useMemo(() => deriveContextMetrics(messages, modelId), [messages, modelId])

  return (
    <ContextMetricsCtx.Provider value={metrics}>
      <HoverCard
        open={isOpen}
        onOpenChange={(next) => {
          setHoverOpen(next)
          if (!next) setPinnedOpen(false)
        }}
        openDelay={150}
        closeDelay={160}
      >
        {children ?? (
          <>
            <ContextTrigger onClick={() => setPinnedOpen((v) => !v)} />
            {isOpen && <ContextContent />}
          </>
        )}
      </HoverCard>
    </ContextMetricsCtx.Provider>
  )
})

function getToneClass(percent?: number) {
  if (percent == null) return 'text-subtle-foreground'
  if (percent >= 85) return 'text-danger'
  if (percent >= 65) return 'text-warning'
  return 'text-brand'
}

function getToneBarClass(percent?: number) {
  if (percent != null && percent >= 85) return 'bg-danger'
  if (percent != null && percent >= 65) return 'bg-warning'
  return 'bg-brand'
}

function ContextRingIcon({
  percent,
  size = 14,
  strokeWidth = 2
}: {
  percent?: number
  size?: number
  strokeWidth?: number
}) {
  const view = 36
  const r = (view - strokeWidth * 2 - 2) / 2
  const c = 2 * Math.PI * r
  const rawPct = percent != null ? Math.max(0, Math.min(100, percent)) : 0
  const visualPct = rawPct > 0 ? Math.max(rawPct, 5) : 0
  const offset = c - (visualPct / 100) * c

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${view} ${view}`}
      className={cn('shrink-0 -rotate-90', getToneClass(percent))}
      aria-hidden="true"
    >
      <circle
        cx={view / 2}
        cy={view / 2}
        r={r}
        fill="none"
        stroke="var(--meter-track)"
        strokeWidth={strokeWidth * 2}
      />
      {visualPct > 0 && (
        <circle
          cx={view / 2}
          cy={view / 2}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth * 2}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={offset}
          className="transition-[stroke-dashoffset] duration-300 ease-out"
        />
      )}
    </svg>
  )
}

export function ContextTrigger({
  onClick,
  className
}: {
  onClick?: () => void
  className?: string
}) {
  const m = useContextMetrics()
  const { t } = useI18n()

  const label = !m.hasAnyUsage
    ? t('ai.ctxNoDataShort')
    : m.exactUsagePercent != null
      ? `${m.isEstimatedLimit ? '~' : ''}${formatUsagePercent(m.exactUsagePercent, m.usagePercent, true)}`
      : m.contextUsed > 0
        ? formatCompactTokens(m.contextUsed)
        : formatCompactTokens(m.sessionTotalInput + m.sessionTotalOutput)

  return (
    <HoverCardTrigger asChild>
      <button
        type="button"
        onClick={onClick}
        aria-label={m.hasAnyUsage ? t('ai.ctxTitle') + ' ' + label : t('ai.ctxTitle')}
        className={cn(
          'inline-flex h-8 items-center gap-1.5 rounded-md border border-line-subtle bg-surface-2 px-2 text-sm font-medium text-muted-foreground tabular-nums transition-colors hover:border-line hover:bg-hover hover:text-foreground @max-[360px]/composer:gap-1 @max-[360px]/composer:px-1.5',
          className
        )}
      >
        <ContextRingIcon percent={m.exactUsagePercent} size={16} strokeWidth={2.4} />
        <span className={m.hasAnyUsage ? '@max-[310px]/composer:sr-only' : '@max-[360px]/composer:sr-only'}>{label}</span>
      </button>
    </HoverCardTrigger>
  )
}

interface StatCell {
  key: string
  label: string
  value: string
  unit?: string
  sub?: string
  valueClassName?: string
}

export function ContextContent({ className }: { className?: string }) {
  const m = useContextMetrics()
  const { t } = useI18n()

  const limitDisplay = m.contextLimit ? formatCompactTokens(m.contextLimit) : undefined
  const remaining =
    m.contextLimit && m.contextUsed > 0
      ? Math.max(0, m.contextLimit - m.contextUsed)
      : undefined

  // 判断当前上下文是否具备真实的新增/缓存拆分数据
  const hasInputSplit = m.newInputTokens > 0 || m.cachedReadTokens > 0
  const splitMatchesContext =
    hasInputSplit &&
    m.contextUsed > 0 &&
    Math.abs(m.newInputTokens + m.cachedReadTokens - m.contextUsed) <= Math.max(128, m.contextUsed * 0.15)

  const ctxDenominator =
    m.contextLimit && m.contextLimit > 0
      ? m.contextLimit
      : Math.max(1, m.contextUsed, m.newInputTokens + m.cachedReadTokens)

  const newInputPct = splitMatchesContext
    ? Math.min(100, (m.newInputTokens / ctxDenominator) * 100)
    : 0
  const cachedPct = splitMatchesContext
    ? Math.min(100 - newInputPct, (m.cachedReadTokens / ctxDenominator) * 100)
    : 0
  const solidUsedPct =
    !splitMatchesContext && m.contextUsed > 0
      ? Math.min(100, (m.contextUsed / ctxDenominator) * 100)
      : 0

  // 动态装配真实有效的性能指标，绝不展示 "-" 占位
  const perfStats: StatCell[] = []
  if (m.tokensPerSec != null) {
    perfStats.push({
      key: 'speed',
      label: t('ai.ctxGenSpeed'),
      value: m.tokensPerSec.toFixed(1),
      unit: 't/s',
      sub:
        m.streamDurationMs != null && m.streamDurationMs > 0
          ? t('ai.ctxStreaming', { time: formatCompactDuration(m.streamDurationMs) })
          : undefined
    })
  }
  if (m.elapsedMs != null && m.elapsedMs > 0) {
    perfStats.push({
      key: 'latency',
      label: t('ai.ctxLatency'),
      value: formatCompactDuration(m.elapsedMs),
      sub:
        m.firstTokenMs != null && m.firstTokenMs > 0
          ? t('ai.ctxFirstToken', { time: formatCompactDuration(m.firstTokenMs) })
          : undefined
    })
  }
  if (m.cacheHitRate != null) {
    perfStats.push({
      key: 'cache',
      label: t('ai.ctxCacheHit'),
      value: `${m.cacheHitRate.toFixed(1)}%`,
      valueClassName: 'text-success',
      sub:
        m.sessionCacheHitRate != null
          ? t('ai.ctxHitRate', { pct: m.sessionCacheHitRate.toFixed(0) })
          : undefined
    })
  }

  // 本轮词元明细行（仅展示 > 0 的真实维度）
  const breakdownRows: Array<{
    key: string
    dotClass: string
    label: string
    value: string
    badge?: string
  }> = []
  if (m.newInputTokens > 0) {
    breakdownRows.push({
      key: 'newIn',
      dotClass: 'bg-metric-cpu',
      label: t('ai.ctxNewInput'),
      value: formatFullTokens(m.newInputTokens)
    })
  }
  if (m.cachedReadTokens > 0) {
    breakdownRows.push({
      key: 'cached',
      dotClass: 'bg-metric-cache',
      label: t('ai.ctxCachedRead'),
      value: formatFullTokens(m.cachedReadTokens),
      badge: m.cacheHitRate != null ? `${m.cacheHitRate.toFixed(1)}%` : undefined
    })
  }
  if (m.turnThoughtTokens > 0) {
    breakdownRows.push({
      key: 'thought',
      dotClass: 'bg-metric-mem',
      label: t('ai.ctxReasoning'),
      value: formatFullTokens(m.turnThoughtTokens)
    })
  }
  if (m.turnAnswerTokens > 0) {
    breakdownRows.push({
      key: 'answer',
      dotClass: 'bg-metric-net-up',
      label: t('ai.ctxAnswer'),
      value: formatFullTokens(m.turnAnswerTokens)
    })
  }

  const hasOutputSplit = m.turnThoughtTokens > 0 && m.turnAnswerTokens > 0
  const outTotal = m.turnThoughtTokens + m.turnAnswerTokens
  const thoughtPct = hasOutputSplit ? (m.turnThoughtTokens / outTotal) * 100 : 0

  const hasSessionTotals = m.sessionTotalInput > 0 || m.sessionTotalOutput > 0
  const sessNewInPct =
    m.sessionTotalInput > 0 ? (m.sessionNewInput / m.sessionTotalInput) * 100 : 0
  const sessCachedPct =
    m.sessionTotalInput > 0 ? (m.sessionCachedRead / m.sessionTotalInput) * 100 : 0
  const sessThoughtPct =
    m.sessionTotalOutput > 0 ? (m.sessionThoughtTokens / m.sessionTotalOutput) * 100 : 0
  const sessAnswerPct =
    m.sessionTotalOutput > 0 ? (m.sessionAnswerTokens / m.sessionTotalOutput) * 100 : 0

  const showSingleLatencyTimeline =
    perfStats.length === 1 && perfStats[0].key === 'latency' && m.elapsedMs != null && m.elapsedMs > 0
  const ttftPct =
    m.elapsedMs && m.elapsedMs > 0 && m.firstTokenMs != null && m.firstTokenMs > 0
      ? Math.min(100, (m.firstTokenMs / m.elapsedMs) * 100)
      : 0

  const modelLabel = m.modelId && m.modelId !== 'default' ? m.modelId : ''

  return (
    <HoverCardContent
      align="end"
      sideOffset={8}
      className={cn('w-[332px] overflow-hidden border-line p-0 text-xs', className)}
    >
      {!m.hasAnyUsage ? (
        <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-5 text-center">
          <ContextRingIcon percent={undefined} size={28} strokeWidth={2.2} />
          <div className="font-medium text-foreground">{t('ai.ctxTitle')}</div>
          <div className="text-[11px] text-muted-foreground">{t('ai.ctxNotReported')}</div>
          {m.turnCount > 0 && (
            <div className="mt-0.5 font-mono text-[10px] text-subtle-foreground tabular-nums">
              {t('ai.ctxSessionRounds', { turns: m.turnCount })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col">
          {/* 1. 主视觉区：上下文窗口仪表盘 */}
          <div className="px-3.5 pt-3.5 pb-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t('ai.ctxWindow')}
              </span>
              <div className="flex items-center gap-1.5">
                {m.isEstimatedLimit && (
                  <Badge variant="outline" className="h-[18px] px-1.5 text-[10px] font-normal">
                    {t('ai.ctxEstimatedTag')}
                  </Badge>
                )}
                {m.stepCount > 0 && (
                  <Badge variant="secondary" className="h-[18px] px-1.5 font-mono text-[10px] tabular-nums">
                    {t('ai.ctxStepBadge', { count: m.stepCount })}
                  </Badge>
                )}
              </div>
            </div>

            {/* 环形仪表 + 大号占比数字 + 右侧精确用量 */}
            <div className="mt-2.5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <ContextRingIcon percent={m.exactUsagePercent} size={36} strokeWidth={2.4} />
                <div>
                  <div
                    className={cn(
                      'font-mono text-[22px] leading-none font-bold tracking-tight tabular-nums',
                      m.exactUsagePercent != null ? getToneClass(m.exactUsagePercent) : 'text-foreground'
                    )}
                  >
                    {m.exactUsagePercent != null
                      ? `${m.isEstimatedLimit ? '~' : ''}${formatUsagePercent(m.exactUsagePercent, m.usagePercent)}`
                      : formatCompactTokens(m.contextUsed)}
                  </div>
                  {remaining != null && (
                    <div className="mt-1 font-mono text-[11px] text-muted-foreground tabular-nums">
                      {t('ai.ctxLeft')} {formatCompactTokens(remaining)}
                    </div>
                  )}
                </div>
              </div>

              {m.contextUsed > 0 && (
                <div className="text-right font-mono tabular-nums">
                  <div className="text-[13px] font-semibold text-foreground">
                    {formatFullTokens(m.contextUsed)}
                  </div>
                  {limitDisplay && (
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      / {m.isEstimatedLimit ? `~${limitDisplay}` : limitDisplay}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 胶囊分段条（有真实细分画双段，否则按真实占用画实心条） */}
            {m.contextUsed > 0 && (
              <div className="mt-3 space-y-1.5">
                <div className="flex h-2 w-full gap-px overflow-hidden rounded-full bg-meter-track">
                  {splitMatchesContext ? (
                    <>
                      {m.newInputTokens > 0 && (
                        <div
                          className="h-full min-w-[4px] bg-metric-cpu transition-[width] duration-300"
                          style={{ width: `${newInputPct}%` }}
                        />
                      )}
                      {m.cachedReadTokens > 0 && (
                        <div
                          className="h-full min-w-[4px] bg-metric-cache transition-[width] duration-300"
                          style={{ width: `${cachedPct}%` }}
                        />
                      )}
                    </>
                  ) : (
                    <div
                      className={cn(
                        'h-full min-w-[6px] rounded-full transition-[width] duration-300',
                        getToneBarClass(m.exactUsagePercent)
                      )}
                      style={{ width: `${solidUsedPct}%` }}
                    />
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground tabular-nums">
                  {splitMatchesContext ? (
                    <div className="flex items-center gap-3">
                      {m.newInputTokens > 0 && (
                        <span className="inline-flex items-center gap-1.5">
                          <span className="size-1.5 rounded-full bg-metric-cpu" />
                          <span>
                            {t('ai.ctxNewInput')} {formatCompactTokens(m.newInputTokens)}
                          </span>
                        </span>
                      )}
                      {m.cachedReadTokens > 0 && (
                        <span className="inline-flex items-center gap-1.5">
                          <span className="size-1.5 rounded-full bg-metric-cache" />
                          <span>
                            {t('ai.ctxCachedRead')} {formatCompactTokens(m.cachedReadTokens)}
                          </span>
                        </span>
                      )}
                    </div>
                  ) : (
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className={cn('size-1.5 rounded-full', getToneBarClass(m.exactUsagePercent))}
                      />
                      <span>
                        {t('ai.ctxUsed')} {formatCompactTokens(m.contextUsed)}
                      </span>
                    </span>
                  )}
                  {remaining != null && (
                    <span>
                      {t('ai.ctxLeft')} {formatCompactTokens(remaining)}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 2. 自适应性能指标区（仅渲染非空项，绝无 "-" 占位） */}
          {showSingleLatencyTimeline ? (
            <div className="border-t border-line-subtle px-3.5 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t('ai.ctxLatency')}
                </span>
                <span className="font-mono text-[13px] font-semibold text-foreground tabular-nums">
                  {formatCompactDuration(m.elapsedMs!)}
                </span>
              </div>
              <div className="mt-1.5 flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-meter-track">
                {ttftPct > 0 && (
                  <div
                    className="h-full min-w-[4px] bg-muted-foreground/40"
                    style={{ width: `${ttftPct}%` }}
                  />
                )}
                <div className="h-full flex-1 bg-brand" />
              </div>
              {m.firstTokenMs != null && m.firstTokenMs > 0 && (
                <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-1.5 rounded-full bg-muted-foreground/45" />
                    <span>{t('ai.ctxFirstToken', { time: formatCompactDuration(m.firstTokenMs) })}</span>
                  </span>
                  {m.streamDurationMs != null && m.streamDurationMs > 0 && m.streamDurationMs < m.elapsedMs! && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-1.5 rounded-full bg-brand" />
                      <span>{t('ai.ctxStreaming', { time: formatCompactDuration(m.streamDurationMs) })}</span>
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : perfStats.length > 0 ? (
            <div
              className={cn(
                'grid divide-x divide-line-subtle border-t border-line-subtle bg-surface-2/35',
                perfStats.length === 1 && 'grid-cols-1',
                perfStats.length === 2 && 'grid-cols-2',
                perfStats.length >= 3 && 'grid-cols-3'
              )}
            >
              {perfStats.map((cell) => (
                <div key={cell.key} className="min-w-0 px-3 py-2.5">
                  <div className="truncate text-[10px] font-medium text-muted-foreground">
                    {cell.label}
                  </div>
                  <div
                    className={cn(
                      'mt-1 truncate font-mono text-[14px] leading-tight font-semibold text-foreground tabular-nums',
                      cell.valueClassName
                    )}
                  >
                    {cell.value}
                    {cell.unit && (
                      <span className="ml-0.5 text-[10px] font-normal text-muted-foreground">
                        {cell.unit}
                      </span>
                    )}
                  </div>
                  {cell.sub && (
                    <div className="mt-0.5 truncate font-mono text-[10px] text-subtle-foreground tabular-nums">
                      {cell.sub}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          {/* 3. 本轮结构化词元明细（全右对齐键值表，无 0 行噪音） */}
          {breakdownRows.length > 0 && (
            <div className="border-t border-line-subtle px-3.5 py-2.5">
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                <span>{t('ai.ctxBreakdown')}</span>
                {m.turnOutputTotal > 0 && (
                  <span className="font-mono text-[10px] text-subtle-foreground tabular-nums">
                    {t('ai.ctxCurrentOutput')} {formatCompactTokens(m.turnOutputTotal)}
                  </span>
                )}
              </div>
              <div className="space-y-1">
                {breakdownRows.map((row) => (
                  <div
                    key={row.key}
                    className="flex items-center justify-between gap-2 text-[11px] leading-5"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2 text-muted-foreground">
                      <span className={cn('size-1.5 shrink-0 rounded-full', row.dotClass)} />
                      <span className="truncate">{row.label}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 font-mono font-medium text-foreground tabular-nums">
                      <span>{row.value}</span>
                      {row.badge && (
                        <span className="rounded bg-[var(--status-success-bg)] px-1 py-px text-[10px] text-success">
                          {row.badge}
                        </span>
                      )}
                    </span>
                  </div>
                ))}
              </div>
              {hasOutputSplit && (
                <div className="mt-2 flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-meter-track">
                  <div
                    className="h-full min-w-[4px] bg-metric-mem"
                    style={{ width: `${thoughtPct}%` }}
                  />
                  <div
                    className="h-full min-w-[4px] bg-metric-net-up"
                    style={{ width: `${100 - thoughtPct}%` }}
                  />
                </div>
              )}
            </div>
          )}

          {/* 4. 会话累计汇总（仅当真实累计 > 0 时渲染，杜绝 0 满条 bug） */}
          {hasSessionTotals && (
            <div className="space-y-2 border-t border-line-subtle px-3.5 py-2.5">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t('ai.ctxSessionTotal')}
              </div>

              {m.sessionTotalInput > 0 && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-foreground">{t('ai.ctxTotalInput')}</span>
                    <span className="flex items-center gap-1.5 font-mono font-medium text-foreground tabular-nums">
                      <span>{formatCompactTokens(m.sessionTotalInput)}</span>
                      {m.sessionCacheHitRate != null && (
                        <span className="text-[10px] text-success">
                          {t('ai.ctxHitRate', { pct: m.sessionCacheHitRate.toFixed(1) })}
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-meter-track">
                    {m.sessionNewInput > 0 && (
                      <div
                        className="h-full min-w-[4px] bg-metric-cpu"
                        style={{ width: `${sessNewInPct}%` }}
                      />
                    )}
                    {m.sessionCachedRead > 0 && (
                      <div
                        className="h-full min-w-[4px] bg-metric-cache"
                        style={{ width: `${sessCachedPct}%` }}
                      />
                    )}
                  </div>
                </div>
              )}

              {m.sessionTotalOutput > 0 && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-foreground">{t('ai.ctxTotalOutput')}</span>
                    <span className="font-mono font-medium text-foreground tabular-nums">
                      {formatCompactTokens(m.sessionTotalOutput)}
                    </span>
                  </div>
                  <div className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-meter-track">
                    {m.sessionThoughtTokens > 0 && (
                      <div
                        className="h-full min-w-[4px] bg-metric-mem"
                        style={{ width: `${sessThoughtPct}%` }}
                      />
                    )}
                    {m.sessionAnswerTokens > 0 && (
                      <div
                        className="h-full min-w-[4px] bg-metric-net-up"
                        style={{ width: `${sessAnswerPct}%` }}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 5. 紧凑收口页脚 */}
          <div className="flex items-center justify-between gap-2 border-t border-line-subtle bg-surface-2/55 px-3.5 py-2 text-[10px] text-muted-foreground">
            <span className="min-w-0 truncate font-mono" title={modelLabel || undefined}>
              {modelLabel || t('ai.ctxSessionRounds', { turns: m.turnCount })}
            </span>
            {modelLabel && m.turnCount > 0 && (
              <span className="shrink-0 font-mono text-subtle-foreground tabular-nums">
                {t('ai.ctxSessionRounds', { turns: m.turnCount })}
              </span>
            )}
          </div>
        </div>
      )}
    </HoverCardContent>
  )
}
