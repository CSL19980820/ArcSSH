import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { fitTerminal, focusTerminal } from '@/lib/terminalRegistry'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import type { ShellInfo } from '@/types/arcssh'
import { TerminalPane } from '@/components/terminal/TerminalPane'

export interface TerminalPaneSlotProps {
  paneId: string
  sessionId: string
  shellId: string
  visible: boolean
  focused: boolean
  inBroadcast: boolean
  isMultiPane: boolean
  isMaximized: boolean
}

export interface PaneSlotMeta {
  paneId: string
  sessionId: string
  shellId: string
  visible: boolean
  focused: boolean
  inBroadcast: boolean
  isMultiPane: boolean
  isMaximized: boolean
}

export type ShellSlotMeta = PaneSlotMeta

const DEFAULT_SLOT_META: PaneSlotMeta = {
  paneId: '',
  sessionId: '',
  shellId: '',
  visible: false,
  focused: false,
  inBroadcast: false,
  isMultiPane: false,
  isMaximized: false
}

// 按稳定的 paneId 持久化维护唯一 DOM 容器：
// 1. 切换标签、调整分屏树、最大化/还原或原地重连更换 shellId 时，原 xterm 实例与屏幕历史 100% 保留；
// 2. 同会话多分屏重连时每个 paneId 独占各自容器，彻底杜绝多窗格互抢 DOM 变空白；
// 3. 切焦点不触发 DOM 拆插与停放区搬运，零抖动闪烁。
const hostDivs = new Map<string, HTMLDivElement>()
const slotMetaMap = new Map<string, PaneSlotMeta>()
const slotMetaListeners = new Map<string, Set<() => void>>()
let parkingDiv: HTMLDivElement | null = null

function getOrCreateHostDiv(paneId: string): HTMLDivElement {
  let el = hostDivs.get(paneId)
  if (!el) {
    el = document.createElement('div')
    el.className = 'h-full w-full min-h-0 min-w-0'
    hostDivs.set(paneId, el)
  }
  return el
}

function parkHostDiv(paneId: string): void {
  const el = hostDivs.get(paneId)
  if (!el || !parkingDiv) return
  if (el.parentElement !== parkingDiv) {
    parkingDiv.appendChild(el)
  }
}

function notifySlotMeta(paneId: string): void {
  const set = slotMetaListeners.get(paneId)
  if (!set) return
  for (const fn of set) fn()
}

function setPaneSlotMeta(paneId: string, next: PaneSlotMeta): void {
  if (!paneId) return
  const prev = slotMetaMap.get(paneId)
  if (
    prev &&
    prev.paneId === next.paneId &&
    prev.sessionId === next.sessionId &&
    prev.shellId === next.shellId &&
    prev.visible === next.visible &&
    prev.focused === next.focused &&
    prev.inBroadcast === next.inBroadcast &&
    prev.isMultiPane === next.isMultiPane &&
    prev.isMaximized === next.isMaximized
  ) {
    return
  }
  slotMetaMap.set(paneId, next)
  notifySlotMeta(paneId)
}

function markPaneSlotHidden(paneId: string): void {
  if (!paneId) return
  const prev = slotMetaMap.get(paneId)
  if (!prev || (!prev.visible && !prev.focused)) return
  slotMetaMap.set(paneId, {
    ...prev,
    visible: false,
    focused: false
  })
  notifySlotMeta(paneId)
}

function subscribePaneSlotMeta(paneId: string, listener: () => void): () => void {
  if (!paneId) return () => {}
  let set = slotMetaListeners.get(paneId)
  if (!set) {
    set = new Set()
    slotMetaListeners.set(paneId, set)
  }
  set.add(listener)
  return () => {
    const cur = slotMetaListeners.get(paneId)
    if (!cur) return
    cur.delete(listener)
    if (cur.size === 0) slotMetaListeners.delete(paneId)
  }
}

function getPaneSlotMetaSnapshot(paneId: string): PaneSlotMeta {
  if (!paneId) return DEFAULT_SLOT_META
  return slotMetaMap.get(paneId) ?? DEFAULT_SLOT_META
}

/**
 * 按单个 paneId 精准订阅当前分屏槽位状态，任意窗格更新绝不影响其他终端重渲染。
 */
export function usePaneSlotMeta(paneId: string): PaneSlotMeta {
  const subscribe = useCallback(
    (cb: () => void) => subscribePaneSlotMeta(paneId, cb),
    [paneId]
  )
  const getSnapshot = useCallback(() => getPaneSlotMetaSnapshot(paneId), [paneId])
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_SLOT_META)
}

/** 兼容旧命名导出 */
export const useShellSlotMeta = usePaneSlotMeta

/**
 * 自由分屏窗格槽位：将对应 paneId 的持久化终端 DOM 无缝挂载到当前分屏节点中。
 */
