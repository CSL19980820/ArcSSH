import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'

export interface UseResizableDimensionOptions {
  axis: 'horizontal' | 'vertical'
  /**
   * 'end' means dragging the right/bottom edge (moving pointer right/down increases size).
   * 'start' means dragging the left/top edge (moving pointer left/up increases size).
   */
  edge?: 'start' | 'end'
  value?: number
  defaultValue: number
  min: number | ((viewportSize: number) => number)
  max: number | ((viewportSize: number) => number)
  step?: number
  storageKey?: string
  onLiveResize?: (nextSize: number) => void
  onCommit?: (nextSize: number) => void
  label?: string
}

function resolveBound(
  bound: number | ((viewportSize: number) => number),
  viewportSize: number
): number {
  return typeof bound === 'function' ? bound(viewportSize) : bound
}

function getViewportAxisSize(axis: 'horizontal' | 'vertical'): number {
  if (typeof window === 'undefined') return axis === 'horizontal' ? 1280 : 800
  return axis === 'horizontal' ? window.innerWidth : window.innerHeight
}

function clampSize(val: number, minPx: number, maxPx: number): number {
  const safeMin = Math.max(0, Math.round(minPx))
  const safeMax = Math.max(safeMin, Math.round(maxPx))
  return Math.min(safeMax, Math.max(safeMin, Math.round(val)))
}

function readStoredNumber(storageKey?: string): number | undefined {
  if (!storageKey || typeof window === 'undefined') return undefined
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return undefined
    const num = Number.parseInt(raw, 10)
    return Number.isFinite(num) ? num : undefined
  } catch {
    return undefined
  }
}

