import * as React from "react"
import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-md border border-[var(--control-border)] bg-[var(--control-bg)] px-2.5 py-2 text-xs text-foreground shadow-xs transition-[color,border-color,background-color,box-shadow] duration-150 outline-none placeholder:text-muted-foreground/80 hover:border-[var(--control-border-hover)] focus-visible:border-primary/75 focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
