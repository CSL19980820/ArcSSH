import React, { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FolderOpen,
  Loader2,
  RefreshCw,
  ScrollText,
  Search,
  Trash2,
  X
} from '@/components/icons'
import { backendApi, isWailsRuntime } from '@/api/backend'
import {
  clearSessionLogsBridge,
  deleteSessionLogBridge,
  listSessionLogsBridge,
  openSessionLogsDirBridge,
  readSessionLogBridge,
  searchSessionLogsBridge,
  type SessionLogReadResult
} from '@/components/terminal/terminalBackendBridge'
import {
  OPEN_SESSION_LOGS_EVENT,
  triggerBrowserTextDownload
} from '@/components/terminal/terminalUtils'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { copyTextCrossPlatform, isMacOS } from '@/lib/platform'
import {
  createPreviewHighlighter,
  type HighlightStyledSegment,
  type PreviewHighlighter
} from '@/lib/terminalHighlighter'
import { resolveEffectiveTerminalTheme } from '@/lib/themes'
import { useResizableDimension } from '@/lib/useResizableDimension'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import type { SessionLogEntry, SessionLogSearchHit } from '@/types/arcssh'

const LOG_LINE_TRUNCATE_LIMIT = 4000
const LINE_HIGHLIGHT_CACHE_LIMIT = 500

function hasFloatingOverlayOpen(ownDialog: Element | null): boolean {
  const overlays = document.querySelectorAll(
    '[data-slot="dialog-content"], [data-slot="alert-dialog-content"], [role="dialog"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="context-menu-content"]'
  )
  for (let i = 0; i < overlays.length; i += 1) {
    if (overlays[i] !== ownDialog) {
      return true
    }
  }
  return false
}

function isEventInPanelScope(target: EventTarget | null, panelEl: HTMLElement): boolean {
  const ownDialog = panelEl.closest('[data-slot="dialog-content"]')
  if (hasFloatingOverlayOpen(ownDialog)) return false
  if (target instanceof Node) {
    if (panelEl.contains(target)) return true
    if (ownDialog && ownDialog.contains(target)) return true
  }
  return target === null || target === document.body || target === document.documentElement
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTimestamp(ms: number): string {
  if (!ms) return '--'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function findMatchRanges(text: string, query: string): Array<[number, number]> {
  const q = query.trim()
  if (!q || !text) return []
  const lower = text.toLowerCase()
  const needle = q.toLowerCase()
  const ranges: Array<[number, number]> = []
  let from = 0
  while (from < lower.length) {
    const idx = lower.indexOf(needle, from)
    if (idx < 0) break
    ranges.push([idx, idx + q.length])
    from = idx + q.length
  }
  return ranges
}

function renderMatchedText(text: string, query: string): ReactNode {
  const ranges = findMatchRanges(text, query)
  if (ranges.length === 0) return text
  const nodes: ReactNode[] = []
  let pos = 0
  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i]
    if (start > pos) nodes.push(text.slice(pos, start))
    nodes.push(
      <mark
        key={`m-${i}`}
        className="rounded-sm bg-[var(--status-warning-bg)] px-0.5 font-semibold text-warning"
      >
        {text.slice(start, end)}
      </mark>
    )
    pos = end
  }
  if (pos < text.length) nodes.push(text.slice(pos))
  return <>{nodes}</>
}

function renderStyledSlice(
  text: string,
  seg: HighlightStyledSegment,
  key: string
): ReactNode {
  if (!text) return null
  const hasStyle = Boolean(seg.color || seg.bold || seg.dim || seg.underline)
  if (!hasStyle) return text
  return (
    <span
      key={key}
      style={{
        ...(seg.color ? { color: seg.color } : {}),
        ...(seg.bold ? { fontWeight: 700 } : {}),
        ...(seg.dim ? { opacity: 0.62 } : {})
      }}
      className={seg.underline ? 'underline underline-offset-2' : undefined}
    >
      {text}
    </span>
  )
}

