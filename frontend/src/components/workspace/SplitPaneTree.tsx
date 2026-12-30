import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { safePairMins } from '@/lib/useResizableDimension'
import { useHostsStore } from '@/stores/hostsStore'
import {
  collectLeafPanes,
  findLeafPane,
  useSessionsStore,
  type PaneDropSide,
  type SplitLeafNode,
  type SplitNode
} from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { SftpEntry } from '@/types/arcssh'
import { SftpPane, type SftpRelayAction } from '@/components/sftp/SftpPane'
import { PANE_DRAG_MIME } from '@/components/terminal/TerminalPane'
import { EditorSlot } from '@/components/sftp/EditorPortalHost'
import { TerminalPaneSlot } from '@/components/terminal/TerminalPortalHost'
import { cn } from '@/lib/utils'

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
function computeDropSide(rect: DOMRect, clientX: number, clientY: number): PaneDropSide {
  const rx = (clientX - rect.left) / Math.max(1, rect.width)
  const ry = (clientY - rect.top) / Math.max(1, rect.height)
  const distLeft = rx
  const distRight = 1 - rx
  const distTop = ry
  const distBottom = 1 - ry
  const minDist = Math.min(distLeft, distRight, distTop, distBottom)
  if (minDist === distLeft) return 'left'
  if (minDist === distRight) return 'right'
  if (minDist === distTop) return 'top'
  return 'bottom'
}

const DROP_SIDE_OVERLAY_CLASS: Record<PaneDropSide, string> = {
  left: 'inset-y-1 left-1 w-1/2',
  right: 'inset-y-1 right-1 w-1/2',
  top: 'inset-x-1 top-1 h-1/2',
  bottom: 'inset-x-1 bottom-1 h-1/2'
}

const DROP_SIDE_LABEL: Record<PaneDropSide, string> = {
  left: '停靠到左侧',
  right: '停靠到右侧',
  top: '停靠到上方',
  bottom: '停靠到下方'
}

