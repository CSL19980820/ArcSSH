import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode
} from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleIcon,
  ListChecks,
  Loader2,
  XCircle
} from '@/components/icons'
import { Shimmer } from '@/components/ai-elements/shimmer'
import { ToolSemanticIcon, ToolStatusBadge } from '@/components/ai-elements/tool'
import { formatCompactDuration, type ToolIconKind } from '@/components/pi/acpTimeline'
import { Badge } from '@/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'

interface ChainOfThoughtContextValue {
  isOpen: boolean
}

const ChainOfThoughtContext = createContext<ChainOfThoughtContextValue>({ isOpen: false })

export interface ChainOfThoughtProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  className?: string
  children?: ReactNode
}

export function ChainOfThought({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  className,
  children
}: ChainOfThoughtProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const isControlled = controlledOpen !== undefined
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen

  const handleOpenChange = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  const value = useMemo(() => ({ isOpen }), [isOpen])

  return (
    <ChainOfThoughtContext.Provider value={value}>
      <Collapsible
        open={isOpen}
        onOpenChange={handleOpenChange}
        className={cn(
          'overflow-hidden rounded-md border border-line-subtle bg-surface-1/80',
          className
        )}
      >
        {children}
      </Collapsible>
    </ChainOfThoughtContext.Provider>
  )
}

export interface ChainOfThoughtHeaderProps {
  title: string
  countLabel?: string
  isStreaming?: boolean
  durationMs?: number
  className?: string
  children?: ReactNode
}

export function ChainOfThoughtHeader({
  title,
  countLabel,
  isStreaming = false,
  durationMs,
  className,
  children
}: ChainOfThoughtHeaderProps) {
  const { isOpen } = useContext(ChainOfThoughtContext)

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
              {isStreaming ? (
                <Loader2 className="size-3.5 shrink-0 animate-spin text-brand" />
              ) : (
                <ListChecks className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              {isStreaming ? (
                <Shimmer className="truncate font-medium text-xs" duration={1.8}>
                  {title}
                </Shimmer>
              ) : (
                <span className="truncate font-medium text-foreground">{title}</span>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {typeof durationMs === 'number' && durationMs > 0 && !isStreaming && (
                <span className="font-mono text-[10px] text-subtle-foreground tabular-nums">
                  {formatCompactDuration(durationMs)}
                </span>
              )}
              {countLabel && (
                <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px] tabular-nums">
                  {countLabel}
                </Badge>
              )}
              {isOpen ? (
                <ChevronDown className="size-3.5 text-subtle-foreground" />
              ) : (
                <ChevronRight className="size-3.5 text-subtle-foreground" />
              )}
            </span>
          </>
        )}
      </button>
    </CollapsibleTrigger>
  )
}

export function ChainOfThoughtContent({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  const { isOpen } = useContext(ChainOfThoughtContext)
  return (
    <CollapsibleContent>
      {isOpen && (
        <div className={cn('border-t border-line-subtle px-2.5 py-2', className)}>
          <div className="space-y-1.5">{children}</div>
        </div>
      )}
    </CollapsibleContent>
  )
}

export interface ChainOfThoughtStepProps {
  label: string
  description?: string
  hostLabel?: string
  resultBadge?: string
  status?: 'complete' | 'active' | 'pending' | 'error'
  rawStatus?: string
  iconKind?: ToolIconKind
  durationMs?: number
  isLast?: boolean
  defaultDetailOpen?: boolean
  className?: string
  children?: ReactNode
}

export function ChainOfThoughtStep({
  label,
  description,
  hostLabel,
  resultBadge,
  status = 'complete',
  rawStatus,
  iconKind,
  durationMs,
  isLast = false,
  defaultDetailOpen = false,
  className,
  children
}: ChainOfThoughtStepProps) {
  const [detailOpen, setDetailOpen] = useState(defaultDetailOpen)
  const hasDetail = Boolean(children)

  const renderBulletIcon = () => {
    if (status === 'active') {
      return <Loader2 className="size-3.5 animate-spin text-brand" />
    }
    if (status === 'error') {
      return <XCircle className="size-3.5 text-danger" />
    }
    if (status === 'pending') {
      return <CircleIcon className="size-3.5 text-subtle-foreground" />
    }
    if (iconKind) {
      return <ToolSemanticIcon kind={iconKind} className="size-3.5 text-emerald-500" />
    }
    return <CheckCircle2 className="size-3.5 text-emerald-500" />
  }

  return (
    <div className={cn('relative flex gap-2 text-xs', className)}>
      <div className="flex w-4 shrink-0 flex-col items-center">
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-background ring-1 ring-line-subtle">
          {renderBulletIcon()}
        </span>
        {!isLast && <span className="mt-1 w-px flex-1 bg-line-subtle" />}
      </div>

      <div className={cn('min-w-0 flex-1', !isLast && 'pb-2')}>
        {hasDetail ? (
          <Collapsible open={detailOpen} onOpenChange={setDetailOpen}>
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-2 rounded px-1.5 py-0.5 text-left transition-colors hover:bg-hover/70"
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span
                    className={cn(
                      'truncate font-medium text-foreground',
                      description ? 'max-w-[55%] shrink-0' : 'min-w-0'
                    )}
                    title={label}
                  >
                    {label}
                  </span>
                  {description && (
                    <span
                      className="truncate font-mono text-[11px] text-muted-foreground"
                      title={description}
                    >
                      {description}
                    </span>
                  )}
                  {hostLabel && (
                    <Badge variant="outline" className="shrink-0 px-1 py-0 text-[10px]">
                      {hostLabel}
                    </Badge>
                  )}
                  {resultBadge && (
                    <Badge variant="secondary" className="shrink-0 px-1 py-0 font-mono text-[10px]">
                      {resultBadge}
                    </Badge>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {typeof durationMs === 'number' && durationMs > 0 && status !== 'active' && (
                    <span className="font-mono text-[10px] text-subtle-foreground tabular-nums">
                      {formatCompactDuration(durationMs)}
                    </span>
                  )}
                  {rawStatus && rawStatus !== 'completed' && (
                    <ToolStatusBadge status={rawStatus} />
                  )}
                  {detailOpen ? (
                    <ChevronDown className="size-3 text-subtle-foreground" />
                  ) : (
                    <ChevronRight className="size-3 text-subtle-foreground" />
                  )}
                </span>
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              {detailOpen && <div className="mt-1.5 space-y-2 pl-1">{children}</div>}
            </CollapsibleContent>
          </Collapsible>
        ) : (
          <div className="flex items-center justify-between gap-2 px-1.5 py-0.5">
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                className={cn(
                  'truncate font-medium text-foreground',
                  description ? 'max-w-[55%] shrink-0' : 'min-w-0'
                )}
                title={label}
              >
                {label}
              </span>
              {description && (
                <span
                  className="truncate font-mono text-[11px] text-muted-foreground"
                  title={description}
                >
                  {description}
                </span>
              )}
              {hostLabel && (
                <Badge variant="outline" className="shrink-0 px-1 py-0 text-[10px]">
                  {hostLabel}
                </Badge>
              )}
              {resultBadge && (
                <Badge variant="secondary" className="shrink-0 px-1 py-0 font-mono text-[10px]">
                  {resultBadge}
                </Badge>
              )}
            </span>
            {typeof durationMs === 'number' && durationMs > 0 && status !== 'active' && (
              <span className="shrink-0 font-mono text-[10px] text-subtle-foreground tabular-nums">
                {formatCompactDuration(durationMs)}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