export const TerminalPaneSlot = React.memo(function TerminalPaneSlot({
  paneId,
  sessionId,
  shellId,
  visible,
  focused,
  inBroadcast,
  isMultiPane,
  isMaximized
}: TerminalPaneSlotProps) {
  const slotRef = useRef<HTMLDivElement | null>(null)
  const shellIdRef = useRef(shellId)
  shellIdRef.current = shellId

  // 同步当前槽位元信息到对应 pane 的 TerminalPane（零全局状态污染）
  useLayoutEffect(() => {
    if (!paneId) return
    setPaneSlotMeta(paneId, {
      paneId,
      sessionId,
      shellId,
      visible,
      focused,
      inBroadcast,
      isMultiPane,
      isMaximized
    })
  }, [paneId, sessionId, shellId, visible, focused, inBroadcast, isMultiPane, isMaximized])

  // 搬运容器 DOM：依赖严格收窄为 [paneId, visible]，切焦点与重连换 shellId 绝不拆插 DOM 造成抖动
  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!paneId || !slot) return

    if (!visible) {
      const host = hostDivs.get(paneId)
      if (host && host.parentElement === slot) {
        parkHostDiv(paneId)
      }
      return
    }

    const host = getOrCreateHostDiv(paneId)
    if (host.parentElement !== slot) {
      slot.appendChild(host)
    }

    const rafId = requestAnimationFrame(() => {
      if (shellIdRef.current) {
        fitTerminal(shellIdRef.current)
      }
    })

    return () => {
      cancelAnimationFrame(rafId)
      // 仅当 host 仍停留在本槽位时迁回停放区，防止分屏重排瞬间误移走已被新槽位接管的节点
      if (host.parentElement === slot) {
        parkHostDiv(paneId)
        markPaneSlotHidden(paneId)
      }
    }
  }, [paneId, visible])

  // 聚焦逻辑独立于 DOM 搬运之外：切焦点 0 次 DOM 拆插，且避免抢走输入框焦点
  useEffect(() => {
    if (!visible || !focused || !shellId) return
    const rafId = requestAnimationFrame(() => {
      const activeTag = document.activeElement?.tagName
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return
      focusTerminal(shellId)
    })
    return () => cancelAnimationFrame(rafId)
  }, [visible, focused, shellId])

  return (
    <div
      ref={slotRef}
      data-pane-id={paneId}
      data-shell-id={shellId}
      className="h-full w-full min-h-0 min-w-0 overflow-hidden"
    />
  )
})

/**
 * 过渡兼容别名：保留旧版按 sessionId 挂载调用方式，内部查找对应窗格叶子。
 */
export function TerminalSlot({ sessionId, active }: { sessionId: string; active: boolean }) {
  const leafInfo = useSessionsStore((s) => {
    for (const tab of s.tabs) {
      const leaf = collectLeafPanes(tab.root).find((l) => l.sessionId === sessionId)
      if (leaf) return leaf
    }
    const fallbackShell =
      s.activeShellBySession[sessionId] || s.sessionById[sessionId]?.shells[0]?.shellId || ''
    return fallbackShell
      ? { paneId: `legacy-${sessionId}`, sessionId, shellId: fallbackShell }
      : null
  })

  if (!leafInfo) return <div className="h-full w-full min-h-0 min-w-0" />
  return (
    <TerminalPaneSlot
      paneId={leafInfo.paneId}
      sessionId={leafInfo.sessionId}
      shellId={leafInfo.shellId}
      visible={active}
      focused={active}
      inBroadcast={false}
      isMultiPane={false}
      isMaximized={false}
    />
  )
}

interface LivePaneEntry {
  paneId: string
  sessionId: string
  shellId: string
  shell: ShellInfo | null
}

/**
 * 持久化终端宿主：全局按稳定 paneId 挂载所有分屏窗格终端实例。
 * 切换标签、自由分屏重组或原地重连更换 shellId 时，原 xterm 实例与屏幕历史 100% 留存且绝不互抢 DOM。
 */
export function PersistentTerminalHost() {
  const tabs = useSessionsStore((s) => s.tabs)
  const sessionById = useSessionsStore((s) => s.sessionById)

  const livePanes = useMemo<LivePaneEntry[]>(() => {
    const out: LivePaneEntry[] = []
    const seen = new Set<string>()
    for (const tab of tabs) {
      for (const leaf of collectLeafPanes(tab.root)) {
        if (!leaf.paneId || seen.has(leaf.paneId)) continue
        seen.add(leaf.paneId)
        const sess = sessionById[leaf.sessionId]
        const shell =
          (leaf.shellId ? sess?.shells.find((sh) => sh.shellId === leaf.shellId) : undefined) ??
          null
        out.push({
          paneId: leaf.paneId,
          sessionId: leaf.sessionId,
          shellId: leaf.shellId,
          shell
        })
      }
    }
    return out
  }, [tabs, sessionById])

  useEffect(() => {
    const aliveIds = new Set(livePanes.map((item) => item.paneId))
    for (const [paneId, el] of hostDivs.entries()) {
      if (!aliveIds.has(paneId)) {
        el.remove()
        hostDivs.delete(paneId)
        slotMetaMap.delete(paneId)
        slotMetaListeners.delete(paneId)
      }
    }
  }, [livePanes])

  return (
    <>
      <div
        ref={(el) => {
          parkingDiv = el
        }}
        className="hidden"
        aria-hidden="true"
      />
      {livePanes.map((entry) =>
        createPortal(
          <TerminalPane
            paneId={entry.paneId}
            sessionId={entry.sessionId}
            shellId={entry.shellId}
            shell={entry.shell}
          />,
          getOrCreateHostDiv(entry.paneId),
          entry.paneId
        )
      )}
    </>
  )
}