function renderSemanticLogLine(
  line: string,
  highlighter: PreviewHighlighter | null,
  query: string
): ReactNode {
  if (!line) return ' '
  if (!highlighter) {
    return query.trim() ? renderMatchedText(line, query) : line
  }
  const { segments } = highlighter.highlightLine(line)
  const ranges = findMatchRanges(line, query)
  if (ranges.length === 0) {
    return segments.map((seg, idx) => renderStyledSlice(seg.text, seg, `s-${idx}`))
  }

  const out: ReactNode[] = []
  let cursor = 0
  let rIdx = 0
  for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
    const seg = segments[sIdx]
    const segStart = cursor
    const segEnd = segStart + seg.text.length
    cursor = segEnd

    while (rIdx < ranges.length && ranges[rIdx][1] <= segStart) {
      rIdx += 1
    }

    let localPos = segStart
    let scanIdx = rIdx
    while (scanIdx < ranges.length && ranges[scanIdx][0] < segEnd) {
      const [mStart, mEnd] = ranges[scanIdx]
      const overlapStart = Math.max(segStart, mStart)
      const overlapEnd = Math.min(segEnd, mEnd)
      if (overlapStart > localPos) {
        out.push(
          renderStyledSlice(
            line.slice(localPos, overlapStart),
            seg,
            `s-${sIdx}-${localPos}`
          )
        )
      }
      if (overlapEnd > overlapStart) {
        out.push(
          <mark
            key={`mk-${sIdx}-${overlapStart}`}
            className="rounded-sm bg-[var(--status-warning-bg)] px-0.5 font-semibold text-warning"
          >
            {line.slice(overlapStart, overlapEnd)}
          </mark>
        )
      }
      localPos = overlapEnd
      if (mEnd <= segEnd) {
        scanIdx += 1
      } else {
        break
      }
    }
    if (localPos < segEnd) {
      out.push(renderStyledSlice(line.slice(localPos, segEnd), seg, `s-${sIdx}-tail`))
    }
  }
  return out
}

export interface SessionLogsPanelProps {
  initialHostId?: string
  compact?: boolean
  visible?: boolean
  registerEscapeFindHandler?: (handler: (() => boolean) | null) => void
}

