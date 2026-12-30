import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import {
  closeLocalTerminalBridge,
  deleteWorkspaceTemplateBridge,
  listLocalShellsBridge,
  listWorkspaceTemplatesBridge,
  loadSessionRestoreSnapshotBridge,
  openLocalTerminalBridge,
  saveSessionRestoreSnapshotBridge,
  saveWorkspaceTemplateBridge
} from '@/components/terminal/terminalBackendBridge'
import {
  deliverBroadcastInput,
  focusTerminal,
  getTerminal,
  probeTerminalIdleState,
  sendInputToTerminal,
  unregisterTerminal,
  writeLocalToTerminal,
  type BroadcastOutcome
} from '@/lib/terminalRegistry'
import { useHostsStore } from '@/stores/hostsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import type {
  HostSummary,
  LocalShellProfile,
  QuickConnectRequest,
  SessionInfo,
  SessionStatusEvent,
  ShellInfo,
  WorkspaceTemplate
} from '@/types/arcssh'

/** 单个工作区标签允许的最大分屏窗格数 */
export const MAX_PANES_PER_TAB = 6
/** 关闭标签后悔栈最大容量 */
export const MAX_CLOSED_TABS = 20
/** 新连接和重启恢复都只有前端占位编号，连接失败后仍沿用该编号。 */
const PENDING_SESSION_KIND = 'pending-sess'
export const PENDING_SESSION_PREFIX = `${PENDING_SESSION_KIND}-`
/** 错峰批量建连默认步长（毫秒） */
export const STAGGERED_CONNECT_INTERVAL_MS = 90
// 主机已连接但本地终端可能一直没有挂载，此时不会收到打开或关闭事件。
const SERVICE_TERMINAL_READY_TIMEOUT_MS = 10_000

export function isPendingSessionId(sessionId?: string | null): boolean {
  return Boolean(sessionId && sessionId.startsWith(PENDING_SESSION_PREFIX))
}

/**
 * 分屏方向：
 * - horizontal: 左右并排切分（沿水平轴排列子窗格）
 * - vertical: 上下堆叠切分（沿垂直轴排列子窗格）
 */
export type SplitDirection = 'horizontal' | 'vertical'
export type FocusDirection = 'up' | 'down' | 'left' | 'right'
export type PaneDropSide = 'left' | 'right' | 'top' | 'bottom'
export type WorkspaceViewMode = 'split' | 'focus'
export type ActiveView = 'hosts' | 'session' | 'services'
export type BroadcastMode = 'tab' | 'custom'
export type BroadcastInputMode = 'realtime' | 'line'

interface ContainerTarget {
  runtimeName: string
  containerId: string
  preferredShell: string
}

export interface SplitLeafNode {
  type: 'leaf'
  paneId: string
  sessionId: string
  shellId: string
  container?: ContainerTarget
}

export interface SplitBranchNode {
  type: 'split'
  splitId: string
  direction: SplitDirection
  children: SplitNode[]
  sizes?: number[]
}

export type SplitNode = SplitLeafNode | SplitBranchNode

export interface WorkspaceTab {
  tabId: string
  primarySessionId: string
  title?: string
  pinned?: boolean
  viewMode?: WorkspaceViewMode
  templateId?: string
  root: SplitNode
  focusedPaneId: string
  maximizedPaneId: string | null
}

/** 白名单序列化节点（严禁保存任何密码、私钥或临时 token） */
export type SerializedLayoutNode =
  | {
      type: 'leaf'
      hostId: string
      hostName: string
      host?: string
      port?: number
      username?: string
      isLocal?: boolean
      localShellId?: string
      lastCwd?: string
      container?: ContainerTarget
    }
  | {
      type: 'split'
      direction: SplitDirection
      sizes?: number[]
      children: SerializedLayoutNode[]
    }

export interface ClosedTabSnapshot {
  id: string
  title?: string
  pinned?: boolean
  viewMode?: WorkspaceViewMode
  layout: SerializedLayoutNode
  closedAt: number
}

export interface WorkspaceRestoreSnapshot {
  version: 1
  activeTabIndex: number
  tabs: Array<{
    title?: string
    pinned?: boolean
    viewMode?: WorkspaceViewMode
    layout: SerializedLayoutNode
  }>
  savedAt: number
}

export interface SessionPaneState {
  showFiles: boolean
  showMonitor: boolean
}

export interface BroadcastState {
  enabled: boolean
  /** 即使关闭和重开在同一次渲染内，也不能沿用上一次广播的内容。 */
  generation: number
  mode: BroadcastMode
  targetPaneIds: string[]
  inputMode: BroadcastInputMode
}

export interface BroadcastTarget {
  paneId: string
  sessionId: string
  shellId: string
  hostName: string
  key: string
  isProduction: boolean
  connected: boolean
}

export interface BroadcastScope {
  tabId: string
  broadcast: BroadcastState
  targets: readonly BroadcastTarget[]
}

export type BroadcastReport = ReadonlyMap<string, BroadcastOutcome>

// 重连和更换主机会保留窗格编号，不能沿用上一个终端的生产确认。
const confirmedProduction = new Map<string, string>()

export function markBroadcastProdPanesConfirmed(targets: readonly BroadcastTarget[]) {
  for (const target of targets) confirmedProduction.set(target.paneId, target.key)
}

export function clearBroadcastProdConfirmations() {
  confirmedProduction.clear()
}

export function requiresBroadcastConfirmation(target: BroadcastTarget) {
  return target.isProduction && confirmedProduction.get(target.paneId) !== target.key
}

export function broadcastTarget(leaf: SplitLeafNode, session: SessionInfo | undefined, isProduction: boolean): BroadcastTarget {
  return {
    paneId: leaf.paneId,
    sessionId: leaf.sessionId,
    shellId: leaf.shellId,
    hostName: session?.hostName || session?.host || '未知主机',
    key: JSON.stringify([session?.hostId, leaf.sessionId, leaf.shellId || leaf.paneId]),
    isProduction,
    connected: session?.status === 'connected' && session.shells.some((shell) => shell.shellId === leaf.shellId)
  }
}

/** 同一终端可能同时展示在多个窗格，选中任意一个都只投递一次。 */
export function uniqueBroadcastTargets<T extends BroadcastTarget>(targets: readonly T[]): T[] {
  const seen = new Set<string>()
  return targets.filter((target) => {
    if (seen.has(target.key)) return false
    seen.add(target.key)
    return true
  })
}

export function broadcastRecipients(
  targets: readonly BroadcastTarget[],
  previous?: BroadcastReport
) {
  if (!previous) return targets
  const pending = targets.filter((target) => previous.get(target.key) === 'unavailable')
  if (pending.length) return pending
  const unknown = targets.filter((target) => previous.get(target.key) === 'unknown')
  return unknown.length ? unknown : targets.filter((target) => !previous.has(target.key))
}

export interface TargetDirNav {
  path: string
  nonce: number
}

export interface ConnectHostOptions {
  openFiles?: boolean
  openMonitor?: boolean
  cols?: number
  rows?: number
  /** 为 true 时若该主机已有活跃会话（connected/connecting），直接切换聚焦而不重复建连 */
  reuseExisting?: boolean
  /** 为 true（默认）时点击连接立即创建连接中占位标签并切入工作区 */
  immediateNavigate?: boolean
  /** 为 true 时仅创建或复用后台会话与标签，不切出当前所在视图 */
  stayInCurrentView?: boolean
}

export interface SplitPaneTarget {
  sessionId?: string
  shellId?: string
  hostId?: string
  cols?: number
  rows?: number
}

let idSeq = 1
let dirNavNonce = 1
let unsubEvents: Array<() => void> = []

function nextId(prefix: string): string {
  idSeq += 1
  return `${prefix}-${Date.now().toString(36)}-${idSeq}`
}

// ============================================================================
// 自由递归二叉窗格树纯函数集合（导出供分屏渲染层复用）
// ============================================================================

export function collectLeafPanes(node: SplitNode): SplitLeafNode[] {
  if (node.type === 'leaf') return [node]
  const out: SplitLeafNode[] = []
  for (const child of node.children) {
    out.push(...collectLeafPanes(child))
  }
  return out
}

// 同一份不可变布局只遍历一次，避免每个挂载中的终端反复扫描所有标签。
const reconnectOwners = new WeakMap<WorkspaceTab[], {
  first: Map<string, string>
  focused: Map<string, SplitLeafNode>
}>()

export function isReconnectOwner(
  { tabs, activeTabId }: Pick<SessionsState, 'tabs' | 'activeTabId'>,
  sessionId: string,
  paneId?: string
): boolean {
  if (!paneId) return true
  let index = reconnectOwners.get(tabs)
  if (!index) {
    index = { first: new Map(), focused: new Map() }
    for (const tab of tabs) {
      for (const leaf of collectLeafPanes(tab.root)) {
        if (!index.first.has(leaf.sessionId)) index.first.set(leaf.sessionId, leaf.paneId)
        if (tab.focusedPaneId === leaf.paneId) index.focused.set(tab.tabId, leaf)
      }
    }
    reconnectOwners.set(tabs, index)
  }
  const focused = activeTabId && index.focused.get(activeTabId)
  const owner = focused && focused.sessionId === sessionId ? focused.paneId : index.first.get(sessionId)
  return !owner || owner === paneId
}

export function countLeafPanes(node: SplitNode): number {
  if (node.type === 'leaf') return 1
  let total = 0
  for (const child of node.children) total += countLeafPanes(child)
  return total
}

export function findLeafPane(node: SplitNode, paneId: string): SplitLeafNode | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? node : null
  }
  for (const child of node.children) {
    const hit = findLeafPane(child, paneId)
    if (hit) return hit
  }
  return null
}

function splitLeafInTree(
  node: SplitNode,
  targetPaneId: string,
  direction: SplitDirection,
  newLeaf: SplitLeafNode,
  insertBefore = false
): SplitNode {
  if (node.type === 'leaf') {
    if (node.paneId !== targetPaneId) return node
    return {
      type: 'split',
      splitId: nextId('split'),
      direction,
      children: insertBefore ? [newLeaf, node] : [node, newLeaf],
      sizes: [50, 50]
    }
  }
  let changed = false
  const nextChildren = node.children.map((child) => {
    const updated = splitLeafInTree(child, targetPaneId, direction, newLeaf, insertBefore)
    if (updated !== child) changed = true
    return updated
  })
  return changed ? { ...node, children: nextChildren } : node
}

/**
 * 原地重组分屏树：将 sourcePaneId 摘除并折叠空分支后，插入到 targetPaneId 指定四边。
 * 保持源叶子 paneId / sessionId / shellId 稳定不变，配合 TerminalPortalHost 实现零重连重组。
 */
export function moveLeafInTree(
  root: SplitNode,
  sourcePaneId: string,
  targetPaneId: string,
  side: PaneDropSide
): SplitNode {
  if (!sourcePaneId || !targetPaneId || sourcePaneId === targetPaneId) return root
  const sourceLeaf = findLeafPane(root, sourcePaneId)
  const targetLeaf = findLeafPane(root, targetPaneId)
  if (!sourceLeaf || !targetLeaf) return root
  const pruned = removeLeafFromTree(root, sourcePaneId)
  if (!pruned) return root
  const direction: SplitDirection = side === 'left' || side === 'right' ? 'horizontal' : 'vertical'
  const insertBefore = side === 'left' || side === 'top'
  return splitLeafInTree(pruned, targetPaneId, direction, sourceLeaf, insertBefore)
}

/**
 * 将多窗格标签内的单个窗格无损剥离为独立标签页（保留原 paneId / sessionId / shellId，零重连）。
 */
export function detachLeafToTab(
  tabs: WorkspaceTab[],
  tabId: string,
  paneId: string
): { tabs: WorkspaceTab[]; detachedTabId: string | null } {
  const tabIdx = tabs.findIndex((t) => t.tabId === tabId)
  if (tabIdx < 0) return { tabs, detachedTabId: null }
  const tab = tabs[tabIdx]
  const leaves = collectLeafPanes(tab.root)
  if (leaves.length <= 1) return { tabs, detachedTabId: null }
  const movingLeaf = leaves.find((l) => l.paneId === paneId)
  if (!movingLeaf) return { tabs, detachedTabId: null }

  const remainingRoot = removeLeafFromTree(tab.root, paneId)
  if (!remainingRoot) return { tabs, detachedTabId: null }
  const remainingLeaves = collectLeafPanes(remainingRoot)
  const updatedSourceTab: WorkspaceTab = {
    ...tab,
    root: remainingRoot,
    primarySessionId: remainingLeaves.some((l) => l.sessionId === tab.primarySessionId)
      ? tab.primarySessionId
      : remainingLeaves[0].sessionId,
    focusedPaneId:
      tab.focusedPaneId === paneId ? remainingLeaves[0].paneId : tab.focusedPaneId,
    maximizedPaneId: tab.maximizedPaneId === paneId ? null : tab.maximizedPaneId
  }

  const detachedTab: WorkspaceTab = {
    tabId: nextId('tab'),
    primarySessionId: movingLeaf.sessionId,
    pinned: false,
    viewMode: 'split',
    root: movingLeaf,
    focusedPaneId: movingLeaf.paneId,
    maximizedPaneId: null
  }

  const nextTabs = [...tabs]
  nextTabs[tabIdx] = updatedSourceTab
  nextTabs.splice(tabIdx + 1, 0, detachedTab)
  return { tabs: nextTabs, detachedTabId: detachedTab.tabId }
}

function serializeSplitNode(
  node: SplitNode,
  sessionById: Record<string, SessionInfo>,
  cwdByShell: Record<string, string>
): SerializedLayoutNode | null {
  if (node.type === 'leaf') {
    const sess = sessionById[node.sessionId]
    if (!sess) return null
    if (!sess.isLocal && !sess.hostId) return null
    const shellObj = node.shellId ? sess.shells?.find((sh) => sh.shellId === node.shellId) : undefined
    const trackedCwd =
      (node.shellId ? cwdByShell[makeShellCwdKey(node.sessionId, node.shellId)] : '') ||
      resolveShellSeedCwd(sess, shellObj)
    return {
      type: 'leaf',
      hostId: sess.hostId,
      hostName: sess.hostName || sess.host || '终端',
      host: sess.host,
      port: sess.port,
      username: sess.username,
      isLocal: Boolean(sess.isLocal),
      localShellId: sess.isLocal ? sess.hostId.replace(/^local:/, '') : undefined,
      lastCwd: node.container ? undefined : trackedCwd || undefined,
      container: node.container && {
        runtimeName: node.container.runtimeName,
        containerId: node.container.containerId,
        preferredShell: node.container.preferredShell
      }
    }
  }
  const children: SerializedLayoutNode[] = []
  const sizes: number[] = []
  for (let i = 0; i < node.children.length; i += 1) {
    const ser = serializeSplitNode(node.children[i], sessionById, cwdByShell)
    if (ser) {
      children.push(ser)
      if (node.sizes && typeof node.sizes[i] === 'number') {
        sizes.push(node.sizes[i])
      }
    }
  }
  if (children.length === 0) return null
  if (children.length === 1) return children[0]
  return {
    type: 'split',
    direction: node.direction,
    sizes: sizes.length === children.length ? normalizeSizes(sizes, children.length) : undefined,
    children
  }
}

