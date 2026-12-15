import * as React from 'react'

const INTERACTIVE_SELECTOR = [
  'button',
  'input',
  'textarea',
  'select',
  'a[href]',
  'label[for]',
  'summary',
  '[role="button"]',
  '[role="tab"]',
  '[role="combobox"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="slider"]',
  '[contenteditable="true"]',
  '[data-dialog-no-drag]'
].join(',')

const MIN_TOP_MARGIN = 4
const MIN_VISIBLE_HEADER_HEIGHT = 44
const MIN_VISIBLE_HORIZONTAL_SPAN = 96

function isDragHandleHit(target: EventTarget | null, container: HTMLElement): boolean {
  if (!(target instanceof Element)) return false
  const handle = target.closest('[data-dialog-drag-handle]')
  if (!handle || !container.contains(handle)) return false
  const interactive = target.closest(INTERACTIVE_SELECTOR)
  if (interactive && handle.contains(interactive)) return false
  return true
}

function clampOffset(
  el: HTMLElement,
  currentOffset: { x: number; y: number },
  candidate: { x: number; y: number }
): { x: number; y: number } {
  const rect = el.getBoundingClientRect()
  const baseLeft = rect.left - currentOffset.x
  const baseRight = rect.right - currentOffset.x
  const baseTop = rect.top - currentOffset.y

  const vw = window.innerWidth
  const vh = window.innerHeight

  const minX = Math.min(0, MIN_VISIBLE_HORIZONTAL_SPAN - baseRight)
  const maxX = Math.max(0, vw - MIN_VISIBLE_HORIZONTAL_SPAN - baseLeft)
  const minY = Math.min(0, MIN_TOP_MARGIN - baseTop)
  const maxY = Math.max(0, vh - MIN_VISIBLE_HEADER_HEIGHT - baseTop)

  return {
    x: Math.round(Math.min(maxX, Math.max(minX, candidate.x))),
    y: Math.round(Math.min(maxY, Math.max(minY, candidate.y)))
  }
}

export function mergeRefs<T>(
  ...refs: Array<React.Ref<T> | undefined>
): React.RefCallback<T> {
  return (value: T | null) => {
    for (const ref of refs) {
      if (!ref) continue
      if (typeof ref === 'function') {
        ref(value)
      } else {
        ;(ref as React.MutableRefObject<T | null>).current = value
      }
    }
  }
}

/**
 * 计算弹窗拖拽叠加位移后的 CSS `translate` 值，保证各锚点位置计算一致。
 */
export function computeDialogTranslate(
  offset: { x: number; y: number },
  anchorTop: boolean
): string | undefined {
  if (offset.x === 0 && offset.y === 0) return undefined
  return anchorTop
    ? `calc(-50% + ${offset.x}px) ${offset.y}px`
    : `calc(-50% + ${offset.x}px) calc(-50% + ${offset.y}px)`
}

function clearNonInputSelection(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const active = document.activeElement
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement && active.isContentEditable)
  ) {
    return
  }
  const sel = window.getSelection()
  if (sel && !sel.isCollapsed) {
    sel.removeAllRanges()
  }
}

/**
 * 为所有基于 DialogContent / AlertDialogContent 的模态弹窗提供零重渲染 GPU 合成层自由拖动：
 * - 按住任意标记 `data-dialog-drag-handle` 的页头/辅助栏非交互区即可流畅拖动；
 * - 使用冒泡阶段 `onPointerDown` 且不拦截默认事件，避免阻断 Radix DismissableLayer 的树内点击标记；
 * - 使用独立 CSS `translate` 属性叠加位移，与开闭缩放动画（`transform`）互不干扰；
 * - 自动钳制视口安全边界（防止拖出窗口外无法找回），窗口缩放时自动回弹修正；
 * - 双击拖拽栏空白处一键复位至弹窗默认定位位置。
 */
