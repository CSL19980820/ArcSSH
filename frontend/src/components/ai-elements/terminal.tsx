import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, Copy, Loader2, Terminal as TerminalIcon } from '@/components/icons'
import { parseAnsiSegments, stripAnsi, type AnsiSegment } from '@/components/ai-elements/ansi'
import { formatCompactDuration } from '@/components/pi/acpTimeline'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { cn } from '@/lib/utils'

interface TerminalContextValue {
  output: string
  command?: string
  hostLabel?: string
  isStreaming: boolean
  autoScroll: boolean
  exitCode?: number
  durationMs?: number
  truncated?: boolean
  onInsertToTerminal?: (command: string) => void
}

const TerminalContext = createContext<TerminalContextValue | null>(null)

function useTerminalContext() {
  const ctx = useContext(TerminalContext)
  if (!ctx) {
    throw new Error('Terminal subcomponents must be used inside <Terminal>')
  }
  return ctx
}

export interface TerminalProps {
  output: string
  command?: string
  hostLabel?: string
  isStreaming?: boolean
  autoScroll?: boolean
  exitCode?: number
  durationMs?: number
  truncated?: boolean
  onInsertToTerminal?: (command: string) => void
  className?: string
  children?: ReactNode
}

export const Terminal = memo(function Terminal({
  output,
  command,
  hostLabel,
  isStreaming = false,
  autoScroll = true,
  exitCode,
  durationMs,
  truncated = false,
  onInsertToTerminal,
  className,
  children
}: TerminalProps) {
  const value = useMemo<TerminalContextValue>(
    () => ({
      output,
      command,
      hostLabel,
      isStreaming,
      autoScroll,
      exitCode,
      durationMs,
      truncated,
      onInsertToTerminal
    }),
    [output, command, hostLabel, isStreaming, autoScroll, exitCode, durationMs, truncated, onInsertToTerminal]
  )

  return (
    <TerminalContext.Provider value={value}>
      <div
        data-slot="terminal"
        className={cn(
          'overflow-hidden rounded-md border border-zinc-800/90 bg-zinc-950 text-zinc-100 shadow-xs',
          className
        )}
      >
        {children ?? (
          <>
            <TerminalHeader>
              <TerminalTitle />
              <div className="flex items-center gap-1.5">
                <TerminalStatus />
                <TerminalActions>
                  <TerminalInsertButton />
                  <TerminalCopyButton />
                </TerminalActions>
              </div>
            </TerminalHeader>
            <TerminalContent />
          </>
        )}
      </div>
    </TerminalContext.Provider>
  )
})

