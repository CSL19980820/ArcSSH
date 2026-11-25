import type { ReactNode } from 'react'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'

interface SectionCardProps {
  title?: string
  description?: string
  action?: ReactNode
  divided?: boolean
  padding?: 'default' | 'compact' | 'none'
  className?: string
  contentClassName?: string
  children: ReactNode
}

/**
 * 桌面设置页与表单页通用的内嵌分组卡片容器，提供一致的表面层级、圆角与分割线节奏
 */
export function SectionCard({
  title,
  description,
  action,
  divided = false,
  padding = 'none',
  className,
  contentClassName,
  children
}: SectionCardProps) {
  const padClass =
    padding === 'compact' ? 'p-3' : padding === 'default' ? 'p-4' : ''

  return (
    <section
      className={cn(
        'rounded-lg border border-border/80 bg-card/75 shadow-[var(--shadow-card)] overflow-hidden',
        className
      )}
    >
      {(title || description || action) && (
        <div className="flex items-center justify-between gap-3 border-b border-border/70 bg-card/90 px-4 py-2.5">
          <div className="min-w-0">
            {title && (
              <h3 className="text-xs font-semibold text-foreground leading-snug">{title}</h3>
            )}
            {description && (
              <p className="mt-0.5 text-[11px] text-muted-foreground leading-relaxed">
                {description}
              </p>
            )}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      )}
      <div
        className={cn(
          padClass,
          divided && 'divide-y divide-border/60',
          contentClassName
        )}
      >
        {children}
      </div>
    </section>
  )
}

interface SettingRowProps {
  label: string
  description?: string
  align?: 'center' | 'start'
  labelWidth?: 'sm' | 'md' | 'lg'
  className?: string
  children: ReactNode
}

const ROW_LABEL_WIDTHS = {
  sm: 'w-36',
  md: 'w-48',
  lg: 'w-56'
} as const

/**
 * 水平设置行：左标签说明 + 右控件区，统一桌面配置项排版基线
 */
export function SettingRow({
  label,
  description,
  align = 'center',
  labelWidth = 'md',
  className,
  children
}: SettingRowProps) {
  return (
    <div
      className={cn(
        'flex justify-between gap-4 px-4 py-2.5',
        align === 'start' ? 'items-start' : 'items-center',
        className
      )}
    >
      <div className={cn('shrink-0', ROW_LABEL_WIDTHS[labelWidth])}>
        <div className="text-xs font-medium text-foreground">{label}</div>
        {description && (
          <div className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-1 items-center justify-end gap-2">{children}</div>
    </div>
  )
}

interface FormFieldProps {
  label: string
  hint?: string
  error?: string
  required?: boolean
  className?: string
  children: ReactNode
}

/**
 * 纵向表单字段容器：统一标签、必选标记、控件与辅助说明间距
 */
export function FormField({
  label,
  hint,
  error,
  required,
  className,
  children
}: FormFieldProps) {
  return (
    <div className={cn('space-y-1.5', className)}>
      <Label>
        <span>{label}</span>
        {required && <span className="text-destructive">*</span>}
      </Label>
      {children}
      {error ? (
        <p className="text-[11px] text-[var(--status-danger-fg)]">{error}</p>
      ) : hint ? (
        <p className="text-[11px] text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  )
}

export interface KeyValueItem {
  label: string
  value: ReactNode
  mono?: boolean
  span?: 1 | 2
}

interface KeyValueGridProps {
  items: KeyValueItem[]
  columns?: 2 | 4
  className?: string
}

/**
 * 结构化键值对概览框，用于主机指纹、MCP 审核上下文、详情摘要等
 */
export function KeyValueGrid({ items, columns = 2, className }: KeyValueGridProps) {
  return (
    <div
      className={cn(
        'grid gap-x-4 gap-y-2.5 rounded-lg border border-border/80 bg-card/75 p-3 shadow-[var(--shadow-card)] text-xs',
        columns === 4 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-1 sm:grid-cols-2',
        className
      )}
    >
      {items.map((item) => (
        <div
          key={item.label}
          className={cn('min-w-0', item.span === 2 && 'sm:col-span-2')}
        >
          <div className="text-[11px] text-muted-foreground">{item.label}</div>
          <div
            className={cn(
              'mt-0.5 font-medium text-foreground break-all',
              item.mono && 'font-mono text-[11.5px] tabular-nums'
            )}
          >
            {item.value}
          </div>
        </div>
      ))}
    </div>
  )
}
