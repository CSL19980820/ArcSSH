import { useEffect, useState, type ComponentProps } from 'react'
import { Clock, Loader2, type AppIconComponent } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type PromptActionProps = Omit<ComponentProps<typeof Button>, 'asChild' | 'size'> & {
  icon: AppIconComponent
  pending?: boolean
}

export function PromptAction({ icon: Icon, pending, className, children, ...props }: PromptActionProps) {
  return (
    <Button size="lg" className={cn('px-3', className)} aria-busy={pending} {...props}>
      {pending
        ? <Loader2 aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        : <Icon aria-hidden="true" className="size-4" />}
      {children}
    </Button>
  )
}

export function PromptTimer({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  return (
    <span role="timer" className={cn(
      'inline-flex shrink-0 items-center gap-1 text-sm font-medium tabular-nums',
      seconds <= 10 ? 'text-danger' : seconds <= 30 ? 'text-warning' : 'text-muted-foreground'
    )}>
      <Clock className="size-3.5" aria-hidden="true" />
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </span>
  )
}
