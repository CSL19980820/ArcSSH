import React, { Suspense, lazy, useCallback, useState } from 'react'
import { Plug } from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { cn } from '@/lib/utils'
import { useMcpStore } from '@/stores/mcpStore'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const LazyMcpQuickPopoverBody = lazy(() =>
  import('./McpQuickPopoverBody').then((m) => ({ default: m.McpQuickPopoverBody }))
)

export const McpQuickPopover = React.memo(function McpQuickPopover() {
  const { emergencyReadOnly, bridgeReady, approvalCount } = useMcpStore(
    useShallow((s) => ({
      emergencyReadOnly: Boolean(
        s.policy?.emergencyReadOnly || s.status?.emergencyReadOnly
      ),
      bridgeReady: Boolean(s.status?.bridgeRunning || s.status?.httpRunning),
      approvalCount: s.approvalQueue.length
    }))
  )

  const [open, setOpen] = useState(false)
  const handleClose = useCallback(() => setOpen(false), [])

  const dotClass =
    approvalCount > 0
      ? 'bg-warning animate-pulse'
      : emergencyReadOnly
        ? 'bg-danger'
        : bridgeReady
          ? 'bg-success'
          : 'bg-subtle-foreground'

  const tooltipLabel =
    approvalCount > 0
      ? `MCP · ${approvalCount} 条操作待审核`
      : emergencyReadOnly
        ? 'MCP · 急停只读锁已开启'
        : bridgeReady
          ? 'MCP · 已就绪'
          : 'MCP 快捷控制'

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon-md"
              className="relative"
              aria-label="MCP 快捷控制"
            >
              <Plug className="size-4" />
              <span
                className={cn(
                  'pointer-events-none absolute top-1 right-1 size-1.5 rounded-full ring-1 ring-surface-1',
                  dotClass
                )}
              />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{tooltipLabel}</TooltipContent>
      </Tooltip>

      {open && (
        <PopoverContent align="end" className="w-[308px] p-3">
          <Suspense
            fallback={
              <div className="py-6 text-center text-sm text-muted-foreground">
                正在加载 MCP 面板...
              </div>
            }
          >
            <LazyMcpQuickPopoverBody onClose={handleClose} />
          </Suspense>
        </PopoverContent>
      )}
    </Popover>
  )
})

export default McpQuickPopover
