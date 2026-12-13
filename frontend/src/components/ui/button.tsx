import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

/**
 * 按钮 4 级：
 * - default 主要：中性实底，每个视图最多 1 个
 * - secondary / outline 次要：浅底 + 1px 细边
 * - ghost 幽灵：透明，悬停出底色（仅工具栏图标、行内小图标、侧栏微操作）
 * - destructive 危险实底（唯一主确认动作）/ destructive-outline 危险次要（弹窗页脚与工具条实体危险按钮）/ destructive-ghost 危险图标（行内小图标）
 *
 * 尺寸：xs/sm = 24px（字 12、图标 14），md/default = 28px（字 13、图标 16），lg = 32px（字 13、图标 16）
 */
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap select-none transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-125 ease-[var(--ease-press)] outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100 aria-invalid:ring-2 aria-invalid:ring-danger/30 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground shadow-[var(--btn-primary-shadow)] hover:bg-primary/90 active:bg-primary/82",
        secondary:
          "border border-line bg-[var(--control-bg)] text-foreground shadow-[var(--btn-secondary-shadow)] hover:bg-[var(--control-bg-hover)] hover:border-line-strong active:bg-pressed aria-pressed:border-brand/35 aria-pressed:bg-brand/12 aria-pressed:text-brand data-[state=open]:border-line-strong data-[state=open]:bg-[var(--control-bg-hover)]",
        outline:
          "border border-line bg-[var(--control-bg)] text-foreground shadow-[var(--btn-secondary-shadow)] hover:bg-[var(--control-bg-hover)] hover:border-line-strong active:bg-pressed aria-pressed:border-brand/35 aria-pressed:bg-brand/12 aria-pressed:text-brand data-[state=open]:border-line-strong data-[state=open]:bg-[var(--control-bg-hover)]",
        ghost:
          "text-muted-foreground hover:bg-hover hover:text-foreground active:bg-pressed aria-pressed:bg-selected aria-pressed:text-foreground data-[state=open]:bg-selected data-[state=open]:text-foreground",
        destructive:
          "bg-destructive text-destructive-foreground shadow-[var(--btn-primary-shadow)] hover:bg-destructive/90 active:bg-destructive/82 focus-visible:ring-danger/40",
        "destructive-outline":
          "border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-danger shadow-[var(--btn-secondary-shadow)] hover:bg-danger/18 hover:border-danger/45 active:bg-danger/24 focus-visible:ring-danger/40",
        "destructive-ghost":
          "text-danger hover:bg-[var(--status-danger-bg)] active:bg-[var(--status-danger-border)] focus-visible:ring-danger/40",
        link: "h-auto px-0 text-brand underline-offset-4 hover:underline active:scale-100",
      },
      size: {
        xs: "h-6 gap-1 px-2 text-sm [&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-6 gap-1 px-2 text-sm [&_svg:not([class*='size-'])]:size-3.5",
        md: "h-7 px-2.5 text-base [&_svg:not([class*='size-'])]:size-4",
        default: "h-7 px-2.5 text-base [&_svg:not([class*='size-'])]:size-4",
        lg: "h-8 px-3.5 text-base [&_svg:not([class*='size-'])]:size-4",
        "icon-xs": "size-6 active:scale-[0.94] [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-6 active:scale-[0.94] [&_svg:not([class*='size-'])]:size-3.5",
        "icon-md": "size-7 active:scale-[0.94] [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 active:scale-[0.94] [&_svg:not([class*='size-'])]:size-4",
        "icon-lg": "size-8 active:scale-[0.94] [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  type,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      type={asChild ? type : (type ?? "button")}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