export function useDraggableDialog<T extends HTMLElement = HTMLElement>() {
  const contentRef = React.useRef<T | null>(null)
  const offsetRef = React.useRef({ x: 0, y: 0 })
  const cleanupDragRef = React.useRef<(() => void) | null>(null)

  const applyOffset = React.useCallback((el: HTMLElement, next: { x: number; y: number }) => {
    offsetRef.current = next
    const translateValue = computeDialogTranslate(next, el.dataset.dialogAnchor === 'top')
    if (!translateValue) {
      el.style.removeProperty('translate')
    } else {
      el.style.translate = translateValue
    }
  }, [])

  React.useEffect(() => {
    const onResize = () => {
      const el = contentRef.current
      if (!el) return
      const cur = offsetRef.current
      if (cur.x === 0 && cur.y === 0) return
      const clamped = clampOffset(el, cur, cur)
      if (clamped.x !== cur.x || clamped.y !== cur.y) {
        applyOffset(el, clamped)
      }
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      cleanupDragRef.current?.()
      cleanupDragRef.current = null
    }
  }, [applyOffset])

  const onPointerDown = React.useCallback(
    (e: React.PointerEvent<T>) => {
      if (!e.isPrimary) return
      if (e.pointerType === 'mouse' && e.button !== 0) return
      const el = contentRef.current
      if (!el) return
      if (!isDragHandleHit(e.target, el)) return

      cleanupDragRef.current?.()

      const startClientX = e.clientX
      const startClientY = e.clientY
      const startOffset = { ...offsetRef.current }
      const rect = el.getBoundingClientRect()
      const baseLeft = rect.left - startOffset.x
      const baseRight = rect.right - startOffset.x
      const baseTop = rect.top - startOffset.y
      const pointerId = e.pointerId

      let draggingMarked = false

      const handleMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        const dx = ev.clientX - startClientX
        const dy = ev.clientY - startClientY
        if (!draggingMarked) {
          if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return
          draggingMarked = true
          el.dataset.dragging = 'true'
          clearNonInputSelection()
        }

        const vw = window.innerWidth
        const vh = window.innerHeight
        const minX = Math.min(0, MIN_VISIBLE_HORIZONTAL_SPAN - baseRight)
        const maxX = Math.max(0, vw - MIN_VISIBLE_HORIZONTAL_SPAN - baseLeft)
        const minY = Math.min(0, MIN_TOP_MARGIN - baseTop)
        const maxY = Math.max(0, vh - MIN_VISIBLE_HEADER_HEIGHT - baseTop)

        applyOffset(el, {
          x: Math.round(Math.min(maxX, Math.max(minX, startOffset.x + dx))),
          y: Math.round(Math.min(maxY, Math.max(minY, startOffset.y + dy)))
        })
      }

      const finishDrag = (ev?: PointerEvent) => {
        if (ev && ev.pointerId !== pointerId) return
        cleanup()
      }

      const cleanup = () => {
        delete el.dataset.dragging
        window.removeEventListener('pointermove', handleMove)
        window.removeEventListener('pointerup', finishDrag)
        window.removeEventListener('pointercancel', finishDrag)
        window.removeEventListener('blur', cleanup)
        if (cleanupDragRef.current === cleanup) {
          cleanupDragRef.current = null
        }
      }

      cleanupDragRef.current = cleanup
      window.addEventListener('pointermove', handleMove)
      window.addEventListener('pointerup', finishDrag)
      window.addEventListener('pointercancel', finishDrag)
      window.addEventListener('blur', cleanup)
    },
    [applyOffset]
  )

  const onDoubleClick = React.useCallback(
    (e: React.MouseEvent<T>) => {
      const el = contentRef.current
      if (!el) return
      if (!isDragHandleHit(e.target, el)) return
      if (offsetRef.current.x === 0 && offsetRef.current.y === 0) return
      applyOffset(el, { x: 0, y: 0 })
    },
    [applyOffset]
  )

  return {
    contentRef,
    onPointerDown,
    onDoubleClick
  }
}