export function useResizableDimension({
  axis,
  edge = 'end',
  value,
  defaultValue,
  min,
  max,
  step = 16,
  storageKey,
  onLiveResize,
  onCommit,
  label
}: UseResizableDimensionOptions) {
  const [viewportSize, setViewportSize] = useState(() => getViewportAxisSize(axis))
  const minPx = resolveBound(min, viewportSize)
  const maxPx = Math.max(minPx, resolveBound(max, viewportSize))

  const [size, setSize] = useState<number>(() => {
    const initial = value ?? readStoredNumber(storageKey) ?? defaultValue
    const initViewport = getViewportAxisSize(axis)
    const initMin = resolveBound(min, initViewport)
    const initMax = Math.max(initMin, resolveBound(max, initViewport))
    return clampSize(initial, initMin, initMax)
  })

  const [dragging, setDragging] = useState(false)
  const dragStartRef = useRef<{ coord: number; size: number } | null>(null)
  const sizeRef = useRef(size)
  sizeRef.current = size
  const liveRafRef = useRef<number | null>(null)

  const minRef = useRef(minPx)
  const maxRef = useRef(maxPx)
  minRef.current = minPx
  maxRef.current = maxPx

  const onLiveRef = useRef(onLiveResize)
  const onCommitRef = useRef(onCommit)
  onLiveRef.current = onLiveResize
  onCommitRef.current = onCommit

  const triggerLive = useCallback((next: number) => {
    if (!onLiveRef.current) return
    if (liveRafRef.current !== null) return
    liveRafRef.current = window.requestAnimationFrame(() => {
      liveRafRef.current = null
      onLiveRef.current?.(next)
    })
  }, [])

  const persist = useCallback(
    (next: number) => {
      if (storageKey && typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(storageKey, String(next))
        } catch {
          // ignore localStorage failure
        }
      }
      onCommitRef.current?.(next)
    },
    [storageKey]
  )

  useEffect(() => {
    const onWinResize = () => setViewportSize(getViewportAxisSize(axis))
    window.addEventListener('resize', onWinResize)
    return () => window.removeEventListener('resize', onWinResize)
  }, [axis])

  useEffect(() => {
    if (dragging) return
    const target = value ?? sizeRef.current
    const clamped = clampSize(target, minPx, maxPx)
    setSize((prev) => (prev === clamped ? prev : clamped))
  }, [value, minPx, maxPx, dragging])

  useEffect(() => {
    if (!dragging) return
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = axis === 'horizontal' ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'

    const onMove = (e: PointerEvent) => {
      const start = dragStartRef.current
      if (!start) return
      const coord = axis === 'horizontal' ? e.clientX : e.clientY
      const rawDelta = coord - start.coord
      const signedDelta = edge === 'start' ? -rawDelta : rawDelta
      const next = clampSize(start.size + signedDelta, minRef.current, maxRef.current)
      if (next !== sizeRef.current) {
        sizeRef.current = next
        setSize(next)
        triggerLive(next)
      }
    }

    const finishDrag = () => {
      setDragging(false)
      dragStartRef.current = null
      const finalVal = clampSize(sizeRef.current, minRef.current, maxRef.current)
      persist(finalVal)
      onLiveRef.current?.(finalVal)
    }

    const endEvents = ['pointerup', 'pointercancel', 'blur'] as const
    window.addEventListener('pointermove', onMove)
    endEvents.forEach((ev) => window.addEventListener(ev, finishDrag))
    return () => {
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      window.removeEventListener('pointermove', onMove)
      endEvents.forEach((ev) => window.removeEventListener(ev, finishDrag))
      if (liveRafRef.current !== null) {
        window.cancelAnimationFrame(liveRafRef.current)
        liveRafRef.current = null
      }
    }
  }, [axis, edge, dragging, persist, triggerLive])

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      const coord = axis === 'horizontal' ? e.clientX : e.clientY
      dragStartRef.current = { coord, size: sizeRef.current }
      setDragging(true)
    },
    [axis]
  )

  const onDoubleClick = useCallback(() => {
    const resetVal = clampSize(defaultValue, minRef.current, maxRef.current)
    sizeRef.current = resetVal
    setSize(resetVal)
    persist(resetVal)
    onLiveRef.current?.(resetVal)
  }, [defaultValue, persist])

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>) => {
      const decKey = axis === 'horizontal' ? 'ArrowLeft' : 'ArrowUp'
      const incKey = axis === 'horizontal' ? 'ArrowRight' : 'ArrowDown'
      if (e.key !== decKey && e.key !== incKey && e.key !== 'Home') return
      e.preventDefault()
      let next = sizeRef.current
      if (e.key === 'Home') {
        next = defaultValue
      } else {
        const rawDir = e.key === incKey ? 1 : -1
        const dir = edge === 'start' ? -rawDir : rawDir
        next = sizeRef.current + dir * step
      }
      const clamped = clampSize(next, minRef.current, maxRef.current)
      sizeRef.current = clamped
      setSize(clamped)
      persist(clamped)
      onLiveRef.current?.(clamped)
    },
    [axis, edge, step, defaultValue, persist]
  )

  const handleProps = useMemo(
    () => ({
      role: 'separator' as const,
      tabIndex: 0,
      'aria-orientation': (axis === 'horizontal' ? 'vertical' : 'horizontal') as
        | 'vertical'
        | 'horizontal',
      'aria-label': label,
      'aria-valuemin': minPx,
      'aria-valuemax': maxPx,
      'aria-valuenow': size,
      'data-separator': dragging ? ('active' as const) : undefined,
      title: label ? `${label}（双击恢复默认）` : '拖动调整尺寸（双击恢复默认）',
      onPointerDown,
      onDoubleClick,
      onKeyDown
    }),
    [axis, label, minPx, maxPx, size, dragging, onPointerDown, onDoubleClick, onKeyDown]
  )

  return {
    size,
    minPx,
    maxPx,
    dragging,
    handleProps
  }
}

/**
 * Safeguards a pair of panel minimum pixel sizes against narrow/short container bounds
 * so react-resizable-panels never overflows or throws when the window shrinks.
 */
export function safePairMins(
  containerPx: number,
  desiredMinA: number,
  desiredMinB: number
): [number, number] {
  if (!Number.isFinite(containerPx) || containerPx <= 0) {
    return [desiredMinA, desiredMinB]
  }
  const budget = Math.max(80, Math.floor(containerPx * 0.9))
  const total = desiredMinA + desiredMinB
  if (total <= budget) {
    return [desiredMinA, desiredMinB]
  }
  const ratio = budget / Math.max(1, total)
  return [
    Math.max(40, Math.floor(desiredMinA * ratio)),
    Math.max(40, Math.floor(desiredMinB * ratio))
  ]
}