function collectSerializedLeaves(
  node: SerializedLayoutNode,
  out: Array<SerializedLeaf> = []
): Array<SerializedLeaf> {
  if (node.type === 'leaf') {
    out.push(node)
    return out
  }
  for (const child of node.children) collectSerializedLeaves(child, out)
  return out
}

type SerializedLeaf = Extract<SerializedLayoutNode, { type: 'leaf' }>

// 未知运行时在后端会被当作 docker。损坏的定位信息不能降级到另一种运行时或主机。
function validRestoreTarget(leaf: SerializedLeaf): boolean {
  const c = leaf.container
  return c === undefined || Boolean(!leaf.isLocal && c &&
    ['docker', 'podman', 'nerdctl'].includes(c.runtimeName) &&
    typeof c.containerId === 'string' && /^[\w.-]{1,128}$/.test(c.containerId) &&
    typeof c.preferredShell === 'string' && /^[\w./+:-]{0,64}$/.test(c.preferredShell))
}

function openContainer(sessionId: string, target: ContainerTarget, cols: number, rows: number) {
  return backendApi.openContainerShell(
    sessionId, target.runtimeName, target.containerId, target.preferredShell, cols, rows
  )
}

// 恢复每个叶子时，后端先建立独立主机会话。容器未成功打开前不能把主终端交给窗格。
async function attachContainer(session: SessionInfo, target?: ContainerTarget, cols = 100, rows = 30) {
  if (!target) return session
  try {
    const shell = await openContainer(session.sessionId, target, cols, rows)
    return { ...session, shells: [...session.shells, shell] }
  } catch (err) {
    await backendApi.closeSession(session.sessionId)
    throw err
  }
}

function restoredShellId(session: SessionInfo, container?: ContainerTarget) {
  const shell = container ? session.shells.at(-1) : session.shells[0]
  return shell?.shellId ?? ''
}

function hydrateLayout(
  node: SerializedLayoutNode,
  lookup: (leaf: SerializedLeaf) => SessionInfo | undefined
): SplitNode | null {
  if (node.type === 'leaf') {
    const session = lookup(node)
    if (!session) return null
    return {
      type: 'leaf',
      paneId: nextId('pane'),
      sessionId: session.sessionId,
      shellId: restoredShellId(session, node.container),
      ...(node.container && { container: node.container })
    }
  }
  const children: SplitNode[] = []
  const sizes: number[] = []
  for (const [i, child] of node.children.entries()) {
    const restored = hydrateLayout(child, lookup)
    if (!restored) continue
    children.push(restored)
    if (node.sizes) sizes.push(node.sizes[i])
  }
  if (children.length < 2) return children[0] ?? null
  return {
    type: 'split',
    splitId: nextId('split'),
    direction: node.direction,
    sizes: sizes.length ? normalizeSizes(sizes, children.length) : undefined,
    children
  }
}

function unopenedLayout(
  node: SerializedLayoutNode,
  opened: Map<SerializedLeaf, SessionInfo>
): SerializedLayoutNode | null {
  if (node.type === 'leaf') return opened.has(node) ? null : node
  const children: SerializedLayoutNode[] = []
  const sizes: number[] = []
  for (const [i, child] of node.children.entries()) {
    const remaining = unopenedLayout(child, opened)
    if (!remaining) continue
    children.push(remaining)
    if (node.sizes) sizes.push(node.sizes[i])
  }
  if (children.length < 2) return children[0] ?? null
  return { ...node, children, sizes: sizes.length ? normalizeSizes(sizes, children.length) : undefined }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

let snapshotPersistTimer: ReturnType<typeof setTimeout> | null = null

function normalizeSizes(sizes: number[] | undefined, count: number): number[] {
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

function removeLeafFromTree(node: SplitNode, targetPaneId: string): SplitNode | null {
  if (node.type === 'leaf') {
    return node.paneId === targetPaneId ? null : node
  }

  const nextChildren: SplitNode[] = []
  const nextSizes: number[] = []
  let changed = false

  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]
    const updated = removeLeafFromTree(child, targetPaneId)
    if (updated !== child) changed = true
    if (updated !== null) {
      nextChildren.push(updated)
      if (node.sizes && typeof node.sizes[i] === 'number') {
        nextSizes.push(node.sizes[i])
      }
    }
  }

  if (!changed) return node
  if (nextChildren.length === 0) return null
  if (nextChildren.length === 1) return nextChildren[0]

  return {
    ...node,
    children: nextChildren,
    sizes: nextSizes.length === nextChildren.length ? normalizeSizes(nextSizes, nextChildren.length) : undefined
  }
}

function removeLeavesByPredicate(
  node: SplitNode,
  shouldRemove: (leaf: SplitLeafNode) => boolean
): SplitNode | null {
  if (node.type === 'leaf') {
    return shouldRemove(node) ? null : node
  }
  const nextChildren: SplitNode[] = []
  const nextSizes: number[] = []
  let changed = false

  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]
    const updated = removeLeavesByPredicate(child, shouldRemove)
    if (updated !== child) changed = true
    if (updated !== null) {
      nextChildren.push(updated)
      if (node.sizes && typeof node.sizes[i] === 'number') {
        nextSizes.push(node.sizes[i])
      }
    }
  }

  if (!changed) return node
  if (nextChildren.length === 0) return null
  if (nextChildren.length === 1) return nextChildren[0]
  return {
    ...node,
    children: nextChildren,
    sizes: nextSizes.length === nextChildren.length ? normalizeSizes(nextSizes, nextChildren.length) : undefined
  }
}

function mapLeavesInTree(
  node: SplitNode,
  mapper: (leaf: SplitLeafNode) => SplitLeafNode
): SplitNode {
  if (node.type === 'leaf') return mapper(node)
  let changed = false
  const nextChildren = node.children.map((child) => {
    const updated = mapLeavesInTree(child, mapper)
    if (updated !== child) changed = true
    return updated
  })
  return changed ? { ...node, children: nextChildren } : node
}

function updateSplitSizesInTree(
  node: SplitNode,
  splitId: string,
  sizes: number[]
): SplitNode {
  if (node.type === 'leaf') return node
  if (node.splitId === splitId) {
    if (sizes.length !== node.children.length) return node
    return { ...node, sizes: normalizeSizes(sizes, node.children.length) }
  }
  let changed = false
  const nextChildren = node.children.map((child) => {
    const updated = updateSplitSizesInTree(child, splitId, sizes)
    if (updated !== child) changed = true
    return updated
  })
  return changed ? { ...node, children: nextChildren } : node
}

interface PaneRect {
  leaf: SplitLeafNode
  x0: number
  y0: number
  x1: number
  y1: number
}

function computePaneRects(
  node: SplitNode,
  x0 = 0,
  y0 = 0,
  x1 = 100,
  y1 = 100,
  out: PaneRect[] = []
): PaneRect[] {
  if (node.type === 'leaf') {
    out.push({ leaf: node, x0, y0, x1, y1 })
    return out
  }
  const weights = normalizeSizes(node.sizes, node.children.length)
  let cursor = node.direction === 'horizontal' ? x0 : y0
  const span = node.direction === 'horizontal' ? x1 - x0 : y1 - y0

  for (let i = 0; i < node.children.length; i += 1) {
    const delta = (weights[i] / 100) * span
    if (node.direction === 'horizontal') {
      computePaneRects(node.children[i], cursor, y0, cursor + delta, y1, out)
    } else {
      computePaneRects(node.children[i], x0, cursor, x1, cursor + delta, out)
    }
    cursor += delta
  }
  return out
}

/**
 * 基于几何空间邻接关系查找指定方向上最近的窗格。
 */
export function findAdjacentPane(
  root: SplitNode,
  focusedPaneId: string,
  dir: FocusDirection
): SplitLeafNode | null {
  const rects = computePaneRects(root)
  const cur = rects.find((r) => r.leaf.paneId === focusedPaneId)
  if (!cur) return rects[0]?.leaf ?? null

  const curCx = (cur.x0 + cur.x1) / 2
  const curCy = (cur.y0 + cur.y1) / 2
  const eps = 0.5

  let best: { leaf: SplitLeafNode; score: number } | null = null

  for (const cand of rects) {
    if (cand.leaf.paneId === focusedPaneId) continue
    const candCx = (cand.x0 + cand.x1) / 2
    const candCy = (cand.y0 + cand.y1) / 2

    let primaryGap = 0
    let overlap = 0
    let secondaryDist = 0

    if (dir === 'left') {
      if (cand.x1 > cur.x0 + eps) continue
      primaryGap = Math.max(0, cur.x0 - cand.x1)
      overlap = Math.min(cur.y1, cand.y1) - Math.max(cur.y0, cand.y0)
      secondaryDist = Math.abs(curCy - candCy)
    } else if (dir === 'right') {
      if (cand.x0 < cur.x1 - eps) continue
      primaryGap = Math.max(0, cand.x0 - cur.x1)
      overlap = Math.min(cur.y1, cand.y1) - Math.max(cur.y0, cand.y0)
      secondaryDist = Math.abs(curCy - candCy)
    } else if (dir === 'up') {
      if (cand.y1 > cur.y0 + eps) continue
      primaryGap = Math.max(0, cur.y0 - cand.y1)
      overlap = Math.min(cur.x1, cand.x1) - Math.max(cur.x0, cand.x0)
      secondaryDist = Math.abs(curCx - candCx)
    } else {
      if (cand.y0 < cur.y1 - eps) continue
      primaryGap = Math.max(0, cand.y0 - cur.y1)
      overlap = Math.min(cur.x1, cand.x1) - Math.max(cur.x0, cand.x0)
      secondaryDist = Math.abs(curCx - candCx)
    }

    // 优先选择有轴向投影重叠且紧邻边界的窗格
    const overlapPenalty = overlap > eps ? 0 : 1000
    const score = overlapPenalty + primaryGap * 10 + secondaryDist
    if (!best || score < best.score) {
      best = { leaf: cand.leaf, score }
    }
  }

  return best?.leaf ?? null
}

function buildSessionIndex(sessions: SessionInfo[]): Record<string, SessionInfo> {
  const map: Record<string, SessionInfo> = {}
  for (const item of sessions) map[item.sessionId] = item
  return map
}

/**
 * 解析会话或指定子终端的初始工作目录：
 * - 若传入具体 shell，优先取该 shell 自身的 `cwd`，为空再退回到 `info.initialCwd`（防止多 shell 互相串用）；
 * - 若未传入具体 shell，优先取 `info.shells?.[0]?.cwd || info.initialCwd`。
 */
export function resolveShellSeedCwd(info: SessionInfo, shell?: ShellInfo): string {
  const explicit = shell?.cwd?.trim()
  if (explicit) return explicit
  if (!shell) {
    const primaryCwd = info.shells?.[0]?.cwd?.trim()
    if (primaryCwd) return primaryCwd
  }
  return info.initialCwd?.trim() || ''
}

/**
 * 为单个 shell 填充初始工作目录；若同一 (sessionId, shellId) 已有非空追踪目录则绝不覆盖，
 * 避免刷新/同步会话快照把已通过实时事件推进的真实目录冲回初始目录。
 */
export function syncSingleShellCwd(
  sessionId: string,
  shell: ShellInfo | undefined,
  fallbackCwd?: string
): void {
  if (!sessionId || !shell?.shellId) return
  const telemetry = useTelemetryStore.getState()
  const key = makeShellCwdKey(sessionId, shell.shellId)
  const existing = telemetry.cwdByShell[key]
  if (existing && existing.trim()) return

  const seedCwd = (shell.cwd || fallbackCwd || '').trim()
  if (seedCwd) {
    telemetry.setShellCwd(sessionId, shell.shellId, seedCwd)
  }
}

/**
 * 按会话快照初始化各子终端目录：优先使用各 shell 自身的 `cwd`（首个 shell 等价于 `info.shells?.[0]?.cwd || info.initialCwd`），
 * 仅在对应 shell 尚无非空目录记录时写入，不会覆盖已有更新目录。
 */
export function syncSessionShellCwds(info: SessionInfo): void {
  if (!info?.sessionId || !Array.isArray(info.shells) || info.shells.length === 0) return
  for (let i = 0; i < info.shells.length; i += 1) {
    const sh = info.shells[i]
    const fallback = i === 0 ? info.shells?.[0]?.cwd || info.initialCwd : info.initialCwd
    syncSingleShellCwd(info.sessionId, sh, fallback)
  }
}

function deriveTabSessionId(tab: WorkspaceTab | undefined): string | null {
  if (!tab) return null
  const focused = findLeafPane(tab.root, tab.focusedPaneId)
  return focused?.sessionId ?? tab.primarySessionId ?? null
}

function activeFocus(
  tabs: WorkspaceTab[],
  activeTabId: string | null,
  activeShellBySession: Record<string, string>
) {
  const tab = tabs.find((item) => item.tabId === activeTabId)
  const leaf = tab && findLeafPane(tab.root, tab.focusedPaneId)
  // 一个会话可以同时有主终端、容器和分屏，只有当前焦点窗格能决定输入目标。
  return {
    activeSessionId: leaf?.sessionId ?? tab?.primarySessionId ?? null,
    activeShellBySession:
      leaf && activeShellBySession[leaf.sessionId] !== leaf.shellId
        ? { ...activeShellBySession, [leaf.sessionId]: leaf.shellId }
        : activeShellBySession
  }
}

function collectReferencedSessionIds(tabs: WorkspaceTab[]): Set<string> {
  const used = new Set<string>()
  for (const tab of tabs) {
    for (const leaf of collectLeafPanes(tab.root)) {
      used.add(leaf.sessionId)
    }
  }
  return used
}

