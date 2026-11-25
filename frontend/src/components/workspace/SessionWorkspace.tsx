import { useEffect, useRef } from 'react'
import {
  Group,
  Panel,
  Separator,
  type PanelImperativeHandle
} from 'react-resizable-panels'
import { useSessionsStore } from '@/stores/sessionsStore'
import type { SessionInfo } from '@/types/arcssh'
import { SftpPane } from '@/components/sftp/SftpPane'
import { TerminalSlot } from '@/components/terminal/TerminalPortalHost'
import { MonitorPane } from '@/components/monitor/MonitorPane'

export function SessionWorkspace({ session }: { session: SessionInfo }) {
  const isTerminalActive = useSessionsStore(
    (s) => s.activeView === 'session' && s.activeSessionId === session.sessionId
  )
  const pane = useSessionsStore((s) => s.panesBySession[session.sessionId]) ?? {
    showFiles: true,
    showMonitor: true,
    layoutTick: 0
  }
  const bumpLayout = useSessionsStore((s) => s.bumpLayout)
  const setPaneState = useSessionsStore.setState

  const leftPanelRef = useRef<PanelImperativeHandle | null>(null)
  const rightPanelRef = useRef<PanelImperativeHandle | null>(null)

  useEffect(() => {
    const left = leftPanelRef.current
    if (!left) return
    if (pane.showFiles && left.isCollapsed()) left.expand()
    else if (!pane.showFiles && !left.isCollapsed()) left.collapse()
  }, [pane.showFiles])

  useEffect(() => {
    const right = rightPanelRef.current
    if (!right) return
    if (pane.showMonitor && right.isCollapsed()) right.expand()
    else if (!pane.showMonitor && !right.isCollapsed()) right.collapse()
  }, [pane.showMonitor])

  const syncCollapsedFromDrag = (side: 'showFiles' | 'showMonitor', collapsed: boolean) => {
    setPaneState((s) => {
      const cur = s.panesBySession[session.sessionId]
      if (!cur || cur[side] === !collapsed) return s
      return {
        panesBySession: {
          ...s.panesBySession,
          [session.sessionId]: { ...cur, [side]: !collapsed }
        }
      }
    })
  }

  return (
    <div className="h-full w-full overflow-hidden bg-background">
      <Group
        orientation="horizontal"
        onLayoutChanged={() => bumpLayout(session.sessionId)}
        className="h-full w-full"
      >
        <Panel
          id="files"
          panelRef={leftPanelRef}
          defaultSize={pane.showFiles ? '22%' : '0%'}
          minSize="14%"
          maxSize="44%"
          collapsible
          collapsedSize="0%"
          onResize={(size) => {
            syncCollapsedFromDrag('showFiles', size.asPercentage === 0)
          }}
        >
          <SftpPane sessionId={session.sessionId} initialDir={session.initialCwd || '/'} />
        </Panel>

        <Separator
          disabled={!pane.showFiles}
          className={
            pane.showFiles
              ? 'w-1 bg-border/60 transition-colors hover:bg-primary data-[separator=active]:bg-primary'
              : 'w-0 overflow-hidden'
          }
        />

        <Panel id="terminal" minSize="30%">
          <TerminalSlot sessionId={session.sessionId} active={isTerminalActive} />
        </Panel>

        <Separator
          disabled={!pane.showMonitor}
          className={
            pane.showMonitor
              ? 'w-1 bg-border/60 transition-colors hover:bg-primary data-[separator=active]:bg-primary'
              : 'w-0 overflow-hidden'
          }
        />

        <Panel
          id="monitor"
          panelRef={rightPanelRef}
          defaultSize={pane.showMonitor ? '24%' : '0%'}
          minSize="16%"
          maxSize="42%"
          collapsible
          collapsedSize="0%"
          onResize={(size) => {
            syncCollapsedFromDrag('showMonitor', size.asPercentage === 0)
          }}
        >
          <MonitorPane
            sessionId={session.sessionId}
            hostIp={session.host}
            defaultIntervalMs={2000}
          />
        </Panel>
      </Group>
    </div>
  )
}
