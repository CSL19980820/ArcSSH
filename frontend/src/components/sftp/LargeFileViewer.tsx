import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  FileWarning,
  Loader2,
  Pause,
  Pencil,
  Play,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  WrapText,
  X
} from '@/components/icons'
import type {
  CodeMirrorDocumentHandle,
  CodeMirrorDocumentStatus,
  FileEncoding
} from '@/components/sftp/CodeMirrorDocument'
import {
  EditorFindReplaceBar,
  type EditorFindReplaceBarHandle,
  EditorGotoLineBar,
  type GotoLineTarget
} from '@/components/sftp/EditorFindReplaceBar'
import type { EditorSearchOptions } from '@/components/sftp/editorSearchEngine'
import {
  type FileChunkRequest,
  type FileChunkResponse,
  inspectLargeFile,
  jumpLargeFileToLine,
  LARGE_FILE_DEFAULT_WINDOW_BYTES,
  LARGE_FILE_INITIAL_WINDOW_BYTES,
  type LargeFileHit,
  type LargeFileMeta,
  type LargeFileSearchResponse,
  openFileSmart,
  readLargeFileChunk,
  searchLargeFile
} from '@/components/sftp/largeFileApi'
import {
  buildLargeChunkCacheKey,
  buildLargeFileCachePrefix,
  countWindowLogLevels,
  createSingleChunkWindow,
  detectLargeFileLabel,
  filterLinesByLevel,
  findLineInWindow,
  findMatchesInDisplayLines,
  flattenWindowLines,
  formatCompactCount,
  formatLargeByteSize,
  getCachedSemanticSegments,
  LargeChunkCache,
  type LargeDisplayLine,
  type LargeWindowState,
  lineMatchesHint,
  type LogLevelFilter,
  LONG_LINE_TRUNCATE_CHARS,
  LruCache,
  mergeChunkIntoWindow,
  mergeSegmentsWithMatches,
  normalizeLargeEncoding
} from '@/components/sftp/largeFileHelpers'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { copyTextCrossPlatform, isMacOS, modKeyLabel } from '@/lib/platform'
import { createPreviewHighlighter, type HighlightStyledSegment } from '@/lib/terminalHighlighter'
import { resolveEffectiveTerminalTheme } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'

const LIVE_TAIL_INTERVAL_MS = 1500
const FLASH_HIGHLIGHT_DURATION_MS = 1800
const EDGE_LOAD_THRESHOLD_ITEMS = 40
const EDGE_LOAD_THRESHOLD_PX = 900
const TAIL_USER_SCROLL_UP_THRESHOLD_PX = 48
const LOCAL_SEARCH_DEBOUNCE_LINES = 2500
const LOCAL_SEARCH_DEBOUNCE_MS = 30
const SLIDER_PREVIEW_THROTTLE_MS = 160
const STATUS_LINE_THROTTLE_MS = 120

function isMissingSmartOpenMethod(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    msg.includes('not found') ||
    msg.includes('unknown') ||
    msg.includes('404') ||
    msg.includes('尚未绑定') ||
    msg.includes('is not a function')
  )
}

export interface LargeFileViewerHandle extends CodeMirrorDocumentHandle {
  openGotoLine: () => void
  jumpToPercent: (percent: number) => void
  jumpToLine: (lineNumber: number) => void
  jumpToOffset: (byteOffset: number, targetLineNumber?: number, hintText?: string) => void
  toggleFollowTail: () => void
  forceLoadBinary: () => void
}

export interface LargeFileViewerProps {
  sessionId: string
  remotePath: string
  fileName: string
  active?: boolean
  initialMeta?: LargeFileMeta | null
  initialChunk?: FileChunkResponse | null
  onStatusChange?: (status: CodeMirrorDocumentStatus) => void
  onLargeFileMeta?: (meta: LargeFileMeta) => void
  onSwitchToEditMode?: () => void
  onCancelBinary?: () => void
  onRequestClose?: () => void
}

type PendingScrollAction =
  | { type: 'none' }
  | { type: 'top' }
  | { type: 'bottom' }
  | { type: 'lineKey'; key: string; flash?: boolean }
  | {
      type: 'target'
      targetLineNumber?: number
      targetByteOffset?: number
      hintText?: string
      flash?: boolean
    }
  | { type: 'preserveAnchor'; anchorKey: string; anchorOffsetDelta: number }

function renderHitSnippet(hit: LargeFileHit, query: string): React.ReactNode {
  const text = hit.text || ''
  if (!text) return ' '

  let start = Math.max(0, Math.min(text.length, hit.matchStart))
  let len = Math.max(0, Math.min(text.length - start, hit.matchLength))

  // 兼容按字节偏移或混合编码裁剪造成的偏移差异
  if (query && len > 0) {
    const sliceLower = text.slice(start, start + len).toLowerCase()
    const qLower = query.toLowerCase()
    if (!sliceLower.includes(qLower) && !qLower.includes(sliceLower)) {
      const fallbackIdx = text.toLowerCase().indexOf(qLower)
      if (fallbackIdx >= 0) {
        start = fallbackIdx
        len = query.length
      }
    }
  } else if (query && len === 0) {
    const fallbackIdx = text.toLowerCase().indexOf(query.toLowerCase())
    if (fallbackIdx >= 0) {
      start = fallbackIdx
      len = query.length
    }
  }

  if (len <= 0) return text
  const end = Math.min(text.length, start + len)
  return (
    <>
      {start > 0 ? text.slice(0, start) : null}
      <mark className="rounded-xs bg-[var(--status-warning-bg)] px-0.5 font-semibold text-warning">
        {text.slice(start, end)}
      </mark>
      {end < text.length ? text.slice(end) : null}
    </>
  )
}

interface LargeFileLineRowProps {
  line: LargeDisplayLine
  virtualIndex: number
  virtualStart: number
  rowHeight: number
  wordWrap: boolean
  expanded: boolean
  isFlash: boolean
  gutterWidthPx: number
  semanticEnabled: boolean
  highlighter: ReturnType<typeof createPreviewHighlighter> | null
  highlightCache: LruCache<string, HighlightStyledSegment[]>
  matchRanges?: readonly [number, number][]
  activeMatchRange?: readonly [number, number] | null
  measureElement?: (node: HTMLElement | null) => void
  onToggleExpand: (lineKey: string) => void
  onCopyLine: (text: string) => void
}

const LargeFileLineRow = React.memo(function LargeFileLineRow({
  line,
  virtualIndex,
  virtualStart,
  rowHeight,
  wordWrap,
  expanded,
  isFlash,
  gutterWidthPx,
  semanticEnabled,
  highlighter,
  highlightCache,
  matchRanges,
  activeMatchRange,
  measureElement,
  onToggleExpand,
  onCopyLine
}: LargeFileLineRowProps) {
  const isLong = line.text.length > LONG_LINE_TRUNCATE_CHARS
  const displayText =
    isLong && !expanded ? line.text.slice(0, LONG_LINE_TRUNCATE_CHARS) : line.text

  const renderedSegments = useMemo(() => {
    if (!displayText) return []
    const baseSegments = semanticEnabled
      ? getCachedSemanticSegments(displayText, highlighter, highlightCache)
      : [{ text: displayText }]
    return mergeSegmentsWithMatches(baseSegments, displayText, matchRanges, activeMatchRange)
  }, [displayText, semanticEnabled, highlighter, highlightCache, matchRanges, activeMatchRange])

  return (
    <div
      ref={wordWrap ? measureElement : undefined}
      data-index={virtualIndex}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: wordWrap ? '100%' : undefined,
        minWidth: '100%',
        minHeight: `${rowHeight}px`,
        height: wordWrap ? undefined : `${rowHeight}px`,
        transform: `translateY(${virtualStart}px)`,
        contain: 'layout style paint'
      }}
      className={cn(
        'group flex items-start transition-colors hover:bg-hover/65',
        isFlash && 'bg-[color-mix(in_srgb,var(--brand)_18%,transparent)]'
      )}
    >
      {/* 左侧行号列（横向滚动时粘滞固定在左侧，以文字色区分告警与错误行） */}
      <div
        style={{ width: `${gutterWidthPx}px`, lineHeight: `${rowHeight}px` }}
        className={cn(
          'sticky left-0 z-10 flex shrink-0 items-center justify-end border-r border-line-subtle/70 bg-terminal pr-2.5 pl-1.5 font-mono text-[11px] select-none tabular-nums',
          isFlash
            ? 'bg-[color-mix(in_srgb,var(--brand)_18%,var(--terminal-bg))] font-semibold text-brand'
            : line.level === 'error'
              ? 'font-medium text-danger'
              : line.level === 'warn'
                ? 'font-medium text-warning'
                : 'text-subtle-foreground group-hover:text-muted-foreground'
        )}
      >
        <span className="truncate">
          {line.lineNumberExact ? line.lineNumber : `~${line.lineNumber}`}
        </span>
      </div>

      {/* 行内容区 */}
      <div
        style={{ lineHeight: `${rowHeight}px` }}
        className={cn(
          'selectable min-w-0 flex-1 px-3 font-mono',
          wordWrap ? 'break-all whitespace-pre-wrap' : 'whitespace-pre'
        )}
      >
        {renderedSegments.length === 0 ? (
          <span> </span>
        ) : (
          renderedSegments.map((seg, idx) => {
            if (seg.matchKind === 'active') {
              return (
                <mark
                  key={idx}
                  className="rounded-xs bg-[var(--brand)] px-0.5 font-semibold text-[var(--brand-foreground)]"
                >
                  {seg.text}
                </mark>
              )
            }
            if (seg.matchKind === 'normal') {
              return (
                <mark
                  key={idx}
                  className="rounded-xs bg-[var(--status-warning-bg)] px-0.5 font-semibold text-warning"
                >
                  {seg.text}
                </mark>
              )
            }
            const hasStyle = Boolean(seg.color || seg.bold || seg.dim || seg.underline)
            if (!hasStyle) return <React.Fragment key={idx}>{seg.text}</React.Fragment>
            return (
              <span
                key={idx}
                style={{
                  ...(seg.color ? { color: seg.color } : {}),
                  ...(seg.bold ? { fontWeight: 700 } : {}),
                  ...(seg.dim ? { opacity: 0.62 } : {})
                }}
                className={seg.underline ? 'underline underline-offset-2' : undefined}
              >
                {seg.text}
              </span>
            )
          })
        )}

        {isLong && (
          <button
            type="button"
            onClick={() => onToggleExpand(line.key)}
            className="ml-2 inline-flex items-center gap-1 rounded border border-line bg-surface-2 px-1.5 py-0.5 font-sans text-[11px] leading-none text-brand transition-colors hover:border-brand/50 hover:bg-surface-3"
          >
            {expanded
              ? '收起超长行'
              : `已截断超长行（共 ${line.text.length.toLocaleString('en-US')} 字符）· 点击展开完整内容`}
          </button>
        )}
      </div>

      {/* 悬停单行复制按钮 */}
      <button
        type="button"
        title="复制本行"
        aria-label="复制本行"
        onClick={() => onCopyLine(line.text)}
        className="sticky right-2 z-10 mt-0.5 mr-1.5 inline-flex size-5 shrink-0 items-center justify-center rounded bg-surface-2/90 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-3 hover:text-foreground"
      >
        <Copy className="size-3" />
      </button>
    </div>
  )
})

/**
 * 远程大文件 / 超大日志极速只读阅读器：
 * 支持分片滑动窗口缓存（最多 8 片 / 2MB）、虚拟滚动、超长单行安全截断、
 * 可见行按需着色 + LRU 500 行缓存、Live Tail 实时追尾与轮转恢复、以及远端全文极速检索。
 */
