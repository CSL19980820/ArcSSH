import type * as React from "react"
import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "@/components/icons"
import { Toaster as Sonner, type ToasterProps } from "sonner"

/**
 * 全局提示：统一中性弹层底 + 细边，只用图标颜色表达成功/警告/失败。
 * 设计系统不使用彩色整块底的提示（richColors 传入也会被忽略）。
 */
const Toaster = ({ theme = "dark", richColors: _richColors, toastOptions, ...props }: ToasterProps) => {
  return (
    <Sonner
      theme={theme}
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4 text-success" />,
        info: <InfoIcon className="size-4 text-info" />,
        warning: <TriangleAlertIcon className="size-4 text-warning" />,
        error: <OctagonXIcon className="size-4 text-danger" />,
        loading: <Loader2Icon className="size-4 animate-spin text-muted-foreground" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--line)",
          "--border-radius": "8px",
        } as React.CSSProperties
      }
      toastOptions={{
        ...toastOptions,
        classNames: {
          toast: "max-w-[420px]! break-words! text-base! shadow-[var(--shadow-popover)]!",
          description: "text-sm! text-muted-foreground!",
          ...toastOptions?.classNames,
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
