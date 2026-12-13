import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

/** 微标签：20px 高、4px 圆角、11px 字；语义色只染文字和极淡底，不加边框 */
const badgeVariants = cva(
  "inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-sm px-1.5 text-xs font-medium whitespace-nowrap tabular-nums transition-[color,background-color,box-shadow] focus-visible:ring-2 focus-visible:ring-brand/35 [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        default: "bg-selected text-foreground",
        secondary: "bg-hover text-muted-foreground",
        destructive: "bg-[var(--status-danger-bg)] text-danger",
        success: "bg-[var(--status-success-bg)] text-success",
        warning: "bg-[var(--status-warning-bg)] text-warning",
        info: "bg-[var(--status-info-bg)] text-info",
        outline: "border border-line text-muted-foreground",
        ghost: "text-muted-foreground hover:bg-hover hover:text-foreground",
        link: "text-brand underline-offset-4 hover:underline",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Badge({
  className,
  variant = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "span"

  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