const NARROW_PANE_WIDTH_PX = 680
const ULTRA_NARROW_PANE_WIDTH_PX = 480
const LEAF_SFTP_MIN_PX = 200
const LEAF_SFTP_WIDE_MIN_PX = 208
const LEAF_TERM_MIN_PX = 240
const LEAF_TERM_WIDE_MIN_PX = 280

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
  const showFilesPref = useSessionsStore((s) => s.panesBySession[leaf.sessionId]?.showFiles ?? true)
  const showFiles = showFilesPref
  const terminalMinHeight = useHostsStore((s) => s.prefs.terminalMinHeight) || 160
  const sessionEditor = useUiStore((s) => s.editorBySession[leaf.sessionId])
  const activeShell = useSessionsStore((s) => s.activeShellBySession[leaf.sessionId])
  const editorPane = allLeaves.find((item) => item.sessionId === leaf.sessionId && item.shellId === activeShell)
    ?? allLeaves.find((item) => item.sessionId === leaf.sessionId)
  const showInlineEditor = Boolean(sessionEditor?.open && sessionEditor.tabs.length &&
    (isMaximized || editorPane === leaf) && !(isFocused && sessionEditor.maximized))
  const [dropSide, setDropSide] = useState<PaneDropSide | null>(null)
  const paneContainerRef = useRef<HTMLDivElement | null>(null)
  const [paneWidth, setPaneWidth] = useState<number>(0)
  const [paneHeight, setPaneHeight] = useState<number>(0)
  const narrowAutoProtectedRef = useRef(false)

  useEffect(() => {
    const el = paneContainerRef.current
    if (!el) return
    const syncBounds = () => {
      if (el.clientWidth > 0) setPaneWidth(el.clientWidth)
      if (el.clientHeight > 0) setPaneHeight(el.clientHeight)
    }
    syncBounds()
    const ro = new ResizeObserver(syncBounds)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 窄窗格保护（<680px）：首次进入窄分屏且未收起文件栏时默认收起，避免终端被挤爆；用户可随时手动再展开
  useEffect(() => {
    if (paneWidth <= 0) return
    if (paneWidth >= NARROW_PANE_WIDTH_PX) {
      narrowAutoProtectedRef.current = false
      return
    }
    if (!narrowAutoProtectedRef.current && showFilesPref) {
      narrowAutoProtectedRef.current = true
      useSessionsStore.getState().setPaneVisibility(leaf.sessionId, 'showFiles', false)
    }
  }, [paneWidth, showFilesPref, leaf.sessionId])

  const isUltraNarrowPane = paneWidth > 0 && paneWidth < ULTRA_NARROW_PANE_WIDTH_PX
  const isNarrowPane = paneWidth > 0 && paneWidth < NARROW_PANE_WIDTH_PX
  const desiredLeafSftpMin = isNarrowPane ? LEAF_SFTP_MIN_PX : LEAF_SFTP_WIDE_MIN_PX
  const desiredLeafTermMin = isNarrowPane ? LEAF_TERM_MIN_PX : LEAF_TERM_WIDE_MIN_PX
  const [safeLeafSftpMinPx, safeLeafTermMinPx] =
    paneWidth > 0
      ? safePairMins(Math.max(200, paneWidth - 12), desiredLeafSftpMin, desiredLeafTermMin)
      : [LEAF_SFTP_MIN_PX, LEAF_TERM_MIN_PX]
  const sftpMinSize: number | string = paneWidth > 0 ? safeLeafSftpMinPx : '32%'
  const sftpMaxSize: string = isUltraNarrowPane ? '52%' : isNarrowPane ? '50%' : '58%'
  const sftpDefaultOpenSize: string = isNarrowPane ? '34%' : '36%'
  const termMinSize: number | string = paneWidth > 0 ? safeLeafTermMinPx : '42%'

  const desiredLeafEdMinH = 130
  const desiredLeafTermMinH = Math.max(120, Math.min(terminalMinHeight, 260))
  const [safeLeafEdMinH, safeLeafTermMinH] =
    paneHeight > 0
      ? safePairMins(Math.max(200, paneHeight - 12), desiredLeafEdMinH, desiredLeafTermMinH)
      : [desiredLeafEdMinH, desiredLeafTermMinH]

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
      panel.resize(sftpDefaultOpenSize)
    } else if (!showFiles && !panel.isCollapsed()) {
      panel.collapse()
    }
    if (tabVisible) fitThisPane()
  }, [showFiles, sftpDefaultOpenSize, tabVisible, fitThisPane])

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
      <Panel id={`pane-editor-${leaf.paneId}`} defaultSize="52%" minSize={safeLeafEdMinH}>
        <EditorSlot
          visible={tabVisible}
          sessionId={leaf.sessionId}
          shellId={leaf.shellId}
          onPaneFocus={() => useSessionsStore.getState().focusPane(tabId, leaf.paneId)}
        />
      </Panel>
      <Separator className="arc-split-handle-h" />
      <Panel id={`pane-term-${leaf.paneId}`} minSize={safeLeafTermMinH}>
        {terminalSlot}
      </Panel>
    </Group>
  ) : (
    terminalSlot
  )

  const handlePaneDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer.types).includes(PANE_DRAG_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const side = computeDropSide(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)
    setDropSide((prev) => (prev === side ? prev : side))
  }, [])

  const handlePaneDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDropSide(null)
    }
  }, [])

  const handlePaneDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!Array.from(e.dataTransfer.types).includes(PANE_DRAG_MIME)) return
      e.preventDefault()
      const side = computeDropSide(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)
      setDropSide(null)
      try {
        const payload = JSON.parse(e.dataTransfer.getData(PANE_DRAG_MIME)) as {
          tabId?: string
          paneId?: string
        }
        if (payload.tabId === tabId && payload.paneId && payload.paneId !== leaf.paneId) {
          useSessionsStore.getState().movePaneInTab(tabId, payload.paneId, leaf.paneId, side)
        }
      } catch {
        // 忽略非法拖拽载荷
      }
    },
    [tabId, leaf.paneId]
  )

  return (
    <div
      ref={paneContainerRef}
      data-multi-pane-id={leaf.paneId}
      data-multi-pane-session={leaf.sessionId}
      className="relative h-full w-full overflow-hidden"
      onMouseDown={() => {
        useSessionsStore.getState().focusPane(tabId, leaf.paneId)
      }}
      onDragOver={handlePaneDragOver}
      onDragLeave={handlePaneDragLeave}
      onDrop={handlePaneDrop}
    >
      {dropSide && (
        <div
          className={cn(
            'pointer-events-none absolute z-30 flex items-center justify-center rounded-lg border-2 border-primary bg-primary/15 backdrop-blur-[1px] transition-all duration-100',
            DROP_SIDE_OVERLAY_CLASS[dropSide]
          )}
        >
          <span className="rounded-md border border-line bg-surface-3/95 px-2.5 py-1 text-xs font-medium text-foreground shadow-sm">
            {DROP_SIDE_LABEL[dropSide]}
          </span>
        </div>
      )}
      <Group
        id={`leaf-split-${leaf.paneId}`}
        orientation="horizontal"
        onLayoutChanged={fitThisPane}
        className="h-full w-full"
      >
        <Panel
          id={`leaf-sftp-${leaf.paneId}`}
          panelRef={filesPanelRef}
          defaultSize={showFiles ? sftpDefaultOpenSize : 0}
          minSize={sftpMinSize}
          maxSize={sftpMaxSize}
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

        <Panel id={`leaf-main-${leaf.paneId}`} minSize={termMinSize}>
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
  const terminalMinHeight = useHostsStore((s) => s.prefs.terminalMinHeight) || 160
  const groupWrapRef = useRef<HTMLDivElement | null>(null)
  const [groupBounds, setGroupBounds] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  })

  useEffect(() => {
    if (node.type !== 'split') return
    const el = groupWrapRef.current
    if (!el) return
    const sync = () => {
      if (el.clientWidth > 0 || el.clientHeight > 0) {
        setGroupBounds({ width: el.clientWidth, height: el.clientHeight })
      }
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [node.type])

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
  const childCount = Math.max(1, node.children.length)
  const childMinSize: number | string = isHorizontal
    ? groupBounds.width > 0
      ? Math.max(150, Math.min(240, Math.floor((groupBounds.width - 12) / childCount)))
      : '15%'
    : groupBounds.height > 0
      ? Math.max(88, Math.min(terminalMinHeight, Math.floor((groupBounds.height - 12) / childCount)))
      : '15%'

  return (
    <div ref={groupWrapRef} className="h-full w-full min-h-0 min-w-0">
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
              <Panel id={panelId} defaultSize={`${defaultPct}%`} minSize={childMinSize}>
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
    </div>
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
