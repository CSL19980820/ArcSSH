import { Fragment, Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef } from 'react'
import { toast } from 'sonner'
import {
  Group,
  Panel,
  Separator,
  type Layout,
  type PanelImperativeHandle
} from 'react-resizable-panels'
import { backendApi } from '@/api/backend'
import { useIsMobileViewport } from '@/lib/platform'
import { fitSessionTerminals, fitTerminals } from '@/lib/terminalRegistry'
import {
  collectLeafPanes,
  findLeafPane,
  useSessionsStore,
  type SplitLeafNode,
  type SplitNode
} from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { SftpEntry } from '@/types/arcssh'
import { SftpPane, type SftpRelayAction } from '@/components/sftp/SftpPane'
import { TerminalPaneSlot } from '@/components/terminal/TerminalPortalHost'

const LazyInlineFileEditorPane = lazy(() =>
  import('@/components/sftp/InlineFileEditorPane').then((m) => ({
    default: m.InlineFileEditorPane
  }))
)

export interface SplitPaneTreeProps {
  tabId: string
  node: SplitNode
  focusedPaneId: string
  maximizedPaneId: string | null
  tabVisible: boolean
  isMultiPane: boolean
  broadcastPaneIds: ReadonlySet<string>
}

interface NodeRendererProps {
  tabId: string
  node: SplitNode
  allLeaves: SplitLeafNode[]
  focusedPaneId: string
  tabVisible: boolean
  isMultiPane: boolean
  isMobile: boolean
  broadcastPaneIds: ReadonlySet<string>
}

function getNodePanelId(node: SplitNode): string {
  return node.type === 'leaf' ? node.paneId : node.splitId
}

function resolveInitialSizes(sizes: number[] | undefined, count: number): number[] {
  if (!sizes || sizes.length !== count) {
    const even = 100 / Math.max(1, count)
    return Array.from({ length: count }, () => even)
  }
  const sum = sizes.reduce((acc, v) => acc + (Number.isFinite(v) && v > 0 ? v : 0), 0)
  if (sum <= 0) {
    const even = 100 / Math.max(1, count)
    return Array.from({ length: count }, () => even)
  }
  return sizes.map((v) => ((Number.isFinite(v) && v > 0 ? v : 0) / sum) * 100)
}

function joinRemotePath(dir: string, name: string): string {
  const cleanDir = (dir || '/').replace(/\/+$/, '') || '/'
  return cleanDir === '/' ? `/${name}` : `${cleanDir}/${name}`
}

function readPeerCurrentDir(peerSessionId: string, fallbackDir?: string): string {
  if (typeof document !== 'undefined') {
    const el = document.querySelector<HTMLElement>(
      `[data-sftp-drop-session="${peerSessionId}"][data-sftp-drop-dir]`
    )
    const dir = el?.dataset.sftpDropDir
    if (dir) return dir
  }
  return fallbackDir || '/'
}

/**
 * 多窗格分屏下的独立工作栏：每一栏拥有自己专属的 SftpPane（互不随焦点切换）与终端/内联编辑器，
 * 支持左右跨机直接拖拽传输文件，也支持右键菜单一键直传到对侧栏当前目录。
 */
