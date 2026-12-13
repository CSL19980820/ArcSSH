import * as React from "react"
import { cn } from "@/lib/utils"

/** 多行输入框：与 Input 同底同边，高度随内容增长 */
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-md border border-line bg-[var(--control-bg)] px-2.5 py-1.5 text-base text-foreground shadow-[var(--btn-secondary-shadow)] transition-[color,border-color,background-color,box-shadow] duration-130 ease-[var(--ease-out)] outline-none placeholder:text-subtle-foreground hover:border-line-strong hover:bg-[var(--control-bg-hover)] focus-visible:border-brand/80 focus-visible:bg-[var(--control-bg-focus)] focus-visible:ring-2 focus-visible:ring-brand/25 disabled:cursor-not-allowed disabled:opacity-45 aria-invalid:border-danger aria-invalid:ring-2 aria-invalid:ring-danger/25",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
