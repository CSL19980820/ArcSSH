import type * as React from 'react'
import { cn } from '@/lib/utils'

export type StatusTone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info'

const TONE_BADGE_CLASSES: Record<StatusTone, string> = {
  neutral: 'bg-hover text-muted-foreground',
  primary: 'bg-brand/12 text-brand',
  success: 'bg-[var(--status-success-bg)] text-success',
  warning: 'bg-[var(--status-warning-bg)] text-warning',
  danger: 'bg-[var(--status-danger-bg)] text-danger',
  info: 'bg-[var(--status-info-bg)] text-info'
}

const TONE_DOT_CLASSES: Record<StatusTone, string> = {
  neutral: 'bg-subtle-foreground',
  primary: 'bg-brand',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  info: 'bg-info'
}

interface StatusDotProps {
  tone?: StatusTone
  pulse?: boolean
  className?: string
}

/**
 * 语义状态圆点（6px），深浅主题均取 CSS 状态变量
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
 * 语义状态徽章：4px 圆角、无边框，语义色只染文字和极淡底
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
        'inline-flex shrink-0 items-center gap-1.5 rounded-sm font-medium whitespace-nowrap',
        size === 'xs' ? 'h-5 px-1.5 text-xs' : 'h-6 px-2 text-sm',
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
