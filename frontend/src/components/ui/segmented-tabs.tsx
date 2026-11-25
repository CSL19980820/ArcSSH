import type { ComponentType } from 'react'
import { cn } from '@/lib/utils'

export interface SegmentedTabItem<T extends string> {
  value: T
  label: string
  icon?: ComponentType<{ className?: string }>
  count?: number
  disabled?: boolean
}

interface SegmentedTabsProps<T extends string> {
  items: SegmentedTabItem<T>[]
  value: T
  onChange: (value: T) => void
  size?: 'xs' | 'sm' | 'md'
  tone?: 'neutral' | 'primary'
  fullWidth?: boolean
  className?: string
}

/**
 * 统一分段切换栏：用于标题栏主导航、MCP 子页签、外观密度等轻量同级切换
 */
export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  size = 'sm',
  tone = 'neutral',
  fullWidth = false,
  className
}: SegmentedTabsProps<T>) {
  const heightClass =
    size === 'xs' ? 'h-6 px-2 text-[11px]' : size === 'md' ? 'h-7.5 px-3 text-xs' : 'h-7 px-2.5 text-xs'

  return (
    <div
      role="tablist"
      className={cn(
        'inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/75 p-0.5',
        fullWidth && 'w-full',
        className
      )}
    >
      {items.map((item) => {
        const active = value === item.value
        const Icon = item.icon
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={item.disabled}
            onClick={() => onChange(item.value)}
            className={cn(
              'inline-flex items-center justify-center gap-1.5 rounded-md whitespace-nowrap transition-[color,background-color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50',
              heightClass,
              fullWidth && 'flex-1',
              active
                ? tone === 'primary'
                  ? 'bg-primary text-primary-foreground font-medium shadow-xs'
                  : 'bg-popover text-foreground font-medium shadow-xs ring-1 ring-border/70'
                : 'text-muted-foreground hover:text-foreground hover:bg-accent/55'
            )}
          >
            {Icon && <Icon className="size-3.5 shrink-0" />}
            <span>{item.label}</span>
            {item.count !== undefined && item.count > 0 && (
              <span
                className={cn(
                  'inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-medium tabular-nums',
                  active && tone === 'primary'
                    ? 'bg-primary-foreground/20 text-primary-foreground'
                    : 'bg-background/80 text-muted-foreground border border-border/60'
                )}
              >
                {item.count}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
