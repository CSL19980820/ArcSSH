import type { ReactNode } from 'react'
import { useState } from 'react'
import { Check, Copy } from '@/components/icons'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'

/** 设置行右侧控件的标准宽度（下拉 220 / 数字 96 / 短文本 240） */
export const SETTING_CONTROL_WIDTH = {
  select: 'w-55',
  number: 'w-24',
  text: 'w-60'
} as const

interface SectionCardProps {
  title?: string
  description?: string
  action?: ReactNode
  /** 行与行之间画 1px 细线；不传时，无内边距的容器默认开启 */
  divided?: boolean
  padding?: 'default' | 'compact' | 'none'
  className?: string
  contentClassName?: string
  children: ReactNode
}

/**
 * 设置/表单分组：组标题写在容器外，内容放进单层 8px 圆角的底色块（无外框线），
 * 行间只用左右缩进的极淡细线分隔。禁止在容器里再套容器或再写小标题。
 */
export function SectionCard({
  title,
  description,
  action,
  divided,
  padding = 'none',
  className,
  contentClassName,
  children
}: SectionCardProps) {
  const padClass =
    padding === 'compact' ? 'p-2.5' : padding === 'default' ? 'p-3.5' : ''
  const isDivided = divided ?? padding === 'none'

  return (
    <section className={cn('space-y-1.5', className)}>
      {(title || description || action) && (
        <div className="flex min-h-5 items-end justify-between gap-3 px-0.5">
          <div className="min-w-0">
            {title && (
              <h3 className="text-base font-semibold text-foreground">{title}</h3>
            )}
            {description && (
              <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
            )}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      )}
      <div
        className={cn(
          'overflow-hidden rounded-lg border border-line-subtle bg-group',
          padClass,
          isDivided && 'arc-group-divided',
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
  /** 旧参数：左侧标题最小宽度 */
  labelWidth?: 'sm' | 'md' | 'lg'
  /** 宽控件（字体多选、文本域、代码框）：标题在上，控件占满整行 */
  wide?: boolean
  /** 宽控件是否撑满父级弹性容器剩余高度 */
  fillHeight?: boolean
  htmlFor?: string
  className?: string
  /** 右侧控件区类名（如需要更宽的网格时覆盖默认的 max-w-[60%]） */
  controlClassName?: string
  children: ReactNode
}

const ROW_LABEL_MIN_WIDTHS = {
  sm: 'min-w-32',
  md: 'min-w-40',
  lg: 'min-w-48'
} as const

/**
 * 设置行：左标题（可带一行短说明）+ 右侧定宽控件，最小高 40px。
 * 右侧控件宽度请用 SETTING_CONTROL_WIDTH。
 */
export function SettingRow({
  label,
  description,
  align = 'center',
  labelWidth,
  wide = false,
  fillHeight = false,
  htmlFor,
  className,
  controlClassName,
  children
}: SettingRowProps) {
  const labelNode = (
    <div className={cn('min-w-0', !wide && 'flex-1', labelWidth && ROW_LABEL_MIN_WIDTHS[labelWidth])}>
      {htmlFor ? (
        <label htmlFor={htmlFor} className="text-base font-medium text-foreground">
          {label}
        </label>
      ) : (
        <div className="text-base font-medium text-foreground">{label}</div>
      )}
      {description && (
        <div className="mt-0.5 text-sm text-muted-foreground">{description}</div>
      )}
    </div>
  )

  if (wide) {
    return (
      <div
        className={cn(
          'space-y-1.5 px-3.5 py-2.5',
          fillHeight && 'flex min-h-0 flex-1 flex-col',
          className
        )}
      >
        {labelNode}
        <div className={cn('min-w-0', fillHeight && 'flex min-h-0 flex-1 flex-col')}>
          {children}
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn(
        'flex min-h-10 justify-between gap-4 px-3.5 py-2',
        align === 'start' ? 'items-start' : 'items-center',
        className
      )}
    >
      {labelNode}
      <div className={cn('flex max-w-[60%] shrink-0 items-center justify-end gap-2', controlClassName)}>
        {children}
      </div>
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
 * 纵向表单字段：只在确实需要上下排列时使用（如快速连接表单的多列网格）。
 * 能左右排的设置项请用 SettingRow。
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
      <Label className="text-sm font-medium text-muted-foreground">
        <span>{label}</span>
        {required && <span className="text-danger">*</span>}
      </Label>
      {children}
      {error ? (
        <p className="text-sm text-danger">{error}</p>
      ) : hint ? (
        <p className="text-sm text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  )
}

export interface KeyValueItem {
  label: string
  value: ReactNode
  mono?: boolean
  /** 旧参数：在两列布局中横跨两列 */
  span?: 1 | 2
  /** 传入后行尾悬停出现复制按钮 */
  copyValue?: string
}

interface KeyValueGridProps {
  items: KeyValueItem[]
  /** 2（默认）= 单列左右行；4 = 宽屏下两列左右行 */
  columns?: 2 | 4
  /** 不铺组底色（已放在 SectionCard 内时使用，避免底色叠加） */
  bare?: boolean
  className?: string
}

function CopyValueButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      aria-label="复制"
      title="复制"
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1200)
        })
      }}
      className={cn(
        'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[opacity,background-color,color,transform] duration-120 ease-[var(--ease-press)] active:scale-[0.94] hover:bg-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
        copied ? 'opacity-100' : 'opacity-0 group-hover/kv:opacity-100'
      )}
    >
      {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
    </button>
  )
}

/**
 * 键值信息：单层左右行（左 140px 次色标签，右主色值），行高 ≥36px。
 * 用于版本信息、主机指纹、审批上下文等。
 */
export function KeyValueGrid({ items, columns = 2, bare = false, className }: KeyValueGridProps) {
  const twoCol = columns === 4
  return (
    <div
      className={cn(
        !bare && 'overflow-hidden rounded-lg bg-group',
        twoCol ? 'grid grid-cols-1 sm:grid-cols-2' : 'arc-group-divided',
        className
      )}
    >
      {items.map((item, idx) => (
        <div
          key={`${item.label}-${idx}`}
          className={cn(
            'group/kv flex min-h-9 min-w-0 items-center gap-3 px-3.5 py-1.5',
            twoCol && item.span === 2 && 'sm:col-span-2'
          )}
        >
          <div className="w-32 shrink-0 text-base text-muted-foreground">{item.label}</div>
          <div
            className={cn(
              'min-w-0 flex-1 text-base break-all text-foreground select-text',
              item.mono && 'font-mono text-sm tabular-nums'
            )}
          >
            {item.value}
          </div>
          {item.copyValue && <CopyValueButton value={item.copyValue} />}
        </div>
      ))}
    </div>
  )
}
