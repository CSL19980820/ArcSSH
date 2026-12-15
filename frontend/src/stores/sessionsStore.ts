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
  broadcastInputToTerminals,
  focusTerminal,
  sendInputToTerminal,
  unregisterTerminal,
  writeLocalToTerminal
} from '@/lib/terminalRegistry'
import { useHostsStore } from '@/stores/hostsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import type {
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
/** 重启恢复占位会话的内部状态标记（绝不触发冷启动自动重连风暴） */
export const RESTORED_PLACEHOLDER_MARKER = '__restored_placeholder__'
/** 点击即跳标签的临时占位会话前缀（握手期间使用，避免卡住当前视图） */
export const PENDING_SESSION_PREFIX = 'pending-sess-'
/** 错峰批量建连默认步长（毫秒） */
export const STAGGERED_CONNECT_INTERVAL_MS = 90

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

export interface SplitLeafNode {
  type: 'leaf'
  paneId: string
  sessionId: string
  shellId: string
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
  mode: BroadcastMode
  targetPaneIds: string[]
  inputMode: BroadcastInputMode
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
      lastCwd: trackedCwd || undefined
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
  out: Array<Extract<SerializedLayoutNode, { type: 'leaf' }>> = []
): Array<Extract<SerializedLayoutNode, { type: 'leaf' }>> {
  if (node.type === 'leaf') {
    out.push(node)
    return out
  }
  for (const child of node.children) collectSerializedLeaves(child, out)
  return out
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

function deriveActiveSessionId(tabs: WorkspaceTab[], activeTabId: string | null): string | null {
  if (!activeTabId) return null
  return deriveTabSessionId(tabs.find((t) => t.tabId === activeTabId))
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

function createSingleLeafTab(sessionId: string, shellId: string, title?: string): WorkspaceTab {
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
      shellId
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
  connectHostsStaggered: (hostIds: string[], delayMs?: number) => Promise<void>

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
  openSessionAtPath: (hostId: string, workDir?: string, autoCommand?: string) => Promise<void>
  consumePendingShellCommand: (shellId: string) => string | null

  openExtraShell: (sessionId: string, cols?: number, rows?: number) => Promise<ShellInfo>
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
  sendBroadcastInput: (data: string, sourceShellId?: string) => number

  togglePane: (sessionId: string, pane: 'showFiles' | 'showMonitor') => void
  setPaneVisibility: (sessionId: string, pane: 'showFiles' | 'showMonitor', visible: boolean) => void
}

export const useSessionsStore = create<SessionsState>((set, get) => {
  const cleanupOrphanSessions = async (candidateSessionIds: Iterable<string>) => {
    const referenced = collectReferencedSessionIds(get().tabs)
    const orphans: string[] = []
    const seen = new Set<string>()
    for (const sid of candidateSessionIds) {
      if (!sid || seen.has(sid) || referenced.has(sid)) continue
      seen.add(sid)
      orphans.push(sid)
    }
    await Promise.all(orphans.map((sid) => get().closeSession(sid).catch(() => {})))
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

    connectHostsStaggered: async (hostIds, delayMs = STAGGERED_CONNECT_INTERVAL_MS) => {
      const uniqueIds = Array.from(new Set(hostIds.filter(Boolean)))
      if (uniqueIds.length === 0) return
      const tasks: Array<Promise<unknown>> = []
      for (let i = 0; i < uniqueIds.length; i += 1) {
        if (i > 0 && delayMs > 0) {
          await sleepMs(delayMs)
        }
        tasks.push(
          get()
            .connectHost(uniqueIds[i], { reuseExisting: true })
            .catch(() => {})
        )
      }
      await Promise.allSettled(tasks)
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

      const pendingSessionId = nextId('pending-sess')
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
        const info = await requestConnect()
        const primaryShellId = info.shells[0]?.shellId ?? ''

        const curState = get()
        const stillExists =
          Boolean(curState.sessionById[pendingSessionId]) &&
          curState.tabs.some((tab) =>
            collectLeafPanes(tab.root).some((leaf) => leaf.sessionId === pendingSessionId)
          )
        if (!stillExists) {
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

    reconnectSession: async (sessionId, cols, rows) => {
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
      const isPlaceholder =
        isPendingSessionId(sessionId) ||
        (prevSession.status === 'disconnected' && prevSession.error === RESTORED_PLACEHOLDER_MARKER)
      if (prevSession.isLocal || isPlaceholder) {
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
          const renewed = prevSession.isLocal
            ? await openLocalTerminalBridge(
                prevSession.hostId.replace(/^local:/, ''),
                prevCwd,
                safeCols,
                safeRows
              )
            : await backendApi.connectHostWithSize(prevSession.hostId, safeCols, safeRows)
          const newPrimaryShellId = renewed.shells[0]?.shellId ?? ''
          for (const oldShellId of oldShellIds) {
            unregisterTerminal(oldShellId)
            useTelemetryStore.getState().removeShellCwd(sessionId, oldShellId)
          }
          syncSessionShellCwds(renewed)
          const renewedSeedCwd = resolveShellSeedCwd(renewed)
          const shouldRestoreDir = Boolean(
            !renewed.isLocal && prevCwd && prevCwd.startsWith('/') && prevCwd !== renewedSeedCwd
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
              activeSessionId: deriveActiveSessionId(nextTabs, s.activeTabId),
              activeShellBySession: nextActiveShells,
              panesBySession: nextPanes,
              targetDirBySession: nextTargetDirs
            }
          })
          if (shouldRestoreDir && newPrimaryShellId) {
            const cdCmd = `cd '${prevCwd.replace(/'/g, "'\\''")}'\r`
            window.setTimeout(() => {
              if (!sendInputToTerminal(newPrimaryShellId, cdCmd)) {
                set((s) => ({
                  pendingCmdByShell: { ...s.pendingCmdByShell, [newPrimaryShellId]: cdCmd }
                }))
              }
            }, 320)
          }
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

      for (const oldShellId of oldShellIds) {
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

      try {
        const renewed = await backendApi.reconnectSession(sessionId, safeCols, safeRows)
        const newPrimaryShellId = renewed.shells[0]?.shellId ?? ''

        // 收集所有标签中绑定该 sessionId 的全部叶子窗格，保持各 paneId 稳定不变
        const boundLeaves: SplitLeafNode[] = []
        for (const tab of get().tabs) {
          for (const leaf of collectLeafPanes(tab.root)) {
            if (leaf.sessionId === sessionId) {
              boundLeaves.push(leaf)
            }
          }
        }

        const mergedShells: ShellInfo[] = [...renewed.shells]
        const paneToShellId = new Map<string, string>()

        if (boundLeaves.length >= 1) {
          paneToShellId.set(boundLeaves[0].paneId, newPrimaryShellId)
        }

        // 第 2..N 个绑定同会话的辅助分屏叶子并发创建独立子 shell，彻底避免共享同一 shellId 互抢 DOM
        if (boundLeaves.length > 1) {
          const extraLeaves = boundLeaves.slice(1)
          const extraResults = await Promise.allSettled(
            extraLeaves.map(() => backendApi.openShellWithSize(sessionId, safeCols, safeRows))
          )
          extraResults.forEach((res, idx) => {
            const leaf = extraLeaves[idx]
            if (res.status === 'fulfilled' && res.value?.shellId) {
              const extraShell = res.value
              if (!mergedShells.some((sh) => sh.shellId === extraShell.shellId)) {
                mergedShells.push(extraShell)
              }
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

        const finalSession: SessionInfo = { ...renewed, shells: mergedShells }
        const liveNewShellIds = new Set(mergedShells.map((sh) => sh.shellId))

        // 清理旧 shell 句柄映射与目录记录（新 shellId 由终端组件按需注册）
        for (const oldShellId of oldShellIds) {
          if (!liveNewShellIds.has(oldShellId)) {
            unregisterTerminal(oldShellId)
            useTelemetryStore.getState().removeShellCwd(sessionId, oldShellId)
          }
        }
        syncSessionShellCwds(finalSession)

        const renewedPrimaryCwd = resolveShellSeedCwd(finalSession)
        const shouldRestoreDir = Boolean(prevCwd && prevCwd !== renewedPrimaryCwd)

        // 原地保留全部标签与分屏窗格 paneId，将各叶子重绑到各自独立的新 shellId
        set((s) => {
          if (!s.sessionById[sessionId]) return s

          const nextTabs = s.tabs.map((tab) => {
            const nextRoot = mapLeavesInTree(tab.root, (leaf) => {
              if (leaf.sessionId !== sessionId) return leaf
              const assignedShellId = paneToShellId.has(leaf.paneId)
                ? paneToShellId.get(leaf.paneId)!
                : ''
              return { ...leaf, shellId: assignedShellId }
            })
            return nextRoot === tab.root ? tab : { ...tab, root: nextRoot }
          })

          const activeTab = nextTabs.find((t) => t.tabId === s.activeTabId)
          const activeLeaf = activeTab ? findLeafPane(activeTab.root, activeTab.focusedPaneId) : null
          const nextActiveShellId =
            activeLeaf && activeLeaf.sessionId === sessionId && activeLeaf.shellId
              ? activeLeaf.shellId
              : newPrimaryShellId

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

        return finalSession
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        for (const oldShellId of oldShellIds) {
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
    },

    openSessionAtPath: async (hostId, workDir, autoCommand) => {
      const existing = get().sessions.find((s) => s.hostId === hostId && s.status === 'connected')
      let targetSession = existing
      if (!existing) {
        targetSession = await get().connectHost(hostId, { openFiles: true, openMonitor: false })
      } else {
        get().switchToSession(existing.sessionId)
      }
      if (!targetSession) return

      const sid = targetSession.sessionId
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
      if (autoCommand) {
        const shellId =
          get().activeShellBySession[sid] || targetSession.shells[0]?.shellId || ''
        if (shellId) {
          if (!sendInputToTerminal(shellId, autoCommand)) {
            set((s) => ({
              pendingCmdByShell: { ...s.pendingCmdByShell, [shellId]: autoCommand }
            }))
          }
        }
      }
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

    openExtraShell: async (sessionId, cols, rows) => {
      const shell =
        cols && rows && cols > 0 && rows > 0
          ? await backendApi.openShellWithSize(sessionId, cols, rows)
          : await backendApi.openShell(sessionId)

      syncSingleShellCwd(sessionId, shell, get().sessionById[sessionId]?.initialCwd)

      set((s) => {
        const existing = s.sessionById[sessionId]
        if (!existing) return s
        const updated: SessionInfo = { ...existing, shells: [...existing.shells, shell] }
        return {
          sessions: s.sessions.map((item) => (item.sessionId === sessionId ? updated : item)),
          sessionById: { ...s.sessionById, [sessionId]: updated },
          activeShellBySession: { ...s.activeShellBySession, [sessionId]: shell.shellId }
        }
      })
      return shell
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
      const shell = await backendApi.openContainerShell(
        sessionId,
        runtimeName,
        containerId,
        preferredShell,
        cols,
        rows
      )
      const label = containerName.trim()
        ? `容器:${containerName.trim()}`
        : shell.title || `容器:${containerId.slice(0, 12)}`
      const tab = createSingleLeafTab(sessionId, shell.shellId, label)

      set((s) => {
        const existing = s.sessionById[sessionId]
        if (!existing) return s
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
      await backendApi.closeShell(sessionId, shellId)
      unregisterTerminal(shellId)
      useTelemetryStore.getState().removeShellCwd(sessionId, shellId)

      set((s) => {
        const existing = s.sessionById[sessionId]
        if (!existing) return s
        const remainingShells = existing.shells.filter((sh) => sh.shellId !== shellId)
        const updated: SessionInfo = { ...existing, shells: remainingShells }
        const fallbackShellId = remainingShells[0]?.shellId ?? ''
        const curActive = s.activeShellBySession[sessionId]
        const nextActive = curActive === shellId ? fallbackShellId : curActive

        const nextTabs = s.tabs.map((tab) => {
          const nextRoot = mapLeavesInTree(tab.root, (leaf) => {
            if (leaf.sessionId === sessionId && leaf.shellId === shellId) {
              return { ...leaf, shellId: fallbackShellId }
            }
            return leaf
          })
          return nextRoot === tab.root ? tab : { ...tab, root: nextRoot }
        })

        return {
          sessions: s.sessions.map((item) => (item.sessionId === sessionId ? updated : item)),
          sessionById: { ...s.sessionById, [sessionId]: updated },
          tabs: nextTabs,
          activeShellBySession: { ...s.activeShellBySession, [sessionId]: nextActive }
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
      const isPlaceholder =
        isPendingSessionId(sessionId) ||
        (target?.status === 'disconnected' && target?.error === RESTORED_PLACEHOLDER_MARKER)
      try {
        if (target?.isLocal) {
          await closeLocalTerminalBridge(sessionId)
        } else if (!isPlaceholder) {
          await backendApi.closeSession(sessionId)
        }
      } finally {
        if (target) {
          for (const sh of target.shells) unregisterTerminal(sh.shellId)
        }
        useTelemetryStore.getState().clearSessionTelemetry(sessionId)
        useUiStore.getState().clearSessionEditors(sessionId)

        set((s) => {
          const remainingSessions = s.sessions.filter((item) => item.sessionId !== sessionId)
          const nextSessionById = buildSessionIndex(remainingSessions)
          const nextActiveShells = { ...s.activeShellBySession }
          const nextPanes = { ...s.panesBySession }
          const nextDirs = { ...s.targetDirBySession }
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
          const nextTargets = s.broadcast.targetPaneIds.filter((id) => validPaneIds.has(id))

          return {
            sessions: remainingSessions,
            sessionById: nextSessionById,
            tabs: nextTabs,
            activeTabId: nextActiveTabId,
            activeSessionId: deriveActiveSessionId(nextTabs, nextActiveTabId),
            activeView: nextView,
            activeShellBySession: nextActiveShells,
            panesBySession: nextPanes,
            targetDirBySession: nextDirs,
            broadcast: { ...s.broadcast, targetPaneIds: nextTargets }
          }
        })
      }
    },

    switchToTab: (tabId) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.tabId === tabId)
        if (!tab) return s
        const activeSessionId = deriveTabSessionId(tab)
        if (
          s.activeTabId === tabId &&
          s.activeSessionId === activeSessionId &&
          s.activeView === 'session'
        ) {
          return s
        }
        return {
          activeTabId: tabId,
          activeSessionId,
          activeView: 'session'
        }
      }),

    switchToSession: (sessionId) =>
      set((s) => {
        const existingTab = s.tabs.find((tab) =>
          collectLeafPanes(tab.root).some((leaf) => leaf.sessionId === sessionId)
        )
        if (existingTab) {
          const hitLeaf = collectLeafPanes(existingTab.root).find(
            (leaf) => leaf.sessionId === sessionId
          )
          const nextTabs =
            hitLeaf && hitLeaf.paneId !== existingTab.focusedPaneId
              ? s.tabs.map((t) =>
                  t.tabId === existingTab.tabId ? { ...t, focusedPaneId: hitLeaf.paneId } : t
                )
              : s.tabs
          if (
            nextTabs === s.tabs &&
            s.activeTabId === existingTab.tabId &&
            s.activeSessionId === sessionId &&
            s.activeView === 'session'
          ) {
            return s
          }
          return {
            tabs: nextTabs,
            activeTabId: existingTab.tabId,
            activeSessionId: sessionId,
            activeView: 'session'
          }
        }

        const session = s.sessionById[sessionId]
        if (!session) return s
        const shellId = s.activeShellBySession[sessionId] || session.shells[0]?.shellId || ''
        const createdTab = createSingleLeafTab(sessionId, shellId)
        return {
          tabs: [...s.tabs, createdTab],
          activeTabId: createdTab.tabId,
          activeSessionId: sessionId,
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
      const state = get()
      const idx = state.tabs.findIndex((t) => t.tabId === tabId)
      if (idx < 0) return false
      const targetTab = state.tabs[idx]
      if (targetTab.pinned && !options?.force) return false

      const cwdByShell = useTelemetryStore.getState().cwdByShell
      const closedLayout = serializeSplitNode(targetTab.root, state.sessionById, cwdByShell)
      const closedEntry: ClosedTabSnapshot | null = closedLayout
        ? {
            id: nextId('closed'),
            title: targetTab.title,
            pinned: false,
            viewMode: targetTab.viewMode,
            layout: closedLayout,
            closedAt: Date.now()
          }
        : null

      const candidateSessions = collectLeafPanes(targetTab.root).map((l) => l.sessionId)

      set((s) => {
        const nextTabs = s.tabs.filter((t) => t.tabId !== tabId)
        let nextActiveTabId = s.activeTabId
        let nextView = s.activeView
        if (s.activeTabId === tabId) {
          const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null
          nextActiveTabId = fallback?.tabId ?? null
          if (!nextActiveTabId && nextView === 'session') {
            nextView = 'hosts'
          }
        }
        const validPaneIds = collectAllPaneIds(nextTabs)
        const nextClosed = closedEntry
          ? [closedEntry, ...s.closedTabsStack].slice(0, MAX_CLOSED_TABS)
          : s.closedTabsStack
        return {
          tabs: nextTabs,
          activeTabId: nextActiveTabId,
          activeSessionId: deriveActiveSessionId(nextTabs, nextActiveTabId),
          activeView: nextView,
          closedTabsStack: nextClosed,
          broadcast: {
            ...s.broadcast,
            targetPaneIds: s.broadcast.targetPaneIds.filter((id) => validPaneIds.has(id))
          }
        }
      })

      await cleanupOrphanSessions(candidateSessions)
      return true
    },

    closeOtherTabs: async (tabId) => {
      const state = get()
      if (!state.tabs.some((t) => t.tabId === tabId)) return
      const removedTabs = state.tabs.filter((t) => t.tabId !== tabId && !t.pinned)
      if (removedTabs.length === 0) return

      const cwdByShell = useTelemetryStore.getState().cwdByShell
      const newClosed: ClosedTabSnapshot[] = []
      const candidateSessions: string[] = []
      for (const tab of removedTabs) {
        const layout = serializeSplitNode(tab.root, state.sessionById, cwdByShell)
        if (layout) {
          newClosed.unshift({
            id: nextId('closed'),
            title: tab.title,
            pinned: false,
            viewMode: tab.viewMode,
            layout,
            closedAt: Date.now()
          })
        }
        for (const leaf of collectLeafPanes(tab.root)) {
          candidateSessions.push(leaf.sessionId)
        }
      }

      set((s) => {
        const nextTabs = s.tabs.filter((t) => t.tabId === tabId || t.pinned)
        const nextActiveTabId = nextTabs.some((t) => t.tabId === s.activeTabId)
          ? s.activeTabId
          : tabId
        const validPaneIds = collectAllPaneIds(nextTabs)
        return {
          tabs: nextTabs,
          activeTabId: nextActiveTabId,
          activeSessionId: deriveActiveSessionId(nextTabs, nextActiveTabId),
          closedTabsStack: [...newClosed, ...s.closedTabsStack].slice(0, MAX_CLOSED_TABS),
          broadcast: {
            ...s.broadcast,
            targetPaneIds: s.broadcast.targetPaneIds.filter((id) => validPaneIds.has(id))
          }
        }
      })

      await cleanupOrphanSessions(candidateSessions)
    },

    closeTabsToRight: async (tabId) => {
      const state = get()
      const idx = state.tabs.findIndex((t) => t.tabId === tabId)
      if (idx < 0 || idx >= state.tabs.length - 1) return

      const removedTabs = state.tabs.slice(idx + 1).filter((t) => !t.pinned)
      if (removedTabs.length === 0) return

      const cwdByShell = useTelemetryStore.getState().cwdByShell
      const newClosed: ClosedTabSnapshot[] = []
      const removedIds = new Set(removedTabs.map((t) => t.tabId))
      const candidateSessions: string[] = []
      for (const tab of removedTabs) {
        const layout = serializeSplitNode(tab.root, state.sessionById, cwdByShell)
        if (layout) {
          newClosed.unshift({
            id: nextId('closed'),
            title: tab.title,
            pinned: false,
            viewMode: tab.viewMode,
            layout,
            closedAt: Date.now()
          })
        }
        for (const leaf of collectLeafPanes(tab.root)) {
          candidateSessions.push(leaf.sessionId)
        }
      }

      set((s) => {
        const nextTabs = s.tabs.filter((t) => !removedIds.has(t.tabId))
        const nextActiveTabId =
          s.activeTabId && !removedIds.has(s.activeTabId) ? s.activeTabId : tabId
        const validPaneIds = collectAllPaneIds(nextTabs)
        return {
          tabs: nextTabs,
          activeTabId: nextActiveTabId,
          activeSessionId: deriveActiveSessionId(nextTabs, nextActiveTabId),
          closedTabsStack: [...newClosed, ...s.closedTabsStack].slice(0, MAX_CLOSED_TABS),
          broadcast: {
            ...s.broadcast,
            targetPaneIds: s.broadcast.targetPaneIds.filter((id) => validPaneIds.has(id))
          }
        }
      })

      await cleanupOrphanSessions(candidateSessions)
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
        shellId: newShellId
      }

      set((s) => {
        const nextTabs = s.tabs.map((item) => {
          if (item.tabId !== tabId) return item
          if (countLeafPanes(item.root) >= MAX_PANES_PER_TAB) return item
          const nextRoot = splitLeafInTree(item.root, paneId, direction, newLeaf)
          if (nextRoot === item.root) return item
          return {
            ...item,
            root: nextRoot,
            focusedPaneId: newPaneId,
            maximizedPaneId: null
          }
        })
        return {
          tabs: nextTabs,
          activeSessionId: deriveActiveSessionId(nextTabs, s.activeTabId)
        }
      })

      return newPaneId
    },

    closePane: async (tabId, paneId) => {
      const state = get()
      const tab = state.tabs.find((t) => t.tabId === tabId)
      if (!tab) return

      const leaves = collectLeafPanes(tab.root)
      if (leaves.length <= 1) {
        await get().closeTab(tabId)
        return
      }

      const closingLeaf = leaves.find((l) => l.paneId === paneId)
      if (!closingLeaf) return
      const closingIdx = leaves.findIndex((l) => l.paneId === paneId)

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
          activeSessionId: deriveActiveSessionId(nextTabs, s.activeTabId),
          broadcast: {
            ...s.broadcast,
            targetPaneIds: s.broadcast.targetPaneIds.filter((id) => id !== paneId)
          }
        }
      })

      // 若原会话不再被任何窗格引用，则关闭该会话；否则若该子终端不再被引用且会话有多个子终端，则关闭孤儿子终端
      const postState = get()
      const referencedSessions = collectReferencedSessionIds(postState.tabs)
      if (!referencedSessions.has(closingLeaf.sessionId)) {
        await get().closeSession(closingLeaf.sessionId).catch(() => {})
        return
      }

      const referencedShells = collectReferencedShellIds(postState.tabs)
      const ownerSession = postState.sessionById[closingLeaf.sessionId]
      if (
        closingLeaf.shellId &&
        ownerSession &&
        ownerSession.shells.length > 1 &&
        !referencedShells.has(closingLeaf.shellId)
      ) {
        await get().closeShell(closingLeaf.sessionId, closingLeaf.shellId).catch(() => {})
      }
    },

    focusPane: (tabId, paneId) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.tabId === tabId)
        if (!tab) return s
        const targetLeaf = findLeafPane(tab.root, paneId)
        if (!targetLeaf) return s
        const nextActiveSessionId =
          s.activeTabId === tabId ? targetLeaf.sessionId : s.activeSessionId
        const shellUnchanged =
          !targetLeaf.shellId || s.activeShellBySession[targetLeaf.sessionId] === targetLeaf.shellId
        if (
          tab.focusedPaneId === paneId &&
          s.activeSessionId === nextActiveSessionId &&
          shellUnchanged
        ) {
          return s
        }
        const nextTabs =
          tab.focusedPaneId === paneId
            ? s.tabs
            : s.tabs.map((item) =>
                item.tabId === tabId ? { ...item, focusedPaneId: paneId } : item
              )
        return {
          tabs: nextTabs,
          activeSessionId: nextActiveSessionId,
          activeShellBySession: shellUnchanged
            ? s.activeShellBySession
            : {
                ...s.activeShellBySession,
                [targetLeaf.sessionId]: targetLeaf.shellId
              }
        }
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
          activeSessionId:
            s.activeTabId === tabId ? targetLeaf.sessionId : s.activeSessionId
        }
      }),

    replacePaneSession: (tabId, paneId, sessionId, shellId) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.tabId === tabId)
        if (!tab) return s
        const nextRoot = mapLeavesInTree(tab.root, (leaf) =>
          leaf.paneId === paneId ? { ...leaf, sessionId, shellId } : leaf
        )
        if (nextRoot === tab.root) return s
        const nextTabs = s.tabs.map((item) =>
          item.tabId === tabId ? { ...item, root: nextRoot } : item
        )
        return {
          tabs: nextTabs,
          activeSessionId: deriveActiveSessionId(nextTabs, s.activeTabId),
          activeShellBySession: {
            ...s.activeShellBySession,
            [sessionId]: shellId
          }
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
        return {
          tabs: s.tabs.map((item) =>
            item.tabId === tabId
              ? { ...item, root: nextRoot, focusedPaneId: sourcePaneId, maximizedPaneId: null }
              : item
          )
        }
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
          activeSessionId: deriveActiveSessionId(res.tabs, res.detachedTabId),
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
      const stack = get().closedTabsStack
      if (stack.length === 0) return false
      const [latest, ...rest] = stack
      set({ closedTabsStack: rest })

      const serializedLeaves = collectSerializedLeaves(latest.layout)
      if (serializedLeaves.length === 0) return false

      // 按 90ms 错峰顺序重建被关闭标签里的所有叶子会话
      const createdSessions: Array<{
        leaf: Extract<SerializedLayoutNode, { type: 'leaf' }>
        session: SessionInfo
        shellId: string
      }> = []

      for (let i = 0; i < serializedLeaves.length; i += 1) {
        const leaf = serializedLeaves[i]
        if (i > 0) await sleepMs(STAGGERED_CONNECT_INTERVAL_MS)
        try {
          const sess = leaf.isLocal
            ? await openLocalTerminalBridge(leaf.localShellId || '', leaf.lastCwd || '')
            : await backendApi.connectHost(leaf.hostId)
          const shId = sess.shells[0]?.shellId ?? ''
          createdSessions.push({ leaf, session: sess, shellId: shId })
        } catch {
          // 单台失败继续恢复其余窗格
        }
      }
      if (createdSessions.length === 0) return false

      let leafCursor = 0
      const buildLiveNode = (node: SerializedLayoutNode): SplitNode | null => {
        if (node.type === 'leaf') {
          const item = createdSessions[leafCursor]
          leafCursor += 1
          if (!item) return null
          return {
            type: 'leaf',
            paneId: nextId('pane'),
            sessionId: item.session.sessionId,
            shellId: item.shellId
          }
        }
        const children: SplitNode[] = []
        for (const child of node.children) {
          const built = buildLiveNode(child)
          if (built) children.push(built)
        }
        if (children.length === 0) return null
        if (children.length === 1) return children[0]
        return {
          type: 'split',
          splitId: nextId('split'),
          direction: node.direction,
          sizes:
            node.sizes && node.sizes.length === children.length
              ? normalizeSizes(node.sizes, children.length)
              : undefined,
          children
        }
      }

      const liveRoot = buildLiveNode(latest.layout)
      if (!liveRoot) return false
      const liveLeaves = collectLeafPanes(liveRoot)
      const restoredTab: WorkspaceTab = {
        tabId: nextId('tab'),
        primarySessionId: liveLeaves[0].sessionId,
        title: latest.title,
        pinned: Boolean(latest.pinned),
        viewMode: latest.viewMode ?? 'split',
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
        for (const item of createdSessions) {
          syncSessionShellCwds(item.session)
          nextSessions.push(item.session)
          nextById[item.session.sessionId] = item.session
          nextActiveShells[item.session.sessionId] = item.shellId
          nextPanes[item.session.sessionId] = {
            showFiles: !item.session.isLocal,
            showMonitor: false
          }
          const sessionSeedCwd = resolveShellSeedCwd(item.session)
          if (
            !item.session.isLocal &&
            item.leaf.lastCwd &&
            item.leaf.lastCwd.startsWith('/') &&
            item.leaf.lastCwd !== sessionSeedCwd &&
            item.shellId
          ) {
            nextPending[item.shellId] = `cd '${item.leaf.lastCwd.replace(/'/g, "'\\''")}'\r`
          }
        }
        return {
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
      if (!raw || !raw.trim()) return 0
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

      const hydratePlaceholderNode = (node: SerializedLayoutNode): SplitNode | null => {
        if (node.type === 'leaf') {
          if (!node.isLocal && (!node.hostId || (hostsById.size > 0 && !hostsById.has(node.hostId)))) {
            return null
          }
          const hostSummary = !node.isLocal ? hostsById.get(node.hostId) : undefined
          const placeholderSessionId = nextId('restored')
          const placeholder: SessionInfo = {
            sessionId: placeholderSessionId,
            hostId: node.hostId,
            hostName: hostSummary?.name || node.hostName || '终端',
            host: hostSummary?.host || node.host || (node.isLocal ? 'localhost' : ''),
            port: hostSummary?.port || node.port || 22,
            username: hostSummary?.username || node.username || (node.isLocal ? 'local' : ''),
            status: 'disconnected',
            error: RESTORED_PLACEHOLDER_MARKER,
            osName: hostSummary?.osHint || '',
            osVersion: '',
            initialCwd: node.lastCwd || '',
            isLocal: Boolean(node.isLocal),
            localShell: node.isLocal ? node.hostName : undefined,
            shells: [],
            wsBaseUrl: '',
            wsToken: ''
          }
          placeholderSessions.push(placeholder)
          return {
            type: 'leaf',
            paneId: nextId('pane'),
            sessionId: placeholderSessionId,
            shellId: ''
          }
        }
        const children: SplitNode[] = []
        for (const child of node.children) {
          const built = hydratePlaceholderNode(child)
          if (built) children.push(built)
        }
        if (children.length === 0) return null
        if (children.length === 1) return children[0]
        return {
          type: 'split',
          splitId: nextId('split'),
          direction: node.direction,
          sizes:
            node.sizes && node.sizes.length === children.length
              ? normalizeSizes(node.sizes, children.length)
              : undefined,
          children
        }
      }

      for (const tabSpec of parsed.tabs) {
        const root = hydratePlaceholderNode(tabSpec.layout)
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
      const activeTab =
        restoredTabs[Math.max(0, Math.min(parsed.activeTabIndex || 0, restoredTabs.length - 1))] ??
        restoredTabs[0]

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
        await get().connectHostsStaggered(validIds, STAGGERED_CONNECT_INTERVAL_MS)
        return
      }

      const snapshot: ClosedTabSnapshot = {
        id: nextId('tpl-open'),
        title: tpl.name,
        pinned: false,
        viewMode: tpl.viewMode === 'focus' ? 'focus' : 'split',
        layout: parsedLayout,
        closedAt: Date.now()
      }
      set((s) => ({ closedTabsStack: [snapshot, ...s.closedTabsStack] }))
      await get().reopenLastClosedTab()
    },

    toggleBroadcast: () =>
      set((s) => {
        const nextEnabled = !s.broadcast.enabled
        let nextTargets = s.broadcast.targetPaneIds
        if (nextEnabled && s.broadcast.mode === 'custom' && nextTargets.length === 0) {
          const activeTab = s.tabs.find((t) => t.tabId === s.activeTabId)
          if (activeTab) {
            nextTargets = collectLeafPanes(activeTab.root).map((l) => l.paneId)
          }
        }
        return {
          broadcast: { ...s.broadcast, enabled: nextEnabled, targetPaneIds: nextTargets }
        }
      }),

    setBroadcastEnabled: (enabled) =>
      set((s) =>
        s.broadcast.enabled === enabled
          ? s
          : { broadcast: { ...s.broadcast, enabled } }
      ),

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

    sendBroadcastInput: (data, sourceShellId) => {
      if (!data) return 0
      const state = get()
      if (!state.broadcast.enabled) return 0

      const targetShellIds: string[] = []
      if (state.broadcast.mode === 'tab') {
        const activeTab = state.tabs.find((t) => t.tabId === state.activeTabId)
        if (!activeTab) return 0
        for (const leaf of collectLeafPanes(activeTab.root)) {
          targetShellIds.push(leaf.shellId)
        }
      } else {
        const allowed = new Set(state.broadcast.targetPaneIds)
        if (allowed.size === 0) return 0
        for (const tab of state.tabs) {
          for (const leaf of collectLeafPanes(tab.root)) {
            if (allowed.has(leaf.paneId)) {
              targetShellIds.push(leaf.shellId)
            }
          }
        }
      }

      return broadcastInputToTerminals(targetShellIds, data, sourceShellId)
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
