import * as React from "react"
import { cn } from "@/lib/utils"

/** 多行输入框：默认遵循原生 rows 行高，传入 autoGrow 时才随内容自动增高 */
function Textarea({
  className,
  autoGrow = false,
  ...props
}: React.ComponentProps<"textarea"> & { autoGrow?: boolean }) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex min-h-16 w-full resize-y rounded-md border border-line bg-[var(--control-bg)] px-2.5 py-1.5 text-base leading-relaxed text-foreground shadow-[var(--btn-secondary-shadow)] transition-[color,border-color,background-color,box-shadow] duration-130 ease-[var(--ease-out)] outline-none placeholder:text-subtle-foreground hover:border-line-strong hover:bg-[var(--control-bg-hover)] focus-visible:border-brand/80 focus-visible:bg-[var(--control-bg-focus)] focus-visible:ring-2 focus-visible:ring-brand/25 disabled:cursor-not-allowed disabled:opacity-45 aria-invalid:border-danger aria-invalid:ring-2 aria-invalid:ring-danger/25",
        autoGrow && "field-sizing-content",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
