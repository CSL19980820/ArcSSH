import { memo, type CSSProperties } from 'react'
import { cn } from '@/lib/utils'

export interface ShimmerProps {
  children: string
  as?: 'p' | 'span' | 'div' | 'h1' | 'h2' | 'h3'
  className?: string
  duration?: number
  spread?: number
}

export const Shimmer = memo(function Shimmer({
  children,
  as: Component = 'span',
  className,
  duration = 2,
  spread = 2
}: ShimmerProps) {
  const spreadPx = Math.max(16, Math.min(48, (children?.length ?? 8) * spread))
  const style = {
    '--shimmer-duration': `${duration}s`,
    '--shimmer-spread': `${spreadPx}px`
  } as CSSProperties

  return (
    <Component className={cn('arc-ai-shimmer', className)} style={style}>
      {children}
    </Component>
  )
})
