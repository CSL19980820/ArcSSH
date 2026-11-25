import type { ComponentType, ReactNode } from 'react'
import { XIcon } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { FormField } from '@/components/ui/surface'
import { cn } from '@/lib/utils'

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl' | '2xl'
export type ModalHeight = 'auto' | 'sm' | 'md' | 'lg' | 'editor'
export type ModalTone = 'default' | 'warning' | 'danger'

const MODAL_SIZE_CLASSES: Record<ModalSize, string> = {
  sm: 'sm:max-w-[420px]',
  md: 'sm:max-w-[540px]',
  lg: 'sm:max-w-[680px]',
  xl: 'sm:max-w-[880px]',
  '2xl': 'sm:max-w-[1040px]'
}

const MODAL_HEIGHT_CLASSES: Record<ModalHeight, string> = {
  auto: 'max-h-[86vh]',
  sm: 'h-[min(460px,80vh)]',
  md: 'h-[min(560px,84vh)]',
  lg: 'h-[min(650px,86vh)]',
  editor: 'h-[min(740px,88vh)]'
}

const MODAL_TONE_BORDER: Record<ModalTone, string> = {
  default: 'border-border/90',
  warning: 'border-[var(--status-warning-border)]',
  danger: 'border-[var(--status-danger-border)]'
}

const MODAL_TONE_ICON: Record<ModalTone, string> = {
  default: 'border-border/80 bg-card text-primary',
  warning:
    'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]',
  danger:
    'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]'
}

interface ModalChromeHeaderProps {
  title: ReactNode
  description?: ReactNode
  icon?: ReactNode
  tone?: ModalTone
  headerExtra?: ReactNode
  showCloseButton?: boolean
}

function ModalChromeHeader({
  title,
  description,
  icon,
  tone = 'default',
  headerExtra,
  showCloseButton = true
}: ModalChromeHeaderProps) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/80 bg-card/75 px-5 py-3.5">
      <div className="flex min-w-0 items-center gap-2.5">
        {icon && (
          <div
            className={cn(
              'inline-flex size-8 shrink-0 items-center justify-center rounded-lg border shadow-xs',
              MODAL_TONE_ICON[tone]
            )}
          >
            {icon}
          </div>
        )}
        <div className="min-w-0">
          <DialogTitle className="truncate">{title}</DialogTitle>
          {description ? (
            <DialogDescription className="mt-0.5 truncate">{description}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">{title}</DialogDescription>
          )}
        </div>
      </div>

      {(headerExtra || showCloseButton) && (
        <div className="flex shrink-0 items-center gap-2">
          {headerExtra}
          {showCloseButton && (
            <DialogClose
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              aria-label="关闭"
            >
              <XIcon className="size-4" />
            </DialogClose>
          )}
        </div>
      )}
    </div>
  )
}

interface AppModalProps {
  open: boolean
  onOpenChange?: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  icon?: ReactNode
  headerExtra?: ReactNode
  size?: ModalSize
  height?: ModalHeight
  tone?: ModalTone
  bodyPadding?: 'default' | 'none'
  bodyScrollable?: boolean
  showCloseButton?: boolean
  preventOutsideClose?: boolean
  onEscapeKeyDown?: (e: KeyboardEvent) => void
  footerLeft?: ReactNode
  footerRight?: ReactNode
  className?: string
  bodyClassName?: string
  children: ReactNode
}

/**
 * 标准桌面模态框壳层：固定页头（自带无重叠关闭按钮）+ 独立滚动区 + 固定页脚
 */
