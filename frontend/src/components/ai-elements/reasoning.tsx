import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { ChevronDown, ChevronRight, Sparkles } from '@/components/icons'
import { Shimmer } from '@/components/ai-elements/shimmer'
import { AiMarkdownView } from '@/components/pi/AiMarkdownView'
import { extractThinkingHeadline, formatCompactDuration } from '@/components/pi/acpTimeline'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

const AUTO_CLOSE_DELAY_MS = 900

interface ReasoningContextValue {
  isStreaming: boolean
  isOpen: boolean
  setIsOpen: (open: boolean) => void
  startedAt?: number
  endedAt?: number
  duration?: number
}

const ReasoningContext = createContext<ReasoningContextValue | null>(null)

function useReasoningContext() {
  const ctx = useContext(ReasoningContext)
  if (!ctx) {
    throw new Error('Reasoning subcomponents must be used inside <Reasoning>')
  }
  return ctx
}

export interface ReasoningProps {
  isStreaming?: boolean
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  startedAt?: number
  endedAt?: number
  duration?: number
  className?: string
  children?: ReactNode
}

export const Reasoning = memo(function Reasoning({
  isStreaming = false,
  open: controlledOpen,
  defaultOpen,
  onOpenChange,
  startedAt,
  endedAt,
  duration,
  className,
  children
}: ReasoningProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(
    defaultOpen ?? isStreaming
  )
  const userToggledRef = useRef(false)
  const hasAutoClosedRef = useRef(false)
  const wasStreamingRef = useRef(isStreaming)

  const isControlled = controlledOpen !== undefined
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen

  const setIsOpen = useCallback(
    (next: boolean, fromUser = false) => {
      if (fromUser) userToggledRef.current = true
      if (!isControlled) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [isControlled, onOpenChange]
  )

  useEffect(() => {
    if (isStreaming) {
      wasStreamingRef.current = true
      hasAutoClosedRef.current = false
      if (!userToggledRef.current && !isOpen) {
        setIsOpen(true, false)
      }
      return
    }

    if (wasStreamingRef.current && !hasAutoClosedRef.current && !userToggledRef.current && isOpen) {
      const timer = window.setTimeout(() => {
        hasAutoClosedRef.current = true
        setIsOpen(false, false)
      }, AUTO_CLOSE_DELAY_MS)
      return () => window.clearTimeout(timer)
    }
  }, [isStreaming, isOpen, setIsOpen])

  const handleUserToggle = useCallback((next: boolean) => setIsOpen(next, true), [setIsOpen])

  const ctx = useMemo<ReasoningContextValue>(
    () => ({
      isStreaming,
      isOpen,
      setIsOpen: handleUserToggle,
      startedAt,
      endedAt,
      duration
    }),
    [isStreaming, isOpen, handleUserToggle, startedAt, endedAt, duration]
  )

  return (
    <ReasoningContext.Provider value={ctx}>
      <Collapsible
        open={isOpen}
        onOpenChange={handleUserToggle}
        className={cn('group rounded-md border border-line-subtle bg-surface-1/80', className)}
      >
        {children}
      </Collapsible>
    </ReasoningContext.Provider>
  )
})

/** 独立叶子计时器：仅重绘状态短语，避免每秒把整篇思考 Markdown 强行重渲染 */
const ReasoningStatusText = memo(function ReasoningStatusText({
  isStreaming,
  startedAt,
  endedAt,
  duration
}: {
  isStreaming: boolean
  startedAt?: number
  endedAt?: number
  duration?: number
}) {
  const { t } = useI18n()
  const [nowTs, setNowTs] = useState(() => Date.now())

  useEffect(() => {
    if (!isStreaming || !startedAt) return
    setNowTs(Date.now())
    const timer = window.setInterval(() => setNowTs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [isStreaming, startedAt])

  const durationLabel = useMemo(() => {
    if (typeof duration === 'number' && duration >= 0) {
      return formatCompactDuration(duration * 1000)
    }
    if (isStreaming && startedAt) {
      return formatCompactDuration(Math.max(0, nowTs - startedAt))
    }
    if (startedAt && endedAt && endedAt >= startedAt) {
      return formatCompactDuration(endedAt - startedAt)
    }
    return ''
  }, [duration, isStreaming, startedAt, endedAt, nowTs])

  const statusLabel = isStreaming
    ? durationLabel
      ? t('ai.thinkingWithTime', { duration: durationLabel })
      : t('ai.thinkingEllipsis')
    : durationLabel
      ? t('ai.thoughtForTime', { duration: durationLabel })
      : t('ai.thoughtDone')

  if (isStreaming) {
    return (
      <Shimmer className="font-medium text-xs" duration={1.8}>
        {statusLabel}
      </Shimmer>
    )
  }
  return <span className="shrink-0 font-medium text-muted-foreground">{statusLabel}</span>
})

export interface ReasoningTriggerProps {
  text?: string
  className?: string
  children?: ReactNode
}

export const ReasoningTrigger = memo(function ReasoningTrigger({
  text = '',
  className,
  children
}: ReasoningTriggerProps) {
  const { isStreaming, isOpen, startedAt, endedAt, duration } = useReasoningContext()
  const headline = useMemo(() => (!isOpen ? extractThinkingHeadline(text) : ''), [isOpen, text])

  return (
    <CollapsibleTrigger asChild>
      <button
        type="button"
        className={cn(
          'flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-hover/70',
          className
        )}
      >
        {children ?? (
          <>
            <span className="flex min-w-0 items-center gap-1.5">
              <Sparkles
                className={cn(
                  'size-3.5 shrink-0 text-brand',
                  isStreaming && 'animate-pulse'
                )}
              />
              <ReasoningStatusText
                isStreaming={isStreaming}
                startedAt={startedAt}
                endedAt={endedAt}
                duration={duration}
              />
              {!isOpen && headline && (
                <span className="truncate text-[11px] text-subtle-foreground">
                  · {headline}
                </span>
              )}
            </span>
            {isOpen ? (
              <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
            ) : (
              <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
            )}
          </>
        )}
      </button>
    </CollapsibleTrigger>
  )
})

export interface ReasoningContentProps {
  children: string
  className?: string
}

export const ReasoningContent = memo(function ReasoningContent({
  children,
  className
}: ReasoningContentProps) {
  const { isStreaming, isOpen } = useReasoningContext()

  return (
    <CollapsibleContent>
      {isOpen && (
        <div className={cn('border-t border-line-subtle px-2.5 py-2', className)}>
          <div className="border-l-2 border-brand/30 pl-2.5 text-xs text-muted-foreground">
            <AiMarkdownView text={children} streaming={isStreaming} />
          </div>
        </div>
      )}
    </CollapsibleContent>
  )
})
