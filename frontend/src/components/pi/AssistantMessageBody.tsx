import { memo, useMemo } from 'react'
import {
  ChainOfThought,
  ChainOfThoughtContent,
  ChainOfThoughtHeader,
  ChainOfThoughtStep,
  Plan,
  PlanAction,
  PlanContent,
  PlanHeader,
  PlanItem,
  PlanTitle,
  PlanTrigger,
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
  Terminal,
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput
} from '@/components/ai-elements'
import { AiMarkdownView } from '@/components/pi/AiMarkdownView'
import {
  deriveRenderSegments,
  describeToolCall,
  parseToolResultPayload
} from '@/components/pi/acpTimeline'
import { Badge } from '@/components/ui/badge'
import { useI18n } from '@/lib/i18n'
import type { PiChatMessage, PiToolCallItem } from '@/stores/piStore'

interface AssistantMessageBodyProps {
  msg: PiChatMessage
  hostsById: Map<string, string>
  isZh: boolean
  onInsertToTerminal?: (code: string) => void
}

function getToolStatus(tc: PiToolCallItem): 'running' | 'completed' | 'error' {
  if (!tc.done) return 'running'
  return tc.isError ? 'error' : 'completed'
}

function mapStepStatus(tc: PiToolCallItem): 'active' | 'error' | 'complete' {
  if (!tc.done) return 'active'
  return tc.isError ? 'error' : 'complete'
}

const SingleToolItem = memo(function SingleToolItem({
  tc,
  hostsById,
  isZh,
  onInsertToTerminal
}: {
  tc: PiToolCallItem
  hostsById: Map<string, string>
  isZh: boolean
  onInsertToTerminal?: (code: string) => void
}) {
  const { t } = useI18n()
  const desc = useMemo(() => describeToolCall(tc, hostsById, isZh), [tc, hostsById, isZh])
  const parsed = useMemo(
    () => parseToolResultPayload(tc.resultText, desc.iconKind, desc.normName, isZh),
    [tc.resultText, desc.iconKind, desc.normName, isZh]
  )
  const status = getToolStatus(tc)
  const isRunning = !tc.done
  const hasOutput = Boolean(parsed.text.trim())
  const isTerminalTool =
    desc.iconKind === 'terminal' && Boolean(desc.commandText || parsed.text || isRunning)

  if (isTerminalTool && isRunning) {
    return (
      <Terminal
        output={parsed.text}
        command={desc.commandText || desc.summary}
        hostLabel={desc.hostLabel}
        isStreaming
        autoScroll
        onInsertToTerminal={onInsertToTerminal}
      />
    )
  }

  const defaultOpen = tc.isError || (isTerminalTool && hasOutput)

  return (
    <Tool status={status} defaultOpen={defaultOpen}>
      <ToolHeader
        title={desc.actionLabel}
        summary={desc.summary}
        hostLabel={desc.hostLabel}
        resultBadge={parsed.badgeText}
        iconKind={desc.iconKind}
        status={status}
        durationMs={parsed.durationMs ?? tc.durationMs}
      />
      <ToolContent>
        {isTerminalTool ? (
          <>
            <Terminal
              output={parsed.text}
              command={desc.commandText}
              hostLabel={desc.hostLabel}
              exitCode={parsed.exitCode}
              durationMs={parsed.durationMs ?? tc.durationMs}
              truncated={parsed.truncated}
              onInsertToTerminal={onInsertToTerminal}
            />
            {tc.isError && !hasOutput && <ToolOutput errorText={t('ai.commandFailedMsg')} />}
          </>
        ) : (
          <>
            <ToolInput input={desc.effectiveArgsJson} />
            <ToolOutput
              output={tc.isError ? undefined : parsed.text}
              errorText={tc.isError ? parsed.text || t('ai.toolFailedMsg') : undefined}
              preformatted={parsed.isJsonFormatted}
            />
          </>
        )}
      </ToolContent>
    </Tool>
  )
})

const ToolGroupStepItem = memo(function ToolGroupStepItem({
  tc,
  hostsById,
  isZh,
  isLast,
  onInsertToTerminal
}: {
  tc: PiToolCallItem
  hostsById: Map<string, string>
  isZh: boolean
  isLast: boolean
  onInsertToTerminal?: (code: string) => void
}) {
  const { t } = useI18n()
  const desc = useMemo(() => describeToolCall(tc, hostsById, isZh), [tc, hostsById, isZh])
  const parsed = useMemo(
    () => parseToolResultPayload(tc.resultText, desc.iconKind, desc.normName, isZh),
    [tc.resultText, desc.iconKind, desc.normName, isZh]
  )
  const status = getToolStatus(tc)
  const isRunning = !tc.done
  const hasOutput = Boolean(parsed.text.trim())
  const isTerminalStep =
    desc.iconKind === 'terminal' && Boolean(desc.commandText || parsed.text || isRunning)
  const hasDetail = Boolean(
    isTerminalStep || desc.effectiveArgsJson || parsed.text || tc.isError
  )
  const isStepActiveOrErr = isRunning || tc.isError

  return (
    <ChainOfThoughtStep
      label={desc.actionLabel}
      description={desc.summary}
      hostLabel={desc.hostLabel}
      resultBadge={parsed.badgeText}
      status={mapStepStatus(tc)}
      rawStatus={status}
      iconKind={desc.iconKind}
      durationMs={parsed.durationMs ?? tc.durationMs}
      isLast={isLast}
      defaultDetailOpen={isStepActiveOrErr}
    >
      {hasDetail && (
        <>
          {isTerminalStep ? (
            <>
              <Terminal
                output={parsed.text}
                command={desc.commandText}
                hostLabel={desc.hostLabel}
                isStreaming={isRunning}
                autoScroll={isRunning}
                exitCode={parsed.exitCode}
                durationMs={parsed.durationMs ?? tc.durationMs}
                truncated={parsed.truncated}
                onInsertToTerminal={onInsertToTerminal}
              />
              {tc.isError && !hasOutput && (
                <ToolOutput errorText={t('ai.commandFailedMsg')} />
              )}
            </>
          ) : (
            <>
              <ToolInput input={desc.effectiveArgsJson} />
              <ToolOutput
                output={tc.isError ? undefined : parsed.text}
                errorText={tc.isError ? parsed.text || t('ai.toolFailedMsg') : undefined}
                preformatted={parsed.isJsonFormatted}
              />
            </>
          )}
        </>
      )}
    </ChainOfThoughtStep>
  )
})

