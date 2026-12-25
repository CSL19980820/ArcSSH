import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Edit3,
  FileText,
  Loader2,
  Plug,
  Search,
  Server,
  Terminal,
  Wrench,
  XCircle
} from '@/components/icons'
import { formatArgsForDisplay, formatCompactDuration, type ToolIconKind } from '@/components/pi/acpTimeline'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'

export type ToolCallVisualStatus = 'running' | 'completed' | 'error' | 'waiting' | 'denied'

export function ToolSemanticIcon({
  kind,
  className
}: {
  kind: ToolIconKind
  className?: string
}) {
  const cls = cn('size-3.5 shrink-0 text-muted-foreground', className)
  switch (kind) {
    case 'terminal':
      return <Terminal className={cls} />
    case 'server':
      return <Server className={cls} />
    case 'file-read':
      return <FileText className={cls} />
    case 'file-write':
      return <Edit3 className={cls} />
    case 'search':
      return <Search className={cls} />
    case 'mcp':
      return <Plug className={cls} />
    default:
      return <Wrench className={cls} />
  }
}

export function ToolStatusBadge({
  status,
  className
}: {
  status: string
  className?: string
}) {
  const { t } = useI18n()

  if (status === 'running') {
    return (
      <Badge variant="info" className={cn('gap-1 px-1.5 py-0 text-[10px]', className)}>
        <Loader2 className="size-2.5 animate-spin" />
        <span>{t('ai.running')}</span>
      </Badge>
    )
  }
  if (status === 'completed') {
    return (
      <Badge variant="success" className={cn('gap-1 px-1.5 py-0 text-[10px]', className)}>
        <CheckCircle2 className="size-2.5" />
        <span>{t('ai.toolDone')}</span>
      </Badge>
    )
  }
  if (status === 'waiting') {
    return (
      <Badge variant="warning" className={cn('gap-1 px-1.5 py-0 text-[10px]', className)}>
        <Clock className="size-2.5" />
        <span>{t('ai.toolPending')}</span>
      </Badge>
    )
  }
  if (status === 'denied' || status === 'error') {
    return (
      <Badge variant="destructive" className={cn('gap-1 px-1.5 py-0 text-[10px]', className)}>
        <XCircle className="size-2.5" />
        <span>{status === 'denied' ? t('ai.toolDenied') : t('ai.toolError')}</span>
      </Badge>
    )
  }
  return null
}

const ToolContext = createContext<boolean>(false)

export interface ToolProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  status?: string
  className?: string
  children?: ReactNode
}

export function Tool({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  status,
  className,
  children
}: ToolProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const isControlled = controlledOpen !== undefined
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen
  const isError = status === 'error' || status === 'denied'
  const isRunning = status === 'running'

  const handleOpenChange = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  return (
    <ToolContext.Provider value={isOpen}>
      <Collapsible
        open={isOpen}
        onOpenChange={handleOpenChange}
        className={cn(
          'overflow-hidden rounded-md border bg-surface-1 transition-colors',
          isError
            ? 'border-danger/40'
            : isRunning
              ? 'border-brand/35'
              : 'border-line-subtle',
          className
        )}
      >
        {children}
      </Collapsible>
    </ToolContext.Provider>
  )
}

export interface ToolHeaderProps {
  title: string
  summary?: string
  hostLabel?: string
  resultBadge?: string
  iconKind?: ToolIconKind
  status?: string
  durationMs?: number
  open?: boolean
  className?: string
  children?: ReactNode
}