const MultiPaneLeafWorkspace = memo(function MultiPaneLeafWorkspace({
  tabId,
  leaf,
  allLeaves,
  isFocused,
  inBroadcast,
  tabVisible,
  isMaximized
}: {
  tabId: string
  leaf: SplitLeafNode
  allLeaves: SplitLeafNode[]
  isFocused: boolean
  inBroadcast: boolean
  tabVisible: boolean
  isMaximized: boolean
}) {
  const showFiles = useSessionsStore((s) => s.panesBySession[leaf.sessionId]?.showFiles ?? true)
  const sessionEditor = useUiStore((s) => s.editorBySession[leaf.sessionId])
  const showInlineEditor = Boolean(sessionEditor?.open && (sessionEditor?.tabs.length ?? 0) > 0)

  const peerLeaf = useMemo(
    () => allLeaves.find((item) => item.paneId !== leaf.paneId && item.sessionId !== leaf.sessionId) ?? null,
    [allLeaves, leaf.paneId, leaf.sessionId]
  )
  const peerSession = useSessionsStore((s) => (peerLeaf ? s.sessionById[peerLeaf.sessionId] : undefined))

  const filesPanelRef = useRef<PanelImperativeHandle | null>(null)

  const fitThisPane = useCallback(() => {
    requestAnimationFrame(() => {
      fitSessionTerminals(leaf.sessionId)
    })
  }, [leaf.sessionId])

  useEffect(() => {
    const panel = filesPanelRef.current
    if (!panel) return
    if (showFiles && panel.isCollapsed()) {
      panel.resize('38%')
    } else if (!showFiles && !panel.isCollapsed()) {
      panel.collapse()
    }
    if (tabVisible) fitThisPane()
  }, [showFiles, tabVisible, fitThisPane])

  useEffect(() => {
    if (tabVisible) fitThisPane()
  }, [showInlineEditor, tabVisible, fitThisPane])

  const relayAction = useMemo<SftpRelayAction | undefined>(() => {
    if (!peerLeaf || !peerSession) return undefined
    const targetName = peerSession.hostName || peerSession.host || '对侧主机'
    return {
      label: `传至 ${targetName}`,
      contextLabel: `跨机直传到 ${targetName}`,
      disabled: peerSession.status !== 'connected',
      onRelay: (entry: SftpEntry) => {
        const targetDir = readPeerCurrentDir(peerLeaf.sessionId, peerSession.initialCwd)
        const dstPath = joinRemotePath(targetDir, entry.name)
        void backendApi
          .sftpRelayTransfer(leaf.sessionId, entry.path, peerLeaf.sessionId, dstPath)
          .then(() => {
            toast.success(`已发起跨机直传：${entry.name} → ${targetName}`)
            window.setTimeout(() => {
              window.dispatchEvent(
                new CustomEvent('arcssh:sftp-refresh', {
                  detail: { sessionId: peerLeaf.sessionId, targetDir }
                })
              )
            }, 600)
          })
          .catch((err) => {
            toast.error(err instanceof Error ? err.message : String(err))
          })
      }
    }
  }, [peerLeaf, peerSession, leaf.sessionId])

  const terminalSlot = (
    <TerminalPaneSlot
      paneId={leaf.paneId}
      sessionId={leaf.sessionId}
      shellId={leaf.shellId}
      visible={tabVisible}
      focused={tabVisible && isFocused}
      inBroadcast={inBroadcast}
      isMultiPane
      isMaximized={isMaximized}
    />
  )

  const terminalArea = showInlineEditor ? (
    <Group
      key={`pane-ed-${leaf.paneId}`}
      orientation="vertical"
      onLayoutChanged={fitThisPane}
      className="h-full w-full"
    >
      <Panel id={`pane-editor-${leaf.paneId}`} defaultSize="52%" minSize={140}>
        <Suspense fallback={null}>
          <LazyInlineFileEditorPane sessionId={leaf.sessionId} shellId={leaf.shellId} />
        </Suspense>
      </Panel>
      <Separator className="arc-split-handle-h" />
      <Panel id={`pane-term-${leaf.paneId}`} minSize={120}>
        {terminalSlot}
      </Panel>
    </Group>
  ) : (
    terminalSlot
  )

  return (
    <div
      data-multi-pane-id={leaf.paneId}
      data-multi-pane-session={leaf.sessionId}
      className="relative h-full w-full overflow-hidden"
      onMouseDown={() => {
        useSessionsStore.getState().focusPane(tabId, leaf.paneId)
      }}
    >
      <Group
        id={`leaf-split-${leaf.paneId}`}
        orientation="horizontal"
        onLayoutChanged={fitThisPane}
        className="h-full w-full"
      >
        <Panel
          id={`leaf-sftp-${leaf.paneId}`}
          panelRef={filesPanelRef}
          defaultSize={showFiles ? '38%' : 0}
          minSize={164}
          maxSize="65%"
          collapsible
          collapsedSize={0}
          onResize={(size) => {
            if (size.asPercentage === 0 && showFiles) {
              useSessionsStore.getState().setPaneVisibility(leaf.sessionId, 'showFiles', false)
            }
          }}
        >
          <div className="h-full w-full border-r border-line-subtle">
            <SftpPane
              sessionId={leaf.sessionId}
              shellId={leaf.shellId}
              dockMode="left"
              visible={tabVisible && showFiles}
              relayAction={relayAction}
            />
          </div>
        </Panel>

        <Separator
          disabled={!showFiles}
          className={showFiles ? 'arc-split-handle-v' : 'w-0 overflow-hidden'}
        />

        <Panel id={`leaf-main-${leaf.paneId}`} minSize={180}>
          {terminalArea}
        </Panel>
      </Group>
    </div>
  )
})

