import * as React from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight } from '@/components/icons'
import { cn } from '@/lib/utils'

export const ARC_FLOATING_MENU_ATTR = 'data-arc-floating-menu'

export interface MenuAnchorRect {
  left: number
  right: number
  top: number
  bottom: number
}

export type FloatingSubMenuSide = 'right' | 'left'

interface ActiveHoverMenuEntry {
  id: symbol
  close: () => void
}

let activeHoverMenu: ActiveHoverMenuEntry | null = null

/** 登记当前处于打开态的悬停菜单；若已有其他菜单打开，先立即收起前一个 */
export function claimHoverMenu(id: symbol, close: () => void): void {
  if (activeHoverMenu && activeHoverMenu.id !== id) {
    const prev = activeHoverMenu
    activeHoverMenu = { id, close }
    prev.close()
    return
  }
  activeHoverMenu = { id, close }
}

/** 释放当前悬停菜单登记 */
export function releaseHoverMenu(id: symbol): void {
  if (activeHoverMenu?.id === id) {
    activeHoverMenu = null
  }
}

function cross2d(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  px: number,
  py: number
): number {
  return (bx - ax) * (py - ay) - (by - ay) * (px - ax)
}

/**
 * 判断光标是否位于「父菜单指针离开锚点 -> 子菜单面向主菜单的上下扩张边缘」构成的安全三角区内
 * 用于防止用户斜着滑向侧边子菜单顶部或底部选项时，途经主菜单相邻项被瞬间关闭
 */
export function isPointInSubmenuSafeTriangle(
  cursor: { x: number; y: number },
  anchor: { x: number; y: number },
  rect: DOMRect,
  side: FloatingSubMenuSide
): boolean {
  const edgeX = side === 'right' ? rect.left : rect.right
  const p1 = { x: edgeX, y: rect.top - 14 }
  const p2 = { x: edgeX, y: rect.bottom + 14 }

  const d1 = cross2d(anchor.x, anchor.y, p1.x, p1.y, cursor.x, cursor.y)
  const d2 = cross2d(p1.x, p1.y, p2.x, p2.y, cursor.x, cursor.y)
  const d3 = cross2d(p2.x, p2.y, anchor.x, anchor.y, cursor.x, cursor.y)

  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0
  return !(hasNeg && hasPos)
}

