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
 * 空状态：弱色图标 + 一句标题 + 可选一句说明 + 操作。不加图标底座和卡片。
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
        compact ? 'gap-2 px-4 py-6' : 'gap-2.5 px-5 py-9',
        className
      )}
    >
      {Icon && <Icon className={cn('text-subtle-foreground', compact ? 'size-5' : 'size-6')} />}
      <div className="max-w-sm space-y-1">
        <div className={cn('font-medium text-foreground', compact ? 'text-base' : 'text-md')}>
          {title}
        </div>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      {action && <div className="mt-1 flex items-center gap-2">{action}</div>}
    </div>
  )
}
