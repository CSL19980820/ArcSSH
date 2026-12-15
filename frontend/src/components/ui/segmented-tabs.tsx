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
  /** 外框高度：xs 24 / sm 28（默认）/ md 32 */
  size?: 'xs' | 'sm' | 'md'
  tone?: 'neutral' | 'primary'
  fullWidth?: boolean
  className?: string
}

const ITEM_SIZE = {
  xs: 'h-5 px-2 text-xs [&_svg]:size-3',
  sm: 'h-6 px-2.5 text-sm [&_svg]:size-3.5',
  md: 'h-7 px-3 text-base [&_svg]:size-4'
} as const

/**
 * 分段切换：同级视图切换（如 MCP 子页、编辑器/监控）。浅灰槽 + 选中项抬起。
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
  return (
    <div
      role="tablist"
      className={cn(
        'inline-flex items-center gap-0.5 rounded-md bg-hover p-0.5',
        fullWidth && 'flex w-full',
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
              'inline-flex items-center justify-center gap-1.5 rounded-sm font-medium whitespace-nowrap transition-[color,background-color,box-shadow,transform] duration-130 ease-[var(--ease-spring)] outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-45 [&_svg]:shrink-0',
              ITEM_SIZE[size],
              fullWidth && 'flex-1',
              active
                ? tone === 'primary'
                  ? 'bg-primary text-primary-foreground shadow-[var(--btn-primary-shadow)]'
                  : 'bg-[var(--segment-active)] text-foreground ring-1 ring-line-subtle shadow-[var(--btn-secondary-shadow)]'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {Icon && <Icon />}
            <span>{item.label}</span>
            {item.count !== undefined && item.count > 0 && (
              <span
                className={cn(
                  'inline-flex h-4 min-w-4 items-center justify-center rounded-sm px-1 text-xs tabular-nums',
                  active && tone === 'primary'
                    ? 'bg-primary-foreground/20 text-primary-foreground'
                    : 'bg-hover text-muted-foreground'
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