/** 管理主菜单内子菜单的激活态与安全三角区平滑切换 */
export function useSubmenuController() {
  const [activeSubId, setActiveSubId] = useState<string | null>(null)
  const activeSubIdRef = useRef<string | null>(null)
  const anchorPtRef = useRef<{ x: number; y: number } | null>(null)
  const subPanelInfoRef = useRef<{ rect: DOMRect; side: FloatingSubMenuSide } | null>(null)
  const switchTimerRef = useRef<number | null>(null)
  const pendingTargetRef = useRef<string | null | undefined>(undefined)

  useEffect(() => {
    activeSubIdRef.current = activeSubId
  }, [activeSubId])

  const clearSwitchTimer = useCallback(() => {
    if (switchTimerRef.current !== null) {
      window.clearTimeout(switchTimerRef.current)
      switchTimerRef.current = null
    }
    pendingTargetRef.current = undefined
  }, [])

  useEffect(() => clearSwitchTimer, [clearSwitchTimer])

  const resetSubmenu = useCallback(() => {
    clearSwitchTimer()
    anchorPtRef.current = null
    subPanelInfoRef.current = null
    activeSubIdRef.current = null
    setActiveSubId(null)
  }, [clearSwitchTimer])

  const openSubmenuImmediate = useCallback(
    (id: string) => {
      clearSwitchTimer()
      activeSubIdRef.current = id
      setActiveSubId(id)
    },
    [clearSwitchTimer]
  )

  const closeSubmenuById = useCallback(
    (id: string) => {
      clearSwitchTimer()
      setActiveSubId((cur) => {
        if (cur !== id) return cur
        activeSubIdRef.current = null
        return null
      })
    },
    [clearSwitchTimer]
  )

  const scheduleOrSwitchSubmenu = useCallback(
    (targetId: string | null, cursor?: { x: number; y: number }) => {
      const curId = activeSubIdRef.current
      if (curId === targetId) {
        if (targetId !== null && cursor) {
          anchorPtRef.current = cursor
        }
        clearSwitchTimer()
        return
      }

      if (
        curId !== null &&
        cursor &&
        anchorPtRef.current &&
        subPanelInfoRef.current &&
        isPointInSubmenuSafeTriangle(
          cursor,
          anchorPtRef.current,
          subPanelInfoRef.current.rect,
          subPanelInfoRef.current.side
        )
      ) {
        if (pendingTargetRef.current === targetId && switchTimerRef.current !== null) {
          return
        }
        clearSwitchTimer()
        pendingTargetRef.current = targetId
        const nextAnchor = targetId !== null ? cursor : null
        switchTimerRef.current = window.setTimeout(() => {
          switchTimerRef.current = null
          const next = pendingTargetRef.current ?? null
          pendingTargetRef.current = undefined
          activeSubIdRef.current = next
          anchorPtRef.current = next !== null ? nextAnchor : null
          setActiveSubId(next)
        }, 240)
        return
      }

      clearSwitchTimer()
      activeSubIdRef.current = targetId
      anchorPtRef.current = targetId !== null && cursor ? cursor : null
      setActiveSubId(targetId)
    },
    [clearSwitchTimer]
  )

  const handleTriggerPointerMove = useCallback(
    (id: string, pt: { x: number; y: number }) => {
      if (activeSubIdRef.current === id) {
        anchorPtRef.current = pt
      }
    },
    []
  )

  const handleMenuPointerMove = useCallback(
    (pt: { x: number; y: number }) => {
      if (switchTimerRef.current === null || pendingTargetRef.current === undefined) return
      const curId = activeSubIdRef.current
      if (!curId || !anchorPtRef.current || !subPanelInfoRef.current) return
      if (
        !isPointInSubmenuSafeTriangle(
          pt,
          anchorPtRef.current,
          subPanelInfoRef.current.rect,
          subPanelInfoRef.current.side
        )
      ) {
        const next = pendingTargetRef.current ?? null
        clearSwitchTimer()
        activeSubIdRef.current = next
        setActiveSubId(next)
      }
    },
    [clearSwitchTimer]
  )

  const handleSubmenuRectChange = useCallback(
    (info: { rect: DOMRect; side: FloatingSubMenuSide } | null) => {
      subPanelInfoRef.current = info
    },
    []
  )

  const handleItemPointerEnter = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      scheduleOrSwitchSubmenu(null, { x: e.clientX, y: e.clientY })
    },
    [scheduleOrSwitchSubmenu]
  )

  const handleSubTriggerPointerEnter = useCallback(
    (id: string, e: React.PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      scheduleOrSwitchSubmenu(id, { x: e.clientX, y: e.clientY })
    },
    [scheduleOrSwitchSubmenu]
  )

  const handleSubPanelPointerEnter = useCallback(() => {
    clearSwitchTimer()
  }, [clearSwitchTimer])

  return {
    activeSubId,
    resetSubmenu,
    openSubmenuImmediate,
    closeSubmenuById,
    handleTriggerPointerMove,
    handleMenuPointerMove,
    handleSubmenuRectChange,
    handleItemPointerEnter,
    handleSubTriggerPointerEnter,
    handleSubPanelPointerEnter
  }
}

export interface FloatingContextSubMenuProps {
  icon?: React.ReactNode
  label: string
  open: boolean
  onOpen: () => void
  onClose: () => void
  onTriggerPointerEnter?: (e: React.PointerEvent<HTMLButtonElement>) => void
  onMenuPointerEnter?: () => void
  onMenuPointerLeave?: () => void
  onAnchorPointerMove?: (pt: { x: number; y: number }) => void
  onSubmenuRectChange?: (info: { rect: DOMRect; side: FloatingSubMenuSide } | null) => void
  onPanelPointerEnter?: () => void
  triggerClassName?: string
  panelClassName?: string
  children: React.ReactNode
}

const DEFAULT_SUB_TRIGGER_CLS =
  'flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-base text-popover-foreground outline-hidden select-none transition-[color,background-color] duration-115 hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground'

