import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { ArrowDown } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

interface ConversationContextValue {
  scrollRef: React.RefObject<HTMLDivElement | null>
  isAtBottom: boolean
  onScroll: () => void
  scrollToBottom: (behavior?: ScrollBehavior) => void
}

const ConversationContext = createContext<ConversationContextValue | null>(null)

function useConversationContext() {
  const ctx = useContext(ConversationContext)
  if (!ctx) {
    throw new Error('Conversation subcomponents must be used inside <Conversation>')
  }
  return ctx
}

const STICKY_THRESHOLD_PX = 80

export interface ConversationProps {
  scrollTrigger?: unknown
  resetTrigger?: unknown
  enabled?: boolean
  className?: string
  children?: ReactNode
}

export function Conversation({
  scrollTrigger,
  resetTrigger,
  enabled = true,
  className,
  children
}: ConversationProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const scrollRafRef = useRef<number | null>(null)
  const [isAtBottom, setIsAtBottom] = useState(true)

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = dist <= STICKY_THRESHOLD_PX
    if (nearBottom !== stickToBottomRef.current) {
      stickToBottomRef.current = nearBottom
      setIsAtBottom(nearBottom)
    }
  }, [])

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = scrollRef.current
    stickToBottomRef.current = true
    setIsAtBottom(true)
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior })
  }, [])

  useEffect(() => {
    if (!enabled) return
    stickToBottomRef.current = true
    setIsAtBottom(true)
    const raf = window.requestAnimationFrame(() => {
      const el = scrollRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
    return () => window.cancelAnimationFrame(raf)
  }, [resetTrigger, enabled])

  useEffect(() => {
    if (!enabled || !stickToBottomRef.current) return
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null
      if (!stickToBottomRef.current) return
      const el = scrollRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
  }, [scrollTrigger, enabled])

  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    },
    []
  )

  const value = useMemo<ConversationContextValue>(
    () => ({
      scrollRef,
      isAtBottom,
      onScroll: handleScroll,
      scrollToBottom
    }),
    [isAtBottom, handleScroll, scrollToBottom]
  )

  return (
    <ConversationContext.Provider value={value}>
      <div
        data-slot="conversation"
        className={cn('relative flex min-h-0 flex-1 flex-col', className)}
      >
        {children}
      </div>
    </ConversationContext.Provider>
  )
}

export function ConversationContent({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  const { scrollRef, onScroll } = useConversationContext()

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      data-slot="conversation-content"
      className={cn('min-h-0 flex-1 space-y-3 overflow-y-auto p-3', className)}
    >
      {children}
    </div>
  )
}

export function ConversationEmptyState({
  icon,
  title,
  description,
  className,
  children
}: {
  icon?: ReactNode
  title?: string
  description?: string
  className?: string
  children?: ReactNode
}) {
  return (
    <div
      className={cn(
        'flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center',
        className
      )}
    >
      {children ?? (
        <>
          {icon && <div className="text-muted-foreground">{icon}</div>}
          {title && <h3 className="text-sm font-medium text-foreground">{title}</h3>}
          {description && (
            <p className="max-w-xs text-xs text-muted-foreground">{description}</p>
          )}
        </>
      )}
    </div>
  )
}

export function ConversationScrollButton({
  label,
  className
}: {
  label?: string
  className?: string
}) {
  const { isAtBottom, scrollToBottom } = useConversationContext()
  const { t } = useI18n()
  if (isAtBottom) return null

  const resolvedLabel = label ?? t('ai.scrollToBottom')

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="xs"
          variant="secondary"
          aria-label={resolvedLabel}
          onClick={() => scrollToBottom('smooth')}
          className={cn(
            'absolute right-3 bottom-3 z-10 h-7 gap-1 rounded-full border border-line-strong/80 px-2.5 shadow-md',
            className
          )}
        >
          <ArrowDown className="size-3" />
          <span className="text-[11px]">{resolvedLabel}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{resolvedLabel}</TooltipContent>
    </Tooltip>
  )
}