export function AppModal({
  open,
  onOpenChange,
  title,
  description,
  icon,
  headerExtra,
  size = 'md',
  height = 'auto',
  tone = 'default',
  bodyPadding = 'default',
  bodyScrollable = true,
  showCloseButton = true,
  preventOutsideClose = false,
  onEscapeKeyDown,
  footerLeft,
  footerRight,
  className,
  bodyClassName,
  children
}: AppModalProps) {
  const hasFooter = Boolean(footerLeft || footerRight)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={onEscapeKeyDown}
        onPointerDownOutside={preventOutsideClose ? (e) => e.preventDefault() : undefined}
        onInteractOutside={preventOutsideClose ? (e) => e.preventDefault() : undefined}
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0',
          MODAL_SIZE_CLASSES[size],
          MODAL_HEIGHT_CLASSES[height],
          MODAL_TONE_BORDER[tone],
          className
        )}
      >
        <ModalChromeHeader
          title={title}
          description={description}
          icon={icon}
          tone={tone}
          headerExtra={headerExtra}
          showCloseButton={showCloseButton}
        />

        <div
          className={cn(
            'min-h-0 flex-1',
            bodyScrollable ? 'overflow-y-auto' : 'flex flex-col overflow-hidden',
            bodyPadding === 'default' && 'px-5 py-4',
            bodyClassName
          )}
        >
          {children}
        </div>

        {hasFooter && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border/80 bg-card/65 px-5 py-3">
            <div className="flex min-w-0 items-center gap-2">{footerLeft}</div>
            <div className="flex shrink-0 items-center gap-2">{footerRight}</div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

export interface TabbedModalTab<T extends string> {
  id: T
  label: string
  icon: ComponentType<{ className?: string }>
  badge?: string | number
}

interface TabbedModalProps<T extends string> {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  icon?: ReactNode
  headerExtra?: ReactNode
  tabs: TabbedModalTab<T>[]
  activeTab: T
  onTabChange: (id: T) => void
  size?: 'md' | 'lg'
  navWidthClass?: string
  tabHeader?: ReactNode
  footerLeft?: ReactNode
  footerRight?: ReactNode
  children: ReactNode
}

const TABBED_SIZE_CLASSES = {
  md: 'sm:max-w-none w-[min(820px,94vw)] h-[min(560px,84vh)]',
  lg: 'sm:max-w-none w-[min(920px,94vw)] h-[min(650px,86vh)]'
} as const

/**
 * 锁定视口钳位高度的多页签设置/编辑弹窗：切换任意左栏页签或子页签保证外框高度 0px 抖动
 */
export function TabbedModal<T extends string>({
  open,
  onOpenChange,
  title,
  description,
  icon,
  headerExtra,
  tabs,
  activeTab,
  onTabChange,
  size = 'md',
  navWidthClass = 'w-44',
  tabHeader,
  footerLeft,
  footerRight,
  children
}: TabbedModalProps<T>) {
  const hasFooter = Boolean(footerLeft || footerRight)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0',
          TABBED_SIZE_CLASSES[size]
        )}
      >
        <ModalChromeHeader
          title={title}
          description={description}
          icon={icon}
          headerExtra={headerExtra}
          showCloseButton
        />

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <nav
            aria-label="设置分组"
            className={cn(
              'shrink-0 overflow-y-auto border-r border-border/80 bg-rail/60 p-2.5 space-y-1',
              navWidthClass
            )}
          >
            {tabs.map((tab) => {
              const Icon = tab.icon
              const active = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onTabChange(tab.id)}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-[color,background-color,border-color,box-shadow,transform] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.985]',
                    active
                      ? 'border-primary/35 bg-primary/12 text-foreground font-medium shadow-xs'
                      : 'border-transparent text-muted-foreground hover:bg-accent/65 hover:text-foreground'
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon
                      className={cn(
                        'size-3.5 shrink-0',
                        active ? 'text-primary' : 'text-muted-foreground'
                      )}
                    />
                    <span className="truncate">{tab.label}</span>
                  </span>
                  {tab.badge !== undefined && (
                    <span className="rounded-full border border-border/70 bg-background/70 px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums">
                      {tab.badge}
                    </span>
                  )}
                </button>
              )
            })}
          </nav>

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-popover">
            {tabHeader && (
              <div className="shrink-0 border-b border-border/75 bg-card/45 px-5 py-2.5">
                {tabHeader}
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          </div>
        </div>

        {hasFooter && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border/80 bg-card/65 px-5 py-3">
            <div className="flex min-w-0 items-center gap-2">{footerLeft}</div>
            <div className="flex shrink-0 items-center gap-2">{footerRight}</div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

interface ConfirmDialogProps {
  open: boolean
  onOpenChange?: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  tone?: ModalTone
  icon?: ReactNode
  confirmText?: string
  cancelText?: string
  confirmDisabled?: boolean
  loading?: boolean
  onConfirm: () => void | Promise<void>
  onCancel?: () => void | Promise<void>
  className?: string
  children?: ReactNode
}

/**
 * 统一确认/高危警示弹窗：内置固定页头页脚层级，兼容详情卡片展示
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  tone = 'default',
  icon,
  confirmText = '确定',
  cancelText = '取消',
  confirmDisabled = false,
  loading = false,
  onConfirm,
  onCancel,
  className,
  children
}: ConfirmDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0 sm:max-w-[460px]',
          MODAL_TONE_BORDER[tone],
          className
        )}
      >
        <AlertDialogHeader className="border-b border-border/80 bg-card/75 px-5 py-3.5">
          <div className="flex items-start gap-2.5">
            {icon && (
              <div
                className={cn(
                  'mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border shadow-xs',
                  MODAL_TONE_ICON[tone]
                )}
              >
                {icon}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <AlertDialogTitle>{title}</AlertDialogTitle>
              {description && (
                <AlertDialogDescription className="mt-1">
                  {description}
                </AlertDialogDescription>
              )}
            </div>
          </div>
        </AlertDialogHeader>

        {children && <div className="px-5 py-4">{children}</div>}

        <AlertDialogFooter className="border-t border-border/80 bg-card/65 px-5 py-3">
          <AlertDialogCancel
            disabled={loading}
            onClick={onCancel ? () => void onCancel() : undefined}
          >
            {cancelText}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={loading || confirmDisabled}
            variant={tone === 'danger' ? 'destructive' : 'default'}
            onClick={() => void onConfirm()}
          >
            {loading ? '处理中' : confirmText}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

interface PromptDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  label?: string
  value: string
  onValueChange: (val: string) => void
  placeholder?: string
  confirmText?: string
  cancelText?: string
  mono?: boolean
  loading?: boolean
  onSubmit: () => void | Promise<void>
}

/**
 * 统一单行输入弹窗：用于新建分组、新建文件/文件夹、重命名、修改权限等场景
 */
export function PromptDialog({
  open,
  onOpenChange,
  title,
  description,
  label,
  value,
  onValueChange,
  placeholder,
  confirmText = '确定',
  cancelText = '取消',
  mono = false,
  loading = false,
  onSubmit
}: PromptDialogProps) {
  const inputNode = (
    <Input
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
      placeholder={placeholder}
      autoFocus
      className={cn(mono && 'font-mono')}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !loading) {
          e.preventDefault()
          void onSubmit()
        }
      }}
    />
  )

  return (
    <AppModal
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      size="sm"
      footerRight={
        <>
          <Button variant="outline" disabled={loading} onClick={() => onOpenChange(false)}>
            {cancelText}
          </Button>
          <Button disabled={loading} onClick={() => void onSubmit()}>
            {loading ? '处理中' : confirmText}
          </Button>
        </>
      }
    >
      {label ? <FormField label={label}>{inputNode}</FormField> : inputNode}
    </AppModal>
  )
}