/** 桌面级侧边浮出子菜单：支持自动左右翻转防越界、透明桥接热区与键盘方向键导航 */
export function FloatingContextSubMenu({
  icon,
  label,
  open,
  onOpen,
  onClose,
  onTriggerPointerEnter,
  onMenuPointerEnter,
  onMenuPointerLeave,
  onAnchorPointerMove,
  onSubmenuRectChange,
  onPanelPointerEnter,
  triggerClassName,
  panelClassName,
  children
}: FloatingContextSubMenuProps) {
  const [layout, setLayout] = useState<{
    left: number
    top: number
    side: FloatingSubMenuSide
    ready: boolean
  }>({ left: -9999, top: -9999, side: 'right', ready: false })

  const triggerRef = useRef<HTMLDivElement | null>(null)
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const hoverOpenedRef = useRef(false)

  const clearTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    clearTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      hoverOpenedRef.current = false
      onClose()
    }, 220)
  }, [clearTimer, onClose])

  useEffect(() => clearTimer, [clearTimer])

  useEffect(() => {
    if (!open) {
      hoverOpenedRef.current = false
      setLayout({ left: -9999, top: -9999, side: 'right', ready: false })
      onSubmenuRectChange?.(null)
    }
  }, [open, onSubmenuRectChange])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !panelRef.current) return
    const tr = triggerRef.current.getBoundingClientRect()
    const pr = panelRef.current.getBoundingClientRect()
    const pad = 8
    const gap = 4

    const fitsRight = tr.right + gap + pr.width + pad <= window.innerWidth
    const fitsLeft = tr.left - gap - pr.width >= pad
    const side: FloatingSubMenuSide = fitsRight || !fitsLeft ? 'right' : 'left'

    const left =
      side === 'right'
        ? Math.max(pad, Math.min(window.innerWidth - pr.width - pad, tr.right + gap))
        : Math.max(pad, tr.left - pr.width - gap)
    const top = Math.max(pad, Math.min(tr.top - 4, window.innerHeight - pr.height - pad))

    setLayout((prev) =>
      prev.ready && prev.left === left && prev.top === top && prev.side === side
        ? prev
        : { left, top, side, ready: true }
    )
    onSubmenuRectChange?.({ rect: new DOMRect(left, top, pr.width, pr.height), side })
  }, [open, children, onSubmenuRectChange])

  return (
    <div
      ref={triggerRef}
      className="relative"
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return
        clearTimer()
        onMenuPointerEnter?.()
        hoverOpenedRef.current = true
        onAnchorPointerMove?.({ x: e.clientX, y: e.clientY })
      }}
      onPointerMove={(e) => {
        if (e.pointerType !== 'mouse') return
        onAnchorPointerMove?.({ x: e.clientX, y: e.clientY })
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse') return
        const related = e.relatedTarget instanceof Element ? e.relatedTarget : null
        const parentMenu = triggerRef.current?.closest('[role="menu"]')
        if (related && parentMenu?.contains(related)) return
        scheduleClose()
      }}
    >
      <button
        ref={triggerBtnRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'mouse') return
          clearTimer()
          onMenuPointerEnter?.()
          hoverOpenedRef.current = true
          if (onTriggerPointerEnter) onTriggerPointerEnter(e)
          else onOpen()
        }}
        onClick={(e) => {
          e.stopPropagation()
          clearTimer()
          if (open) {
            // 鼠标悬停已经展开子菜单时点击父项不反关，避免操作中断
            if (hoverOpenedRef.current) return
            onClose()
          } else {
            onOpen()
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') {
            e.preventDefault()
            e.stopPropagation()
            clearTimer()
            onOpen()
          } else if ((e.key === 'ArrowLeft' || e.key === 'Escape') && open) {
            e.preventDefault()
            e.stopPropagation()
            clearTimer()
            onClose()
            triggerBtnRef.current?.focus()
          }
        }}
        className={cn(
          triggerClassName ?? DEFAULT_SUB_TRIGGER_CLS,
          open && 'bg-accent text-accent-foreground [&_svg]:text-accent-foreground'
        )}
      >
        {icon}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ChevronRight className="ml-auto size-3.5 shrink-0 text-subtle-foreground" />
      </button>

      {open &&
        createPortal(
          <div
            {...{ [ARC_FLOATING_MENU_ATTR]: 'true' }}
            data-sftp-context-menu="true"
            style={{
              left: layout.left,
              top: layout.top,
              visibility: layout.ready ? 'visible' : 'hidden'
            }}
            onPointerEnter={(e) => {
              if (e.pointerType !== 'mouse') return
              clearTimer()
              onPanelPointerEnter?.()
              onMenuPointerEnter?.()
            }}
            onPointerLeave={(e) => {
              if (e.pointerType !== 'mouse') return
              scheduleClose()
              onMenuPointerLeave?.()
            }}
            onContextMenu={(e) => e.preventDefault()}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                clearTimer()
                onClose()
                triggerBtnRef.current?.focus()
              }
            }}
            className="fixed z-[60] overflow-visible"
          >
            {/* 外层保留透明桥接热区，避免被内层 overflow-y-auto 裁切 */}
            {layout.ready && (
              <div
                aria-hidden="true"
                className={cn(
                  'absolute inset-y-0 w-2.5',
                  layout.side === 'right' ? '-left-2.5' : '-right-2.5'
                )}
              />
            )}
            <div
              ref={panelRef}
              role="menu"
              data-state={layout.ready ? 'open' : undefined}
              className={cn(
                'max-h-[min(320px,calc(100vh-16px))] min-w-44 max-w-64 overflow-y-auto rounded-lg p-1 text-popover-foreground shadow-[var(--shadow-popover)] arc-glass-popover arc-popover-anim',
                panelClassName
              )}
            >
              {children}
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}
