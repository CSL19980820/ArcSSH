import type { ComponentType, ReactNode } from 'react'
import { cn } from '@/lib/utils'

interface EmptyStateProps {
  icon?: ComponentType<{ className?: string }>
  title: string
  description?: string
  action?: ReactNode
  compact?: boolean
  className?: string
}

/**
 * 统一空状态容器：统一图标底座、层级文案和引导操作位置
 */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  compact = false,
  className
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center text-center',
        compact ? 'gap-2 py-8 px-4' : 'gap-2.5 py-12 px-6',
        className
      )}
    >
      {Icon && (
        <div
          className={cn(
            'inline-flex items-center justify-center rounded-xl border border-border/80 bg-card/85 text-muted-foreground shadow-[var(--shadow-card)]',
            compact ? 'size-8 rounded-lg' : 'size-10'
          )}
        >
          <Icon className={compact ? 'size-4' : 'size-5'} />
        </div>
      )}
      <div className="space-y-1 max-w-sm">
        <div className={cn('font-medium text-foreground', compact ? 'text-xs' : 'text-sm')}>
          {title}
        </div>
        {description && (
          <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        )}
      </div>
      {action && <div className="mt-1 flex items-center gap-2">{action}</div>}
    </div>
  )
}