function diffOrphanSessions(
  candidateTabs: WorkspaceTab[],
  remainingTabs: WorkspaceTab[]
): string[] {
  const stillUsed = collectReferencedSessionIds(remainingTabs)
  const orphans = new Set<string>()
  for (const tab of candidateTabs) {
    for (const leaf of collectLeafPanes(tab.root)) {
      if (leaf.sessionId && !stillUsed.has(leaf.sessionId)) {
        orphans.add(leaf.sessionId)
      }
    }
  }
  return Array.from(orphans)
}

/** 计算关闭单个标签后将被彻底销毁的孤儿会话 ID 列表 */
export function getSessionsClosedByTab(
  tabs: WorkspaceTab[],
  tabId: string,
  force = false
): string[] {
  const target = tabs.find((t) => t.tabId === tabId)
  if (!target || (target.pinned && !force)) return []
  return diffOrphanSessions([target], tabs.filter((t) => t.tabId !== tabId))
}

/** 计算「关闭其他标签」后将被彻底销毁的孤儿会话 ID 列表 */
export function getSessionsClosedByOtherTabs(tabs: WorkspaceTab[], keepTabId: string): string[] {
  if (!tabs.some((t) => t.tabId === keepTabId)) return []
  const removed = tabs.filter((t) => t.tabId !== keepTabId && !t.pinned)
  if (removed.length === 0) return []
  const remaining = tabs.filter((t) => t.tabId === keepTabId || t.pinned)
  return diffOrphanSessions(removed, remaining)
}

/** 计算「关闭右侧标签」后将被彻底销毁的孤儿会话 ID 列表 */
export function getSessionsClosedByTabsToRight(tabs: WorkspaceTab[], fromTabId: string): string[] {
  const idx = tabs.findIndex((t) => t.tabId === fromTabId)
  if (idx < 0 || idx >= tabs.length - 1) return []
  const removed = tabs.slice(idx + 1).filter((t) => !t.pinned)
  if (removed.length === 0) return []
  const removedIds = new Set(removed.map((t) => t.tabId))
  const remaining = tabs.filter((t) => !removedIds.has(t.tabId))
  return diffOrphanSessions(removed, remaining)
}

/** 计算关闭单个窗格后将被彻底销毁的孤儿会话 ID 列表 */
export function getSessionsClosedByPane(
  tabs: WorkspaceTab[],
  tabId: string,
  paneId: string
): string[] {
  const tab = tabs.find((t) => t.tabId === tabId)
  if (!tab) return []
  const leaves = collectLeafPanes(tab.root)
  if (leaves.length <= 1) {
    return getSessionsClosedByTab(tabs, tabId)
  }
  const closingLeaf = leaves.find((l) => l.paneId === paneId)
  if (!closingLeaf) return []
  const stillUsed = new Set<string>()
  for (const t of tabs) {
    for (const l of collectLeafPanes(t.root)) {
      if (t.tabId === tabId && l.paneId === paneId) continue
      stillUsed.add(l.sessionId)
    }
  }
  return stillUsed.has(closingLeaf.sessionId) ? [] : [closingLeaf.sessionId]
}

function collectReferencedShellIds(tabs: WorkspaceTab[]): Set<string> {
  const used = new Set<string>()
  for (const tab of tabs) {
    for (const leaf of collectLeafPanes(tab.root)) {
      used.add(leaf.shellId)
    }
  }
  return used
}

function collectAllPaneIds(tabs: WorkspaceTab[]): Set<string> {
  const ids = new Set<string>()
  for (const tab of tabs) {
    for (const leaf of collectLeafPanes(tab.root)) {
      ids.add(leaf.paneId)
    }
  }
  return ids
}

function createSingleLeafTab(
  sessionId: string, shellId: string, title?: string, container?: ContainerTarget
): WorkspaceTab {
  const paneId = nextId('pane')
  return {
    tabId: nextId('tab'),
    primarySessionId: sessionId,
    title,
    pinned: false,
    root: {
      type: 'leaf',
      paneId,
      sessionId,
      shellId,
      ...(container && { container })
    },
    focusedPaneId: paneId,
    maximizedPaneId: null
  }
}

export function sendCommandToShell(shellId: string, command: string): boolean {
  return sendInputToTerminal(shellId, command)
}

export interface SessionsState {
  sessions: SessionInfo[]
  sessionById: Record<string, SessionInfo>
  tabs: WorkspaceTab[]
  activeTabId: string | null
  activeView: ActiveView
  activeSessionId: string | null
  activeShellBySession: Record<string, string>
  panesBySession: Record<string, SessionPaneState>
  broadcast: BroadcastState
  targetDirBySession: Record<string, TargetDirNav>
  pendingCmdByShell: Record<string, string>
  closedTabsStack: ClosedTabSnapshot[]
  workspaceTemplates: WorkspaceTemplate[]
  localShells: LocalShellProfile[]

  initEvents: () => void
  disposeEvents: () => void
  syncSessionSnapshot: (info: SessionInfo) => void

  loadLocalShells: () => Promise<LocalShellProfile[]>
  openLocalTerminal: (
    profileId?: string,
    cwd?: string,
    cols?: number,
    rows?: number,
    initialCommand?: string
  ) => Promise<SessionInfo>
  connectHostsStaggered: (hostIds: string[], options: ConnectHostOptions) => Promise<Map<string, unknown>>

  connectHost: (
    hostId: string,
    openFilesOrOptions?: boolean | ConnectHostOptions,
    openMonitor?: boolean
  ) => Promise<SessionInfo>
  connectQuickHost: (
    req: QuickConnectRequest,
    options?: { openFiles?: boolean; openMonitor?: boolean }
  ) => Promise<SessionInfo>
  duplicateSession: (sessionId: string, cols?: number, rows?: number) => Promise<SessionInfo>
  reconnectSession: (sessionId: string, cols?: number, rows?: number) => Promise<SessionInfo>
  openSessionAtPath: (hostId: string, workDir?: string, autoCommand?: string) => Promise<string>
  consumePendingShellCommand: (shellId: string) => string | null
  flushPendingShellCommands: (shellId: string, send: (command: string) => boolean) => void
  cancelPendingServiceCommand: (shellId: string) => void

  openExtraShell: (sessionId: string, cols?: number, rows?: number, container?: ContainerTarget) => Promise<ShellInfo>
  reopenPaneShell: (paneId: string, cols?: number, rows?: number) => Promise<void>
  openContainerShellTab: (
    sessionId: string,
    runtimeName: string,
    containerId: string,
    containerName?: string,
    preferredShell?: string,
    cols?: number,
    rows?: number
  ) => Promise<ShellInfo>
  closeShell: (sessionId: string, shellId: string) => Promise<void>
  setActiveShell: (sessionId: string, shellId: string) => void
  closeSession: (sessionId: string) => Promise<void>

  switchToTab: (tabId: string) => void
  switchToSession: (sessionId: string) => void
  switchToHosts: () => void
  switchToServices: () => void

  reorderTabs: (fromIdx: number, toIdx: number) => void
  togglePinTab: (tabId: string) => void
  renameTab: (tabId: string, title: string) => void
  closeTab: (tabId: string, options?: { force?: boolean }) => Promise<boolean>
  closeOtherTabs: (tabId: string) => Promise<void>
  closeTabsToRight: (tabId: string) => Promise<void>

  splitPane: (
    tabId: string,
    paneId: string,
    direction: SplitDirection,
    target?: SplitPaneTarget
  ) => Promise<string>
  closePane: (tabId: string, paneId: string) => Promise<void>
  focusPane: (tabId: string, paneId: string) => void
  focusPaneDirection: (tabId: string, dir: FocusDirection) => string | null
  toggleMaximizePane: (tabId: string, paneId: string) => void
  replacePaneSession: (tabId: string, paneId: string, sessionId: string, shellId: string) => void
  updateSplitSizes: (tabId: string, splitId: string, sizes: number[]) => void
  movePaneInTab: (
    tabId: string,
    sourcePaneId: string,
    targetPaneId: string,
    side: PaneDropSide
  ) => boolean
  detachPaneToTab: (tabId: string, paneId: string) => string | null
  setTabViewMode: (tabId: string, viewMode: WorkspaceViewMode) => void
  toggleTabViewMode: (tabId: string) => void

  reopenLastClosedTab: () => Promise<boolean>
  persistWorkspaceSnapshot: () => Promise<void>
  restoreWorkspaceSnapshot: () => Promise<number>
  loadWorkspaceTemplates: () => Promise<WorkspaceTemplate[]>
  saveCurrentTabAsTemplate: (tabId: string, name: string) => Promise<WorkspaceTemplate>
  deleteWorkspaceTemplate: (templateId: string) => Promise<void>
  openWorkspaceTemplate: (templateId: string) => Promise<void>

  toggleBroadcast: () => void
  setBroadcastEnabled: (enabled: boolean) => void
  setBroadcastMode: (mode: BroadcastMode) => void
  toggleBroadcastTarget: (paneId: string) => void
  setBroadcastTargets: (paneIds: string[]) => void
  setBroadcastInputMode: (inputMode: BroadcastInputMode) => void
  sendBroadcastInput: (data: string, sourceShellId: string) => number
  focusedCommandPane: () => SplitLeafNode | null
  isCommandTargetOpen: (sessionId: string, shellId: string) => boolean
  sendBroadcastLine: (data: string, scope: BroadcastScope, previous?: BroadcastReport, confirmed?: boolean) => BroadcastReport | null

  togglePane: (sessionId: string, pane: 'showFiles' | 'showMonitor') => void
  setPaneVisibility: (sessionId: string, pane: 'showFiles' | 'showMonitor', visible: boolean) => void
}

