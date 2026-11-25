import { useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useSessionsStore } from '@/stores/sessionsStore'
import { TerminalPane } from '@/components/terminal/TerminalPane'

// Keep one DOM container per live SSH session so xterm + WebSocket instances never unmount across view switches.
const hostDivs = new Map<string, HTMLDivElement>()
let parkingDiv: HTMLDivElement | null = null

function getOrCreateHostDiv(sessionId: string): HTMLDivElement {
  let el = hostDivs.get(sessionId)
  if (!el) {
    el = document.createElement('div')
    el.className = 'h-full w-full min-h-0 min-w-0'
    hostDivs.set(sessionId, el)
  }
  return el
}

function parkHostDiv(sessionId: string) {
  const el = hostDivs.get(sessionId)
  if (!el || !parkingDiv) return
  if (el.parentElement !== parkingDiv) {
    parkingDiv.appendChild(el)
  }
}

export function TerminalSlot({ sessionId, active }: { sessionId: string; active: boolean }) {
  const slotRef = useRef<HTMLDivElement | null>(null)
  const bumpLayout = useSessionsStore((s) => s.bumpLayout)

  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!active || !slot) return
    const host = getOrCreateHostDiv(sessionId)
    if (host.parentElement !== slot) {
      slot.appendChild(host)
    }
    bumpLayout(sessionId)
    const rafId = requestAnimationFrame(() => bumpLayout(sessionId))
    return () => {
      cancelAnimationFrame(rafId)
      if (host.parentElement === slot) {
        parkHostDiv(sessionId)
      }
    }
  }, [sessionId, active, bumpLayout])

  return <div ref={slotRef} className="h-full w-full min-h-0 min-w-0" />
}

export function PersistentTerminalHost() {
  const sessions = useSessionsStore((s) => s.sessions)
  const panesBySession = useSessionsStore((s) => s.panesBySession)

  useEffect(() => {
    const alive = new Set(sessions.map((s) => s.sessionId))
    for (const [id, el] of hostDivs.entries()) {
      if (!alive.has(id)) {
        el.remove()
        hostDivs.delete(id)
      }
    }
  }, [sessions])

  return (
    <>
      <div
        ref={(el) => {
          parkingDiv = el
        }}
        className="hidden"
        aria-hidden="true"
      />
      {sessions.map((s) =>
        createPortal(
          <TerminalPane
            session={s}
            layoutTick={panesBySession[s.sessionId]?.layoutTick ?? 0}
          />,
          getOrCreateHostDiv(s.sessionId),
          s.sessionId
        )
      )}
    </>
  )
}