const SplitNodeRenderer = memo(function SplitNodeRenderer({
  tabId,
  node,
  allLeaves,
  focusedPaneId,
  tabVisible,
  isMultiPane,
  isMobile,
  broadcastPaneIds
}: NodeRendererProps) {
  const handleLayoutChanged = useCallback(
    (layout: Layout, meta?: { isUserInteraction?: boolean }) => {
      if (node.type !== 'split') return
      if (meta?.isUserInteraction) {
        const nextSizes = node.children.map((child) => {
          const id = getNodePanelId(child)
          return typeof layout[id] === 'number' ? layout[id] : 100 / node.children.length
        })
        useSessionsStore.getState().updateSplitSizes(tabId, node.splitId, nextSizes)
      }

      const leaves = collectLeafPanes(node)
      const sessionIds = new Set(leaves.map((l) => l.sessionId))
      requestAnimationFrame(() => {
        for (const sid of sessionIds) {
          fitSessionTerminals(sid)
        }
      })
    },
    [tabId, node]
  )

  if (node.type === 'leaf') {
    const isFocused = focusedPaneId === node.paneId
    const inBroadcast = broadcastPaneIds.has(node.paneId)
    if (isMultiPane && !isMobile) {
      return (
        <MultiPaneLeafWorkspace
          tabId={tabId}
          leaf={node}
          allLeaves={allLeaves}
          isFocused={isFocused}
          inBroadcast={inBroadcast}
          tabVisible={tabVisible}
          isMaximized={false}
        />
      )
    }
    return (
      <div
        className="relative h-full w-full overflow-hidden"
        onMouseDown={() => {
          useSessionsStore.getState().focusPane(tabId, node.paneId)
        }}
      >
        <TerminalPaneSlot
          paneId={node.paneId}
          sessionId={node.sessionId}
          shellId={node.shellId}
          visible={tabVisible}
          focused={tabVisible && isFocused}
          inBroadcast={inBroadcast}
          isMultiPane={isMultiPane}
          isMaximized={false}
        />
      </div>
    )
  }

  const sizes = resolveInitialSizes(node.sizes, node.children.length)
  const isHorizontal = node.direction === 'horizontal'

  return (
    <Group
      id={node.splitId}
      orientation={node.direction}
      onLayoutChanged={handleLayoutChanged}
      className="h-full w-full"
    >
      {node.children.map((child, idx) => {
        const panelId = getNodePanelId(child)
        const defaultPct = sizes[idx] ?? 100 / node.children.length
        return (
          <Fragment key={panelId}>
            {idx > 0 && (
              <Separator
                className={isHorizontal ? 'arc-split-handle-v' : 'arc-split-handle-h'}
              />
            )}
            <Panel id={panelId} defaultSize={`${defaultPct}%`} minSize="12%">
              <SplitNodeRenderer
                tabId={tabId}
                node={child}
                allLeaves={allLeaves}
                focusedPaneId={focusedPaneId}
                tabVisible={tabVisible}
                isMultiPane={isMultiPane}
                isMobile={isMobile}
                broadcastPaneIds={broadcastPaneIds}
              />
            </Panel>
          </Fragment>
        )
      })}
    </Group>
  )
})

export const SplitPaneTree = memo(function SplitPaneTree({
  tabId,
  node,
  focusedPaneId,
  maximizedPaneId,
  tabVisible,
  isMultiPane,
  broadcastPaneIds
}: SplitPaneTreeProps) {
  const isMobile = useIsMobileViewport()
  const allLeaves = useMemo(() => collectLeafPanes(node), [node])

  useEffect(() => {
    if (!tabVisible) return
    const rafId = requestAnimationFrame(() => {
      fitTerminals(allLeaves.map((l) => l.shellId))
    })
    return () => cancelAnimationFrame(rafId)
  }, [tabVisible, maximizedPaneId, allLeaves])

  if (maximizedPaneId) {
    const maximizedLeaf = findLeafPane(node, maximizedPaneId)
    if (maximizedLeaf) {
      const inBroadcast = broadcastPaneIds.has(maximizedLeaf.paneId)
      if (isMultiPane && !isMobile) {
        return (
          <MultiPaneLeafWorkspace
            tabId={tabId}
            leaf={maximizedLeaf}
            allLeaves={allLeaves}
            isFocused
            inBroadcast={inBroadcast}
            tabVisible={tabVisible}
            isMaximized
          />
        )
      }
      return (
        <div
          className="relative h-full w-full overflow-hidden"
          onMouseDown={() => {
            useSessionsStore.getState().focusPane(tabId, maximizedLeaf.paneId)
          }}
        >
          <TerminalPaneSlot
            paneId={maximizedLeaf.paneId}
            sessionId={maximizedLeaf.sessionId}
            shellId={maximizedLeaf.shellId}
            visible={tabVisible}
            focused={tabVisible}
            inBroadcast={inBroadcast}
            isMultiPane={isMultiPane}
            isMaximized
          />
        </div>
      )
    }
  }

  return (
    <SplitNodeRenderer
      tabId={tabId}
      node={node}
      allLeaves={allLeaves}
      focusedPaneId={focusedPaneId}
      tabVisible={tabVisible}
      isMultiPane={isMultiPane}
      isMobile={isMobile}
      broadcastPaneIds={broadcastPaneIds}
    />
  )
})