export function TerminalHeader({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  return (
    <div
      data-slot="terminal-header"
      className={cn(
        'flex items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-900/90 px-2.5 py-1.5',
        className
      )}
    >
      {children}
    </div>
  )
}

export function TerminalTitle({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  const { command, hostLabel } = useTerminalContext()
  const { t } = useI18n()

  return (
    <div className={cn('flex min-w-0 flex-1 items-center gap-1.5 text-[11px]', className)}>
      <TerminalIcon className="size-3.5 shrink-0 text-zinc-400" />
      {children ?? (
        <span className="truncate font-mono text-zinc-200" title={command}>
          {command ? `$ ${command}` : t('ai.terminalOutput')}
        </span>
      )}
      {hostLabel && (
        <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
          {hostLabel}
        </span>
      )}
    </div>
  )
}

export function TerminalStatus({ className }: { className?: string }) {
  const { isStreaming, exitCode, durationMs, truncated } = useTerminalContext()
  const { t } = useI18n()

  if (isStreaming) {
    return (
      <span
        className={cn(
          'inline-flex shrink-0 items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300',
          className
        )}
      >
        <Loader2 className="size-2.5 animate-spin" />
        <span>{t('ai.running')}</span>
      </span>
    )
  }

  return (
    <div className={cn('flex shrink-0 items-center gap-1', className)}>
      {typeof durationMs === 'number' && durationMs > 0 && (
        <span className="font-mono text-[10px] text-zinc-400 tabular-nums">
          {formatCompactDuration(durationMs)}
        </span>
      )}
      {typeof exitCode === 'number' && (
        <Badge
          variant={exitCode === 0 ? 'success' : 'destructive'}
          className="px-1.5 py-0 font-mono text-[10px]"
        >
          {t('ai.exitCode', { code: exitCode })}
        </Badge>
      )}
      {truncated && (
        <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
          {t('ai.truncatedBadge')}
        </Badge>
      )}
    </div>
  )
}

export function TerminalActions({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  return <div className={cn('flex shrink-0 items-center gap-1', className)}>{children}</div>
}

export function TerminalCopyButton({
  className,
  onCopy
}: {
  className?: string
  onCopy?: () => void
}) {
  const { output, command } = useTerminalContext()
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)

  const hasContent = Boolean(output.trim() || command?.trim())
  if (!hasContent) return null

  const handleCopy = async () => {
    const targetText = stripAnsi(output).trim() || command?.trim() || ''
    if (!targetText) return
    const ok = await copyTextCrossPlatform(targetText)
    if (!ok) return
    setCopied(true)
    onCopy?.()
    window.setTimeout(() => setCopied(false), 1600)
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={t('ai.copyTerminal')}
          onClick={() => void handleCopy()}
          className={cn(
            'h-5 px-1.5 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100',
            className
          )}
        >
          {copied ? (
            <Check className="size-3 text-emerald-400" />
          ) : (
            <Copy className="size-3" />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{copied ? t('ai.copiedShort') : t('ai.copyTerminal')}</TooltipContent>
    </Tooltip>
  )
}

export function TerminalInsertButton({ className }: { className?: string }) {
  const { command, onInsertToTerminal } = useTerminalContext()
  const { t } = useI18n()
  const trimmed = command?.trim()
  if (!trimmed || !onInsertToTerminal) return null

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={t('ai.insertTerminalTip')}
          onClick={() => onInsertToTerminal(trimmed)}
          className={cn(
            'h-5 gap-1 px-1.5 text-[10px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100',
            className
          )}
        >
          <TerminalIcon className="size-2.5" />
          <span>{t('ai.insertShort')}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t('ai.insertTerminalTip')}</TooltipContent>
    </Tooltip>
  )
}

const PREVIEW_MAX_LINES = 16
const PREVIEW_MAX_CHARS = 1400
const STREAMING_TAIL_MAX_LINES = 300

function renderSegment(seg: AnsiSegment, key: number) {
  const st = seg.style
  if (!st) return <span key={key}>{seg.text}</span>
  return (
    <span
      key={key}
      style={{
        color: st.fg,
        backgroundColor: st.bg,
        fontWeight: st.bold ? 600 : undefined,
        opacity: st.dim ? 0.72 : undefined,
        fontStyle: st.italic ? 'italic' : undefined,
        textDecoration: st.underline ? 'underline' : undefined
      }}
    >
      {seg.text}
    </span>
  )
}

export function TerminalContent({
  className,
  children
}: {
  className?: string
  children?: ReactNode
}) {
  const { output, isStreaming, autoScroll } = useTerminalContext()
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [expandedAll, setExpandedAll] = useState(false)

  const lines = useMemo(() => parseAnsiSegments(output), [output])
  const shouldTruncate =
    !isStreaming &&
    !expandedAll &&
    (lines.length > PREVIEW_MAX_LINES || output.length > PREVIEW_MAX_CHARS)

  const visibleLines = useMemo(() => {
    if (isStreaming && lines.length > STREAMING_TAIL_MAX_LINES) {
      return lines.slice(-STREAMING_TAIL_MAX_LINES)
    }
    if (!shouldTruncate) return lines
    return lines.slice(0, PREVIEW_MAX_LINES)
  }, [lines, shouldTruncate, isStreaming])

  useEffect(() => {
    if (!autoScroll || !isStreaming) return
    const raf = window.requestAnimationFrame(() => {
      if (containerRef.current) {
        containerRef.current.scrollTop = containerRef.current.scrollHeight
      }
    })
    return () => window.cancelAnimationFrame(raf)
  }, [autoScroll, isStreaming, output.length])

  if (children) {
    return (
      <div
        ref={containerRef}
        data-slot="terminal-content"
        className={cn('max-h-72 overflow-auto p-2.5 font-mono text-[11px] leading-5', className)}
      >
        {children}
      </div>
    )
  }

  if (!output && !isStreaming) {
    return null
  }

  return (
    <div data-slot="terminal-content" className={className}>
      <div
        ref={containerRef}
        className="max-h-72 overflow-auto px-3 py-2 font-mono text-[11px] leading-5 text-zinc-200"
      >
        {visibleLines.length === 0 ? (
          <div className="flex items-center gap-1.5 text-zinc-400">
            <span>{t('ai.waitingOutput')}</span>
            {isStreaming && (
              <span className="arc-terminal-cursor inline-block h-3.5 w-1.5 bg-zinc-200 align-middle" />
            )}
          </div>
        ) : (
          <pre className="m-0 whitespace-pre-wrap break-all font-mono">
            {visibleLines.map((line, lineIdx) => (
              <div key={lineIdx} className="min-h-[1.125rem]">
                {line.length === 0 ? (
                  '\u200b'
                ) : (
                  line.map((seg, segIdx) => renderSegment(seg, segIdx))
                )}
                {isStreaming && lineIdx === visibleLines.length - 1 && (
                  <span className="arc-terminal-cursor ml-0.5 inline-block h-3.5 w-1.5 bg-zinc-200 align-middle" />
                )}
              </div>
            ))}
          </pre>
        )}
      </div>

      {shouldTruncate && (
        <button
          type="button"
          onClick={() => setExpandedAll(true)}
          className="flex w-full items-center justify-center gap-1 border-t border-zinc-800/80 bg-zinc-900/60 py-1 text-[10px] text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-200"
        >
          <ChevronRight className="size-3" />
          <span>
            {lines.length > PREVIEW_MAX_LINES
              ? t('ai.expandMoreLines', {
                  more: lines.length - PREVIEW_MAX_LINES,
                  total: lines.length
                })
              : t('ai.expandAllLines', { total: lines.length })}
          </span>
        </button>
      )}
      {expandedAll && (lines.length > PREVIEW_MAX_LINES || output.length > PREVIEW_MAX_CHARS) && !isStreaming && (
        <button
          type="button"
          onClick={() => setExpandedAll(false)}
          className="flex w-full items-center justify-center gap-1 border-t border-zinc-800/80 bg-zinc-900/60 py-1 text-[10px] text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-200"
        >
          <ChevronDown className="size-3" />
          <span>{t('ai.collapseOutput')}</span>
        </button>
      )}
    </div>
  )
}