export const LargeFileViewer = forwardRef<LargeFileViewerHandle, LargeFileViewerProps>(
  function LargeFileViewer(
    {
      sessionId,
      remotePath,
      fileName,
      active = true,
      initialMeta = null,
      initialChunk = null,
      onStatusChange,
      onLargeFileMeta,
      onSwitchToEditMode,
      onCancelBinary,
      onRequestClose
    },
    ref
  ) {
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
        fontFamily: s.prefs.fontFamily,
        editorFontSize: s.prefs.editorFontSize,
        editorWordWrap: s.prefs.editorWordWrap
      }))
    )

    const hostId = useSessionsStore((s) => s.sessionById[sessionId]?.hostId)
    const hostTerminalThemeId = useHostsStore((s) =>
      hostId ? s.hosts.find((h) => h.id === hostId)?.terminalThemeId : undefined
    )

    const effectiveFontSize =
      typeof highlightPrefs.editorFontSize === 'number' &&
      highlightPrefs.editorFontSize >= 11 &&
      highlightPrefs.editorFontSize <= 20
        ? highlightPrefs.editorFontSize
        : 13
    const rowHeight = Math.max(19, Math.round(effectiveFontSize * 1.56))

    const terminalThemeDef = useMemo(
      () => resolveEffectiveTerminalTheme(highlightPrefs, hostTerminalThemeId),
      [highlightPrefs, hostTerminalThemeId]
    )

    const [meta, setMeta] = useState<LargeFileMeta | null>(initialMeta)
    const [windowState, setWindowState] = useState<LargeWindowState | null>(null)
    const [encoding, setEncoding] = useState<FileEncoding>(() =>
      normalizeLargeEncoding(initialMeta?.encoding)
    )
    const [initialLoading, setInitialLoading] = useState(true)
    const [navLoading, setNavLoading] = useState(false)
    const [edgeLoading, setEdgeLoading] = useState<'prev' | 'next' | null>(null)
    const [loadError, setLoadError] = useState('')
    const [binaryGuard, setBinaryGuard] = useState(false)
    const [lastDurationMs, setLastDurationMs] = useState(0)

    const [wordWrap, setWordWrap] = useState<boolean>(() => Boolean(highlightPrefs.editorWordWrap))
    const [semanticEnabled, setSemanticEnabled] = useState<boolean>(() =>
      Boolean(highlightPrefs.terminalHighlightEnabled)
    )
    const [logLevelFilter, setLogLevelFilter] = useState<LogLevelFilter>('all')
    const [expandedLineKeys, setExpandedLineKeys] = useState<Set<string>>(() => new Set())
    const [flashLineKey, setFlashLineKey] = useState<string | null>(null)

    const [followTail, setFollowTail] = useState(false)
    const [tailPausedByUser, setTailPausedByUser] = useState(false)
    const [rotatedBanner, setRotatedBanner] = useState(false)

    // 进度条拖拽状态（0..100）
    const [scrubbingPercent, setScrubbingPercent] = useState<number | null>(null)
    const scrubbingPercentRef = useRef<number | null>(null)

    // 查找与跳行状态
    const [searchOpen, setSearchOpen] = useState(false)
    const [gotoOpen, setGotoOpen] = useState(false)
    const [searchQuery, setSearchQuery] = useState('')
    const [searchOptions, setSearchOptions] = useState<EditorSearchOptions>({
      query: '',
      isRegex: false,
      caseSensitive: false,
      wholeWord: false
    })
    const [localMatchIdx, setLocalMatchIdx] = useState(-1)
    const [remoteSearching, setRemoteSearching] = useState(false)
    const [remoteSearchError, setRemoteSearchError] = useState<string | null>(null)
    const [remoteSearchResult, setRemoteSearchResult] = useState<LargeFileSearchResponse | null>(
      null
    )
    const [remoteSearchQuerySig, setRemoteSearchQuerySig] = useState('')
    const [activeRemoteHitIdx, setActiveRemoteHitIdx] = useState(-1)
    const [drawerOpen, setDrawerOpen] = useState(false)
    const [drawerCollapsed, setDrawerCollapsed] = useState(false)

    // 核心引用
    const rootRef = useRef<HTMLDivElement | null>(null)
    const scrollParentRef = useRef<HTMLDivElement | null>(null)
    const findBarRef = useRef<EditorFindReplaceBarHandle | null>(null)
    const drawerScrollRef = useRef<HTMLDivElement | null>(null)
    const chunkIdSeqRef = useRef(1)
    const navSeqRef = useRef(0)
    const edgeSeqRef = useRef(0)
    const navAbortRef = useRef<AbortController | null>(null)
    const searchAbortRef = useRef<AbortController | null>(null)
    const inFlightEdgeRef = useRef<'prev' | 'next' | null>(null)
    const tailInFlightRef = useRef(false)
    const forcedBinaryRef = useRef(false)
    const explicitEncodingRef = useRef<'' | FileEncoding>('')
    const pendingScrollRef = useRef<PendingScrollAction>({ type: 'none' })
    const programmaticScrollRef = useRef(false)
    const flashTimerRef = useRef<number | null>(null)
    const windowStateRef = useRef<LargeWindowState | null>(null)
    windowStateRef.current = windowState
    const chunkCacheRef = useRef<LargeChunkCache>(new LargeChunkCache())
    const totalFileSizeRef = useRef<number>(initialMeta?.size ?? 0)
    const latestModTimeRef = useRef<number>(initialMeta?.modTime ?? 0)
    const adjacentPrefetchRafRef = useRef<number | null>(null)
    const scrubPreviewTimerRef = useRef<number | null>(null)
    const lastScrubDispatchAtRef = useRef(0)
    const lastScrubDispatchedPctRef = useRef<number | null>(null)
    const statusThrottleTimerRef = useRef<number | null>(null)
    const lastStatusPushAtRef = useRef(0)
    const latestCursorLineRef = useRef(1)
    const currentSearchSigRef = useRef('')

    const allocChunkId = useCallback(() => {
      const id = chunkIdSeqRef.current
      chunkIdSeqRef.current += 1
      return id
    }, [])

    // 可见行语义高亮 + 500 行 LRU 缓存
    const highlightCacheRef = useRef<LruCache<string, HighlightStyledSegment[]>>(new LruCache(500))
    const previewHighlighter = useMemo(() => {
      if (!semanticEnabled) return null
      return createPreviewHighlighter(
        terminalThemeDef.mode,
        highlightPrefs.terminalHighlightRules,
        terminalThemeDef.terminal
      )
    }, [
      semanticEnabled,
      terminalThemeDef.mode,
      terminalThemeDef.terminal,
      highlightPrefs.terminalHighlightRules
    ])

    useEffect(() => {
      highlightCacheRef.current.clear()
    }, [previewHighlighter])

    useEffect(() => {
      setWordWrap(Boolean(highlightPrefs.editorWordWrap))
    }, [highlightPrefs.editorWordWrap])

    // 扁平化窗口行 & 日志级别统计
    const allLines = useMemo(
      () => (windowState ? flattenWindowLines(windowState) : []),
      [windowState]
    )
    const levelCounts = useMemo(() => countWindowLogLevels(windowState), [windowState])
    const filteredLines = useMemo(
      () => filterLinesByLevel(allLines, logLevelFilter),
      [allLines, logLevelFilter]
    )
    const filteredLinesRef = useRef(filteredLines)
    filteredLinesRef.current = filteredLines

    // 左侧行号列动态宽度（适配大行号与 ~ 前缀）
    const gutterWidthPx = useMemo(() => {
      const maxLineNo = allLines.length > 0 ? allLines[allLines.length - 1].lineNumber : 1
      const digits = Math.max(4, String(maxLineNo).length + 1)
      return Math.min(116, Math.max(58, digits * 8 + 20))
    }, [allLines])

    // 虚拟列表（固定行高 vs 自动换行动态测高；scrollParentRef 内仅含单一列表容器保证 0 原点精确对齐）
    const rowVirtualizer = useVirtualizer({
      count: filteredLines.length,
      getScrollElement: () => scrollParentRef.current,
      estimateSize: () => rowHeight,
      getItemKey: (index) => filteredLines[index]?.key ?? index,
      overscan: 14,
      paddingStart: 4,
      paddingEnd: 8,
      measureElement: wordWrap ? (el) => el.getBoundingClientRect().height : undefined
    })

    useEffect(() => {
      rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item) => {
        if (!wordWrap) return false
        const offset = rowVirtualizer.scrollOffset ?? 0
        return item.start < offset
      }
    }, [rowVirtualizer, wordWrap])

    useEffect(() => {
      rowVirtualizer.measure()
    }, [rowVirtualizer, wordWrap, effectiveFontSize])

    useEffect(() => {
      if (active) {
        const raf = requestAnimationFrame(() => rowVirtualizer.measure())
        return () => cancelAnimationFrame(raf)
      }
      return undefined
    }, [active, rowVirtualizer])

    // 全文件抽屉虚拟列表
    const drawerHits = remoteSearchResult?.hits ?? []
    const drawerVirtualizer = useVirtualizer({
      count: drawerHits.length,
      getScrollElement: () => drawerScrollRef.current,
      estimateSize: () => 28,
      overscan: 8
    })

    // 局部窗口实时搜索（大于 2500 行启用 30ms 微防抖；清空或小窗口 0ms 同步）
    const [debouncedSearchState, setDebouncedSearchState] = useState<{
      query: string
      isRegex: boolean
      caseSensitive: boolean
      wholeWord: boolean
    }>({
      query: searchQuery,
      isRegex: Boolean(searchOptions.isRegex),
      caseSensitive: Boolean(searchOptions.caseSensitive),
      wholeWord: Boolean(searchOptions.wholeWord)
    })

    useEffect(() => {
      const nextParams = {
        query: searchQuery,
        isRegex: Boolean(searchOptions.isRegex),
        caseSensitive: Boolean(searchOptions.caseSensitive),
        wholeWord: Boolean(searchOptions.wholeWord)
      }
      if (!searchQuery || filteredLines.length <= LOCAL_SEARCH_DEBOUNCE_LINES) {
        setDebouncedSearchState(nextParams)
        return undefined
      }
      const timer = window.setTimeout(() => {
        setDebouncedSearchState(nextParams)
      }, LOCAL_SEARCH_DEBOUNCE_MS)
      return () => window.clearTimeout(timer)
    }, [
      searchQuery,
      searchOptions.isRegex,
      searchOptions.caseSensitive,
      searchOptions.wholeWord,
      filteredLines.length
    ])

    const activeLocalSearchQuery =
      !searchQuery || filteredLines.length <= LOCAL_SEARCH_DEBOUNCE_LINES
        ? searchQuery
        : debouncedSearchState.query

    const localSearch = useMemo(
      () =>
        findMatchesInDisplayLines(filteredLines, {
          query: activeLocalSearchQuery,
          isRegex:
            !searchQuery || filteredLines.length <= LOCAL_SEARCH_DEBOUNCE_LINES
              ? Boolean(searchOptions.isRegex)
              : debouncedSearchState.isRegex,
          caseSensitive:
            !searchQuery || filteredLines.length <= LOCAL_SEARCH_DEBOUNCE_LINES
              ? Boolean(searchOptions.caseSensitive)
              : debouncedSearchState.caseSensitive,
          wholeWord:
            !searchQuery || filteredLines.length <= LOCAL_SEARCH_DEBOUNCE_LINES
              ? Boolean(searchOptions.wholeWord)
              : debouncedSearchState.wholeWord
        }),
      [
        filteredLines,
        searchQuery,
        activeLocalSearchQuery,
        searchOptions.isRegex,
        searchOptions.caseSensitive,
        searchOptions.wholeWord,
        debouncedSearchState
      ]
    )

    useEffect(() => {
      setLocalMatchIdx(localSearch.matches.length > 0 ? 0 : -1)
    }, [
      activeLocalSearchQuery,
      debouncedSearchState.isRegex,
      debouncedSearchState.caseSensitive,
      debouncedSearchState.wholeWord,
      logLevelFilter
    ])

    const currentSearchSig = useMemo(
      () =>
        `${searchQuery}\0${searchOptions.isRegex ? 1 : 0}\0${searchOptions.caseSensitive ? 1 : 0}\0${searchOptions.wholeWord ? 1 : 0}`,
      [searchQuery, searchOptions.isRegex, searchOptions.caseSensitive, searchOptions.wholeWord]
    )
    currentSearchSigRef.current = currentSearchSig
    const isRemoteSearchSynced = Boolean(
      remoteSearchResult && remoteSearchQuerySig === currentSearchSig
    )

    const triggerFlashLine = useCallback((key: string | null) => {
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current)
        flashTimerRef.current = null
      }
      setFlashLineKey(key)
      if (key) {
        flashTimerRef.current = window.setTimeout(() => {
          flashTimerRef.current = null
          setFlashLineKey(null)
        }, FLASH_HIGHLIGHT_DURATION_MS)
      }
    }, [])

    useEffect(() => {
      return () => {
        if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
        if (adjacentPrefetchRafRef.current !== null) {
          cancelAnimationFrame(adjacentPrefetchRafRef.current)
          adjacentPrefetchRafRef.current = null
        }
        if (scrubPreviewTimerRef.current !== null) {
          window.clearTimeout(scrubPreviewTimerRef.current)
          scrubPreviewTimerRef.current = null
        }
        if (statusThrottleTimerRef.current !== null) {
          window.clearTimeout(statusThrottleTimerRef.current)
          statusThrottleTimerRef.current = null
        }
        navAbortRef.current?.abort()
        searchAbortRef.current?.abort()
      }
    }, [])

    const markProgrammaticScroll = useCallback(() => {
      programmaticScrollRef.current = true
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          programmaticScrollRef.current = false
        })
      })
    }, [])

    // 布局同步阶段执行锚点无跳动补偿或精准滚动定位
    useLayoutEffect(() => {
      const action = pendingScrollRef.current
      if (action.type === 'none') return
      const scrollEl = scrollParentRef.current
      const ws = windowStateRef.current
      if (!scrollEl || !ws) {
        pendingScrollRef.current = { type: 'none' }
        return
      }
      pendingScrollRef.current = { type: 'none' }

      if (action.type === 'preserveAnchor') {
        const idx = filteredLines.findIndex((line) => line.key === action.anchorKey)
        if (idx >= 0) {
          const offsetPair = rowVirtualizer.getOffsetForIndex(idx, 'start')
          const newStart = offsetPair ? offsetPair[0] : idx * rowHeight + 4
          markProgrammaticScroll()
          scrollEl.scrollTop = Math.max(0, newStart - action.anchorOffsetDelta)
          rowVirtualizer.measure()
        }
        return
      }

      if (action.type === 'top') {
        markProgrammaticScroll()
        scrollEl.scrollTop = 0
        return
      }

      if (action.type === 'bottom') {
        markProgrammaticScroll()
        if (filteredLines.length > 0) {
          rowVirtualizer.scrollToIndex(filteredLines.length - 1, { align: 'end' })
          requestAnimationFrame(() => {
            if (scrollParentRef.current) {
              scrollParentRef.current.scrollTop = scrollParentRef.current.scrollHeight
            }
          })
        } else {
          scrollEl.scrollTop = 0
        }
        return
      }

      if (action.type === 'lineKey') {
        const idx = filteredLines.findIndex((l) => l.key === action.key)
        if (idx >= 0) {
          markProgrammaticScroll()
          rowVirtualizer.scrollToIndex(idx, { align: 'center' })
          if (wordWrap) {
            requestAnimationFrame(() => {
              markProgrammaticScroll()
              rowVirtualizer.scrollToIndex(idx, { align: 'center' })
            })
          }
          if (action.flash) triggerFlashLine(action.key)
        }
        return
      }

      if (action.type === 'target') {
        const matched = findLineInWindow(ws, filteredLines, {
          targetLineNumber: action.targetLineNumber,
          targetByteOffset: action.targetByteOffset,
          hintText: action.hintText
        })
        if (matched) {
          const idx = filteredLines.findIndex((l) => l.key === matched.key)
          if (idx >= 0) {
            markProgrammaticScroll()
            rowVirtualizer.scrollToIndex(idx, { align: 'center' })
            if (wordWrap) {
              requestAnimationFrame(() => {
                markProgrammaticScroll()
                rowVirtualizer.scrollToIndex(idx, { align: 'center' })
              })
            }
            if (action.flash) triggerFlashLine(matched.key)
          }
        }
      }
    }, [
      windowState,
      filteredLines,
      rowHeight,
      rowVirtualizer,
      wordWrap,
      markProgrammaticScroll,
      triggerFlashLine
    ])

    // 清除当前文件在客户端分片池里的所有历史缓存
    const clearCurrentFileChunkCache = useCallback(
      (modTimeOverride?: number) => {
        const enc = explicitEncodingRef.current || encoding
        chunkCacheRef.current.invalidateFile(
          buildLargeFileCachePrefix(sessionId, remotePath, enc, latestModTimeRef.current)
        )
        if (typeof modTimeOverride === 'number' && modTimeOverride !== latestModTimeRef.current) {
          chunkCacheRef.current.invalidateFile(
            buildLargeFileCachePrefix(sessionId, remotePath, enc, modTimeOverride)
          )
        }
        chunkCacheRef.current.invalidateFile(
          buildLargeFileCachePrefix(sessionId, remotePath, enc, 0)
        )
      },
      [sessionId, remotePath, encoding]
    )

    const cacheChunkResponse = useCallback(
      (specKey: string | null, resp: FileChunkResponse) => {
        const prevMod = latestModTimeRef.current
        if (resp.rotated) {
          clearCurrentFileChunkCache(resp.modTime)
        } else if (resp.modTime > 0 && prevMod > 0 && resp.modTime !== prevMod) {
          clearCurrentFileChunkCache(prevMod)
        }
        if (resp.fileSize >= 0) totalFileSizeRef.current = resp.fileSize
        if (resp.modTime > 0) latestModTimeRef.current = resp.modTime

        if (!specKey || resp.rotated || resp.isBinary) return
        const enc = explicitEncodingRef.current || normalizeLargeEncoding(resp.encoding) || encoding
        const cacheKey = buildLargeChunkCacheKey(
          sessionId,
          remotePath,
          enc,
          resp.modTime || latestModTimeRef.current,
          specKey
        )
        chunkCacheRef.current.set(cacheKey, resp)
      },
      [sessionId, remotePath, encoding, clearCurrentFileChunkCache]
    )

    const fetchChunkWithCache = useCallback(
      async (
        req: FileChunkRequest,
        specKey: string | null,
        signal?: AbortSignal,
        options?: { bypassCache?: boolean; allowSkipStat?: boolean }
      ): Promise<FileChunkResponse> => {
        const enc = req.encoding || explicitEncodingRef.current || encoding
        if (specKey && !options?.bypassCache) {
          const cacheKey = buildLargeChunkCacheKey(
            sessionId,
            remotePath,
            enc,
            latestModTimeRef.current,
            specKey
          )
          const cached = chunkCacheRef.current.get(cacheKey)
          if (cached) {
            return cached
          }
        }

        const knownSize = totalFileSizeRef.current
        const canSkipStat =
          Boolean(options?.allowSkipStat) &&
          knownSize > 0 &&
          (req.mode === 'offset' || req.mode === 'percent')
        const finalReq: FileChunkRequest = canSkipStat
          ? { ...req, knownFileSize: knownSize, skipStat: true }
          : req

        const resp = await readLargeFileChunk(sessionId, remotePath, finalReq, signal)
        cacheChunkResponse(specKey, resp)
        return resp
      },
      [sessionId, remotePath, encoding, cacheChunkResponse]
    )

    // 捕获当前可视顶行作为无缝衔接锚点
    const captureViewportAnchor = useCallback((): { key: string; delta: number } | null => {
      const scrollEl = scrollParentRef.current
      if (!scrollEl) return null
      const vItems = rowVirtualizer.getVirtualItems()
      if (vItems.length === 0) return null
      const scrollTop = scrollEl.scrollTop
      const anchor = vItems.find((item) => item.end > scrollTop) ?? vItems[0]
      const line = filteredLinesRef.current[anchor.index]
      if (!line) return null
      return { key: line.key, delta: anchor.start - scrollTop }
    }, [rowVirtualizer])

    // 应用整片重置式响应（head / tail / percent / jumpToLine / jumpToOffset）
    const applyResetResponse = useCallback(
      (
        resp: FileChunkResponse,
        scrollIntent: PendingScrollAction,
        options?: { forceText?: boolean }
      ) => {
        if (resp.fileSize >= 0) totalFileSizeRef.current = resp.fileSize
        if (resp.modTime > 0) latestModTimeRef.current = resp.modTime
        if (resp.rotated) {
          clearCurrentFileChunkCache(resp.modTime)
        }
        if (resp.isBinary && !options?.forceText && !forcedBinaryRef.current) {
          setBinaryGuard(true)
          setWindowState(null)
          return
        }
        setBinaryGuard(false)
        setLoadError('')
        setExpandedLineKeys(new Set())
        const nextWin = createSingleChunkWindow(resp, allocChunkId)
        setEncoding(nextWin.encoding)
        setLastDurationMs(resp.durationMs || 0)
        pendingScrollRef.current = scrollIntent
        setWindowState(nextWin)
        if (resp.rotated) {
          setRotatedBanner(true)
          toast.info('检测到日志文件已轮转，已自动切换到新文件尾部')
        }
      },
      [allocChunkId, clearCurrentFileChunkCache]
    )

    // 首屏完成布局后立即静默预取相邻 256KB 分片，提前铺好上下滚缓冲
    const scheduleAdjacentPrefetch = useCallback(
      (firstResp: FileChunkResponse, capturedNavSeq: number, signal: AbortSignal) => {
        if (adjacentPrefetchRafRef.current !== null) {
          cancelAnimationFrame(adjacentPrefetchRafRef.current)
          adjacentPrefetchRafRef.current = null
        }
        if (firstResp.isBinary || firstResp.fileSize <= 0) return

        const dir: 'prev' | 'next' | null =
          firstResp.hasPrev && firstResp.startOffset > 0
            ? 'prev'
            : firstResp.hasNext && firstResp.endOffset < firstResp.fileSize
              ? 'next'
              : null
        if (!dir) return

        const targetOffset = dir === 'prev' ? firstResp.startOffset : firstResp.endOffset
        const enc = explicitEncodingRef.current || normalizeLargeEncoding(firstResp.encoding)
        const specKey = `edge:${dir}:${targetOffset}:${enc}`

        const kickOff = () => {
          adjacentPrefetchRafRef.current = null
          if (signal.aborted || capturedNavSeq !== navSeqRef.current) return
          if (inFlightEdgeRef.current !== null) return
          const currentWs = windowStateRef.current
          if (!currentWs || currentWs.chunks.length === 0) return

          const capturedEdgeSeq = edgeSeqRef.current
          inFlightEdgeRef.current = dir
          void (async () => {
            try {
              const resp = await fetchChunkWithCache(
                {
                  mode: 'offset',
                  offset: targetOffset,
                  windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
                  encoding: enc,
                  direction: dir === 'prev' ? 'backward' : 'forward'
                },
                specKey,
                signal,
                { allowSkipStat: true }
              )
              if (
                signal.aborted ||
                capturedNavSeq !== navSeqRef.current ||
                capturedEdgeSeq !== edgeSeqRef.current
              ) {
                return
              }
              const latestWs = windowStateRef.current
              if (!latestWs) return

              const anchor = captureViewportAnchor()
              const merged = mergeChunkIntoWindow(
                latestWs,
                resp,
                dir === 'prev' ? 'prepend' : 'append',
                allocChunkId
              )
              if (merged.changed) {
                if (
                  anchor &&
                  (dir === 'prev' || merged.next.chunks[0]?.id !== latestWs.chunks[0]?.id)
                ) {
                  pendingScrollRef.current = {
                    type: 'preserveAnchor',
                    anchorKey: anchor.key,
                    anchorOffsetDelta: anchor.delta
                  }
                } else {
                  pendingScrollRef.current = { type: 'none' }
                }
                setWindowState(merged.next)
              }
            } catch {
              // 首屏后台预取静默容错，不影响用户阅读
            } finally {
              if (inFlightEdgeRef.current === dir) {
                inFlightEdgeRef.current = null
              }
            }
          })()
        }

        // 等两帧确保首屏 scrollToIndex(top/bottom) 已完成真实滚动再并入相邻分片，防止视口跳动
        adjacentPrefetchRafRef.current = requestAnimationFrame(() => {
          adjacentPrefetchRafRef.current = requestAnimationFrame(kickOff)
        })
      },
      [fetchChunkWithCache, captureViewportAnchor, allocChunkId]
    )

    // 发起新一次导航请求（自动取消未完成旧导航）
    const runNavigationRequest = useCallback(
      async (
        fetcher: (signal: AbortSignal) => Promise<FileChunkResponse>,
        scrollIntent: PendingScrollAction,
        options?: { isInitial?: boolean; forceText?: boolean; pauseTail?: boolean }
      ) => {
        navAbortRef.current?.abort()
        const controller = new AbortController()
        navAbortRef.current = controller
        const seq = ++navSeqRef.current
        edgeSeqRef.current += 1
        inFlightEdgeRef.current = null
        setEdgeLoading(null)

        if (options?.pauseTail) {
          setFollowTail(false)
          setTailPausedByUser(false)
        }
        if (options?.isInitial) setInitialLoading(true)
        else setNavLoading(true)

        try {
          const resp = await fetcher(controller.signal)
          if (seq !== navSeqRef.current || controller.signal.aborted) return
          applyResetResponse(resp, scrollIntent, { forceText: options?.forceText })
        } catch (err) {
          if (controller.signal.aborted || seq !== navSeqRef.current) return
          if (err instanceof DOMException && err.name === 'AbortError') return
          const msg = err instanceof Error ? err.message : String(err)
          setLoadError(msg)
        } finally {
          if (seq === navSeqRef.current) {
            setInitialLoading(false)
            setNavLoading(false)
          }
        }
      },
      [applyResetResponse]
    )

    // 初次挂载 / 文件路径变化加载
    useEffect(() => {
      let cancelled = false
      const controller = new AbortController()
      if (adjacentPrefetchRafRef.current !== null) {
        cancelAnimationFrame(adjacentPrefetchRafRef.current)
        adjacentPrefetchRafRef.current = null
      }
      if (scrubPreviewTimerRef.current !== null) {
        window.clearTimeout(scrubPreviewTimerRef.current)
        scrubPreviewTimerRef.current = null
      }
      lastScrubDispatchedPctRef.current = null
      navAbortRef.current?.abort()
      navAbortRef.current = controller
      searchAbortRef.current?.abort()
      const seq = ++navSeqRef.current
      edgeSeqRef.current += 1
      inFlightEdgeRef.current = null
      forcedBinaryRef.current = false
      explicitEncodingRef.current = ''
      totalFileSizeRef.current = initialMeta?.path === remotePath ? initialMeta.size : 0
      latestModTimeRef.current = initialMeta?.path === remotePath ? initialMeta.modTime : 0

      setFollowTail(false)
      setTailPausedByUser(false)
      setRotatedBanner(false)
      setRemoteSearching(false)
      setRemoteSearchResult(null)
      setRemoteSearchError(null)
      setDrawerOpen(false)
      setSearchOpen(false)
      setGotoOpen(false)
      setLogLevelFilter('all')
      setLoadError('')
      setBinaryGuard(false)

      const bootstrap = async () => {
        try {
          if (initialMeta && initialMeta.path === remotePath) {
            setMeta(initialMeta)
            onLargeFileMeta?.(initialMeta)
            const initEnc = normalizeLargeEncoding(initialMeta.encoding)
            setEncoding(initEnc)

            if (initialMeta.isBinary) {
              setBinaryGuard(true)
              setWindowState(null)
              setInitialLoading(false)
              return
            }

            if (initialChunk && (!initialChunk.path || initialChunk.path === remotePath)) {
              const openMode = initialMeta.isLikelyLog ? 'tail' : 'head'
              cacheChunkResponse(`${openMode}:${initEnc}`, initialChunk)
              applyResetResponse(initialChunk, { type: openMode === 'tail' ? 'bottom' : 'top' })
              setInitialLoading(false)
              scheduleAdjacentPrefetch(initialChunk, seq, controller.signal)
              return
            }
          }

          setInitialLoading(true)
          let inspected: LargeFileMeta
          let firstChunk: FileChunkResponse | null = null

          try {
            const smartResp = await openFileSmart(
              sessionId,
              remotePath,
              {
                modeHint: 'large',
                initialWindowBytes: LARGE_FILE_INITIAL_WINDOW_BYTES
              },
              controller.signal
            )
            if (cancelled || seq !== navSeqRef.current || controller.signal.aborted) return
            inspected = smartResp.meta
            firstChunk = smartResp.chunk ?? null
          } catch (smartErr) {
            if (!isMissingSmartOpenMethod(smartErr)) {
              throw smartErr
            }
            inspected =
              initialMeta && initialMeta.path === remotePath
                ? initialMeta
                : await inspectLargeFile(sessionId, remotePath, controller.signal)
            if (cancelled || seq !== navSeqRef.current || controller.signal.aborted) return
          }

          setMeta(inspected)
          totalFileSizeRef.current = inspected.size
          latestModTimeRef.current = inspected.modTime
          onLargeFileMeta?.(inspected)
          const initEnc = normalizeLargeEncoding(inspected.encoding)
          setEncoding(initEnc)

          if (inspected.isBinary) {
            setBinaryGuard(true)
            setWindowState(null)
            setInitialLoading(false)
            return
          }

          // 日志文件默认打开末尾（便于立即排查最新日志），非日志文件默认打开开头
          const openMode = inspected.isLikelyLog ? 'tail' : 'head'
          const resp =
            firstChunk ??
            (await fetchChunkWithCache(
              {
                mode: openMode,
                windowBytes: LARGE_FILE_INITIAL_WINDOW_BYTES,
                encoding: initEnc
              },
              `${openMode}:${initEnc}`,
              controller.signal
            ))
          if (cancelled || seq !== navSeqRef.current || controller.signal.aborted) return
          cacheChunkResponse(`${openMode}:${initEnc}`, resp)
          applyResetResponse(resp, { type: openMode === 'tail' ? 'bottom' : 'top' })
          scheduleAdjacentPrefetch(resp, seq, controller.signal)
        } catch (err) {
          if (cancelled || controller.signal.aborted || seq !== navSeqRef.current) return
          if (err instanceof DOMException && err.name === 'AbortError') return
          setLoadError(err instanceof Error ? err.message : String(err))
        } finally {
          if (!cancelled && seq === navSeqRef.current) {
            setInitialLoading(false)
          }
        }
      }

      if (
        initialMeta &&
        initialMeta.path === remotePath &&
        (initialMeta.isBinary ||
          (initialChunk && (!initialChunk.path || initialChunk.path === remotePath)))
      ) {
        void bootstrap()
      } else {
        setInitialLoading(true)
        void bootstrap()
      }
      return () => {
        cancelled = true
        if (adjacentPrefetchRafRef.current !== null) {
          cancelAnimationFrame(adjacentPrefetchRafRef.current)
          adjacentPrefetchRafRef.current = null
        }
        controller.abort()
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sessionId, remotePath])

    // 主动操作：跳文件头 / 文件尾 / 百分比 / 跳行 / 跳偏移 / 切编码 / 重载
    const loadHead = useCallback(() => {
      const enc = explicitEncodingRef.current || encoding
      void runNavigationRequest(
        (signal) =>
          fetchChunkWithCache(
            {
              mode: 'head',
              windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
              encoding: enc
            },
            `head:${enc}`,
            signal
          ),
        { type: 'top' },
        { pauseTail: true }
      )
    }, [runNavigationRequest, fetchChunkWithCache, encoding])

    const loadTail = useCallback(
      (keepFollowTail = false) => {
        const enc = explicitEncodingRef.current || encoding
        void runNavigationRequest(
          (signal) =>
            fetchChunkWithCache(
              {
                mode: 'tail',
                windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
                encoding: enc
              },
              `tail:${enc}`,
              signal,
              { bypassCache: keepFollowTail }
            ),
          { type: 'bottom' },
          { pauseTail: !keepFollowTail }
        )
      },
      [runNavigationRequest, fetchChunkWithCache, encoding]
    )

    const jumpToPercent = useCallback(
      (percent: number) => {
        const clamped = Math.min(100, Math.max(0, percent))
        lastScrubDispatchedPctRef.current = clamped
        if (clamped <= 0.05) {
          loadHead()
          return
        }
        if (clamped >= 99.95) {
          loadTail(false)
          return
        }
        const enc = explicitEncodingRef.current || encoding
        void runNavigationRequest(
          (signal) =>
            fetchChunkWithCache(
              {
                mode: 'percent',
                percent: clamped,
                windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
                encoding: enc
              },
              `pct:${clamped.toFixed(1)}:${enc}`,
              signal,
              { allowSkipStat: true }
            ),
          { type: 'top' },
          { pauseTail: true }
        )
      },
      [loadHead, loadTail, runNavigationRequest, fetchChunkWithCache, encoding]
    )

    const dispatchScrubPreview = useCallback(
      (pct: number) => {
        if (scrubPreviewTimerRef.current !== null) {
          window.clearTimeout(scrubPreviewTimerRef.current)
          scrubPreviewTimerRef.current = null
        }
        const now = performance.now()
        const elapsed = now - lastScrubDispatchAtRef.current
        const fire = () => {
          const latestPct = scrubbingPercentRef.current
          if (latestPct === null) return
          lastScrubDispatchAtRef.current = performance.now()
          jumpToPercent(latestPct)
        }
        if (elapsed >= SLIDER_PREVIEW_THROTTLE_MS) {
          lastScrubDispatchAtRef.current = now
          jumpToPercent(pct)
        } else {
          scrubPreviewTimerRef.current = window.setTimeout(fire, SLIDER_PREVIEW_THROTTLE_MS - elapsed)
        }
      },
      [jumpToPercent]
    )

    // 进度条全局松手保障：即使指针滑出轨道外松手也能准确触发定位并清理节流定时器
    useEffect(() => {
      if (scrubbingPercent === null) return
      const commitScrub = () => {
        if (scrubPreviewTimerRef.current !== null) {
          window.clearTimeout(scrubPreviewTimerRef.current)
          scrubPreviewTimerRef.current = null
        }
        const pct = scrubbingPercentRef.current
        scrubbingPercentRef.current = null
        setScrubbingPercent(null)
        if (
          pct !== null &&
          (lastScrubDispatchedPctRef.current === null ||
            Math.abs(lastScrubDispatchedPctRef.current - pct) >= 0.05)
        ) {
          jumpToPercent(pct)
        }
      }
      window.addEventListener('pointerup', commitScrub)
      window.addEventListener('pointercancel', commitScrub)
      return () => {
        window.removeEventListener('pointerup', commitScrub)
        window.removeEventListener('pointercancel', commitScrub)
      }
    }, [scrubbingPercent !== null, jumpToPercent])

    const jumpToLine = useCallback(
      (lineNumber: number) => {
        const target = Math.max(1, Math.floor(lineNumber))
        const ws = windowStateRef.current
        if (ws) {
          const fullLines = flattenWindowLines(ws)
          const hitInWindow = fullLines.find((l) => l.lineNumberExact && l.lineNumber === target)
          if (hitInWindow) {
            if (logLevelFilter !== 'all' && hitInWindow.level !== logLevelFilter) {
              setLogLevelFilter('all')
              pendingScrollRef.current = { type: 'lineKey', key: hitInWindow.key, flash: true }
              return
            }
            const idx = filteredLinesRef.current.findIndex((l) => l.key === hitInWindow.key)
            if (idx >= 0) {
              markProgrammaticScroll()
              rowVirtualizer.scrollToIndex(idx, { align: 'center' })
              if (wordWrap) {
                requestAnimationFrame(() => {
                  markProgrammaticScroll()
                  rowVirtualizer.scrollToIndex(idx, { align: 'center' })
                })
              }
              triggerFlashLine(hitInWindow.key)
              return
            }
          }
        }
        if (logLevelFilter !== 'all') setLogLevelFilter('all')
        void runNavigationRequest(
          (signal) =>
            jumpLargeFileToLine(
              sessionId,
              remotePath,
              target,
              LARGE_FILE_DEFAULT_WINDOW_BYTES,
              explicitEncodingRef.current || encoding,
              signal
            ),
          { type: 'target', targetLineNumber: target, flash: true },
          { pauseTail: true }
        )
      },
      [
        logLevelFilter,
        markProgrammaticScroll,
        rowVirtualizer,
        wordWrap,
        triggerFlashLine,
        runNavigationRequest,
        sessionId,
        remotePath,
        encoding
      ]
    )

    const jumpToOffset = useCallback(
      (byteOffset: number, targetLineNumber?: number, hintText?: string) => {
        const ws = windowStateRef.current
        const enc = explicitEncodingRef.current || encoding

        // 若目标偏移已在当前缓存窗口范围内，零网络请求直接定位
        if (ws && ws.chunks.length > 0) {
          const minOff = ws.chunks[0].startOffset
          const maxOff = ws.chunks[ws.chunks.length - 1].endOffset
          if (byteOffset >= minOff && byteOffset < maxOff) {
            const fullLines = flattenWindowLines(ws)
            const candidate = findLineInWindow(ws, fullLines, {
              targetByteOffset: byteOffset,
              targetLineNumber,
              hintText
            })
            if (candidate && (!hintText || lineMatchesHint(candidate.text, hintText))) {
              if (logLevelFilter !== 'all' && candidate.level !== logLevelFilter) {
                setLogLevelFilter('all')
                pendingScrollRef.current = { type: 'lineKey', key: candidate.key, flash: true }
              } else {
                const idx = filteredLinesRef.current.findIndex((l) => l.key === candidate.key)
                if (idx >= 0) {
                  markProgrammaticScroll()
                  rowVirtualizer.scrollToIndex(idx, { align: 'center' })
                  if (wordWrap) {
                    requestAnimationFrame(() => {
                      markProgrammaticScroll()
                      rowVirtualizer.scrollToIndex(idx, { align: 'center' })
                    })
                  }
                  triggerFlashLine(candidate.key)
                }
              }
              return
            }
          }
        }

        if (logLevelFilter !== 'all') setLogLevelFilter('all')
        const safeOffset = Math.max(0, byteOffset)
        void runNavigationRequest(
          (signal) =>
            fetchChunkWithCache(
              {
                mode: 'offset',
                offset: safeOffset,
                windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
                encoding: enc,
                direction: 'around'
              },
              `off:around:${safeOffset}:${enc}`,
              signal,
              { allowSkipStat: true }
            ),
          {
            type: 'target',
            targetByteOffset: byteOffset,
            targetLineNumber,
            hintText,
            flash: true
          },
          { pauseTail: true }
        )
      },
      [
        encoding,
        logLevelFilter,
        markProgrammaticScroll,
        rowVirtualizer,
        wordWrap,
        triggerFlashLine,
        runNavigationRequest,
        fetchChunkWithCache
      ]
    )

    const changeEncoding = useCallback(
      (nextEnc: FileEncoding) => {
        if (nextEnc === encoding && explicitEncodingRef.current === nextEnc) return
        explicitEncodingRef.current = nextEnc
        setEncoding(nextEnc)
        searchAbortRef.current?.abort()
        setRemoteSearching(false)
        setRemoteSearchResult(null)
        setRemoteSearchQuerySig('')
        setRemoteSearchError(null)
        setActiveRemoteHitIdx(-1)
        setDrawerOpen(false)
        const ws = windowStateRef.current
        const keepOffset = ws && ws.chunks.length > 0 ? ws.chunks[0].startOffset : 0
        void runNavigationRequest(
          (signal) =>
            fetchChunkWithCache(
              {
                mode: keepOffset > 0 ? 'offset' : 'head',
                offset: keepOffset > 0 ? keepOffset : undefined,
                windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
                encoding: nextEnc,
                direction: 'forward'
              },
              keepOffset > 0 ? `off:forward:${keepOffset}:${nextEnc}` : `head:${nextEnc}`,
              signal,
              { allowSkipStat: keepOffset > 0 }
            ),
          { type: 'top' },
          { pauseTail: true }
        )
      },
      [encoding, runNavigationRequest, fetchChunkWithCache]
    )

    const handleReload = useCallback(() => {
      setRemoteSearchQuerySig('')
      setActiveRemoteHitIdx(-1)
      clearCurrentFileChunkCache()
      const ws = windowStateRef.current
      if (followTail && !tailPausedByUser) {
        loadTail(true)
        return
      }
      if (!ws || ws.chunks.length === 0) {
        loadHead()
        return
      }
      const keepOffset = ws.chunks[0].startOffset
      const enc = explicitEncodingRef.current || encoding
      void runNavigationRequest(
        (signal) =>
          fetchChunkWithCache(
            {
              mode: keepOffset > 0 ? 'offset' : 'head',
              offset: keepOffset > 0 ? keepOffset : undefined,
              windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
              encoding: enc,
              direction: 'forward'
            },
            keepOffset > 0 ? `off:forward:${keepOffset}:${enc}` : `head:${enc}`,
            signal,
            { bypassCache: true, allowSkipStat: false }
          ),
        { type: 'top' }
      )
    }, [
      clearCurrentFileChunkCache,
      followTail,
      tailPausedByUser,
      loadTail,
      loadHead,
      runNavigationRequest,
      fetchChunkWithCache,
      encoding
    ])

    const forceLoadBinary = useCallback(() => {
      forcedBinaryRef.current = true
      setBinaryGuard(false)
      const openMode = meta?.isLikelyLog ? 'tail' : 'head'
      void runNavigationRequest(
        (signal) =>
          readLargeFileChunk(
            sessionId,
            remotePath,
            {
              mode: openMode,
              windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
              encoding: explicitEncodingRef.current || encoding
            },
            signal
          ),
        { type: openMode === 'tail' ? 'bottom' : 'top' },
        { isInitial: true, forceText: true }
      )
    }, [meta?.isLikelyLog, runNavigationRequest, sessionId, remotePath, encoding])

    const toggleFollowTail = useCallback(() => {
      setFollowTail((prev) => {
        const next = !prev
        setTailPausedByUser(false)
        setRotatedBanner(false)
        if (next) {
          loadTail(true)
        }
        return next
      })
    }, [loadTail])

    const resumeFollowTail = useCallback(() => {
      setFollowTail(true)
      setTailPausedByUser(false)
      setRotatedBanner(false)
      const ws = windowStateRef.current
      const lastChunk = ws?.chunks[ws.chunks.length - 1]
      if (!lastChunk || lastChunk.hasNext) {
        loadTail(true)
      } else {
        const scrollEl = scrollParentRef.current
        if (scrollEl) {
          markProgrammaticScroll()
          if (filteredLinesRef.current.length > 0) {
            rowVirtualizer.scrollToIndex(filteredLinesRef.current.length - 1, { align: 'end' })
          }
          requestAnimationFrame(() => {
            if (scrollParentRef.current) {
              scrollParentRef.current.scrollTop = scrollParentRef.current.scrollHeight
            }
          })
        }
      }
    }, [loadTail, markProgrammaticScroll, rowVirtualizer])

    // 边界静默前后衔接分片加载（带防重入与视口无跳动锚点保护）
    const fetchEdgeChunk = useCallback(
      async (dir: 'prev' | 'next') => {
        if (inFlightEdgeRef.current !== null || navLoading || initialLoading) return
        const ws = windowStateRef.current
        if (!ws || ws.chunks.length === 0) return

        const boundaryChunk = dir === 'prev' ? ws.chunks[0] : ws.chunks[ws.chunks.length - 1]
        if (dir === 'prev' && !boundaryChunk.hasPrev) return
        if (dir === 'next' && !boundaryChunk.hasNext) return

        inFlightEdgeRef.current = dir
        setEdgeLoading(dir)
        const capturedNavSeq = navSeqRef.current
        const capturedEdgeSeq = edgeSeqRef.current
        const targetOffset =
          dir === 'prev' ? boundaryChunk.startOffset : boundaryChunk.endOffset
        const enc = explicitEncodingRef.current || ws.encoding
        const specKey = `edge:${dir}:${targetOffset}:${enc}`

        try {
          const resp = await fetchChunkWithCache(
            {
              mode: 'offset',
              offset: targetOffset,
              windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
              encoding: enc,
              direction: dir === 'prev' ? 'backward' : 'forward'
            },
            specKey,
            undefined,
            { allowSkipStat: true }
          )
          if (capturedNavSeq !== navSeqRef.current || capturedEdgeSeq !== edgeSeqRef.current) {
            return
          }
          const latestWs = windowStateRef.current
          if (!latestWs) return

          const anchor = captureViewportAnchor()
          const merged = mergeChunkIntoWindow(
            latestWs,
            resp,
            dir === 'prev' ? 'prepend' : 'append',
            allocChunkId
          )
          setLastDurationMs(resp.durationMs || 0)

          if (merged.changed) {
            if (anchor && (dir === 'prev' || merged.next.chunks[0]?.id !== latestWs.chunks[0]?.id)) {
              pendingScrollRef.current = {
                type: 'preserveAnchor',
                anchorKey: anchor.key,
                anchorOffsetDelta: anchor.delta
              }
            } else {
              pendingScrollRef.current = { type: 'none' }
            }
            setWindowState(merged.next)
          }
        } catch {
          // 边缘静默预取失败时不打断当前阅读，等待下次滚动再尝试
        } finally {
          if (inFlightEdgeRef.current === dir) {
            inFlightEdgeRef.current = null
            setEdgeLoading(null)
          }
        }
      },
      [navLoading, initialLoading, fetchChunkWithCache, captureViewportAnchor, allocChunkId]
    )

    // 滚动监听：1) 检测用户上滚自动暂停 Live Tail；2) 触发顶部/底部边界分片静默加载
    const handleScroll = useCallback(() => {
      const scrollEl = scrollParentRef.current
      if (!scrollEl) return

      const { scrollTop, scrollHeight, clientHeight } = scrollEl
      const distanceFromBottom = scrollHeight - (scrollTop + clientHeight)

      // 实时追尾期间：非程序主动滚底且用户向上拉离底部超过阈值 -> 自动暂停追尾
      if (
        followTail &&
        !tailPausedByUser &&
        !programmaticScrollRef.current &&
        scrollHeight > clientHeight + 20 &&
        distanceFromBottom > TAIL_USER_SCROLL_UP_THRESHOLD_PX
      ) {
        setTailPausedByUser(true)
      }

      if (navLoading || initialLoading || inFlightEdgeRef.current !== null) return
      const ws = windowStateRef.current
      if (!ws || ws.chunks.length === 0) return

      const vItems = rowVirtualizer.getVirtualItems()
      const firstVisibleIdx = vItems.length > 0 ? vItems[0].index : 0
      const lastVisibleIdx = vItems.length > 0 ? vItems[vItems.length - 1].index : 0
      const totalVisible = filteredLinesRef.current.length

      if (
        ws.chunks[0].hasPrev &&
        (scrollTop <= EDGE_LOAD_THRESHOLD_PX || firstVisibleIdx <= EDGE_LOAD_THRESHOLD_ITEMS)
      ) {
        void fetchEdgeChunk('prev')
        return
      }

      if (
        ws.chunks[ws.chunks.length - 1].hasNext &&
        (distanceFromBottom <= EDGE_LOAD_THRESHOLD_PX ||
          lastVisibleIdx >= Math.max(0, totalVisible - EDGE_LOAD_THRESHOLD_ITEMS))
      ) {
        void fetchEdgeChunk('next')
      }
    }, [followTail, tailPausedByUser, navLoading, initialLoading, rowVirtualizer, fetchEdgeChunk])

    // Live Tail 1.5s 增量轮询
    useEffect(() => {
      if (
        !followTail ||
        tailPausedByUser ||
        !active ||
        initialLoading ||
        navLoading ||
        binaryGuard ||
        Boolean(loadError)
      ) {
        return
      }

      const pollTail = async () => {
        if (tailInFlightRef.current || inFlightEdgeRef.current !== null) return
        const ws = windowStateRef.current
        const lastChunk = ws?.chunks[ws.chunks.length - 1]
        tailInFlightRef.current = true
        const capturedNavSeq = navSeqRef.current

        try {
          const resp = await readLargeFileChunk(sessionId, remotePath, {
            mode: lastChunk ? 'offset' : 'tail',
            offset: lastChunk ? lastChunk.endOffset : undefined,
            windowBytes: LARGE_FILE_DEFAULT_WINDOW_BYTES,
            encoding: explicitEncodingRef.current || ws?.encoding || encoding,
            direction: 'forward'
          })
          if (capturedNavSeq !== navSeqRef.current) return
          const latestWs = windowStateRef.current

          if (!latestWs || resp.rotated) {
            applyResetResponse(resp, { type: 'bottom' })
            return
          }

          if (
            resp.bytesRead > 0 ||
            resp.fileSize !== latestWs.fileSize ||
            resp.modTime !== latestWs.modTime
          ) {
            const merged = mergeChunkIntoWindow(latestWs, resp, 'append', allocChunkId)
            setLastDurationMs(resp.durationMs || 0)
            if (merged.changed) {
              pendingScrollRef.current = { type: 'bottom' }
              setWindowState(merged.next)
            }
          }
        } catch {
          // 轮询偶发失败静默容错，下一周期重试
        } finally {
          tailInFlightRef.current = false
        }
      }

      const timer = window.setInterval(() => {
        void pollTail()
      }, LIVE_TAIL_INTERVAL_MS)

      return () => {
        window.clearInterval(timer)
      }
    }, [
      followTail,
      tailPausedByUser,
      active,
      initialLoading,
      navLoading,
      binaryGuard,
      loadError,
      sessionId,
      remotePath,
      encoding,
      applyResetResponse,
      allocChunkId
    ])

    // 执行后端全文件检索（支持空状态快捷按钮直接传入查询词与选项覆盖触发）
    const runFullFileSearch = useCallback(
      async (overrideQuery?: string, overrideOpts?: Partial<EditorSearchOptions>) => {
        const q = overrideQuery !== undefined ? overrideQuery : searchQuery
        if (!q) return
        if (overrideQuery === undefined && localSearch.error) return

        const effectiveIsRegex = overrideOpts?.isRegex ?? Boolean(searchOptions.isRegex)
        const effectiveCase = overrideOpts?.caseSensitive ?? Boolean(searchOptions.caseSensitive)
        const effectiveWhole = overrideOpts?.wholeWord ?? Boolean(searchOptions.wholeWord)
        const sigAtStart = `${q}\0${effectiveIsRegex ? 1 : 0}\0${effectiveCase ? 1 : 0}\0${effectiveWhole ? 1 : 0}`

        searchAbortRef.current?.abort()
        const controller = new AbortController()
        searchAbortRef.current = controller

        setRemoteSearching(true)
        setRemoteSearchError(null)
        setDrawerOpen(true)
        setDrawerCollapsed(false)

        try {
          const res = await searchLargeFile(
            sessionId,
            remotePath,
            {
              query: q,
              isRegex: effectiveIsRegex,
              caseSensitive: effectiveCase,
              wholeWord: effectiveWhole,
              maxHits: 500,
              encoding: explicitEncodingRef.current || encoding,
              timeoutMs: 10000
            },
            controller.signal
          )
          if (controller.signal.aborted) return
          setRemoteSearchResult(res)
          setRemoteSearchQuerySig(sigAtStart)
          if (res.hits.length > 0 && currentSearchSigRef.current === sigAtStart) {
            setActiveRemoteHitIdx(0)
            requestAnimationFrame(() => drawerVirtualizer.scrollToIndex(0, { align: 'auto' }))
            jumpToOffset(res.hits[0].byteOffset, res.hits[0].lineNumber, res.hits[0].text)
          } else {
            setActiveRemoteHitIdx(-1)
          }
        } catch (err) {
          if (controller.signal.aborted) return
          if (err instanceof DOMException && err.name === 'AbortError') return
          const msg = err instanceof Error ? err.message : String(err)
          setRemoteSearchError(msg)
        } finally {
          if (!controller.signal.aborted) {
            setRemoteSearching(false)
          }
        }
      },
      [
        searchQuery,
        localSearch.error,
        sessionId,
        remotePath,
        searchOptions.isRegex,
        searchOptions.caseSensitive,
        searchOptions.wholeWord,
        encoding
      ]
    )

    const jumpToRemoteHit = useCallback(
      (hit: LargeFileHit, idx: number) => {
        setActiveRemoteHitIdx(idx)
        drawerVirtualizer.scrollToIndex(idx, { align: 'auto' })
        jumpToOffset(hit.byteOffset, hit.lineNumber, hit.text)
      },
      [drawerVirtualizer, jumpToOffset]
    )

    const navigateMatch = useCallback(
      (direction: 'next' | 'prev') => {
        if (isRemoteSearchSynced && remoteSearchResult && remoteSearchResult.hits.length > 0) {
          const hits = remoteSearchResult.hits
          const nextIdx =
            direction === 'next'
              ? activeRemoteHitIdx < 0
                ? 0
                : (activeRemoteHitIdx + 1) % hits.length
              : activeRemoteHitIdx <= 0
                ? hits.length - 1
                : activeRemoteHitIdx - 1
          jumpToRemoteHit(hits[nextIdx], nextIdx)
          return
        }

        const matches = localSearch.matches
        if (matches.length === 0) return
        const nextIdx =
          direction === 'next'
            ? localMatchIdx < 0
              ? 0
              : (localMatchIdx + 1) % matches.length
            : localMatchIdx <= 0
              ? matches.length - 1
              : localMatchIdx - 1
        setLocalMatchIdx(nextIdx)
        const target = matches[nextIdx]

        // 若目标命中落于未展开超长行的截断区间之后，自动展开确保可见
        if (target.start + target.length > LONG_LINE_TRUNCATE_CHARS) {
          setExpandedLineKeys((prev) => {
            if (prev.has(target.lineKey)) return prev
            const next = new Set(prev)
            next.add(target.lineKey)
            return next
          })
        }

        markProgrammaticScroll()
        rowVirtualizer.scrollToIndex(target.lineIndex, { align: 'center' })
        if (wordWrap) {
          requestAnimationFrame(() => {
            markProgrammaticScroll()
            rowVirtualizer.scrollToIndex(target.lineIndex, { align: 'center' })
          })
        }
        triggerFlashLine(target.lineKey)
      },
      [
        isRemoteSearchSynced,
        remoteSearchResult,
        activeRemoteHitIdx,
        jumpToRemoteHit,
        localSearch.matches,
        localMatchIdx,
        markProgrammaticScroll,
        rowVirtualizer,
        wordWrap,
        triggerFlashLine
      ]
    )

    // 计算当前视口位置、百分比和精确总行数
    const visibleItems = rowVirtualizer.getVirtualItems()
    const topVisibleLine =
      visibleItems.length > 0
        ? filteredLines[visibleItems[0].index] ?? filteredLines[0]
        : filteredLines[0]
    const totalFileSize = windowState?.fileSize ?? meta?.size ?? 0

    const currentPercent = useMemo(() => {
      if (scrubbingPercent !== null) return scrubbingPercent
      if (!windowState || totalFileSize <= 0) return 0
      if (topVisibleLine) {
        return Math.min(100, Math.max(0, (topVisibleLine.approxByteOffset / totalFileSize) * 100))
      }
      const firstOff = windowState.chunks[0]?.startOffset ?? 0
      return Math.min(100, Math.max(0, (firstOff / totalFileSize) * 100))
    }, [scrubbingPercent, windowState, totalFileSize, topVisibleLine])

    const exactTotalLines = useMemo(() => {
      if (!windowState || windowState.chunks.length === 0) return undefined
      const last = windowState.chunks[windowState.chunks.length - 1]
      if (!last.hasNext && last.lineNumberExact) {
        return last.startLine + Math.max(0, last.lines.length - 1)
      }
      return undefined
    }, [windowState])

    // 当前高亮选中的局部匹配区间
    const activeLocalMatch =
      !isRemoteSearchSynced && localMatchIdx >= 0 ? localSearch.matches[localMatchIdx] ?? null : null

    // 查找条计数展示协调（同步显示全文件结果或当前窗口局部匹配）
    const findBarTotalMatches =
      isRemoteSearchSynced && remoteSearchResult
        ? remoteSearchResult.hits.length
        : localSearch.matches.length
    const findBarActiveIndex =
      isRemoteSearchSynced && remoteSearchResult ? activeRemoteHitIdx : localMatchIdx
    const findBarTruncated =
      isRemoteSearchSynced && remoteSearchResult
        ? remoteSearchResult.truncated
        : localSearch.truncated

    const openSearchBar = useCallback(() => {
      const sel = window.getSelection()?.toString() ?? ''
      const cleanSel = sel && !sel.includes('\n') && sel.length <= 120 ? sel : ''
      if (cleanSel) {
        setSearchQuery(cleanSel)
      }
      setGotoOpen(false)
      setSearchOpen(true)
      requestAnimationFrame(() => findBarRef.current?.focusFind(true))
    }, [])

    const openGotoBar = useCallback(() => {
      setSearchOpen(false)
      setGotoOpen(true)
    }, [])

    const handleGotoSubmit = useCallback(
      (target: GotoLineTarget) => {
        if (target.type === 'percent') {
          jumpToPercent(target.percent)
        } else {
          jumpToLine(target.line)
        }
        requestAnimationFrame(() => rootRef.current?.focus())
      },
      [jumpToPercent, jumpToLine]
    )

    // 同步统一状态给上层编辑器外壳（InlineFileEditorPane / FileEditModal）
    const langLabel = useMemo(
      () => detectLargeFileLabel(remotePath, meta?.isLikelyLog),
      [remotePath, meta?.isLikelyLog]
    )
    const isReady = !initialLoading && !binaryGuard && !loadError && windowState !== null

    const structuralStatusSig = useMemo(
      () =>
        `${initialLoading || navLoading ? 1 : 0}|${encoding}|${totalFileSize}|${langLabel}|${binaryGuard ? 1 : 0}|${loadError}|${isReady ? 1 : 0}`,
      [initialLoading, navLoading, encoding, totalFileSize, langLabel, binaryGuard, loadError, isReady]
    )
    const prevStructuralStatusSigRef = useRef('')

    latestCursorLineRef.current = topVisibleLine?.lineNumber ?? 1

    useEffect(() => {
      if (!onStatusChange) return
      const pushStatus = () => {
        if (statusThrottleTimerRef.current !== null) {
          window.clearTimeout(statusThrottleTimerRef.current)
          statusThrottleTimerRef.current = null
        }
        lastStatusPushAtRef.current = performance.now()
        onStatusChange({
          loading: initialLoading || navLoading,
          saving: false,
          dirty: false,
          encoding,
          lineEnding: 'LF',
          fileSize: totalFileSize,
          langLabel,
          readOnly: true,
          readOnlyReason: '',
          binaryGuard,
          loadError,
          editorReady: isReady,
          cursorLine: latestCursorLineRef.current,
          cursorCol: 1,
          isLargeFile: true,
          canUndo: false,
          canRedo: false
        })
      }

      const structuralChanged = prevStructuralStatusSigRef.current !== structuralStatusSig
      prevStructuralStatusSigRef.current = structuralStatusSig
      if (structuralChanged) {
        pushStatus()
        return undefined
      }

      const elapsed = performance.now() - lastStatusPushAtRef.current
      if (elapsed >= STATUS_LINE_THROTTLE_MS) {
        pushStatus()
        return undefined
      }
      if (statusThrottleTimerRef.current === null) {
        statusThrottleTimerRef.current = window.setTimeout(
          pushStatus,
          STATUS_LINE_THROTTLE_MS - elapsed
        )
      }
      return undefined
    }, [
      onStatusChange,
      structuralStatusSig,
      initialLoading,
      navLoading,
      encoding,
      totalFileSize,
      langLabel,
      binaryGuard,
      loadError,
      isReady,
      topVisibleLine?.lineNumber
    ])

    // 暴露兼容 CodeMirrorDocumentHandle 的全部命令接口 + 大文件专有控制方法
    useImperativeHandle(
      ref,
      () => ({
        focus: () => rootRef.current?.focus(),
        save: async () => false,
        reload: handleReload,
        openSearch: openSearchBar,
        openGotoLine: openGotoBar,
        changeEncoding,
        unlockReadOnly: () => {},
        isDirty: () => false,
        undo: () => {},
        redo: () => {},
        revert: () => {},
        toggleLineEnding: () => {},
        getDiffData: () => null,
        jumpToPercent,
        jumpToLine,
        jumpToOffset,
        toggleFollowTail,
        forceLoadBinary
      }),
      [
        handleReload,
        openSearchBar,
        openGotoBar,
        changeEncoding,
        jumpToPercent,
        jumpToLine,
        jumpToOffset,
        toggleFollowTail,
        forceLoadBinary
      ]
    )

    const handleToggleLineExpand = useCallback(
      (key: string) => {
        setExpandedLineKeys((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
        if (wordWrap) {
          requestAnimationFrame(() => rowVirtualizer.measure())
        }
      },
      [wordWrap, rowVirtualizer]
    )

    const handleCopyLine = useCallback((text: string) => {
      void copyTextCrossPlatform(text).then((ok) => {
        if (ok) toast.success('已复制该行内容')
      })
    }, [])

    // 查看器根容器键盘快捷键
    const handleRootKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.nativeEvent.isComposing) return
      const mod = e.ctrlKey || e.metaKey
      const lower = e.key.toLowerCase()

      if (mod && !e.altKey && !e.shiftKey && lower === 'f') {
        e.preventDefault()
        e.stopPropagation()
        openSearchBar()
        return
      }

      if (mod && !e.altKey && !e.shiftKey && lower === 'g') {
        e.preventDefault()
        e.stopPropagation()
        openGotoBar()
        return
      }

      // 全局保护：在阅读器内部按 Ctrl+R / Cmd+R / Ctrl+H 不触发宿主刷新或跳转主机页
      if (mod && !e.altKey && !e.shiftKey && (lower === 'r' || (!e.metaKey && lower === 'h'))) {
        e.preventDefault()
        e.stopPropagation()
        return
      }

      if (mod && !e.altKey && !e.shiftKey && lower === 'w' && onRequestClose) {
        e.preventDefault()
        e.stopPropagation()
        onRequestClose()
        return
      }

      if (e.key === 'F3' && !mod && !e.altKey) {
        e.preventDefault()
        e.stopPropagation()
        navigateMatch(e.shiftKey ? 'prev' : 'next')
        return
      }

      if (e.key === 'Escape') {
        if (gotoOpen) {
          e.preventDefault()
          e.stopPropagation()
          setGotoOpen(false)
          rootRef.current?.focus()
          return
        }
        if (searchOpen) {
          e.preventDefault()
          e.stopPropagation()
          setSearchOpen(false)
          rootRef.current?.focus()
        }
      }
    }

    const modLabel = modKeyLabel()
    const mac = isMacOS()
    const findKeyLabel = mac ? `${modLabel}F` : `${modLabel}+F`
    const gotoKeyLabel = mac ? `${modLabel}G` : `${modLabel}+G`

    const canSwitchToEdit = Boolean(
      onSwitchToEditMode &&
        meta &&
        !meta.isBinary &&
        meta.editableLimitBytes > 0 &&
        totalFileSize <= meta.editableLimitBytes
    )

    const loadedRangeSummary = useMemo(() => {
      if (!windowState || windowState.chunks.length === 0) return ''
      const first = windowState.chunks[0]
      const last = windowState.chunks[windowState.chunks.length - 1]
      return `${formatLargeByteSize(first.startOffset)}–${formatLargeByteSize(last.endOffset)}`
    }, [windowState])

    const sliderValue = Math.round(currentPercent * 10)

    return (
      <div
        ref={rootRef}
        tabIndex={-1}
        data-large-file-viewer="true"
        onKeyDown={handleRootKeyDown}
        className={cn(
          'relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-terminal text-foreground outline-none',
          !active && 'hidden'
        )}
      >
        {/* 顶部主控制栏：导航、文件进度定位、追尾与工具开关 */}
        <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-1.5 border-b border-line-subtle bg-surface-1 px-2 py-1 select-none">
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              size="xs"
              variant="ghost"
              disabled={!isReady}
              title="跳到文件头"
              onClick={loadHead}
            >
              文件头
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={!isReady}
              title="跳到文件尾"
              onClick={() => loadTail(false)}
            >
              文件尾
            </Button>
            <Button
              size="xs"
              variant="ghost"
              aria-pressed={gotoOpen}
              disabled={!isReady}
              title={`跳行或百分比 (${gotoKeyLabel})`}
              onClick={() => (gotoOpen ? setGotoOpen(false) : openGotoBar())}
            >
              <Crosshair className="size-3.5" />
              <span>跳行</span>
            </Button>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="xs"
                  variant={followTail ? 'secondary' : 'ghost'}
                  aria-pressed={followTail}
                  disabled={initialLoading || binaryGuard || Boolean(loadError)}
                  onClick={toggleFollowTail}
                  className={cn(
                    followTail &&
                      !tailPausedByUser &&
                      'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-success hover:bg-[var(--status-success-bg)]',
                    followTail &&
                      tailPausedByUser &&
                      'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-warning hover:bg-[var(--status-warning-bg)]'
                  )}
                >
                  {followTail && tailPausedByUser ? (
                    <Pause className="size-3.5 text-warning" />
                  ) : (
                    <Radio
                      className={cn(
                        'size-3.5',
                        followTail && !tailPausedByUser && 'animate-pulse text-success'
                      )}
                    />
                  )}
                  <span>{followTail ? (tailPausedByUser ? '追尾暂停' : '追尾中') : '追尾'}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {followTail
                  ? '关闭实时追尾 (1.5s 自动拉取增量)'
                  : '开启实时追尾 (每 1.5s 拉取尾部新增日志)'}
              </TooltipContent>
            </Tooltip>
          </div>

          <div className="h-3.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

          {/* 文件位置滑块（拖动预览百分比和字节偏移，松手再发请求） */}
          <div className="flex min-w-[150px] flex-1 items-center gap-2 px-1">
            <input
              type="range"
              min={0}
              max={1000}
              step={1}
              disabled={!isReady || totalFileSize <= 0}
              value={sliderValue}
              aria-label="文件位置进度条"
              onChange={(e) => {
                const pct = Number(e.target.value) / 10
                scrubbingPercentRef.current = pct
                setScrubbingPercent(pct)
                dispatchScrubPreview(pct)
              }}
              onKeyUp={(e) => {
                if (
                  e.key === 'ArrowLeft' ||
                  e.key === 'ArrowRight' ||
                  e.key === 'Home' ||
                  e.key === 'End'
                ) {
                  if (scrubPreviewTimerRef.current !== null) {
                    window.clearTimeout(scrubPreviewTimerRef.current)
                    scrubPreviewTimerRef.current = null
                  }
                  const pct = Number(e.currentTarget.value) / 10
                  scrubbingPercentRef.current = null
                  setScrubbingPercent(null)
                  jumpToPercent(pct)
                }
              }}
              className="h-1.5 min-w-[72px] flex-1 cursor-pointer accent-[var(--brand)] disabled:cursor-not-allowed disabled:opacity-40"
            />
            <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
              {currentPercent.toFixed(1)}%
              {totalFileSize > 0
                ? ` · ${formatLargeByteSize((currentPercent / 100) * totalFileSize)} / ${formatLargeByteSize(totalFileSize)}`
                : ''}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              size="xs"
              variant="ghost"
              aria-pressed={searchOpen}
              disabled={!isReady}
              title={`查找与全文件检索 (${findKeyLabel})`}
              onClick={() => (searchOpen ? setSearchOpen(false) : openSearchBar())}
            >
              <Search className="size-3.5" />
              <span>查找</span>
            </Button>

            <Button
              size="icon-xs"
              variant="ghost"
              aria-pressed={semanticEnabled}
              title={semanticEnabled ? '关闭语义着色' : '开启语义着色'}
              onClick={() => setSemanticEnabled((v) => !v)}
            >
              <Sparkles className={cn('size-3.5', semanticEnabled && 'text-brand')} />
            </Button>

            <Button
              size="icon-xs"
              variant="ghost"
              aria-pressed={wordWrap}
              title={wordWrap ? '自动换行：已开启' : '自动换行：已关闭'}
              onClick={() => setWordWrap((v) => !v)}
            >
              <WrapText className="size-3.5" />
            </Button>

            <Select
              value={encoding}
              onValueChange={(v) => changeEncoding(normalizeLargeEncoding(v))}
              disabled={initialLoading || navLoading}
            >
              <SelectTrigger
                size="xs"
                className="h-6 w-auto min-w-[70px] border-0 bg-transparent px-1.5 font-mono text-xs text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="utf-8">UTF-8</SelectItem>
                <SelectItem value="gbk">GBK</SelectItem>
              </SelectContent>
            </Select>

            <Button
              size="icon-xs"
              variant="ghost"
              title="重新加载当前位置"
              disabled={initialLoading || navLoading}
              onClick={handleReload}
            >
              <RefreshCw
                className={cn('size-3.5', (initialLoading || navLoading) && 'animate-spin')}
              />
            </Button>

            {canSwitchToEdit && (
              <Button
                size="xs"
                variant="secondary"
                title="文件在编辑大小上限内，切回普通编辑模式"
                onClick={onSwitchToEditMode}
                className="ml-0.5"
              >
                <Pencil className="size-3" />
                <span>切换编辑</span>
              </Button>
            )}
          </div>
        </div>

        {/* 次级窄条：当前窗口日志级别筛选 + 缓存与轮转状态 */}
        {isReady && (
          <div className="flex min-h-7 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface-1/70 px-2.5 py-0.5 text-xs select-none">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: 'all', label: '全部', count: levelCounts.all, toneClass: '' },
                  {
                    id: 'error',
                    label: 'ERROR',
                    count: levelCounts.error,
                    toneClass: levelCounts.error > 0 ? 'text-danger' : ''
                  },
                  {
                    id: 'warn',
                    label: 'WARN',
                    count: levelCounts.warn,
                    toneClass: levelCounts.warn > 0 ? 'text-warning' : ''
                  },
                  {
                    id: 'info',
                    label: 'INFO',
                    count: levelCounts.info,
                    toneClass: levelCounts.info > 0 ? 'text-info' : ''
                  }
                ] as const
              ).map((item) => {
                const activeFilter = logLevelFilter === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={activeFilter}
                    onClick={() => setLogLevelFilter(item.id)}
                    className={cn(
                      'inline-flex h-5 items-center gap-1 rounded px-1.5 font-mono text-[11px] transition-colors tabular-nums',
                      activeFilter
                        ? 'bg-selected font-semibold text-foreground'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    <span className={item.toneClass}>{item.label}</span>
                    <span className="opacity-75">{formatCompactCount(item.count)}</span>
                  </button>
                )
              })}

              {rotatedBanner && (
                <button
                  type="button"
                  onClick={() => setRotatedBanner(false)}
                  title="点击关闭提醒"
                  className="ml-1 inline-flex h-5 items-center gap-1 rounded bg-[var(--status-warning-bg)] px-1.5 text-[11px] font-medium text-warning"
                >
                  <span>日志已轮转，已切至新尾部</span>
                  <X className="size-3" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 font-mono text-[11px] text-subtle-foreground tabular-nums">
              {edgeLoading && (
                <span className="inline-flex items-center gap-1 text-brand">
                  <Loader2 className="size-3 animate-spin" />
                  <span>{edgeLoading === 'prev' ? '加载前文...' : '加载下文...'}</span>
                </span>
              )}
              {navLoading && (
                <span className="inline-flex items-center gap-1 text-brand">
                  <Loader2 className="size-3 animate-spin" />
                  <span>定位中...</span>
                </span>
              )}
              {loadedRangeSummary && (
                <span>
                  窗口 {loadedRangeSummary} ({windowState.chunks.length}片 ·{' '}
                  {formatLargeByteSize(windowState.totalBytes)})
                </span>
              )}
              {lastDurationMs > 0 && <span>{lastDurationMs} ms</span>}
            </div>
          </div>
        )}

        {/* 主阅读视口 */}
        <div className="relative min-h-0 flex-1 overflow-hidden bg-terminal">
          {/* 悬浮查找与跳行浮层 */}
          <EditorFindReplaceBar
            ref={findBarRef}
            open={searchOpen && isReady}
            readOnly
            query={searchQuery}
            onQueryChange={setSearchQuery}
            options={searchOptions}
            onOptionsChange={setSearchOptions}
            activeIndex={findBarActiveIndex}
            totalMatches={findBarTotalMatches}
            truncated={findBarTruncated}
            regexError={localSearch.error || null}
            onFindNext={() => navigateMatch('next')}
            onFindPrev={() => navigateMatch('prev')}
            onClose={() => {
              setSearchOpen(false)
              rootRef.current?.focus()
            }}
            fullFileSearch={{
              enabled: true,
              searching: remoteSearching,
              totalHits: remoteSearchResult?.totalHits,
              truncated: remoteSearchResult?.truncated,
              engine: remoteSearchResult?.engine,
              error: remoteSearchError,
              hasSearched: isRemoteSearchSynced,
              triggerOnEnter: true,
              onTrigger: () => void runFullFileSearch()
            }}
            placeholder="搜当前窗口，回车搜全文件..."
          />

          <EditorGotoLineBar
            open={gotoOpen && isReady}
            currentLine={topVisibleLine?.lineNumber}
            totalLines={exactTotalLines}
            allowPercent
            onJump={handleGotoSubmit}
            onClose={() => {
              setGotoOpen(false)
              rootRef.current?.focus()
            }}
          />

          {initialLoading ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-brand" />
              <span>正在读取「{fileName}」...</span>
            </div>
          ) : loadError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <FileWarning className="size-5 text-danger" />
              <div className="max-w-md space-y-1">
                <div className="text-base font-medium text-foreground">读取失败</div>
                <div className="break-words text-sm text-muted-foreground">{loadError}</div>
              </div>
              <Button size="md" variant="secondary" onClick={handleReload}>
                <RefreshCw className="size-3.5" />
                <span>重试</span>
              </Button>
            </div>
          ) : binaryGuard ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <AlertTriangle className="size-5 text-warning" />
              <div className="max-w-md space-y-1">
                <div className="text-base font-medium text-foreground">
                  二进制文件 ({formatLargeByteSize(totalFileSize)})
                </div>
                <div className="text-sm text-muted-foreground">
                  按文本解析可能包含不可读字符
                </div>
              </div>
              <div className="flex items-center gap-2">
                {onCancelBinary && (
                  <Button size="md" variant="secondary" onClick={onCancelBinary}>
                    取消
                  </Button>
                )}
                <Button size="md" onClick={forceLoadBinary}>
                  仍以文本查看
                </Button>
              </div>
            </div>
          ) : allLines.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
              <span>文件为空</span>
              {!followTail && (
                <Button size="sm" variant="secondary" onClick={toggleFollowTail}>
                  <Radio className="size-3.5" />
                  <span>开启实时追尾</span>
                </Button>
              )}
            </div>
          ) : filteredLines.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-sm text-muted-foreground">
              <span>当前窗口内无 {logLevelFilter.toUpperCase()} 级别记录</span>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="secondary" onClick={() => setLogLevelFilter('all')}>
                  查看全部
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const kw = logLevelFilter.toUpperCase()
                    setSearchQuery(kw)
                    setSearchOptions((prev) => ({ ...prev, isRegex: false }))
                    setGotoOpen(false)
                    setSearchOpen(true)
                    void runFullFileSearch(kw, { isRegex: false })
                  }}
                >
                  搜索全文件 {logLevelFilter.toUpperCase()}
                </Button>
              </div>
            </div>
          ) : (
            <div
              ref={scrollParentRef}
              onScroll={handleScroll}
              style={{
                fontSize: `${effectiveFontSize}px`,
                fontFamily: highlightPrefs.fontFamily || 'var(--font-mono)'
              }}
              className="h-full w-full overflow-auto"
            >
              {/* 虚拟滚动内容容器（保持为 scrollParentRef 唯一直接子元素以确保像素级精准锚点补偿） */}
              <div
                style={{
                  height: `${rowVirtualizer.getTotalSize()}px`,
                  position: 'relative',
                  width: wordWrap ? '100%' : 'max-content',
                  minWidth: '100%'
                }}
              >
                {visibleItems.map((virtualItem) => {
                  const line = filteredLines[virtualItem.index]
                  if (!line) return null
                  const lineRanges = activeLocalSearchQuery
                    ? localSearch.perLineRanges.get(line.key)
                    : undefined
                  const activeRange =
                    activeLocalMatch && activeLocalMatch.lineKey === line.key
                      ? ([
                          activeLocalMatch.start,
                          activeLocalMatch.start + activeLocalMatch.length
                        ] as const)
                      : null
                  return (
                    <LargeFileLineRow
                      key={line.key}
                      line={line}
                      virtualIndex={virtualItem.index}
                      virtualStart={virtualItem.start}
                      rowHeight={rowHeight}
                      wordWrap={wordWrap}
                      expanded={expandedLineKeys.has(line.key)}
                      isFlash={flashLineKey === line.key}
                      gutterWidthPx={gutterWidthPx}
                      semanticEnabled={semanticEnabled}
                      highlighter={previewHighlighter}
                      highlightCache={highlightCacheRef.current}
                      matchRanges={lineRanges}
                      activeMatchRange={activeRange}
                      measureElement={rowVirtualizer.measureElement}
                      onToggleExpand={handleToggleLineExpand}
                      onCopyLine={handleCopyLine}
                    />
                  )
                })}
              </div>
            </div>
          )}

          {/* 边缘衔接轻量悬浮指示 */}
          {edgeLoading && (
            <div
              className={cn(
                'pointer-events-none absolute left-1/2 z-20 -translate-x-1/2 rounded-full border border-line bg-surface-3/95 px-2.5 py-0.5 text-[11px] text-brand shadow-[var(--shadow-popover)]',
                edgeLoading === 'prev' ? 'top-2' : 'bottom-2'
              )}
            >
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="size-3 animate-spin" />
                <span>{edgeLoading === 'prev' ? '加载前文分片...' : '加载后续分片...'}</span>
              </span>
            </div>
          )}

          {/* Live Tail 用户上滚自动暂停悬浮胶囊 */}
          {followTail && tailPausedByUser && (
            <button
              type="button"
              onClick={resumeFollowTail}
              className="arc-popover-anim absolute right-4 bottom-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-[var(--status-success-border)] bg-surface-3 px-3 py-1.5 text-xs font-medium text-success shadow-[var(--shadow-popover)] transition-transform hover:scale-[1.02]"
            >
              <Play className="size-3 fill-current" />
              <span>已暂停追尾 · 恢复追尾到底部</span>
            </button>
          )}
        </div>

        {/* 底部可折叠全文件检索结果抽屉 */}
        {drawerOpen && (
          <div className="flex shrink-0 flex-col border-t border-line bg-surface-1">
            <div className="flex h-7 items-center justify-between gap-2 border-b border-line-subtle px-2.5 text-xs select-none">
              <div className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDrawerCollapsed((v) => !v)}
                  className="inline-flex items-center gap-1 font-medium text-foreground hover:text-brand"
                >
                  {drawerCollapsed ? (
                    <ChevronUp className="size-3.5" />
                  ) : (
                    <ChevronDown className="size-3.5" />
                  )}
                  <span>全文件检索结果</span>
                </button>

                {remoteSearching ? (
                  <span className="inline-flex items-center gap-1 text-brand">
                    <Loader2 className="size-3 animate-spin" />
                    <span>检索中...</span>
                  </span>
                ) : remoteSearchError ? (
                  <span className="truncate text-danger">{remoteSearchError}</span>
                ) : remoteSearchResult ? (
                  <span className="font-mono text-muted-foreground tabular-nums">
                    命中 {remoteSearchResult.totalHits}
                    {remoteSearchResult.truncated ? '+' : ''} 条 · {remoteSearchResult.durationMs} ms ·{' '}
                    {remoteSearchResult.engine}
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {drawerHits.length > 0 && (
                  <>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      title="上一条命中 (Shift+F3)"
                      onClick={() => navigateMatch('prev')}
                    >
                      <ArrowUp className="size-3.5" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      title="下一条命中 (F3)"
                      onClick={() => navigateMatch('next')}
                    >
                      <ArrowDown className="size-3.5" />
                    </Button>
                  </>
                )}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title={drawerCollapsed ? '展开结果列表' : '折叠结果列表'}
                  onClick={() => setDrawerCollapsed((v) => !v)}
                >
                  {drawerCollapsed ? (
                    <ChevronUp className="size-3.5" />
                  ) : (
                    <ChevronDown className="size-3.5" />
                  )}
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="关闭结果抽屉"
                  onClick={() => setDrawerOpen(false)}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
            </div>

            {!drawerCollapsed && (
              <div
                ref={drawerScrollRef}
                className="h-44 overflow-auto bg-terminal font-mono text-xs"
              >
                {remoteSearching && drawerHits.length === 0 ? (
                  <div className="flex h-full items-center justify-center gap-2 text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin text-brand" />
                    <span>正在扫描全文件...</span>
                  </div>
                ) : drawerHits.length === 0 ? (
                  <div className="flex h-full items-center justify-center text-muted-foreground">
                    {remoteSearchError ? remoteSearchError : '未在文件中找到匹配行'}
                  </div>
                ) : (
                  <div
                    style={{
                      height: `${drawerVirtualizer.getTotalSize()}px`,
                      position: 'relative',
                      width: '100%'
                    }}
                  >
                    {drawerVirtualizer.getVirtualItems().map((vItem) => {
                      const hit = drawerHits[vItem.index]
                      if (!hit) return null
                      const isActive = vItem.index === activeRemoteHitIdx
                      return (
                        <button
                          key={`${hit.byteOffset}-${vItem.index}`}
                          type="button"
                          onClick={() => jumpToRemoteHit(hit, vItem.index)}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            height: '28px',
                            transform: `translateY(${vItem.start}px)`
                          }}
                          className={cn(
                            'flex items-center gap-2.5 border-b border-line-subtle/40 px-3 text-left transition-colors hover:bg-hover',
                            isActive && 'bg-selected'
                          )}
                        >
                          <span className="w-16 shrink-0 text-right text-brand tabular-nums">
                            L {hit.lineNumber}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-foreground">
                            {renderHitSnippet(hit, searchQuery)}
                          </span>
                          {isActive && <Check className="size-3 shrink-0 text-brand" />}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }
)

export default LargeFileViewer