export const useSessionsStore = create<SessionsState>((set, get, store) => {
  const openingSessions = new Map<string, Promise<SessionInfo>>()
  // 关闭请求返回前，会话快照和终端句柄可能仍然显示为已连接。
  const closingSessions = new Set<string>()
  const closingShells = new Set<string>()
  // 自动重连、状态栏和窗格操作共用一次完整重连，包括分屏和容器的重新绑定。
  const shareReconnect = (run: SessionsState['reconnectSession']): SessionsState['reconnectSession'] =>
    (sessionId, cols, rows) => {
      const opening = openingSessions.get(sessionId)
      if (opening) return opening
      const result = run(sessionId, cols, rows).finally(() => openingSessions.delete(sessionId))
      openingSessions.set(sessionId, result)
      return result
    }
  // 连续按键期间复用收件人，终端通道和关闭状态仍在每次投递前读取。
  let cachedTargets: {
    tabs: WorkspaceTab[]
    sessions: SessionsState['sessionById']
    hosts: HostSummary[]
    tabId: string | null
    broadcast: BroadcastState
    targets: BroadcastTarget[]
  } | undefined
  const currentBroadcastTargets = (s: SessionsState) => {
    const { tabs, activeTabId: tabId, broadcast, sessionById: sessions } = s
    const hosts = useHostsStore.getState().hosts
    if (cachedTargets && cachedTargets.tabs === tabs && cachedTargets.sessions === sessions &&
        cachedTargets.hosts === hosts && cachedTargets.tabId === tabId && cachedTargets.broadcast === broadcast) {
      return cachedTargets.targets
    }
    const prod = new Set(hosts.filter((host) => host.isProduction).map((host) => host.id))
    const allowed = broadcast.mode === 'custom' ? new Set(broadcast.targetPaneIds) : null
    const selected: BroadcastTarget[] = []
    for (const tab of tabs) {
      if (!allowed && tab.tabId !== tabId) continue
      for (const leaf of collectLeafPanes(tab.root)) {
        if (allowed && !allowed.has(leaf.paneId)) continue
        const session = sessions[leaf.sessionId]
        selected.push(broadcastTarget(leaf, session, prod.has(session?.hostId)))
      }
    }
    const targets = uniqueBroadcastTargets(selected)
    cachedTargets = { tabs, sessions, hosts, tabId, broadcast, targets }
    return targets
  }
  const canBroadcast = (target: BroadcastTarget) =>
    target.connected && !closingSessions.has(target.sessionId) && !closingShells.has(target.shellId)
  const endBroadcast = () => {
    clearBroadcastProdConfirmations()
    cachedTargets = undefined
  }
  const pruneBroadcast = (broadcast: BroadcastState, tabs: WorkspaceTab[], valid: Set<string>) => {
    if (!tabs.length) {
      endBroadcast()
      return { ...broadcast, enabled: false, targetPaneIds: [] }
    }
    return { ...broadcast, targetPaneIds: broadcast.targetPaneIds.filter((id) => valid.has(id)) }
  }
  // 容器与主机共享会话，不能用标签名或排列顺序区分它们。
  const containerShells = new Map<string, ContainerTarget>()
  const isHostShell = (session: SessionInfo, shellId: string) => {
    const owner = getTerminal(shellId)?.sessionId
    return Boolean(shellId) && !closingShells.has(shellId) && (!owner || owner === session.sessionId) &&
      !containerShells.has(shellId) && session.shells.some((shell) => shell.shellId === shellId)
  }
  let pendingService: {
    shellId: string
    deliver: (send: (command: string) => boolean) => void
    fail: (error: unknown) => void
  } | null = null

  const beginShellClose = (shellId: string) => {
    closingShells.add(shellId)
    if (pendingService?.shellId === shellId) pendingService.fail(new Error('终端正在关闭，命令未发送'))
  }

  const checkTerminalInput = (shellId: string) => {
    const probe = probeTerminalIdleState(shellId)
    if (probe.busy) throw new Error(probe.reasonZh)
  }

  const activeWorkspacePane = () => {
    const s = get()
    const view = useUiStore.getState().activeView
    if (
      s.activeView !== 'session' ||
      view === 'tunnels' || view === 'keychain' || view === 'logs' || view === 'sftp-dual'
    ) return null
    const tab = s.tabs.find((item) => item.tabId === s.activeTabId)
    return tab && findLeafPane(tab.root, tab.focusedPaneId)
  }

  const watchServiceSelection = (check: () => void) => {
    const unsubscribeSession = store.subscribe(check)
    const unsubscribeView = useUiStore.subscribe(check)
    return () => {
      unsubscribeSession()
      unsubscribeView()
    }
  }

  // 显式服务命令只等当前前台窗格的首次就绪，不进入可跨标签恢复的启动命令队列。
  const waitForServicePane = (leaf: SplitLeafNode, command: string) => new Promise<void>((resolve, reject) => {
    const tabId = get().activeTabId
    const { sessionId, shellId, paneId } = leaf
    const hostId = get().sessionById[sessionId].hostId
    const stillSelected = () => {
      const selected = activeWorkspacePane()
      const live = get().sessionById[sessionId]
      return get().activeTabId === tabId && selected?.paneId === paneId &&
        selected.sessionId === sessionId && selected.shellId === shellId &&
        live?.status === 'connected' && live.hostId === hostId &&
        isHostShell(live, shellId)
    }
    const cleanup = () => {
      clearTimeout(timeout)
      stopWatching()
      pendingService = null
    }
    const fail = (error: unknown) => {
      cleanup()
      reject(error)
    }
    const stopWatching = watchServiceSelection(() => {
      if (!stillSelected()) fail(new Error('目标终端已切换或断开，命令未发送'))
    })
    const timeout = setTimeout(
      () => fail(new Error('终端未就绪，命令未发送')),
      SERVICE_TERMINAL_READY_TIMEOUT_MS
    )
    pendingService = {
      shellId,
      fail,
      deliver: (send) => {
        if (!stillSelected()) return fail(new Error('目标终端已切换，命令未发送'))
        // 进入发送后只能以通道返回值为准，切换焦点不能把未知回执改写成“未发送”。
        cleanup()
        try {
          checkTerminalInput(shellId)
          if (send(command)) resolve()
          else reject(new Error('终端未就绪，命令未发送'))
        } catch (error) {
          reject(error)
        }
      }
    }
  })

  const releaseShell = (sessionId: string, shellId: string) => {
    containerShells.delete(shellId)
    unregisterTerminal(shellId)
    get().consumePendingShellCommand(shellId)
    useTelemetryStore.getState().removeShellCwd(sessionId, shellId)
  }

  const hasSessionPane = (sessionId: string) => {
    const state = get()
    return (
      Boolean(state.sessionById[sessionId]) &&
      state.tabs.some((tab) =>
        collectLeafPanes(tab.root).some((leaf) => leaf.sessionId === sessionId)
      )
    )
  }

  const cleanupRemovedPanes = async (removed: SplitLeafNode[]) => {
    const { tabs, sessionById } = get()
    const sessionsInUse = collectReferencedSessionIds(tabs)
    const shellsInUse = collectReferencedShellIds(tabs)
    const closeSessions = new Set<string>()
    const closeShells = new Map<string, string>()
    for (const { sessionId, shellId } of removed) {
      if (!sessionsInUse.has(sessionId)) {
        closeSessions.add(sessionId)
        continue
      }
      // 主终端由会话负责，即使只剩容器标签也不能提前关闭。
      const owner = sessionById[sessionId]
      if (shellId && !shellsInUse.has(shellId) && owner?.shells.some((sh, i) => i > 0 && sh.shellId === shellId)) {
        closeShells.set(shellId, sessionId)
      }
    }
    const results = await Promise.allSettled([
      ...Array.from(closeSessions, (sid) => get().closeSession(sid)),
      ...Array.from(closeShells, ([shellId, sid]) => get().closeShell(sid, shellId))
    ])
    const failures = results.filter((result) => result.status === 'rejected')
    if (failures.length === 1) throw failures[0].reason
    if (failures.length > 1) {
      throw new Error(failures.map(({ reason }) =>
        reason instanceof Error ? reason.message : String(reason)
      ).join('\n'))
    }
  }

  const closeTabs = async (removed: WorkspaceTab[], fallbackTabId: string | null) => {
    if (!removed.length) return
    const state = get()
    const cwdByShell = useTelemetryStore.getState().cwdByShell
    const removedIds = new Set(removed.map((tab) => tab.tabId))
    const tabs = state.tabs.filter((tab) => !removedIds.has(tab.tabId))
    const activeTabId = state.activeTabId && !removedIds.has(state.activeTabId)
      ? state.activeTabId
      : fallbackTabId
    const closed: ClosedTabSnapshot[] = []
    for (const tab of removed) {
      const layout = serializeSplitNode(tab.root, state.sessionById, cwdByShell)
      if (layout) {
        closed.unshift({
          id: nextId('closed'),
          title: tab.title,
          pinned: false,
          viewMode: tab.viewMode,
          layout,
          closedAt: Date.now()
        })
      }
    }
    const validPaneIds = collectAllPaneIds(tabs)
    set({
      tabs,
      activeTabId,
      ...activeFocus(tabs, activeTabId, state.activeShellBySession),
      activeView: !activeTabId && state.activeView === 'session' ? 'hosts' : state.activeView,
      closedTabsStack: [...closed, ...state.closedTabsStack].slice(0, MAX_CLOSED_TABS),
      broadcast: pruneBroadcast(state.broadcast, tabs, validPaneIds)
    })
    await cleanupRemovedPanes(removed.flatMap((tab) => collectLeafPanes(tab.root)))
  }

  const restoring = new Map<string, Promise<boolean>>()

  const restoreTab = async (snapshot: ClosedTabSnapshot) => {
    const leaves = collectSerializedLeaves(snapshot.layout)
    // 按原窗格关联成功的会话，同一主机也可能占用多个不同位置。
    const opened = new Map<SerializedLeaf, SessionInfo>()
    let failure: unknown
    for (const [i, leaf] of leaves.entries()) {
      if (i > 0) await sleepMs(STAGGERED_CONNECT_INTERVAL_MS)
      try {
        if (!validRestoreTarget(leaf)) throw new Error('容器定位信息无效')
        const session = leaf.isLocal
          ? await openLocalTerminalBridge(leaf.localShellId || '', leaf.lastCwd || '')
          : await attachContainer(await backendApi.connectHost(leaf.hostId), leaf.container)
        opened.set(leaf, session)
      } catch (err) {
        failure ??= err
      }
    }
    if (!opened.size) throw failure ?? new Error('工作区没有可恢复的终端')

    const liveRoot = hydrateLayout(snapshot.layout, (leaf) => opened.get(leaf))
    if (!liveRoot) return false
    const remaining = opened.size === leaves.length ? null : unopenedLayout(snapshot.layout, opened)
    const liveLeaves = collectLeafPanes(liveRoot)
    const restoredTab: WorkspaceTab = {
      tabId: nextId('tab'),
      primarySessionId: liveLeaves[0].sessionId,
      title: snapshot.title,
      pinned: Boolean(snapshot.pinned),
      viewMode: snapshot.viewMode ?? 'split',
      root: liveRoot,
      focusedPaneId: liveLeaves[0].paneId,
      maximizedPaneId: null
    }

    set((s) => {
      const nextSessions = [...s.sessions]
      const nextById = { ...s.sessionById }
      const nextActiveShells = { ...s.activeShellBySession }
      const nextPanes = { ...s.panesBySession }
      const nextPending = { ...s.pendingCmdByShell }
      for (const [leaf, session] of opened) {
        const shellId = restoredShellId(session, leaf.container)
        if (leaf.container) containerShells.set(shellId, leaf.container)
        syncSessionShellCwds(session)
        nextSessions.push(session)
        nextById[session.sessionId] = session
        nextActiveShells[session.sessionId] = shellId
        nextPanes[session.sessionId] = {
          showFiles: !session.isLocal,
          showMonitor: false
        }
        const sessionSeedCwd = resolveShellSeedCwd(session)
        if (
          !session.isLocal && !leaf.container &&
          leaf.lastCwd &&
          leaf.lastCwd.startsWith('/') &&
          leaf.lastCwd !== sessionSeedCwd &&
          shellId
        ) {
          nextPending[shellId] = `cd '${leaf.lastCwd.replace(/'/g, "'\\''")}'\r`
        }
      }
      const closedTabsStack = s.closedTabsStack.flatMap((item) => {
        if (item.id !== snapshot.id) return [item]
        return remaining ? [{ ...item, layout: remaining }] : []
      })
      return {
        closedTabsStack,
        sessions: nextSessions,
        sessionById: nextById,
        tabs: [...s.tabs, restoredTab],
        activeTabId: restoredTab.tabId,
        activeSessionId: restoredTab.primarySessionId,
        activeView: 'session',
        activeShellBySession: nextActiveShells,
        panesBySession: nextPanes,
        pendingCmdByShell: nextPending
      }
    })
    return true
  }

  const openLayout = (snapshot: ClosedTabSnapshot) => {
    const pending = restoring.get(snapshot.id)
    if (pending) return pending
    const request = restoreTab(snapshot).finally(() => restoring.delete(snapshot.id))
    restoring.set(snapshot.id, request)
    return request
  }

  return {
    sessions: [],
    sessionById: {},
    tabs: [],
    activeTabId: null,
    activeView: 'hosts',
    activeSessionId: null,
    activeShellBySession: {},
    panesBySession: {},
    broadcast: {
      enabled: false,
      generation: 0,
      mode: 'tab',
      targetPaneIds: [],
      inputMode: 'realtime'
    },
    targetDirBySession: {},
    pendingCmdByShell: {},
    closedTabsStack: [],
    workspaceTemplates: [],
    localShells: [],

    loadLocalShells: async () => {
      const shells = await listLocalShellsBridge()
      set({ localShells: shells })
      return shells
    },

    openLocalTerminal: async (
      profileId = '',
      cwd = '',
      cols = 100,
      rows = 30,
      initialCommand = ''
    ) => {
      const info = await openLocalTerminalBridge(profileId, cwd, cols, rows)
      const primaryShellId = info.shells[0]?.shellId ?? ''
      const tab = createSingleLeafTab(info.sessionId, primaryShellId, info.localShell || info.hostName)
      syncSessionShellCwds(info)
      const trimmedCmd = initialCommand.trim()
      set((s) => ({
        sessions: [...s.sessions, info],
        sessionById: { ...s.sessionById, [info.sessionId]: info },
        tabs: [...s.tabs, tab],
        activeTabId: tab.tabId,
        activeSessionId: info.sessionId,
        activeView: 'session',
        activeShellBySession: {
          ...s.activeShellBySession,
          [info.sessionId]: primaryShellId
        },
        panesBySession: {
          ...s.panesBySession,
          [info.sessionId]: { showFiles: false, showMonitor: false }
        },
        pendingCmdByShell:
          trimmedCmd && primaryShellId
            ? { ...s.pendingCmdByShell, [primaryShellId]: `${trimmedCmd}\r` }
            : s.pendingCmdByShell
      }))
      return info
    },

    connectHostsStaggered: async (hostIds, options) => {
      // 每次请求发出后立即接管失败，避免等待下一台时出现未处理的拒绝。
      const failures = new Map<string, unknown>()
      const tasks: Promise<SessionInfo | void>[] = []
      for (const id of new Set(hostIds.filter(Boolean))) {
        if (tasks.length) await sleepMs(STAGGERED_CONNECT_INTERVAL_MS)
        tasks.push(get().connectHost(id, options).catch(error => { failures.set(id, error) }))
      }
      await Promise.all(tasks)
      return failures
    },

    initEvents: () => {
      if (unsubEvents.length > 0) return
      unsubEvents.push(
        onEvent<SessionStatusEvent>('session:status', (ev) => {
          if (!ev?.sessionId) return
          set((s) => {
            const existing = s.sessionById[ev.sessionId]
            if (!existing) return s
            if (existing.status === ev.status && existing.error === ev.error) return s
            const updated: SessionInfo = { ...existing, status: ev.status, error: ev.error }
            return {
              sessions: s.sessions.map((item) =>
                item.sessionId === ev.sessionId ? updated : item
              ),
              sessionById: { ...s.sessionById, [ev.sessionId]: updated }
            }
          })
        })
      )
    },

    disposeEvents: () => {
      for (const off of unsubEvents) off()
      unsubEvents = []
    },

    syncSessionSnapshot: (info) => {
      if (!info?.sessionId) return
      syncSessionShellCwds(info)
      set((s) => {
        const exists = Boolean(s.sessionById[info.sessionId])
        const nextSessions = exists
          ? s.sessions.map((item) => (item.sessionId === info.sessionId ? info : item))
          : [...s.sessions, info]
        return {
          sessions: nextSessions,
          sessionById: { ...s.sessionById, [info.sessionId]: info }
        }
      })
    },

    connectHost: async (hostId, openFilesOrOptions, openMonitorArg) => {
      const hostSummary = useHostsStore.getState().hosts.find((h) => h.id === hostId)
      const opts: ConnectHostOptions =
        typeof openFilesOrOptions === 'object' && openFilesOrOptions !== null
          ? openFilesOrOptions
          : {
              openFiles: typeof openFilesOrOptions === 'boolean' ? openFilesOrOptions : undefined,
              openMonitor: openMonitorArg
            }

      if (opts.reuseExisting) {
        const curState = get()
        for (const tab of curState.tabs) {
          for (const leaf of collectLeafPanes(tab.root)) {
            const sess = curState.sessionById[leaf.sessionId]
            if (
              sess &&
              sess.hostId === hostId &&
              (sess.status === 'connected' || sess.status === 'connecting')
            ) {
              if (!opts.stayInCurrentView) {
                curState.switchToTab(tab.tabId)
                if (tab.focusedPaneId !== leaf.paneId) {
                  curState.focusPane(tab.tabId, leaf.paneId)
                }
                if (leaf.shellId) {
                  requestAnimationFrame(() => focusTerminal(leaf.shellId))
                }
              }
              return sess
            }
          }
        }
      }

      const showFiles = opts.openFiles ?? hostSummary?.openFilesByDefault ?? true
      const showMonitor = opts.openMonitor ?? hostSummary?.openMonitorByDefault ?? false
      const useImmediate = opts.immediateNavigate !== false

      const requestConnect = () =>
        opts.cols && opts.rows && opts.cols > 0 && opts.rows > 0
          ? backendApi.connectHostWithSize(hostId, opts.cols, opts.rows)
          : backendApi.connectHost(hostId)

      if (!useImmediate) {
        const info = await requestConnect()
        const primaryShellId = info.shells[0]?.shellId ?? ''
        const tab = createSingleLeafTab(info.sessionId, primaryShellId)

        useHostsStore.getState().markHostConnected(hostId)
        syncSessionShellCwds(info)

        set((s) => {
          const nextSessions = [...s.sessions, info]
          const nextTabs = [...s.tabs, tab]
          return {
            sessions: nextSessions,
            sessionById: { ...s.sessionById, [info.sessionId]: info },
            tabs: nextTabs,
            activeTabId: opts.stayInCurrentView ? s.activeTabId : tab.tabId,
            activeSessionId: opts.stayInCurrentView ? s.activeSessionId : info.sessionId,
            activeView: opts.stayInCurrentView ? s.activeView : 'session',
            activeShellBySession: {
              ...s.activeShellBySession,
              [info.sessionId]: primaryShellId
            },
            panesBySession: {
              ...s.panesBySession,
              [info.sessionId]: { showFiles, showMonitor }
            }
          }
        })

        return info
      }

      const pendingSessionId = nextId(PENDING_SESSION_KIND)
      const pendingInfo: SessionInfo = {
        sessionId: pendingSessionId,
        hostId,
        hostName: hostSummary?.name || hostSummary?.host || hostId,
        host: hostSummary?.host || '',
        port: hostSummary?.port || 22,
        username: hostSummary?.username || '',
        status: 'connecting',
        error: '',
        osName: hostSummary?.osHint || '',
        osVersion: '',
        initialCwd: '',
        isLocal: false,
        shells: [],
        wsBaseUrl: '',
        wsToken: ''
      }
      const pendingTab = createSingleLeafTab(pendingSessionId, '')

      set((s) => ({
        sessions: [...s.sessions, pendingInfo],
        sessionById: { ...s.sessionById, [pendingSessionId]: pendingInfo },
        tabs: [...s.tabs, pendingTab],
        activeTabId: pendingTab.tabId,
        activeSessionId: pendingSessionId,
        activeView: 'session',
        activeShellBySession: {
          ...s.activeShellBySession,
          [pendingSessionId]: ''
        },
        panesBySession: {
          ...s.panesBySession,
          [pendingSessionId]: { showFiles, showMonitor }
        }
      }))

      try {
        const request = requestConnect()
        openingSessions.set(pendingSessionId, request)
        const info = await request
        const primaryShellId = info.shells[0]?.shellId ?? ''

        if (!hasSessionPane(pendingSessionId)) {
          // 用户在握手期间主动关闭了占位标签：立即释放刚建好的后端会话，防止连接泄漏
          void backendApi.closeSession(info.sessionId).catch(() => {})
          return info
        }

        useHostsStore.getState().markHostConnected(hostId)
        syncSessionShellCwds(info)

        set((s) => {
          const nextSessions = s.sessions.some((item) => item.sessionId === pendingSessionId)
            ? s.sessions.map((item) => (item.sessionId === pendingSessionId ? info : item))
            : [...s.sessions, info]
          const nextSessionById = buildSessionIndex(nextSessions)
          const nextTabs = s.tabs.map((tab) => {
            const nextRoot = mapLeavesInTree(tab.root, (leaf) =>
              leaf.sessionId === pendingSessionId
                ? { ...leaf, sessionId: info.sessionId, shellId: primaryShellId }
                : leaf
            )
            return {
              ...tab,
              primarySessionId:
                tab.primarySessionId === pendingSessionId ? info.sessionId : tab.primarySessionId,
              root: nextRoot
            }
          })
          const nextActiveShells = { ...s.activeShellBySession }
          delete nextActiveShells[pendingSessionId]
          nextActiveShells[info.sessionId] = primaryShellId

          const prevPaneVis = s.panesBySession[pendingSessionId] ?? { showFiles, showMonitor }
          const nextPanes = { ...s.panesBySession }
          delete nextPanes[pendingSessionId]
          nextPanes[info.sessionId] = prevPaneVis

          return {
            sessions: nextSessions,
            sessionById: nextSessionById,
            tabs: nextTabs,
            activeSessionId:
              s.activeSessionId === pendingSessionId ? info.sessionId : s.activeSessionId,
            activeShellBySession: nextActiveShells,
            panesBySession: nextPanes
          }
        })

        return info
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        set((s) => {
          const cur = s.sessionById[pendingSessionId]
          if (!cur) return s
          const failed: SessionInfo = { ...cur, status: 'error', error: msg }
          return {
            sessions: s.sessions.map((item) => (item.sessionId === pendingSessionId ? failed : item)),
            sessionById: { ...s.sessionById, [pendingSessionId]: failed }
          }
        })
        throw err
      } finally {
        openingSessions.delete(pendingSessionId)
      }
    },

    connectQuickHost: async (req, options) => {
      const info = await backendApi.quickConnect(req)
      const primaryShellId = info.shells[0]?.shellId ?? ''
      const tab = createSingleLeafTab(info.sessionId, primaryShellId)

      if (req.saveHost) {
        void useHostsStore.getState().refreshList().catch(() => {})
      }
      syncSessionShellCwds(info)

      const showFiles = options?.openFiles ?? true
      const showMonitor = options?.openMonitor ?? false

      set((s) => ({
        sessions: [...s.sessions, info],
        sessionById: { ...s.sessionById, [info.sessionId]: info },
        tabs: [...s.tabs, tab],
        activeTabId: tab.tabId,
        activeSessionId: info.sessionId,
        activeView: 'session',
        activeShellBySession: {
          ...s.activeShellBySession,
          [info.sessionId]: primaryShellId
        },
        panesBySession: {
          ...s.panesBySession,
          [info.sessionId]: { showFiles, showMonitor }
        }
      }))

      return info
    },

    duplicateSession: async (sessionId, cols, rows) => {
      const source = get().sessionById[sessionId]
      if (!source) throw new Error('源会话不存在')
      if (!source.hostId) {
        throw new Error('临时快速连接未保存主机配置，无法直接复制会话')
      }
      const prevPane = get().panesBySession[sessionId]
      return get().connectHost(source.hostId, {
        openFiles: prevPane?.showFiles,
        openMonitor: prevPane?.showMonitor,
        cols,
        rows
      })
    },

    reconnectSession: shareReconnect(async (sessionId, cols, rows) => {
      if (closingSessions.has(sessionId)) throw new Error('会话正在关闭')
      const prevSession = get().sessionById[sessionId]
      if (!prevSession) throw new Error('会话不存在')

      const safeCols = cols && cols > 0 ? cols : 80
      const safeRows = rows && rows > 0 ? rows : 24
      const oldShellIds = prevSession.shells.map((sh) => sh.shellId)
      const oldActiveShellId = get().activeShellBySession[sessionId] || oldShellIds[0] || ''
      const prevCwd =
        (oldActiveShellId
          ? useTelemetryStore.getState().cwdByShell[makeShellCwdKey(sessionId, oldActiveShellId)] ||
            useTelemetryStore.getState().cwdByShell[oldActiveShellId]
          : '') ||
        prevSession.initialCwd ||
        ''

      // 分支 A：本地终端、挂起失败占位或重启恢复占位（后端尚无对应 sessionId），原地拉起新会话并无缝替换
      if (prevSession.isLocal || isPendingSessionId(sessionId)) {
        set((s) => {
          const cur = s.sessionById[sessionId]
          if (!cur) return s
          const connecting: SessionInfo = { ...cur, status: 'connecting', error: '' }
          return {
            sessions: s.sessions.map((item) => (item.sessionId === sessionId ? connecting : item)),
            sessionById: { ...s.sessionById, [sessionId]: connecting }
          }
        })
        try {
          const request = prevSession.isLocal
            ? openLocalTerminalBridge(
                prevSession.hostId.replace(/^local:/, ''),
                prevCwd,
                safeCols,
                safeRows
              )
            : backendApi.connectHostWithSize(prevSession.hostId, safeCols, safeRows)
          const container = get().tabs.flatMap((tab) => collectLeafPanes(tab.root))
            .find((leaf) => leaf.sessionId === sessionId)?.container
          const connected = await request
          if (container && !hasSessionPane(sessionId)) {
            await backendApi.closeSession(connected.sessionId)
            return connected
          }
          const renewed = await attachContainer(connected, container, safeCols, safeRows)
          if (!hasSessionPane(sessionId)) {
            if (renewed.isLocal) await closeLocalTerminalBridge(renewed.sessionId)
            else await backendApi.closeSession(renewed.sessionId)
            return renewed
          }
          const newPrimaryShellId = restoredShellId(renewed, container)
          for (const oldShellId of oldShellIds) releaseShell(sessionId, oldShellId)
          if (container) containerShells.set(newPrimaryShellId, container)
          syncSessionShellCwds(renewed)
          const renewedSeedCwd = resolveShellSeedCwd(renewed)
          const shouldRestoreDir = Boolean(
            !renewed.isLocal && !container && prevCwd && prevCwd.startsWith('/') && prevCwd !== renewedSeedCwd
          )
          set((s) => {
            const nextSessions = s.sessions.map((item) =>
              item.sessionId === sessionId ? renewed : item
            )
            const nextSessionById = buildSessionIndex(nextSessions)
            const nextTabs = s.tabs.map((tab) => {
              const nextRoot = mapLeavesInTree(tab.root, (leaf) =>
                leaf.sessionId === sessionId
                  ? { ...leaf, sessionId: renewed.sessionId, shellId: newPrimaryShellId }
                  : leaf
              )
              return {
                ...tab,
                primarySessionId:
                  tab.primarySessionId === sessionId ? renewed.sessionId : tab.primarySessionId,
                root: nextRoot
              }
            })
            const nextActiveShells = { ...s.activeShellBySession }
            delete nextActiveShells[sessionId]
            nextActiveShells[renewed.sessionId] = newPrimaryShellId
            const prevPaneVis = s.panesBySession[sessionId] ?? {
              showFiles: !renewed.isLocal,
              showMonitor: false
            }
            const nextPanes = { ...s.panesBySession }
            delete nextPanes[sessionId]
            nextPanes[renewed.sessionId] = prevPaneVis
            const nextTargetDirs = { ...s.targetDirBySession }
            delete nextTargetDirs[sessionId]
            if (shouldRestoreDir) {
              nextTargetDirs[renewed.sessionId] = { path: prevCwd, nonce: ++dirNavNonce }
            }
            return {
              sessions: nextSessions,
              sessionById: nextSessionById,
              tabs: nextTabs,
              ...activeFocus(nextTabs, s.activeTabId, nextActiveShells),
              panesBySession: nextPanes,
              targetDirBySession: nextTargetDirs,
              // 与会话一起登记，在终端通道就绪时消费，避免延时命令打断用户输入。
              pendingCmdByShell: shouldRestoreDir && newPrimaryShellId
                ? {
                    ...s.pendingCmdByShell,
                    [newPrimaryShellId]: `cd '${prevCwd.replace(/'/g, "'\\''")}'\r`
                  }
                : s.pendingCmdByShell
            }
          })
          return renewed
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          set((s) => {
            const cur = s.sessionById[sessionId]
            if (!cur) return s
            const failed: SessionInfo = { ...cur, status: 'error', error: msg }
            return {
              sessions: s.sessions.map((item) => (item.sessionId === sessionId ? failed : item)),
              sessionById: { ...s.sessionById, [sessionId]: failed }
            }
          })
          throw err
        }
      }

      // 断线快照可能已经移除了旧通道。以发起重连时尚在窗格里的通道一并判断归属。
      const previous = new Set(oldShellIds)
      for (const tab of get().tabs) {
        for (const leaf of collectLeafPanes(tab.root)) {
          if (leaf.sessionId === sessionId && leaf.shellId) previous.add(leaf.shellId)
        }
      }
      for (const oldShellId of previous) {
        writeLocalToTerminal(
          oldShellId,
          '\r\n\x1b[90m──────── 正在重新连接... ────────\x1b[0m\r\n'
        )
      }

      // 标记为重连中
      set((s) => {
        const cur = s.sessionById[sessionId]
        if (!cur) return s
        const connecting: SessionInfo = { ...cur, status: 'connecting', error: '' }
        return {
          sessions: s.sessions.map((item) => (item.sessionId === sessionId ? connecting : item)),
          sessionById: { ...s.sessionById, [sessionId]: connecting }
        }
      })

      const opened: SplitLeafNode[] = []
      let finalSession: SessionInfo
      try {
        const renewed = await backendApi.reconnectSession(sessionId, safeCols, safeRows)
        if (!hasSessionPane(sessionId) || closingSessions.has(sessionId)) return renewed
        const newPrimaryShellId = renewed.shells[0]?.shellId ?? ''

        const boundLeaves = get().tabs.flatMap((tab) => collectLeafPanes(tab.root))
          .filter((leaf) => leaf.sessionId === sessionId && (!leaf.shellId || previous.has(leaf.shellId)))

        const mergedShells: ShellInfo[] = [...renewed.shells]
        const paneToShellId = new Map<string, string>()

        // 主终端只分配给普通主机窗格，标签排序与容器归属无关。
        const primary = boundLeaves.find((leaf) => !leaf.container && leaf.shellId === oldShellIds[0])
          ?? boundLeaves.find((leaf) => !leaf.container)
        if (primary) paneToShellId.set(primary.paneId, newPrimaryShellId)
        const extraLeaves = boundLeaves.filter((leaf) => leaf !== primary)
        if (extraLeaves.length) {
          const extraResults = await Promise.allSettled(
            extraLeaves.map((leaf) => leaf.container
              ? openContainer(sessionId, leaf.container, safeCols, safeRows)
              : backendApi.openShellWithSize(sessionId, safeCols, safeRows))
          )
          if (!hasSessionPane(sessionId) || closingSessions.has(sessionId)) return renewed
          extraResults.forEach((res, idx) => {
            const leaf = extraLeaves[idx]
            if (res.status === 'fulfilled' && res.value?.shellId) {
              const extraShell = res.value
              if (!mergedShells.some((sh) => sh.shellId === extraShell.shellId)) {
                mergedShells.push(extraShell)
              }
              if (leaf.container) containerShells.set(extraShell.shellId, leaf.container)
              opened.push({ ...leaf, shellId: extraShell.shellId })
              paneToShellId.set(leaf.paneId, extraShell.shellId)
            } else {
              // 辅助子终端重建失败时优雅降级：保留该窗格（paneId 不变）并置空 shellId，不抢主窗格 DOM
              paneToShellId.set(leaf.paneId, '')
              const reason =
                res.status === 'rejected'
                  ? res.reason instanceof Error
                    ? res.reason.message
                    : String(res.reason)
                  : '未能分配子终端通道'
              if (leaf.shellId) {
                writeLocalToTerminal(
                  leaf.shellId,
                  `\r\n\x1b[33m──────── 辅助分屏子终端重建失败：${reason}（可手动重新打开） ────────\x1b[0m\r\n`
                )
              }
            }
          })
        }

        // 等待辅助终端时用户可能又打开了分屏。保留这段时间已分配的新终端与焦点。
        const liveNewShellIds = new Set(mergedShells.map((sh) => sh.shellId))
        for (const shell of get().sessionById[sessionId].shells) {
          if (!previous.has(shell.shellId) && !liveNewShellIds.has(shell.shellId)) {
            mergedShells.push(shell)
            liveNewShellIds.add(shell.shellId)
          }
        }
        finalSession = { ...renewed, shells: mergedShells }

        // 清理旧 shell 句柄映射与目录记录（新 shellId 由终端组件按需注册）
        for (const oldShellId of previous) {
          if (!liveNewShellIds.has(oldShellId)) releaseShell(sessionId, oldShellId)
        }
        syncSessionShellCwds(finalSession)

        const renewedPrimaryCwd = resolveShellSeedCwd(finalSession)
        const shouldRestoreDir = Boolean(
          !boundLeaves.some((leaf) => leaf.container && leaf.shellId === oldActiveShellId) &&
          prevCwd && prevCwd !== renewedPrimaryCwd
        )

        // 原地保留全部标签与分屏窗格 paneId，将各叶子重绑到各自独立的新 shellId
        set((s) => {
          if (!s.sessionById[sessionId]) return s

          const nextTabs = s.tabs.map((tab) => {
            const nextRoot = mapLeavesInTree(tab.root, (leaf) => {
              if (leaf.sessionId !== sessionId) return leaf
              if (leaf.shellId && !previous.has(leaf.shellId)) return leaf
              return { ...leaf, shellId: paneToShellId.get(leaf.paneId) ?? '' }
            })
            return nextRoot === tab.root ? tab : { ...tab, root: nextRoot }
          })

          const activeTab = nextTabs.find((t) => t.tabId === s.activeTabId)
          const activeLeaf = activeTab ? findLeafPane(activeTab.root, activeTab.focusedPaneId) : null
          const lastActive = s.activeShellBySession[sessionId]
          const lastPane = boundLeaves.find((leaf) => leaf.shellId === lastActive)
          const nextActiveShellId = activeLeaf?.sessionId === sessionId
            ? activeLeaf.shellId
            : lastPane ? paneToShellId.get(lastPane.paneId) ?? '' : lastActive

          return {
            sessions: s.sessions.map((item) => (item.sessionId === sessionId ? finalSession : item)),
            sessionById: { ...s.sessionById, [sessionId]: finalSession },
            tabs: nextTabs,
            activeShellBySession: {
              ...s.activeShellBySession,
              [sessionId]: nextActiveShellId
            },
            targetDirBySession: shouldRestoreDir
              ? {
                  ...s.targetDirBySession,
                  [sessionId]: { path: prevCwd, nonce: ++dirNavNonce }
                }
              : s.targetDirBySession
          }
        })

        if (shouldRestoreDir && newPrimaryShellId) {
          window.setTimeout(() => {
            writeLocalToTerminal(
              newPrimaryShellId,
              `\r\n\x1b[90m──────── 已重新连接（断线前目录：${prevCwd}，文件栏已恢复定位） ────────\x1b[0m\r\n`
            )
          }, 260)
        }

      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        for (const oldShellId of previous) {
          writeLocalToTerminal(
            oldShellId,
            `\r\n\x1b[31m──────── 重连失败：${msg} ────────\x1b[0m\r\n`
          )
        }
        set((s) => {
          const cur = s.sessionById[sessionId]
          if (!cur) return s
          const failed: SessionInfo = { ...cur, status: 'error', error: msg }
          return {
            sessions: s.sessions.map((item) => (item.sessionId === sessionId ? failed : item)),
            sessionById: { ...s.sessionById, [sessionId]: failed }
          }
        })
        throw err
      }
      // 等待回执期间已关闭或换绑的窗格不再持有新通道，清理失败也不改变主机的连接状态。
      if (opened.length) await cleanupRemovedPanes(opened)
      return get().sessionById[sessionId] ?? finalSession
    }),

    openSessionAtPath: async (hostId, workDir, autoCommand) => {
      const state = get()
      const connected = (session: SessionInfo) =>
        session.hostId === hostId && session.status === 'connected' && !closingSessions.has(session.sessionId)
      const candidates = state.tabs.flatMap((tab) =>
        collectLeafPanes(tab.root).flatMap((leaf) => {
          const session = state.sessionById[leaf.sessionId]
          if (!session || !connected(session)) return []
          if (autoCommand && !isHostShell(session, leaf.shellId)) return []
          return [{ tab, leaf }]
        })
      )
      const target = candidates.find(({ tab, leaf }) =>
        tab.tabId === state.activeTabId && leaf.paneId === tab.focusedPaneId
      ) ?? candidates.find(({ leaf }) => leaf.sessionId === state.activeSessionId) ?? candidates[0]
      const existing = state.sessions.find(connected)
      let sid: string
      if (target) {
        sid = target.leaf.sessionId
        state.switchToTab(target.tab.tabId)
        state.focusPane(target.tab.tabId, target.leaf.paneId)
      } else if (existing) {
        if (autoCommand && hasSessionPane(existing.sessionId)) {
          throw new Error('没有可用的主机终端，命令未发送')
        }
        sid = existing.sessionId
        state.switchToSession(sid)
      } else {
        const opening = state.connectHost(hostId, { openFiles: true, openMonitor: false })
        // 主机连上后占位会话 ID 会替换，窗格 ID 保持不变。切走再回来也不补发旧命令。
        const openingPaneId = activeWorkspacePane()?.paneId
        let switched = false
        const stopWatching = watchServiceSelection(() => {
          if (activeWorkspacePane()?.paneId !== openingPaneId) switched = true
        })
        try {
          sid = (await opening).sessionId
          if (switched) throw new Error(autoCommand ? '目标终端已切换，命令未发送' : '目标终端已切换，未打开目录')
        } finally {
          stopWatching()
        }
      }
      const leaf = activeWorkspacePane()
      const live = get().sessionById[sid]
      if (!leaf || leaf.sessionId !== sid || !live || !connected(live)) {
        throw new Error(autoCommand ? '目标终端已切换，命令未发送' : '目标终端已切换，未打开目录')
      }
      if (autoCommand && !isHostShell(live, leaf.shellId)) {
        throw new Error('没有可用的主机终端，命令未发送')
      }
      if (autoCommand && pendingService) throw new Error('已有命令等待终端就绪，本次未发送')
      if (autoCommand) checkTerminalInput(leaf.shellId)
      if (workDir) {
        set((s) => ({
          panesBySession: {
            ...s.panesBySession,
            [sid]: {
              ...(s.panesBySession[sid] ?? { showMonitor: false }),
              showFiles: true
            }
          },
          targetDirBySession: {
            ...s.targetDirBySession,
            [sid]: { path: workDir, nonce: ++dirNavNonce }
          }
        }))
      }
      if (autoCommand && (get().pendingCmdByShell[leaf.shellId] || !sendInputToTerminal(leaf.shellId, autoCommand))) {
        await waitForServicePane(leaf, autoCommand)
      }
      return sid
    },

    consumePendingShellCommand: (shellId) => {
      const cmd = get().pendingCmdByShell[shellId]
      if (!cmd) return null
      set((s) => {
        const next = { ...s.pendingCmdByShell }
        delete next[shellId]
        return { pendingCmdByShell: next }
      })
      return cmd
    },

    flushPendingShellCommands: (shellId, send) => {
      if (closingShells.has(shellId)) return
      const startup = get().pendingCmdByShell[shellId]
      if (startup) {
        try {
          checkTerminalInput(shellId)
          get().consumePendingShellCommand(shellId)
          if (!send(startup)) {
            // 只有明确未接收才可重试。发送抛错时保留未知结果，不自动重放。
            set((s) => s.pendingCmdByShell[shellId] ? s : {
              pendingCmdByShell: { ...s.pendingCmdByShell, [shellId]: startup }
            })
            throw new Error('终端未就绪，启动命令未发送')
          }
        } catch (error) {
          if (pendingService?.shellId !== shellId) throw error
          const message = error instanceof Error ? error.message : String(error)
          pendingService.fail(new Error(`${message}，服务命令未发送`))
          return
        }
      }
      if (pendingService?.shellId === shellId) pendingService.deliver(send)
    },

    cancelPendingServiceCommand: (shellId) => {
      if (pendingService?.shellId === shellId) {
        pendingService.fail(new Error('终端连接已断开，命令未发送'))
      }
    },

    openExtraShell: async (sessionId, cols, rows, container) => {
      const shell = container
        ? await openContainer(sessionId, container, cols || 100, rows || 30)
        : cols && rows && cols > 0 && rows > 0
          ? await backendApi.openShellWithSize(sessionId, cols, rows)
          : await backendApi.openShell(sessionId)
      if (!get().sessionById[sessionId]) return shell
      if (container) containerShells.set(shell.shellId, container)

      syncSingleShellCwd(sessionId, shell, get().sessionById[sessionId]?.initialCwd)

      set((s) => {
        const existing = s.sessionById[sessionId]
        if (!existing) return s
        const updated: SessionInfo = { ...existing, shells: [...existing.shells, shell] }
        return {
          sessions: s.sessions.map((item) => (item.sessionId === sessionId ? updated : item)),
          sessionById: { ...s.sessionById, [sessionId]: updated }
        }
      })
      return shell
    },

    reopenPaneShell: async (paneId, cols, rows) => {
      const locate = () => {
        for (const tab of get().tabs) {
          const leaf = findLeafPane(tab.root, paneId)
          if (leaf) return { tab, leaf }
        }
      }
      const original = locate()?.leaf
      if (!original) return
      const { sessionId, shellId, container } = original
      const session = get().sessionById[sessionId]
      if (!session || session.status !== 'connected') {
        await get().reconnectSession(sessionId, cols, rows)
        return
      }
      const shell = await get().openExtraShell(sessionId, cols, rows, container)
      if (!get().sessionById[sessionId]) return
      const current = locate()
      if (current?.leaf.sessionId !== sessionId || current.leaf.shellId !== shellId) {
        await cleanupRemovedPanes([{ ...original, shellId: shell.shellId }])
        return
      }
      get().replacePaneSession(current.tab.tabId, paneId, sessionId, shell.shellId)
      await cleanupRemovedPanes([original])
    },

    openContainerShellTab: async (
      sessionId,
      runtimeName,
      containerId,
      containerName = '',
      preferredShell = '',
      cols = 100,
      rows = 30
    ) => {
      const container = { runtimeName, containerId, preferredShell }
      const shell = await openContainer(sessionId, container, cols, rows)
      const label = containerName.trim()
        ? `容器:${containerName.trim()}`
        : shell.title || `容器:${containerId.slice(0, 12)}`
      const tab = createSingleLeafTab(sessionId, shell.shellId, label, container)

      set((s) => {
        const existing = s.sessionById[sessionId]
        if (!existing) return s
        containerShells.set(shell.shellId, container)
        const updated: SessionInfo = { ...existing, shells: [...existing.shells, shell] }
        return {
          sessions: s.sessions.map((item) => (item.sessionId === sessionId ? updated : item)),
          sessionById: { ...s.sessionById, [sessionId]: updated },
          tabs: [...s.tabs, tab],
          activeTabId: tab.tabId,
          activeSessionId: sessionId,
          activeView: 'session',
          activeShellBySession: { ...s.activeShellBySession, [sessionId]: shell.shellId }
        }
      })
      return shell
    },

    closeShell: async (sessionId, shellId) => {
      const wasContainer = containerShells.has(shellId)
      beginShellClose(shellId)
      try {
        await backendApi.closeShell(sessionId, shellId)
        releaseShell(sessionId, shellId)
      } finally {
        closingShells.delete(shellId)
      }

      set((s) => {
        const existing = s.sessionById[sessionId]
        if (!existing) return s
        const remainingShells = existing.shells.filter((sh) => sh.shellId !== shellId)
        const updated: SessionInfo = { ...existing, shells: remainingShells }
        const fallbackShellId = wasContainer
          ? ''
          : remainingShells.find((shell) => !containerShells.has(shell.shellId))?.shellId ?? ''
        const curActive = s.activeShellBySession[sessionId]
        const nextActive = curActive === shellId ? fallbackShellId : curActive

        const nextTabs = s.tabs.map((tab) => {
          const nextRoot = mapLeavesInTree(tab.root, (leaf) => {
            if (leaf.sessionId === sessionId && leaf.shellId === shellId) {
              return { ...leaf, shellId: leaf.container ? '' : fallbackShellId }
            }
            return leaf
          })
          return nextRoot === tab.root ? tab : { ...tab, root: nextRoot }
        })

        return {
          sessions: s.sessions.map((item) => (item.sessionId === sessionId ? updated : item)),
          sessionById: { ...s.sessionById, [sessionId]: updated },
          tabs: nextTabs,
          ...activeFocus(nextTabs, s.activeTabId, { ...s.activeShellBySession, [sessionId]: nextActive })
        }
      })
    },

    setActiveShell: (sessionId, shellId) =>
      set((s) =>
        s.activeShellBySession[sessionId] === shellId
          ? s
          : { activeShellBySession: { ...s.activeShellBySession, [sessionId]: shellId } }
      ),

    closeSession: async (sessionId) => {
      const target = get().sessionById[sessionId]
      closingSessions.add(sessionId)
      for (const shell of target?.shells ?? []) beginShellClose(shell.shellId)
      try {
        if (!isPendingSessionId(sessionId)) {
          if (target?.isLocal) await closeLocalTerminalBridge(sessionId)
          else await backendApi.closeSession(sessionId)
        }
      } finally {
        if (target) {
          for (const sh of target.shells) {
            closingShells.delete(sh.shellId)
            containerShells.delete(sh.shellId)
            unregisterTerminal(sh.shellId)
          }
        }
        useTelemetryStore.getState().clearSessionTelemetry(sessionId)
        useUiStore.getState().clearSessionEditors(sessionId)

        set((s) => {
          const remainingSessions = s.sessions.filter((item) => item.sessionId !== sessionId)
          const nextSessionById = buildSessionIndex(remainingSessions)
          const nextActiveShells = { ...s.activeShellBySession }
          const nextPanes = { ...s.panesBySession }
          const nextDirs = { ...s.targetDirBySession }
          const nextPending = { ...s.pendingCmdByShell }
          for (const shell of target?.shells ?? []) delete nextPending[shell.shellId]
          delete nextActiveShells[sessionId]
          delete nextPanes[sessionId]
          delete nextDirs[sessionId]

          const nextTabs: WorkspaceTab[] = []
          for (const tab of s.tabs) {
            const prunedRoot = removeLeavesByPredicate(
              tab.root,
              (leaf) => leaf.sessionId === sessionId
            )
            if (!prunedRoot) continue
            const leaves = collectLeafPanes(prunedRoot)
            const focusedStillValid = leaves.some((l) => l.paneId === tab.focusedPaneId)
            const nextFocused = focusedStillValid ? tab.focusedPaneId : leaves[0].paneId
            const nextPrimary = leaves.some((l) => l.sessionId === tab.primarySessionId)
              ? tab.primarySessionId
              : leaves[0].sessionId
            const nextMax =
              tab.maximizedPaneId && leaves.some((l) => l.paneId === tab.maximizedPaneId)
                ? tab.maximizedPaneId
                : null
            nextTabs.push({
              ...tab,
              root: prunedRoot,
              primarySessionId: nextPrimary,
              focusedPaneId: nextFocused,
              maximizedPaneId: nextMax
            })
          }

          let nextActiveTabId = s.activeTabId
          let nextView = s.activeView
          if (nextActiveTabId && !nextTabs.some((t) => t.tabId === nextActiveTabId)) {
            nextActiveTabId = nextTabs[nextTabs.length - 1]?.tabId ?? null
            if (!nextActiveTabId && nextView === 'session') {
              nextView = 'hosts'
            }
          }

          const validPaneIds = collectAllPaneIds(nextTabs)

          return {
            sessions: remainingSessions,
            sessionById: nextSessionById,
            tabs: nextTabs,
            activeTabId: nextActiveTabId,
            ...activeFocus(nextTabs, nextActiveTabId, nextActiveShells),
            activeView: nextView,
            panesBySession: nextPanes,
            targetDirBySession: nextDirs,
            pendingCmdByShell: nextPending,
            broadcast: pruneBroadcast(s.broadcast, nextTabs, validPaneIds)
          }
        })
        closingSessions.delete(sessionId)
      }
    },

    switchToTab: (tabId) =>
      set((s) => {
        if (!s.tabs.some((tab) => tab.tabId === tabId)) return s
        const focus = activeFocus(s.tabs, tabId, s.activeShellBySession)
        if (
          s.activeTabId === tabId &&
          s.activeSessionId === focus.activeSessionId &&
          s.activeShellBySession === focus.activeShellBySession &&
          s.activeView === 'session'
        ) return s
        return { activeTabId: tabId, ...focus, activeView: 'session' }
      }),

    switchToSession: (sessionId) =>
      set((s) => {
        const session = s.sessionById[sessionId]
        if (!session) return s
        let tabs = s.tabs
        let target = tabs.find((tab) =>
          collectLeafPanes(tab.root).some((leaf) => leaf.sessionId === sessionId)
        )
        if (target) {
          const focused = findLeafPane(target.root, target.focusedPaneId)
          if (focused?.sessionId !== sessionId) {
            const leaf = collectLeafPanes(target.root).find((item) => item.sessionId === sessionId)!
            const updated = { ...target, focusedPaneId: leaf.paneId, maximizedPaneId: null }
            tabs = tabs.map((tab) => tab === target ? updated : tab)
          }
        } else {
          const shellId = s.activeShellBySession[sessionId] || session.shells[0]?.shellId || ''
          target = createSingleLeafTab(sessionId, shellId)
          tabs = [...tabs, target]
        }
        return {
          tabs,
          activeTabId: target.tabId,
          ...activeFocus(tabs, target.tabId, s.activeShellBySession),
          activeView: 'session'
        }
      }),

    switchToHosts: () => set((s) => (s.activeView === 'hosts' ? s : { activeView: 'hosts' })),
    switchToServices: () =>
      set((s) => (s.activeView === 'services' ? s : { activeView: 'services' })),

    reorderTabs: (fromIdx, toIdx) =>
      set((s) => {
        if (
          fromIdx === toIdx ||
          fromIdx < 0 ||
          toIdx < 0 ||
          fromIdx >= s.tabs.length ||
          toIdx >= s.tabs.length
        ) {
          return s
        }
        const next = [...s.tabs]
        const [moved] = next.splice(fromIdx, 1)
        next.splice(toIdx, 0, moved)
        return { tabs: next }
      }),

    togglePinTab: (tabId) =>
      set((s) => ({
        tabs: s.tabs.map((t) => (t.tabId === tabId ? { ...t, pinned: !t.pinned } : t))
      })),

    renameTab: (tabId, title) =>
      set((s) => {
        const trimmed = title.trim()
        return {
          tabs: s.tabs.map((t) =>
            t.tabId === tabId ? { ...t, title: trimmed ? trimmed : undefined } : t
          )
        }
      }),

    closeTab: async (tabId, options) => {
      const { tabs } = get()
      const idx = tabs.findIndex((t) => t.tabId === tabId)
      if (idx < 0 || (tabs[idx].pinned && !options?.force)) return false
      await closeTabs([tabs[idx]], tabs[idx + 1]?.tabId ?? tabs[idx - 1]?.tabId ?? null)
      return true
    },

    closeOtherTabs: async (tabId) => {
      const { tabs } = get()
      if (!tabs.some((tab) => tab.tabId === tabId)) return
      await closeTabs(tabs.filter((tab) => tab.tabId !== tabId && !tab.pinned), tabId)
    },

    closeTabsToRight: async (tabId) => {
      const { tabs } = get()
      const idx = tabs.findIndex((tab) => tab.tabId === tabId)
      if (idx < 0) return
      await closeTabs(tabs.slice(idx + 1).filter((tab) => !tab.pinned), tabId)
    },

    splitPane: async (tabId, paneId, direction, target) => {
      const state = get()
      const tab = state.tabs.find((t) => t.tabId === tabId)
      if (!tab) throw new Error('工作区标签不存在')

      if (countLeafPanes(tab.root) >= MAX_PANES_PER_TAB) {
        throw new Error(`单个工作区最多支持 ${MAX_PANES_PER_TAB} 个分屏窗格`)
      }

      const sourceLeaf = findLeafPane(tab.root, paneId)
      if (!sourceLeaf) throw new Error('目标窗格不存在')

      let newSessionId = sourceLeaf.sessionId
      let newShellId = ''
      let createdSession: SessionInfo | null = null
      let createdShell: ShellInfo | null = null

      if (target?.hostId) {
        const hostSummary = useHostsStore.getState().hosts.find((h) => h.id === target.hostId)
        createdSession =
          target.cols && target.rows && target.cols > 0 && target.rows > 0
            ? await backendApi.connectHostWithSize(target.hostId, target.cols, target.rows)
            : await backendApi.connectHost(target.hostId)
        newSessionId = createdSession.sessionId
        newShellId = createdSession.shells[0]?.shellId ?? ''
        useHostsStore.getState().markHostConnected(target.hostId)
        syncSessionShellCwds(createdSession)
        // 记录默认面板状态（避免新分屏的另一台主机缺少面板开关条目）
        const showFiles = hostSummary?.openFilesByDefault ?? true
        const showMonitor = hostSummary?.openMonitorByDefault ?? false
        set((s) => ({
          sessions: [...s.sessions, createdSession!],
          sessionById: { ...s.sessionById, [createdSession!.sessionId]: createdSession! },
          activeShellBySession: {
            ...s.activeShellBySession,
            [createdSession!.sessionId]: newShellId
          },
          panesBySession: {
            ...s.panesBySession,
            [createdSession!.sessionId]: { showFiles, showMonitor }
          }
        }))
      } else if (target?.sessionId) {
        newSessionId = target.sessionId
        if (target.shellId) {
          newShellId = target.shellId
        } else {
          createdShell = await get().openExtraShell(newSessionId, target.cols, target.rows)
          newShellId = createdShell.shellId
        }
      } else {
        // 默认在当前窗格同一主机上开启新子终端进行分屏
        createdShell = await get().openExtraShell(sourceLeaf.sessionId, target?.cols, target?.rows)
        newShellId = createdShell.shellId
      }

      const newPaneId = nextId('pane')
      const newLeaf: SplitLeafNode = {
        type: 'leaf',
        paneId: newPaneId,
        sessionId: newSessionId,
        shellId: newShellId,
        container: containerShells.get(newShellId)
      }

      // 等待建连期间目标可能被关闭或达到分屏上限，只回收这次新建的资源。
      const current = get().tabs.find((item) => item.tabId === tabId)
      const nextRoot = current && countLeafPanes(current.root) < MAX_PANES_PER_TAB
        ? splitLeafInTree(current.root, paneId, direction, newLeaf)
        : null
      if (!current || !nextRoot || nextRoot === current.root) {
        if ((createdSession || createdShell) && get().sessionById[newSessionId]) {
          await cleanupRemovedPanes([newLeaf])
        }
        throw new Error('目标窗格已关闭或分屏已满')
      }

      set((s) => {
        const nextTabs = s.tabs.map((item) => {
          if (item.tabId !== tabId) return item
          return {
            ...item,
            root: nextRoot,
            focusedPaneId: newPaneId,
            maximizedPaneId: null
          }
        })
        return {
          tabs: nextTabs,
          ...activeFocus(nextTabs, s.activeTabId, s.activeShellBySession)
        }
      })

      return newPaneId
    },

    closePane: async (tabId, paneId) => {
      const state = get()
      const tab = state.tabs.find((t) => t.tabId === tabId)
      if (!tab) return

      const leaves = collectLeafPanes(tab.root)
      const closingIdx = leaves.findIndex((l) => l.paneId === paneId)
      if (closingIdx < 0) return
      if (leaves.length <= 1) {
        await get().closeTab(tabId)
        return
      }
      const closingLeaf = leaves[closingIdx]

      set((s) => {
        const nextTabs = s.tabs.map((item) => {
          if (item.tabId !== tabId) return item
          const nextRoot = removeLeafFromTree(item.root, paneId)
          if (!nextRoot) return item
          const nextLeaves = collectLeafPanes(nextRoot)
          const nextFocused =
            item.focusedPaneId === paneId
              ? (nextLeaves[Math.min(closingIdx, nextLeaves.length - 1)]?.paneId ??
                nextLeaves[0].paneId)
              : item.focusedPaneId
          const nextPrimary = nextLeaves.some((l) => l.sessionId === item.primarySessionId)
            ? item.primarySessionId
            : nextLeaves[0].sessionId
          const nextMax = item.maximizedPaneId === paneId ? null : item.maximizedPaneId
          return {
            ...item,
            root: nextRoot,
            primarySessionId: nextPrimary,
            focusedPaneId: nextFocused,
            maximizedPaneId: nextMax
          }
        })

        return {
          tabs: nextTabs,
          ...activeFocus(nextTabs, s.activeTabId, s.activeShellBySession),
          broadcast: {
            ...s.broadcast,
            targetPaneIds: s.broadcast.targetPaneIds.filter((id) => id !== paneId)
          }
        }
      })

      await cleanupRemovedPanes([closingLeaf])
    },

    focusPane: (tabId, paneId) =>
      set((s) => {
        const tab = s.tabs.find((item) => item.tabId === tabId)
        if (!tab || !findLeafPane(tab.root, paneId)) return s
        const tabs = tab.focusedPaneId === paneId
          ? s.tabs
          : s.tabs.map((item) =>
              item === tab ? { ...item, focusedPaneId: paneId, maximizedPaneId: null } : item
            )
        const focus = activeFocus(tabs, s.activeTabId, s.activeShellBySession)
        if (
          tabs === s.tabs &&
          focus.activeSessionId === s.activeSessionId &&
          focus.activeShellBySession === s.activeShellBySession
        ) return s
        return { tabs, ...focus }
      }),

    focusPaneDirection: (tabId, dir) => {
      const tab = get().tabs.find((t) => t.tabId === tabId)
      if (!tab) return null
      if (tab.maximizedPaneId) return null
      const nextLeaf = findAdjacentPane(tab.root, tab.focusedPaneId, dir)
      if (!nextLeaf) return null
      get().focusPane(tabId, nextLeaf.paneId)
      focusTerminal(nextLeaf.shellId)
      return nextLeaf.paneId
    },

    toggleMaximizePane: (tabId, paneId) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.tabId === tabId)
        if (!tab) return s
        const targetLeaf = findLeafPane(tab.root, paneId)
        if (!targetLeaf) return s
        const nextMax = tab.maximizedPaneId === paneId ? null : paneId
        const nextTabs = s.tabs.map((item) =>
          item.tabId === tabId
            ? { ...item, maximizedPaneId: nextMax, focusedPaneId: paneId }
            : item
        )
        return {
          tabs: nextTabs,
          ...activeFocus(nextTabs, s.activeTabId, s.activeShellBySession)
        }
      }),

    replacePaneSession: (tabId, paneId, sessionId, shellId) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.tabId === tabId)
        if (!tab) return s
        const nextRoot = mapLeavesInTree(tab.root, (leaf) =>
          leaf.paneId === paneId
            ? { ...leaf, sessionId, shellId, container: containerShells.get(shellId) }
            : leaf
        )
        if (nextRoot === tab.root) return s
        const nextTabs = s.tabs.map((item) =>
          item.tabId === tabId ? { ...item, root: nextRoot } : item
        )
        return {
          tabs: nextTabs,
          ...activeFocus(nextTabs, s.activeTabId, s.activeShellBySession)
        }
      }),

    updateSplitSizes: (tabId, splitId, sizes) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.tabId === tabId)
        if (!tab) return s
        const nextRoot = updateSplitSizesInTree(tab.root, splitId, sizes)
        if (nextRoot === tab.root) return s
        return {
          tabs: s.tabs.map((item) => (item.tabId === tabId ? { ...item, root: nextRoot } : item))
        }
      }),

    movePaneInTab: (tabId, sourcePaneId, targetPaneId, side) => {
      let moved = false
      set((s) => {
        const tab = s.tabs.find((t) => t.tabId === tabId)
        if (!tab) return s
        const nextRoot = moveLeafInTree(tab.root, sourcePaneId, targetPaneId, side)
        if (nextRoot === tab.root) return s
        moved = true
        const tabs = s.tabs.map((item) =>
          item === tab
            ? { ...item, root: nextRoot, focusedPaneId: sourcePaneId, maximizedPaneId: null }
            : item
        )
        return { tabs, ...activeFocus(tabs, s.activeTabId, s.activeShellBySession) }
      })
      return moved
    },

    detachPaneToTab: (tabId, paneId) => {
      let createdTabId: string | null = null
      set((s) => {
        const res = detachLeafToTab(s.tabs, tabId, paneId)
        if (!res.detachedTabId) return s
        createdTabId = res.detachedTabId
        return {
          tabs: res.tabs,
          activeTabId: res.detachedTabId,
          ...activeFocus(res.tabs, res.detachedTabId, s.activeShellBySession),
          activeView: 'session'
        }
      })
      return createdTabId
    },

    setTabViewMode: (tabId, viewMode) =>
      set((s) => ({
        tabs: s.tabs.map((item) =>
          item.tabId === tabId ? { ...item, viewMode } : item
        )
      })),

    toggleTabViewMode: (tabId) =>
      set((s) => ({
        tabs: s.tabs.map((item) =>
          item.tabId === tabId
            ? { ...item, viewMode: item.viewMode === 'focus' ? 'split' : 'focus' }
            : item
        )
      })),

    reopenLastClosedTab: async () => {
      const latest = get().closedTabsStack[0]
      return latest ? openLayout(latest) : false
    },

    persistWorkspaceSnapshot: async () => {
      const state = get()
      const cwdByShell = useTelemetryStore.getState().cwdByShell
      const serializedTabs: WorkspaceRestoreSnapshot['tabs'] = []
      let activeIdx = 0
      for (const tab of state.tabs) {
        const layout = serializeSplitNode(tab.root, state.sessionById, cwdByShell)
        if (!layout) continue
        if (tab.tabId === state.activeTabId) {
          activeIdx = serializedTabs.length
        }
        serializedTabs.push({
          title: tab.title,
          pinned: Boolean(tab.pinned),
          viewMode: tab.viewMode ?? 'split',
          layout
        })
      }
      const snapshot: WorkspaceRestoreSnapshot = {
        version: 1,
        activeTabIndex: activeIdx,
        tabs: serializedTabs,
        savedAt: Date.now()
      }
      await saveSessionRestoreSnapshotBridge(
        serializedTabs.length > 0 ? JSON.stringify(snapshot) : ''
      )
    },

    restoreWorkspaceSnapshot: async () => {
      if (get().tabs.length > 0) return 0
      const raw = await loadSessionRestoreSnapshotBridge()
      if (get().tabs.length > 0 || !raw || !raw.trim()) return 0
      let parsed: WorkspaceRestoreSnapshot | null = null
      try {
        parsed = JSON.parse(raw) as WorkspaceRestoreSnapshot
      } catch {
        return 0
      }
      if (!parsed || !Array.isArray(parsed.tabs) || parsed.tabs.length === 0) return 0

      const hostsById = new Map(useHostsStore.getState().hosts.map((h) => [h.id, h]))
      const placeholderSessions: SessionInfo[] = []
      const restoredTabs: WorkspaceTab[] = []

      const placeholderFor = (node: SerializedLeaf) => {
        if (!validRestoreTarget(node)) return undefined
        if (!node.isLocal && (!node.hostId || (hostsById.size > 0 && !hostsById.has(node.hostId)))) {
          return undefined
        }
        const hostSummary = !node.isLocal ? hostsById.get(node.hostId) : undefined
        const placeholderSessionId = nextId(PENDING_SESSION_KIND)
        const placeholder: SessionInfo = {
          sessionId: placeholderSessionId,
          hostId: node.hostId,
          hostName: hostSummary?.name || node.hostName || '终端',
          host: hostSummary?.host || node.host || (node.isLocal ? 'localhost' : ''),
          port: hostSummary?.port || node.port || 22,
          username: hostSummary?.username || node.username || (node.isLocal ? 'local' : ''),
          status: 'disconnected',
          error: '',
          osName: hostSummary?.osHint || '',
          osVersion: '',
          initialCwd: node.container ? '' : node.lastCwd || '',
          isLocal: Boolean(node.isLocal),
          localShell: node.isLocal ? node.hostName : undefined,
          shells: [],
          wsBaseUrl: '',
          wsToken: ''
        }
        placeholderSessions.push(placeholder)
        return placeholder
      }

      let activeIdx = 0
      for (const [index, tabSpec] of parsed.tabs.entries()) {
        if (index === parsed.activeTabIndex) activeIdx = restoredTabs.length
        const root = hydrateLayout(tabSpec.layout, placeholderFor)
        if (!root) continue
        const leaves = collectLeafPanes(root)
        restoredTabs.push({
          tabId: nextId('tab'),
          primarySessionId: leaves[0].sessionId,
          title: tabSpec.title,
          pinned: Boolean(tabSpec.pinned),
          viewMode: tabSpec.viewMode === 'focus' ? 'focus' : 'split',
          root,
          focusedPaneId: leaves[0].paneId,
          maximizedPaneId: null
        })
      }

      if (restoredTabs.length === 0) return 0
      const activeTab = restoredTabs[Math.min(activeIdx, restoredTabs.length - 1)]

      set((s) => {
        const nextPanes = { ...s.panesBySession }
        for (const sess of placeholderSessions) {
          nextPanes[sess.sessionId] = { showFiles: !sess.isLocal, showMonitor: false }
        }
        return {
          sessions: [...s.sessions, ...placeholderSessions],
          sessionById: { ...s.sessionById, ...buildSessionIndex(placeholderSessions) },
          tabs: [...s.tabs, ...restoredTabs],
          activeTabId: activeTab.tabId,
          activeSessionId: deriveTabSessionId(activeTab),
          panesBySession: nextPanes
        }
      })
      return restoredTabs.length
    },

    loadWorkspaceTemplates: async () => {
      const list = await listWorkspaceTemplatesBridge()
      set({ workspaceTemplates: list })
      return list
    },

    saveCurrentTabAsTemplate: async (tabId, name) => {
      const state = get()
      const tab = state.tabs.find((t) => t.tabId === tabId)
      if (!tab) throw new Error('工作区标签不存在')
      const cwdByShell = useTelemetryStore.getState().cwdByShell
      const layout = serializeSplitNode(tab.root, state.sessionById, cwdByShell)
      if (!layout) throw new Error('当前工作区没有可保存的主机会话')
      const hostIds = Array.from(
        new Set(
          collectSerializedLeaves(layout)
            .map((l) => l.hostId)
            .filter(Boolean)
        )
      )
      const saved = await saveWorkspaceTemplateBridge({
        id: tab.templateId || '',
        name: name.trim(),
        hostIds,
        viewMode: tab.viewMode ?? 'split',
        layoutJson: JSON.stringify(layout),
        createdAt: Date.now()
      })
      set((s) => ({
        workspaceTemplates: [
          ...s.workspaceTemplates.filter((item) => item.id !== saved.id),
          saved
        ]
      }))
      return saved
    },

    deleteWorkspaceTemplate: async (templateId) => {
      await deleteWorkspaceTemplateBridge(templateId)
      set((s) => ({
        workspaceTemplates: s.workspaceTemplates.filter((item) => item.id !== templateId)
      }))
    },

    openWorkspaceTemplate: async (templateId) => {
      let tpl = get().workspaceTemplates.find((t) => t.id === templateId)
      if (!tpl) {
        const loaded = await get().loadWorkspaceTemplates()
        tpl = loaded.find((t) => t.id === templateId)
      }
      if (!tpl) throw new Error('工作区模板不存在')

      let parsedLayout: SerializedLayoutNode | null = null
      if (tpl.layoutJson) {
        try {
          parsedLayout = JSON.parse(tpl.layoutJson) as SerializedLayoutNode
        } catch {
          parsedLayout = null
        }
      }
      if (!parsedLayout) {
        const validIds = tpl.hostIds.filter(Boolean).slice(0, MAX_PANES_PER_TAB)
        if (validIds.length === 0) throw new Error('模板中未配置主机')
        const failures = await get().connectHostsStaggered(validIds, { reuseExisting: true })
        if (validIds.every(id => failures.has(id))) throw failures.get(validIds[0])
        return
      }

      const snapshot: ClosedTabSnapshot = {
        id: `template-${templateId}`,
        title: tpl.name,
        pinned: false,
        viewMode: tpl.viewMode === 'focus' ? 'focus' : 'split',
        layout: parsedLayout,
        closedAt: Date.now()
      }
      await openLayout(snapshot)
    },

    toggleBroadcast: () =>
      set((s) => {
        const nextEnabled = !s.broadcast.enabled
        if (!nextEnabled) endBroadcast()
        let nextTargets = s.broadcast.targetPaneIds
        if (nextEnabled && s.broadcast.mode === 'custom' && nextTargets.length === 0) {
          const activeTab = s.tabs.find((t) => t.tabId === s.activeTabId)
          if (activeTab) {
            nextTargets = collectLeafPanes(activeTab.root).map((l) => l.paneId)
          }
        }
        return {
          broadcast: {
            ...s.broadcast, enabled: nextEnabled, targetPaneIds: nextTargets,
            generation: s.broadcast.generation + (nextEnabled ? 1 : 0)
          }
        }
      }),

    setBroadcastEnabled: (enabled) => {
      if (!enabled) endBroadcast()
      set((s) =>
        s.broadcast.enabled === enabled
          ? s
          : { broadcast: { ...s.broadcast, enabled, generation: s.broadcast.generation + (enabled ? 1 : 0) } }
      )
    },

    setBroadcastMode: (mode) =>
      set((s) => {
        if (s.broadcast.mode === mode) return s
        let nextTargets = s.broadcast.targetPaneIds
        if (mode === 'custom' && nextTargets.length === 0) {
          const activeTab = s.tabs.find((t) => t.tabId === s.activeTabId)
          if (activeTab) {
            nextTargets = collectLeafPanes(activeTab.root).map((l) => l.paneId)
          }
        }
        return {
          broadcast: { ...s.broadcast, mode, targetPaneIds: nextTargets }
        }
      }),

    toggleBroadcastTarget: (paneId) =>
      set((s) => {
        const exists = s.broadcast.targetPaneIds.includes(paneId)
        const nextTargets = exists
          ? s.broadcast.targetPaneIds.filter((id) => id !== paneId)
          : [...s.broadcast.targetPaneIds, paneId]
        return {
          broadcast: { ...s.broadcast, targetPaneIds: nextTargets }
        }
      }),

    setBroadcastTargets: (paneIds) =>
      set((s) => {
        const unique = Array.from(new Set(paneIds))
        if (
          unique.length === s.broadcast.targetPaneIds.length &&
          unique.every((id, idx) => id === s.broadcast.targetPaneIds[idx])
        ) {
          return s
        }
        return {
          broadcast: { ...s.broadcast, targetPaneIds: unique }
        }
      }),

    setBroadcastInputMode: (inputMode) =>
      set((s) =>
        s.broadcast.inputMode === inputMode
          ? s
          : { broadcast: { ...s.broadcast, inputMode } }
      ),

    focusedCommandPane: () => activeWorkspacePane() ?? null,
    isCommandTargetOpen: (sessionId, shellId) => {
      const session = get().sessionById[sessionId]
      return session?.status === 'connected' && !closingSessions.has(sessionId) && !closingShells.has(shellId) &&
        session.shells.some(shell => shell.shellId === shellId)
    },

    sendBroadcastInput: (data, sourceShellId) => {
      const state = get()
      if (!data || !sourceShellId || !state.broadcast.enabled || state.broadcast.inputMode !== 'realtime') return 0
      if (activeWorkspacePane()?.shellId !== sourceShellId) return 0
      const targets = currentBroadcastTargets(state)
      const source = targets.find((target) => target.shellId === sourceShellId)
      const handle = getTerminal(sourceShellId)
      if (!source || !handle || !canBroadcast(source) || (handle.sessionId && source.sessionId !== handle.sessionId) ||
          targets.some(requiresBroadcastConfirmation)) return 0
      let sent = 0
      for (const target of targets) {
        if (target.shellId === sourceShellId || !canBroadcast(target)) continue
        if (deliverBroadcastInput(target.shellId, data, target.sessionId) === 'sent') sent++
      }
      return sent
    },

    sendBroadcastLine: (data, scope, previous, confirmed = false) => {
      const state = get()
      if (!data || !state.broadcast.enabled || state.broadcast.inputMode !== 'line' ||
          state.broadcast !== scope.broadcast || !activeWorkspacePane() || state.activeTabId !== scope.tabId) return null
      const targets = currentBroadcastTargets(state)
      const expected = new Map(scope.targets.map((target) => [target.key, target]))
      if (targets.length !== expected.size || targets.some((target) => {
        const original = expected.get(target.key)
        return !original || original.paneId !== target.paneId || original.isProduction !== target.isProduction ||
          original.connected !== target.connected || requiresBroadcastConfirmation(target)
      })) return null
      const result = new Map(previous)
      for (const target of broadcastRecipients(targets, previous)) {
        if (previous && previous.get(target.key) !== 'unavailable' && !confirmed) continue
        const outcome = canBroadcast(target)
          ? deliverBroadcastInput(target.shellId, data, target.sessionId)
          : 'unavailable'
        result.set(target.key, outcome)
      }
      return result
    },

    togglePane: (sessionId, pane) =>
      set((s) => {
        const cur = s.panesBySession[sessionId] ?? { showFiles: true, showMonitor: false }
        return {
          panesBySession: {
            ...s.panesBySession,
            [sessionId]: { ...cur, [pane]: !cur[pane] }
          }
        }
      }),

    setPaneVisibility: (sessionId, pane, visible) =>
      set((s) => {
        const cur = s.panesBySession[sessionId] ?? { showFiles: true, showMonitor: false }
        if (cur[pane] === visible) return s
        return {
          panesBySession: {
            ...s.panesBySession,
            [sessionId]: { ...cur, [pane]: visible }
          }
        }
      })
  }
})

// 自动防抖持久化工作区拓扑（严禁包含任何凭据或密码），页面卸载前即时刷盘
if (typeof window !== 'undefined') {
  let prevTabsRef = useSessionsStore.getState().tabs
  let prevActiveTabId = useSessionsStore.getState().activeTabId
  useSessionsStore.subscribe((state) => {
    if (state.tabs === prevTabsRef && state.activeTabId === prevActiveTabId) return
    prevTabsRef = state.tabs
    prevActiveTabId = state.activeTabId
    if (snapshotPersistTimer !== null) {
      window.clearTimeout(snapshotPersistTimer)
    }
    snapshotPersistTimer = window.setTimeout(() => {
      snapshotPersistTimer = null
      void useSessionsStore.getState().persistWorkspaceSnapshot().catch(() => {})
    }, 900)
  })
  window.addEventListener('beforeunload', () => {
    void useSessionsStore.getState().persistWorkspaceSnapshot().catch(() => {})
  })
}