export function ToolHeader({
  title,
  summary,
  hostLabel,
  resultBadge,
  iconKind = 'tool',
  status = 'completed',
  durationMs,
  open,
  className,
  children
}: ToolHeaderProps) {
  const ctxOpen = useContext(ToolContext)
  const isOpen = open ?? ctxOpen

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
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <ToolSemanticIcon kind={iconKind} />
              <span
                className={cn(
                  'truncate font-medium text-foreground',
                  summary ? 'max-w-[55%] shrink-0' : 'min-w-0'
                )}
                title={title}
              >
                {title}
              </span>
              {summary && (
                <span className="truncate font-mono text-[11px] text-muted-foreground" title={summary}>
                  {summary}
                </span>
              )}
              {hostLabel && (
                <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px]">
                  {hostLabel}
                </Badge>
              )}
              {resultBadge && (
                <Badge variant="secondary" className="shrink-0 px-1.5 py-0 font-mono text-[10px] tabular-nums">
                  {resultBadge}
                </Badge>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {typeof durationMs === 'number' && durationMs > 0 && status !== 'running' && (
                <span className="font-mono text-[10px] text-subtle-foreground tabular-nums">
                  {formatCompactDuration(durationMs)}
                </span>
              )}
              <ToolStatusBadge status={status} />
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

export function ToolContent({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  const isOpen = useContext(ToolContext)
  return (
    <CollapsibleContent>
      {isOpen && (
        <div className={cn('space-y-2 border-t border-line-subtle p-2.5', className)}>
          {children}
        </div>
      )}
    </CollapsibleContent>
  )
}

export function ToolInput({
  input,
  className
}: {
  input?: string
  className?: string
}) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const formatted = useMemo(() => formatArgsForDisplay(input || ''), [input])
  if (!formatted) return null

  const handleCopy = async () => {
    const ok = await copyTextCrossPlatform(formatted)
    if (!ok) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className={cn('space-y-1', className)}>
      <div className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wide text-subtle-foreground">
        <span>{t('ai.parameters')}</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={t('ai.copyShort')}
              onClick={() => void handleCopy()}
              className="h-4 px-1 text-[10px] text-muted-foreground hover:text-foreground"
            >
              {copied ? <Check className="size-2.5 text-emerald-500" /> : <Copy className="size-2.5" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{copied ? t('ai.copiedShort') : t('ai.copyShort')}</TooltipContent>
        </Tooltip>
      </div>
      <pre className="max-h-40 overflow-auto rounded border border-line-subtle bg-background/80 p-2 font-mono text-[11px] leading-4 text-foreground whitespace-pre-wrap break-all">
        {formatted}
      </pre>
    </div>
  )
}

function tryPrettyFormatJsonText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return raw
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return JSON.stringify(parsed, null, 2)
  } catch {
    return raw
  }
}

export function ToolOutput({
  output,
  errorText,
  preformatted = false,
  className,
  children
}: {
  output?: string
  errorText?: string
  preformatted?: boolean
  className?: string
  children?: ReactNode
}) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)

  const rawText = errorText || output || ''
  const isErr = Boolean(errorText)

  const formattedText = useMemo(
    () => (preformatted ? rawText : tryPrettyFormatJsonText(rawText)),
    [rawText, preformatted]
  )

  if (children) {
    return <div className={cn('space-y-1', className)}>{children}</div>
  }

  if (!rawText) return null

  const lines = formattedText.split(/\r?\n/)
  const canCollapse = lines.length > 14 || formattedText.length > 1200
  const preview =
    canCollapse && !expanded
      ? lines.slice(0, 14).join('\n').slice(0, 1200)
      : formattedText

  const handleCopy = async () => {
    const ok = await copyTextCrossPlatform(formattedText)
    if (!ok) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className={cn('space-y-1', className)}>
      <div className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wide text-subtle-foreground">
        <span className={isErr ? 'text-danger' : undefined}>
          {isErr ? t('ai.errorInfo') : t('ai.resultOutput')}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={t('ai.copyShort')}
              onClick={() => void handleCopy()}
              className="h-4 px-1 text-[10px] text-muted-foreground hover:text-foreground"
            >
              {copied ? <Check className="size-2.5 text-emerald-500" /> : <Copy className="size-2.5" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{copied ? t('ai.copiedShort') : t('ai.copyShort')}</TooltipContent>
        </Tooltip>
      </div>
      <pre
        className={cn(
          'max-h-60 overflow-auto rounded border p-2 font-mono text-[11px] leading-4 whitespace-pre-wrap break-all',
          isErr
            ? 'border-danger/35 bg-[var(--status-danger-bg)] text-danger'
            : 'border-line-subtle bg-background/80 text-foreground'
        )}
      >
        {preview}
      </pre>
      {canCollapse && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="text-[11px] text-brand hover:underline"
        >
          {expanded
            ? t('ai.collapseOutput')
            : lines.length > 14
              ? t('ai.expandMoreLines', { more: lines.length - 14, total: lines.length })
              : t('ai.expandAllLines', { total: lines.length })}
        </button>
      )}
    </div>
  )
}
