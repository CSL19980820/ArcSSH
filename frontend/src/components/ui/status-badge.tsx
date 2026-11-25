import type * as React from 'react'
import { cn } from '@/lib/utils'

export type StatusTone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info'

const TONE_BADGE_CLASSES: Record<StatusTone, string> = {
  neutral: 'border-border/80 bg-muted/80 text-muted-foreground',
  primary: 'border-primary/35 bg-primary/14 text-primary',
  success:
    'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]',
  warning:
    'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]',
  danger:
    'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]',
  info:
    'border-[var(--status-info-border)] bg-[var(--status-info-bg)] text-[var(--status-info-fg)]'
}

const TONE_DOT_CLASSES: Record<StatusTone, string> = {
  neutral: 'bg-muted-foreground/70',
  primary: 'bg-primary',
  success: 'bg-[var(--status-success-fg)]',
  warning: 'bg-[var(--status-warning-fg)]',
  danger: 'bg-[var(--status-danger-fg)]',
  info: 'bg-[var(--status-info-fg)]'
}

interface StatusDotProps {
  tone?: StatusTone
  pulse?: boolean
  className?: string
}

/**
 * 统一语义状态指示圆点，深浅色主题均通过 CSS 状态变量保持对比度
 */
export function StatusDot({ tone = 'neutral', pulse = false, className }: StatusDotProps) {
  return (
    <span
      className={cn(
        'inline-block size-1.5 shrink-0 rounded-full',
        TONE_DOT_CLASSES[tone],
        pulse && 'animate-pulse',
        className
      )}
    />
  )
}

interface StatusBadgeProps extends React.ComponentProps<'span'> {
  tone?: StatusTone
  size?: 'xs' | 'sm'
  dot?: boolean
  mono?: boolean
}

/**
 * 统一语义状态徽章：替代零散手写的 emerald/amber/red/sky 工具类徽章
 */
export function StatusBadge({
  tone = 'neutral',
  size = 'xs',
  dot = false,
  mono = false,
  className,
  children,
  ...props
}: StatusBadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border font-medium whitespace-nowrap',
        size === 'xs' ? 'h-5 px-2 text-[11px]' : 'h-5.5 px-2.5 text-xs',
        mono && 'font-mono tabular-nums',
        TONE_BADGE_CLASSES[tone],
        className
      )}
      {...props}
    >
      {dot && <StatusDot tone={tone} />}
      {children}
    </span>
  )
}
