import * as React from "react"
import { cn } from "@/lib/utils"

/** 单行输入框：28px 高、1px 细边、聚焦显示品牌色外环 */
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-7 w-full min-w-0 rounded-md border border-line bg-[var(--control-bg)] px-2.5 text-base text-foreground shadow-[var(--btn-secondary-shadow)] transition-[color,background-color,border-color,box-shadow] duration-130 ease-[var(--ease-out)] outline-none selection:bg-brand/28 selection:text-foreground file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-subtle-foreground hover:border-line-strong hover:bg-[var(--control-bg-hover)] disabled:cursor-not-allowed disabled:opacity-45",
        "[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
        "focus-visible:border-brand/80 focus-visible:bg-[var(--control-bg-focus)] focus-visible:ring-2 focus-visible:ring-brand/25",
        "aria-invalid:border-danger aria-invalid:ring-2 aria-invalid:ring-danger/25",
        className
      )}
      {...props}
    />
  )
}

export { Input }