export const SessionLogsPanel = React.memo(function SessionLogsPanel({
  initialHostId = '',
  compact: _compact = false,
  visible = true,
  registerEscapeFindHandler
}: SessionLogsPanelProps) {
  const [hostFilter, setHostFilter] = useState(initialHostId)
  const [entries, setEntries] = useState<SessionLogEntry[]>([])
  const [hasLoadedList, setHasLoadedList] = useState(false)
  const [loadingList, setLoadingList] = useState(false)
  const wasVisibleRef = useRef(visible)
  const [selectedId, setSelectedId] = useState<string>('')
  const [logContent, setLogContent] = useState<SessionLogReadResult | null>(null)
  const [loadingContent, setLoadingContent] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [contentGeneration, setContentGeneration] = useState(0)
  const [expandedLines, setExpandedLines] = useState<Set<number>>(() => new Set())

  const [searchQuery, setSearchQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchHits, setSearchHits] = useState<SessionLogSearchHit[] | null>(null)
  const [highlightKeyword, setHighlightKeyword] = useState('')
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [clearingAll, setClearingAll] = useState(false)

  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [activeMatchIdx, setActiveMatchIdx] = useState(0)

  const panelRef = useRef<HTMLDivElement | null>(null)
  const logScrollRef = useRef<HTMLDivElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const loadSeqRef = useRef(0)
  const scrollCalibrateRafRef = useRef<number | null>(null)
  const lastScrollWidthRef = useRef(0)
  const lastLocateKeyRef = useRef('')

  const highlightPrefs = useHostsStore(
    useShallow((s) => ({
      terminalHighlightEnabled: s.prefs.terminalHighlightEnabled,
      terminalHighlightRules: s.prefs.terminalHighlightRules,
      theme: s.prefs.theme,
      accentColor: s.prefs.accentColor,
      themeMode: s.prefs.themeMode,
      darkTheme: s.prefs.darkTheme,
      lightTheme: s.prefs.lightTheme,
      eyeCareTheme: s.prefs.eyeCareTheme,
      terminalThemeId: s.prefs.terminalThemeId,
      customTerminalThemes: s.prefs.customTerminalThemes,
      fontFamily: s.prefs.fontFamily
    }))
  )
  const hosts = useHostsStore((s) => s.hosts)

  const listResize = useResizableDimension({
    axis: 'horizontal',
    edge: 'end',
    defaultValue: 288,
    min: 200,
    max: (vw) => Math.max(200, Math.min(520, vw - 420)),
    storageKey: 'arcssh:session-logs-sidebar-width',
    label: '调整日志列表宽度'
  })

  const refreshList = useCallback(
    async (silent = false) => {
      if (!silent) setLoadingList(true)
      try {
        const list = await listSessionLogsBridge(hostFilter, 200)
        setEntries(list)
        setSelectedId((prev) => {
          if (prev && list.some((e) => e.id === prev)) return prev
          return list[0]?.id ?? ''
        })
        setHasLoadedList(true)
      } catch (err) {
        if (!silent) toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        if (!silent) setLoadingList(false)
      }
    },
    [hostFilter]
  )

  useEffect(() => {
    void refreshList(false)
  }, [refreshList])

  useEffect(() => {
    const prev = wasVisibleRef.current
    wasVisibleRef.current = visible
    if (visible && !prev && hasLoadedList) {
      void refreshList(true)
    }
  }, [visible, hasLoadedList, refreshList])

  const loadLogChunk = useCallback(async (logId: string, tail = true, offset = 0) => {
    const reqSeq = ++loadSeqRef.current
    if (!logId) {
      setLogContent(null)
      setExpandedLines(new Set())
      setContentGeneration((g) => g + 1)
      setLoadingContent(false)
      setLoadingMore(false)
      return
    }
    const isAppend = !tail && offset > 0
    if (isAppend) {
      setLoadingMore(true)
    } else {
      setLoadingContent(true)
    }
    try {
      const res = await readSessionLogBridge(
        logId,
        tail ? 0 : offset,
        256 * 1024,
        tail ? 256 * 1024 : 0
      )
      if (reqSeq !== loadSeqRef.current) return
      if (isAppend) {
        setLogContent((prev) => {
          if (!prev) return res
          return {
            ...res,
            content: prev.content + res.content,
            offset: prev.offset
          }
        })
      } else {
        setExpandedLines(new Set())
        setContentGeneration((g) => g + 1)
        setLogContent(res)
      }
    } catch (err) {
      if (reqSeq !== loadSeqRef.current) return
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      if (reqSeq === loadSeqRef.current) {
        setLoadingContent(false)
        setLoadingMore(false)
      }
    }
  }, [])

  useEffect(() => {
    void loadLogChunk(selectedId, true, 0)
  }, [selectedId, loadLogChunk])

  const handleRunSearch = useCallback(async () => {
    const q = searchQuery.trim()
    if (!q) {
      setSearchHits(null)
      setHighlightKeyword('')
      return
    }
    setSearching(true)
    try {
      const hits = await searchSessionLogsBridge(q, hostFilter, 120)
      setSearchHits(hits)
      setHighlightKeyword(q)
      if (hits.length === 0) {
        toast.info('未在已录制日志中找到匹配内容')
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSearching(false)
    }
  }, [searchQuery, hostFilter])

  const selectedEntry = useMemo(
    () => entries.find((e) => e.id === selectedId) ?? null,
    [entries, selectedId]
  )

  const selectedHostThemeId = useMemo(() => {
    const hid = selectedEntry?.hostId
    if (!hid) return undefined
    return hosts.find((h) => h.id === hid)?.terminalThemeId
  }, [hosts, selectedEntry?.hostId])

  const terminalThemeDef = useMemo(
    () => resolveEffectiveTerminalTheme(highlightPrefs, selectedHostThemeId),
    [highlightPrefs, selectedHostThemeId]
  )

  const previewHighlighter = useMemo(() => {
    if (!highlightPrefs.terminalHighlightEnabled) return null
    return createPreviewHighlighter(
      terminalThemeDef.mode,
      highlightPrefs.terminalHighlightRules,
      terminalThemeDef.terminal
    )
  }, [
    highlightPrefs.terminalHighlightEnabled,
    highlightPrefs.terminalHighlightRules,
    terminalThemeDef.mode,
    terminalThemeDef.terminal
  ])

  const handleDeleteOne = async (id: string) => {
    try {
      await deleteSessionLogBridge(id)
      toast.success('已删除会话日志')
      await refreshList()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleClearAll = async () => {
    setClearingAll(true)
    try {
      const count = await clearSessionLogsBridge(hostFilter)
      toast.success(count > 0 ? `已清理 ${count} 条历史会话日志` : '没有可清理的历史日志')
      setClearConfirmOpen(false)
      await refreshList()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setClearingAll(false)
    }
  }

  const handleExportCurrent = async () => {
    if (!selectedEntry || !logContent?.content) return
    const fileName = `${selectedEntry.hostName || 'session'}-${selectedEntry.id.slice(0, 8)}.log`
    try {
      if (isWailsRuntime()) {
        const saved = await backendApi.saveTextFileDialog(fileName, logContent.content)
        if (saved) toast.success(`已导出：${saved}`)
      } else {
        triggerBrowserTextDownload(fileName, logContent.content)
        toast.success(`已导出：${fileName}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const lines = useMemo(() => {
    if (!logContent?.content) return []
    return logContent.content.split(/\r?\n/)
  }, [logContent])

  const trimmedFindQuery = findQuery.trim()
  const activeHighlightQuery = useMemo(() => {
    if (findOpen && trimmedFindQuery) return trimmedFindQuery
    return highlightKeyword.trim()
  }, [findOpen, trimmedFindQuery, highlightKeyword])

  const matchedLineIndices = useMemo(() => {
    if (!findOpen || !trimmedFindQuery || lines.length === 0) return []
    const needle = trimmedFindQuery.toLowerCase()
    const matches: number[] = []
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) {
        matches.push(i)
      }
    }
    return matches
  }, [findOpen, trimmedFindQuery, lines])

  const rowVirtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => logScrollRef.current,
    getItemKey: (index) => `${contentGeneration}:${index}`,
    estimateSize: () => 20,
    measureElement: (el) => Math.ceil(el.getBoundingClientRect().height),
    paddingStart: 10,
    paddingEnd: 10,
    overscan: 14
  })

  // 仅对当前虚拟列表可见行按需渲染语义高亮，并用 500 条容量 LRU Map 避免往返滚动重复分词
  const renderLineCached = useMemo(() => {
    const cache = new Map<string, ReactNode>()
    return (displayText: string): ReactNode => {
      if (cache.has(displayText)) {
        const hit = cache.get(displayText)
        cache.delete(displayText)
        cache.set(displayText, hit)
        return hit
      }
      const node = renderSemanticLogLine(displayText, previewHighlighter, activeHighlightQuery)
      if (displayText.length <= LOG_LINE_TRUNCATE_LIMIT * 2) {
        if (cache.size >= LINE_HIGHLIGHT_CACHE_LIMIT) {
          const oldestKey = cache.keys().next().value
          if (oldestKey !== undefined) {
            cache.delete(oldestKey)
          }
        }
        cache.set(displayText, node)
      }
      return node
    }
  }, [previewHighlighter, activeHighlightQuery])

  const toggleLineExpanded = useCallback((lineIdx: number) => {
    setExpandedLines((prev) => {
      const next = new Set(prev)
      if (next.has(lineIdx)) {
        next.delete(lineIdx)
      } else {
        next.add(lineIdx)
      }
      return next
    })
  }, [])

  const scrollToLineCentered = useCallback(
    (lineIndex: number) => {
      if (lineIndex < 0 || lineIndex >= lines.length) return
      if (scrollCalibrateRafRef.current !== null) {
        cancelAnimationFrame(scrollCalibrateRafRef.current)
        scrollCalibrateRafRef.current = null
      }
      rowVirtualizer.scrollToIndex(lineIndex, { align: 'center' })
      // 长距离跳转至未测高区域时，首帧测量完成再居中校准一次
      scrollCalibrateRafRef.current = requestAnimationFrame(() => {
        scrollCalibrateRafRef.current = null
        rowVirtualizer.scrollToIndex(lineIndex, { align: 'center' })
      })
    },
    [lines.length, rowVirtualizer]
  )

  useEffect(() => {
    return () => {
      if (scrollCalibrateRafRef.current !== null) {
        cancelAnimationFrame(scrollCalibrateRafRef.current)
        scrollCalibrateRafRef.current = null
      }
    }
  }, [])

  // 容器宽度变化（如拖拽分栏或缩放窗口）导致换行变化时重测虚拟行高度
  useEffect(() => {
    const el = logScrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    lastScrollWidthRef.current = el.clientWidth
    const observer = new ResizeObserver(() => {
      const nextWidth = el.clientWidth
      if (nextWidth > 0 && Math.abs(nextWidth - lastScrollWidthRef.current) >= 2) {
        lastScrollWidthRef.current = nextWidth
        rowVirtualizer.measure()
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [rowVirtualizer])

  // 面板从隐藏切回可见时重新测量，避免隐藏态下测得零高度
  const wasVisibleMeasureRef = useRef(visible)
  useEffect(() => {
    const prev = wasVisibleMeasureRef.current
    wasVisibleMeasureRef.current = visible
    if (visible && !prev) {
      requestAnimationFrame(() => rowVirtualizer.measure())
    }
  }, [visible, rowVirtualizer])

  const focusFindInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = findInputRef.current
      if (!input) return
      input.focus()
      input.select()
    })
  }, [])

  const openFindBar = useCallback(() => {
    setFindOpen(true)
    focusFindInput()
  }, [focusFindInput])

  const closeFindBar = useCallback(() => {
    setFindOpen(false)
    requestAnimationFrame(() => {
      logScrollRef.current?.focus({ preventScroll: true })
    })
  }, [])

  const handleJumpMatch = useCallback(
    (direction: 'next' | 'prev') => {
      if (matchedLineIndices.length === 0) return
      const base =
        activeMatchIdx >= 0 && activeMatchIdx < matchedLineIndices.length ? activeMatchIdx : 0
      const nextIdx =
        direction === 'next'
          ? (base + 1) % matchedLineIndices.length
          : (base - 1 + matchedLineIndices.length) % matchedLineIndices.length
      setActiveMatchIdx(nextIdx)
      scrollToLineCentered(matchedLineIndices[nextIdx])
    },
    [matchedLineIndices, activeMatchIdx, scrollToLineCentered]
  )

  // 当查找框打开且关键词变化或切换新日志时自动定位至第一处命中；仅尾部追加加载时保留当前位置
  useEffect(() => {
    const nextKey = `${findOpen}|${trimmedFindQuery}|${contentGeneration}`
    const locateTriggered = lastLocateKeyRef.current !== nextKey
    lastLocateKeyRef.current = nextKey

    if (!findOpen || !trimmedFindQuery) {
      setActiveMatchIdx(0)
      return
    }
    if (matchedLineIndices.length === 0) {
      setActiveMatchIdx(0)
      return
    }
    if (locateTriggered) {
      setActiveMatchIdx(0)
      scrollToLineCentered(matchedLineIndices[0])
    } else {
      setActiveMatchIdx((prev) =>
        prev >= matchedLineIndices.length ? matchedLineIndices.length - 1 : prev
      )
    }
  }, [
    findOpen,
    trimmedFindQuery,
    contentGeneration,
    loadingContent,
    lines.length,
    matchedLineIndices,
    scrollToLineCentered
  ])

  // 切换新日志或从头查看时回到顶部（若页内查找已命中跳转则由上方查找定位接管）
  const prevGenerationRef = useRef(contentGeneration)
  useEffect(() => {
    if (prevGenerationRef.current === contentGeneration) return
    prevGenerationRef.current = contentGeneration
    if (findOpen && trimmedFindQuery && matchedLineIndices.length > 0) return
    rowVirtualizer.scrollToOffset(0)
  }, [contentGeneration, findOpen, trimmedFindQuery, matchedLineIndices.length, rowVirtualizer])

  const hasSelectedEntry = Boolean(selectedEntry)

  useEffect(() => {
    if (!hasSelectedEntry && findOpen) {
      setFindOpen(false)
    }
  }, [hasSelectedEntry, findOpen])

  const hasSelectedEntryRef = useRef(hasSelectedEntry)
  hasSelectedEntryRef.current = hasSelectedEntry
  const findOpenRef = useRef(findOpen)
  findOpenRef.current = findOpen
  const matchedLineIndicesRef = useRef(matchedLineIndices)
  matchedLineIndicesRef.current = matchedLineIndices
  const handleJumpMatchRef = useRef(handleJumpMatch)
  handleJumpMatchRef.current = handleJumpMatch

  useEffect(() => {
    if (!registerEscapeFindHandler) return
    registerEscapeFindHandler(() => {
      if (!hasSelectedEntryRef.current || !findOpenRef.current) return false
      closeFindBar()
      return true
    })
    return () => registerEscapeFindHandler(null)
  }, [registerEscapeFindHandler, closeFindBar])

  useEffect(() => {
    if (!visible) return

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      const panelEl = panelRef.current
      if (!panelEl || clearConfirmOpen) return
      if (!isEventInPanelScope(e.target, panelEl)) return

      const mac = isMacOS()
      const lowerKey = e.key.toLowerCase()
      const isFindShortcut =
        (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        lowerKey === 'f'

      if (isFindShortcut) {
        if (!hasSelectedEntryRef.current) return
        e.preventDefault()
        e.stopPropagation()
        openFindBar()
        return
      }

      const isF3 = !e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'F3'
      if (isF3) {
        if (!hasSelectedEntryRef.current) return
        e.preventDefault()
        e.stopPropagation()
        if (!findOpenRef.current) {
          openFindBar()
          return
        }
        if (matchedLineIndicesRef.current.length === 0) {
          focusFindInput()
          return
        }
        handleJumpMatchRef.current(e.shiftKey ? 'prev' : 'next')
        return
      }

      if (
        e.key === 'Escape' &&
        hasSelectedEntryRef.current &&
        findOpenRef.current &&
        !panelEl.closest('[data-slot="dialog-content"]')
      ) {
        e.preventDefault()
        e.stopPropagation()
        closeFindBar()
      }
    }

    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [visible, clearConfirmOpen, openFindBar, closeFindBar, focusFindInput])

  const safeMatchIdx =
    matchedLineIndices.length > 0 ? Math.min(activeMatchIdx, matchedLineIndices.length - 1) : -1
  const currentMatchedLineIndex =
    findOpen && safeMatchIdx >= 0 ? matchedLineIndices[safeMatchIdx] : -1
  const findCountLabel = !trimmedFindQuery
    ? ''
    : matchedLineIndices.length > 0
      ? `${safeMatchIdx + 1} / ${matchedLineIndices.length}`
      : '0 / 0'
  const findShortcutLabel = isMacOS() ? '⌘F' : 'Ctrl+F'
  const lineNumberWidthClass =
    lines.length >= 100000 ? 'w-14' : lines.length >= 10000 ? 'w-12' : 'w-10'
  const virtualRows = rowVirtualizer.getVirtualItems()
  const activeQueryLower = activeHighlightQuery.toLowerCase()

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground outline-none"
    >
      {/* 顶部工具栏：全文检索 + 过滤 + 清理 + 打开目录 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface-1 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="relative flex min-w-[180px] max-w-md flex-1 items-center">
            <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRunSearch()
              }}
              placeholder="全文搜索全部会话日志（回车检索）..."
              className="h-7 w-full rounded-md border border-line bg-surface-2 pl-8 pr-7 text-sm text-foreground outline-none focus:border-primary"
            />
            {searchQuery && (
              <button
                type="button"
                title="清除搜索"
                aria-label="清除搜索"
                onClick={() => {
                  setSearchQuery('')
                  setSearchHits(null)
                  setHighlightKeyword('')
                }}
                className="absolute right-2 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <Button
            size="md"
            variant="secondary"
            disabled={searching}
            onClick={() => void handleRunSearch()}
          >
            {searching ? '检索中...' : '全文检索'}
          </Button>
          {initialHostId && (
            <Button
              size="md"
              variant={hostFilter ? 'default' : 'ghost'}
              onClick={() => setHostFilter((v) => (v ? '' : initialHostId))}
            >
              {hostFilter ? '仅看当前主机' : '查看全部主机'}
            </Button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="icon-md"
            variant="ghost"
            onClick={() => void refreshList()}
            title="刷新列表"
            aria-label="刷新列表"
          >
            <RefreshCw className={cn('size-3.5', loadingList && 'animate-spin')} />
          </Button>
          <Button
            size="icon-md"
            variant="ghost"
            onClick={() => void openSessionLogsDirBridge()}
            title="打开本地日志文件夹"
            aria-label="打开本地日志文件夹"
          >
            <FolderOpen className="size-3.5" />
          </Button>
          <Button
            size="md"
            variant="destructive-ghost"
            onClick={() => setClearConfirmOpen(true)}
            title="清空非活跃历史日志"
          >
            <Trash2 className="size-3.5" />
            <span>清空历史</span>
          </Button>
        </div>
      </div>

      {/* 主体两栏：左侧日志/搜索命中列表，右侧只读着色回放 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          style={{ width: `${listResize.size}px` }}
          className="flex shrink-0 flex-col bg-surface-1/60"
        >
          {searchHits !== null ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center justify-between border-b border-line-subtle px-3 py-1.5 text-xs text-muted-foreground">
                <span>全文命中 {searchHits.length} 条</span>
                <button
                  type="button"
                  className="text-primary hover:underline"
                  onClick={() => {
                    setSearchHits(null)
                    setHighlightKeyword('')
                  }}
                >
                  返回列表
                </button>
              </div>
              <div className="min-h-0 flex-1 divide-y divide-line-subtle overflow-y-auto">
                {searchHits.map((hit, idx) => (
                  <button
                    key={`${hit.logId}-${hit.lineNumber}-${idx}`}
                    type="button"
                    onClick={() => setSelectedId(hit.logId)}
                    className={cn(
                      'flex w-full flex-col gap-1 px-3 py-2 text-left transition-colors hover:bg-hover',
                      selectedId === hit.logId && 'bg-selected'
                    )}
                  >
                    <div className="flex w-full min-w-0 items-center justify-between gap-2 text-xs">
                      <span className="min-w-0 truncate font-medium text-foreground">
                        {hit.hostName}
                      </span>
                      <span className="shrink-0 whitespace-nowrap font-mono text-subtle-foreground tabular-nums">
                        第 {hit.lineNumber} 行
                      </span>
                    </div>
                    <div className="line-clamp-2 font-mono text-xs text-muted-foreground">
                      {renderMatchedText(hit.content, highlightKeyword)}
                    </div>
                  </button>
                ))}
                {searchHits.length === 0 && (
                  <div className="p-6 text-center text-xs text-muted-foreground">暂无命中记录</div>
                )}
              </div>
            </div>
          ) : (
            <div className="min-h-0 flex-1 divide-y divide-line-subtle overflow-y-auto">
              {entries.map((item) => (
                <div
                  key={item.id}
                  onClick={() => setSelectedId(item.id)}
                  className={cn(
                    'flex cursor-pointer items-start justify-between gap-2 px-3 py-2.5 transition-colors hover:bg-hover',
                    selectedId === item.id && 'bg-selected'
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="min-w-0 truncate text-sm font-medium text-foreground">
                      {item.hostName || '未命名会话'}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                      <span>{formatTimestamp(item.updatedAt)}</span>
                      <span>·</span>
                      <span>{formatBytes(item.size)}</span>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="xs"
                    title="删除此日志"
                    aria-label="删除此日志"
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleDeleteOne(item.id)
                    }}
                  >
                    <Trash2 className="size-3.5" />
                    <span>删除</span>
                  </Button>
                </div>
              ))}
              {entries.length === 0 && !hasLoadedList && (
                <div className="flex h-36 items-center justify-center">
                  <Loader2 className="size-4 animate-spin text-muted-foreground" />
                </div>
              )}
              {entries.length === 0 && hasLoadedList && !loadingList && (
                <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center text-xs text-muted-foreground">
                  <ScrollText className="size-7 text-subtle-foreground" />
                  <span>暂无会话日志记录</span>
                </div>
              )}
            </div>
          )}
        </div>
        <div {...listResize.handleProps} className="arc-split-handle-v" />

        {/* 右侧日志内容查看区 */}
        <div className="flex min-w-0 flex-1 flex-col bg-terminal">
          <div className="flex items-center justify-between gap-2 border-b border-line-subtle bg-surface-1 px-3 py-1.5">
            <div className="min-w-0 flex-1 text-xs text-muted-foreground">
              {selectedEntry ? (
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    title={selectedEntry.hostName}
                    className="min-w-0 truncate font-medium text-foreground"
                  >
                    {selectedEntry.hostName}
                  </span>
                  <span className="shrink-0 font-mono text-subtle-foreground tabular-nums">
                    {formatBytes(selectedEntry.size)}
                  </span>
                  {logContent && logContent.offset > 0 && (
                    <span className="shrink-0 whitespace-nowrap rounded bg-surface-3 px-1.5 py-0.5 text-[11px]">
                      已展示尾部 {formatBytes(logContent.totalSize - logContent.offset)}
                    </span>
                  )}
                </div>
              ) : (
                <span>请选择左侧一条会话日志查看</span>
              )}
            </div>
            {selectedEntry && (
              <div className="flex shrink-0 items-center gap-1">
                {logContent && logContent.offset > 0 && (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={loadingContent || loadingMore}
                    onClick={() => void loadLogChunk(selectedEntry.id, false, 0)}
                  >
                    从头查看
                  </Button>
                )}
                {logContent?.hasMore && (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={loadingContent || loadingMore}
                    onClick={() => void loadLogChunk(selectedEntry.id, false, logContent.nextOffset)}
                  >
                    {loadingMore ? '加载中...' : '加载更多'}
                  </Button>
                )}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-pressed={findOpen}
                  aria-label="页内查找"
                  title={`页内查找 (${findShortcutLabel})`}
                  onClick={() => {
                    if (findOpen) closeFindBar()
                    else openFindBar()
                  }}
                >
                  <Search className="size-3.5" />
                </Button>
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    if (!logContent?.content) return
                    void copyTextCrossPlatform(logContent.content).then((ok) => {
                      if (ok) toast.success('已复制当前日志内容')
                    })
                  }}
                >
                  <Copy className="size-3.5" />
                  <span>复制</span>
                </Button>
                <Button size="xs" variant="secondary" onClick={() => void handleExportCurrent()}>
                  <Download className="size-3.5" />
                  <span>导出</span>
                </Button>
              </div>
            )}
          </div>

          {selectedEntry && findOpen && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-surface-2/80 px-3 py-1">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <div className="relative flex min-w-[160px] max-w-xs flex-1 items-center">
                  <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
                  <input
                    ref={findInputRef}
                    type="text"
                    value={findQuery}
                    onChange={(e) => setFindQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        e.stopPropagation()
                        handleJumpMatch(e.shiftKey ? 'prev' : 'next')
                      }
                    }}
                    placeholder="查找当前日志..."
                    aria-label="页内查找当前日志"
                    className="h-6 w-full rounded border border-line bg-surface-1 pl-7 pr-6 font-mono text-xs text-foreground outline-none focus:border-brand/80"
                  />
                  {findQuery && (
                    <button
                      type="button"
                      title="清空查找"
                      aria-label="清空查找"
                      onClick={() => {
                        setFindQuery('')
                        focusFindInput()
                      }}
                      className="absolute right-1.5 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </div>
                {findCountLabel && (
                  <span
                    className={cn(
                      'min-w-[44px] px-1 text-center font-mono text-xs tabular-nums',
                      matchedLineIndices.length === 0 ? 'text-danger' : 'text-muted-foreground'
                    )}
                  >
                    {findCountLabel}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={matchedLineIndices.length === 0}
                  title="上一处匹配 (Shift+Enter / Shift+F3)"
                  aria-label="上一处匹配"
                  onClick={() => handleJumpMatch('prev')}
                >
                  <ChevronUp className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={matchedLineIndices.length === 0}
                  title="下一处匹配 (Enter / F3)"
                  aria-label="下一处匹配"
                  onClick={() => handleJumpMatch('next')}
                >
                  <ChevronDown className="size-3.5" />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="关闭查找 (Esc)"
                  aria-label="关闭查找"
                  onClick={closeFindBar}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
            </div>
          )}

          <div
            ref={logScrollRef}
            tabIndex={0}
            className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 font-mono text-xs leading-relaxed outline-none"
            style={
              highlightPrefs.terminalHighlightEnabled
                ? {
                    fontFamily: highlightPrefs.fontFamily || undefined,
                    backgroundColor: terminalThemeDef.terminal.background,
                    color: terminalThemeDef.terminal.foreground
                  }
                : undefined
            }
          >
            {loadingContent ? (
              <div className="py-12 text-center text-muted-foreground">正在加载日志内容...</div>
            ) : lines.length > 0 ? (
              <div
                style={{
                  height: `${rowVirtualizer.getTotalSize()}px`,
                  width: '100%',
                  position: 'relative'
                }}
              >
                {virtualRows.map((virtualRow) => {
                  const idx = virtualRow.index
                  const rawLine = lines[idx] ?? ''
                  const isTruncatable = rawLine.length > LOG_LINE_TRUNCATE_LIMIT
                  const isExpanded = isTruncatable && expandedLines.has(idx)
                  const displayLine =
                    isTruncatable && !isExpanded
                      ? rawLine.slice(0, LOG_LINE_TRUNCATE_LIMIT)
                      : rawLine
                  const isCurrentMatch = idx === currentMatchedLineIndex
                  const hasHiddenMatch =
                    isTruncatable &&
                    !isExpanded &&
                    Boolean(activeQueryLower) &&
                    !displayLine.toLowerCase().includes(activeQueryLower) &&
                    rawLine.toLowerCase().includes(activeQueryLower)

                  return (
                    <div
                      key={virtualRow.key}
                      data-index={idx}
                      ref={rowVirtualizer.measureElement}
                      onClick={
                        isTruncatable
                          ? () => {
                              const selection = window.getSelection()
                              if (selection && !selection.isCollapsed) return
                              toggleLineExpanded(idx)
                            }
                          : undefined
                      }
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${virtualRow.start}px)`
                      }}
                      className={cn(
                        'flex gap-3 rounded-sm px-1',
                        isTruncatable && 'cursor-pointer',
                        isCurrentMatch
                          ? 'bg-brand/18 ring-1 ring-inset ring-brand/50'
                          : 'hover:bg-surface-2/40'
                      )}
                    >
                      <span
                        className={cn(
                          lineNumberWidthClass,
                          'shrink-0 select-none text-right text-[11px] text-subtle-foreground tabular-nums'
                        )}
                      >
                        {idx + 1}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                        {renderLineCached(displayLine)}
                        {isTruncatable && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              toggleLineExpanded(idx)
                            }}
                            className="ml-2 inline-flex items-center rounded border border-line bg-surface-2/90 px-1.5 py-0.5 align-baseline font-sans text-[11px] font-medium leading-4 text-brand transition-colors hover:bg-surface-3"
                          >
                            {isExpanded
                              ? '收起'
                              : hasHiddenMatch
                                ? `… 已截断（共 ${rawLine.length.toLocaleString()} 字符，后续含匹配 · 点击展开）`
                                : `… 已截断（共 ${rawLine.length.toLocaleString()} 字符 · 点击展开）`}
                          </button>
                        )}
                      </span>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="py-12 text-center text-subtle-foreground">
                {selectedEntry ? '该日志暂为空' : '选择一条会话记录以回放内容'}
              </div>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={clearConfirmOpen}
        onOpenChange={setClearConfirmOpen}
        tone="danger"
        title="确认清空历史会话日志"
        description={
          hostFilter
            ? '将删除当前筛选主机的所有非活跃历史会话日志，此操作不可撤销。'
            : '将删除所有非活跃历史会话日志，此操作不可撤销。'
        }
        confirmText="清空历史"
        loading={clearingAll}
        onConfirm={handleClearAll}
      />
    </div>
  )
})

export interface SessionLogsModalProps {
  open?: boolean
  initialHostId?: string
  onOpenChange?: (open: boolean) => void
}

export function SessionLogsModal({
  open: controlledOpen,
  initialHostId = '',
  onOpenChange
}: SessionLogsModalProps) {
  const [internalOpen, setInternalOpen] = useState(false)
  const [eventHostId, setEventHostId] = useState(initialHostId)
  const escapeFindHandlerRef = useRef<(() => boolean) | null>(null)

  const isControlled = typeof controlledOpen === 'boolean'
  const isOpen = isControlled ? controlledOpen : internalOpen

  const setOpen = useCallback(
    (next: boolean) => {
      if (isControlled) onOpenChange?.(next)
      else setInternalOpen(next)
    },
    [isControlled, onOpenChange]
  )

  const registerEscapeFindHandler = useCallback((handler: (() => boolean) | null) => {
    escapeFindHandlerRef.current = handler
  }, [])

  useEffect(() => {
    const onOpenEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ hostId?: string }>).detail
      setEventHostId(detail?.hostId ?? initialHostId)
      setOpen(true)
    }
    window.addEventListener(OPEN_SESSION_LOGS_EVENT, onOpenEvent)
    return () => window.removeEventListener(OPEN_SESSION_LOGS_EVENT, onOpenEvent)
  }, [initialHostId, setOpen])

  if (!isOpen) return null

  return (
    <AppModal
      open
      onOpenChange={setOpen}
      title="会话日志与历史检索"
      icon={<ScrollText className="size-4" />}
      size="xl"
      height="lg"
      bodyPadding="none"
      bodyScrollable={false}
      onEscapeKeyDown={(e) => {
        if (escapeFindHandlerRef.current?.()) {
          e.preventDefault()
        }
      }}
    >
      <SessionLogsPanel
        initialHostId={eventHostId}
        registerEscapeFindHandler={registerEscapeFindHandler}
      />
    </AppModal>
  )
}
