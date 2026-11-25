import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { Eraser, Plus, Search, X } from 'lucide-react'
import { sendCommandToShell, useSessionsStore } from '@/stores/sessionsStore'
import type { SessionInfo } from '@/types/arcssh'
import { SnippetsPopover } from '@/components/terminal/SnippetsPopover'
import {
  TerminalShellInstance,
  type TerminalShellHandle
} from '@/components/terminal/TerminalShellInstance'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

export function TerminalPane({
  session,
  layoutTick,
  onUserInput,
  onBroadcastCommand
}: {
  session: SessionInfo
  layoutTick: number
  onUserInput?: (shellId: string, data: string) => void
  onBroadcastCommand?: (payload: string) => void
}) {
  const activeShellId = useSessionsStore(
    (s) => s.activeShellBySession[session.sessionId] ?? session.shells[0]?.shellId ?? ''
  )
  const setActiveShell = useSessionsStore((s) => s.setActiveShell)
  const openExtraShell = useSessionsStore((s) => s.openExtraShell)
  const closeShell = useSessionsStore((s) => s.closeShell)
  const connectHost = useSessionsStore((s) => s.connectHost)

  const [openingShell, setOpeningShell] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const shellRefs = useRef<Record<string, TerminalShellHandle | null>>({})

  const handleOpenShell = async () => {
    if (openingShell) return
    setOpeningShell(true)
    try {
      await openExtraShell(session.sessionId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setOpeningShell(false)
    }
  }

  const handleCloseShell = async (shellId: string) => {
    if (session.shells.length <= 1) return
    try {
      await closeShell(session.sessionId, shellId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleReopenShell = async (oldShellId: string) => {
    await handleOpenShell()
    if (session.shells.length > 1) {
      await closeShell(session.sessionId, oldShellId)
    }
  }

  const handleReconnectHost = async () => {
    if (reconnecting) return
    setReconnecting(true)
    try {
      await connectHost(session.hostId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setReconnecting(false)
    }
  }

  const maybeBroadcast = (shellId: string, payload: string) => {
    const state = useSessionsStore.getState()
    if (
      state.activeView === 'dual' &&
      state.syncInput &&
      (session.sessionId === state.leftSessionId || session.sessionId === state.rightSessionId)
    ) {
      state.broadcastDualInput(shellId, payload)
    }
  }

  const handleSendSnippet = (command: string, execute: boolean) => {
    const payload = execute && !command.endsWith('\n') ? `${command}\n` : command
    if (!activeShellId || !sendCommandToShell(activeShellId, payload)) {
      toast.warning('当前没有活动的终端标签页')
      return
    }
    maybeBroadcast(activeShellId, payload)
    onBroadcastCommand?.(payload)
    shellRefs.current[activeShellId]?.focusTerminal()
  }

  return (
    <div className="flex h-full w-full flex-col bg-terminal overflow-hidden">
      <div className="flex h-8 shrink-0 items-center justify-between border-b bg-background/90 px-2">
        <div className="flex items-center gap-1 overflow-x-auto">
          {session.shells.map((sh, idx) => {
            const active = sh.shellId === activeShellId
            return (
              <div
                key={sh.shellId}
                onClick={() => setActiveShell(session.sessionId, sh.shellId)}
                className={cn(
                  'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded px-2.5 text-xs transition-colors',
                  active
                    ? 'border border-primary/45 bg-card text-foreground font-medium'
                    : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                )}
              >
                <span>{sh.title || `终端${idx > 0 ? ` ${idx + 1}` : ''}`}</span>
                {session.shells.length > 1 && (
                  <button
                    type="button"
                    title="关闭子终端"
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleCloseShell(sh.shellId)
                    }}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            )
          })}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={openingShell}
                onClick={() => void handleOpenShell()}
              >
                <Plus />
              </Button>
            </TooltipTrigger>
            <TooltipContent>新建子终端</TooltipContent>
          </Tooltip>
        </div>

        <div className="flex items-center gap-1">
          <SnippetsPopover onSendCommand={handleSendSnippet} />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => shellRefs.current[activeShellId]?.toggleSearch()}
              >
                <Search />
              </Button>
            </TooltipTrigger>
            <TooltipContent>查找 (Ctrl+F)</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => shellRefs.current[activeShellId]?.clearTerminal()}
              >
                <Eraser />
              </Button>
            </TooltipTrigger>
            <TooltipContent>清屏</TooltipContent>
          </Tooltip>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        {session.shells.map((sh) => {
          const active = sh.shellId === activeShellId
          return (
            <div key={sh.shellId} className={active ? 'h-full w-full' : 'hidden'}>
              <TerminalShellInstance
                ref={(el) => {
                  shellRefs.current[sh.shellId] = el
                }}
                shell={sh}
                active={active}
                layoutTick={layoutTick}
                onReopen={() => void handleReopenShell(sh.shellId)}
                onReconnectHost={() => void handleReconnectHost()}
                onUserInput={(data) => {
                  maybeBroadcast(sh.shellId, data)
                  onUserInput?.(sh.shellId, data)
                }}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}