const ToolGroupBlock = memo(function ToolGroupBlock({
  toolCalls,
  hostsById,
  isZh,
  onInsertToTerminal
}: {
  toolCalls: PiToolCallItem[]
  hostsById: Map<string, string>
  isZh: boolean
  onInsertToTerminal?: (code: string) => void
}) {
  const { t } = useI18n()

  if (toolCalls.length === 1) {
    return (
      <SingleToolItem
        tc={toolCalls[0]}
        hostsById={hostsById}
        isZh={isZh}
        onInsertToTerminal={onInsertToTerminal}
      />
    )
  }

  const completedCount = toolCalls.filter((item) => item.done && !item.isError).length
  const runningTool = toolCalls.find((item) => !item.done)
  const errorCount = toolCalls.filter((item) => item.done && item.isError).length
  const hasActiveOrError = Boolean(runningTool) || errorCount > 0
  const totalDurationMs = toolCalls.reduce((sum, item) => sum + (item.durationMs ?? 0), 0)

  let title = t('ai.executedSteps', { count: toolCalls.length })
  if (runningTool) {
    const activeDesc = describeToolCall(runningTool, hostsById, isZh)
    title = activeDesc.summary
      ? `${activeDesc.actionLabel}: ${activeDesc.summary}`
      : activeDesc.actionLabel
  } else if (errorCount > 0) {
    title = t('ai.executedStepsFailed', { count: toolCalls.length, failed: errorCount })
  }

  return (
    <ChainOfThought defaultOpen={hasActiveOrError}>
      <ChainOfThoughtHeader
        title={title}
        countLabel={`${completedCount}/${toolCalls.length}`}
        isStreaming={Boolean(runningTool)}
        durationMs={totalDurationMs > 0 ? totalDurationMs : undefined}
      />
      <ChainOfThoughtContent>
        {toolCalls.map((tc, index) => (
          <ToolGroupStepItem
            key={tc.toolCallId}
            tc={tc}
            hostsById={hostsById}
            isZh={isZh}
            isLast={index === toolCalls.length - 1}
            onInsertToTerminal={onInsertToTerminal}
          />
        ))}
      </ChainOfThoughtContent>
    </ChainOfThought>
  )
})

export const AssistantMessageBody = memo(function AssistantMessageBody({
  msg,
  hostsById,
  isZh,
  onInsertToTerminal
}: AssistantMessageBodyProps) {
  const { t } = useI18n()
  const segments = useMemo(() => deriveRenderSegments(msg), [msg])
  const completedPlanCount = useMemo(
    () => msg.plan.filter((entry) => entry.status === 'completed').length,
    [msg.plan]
  )

  return (
    <div className="space-y-2">
      {msg.plan.length > 0 && (
        <Plan defaultOpen>
          <PlanHeader>
            <PlanTitle>{t('ai.executionPlan')}</PlanTitle>
            <PlanAction>
              <Badge
                variant={completedPlanCount === msg.plan.length ? 'success' : 'outline'}
                className="px-1.5 py-0 font-mono text-[10px] tabular-nums"
              >
                {completedPlanCount}/{msg.plan.length}
              </Badge>
              <PlanTrigger />
            </PlanAction>
          </PlanHeader>
          <PlanContent>
            {msg.plan.map((entry, idx) => (
              <PlanItem key={`${entry.content}-${idx}`} entry={entry} />
            ))}
          </PlanContent>
        </Plan>
      )}

      {segments.map((seg) => {
        switch (seg.kind) {
          case 'thinking':
            if (!seg.text.trim() && !seg.active) return null
            return (
              <Reasoning
                key={seg.id}
                isStreaming={seg.active}
                startedAt={seg.startedAt}
                endedAt={seg.endedAt}
              >
                <ReasoningTrigger text={seg.text} />
                {seg.text.trim() && <ReasoningContent>{seg.text}</ReasoningContent>}
              </Reasoning>
            )
          case 'tool_group':
            return (
              <ToolGroupBlock
                key={seg.id}
                toolCalls={seg.toolCalls}
                hostsById={hostsById}
                isZh={isZh}
                onInsertToTerminal={onInsertToTerminal}
              />
            )
          case 'text':
            return (
              <AiMarkdownView
                key={seg.id}
                text={seg.text}
                streaming={msg.status === 'streaming'}
                onInsertToTerminal={onInsertToTerminal}
              />
            )
        }
      })}

      {msg.error && (
        <div className="rounded-md border border-danger/35 bg-[var(--status-danger-bg)] px-2.5 py-1.5 text-xs text-danger">
          {msg.error}
        </div>
      )}
    </div>
  )
})
