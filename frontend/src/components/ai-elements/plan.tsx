import { createContext, useContext, useState, type ReactNode } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleIcon,
  ListChecks,
  Loader2
} from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

const PlanContext = createContext<boolean>(true)

export interface PlanProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  className?: string
  children?: ReactNode
}

export function Plan({
  open: controlledOpen,
  defaultOpen = true,
  onOpenChange,
  className,
  children
}: PlanProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const isControlled = controlledOpen !== undefined
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen

  const handleOpenChange = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  return (
    <PlanContext.Provider value={isOpen}>
      <Collapsible
        open={isOpen}
        onOpenChange={handleOpenChange}
        className={cn('overflow-hidden rounded-md border border-line-subtle bg-surface-1', className)}
      >
        {children}
      </Collapsible>
    </PlanContext.Provider>
  )
}

export function PlanHeader({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs',
        className
      )}
    >
      {children}
    </div>
  )
}

export function PlanTitle({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5 font-medium text-foreground', className)}>
      <ListChecks className="size-3.5 shrink-0 text-brand" />
      <span className="truncate">{children}</span>
    </span>
  )
}

export function PlanAction({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  return <div className={cn('flex shrink-0 items-center gap-1.5', className)}>{children}</div>
}

export function PlanTrigger({
  open,
  className
}: {
  open?: boolean
  className?: string
}) {
  const ctxOpen = useContext(PlanContext)
  const isOpen = open ?? ctxOpen
  return (
    <CollapsibleTrigger asChild>
      <button
        type="button"
        className={cn(
          'flex size-5 items-center justify-center rounded text-subtle-foreground transition-colors hover:bg-hover/70 hover:text-foreground',
          className
        )}
      >
        {isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
      </button>
    </CollapsibleTrigger>
  )
}

export function PlanContent({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  return (
    <CollapsibleContent>
      <div className={cn('space-y-1.5 border-t border-line-subtle px-2.5 py-2', className)}>
        {children}
      </div>
    </CollapsibleContent>
  )
}

export interface PlanEntryData {
  content: string
  status: string
  priority?: string
}

export function PlanItem({ entry }: { entry: PlanEntryData }) {
  const { t } = useI18n()
  const status = entry.status
  const priority = entry.priority?.toLowerCase()

  return (
    <div className="flex items-start gap-2 text-xs">
      <span className="mt-0.5 shrink-0">
        {status === 'completed' ? (
          <CheckCircle2 className="size-3.5 text-emerald-500" />
        ) : status === 'in_progress' ? (
          <Loader2 className="size-3.5 animate-spin text-brand" />
        ) : (
          <CircleIcon className="size-3.5 text-subtle-foreground" />
        )}
      </span>
      <span
        className={cn(
          'min-w-0 flex-1 leading-relaxed',
          status === 'completed' ? 'text-muted-foreground line-through' : 'text-foreground'
        )}
      >
        {entry.content}
      </span>
      {priority === 'high' && (
        <Badge variant="destructive" className="shrink-0 px-1.5 py-0 text-[10px]">
          {t('ai.priorityHigh')}
        </Badge>
      )}
    </div>
  )
}
