import { useId, type ComponentType, type ReactNode } from 'react'
import { XIcon } from '@/components/icons'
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
import { Label } from '@/components/ui/label'
import { useIsMobileViewport } from '@/lib/platform'
import { useResizableDimension } from '@/lib/useResizableDimension'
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

const MODAL_TONE_ICON: Record<ModalTone, string> = {
  default: 'text-muted-foreground',
  warning: 'text-warning',
  danger: 'text-danger'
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
    <div
      data-dialog-drag-handle=""
      className="flex min-h-11 shrink-0 items-center justify-between gap-3 border-b border-line-subtle px-4 py-2 select-none"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {icon && (
          <div
            className={cn(
              'inline-flex shrink-0 items-center justify-center [&_svg:not([class*=size-])]:size-4',
              MODAL_TONE_ICON[tone]
            )}
          >
            {icon}
          </div>
        )}
        <div className="min-w-0">
          <DialogTitle className="truncate">{title}</DialogTitle>
          {description ? (
            <DialogDescription asChild className="mt-0.5 truncate">
              <div>{description}</div>
            </DialogDescription>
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
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-120 ease-[var(--ease-press)] active:scale-[0.94] hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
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
            bodyPadding === 'default' && 'px-4 py-3.5',
            bodyClassName
          )}
        >
          {children}
        </div>

        {hasFooter && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-line-subtle px-4 py-2.5">
            {footerLeft && <div className="flex min-w-0 items-center gap-2">{footerLeft}</div>}
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">{footerRight}</div>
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
  navDefaultWidth?: number
  navStorageKey?: string
  /** 导航顶部插槽（如「搜索设置」输入框） */
  navHeader?: ReactNode
  /** 完全自定义导航内容（如可折叠的二级分组），传入后不再渲染 tabs 列表 */
  navContent?: ReactNode
  /** 右侧内容区内层类名 */
  contentClassName?: string
  /** 右侧内容区是否使用弹性纵向撑满高度（用于单文本框编辑页） */
  contentFillHeight?: boolean
  tabHeader?: ReactNode
  footerLeft?: ReactNode
  footerRight?: ReactNode
  children: ReactNode
}

const TABBED_SIZE_CLASSES = {
  md: 'sm:max-w-none w-[min(860px,95vw)] h-[min(600px,88vh)]',
  lg: 'sm:max-w-none w-[min(1020px,95vw)] h-[min(680px,88vh)]'
} as const

function resolveDefaultNavWidth(navWidthClass: string, navDefaultWidth?: number): number {
  if (typeof navDefaultWidth === 'number' && navDefaultWidth >= 140) return navDefaultWidth
  if (navWidthClass.includes('w-50')) return 200
  if (navWidthClass.includes('w-48')) return 192
  if (navWidthClass.includes('w-44')) return 176
  return 188
}

/**
 * 锁定视口钳位高度的多页签设置/编辑弹窗：切换任意左栏页签或子页签保证外框高度 0px 抖动，且支持拖拽调节左栏宽度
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
  navDefaultWidth,
  navStorageKey = 'arcssh:tabbed-modal-nav-width',
  navHeader,
  navContent,
  contentClassName,
  contentFillHeight = false,
  tabHeader,
  footerLeft,
  footerRight,
  children
}: TabbedModalProps<T>) {
  const hasFooter = Boolean(footerLeft || footerRight)
  const isMobile = useIsMobileViewport()
  const navResize = useResizableDimension({
    axis: 'horizontal',
    edge: 'end',
    defaultValue: resolveDefaultNavWidth(navWidthClass, navDefaultWidth),
    min: 156,
    max: (vw) => Math.max(156, Math.min(320, vw - 420)),
    storageKey: navStorageKey,
    label: '调整左侧导航栏宽度'
  })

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
            style={isMobile ? undefined : { width: `${navResize.size}px` }}
            className={cn(
              'flex shrink-0 flex-col overflow-hidden bg-surface-1',
              isMobile && 'w-36 border-r border-line-subtle'
            )}
          >
            {navHeader && <div className="shrink-0 px-1.5 pt-2">{navHeader}</div>}
            <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
              {navContent ??
                tabs.map((tab) => {
                  const Icon = tab.icon
                  const active = activeTab === tab.id
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => onTabChange(tab.id)}
                      className={cn(
                        'flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-base transition-[color,background-color,transform] duration-125 ease-[var(--ease-press)] outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-brand/40',
                        active
                          ? 'bg-selected font-medium text-foreground'
                          : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Icon
                          className={cn(
                            'size-4 shrink-0',
                            active ? 'text-foreground' : 'text-muted-foreground'
                          )}
                        />
                        <span className="truncate">{tab.label}</span>
                      </span>
                      {tab.badge !== undefined && (
                        <span className="rounded-sm bg-hover px-1.5 text-xs text-muted-foreground tabular-nums">
                          {tab.badge}
                        </span>
                      )}
                    </button>
                  )
                })}
            </div>
          </nav>
          {!isMobile && <div {...navResize.handleProps} className="arc-split-handle-v" />}

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-popover">
            {tabHeader && (
              <div className="shrink-0 border-b border-line-subtle px-4 py-2">
                {tabHeader}
              </div>
            )}
            <div
              className={cn(
                'min-h-0 flex-1 overflow-y-auto px-4 py-3.5',
                contentFillHeight && 'flex flex-col'
              )}
            >
              <div
                className={cn(
                  'w-full space-y-4',
                  contentFillHeight && 'flex min-h-0 flex-1 flex-col',
                  contentClassName
                )}
              >
                {children}
              </div>
            </div>
          </div>
        </div>

        {hasFooter && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-line-subtle px-4 py-2.5">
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
          className
        )}
      >
        <AlertDialogHeader className="px-4 pt-4 pb-1">
          <div className="flex items-start gap-3">
            {icon && (
              <div
                className={cn(
                  'mt-0.5 inline-flex shrink-0 items-center justify-center [&_svg:not([class*=size-])]:size-4',
                  MODAL_TONE_ICON[tone]
                )}
              >
                {icon}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <AlertDialogTitle>{title}</AlertDialogTitle>
              {description && (
                <AlertDialogDescription asChild className="mt-1">
                  <div>{description}</div>
                </AlertDialogDescription>
              )}
            </div>
          </div>
        </AlertDialogHeader>

        {children && <div className="px-4 py-2.5">{children}</div>}

        <AlertDialogFooter className="px-4 pt-2.5 pb-4">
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
  const inputId = useId()
  const inputNode = (
    <Input
      id={label ? inputId : undefined}
      readOnly={loading}
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
      placeholder={placeholder}
      autoFocus
      className={cn(label && 'min-w-0 flex-1', mono && 'font-mono')}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !loading && !e.nativeEvent.isComposing && e.keyCode !== 229) {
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
          <Button variant="secondary" size="lg" disabled={loading} onClick={() => onOpenChange(false)}>
            {cancelText}
          </Button>
          <Button size="lg" disabled={loading} onClick={() => void onSubmit()}>
            {loading ? '处理中' : confirmText}
          </Button>
        </>
      }
    >
      {label ? (
        <div className="flex items-center gap-3">
          <Label
            htmlFor={inputId}
            title={label}
            className="w-24 shrink-0 truncate text-base font-medium text-foreground"
          >
            {label}
          </Label>
          {inputNode}
        </div>
      ) : (
        inputNode
      )}
    </AppModal>
  )
}
