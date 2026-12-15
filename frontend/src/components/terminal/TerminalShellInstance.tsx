import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import { Check, FileUp, Loader2 } from '@/components/icons'
import { Terminal, type IMarker } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { backendApi, isWailsRuntime } from '@/api/backend'
import { recordCommand, suggestPrefix } from '@/lib/commandHistory'
import { useI18n } from '@/lib/i18n'
import {
  detectInputCompatIssues,
  extractTypedPrefixFromPrompt,
  getCursorLogicalLine,
  inspectIdleShellPrompt,
  isPlainScannableInput,
  registerTerminalIdleProbe,
  resolveWslDistroFromSession,
  verifyTerminalCommandEcho,
  type InputCompatIssue
} from '@/lib/inputCompat'
import {
  findMatchedShortcut,
  resolveKeybindings,
  shouldPassKeyToTerminal
} from '@/lib/keybindings'
import { copyTextCrossPlatform, isMacOS, modKeyLabel } from '@/lib/platform'
import {
  ARCSSH_REMOTE_DRAG_MIME,
  quoteShellPath,
  type RemoteDragPayload
} from '@/lib/remoteDrag'
import {
  getTempHighlightRules,
  makeTempHighlightScope,
  subscribeTempHighlights,
  TerminalSemanticHighlighter
} from '@/lib/terminalHighlighter'
import { registerTerminal, type TerminalHandle } from '@/lib/terminalRegistry'
import { resolveEffectiveTerminalTheme } from '@/lib/themes'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, isPendingSessionId, useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import type {
  CommandCompletionItem,
  SessionStatus,
  ShellInfo,
  TerminalHighlightRule
} from '@/types/arcssh'
import { consumeStickyModifiers, TERMINAL_PASTE_EVENT } from '@/components/terminal/MobileKeyBar'
import {
  convertWslDropPathBridge,
  suggestCompletionsBridge
} from '@/components/terminal/terminalBackendBridge'
import { acquireWebgl, releaseWebgl, setVisible as setWebglVisible } from '@/components/terminal/webglPool'
import {
  buildTerminalContextMenuEntries,
  buildTerminalPathMenuEntries,
  TerminalDisconnectBanner,
  TerminalPopupMenu,
  TerminalSearchOverlay,
  TerminalSelectionBar
} from '@/components/terminal/TerminalOverlays'
import { cn } from '@/lib/utils'
import {
  applyTerminalDisplayOptions,
  ASK_AI_EVENT,
  bindTerminalTouchGestures,
  buildLogFileName,
  clampMenuPosition,
  clearTerminalDimensions,
  createTerminalPathLinkProvider,
  dispatchSftpReveal,
  EXPORT_TERMINAL_LOG_EVENT,
  extractNextWordSegment,
  extractTerminalLogText,
  formatNowTime,
  getCurrentTrackedCwd,
  getTerminalDimensions,
  hasProductionPasteTarget,
  isEditableElementActive,
  isPaneInBroadcastTargets,
  looksLikeRemoteFile,
  looksLikeSelectionPath,
  navigateSftpToDir,
  OPEN_MUX_MODAL_EVENT,
  OPEN_SESSION_LOGS_EVENT,
  OPEN_SNIPPETS_EVENT,
  OSC_7337_EVENT,
  parentDirOf,
  PASSWORD_PROMPT_RE,
  resolveTabIdForPane,
  resolveTerminalPath,
  SFTP_CD_TERMINAL_EVENT,
  SFTP_REVEAL_EVENT,
  subscribeTerminalDimensions,
  triggerBrowserTextDownload,
  updateTerminalDimensions,
  type TerminalDimensions
} from '@/components/terminal/terminalUtils'

const LazyInputCompatDialog = lazy(() => import('@/components/terminal/InputCompatDialog'))
const LazyCompletionPopup = lazy(() => import('@/components/terminal/CompletionPopup'))
const LazyInbandTransferBar = lazy(() => import('@/components/terminal/InbandTransferBar'))

export {
  ASK_AI_EVENT,
  EXPORT_TERMINAL_LOG_EVENT,
  getTerminalDimensions,
  OPEN_MUX_MODAL_EVENT,
  OPEN_SESSION_LOGS_EVENT,
  OPEN_SNIPPETS_EVENT,
  OSC_7337_EVENT,
  SFTP_CD_TERMINAL_EVENT,
  SFTP_REVEAL_EVENT,
  subscribeTerminalDimensions,
  type TerminalDimensions
}

const MAX_CWD_MARKERS = 200

const MAX_ASK_AI_LINES = 200
const EMPTY_HIGHLIGHT_RULES: readonly TerminalHighlightRule[] = []
const TERMINAL_WORD_SEPARATOR = " ()[]{}'\"`,;<>"

const MAX_FRAME_WRITE_BYTES = 256 * 1024 // 单 rAF 帧写入上限 256 KiB
const MICRO_DIRECT_WRITE_MAX_BYTES = 256 // 单键输入/短控制包在非大流窗口 0ms 零等帧直写
const FAST_DIRECT_WRITE_MAX_BYTES = 4096 // 低频直写最大小包 4 KiB
const FAST_DIRECT_WRITE_IDLE_MS = 8 // 小包空闲直写间隔阈值 8ms
const BURST_WINDOW_MS = 32 // 大流量突发合批窗口，结束后恢复单键零等帧直写
const BACKGROUND_THROTTLE_MS = 250 // 不可见标签低频合批消费间隔
const BACKGROUND_MAX_BUFFER_BYTES = 128 * 1024 // 不可见标签积压上限 128 KiB
const ACK_THRESHOLD_BYTES = 64 * 1024 // 每消费满 64 KiB 回发二进制流控 ACK
const PASTE_CHUNK_BYTES = 16 * 1024 // 大粘贴分片大小 16 KiB
const REMOTE_RESIZE_DEBOUNCE_MS = 70
const MIN_FONT_SIZE = 10
const MAX_FONT_SIZE = 28
const AUTO_RECONNECT_DELAYS = [2, 4, 8, 12, 15, 20, 30, 30] as const

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

interface SelectionBarState {
  x: number
  y: number
  text: string
  isPath: boolean
}

interface InlineGhostState {
  suffix: string
  left: number
  top: number
  fontSize: number
  lineHeightPx: number
  fontFamily: string
}

export interface TerminalShellInstanceProps {
  paneId?: string
  sessionId: string
  shellId: string
  shell: ShellInfo | null
  hostId?: string
  hostName?: string
  visible: boolean
  focused?: boolean
  inBroadcast?: boolean
  sessionStatus?: SessionStatus
  onReopen?: () => void | Promise<void>
  onReconnectHost?: () => void
}

export const TerminalShellInstance = React.memo(function TerminalShellInstance({
  paneId,
  sessionId,
  shellId,
  shell,
  hostId,
  hostName,
  visible,
  focused = false,
  inBroadcast = false,
  sessionStatus = 'connected',
  onReopen,
  onReconnectHost
}: TerminalShellInstanceProps) {
  const prefs = useHostsStore(
    useShallow((s) => ({
      theme: s.prefs.theme,
      themeMode: s.prefs.themeMode,
      darkTheme: s.prefs.darkTheme,
      lightTheme: s.prefs.lightTheme,
      terminalThemeId: s.prefs.terminalThemeId,
      customTerminalThemes: s.prefs.customTerminalThemes,
      accentColor: s.prefs.accentColor,
      fontSize: s.prefs.fontSize,
      fontFamily: s.prefs.fontFamily,
      terminalLineHeight: s.prefs.terminalLineHeight,
      terminalFontWeight: s.prefs.terminalFontWeight,
      terminalFontWeightBold: s.prefs.terminalFontWeightBold,
      terminalLetterSpacing: s.prefs.terminalLetterSpacing,
      terminalInlineGhost: s.prefs.terminalInlineGhost,
      terminalHighlightEnabled: s.prefs.terminalHighlightEnabled,
      terminalHighlightRules: s.prefs.terminalHighlightRules ?? EMPTY_HIGHLIGHT_RULES,
      terminalCursorStyle: s.prefs.terminalCursorStyle,
      terminalCursorBlink: s.prefs.terminalCursorBlink,
      scrollback: s.prefs.scrollback,
      copyOnSelect: s.prefs.copyOnSelect,
      rightClickAction: s.prefs.rightClickAction,
      confirmMultiLinePaste: s.prefs.confirmMultiLinePaste,
      inputCompatGuard: s.prefs.inputCompatGuard,
      autoReconnect: s.prefs.autoReconnect,
      keybindings: s.prefs.keybindings
    }))
  )

  const resolvedBindings = useMemo(() => resolveKeybindings(prefs.keybindings), [prefs.keybindings])
  const resolvedBindingsRef = useRef(resolvedBindings)
  resolvedBindingsRef.current = resolvedBindings

  const isPrimaryReconnectPane = useSessionsStore((s) => {
    if (!paneId) return true
    const boundPaneIds: string[] = []
    let focusedPaneForSession = ''
    for (const tab of s.tabs) {
      for (const leaf of collectLeafPanes(tab.root)) {
        if (leaf.sessionId !== sessionId) continue
        boundPaneIds.push(leaf.paneId)
        if (tab.tabId === s.activeTabId && tab.focusedPaneId === leaf.paneId) {
          focusedPaneForSession = leaf.paneId
        }
      }
    }
    if (boundPaneIds.length <= 1) return true
    return (focusedPaneForSession || boundPaneIds[0]) === paneId
  })

  const hostTerminalThemeId = useHostsStore((s) =>
    hostId ? s.hosts.find((h) => h.id === hostId)?.terminalThemeId : undefined
  )
  const isLocalSession = useSessionsStore((s) => Boolean(s.sessionById[sessionId]?.isLocal))
  const trackedCwd = useTelemetryStore((s) =>
    shellId ? s.cwdByShell[makeShellCwdKey(sessionId, shellId)] ?? '' : ''
  )
  const tempHighlightScope = useMemo(
    () => makeTempHighlightScope(hostId, sessionId),
    [hostId, sessionId]
  )
  const [tempHighlightVersion, setTempHighlightVersion] = useState(0)

  const webglPoolKey = paneId || shellId
  const wsUrl = shell?.wsUrl ?? ''

  const containerRef = useRef<HTMLDivElement | null>(null)
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const highlighterRef = useRef<TerminalSemanticHighlighter | null>(null)
  const flushVisibleRef = useRef<(() => void) | null>(null)
  const cwdMarkersRef = useRef<Array<{ marker: IMarker; cwd: string }>>([])
  const lastPasswordBroadcastToastRef = useRef(0)
  const isLocalSessionRef = useRef(isLocalSession)
  isLocalSessionRef.current = isLocalSession

  const lastPixelRef = useRef({ w: 0, h: 0 })
  const lastRemoteSizeRef = useRef({ cols: 0, rows: 0 })
  const remoteResizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fitRafIdRef = useRef(0)

  const hasAttachedBeforeRef = useRef(false)
  const prevAttachedSessionIdRef = useRef(sessionId)

  const latestRef = useRef({
    visible,
    focused,
    paneId,
    shellId,
    wsUrl,
    hostId,
    hostName,
    sessionId,
    sessionStatus,
    prefs,
    onReopen,
    onReconnectHost
  })
  latestRef.current = {
    visible,
    focused,
    paneId,
    shellId,
    wsUrl,
    hostId,
    hostName,
    sessionId,
    sessionStatus,
    prefs,
    onReopen,
    onReconnectHost
  }

  const { isZh } = useI18n()
  const isZhRef = useRef(isZh)
  isZhRef.current = isZh
  const zoomFontSizeRef = useRef<number | null>(null)
  const zoomBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inputLineRef = useRef('')
  const passwordPromptRef = useRef(false)
  const ghostSuggestionRef = useRef('')
  const reconnectingRef = useRef(false)
  const completionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const completionSeqRef = useRef(0)

  const [compatDialog, setCompatDialog] = useState<{
    rawText: string
    fixedText: string
    issues: InputCompatIssue[]
    mode: 'type' | 'paste'
  } | null>(null)
  const compatOpenRef = useRef(false)
  compatOpenRef.current = Boolean(compatDialog)

  const [completionState, setCompletionState] = useState<{
    items: CommandCompletionItem[]
    selectedIndex: number
    prefix: string
    position: { x: number; y: number; flipUp?: boolean }
  } | null>(null)
  const completionStateRef = useRef(completionState)
  completionStateRef.current = completionState

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false)
  const [searchRegex, setSearchRegex] = useState(false)
  const [searchWholeWord, setSearchWholeWord] = useState(false)
  const [searchStats, setSearchStats] = useState({ index: -1, count: 0 })

  const [exited, setExited] = useState(false)
  const [exitCode, setExitCode] = useState<number | null>(null)
  const [exitReason, setExitReason] = useState('')
  const [reconnecting, setReconnecting] = useState(false)
  const [autoReconnectAttempt, setAutoReconnectAttempt] = useState(0)
  const [autoReconnectCountdown, setAutoReconnectCountdown] = useState<number | null>(null)
  const [autoReconnectCancelled, setAutoReconnectCancelled] = useState(false)

  const [dropHint, setDropHint] = useState(false)
  const [zoomBadge, setZoomBadge] = useState<string | null>(null)
  const [copyBadge, setCopyBadge] = useState<string | null>(null)
  const [linkHoverHint, setLinkHoverHint] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const [pathMenu, setPathMenu] = useState<{ x: number; y: number; path: string } | null>(null)
  const [selectionBar, setSelectionBar] = useState<SelectionBarState | null>(null)
  const [inlineGhost, setInlineGhost] = useState<InlineGhostState | null>(null)

  const showQuickBadge = useCallback((text: string) => {
    setCopyBadge(text)
    if (copyToastTimerRef.current) clearTimeout(copyToastTimerRef.current)
    copyToastTimerRef.current = setTimeout(() => {
      copyToastTimerRef.current = null
      setCopyBadge(null)
    }, 1100)
  }, [])

  const showZoomToast = useCallback((sizePx: number) => {
    setZoomBadge(`字号 ${sizePx}px`)
    if (zoomBadgeTimerRef.current) clearTimeout(zoomBadgeTimerRef.current)
    zoomBadgeTimerRef.current = setTimeout(() => {
      zoomBadgeTimerRef.current = null
      setZoomBadge(null)
    }, 1200)
  }, [])

  const sendRawInput = useCallback((text: string) => {
    const sock = wsRef.current
    if (!sock || sock.readyState !== WebSocket.OPEN || !text) return
    const payload = utf8Encoder.encode(text)
    for (let offset = 0; offset < payload.byteLength; offset += PASTE_CHUNK_BYTES) {
      const chunk =
        payload.byteLength <= PASTE_CHUNK_BYTES
          ? payload
          : payload.subarray(offset, Math.min(offset + PASTE_CHUNK_BYTES, payload.byteLength))
      const frame = new Uint8Array(chunk.byteLength + 1)
      frame[0] = 0x00
      frame.set(chunk, 1)
      sock.send(frame.buffer)
      if (payload.byteLength <= PASTE_CHUNK_BYTES) break
    }
  }, [])

  const flushRemoteResize = useCallback((cols: number, rows: number) => {
    const sock = wsRef.current
    if (!sock || sock.readyState !== WebSocket.OPEN || cols <= 0 || rows <= 0) return
    if (lastRemoteSizeRef.current.cols === cols && lastRemoteSizeRef.current.rows === rows) return
    lastRemoteSizeRef.current = { cols, rows }
    sock.send(JSON.stringify({ type: 'resize', cols, rows }))
  }, [])

  const scheduleRemoteResize = useCallback(
    (cols: number, rows: number, immediate = false) => {
      if (remoteResizeTimerRef.current) {
        clearTimeout(remoteResizeTimerRef.current)
        remoteResizeTimerRef.current = null
      }
      if (immediate) return flushRemoteResize(cols, rows)
      remoteResizeTimerRef.current = setTimeout(() => {
        remoteResizeTimerRef.current = null
        const term = termRef.current
        if (term) flushRemoteResize(term.cols, term.rows)
      }, REMOTE_RESIZE_DEBOUNCE_MS)
    },
    [flushRemoteResize]
  )

  const performFit = useCallback(
    (force = false, immediateRemote = false) => {
      const el = containerRef.current
      const fit = fitRef.current
      const term = termRef.current
      if (!latestRef.current.visible || !el || !fit || !term) return
      const w = el.clientWidth
      const h = el.clientHeight
      if (w <= 0 || h <= 0) return
      if (!force && lastPixelRef.current.w === w && lastPixelRef.current.h === h) return
      lastPixelRef.current = { w, h }

      const proposed = fit.proposeDimensions()
      if (!proposed || proposed.cols <= 0 || proposed.rows <= 0) return
      if (proposed.cols !== term.cols || proposed.rows !== term.rows) {
        term.resize(proposed.cols, proposed.rows)
      }
      const curShellId = latestRef.current.shellId
      if (curShellId) updateTerminalDimensions(curShellId, term.cols, term.rows)
      scheduleRemoteResize(term.cols, term.rows, immediateRemote)
    },
    [scheduleRemoteResize]
  )

  const scheduleRafFit = useCallback(
    (force = false, immediateRemote = false) => {
      if (fitRafIdRef.current) cancelAnimationFrame(fitRafIdRef.current)
      fitRafIdRef.current = requestAnimationFrame(() => {
        fitRafIdRef.current = 0
        performFit(force, immediateRemote)
      })
    },
    [performFit]
  )

  const applyFontSize = useCallback(
    (nextSize: number, showToast = true) => {
      const clamped = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(nextSize)))
      zoomFontSizeRef.current = clamped
      if (termRef.current) {
        termRef.current.options.fontSize = clamped
        performFit(true, false)
      }
      if (showToast) showZoomToast(clamped)
    },
    [performFit, showZoomToast]
  )

  const zoomIn = useCallback(
    () => applyFontSize((zoomFontSizeRef.current ?? latestRef.current.prefs.fontSize ?? 14) + 1),
    [applyFontSize]
  )
  const zoomOut = useCallback(
    () => applyFontSize((zoomFontSizeRef.current ?? latestRef.current.prefs.fontSize ?? 14) - 1),
    [applyFontSize]
  )
  const resetZoom = useCallback(() => {
    const base = latestRef.current.prefs.fontSize || 14
    zoomFontSizeRef.current = null
    if (termRef.current) {
      termRef.current.options.fontSize = base
      performFit(true, false)
    }
    showZoomToast(base)
  }, [performFit, showZoomToast])

  const closeCompletionPopup = useCallback(() => {
    completionSeqRef.current += 1
    if (completionTimerRef.current) {
      clearTimeout(completionTimerRef.current)
      completionTimerRef.current = null
    }
    setCompletionState((prev) => (prev ? null : prev))
  }, [])

  const clearGhostSuggestion = useCallback(() => {
    if (ghostSuggestionRef.current) {
      ghostSuggestionRef.current = ''
      setInlineGhost(null)
    }
  }, [])

  const scheduleMultiSourceCompletion = useCallback(() => {
    const term = termRef.current
    const wrapper = wrapperRef.current
    const { visible: isVis, sessionId: curSid, shellId: curShId, hostId: curHostId } =
      latestRef.current

    if (!isVis || !term || !wrapper || passwordPromptRef.current || term.buffer.active.type !== 'normal') {
      closeCompletionPopup()
      return
    }

    const tracked = inputLineRef.current
    const { text: logicalText } = getCursorLogicalLine(term)
    const activePrefix = extractTypedPrefixFromPrompt(logicalText, tracked)
    if (!activePrefix || activePrefix.trim().length < 2 || /^\s/.test(activePrefix)) {
      closeCompletionPopup()
      return
    }

    if (completionTimerRef.current) {
      clearTimeout(completionTimerRef.current)
    }
    const seq = ++completionSeqRef.current
    completionTimerRef.current = setTimeout(() => {
      completionTimerRef.current = null
      const curTerm = termRef.current
      const curWrap = wrapperRef.current
      if (!curTerm || !curWrap || seq !== completionSeqRef.current) return
      if (curTerm.buffer.active.type !== 'normal' || passwordPromptRef.current) {
        setCompletionState(null)
        return
      }

      const curCwd = getCurrentTrackedCwd(curSid, curShId)
      const localItems: CommandCompletionItem[] = suggestPrefix(activePrefix, {
        hostId: curHostId,
        limit: 4
      }).map((entry) => ({
        label: entry.command,
        insertText: entry.command,
        kind: 'history',
        detail: '',
        score: entry.count
      }))

      void suggestCompletionsBridge(curSid, curHostId || '', activePrefix, curCwd).then(
        (remoteItems) => {
          if (seq !== completionSeqRef.current) return
          const tNow = termRef.current
          const wNow = wrapperRef.current
          if (!tNow || !wNow || !latestRef.current.visible || tNow.buffer.active.type !== 'normal') {
            return
          }

          const merged: CommandCompletionItem[] = []
          const seen = new Set<string>()
          for (const item of [...remoteItems, ...localItems]) {
            const val = item.insertText || item.label
            if (!val || val === activePrefix || seen.has(val)) continue
            seen.add(val)
            merged.push(item)
            if (merged.length >= 10) break
          }

          if (merged.length === 0) {
            setCompletionState(null)
            return
          }

          const screenEl = tNow.element?.querySelector('.xterm-screen') as HTMLElement | null
          if (!screenEl || tNow.cols <= 0 || tNow.rows <= 0) return
          const screenRect = screenEl.getBoundingClientRect()
          const wrapRect = wNow.getBoundingClientRect()
          const cellW = screenRect.width / tNow.cols
          const cellH = screenRect.height / tNow.rows
          if (cellW <= 0 || cellH <= 0) return

          const cursorRelX = screenRect.left - wrapRect.left + tNow.buffer.active.cursorX * cellW
          const cursorRelY = screenRect.top - wrapRect.top + tNow.buffer.active.cursorY * cellH
          const spaceBelow = wrapRect.height - (cursorRelY + cellH)
          const flipUp = spaceBelow < 220 && cursorRelY > 180

          setCompletionState({
            items: merged,
            selectedIndex: -1, // 绝不默认选中，绝不劫持 Enter
            prefix: activePrefix,
            position: {
              x: Math.min(cursorRelX, Math.max(8, wrapRect.width - 428)),
              y: flipUp ? Math.max(8, cursorRelY - 4) : cursorRelY + cellH + 4,
              flipUp
            }
          })
        }
      )
    }, 140)
  }, [closeCompletionPopup])

  const updateGhostSuggestion = useCallback(() => {
    const term = termRef.current
    const wrapper = wrapperRef.current
    const line = inputLineRef.current
    const { visible: isVis, prefs: curPrefs, hostId: curHostId } = latestRef.current

    if (
      !isVis ||
      curPrefs.terminalInlineGhost === false ||
      !term ||
      !wrapper ||
      passwordPromptRef.current ||
      term.buffer.active.type !== 'normal' ||
      line.length < 2 ||
      /^\s/.test(line)
    ) {
      return clearGhostSuggestion()
    }

    const suffix = suggestPrefix(line, { hostId: curHostId, limit: 1 })[0]?.command.slice(line.length) ?? ''
    if (!suffix) return clearGhostSuggestion()

    const screenEl = term.element?.querySelector('.xterm-screen') as HTMLElement | null
    if (!screenEl || term.cols <= 0 || term.rows <= 0) return clearGhostSuggestion()

    const screenRect = screenEl.getBoundingClientRect()
    const wrapRect = wrapper.getBoundingClientRect()
    const cellW = screenRect.width / term.cols
    const cellH = screenRect.height / term.rows
    if (cellW <= 0 || cellH <= 0) return clearGhostSuggestion()

    ghostSuggestionRef.current = suffix
    setInlineGhost({
      suffix,
      left: screenRect.left - wrapRect.left + term.buffer.active.cursorX * cellW,
      top: screenRect.top - wrapRect.top + term.buffer.active.cursorY * cellH,
      fontSize: term.options.fontSize || 14,
      lineHeightPx: cellH,
      fontFamily: term.options.fontFamily || "'Cascadia Mono', Consolas, monospace"
    })
  }, [clearGhostSuggestion])

  const broadcastIfNeeded = useCallback((payload: string) => {
    const { paneId: curPaneId, shellId: curShellId } = latestRef.current
    if (!payload || !isPaneInBroadcastTargets(curPaneId)) return
    // 安全防护：检测到密码提示态时自动暂停实时广播，杜绝将明文密码误播进其他主机命令历史
    if (passwordPromptRef.current) {
      const now = Date.now()
      if (now - lastPasswordBroadcastToastRef.current > 2500) {
        lastPasswordBroadcastToastRef.current = now
        toast.warning('检测到密码提示，已自动暂停本次实时广播输入', { duration: 2200 })
      }
      return
    }
    useSessionsStore.getState().sendBroadcastInput(payload, curShellId)
  }, [])

  const commitCompletionItem = useCallback(
    (item: CommandCompletionItem) => {
      const state = completionStateRef.current
      const prefix = state?.prefix ?? inputLineRef.current
      const candidate = item.insertText || item.label || ''
      closeCompletionPopup()
      if (!candidate) return

      let payloadToSend = ''
      const lowerPrefix = prefix.toLowerCase()
      const lowerCand = candidate.toLowerCase()

      if (
        typeof item.replaceStart === 'number' &&
        typeof item.replaceEnd === 'number' &&
        item.replaceEnd >= item.replaceStart &&
        item.replaceEnd <= prefix.length
      ) {
        const tailLen = prefix.length - item.replaceStart
        payloadToSend = `${tailLen > 0 ? '\x7f'.repeat(tailLen) : ''}${candidate}`
        inputLineRef.current = `${prefix.slice(0, item.replaceStart)}${candidate}`.slice(0, 512)
      } else if (prefix && lowerCand.startsWith(lowerPrefix)) {
        payloadToSend = candidate.slice(prefix.length)
        inputLineRef.current = `${inputLineRef.current}${payloadToSend}`.slice(0, 512)
      } else {
        const lastSpace = prefix.search(/\S+$/)
        const lastToken = lastSpace >= 0 ? prefix.slice(lastSpace) : prefix
        if (lastToken && lowerCand.startsWith(lastToken.toLowerCase())) {
          payloadToSend = candidate.slice(lastToken.length)
          inputLineRef.current = `${inputLineRef.current}${payloadToSend}`.slice(0, 512)
        } else if (lastToken) {
          payloadToSend = `${'\x7f'.repeat(lastToken.length)}${candidate}`
          inputLineRef.current = `${prefix.slice(0, prefix.length - lastToken.length)}${candidate}`.slice(
            0,
            512
          )
        } else {
          payloadToSend = candidate
          inputLineRef.current = `${inputLineRef.current}${candidate}`.slice(0, 512)
        }
      }

      if (payloadToSend) {
        clearGhostSuggestion()
        sendRawInput(payloadToSend)
        broadcastIfNeeded(payloadToSend)
      }
      termRef.current?.focus()
    },
    [broadcastIfNeeded, clearGhostSuggestion, closeCompletionPopup, sendRawInput]
  )

  const deliverPastePayload = useCallback(
    (text: string) => {
      if (!text) return
      const term = termRef.current
      const payload = term?.modes.bracketedPasteMode
        ? `\x1b[200~${text.replace(/\x1b\[201~/g, '')}\x1b[201~`
        : text.replace(/\r\n/g, '\r').replace(/\n/g, '\r')
      inputLineRef.current = ''
      clearGhostSuggestion()
      closeCompletionPopup()
      sendRawInput(payload)
      broadcastIfNeeded(payload)
      term?.focus()
    },
    [broadcastIfNeeded, clearGhostSuggestion, closeCompletionPopup, sendRawInput]
  )

  const deliverSingleOrMultiPasteWithCompatGuard = useCallback(
    (rawText: string) => {
      const term = termRef.current
      const { prefs: curPrefs } = latestRef.current
      const compatEnabled = curPrefs.inputCompatGuard !== false
      if (
        compatEnabled &&
        term &&
        term.buffer.active.type === 'normal' &&
        !passwordPromptRef.current &&
        isPlainScannableInput(rawText.replace(/[\r\n]/g, ''))
      ) {
        const prefixCtx = rawText.includes('\n') || rawText.includes('\r') ? '' : inputLineRef.current
        const scan = detectInputCompatIssues(rawText, prefixCtx)
        if (scan.hasIssues) {
          setCompatDialog({
            rawText,
            fixedText: scan.fixedText,
            issues: scan.issues,
            mode: 'paste'
          })
          return
        }
      }
      deliverPastePayload(rawText)
    },
    [deliverPastePayload]
  )

  const pasteTextSafe = useCallback(
    (rawText: string) => {
      if (!rawText) return
      const { prefs: curPrefs, paneId: curPaneId, hostName: curHostName, hostId: curHostId } =
        latestRef.current
      if (/[\r\n]/.test(rawText) && curPrefs.confirmMultiLinePaste) {
        const lineCount = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').length
        const inBroadcast = isPaneInBroadcastTargets(curPaneId)
        useUiStore.getState().requestPasteConfirm({
          text: rawText,
          lineCount,
          targetLabel: inBroadcast ? `${curHostName || '当前终端'} · 广播模式` : curHostName || undefined,
          isProduction: hasProductionPasteTarget(curHostId, inBroadcast),
          onConfirm: deliverSingleOrMultiPasteWithCompatGuard,
          onCancel: () => termRef.current?.focus()
        })
        return
      }
      deliverSingleOrMultiPasteWithCompatGuard(rawText)
    },
    [deliverSingleOrMultiPasteWithCompatGuard]
  )

  const triggerClipboardPaste = useCallback(() => {
    void navigator.clipboard
      .readText()
      .then((text) => {
        if (text) pasteTextSafe(text)
      })
      .catch(() => toast.error('无法读取系统剪贴板'))
  }, [pasteTextSafe])

  const triggerCopySelection = useCallback(
    (clearAfter = false) => {
      const term = termRef.current
      const sel = term?.getSelection()
      if (!term || !sel) return false
      void copyTextCrossPlatform(sel).then((ok) => {
        if (ok) showQuickBadge('已复制')
      })
      if (clearAfter) term.clearSelection()
      return true
    },
    [showQuickBadge]
  )

  const triggerReconnect = useCallback(async () => {
    if (reconnectingRef.current) return
    reconnectingRef.current = true
    setAutoReconnectCountdown(null)
    setReconnecting(true)
    try {
      const term = termRef.current
      const cols = term && term.cols > 0 ? term.cols : 80
      const rows = term && term.rows > 0 ? term.rows : 24
      if (latestRef.current.onReconnectHost) {
        latestRef.current.onReconnectHost()
      } else {
        await useSessionsStore.getState().reconnectSession(latestRef.current.sessionId, cols, rows)
      }
      setExited(false)
      setExitCode(null)
      setExitReason('')
      setAutoReconnectAttempt(0)
      setAutoReconnectCancelled(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      reconnectingRef.current = false
      setReconnecting(false)
    }
  }, [])

  const exportTerminalLog = useCallback(async () => {
    const term = termRef.current
    if (!term) return
    const content = extractTerminalLogText(term)
    if (!content) return toast.info('当前终端缓冲区暂无可导出的日志内容')
    const fileName = buildLogFileName(latestRef.current.hostName)
    try {
      if (isWailsRuntime()) {
        const savedPath = await backendApi.saveTextFileDialog(fileName, content)
        if (savedPath) toast.success(`已导出日志：${savedPath}`)
      } else {
        triggerBrowserTextDownload(fileName, content)
        toast.success(`已导出日志：${fileName}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const openSearchOverlay = useCallback(() => {
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }, [])

  const closeSearchOverlay = useCallback(() => {
    setSearchOpen(false)
    searchRef.current?.clearDecorations()
    setSearchStats({ index: -1, count: 0 })
    requestAnimationFrame(() => termRef.current?.focus())
  }, [])

  const buildSearchOptions = useCallback(
    (incremental = false): ISearchOptions => {
      const isLight =
        typeof document !== 'undefined' && document.documentElement.classList.contains('light')
      return {
        caseSensitive: searchCaseSensitive,
        regex: searchRegex,
        wholeWord: searchWholeWord,
        incremental,
        decorations: {
          matchBackground: isLight ? '#fde68a' : '#524212',
          matchBorder: isLight ? '#d97706' : '#a16207',
          matchOverviewRuler: '#eab308',
          activeMatchBackground: isLight ? '#fb923c' : '#c2410c',
          activeMatchBorder: isLight ? '#ea580c' : '#fb923c',
          activeMatchColorOverviewRuler: '#f97316'
        }
      }
    },
    [searchCaseSensitive, searchRegex, searchWholeWord]
  )

  const runSearch = useCallback(
    (direction: 'next' | 'prev', queryStr = searchQuery, incremental = false) => {
      const addon = searchRef.current
      if (!addon) return
      if (!queryStr) {
        addon.clearDecorations()
        setSearchStats({ index: -1, count: 0 })
        return
      }
      const opts = buildSearchOptions(incremental)
      if (direction === 'prev') addon.findPrevious(queryStr, opts)
      else addon.findNext(queryStr, opts)
    },
    [buildSearchOptions, searchQuery]
  )

  useEffect(() => {
    if (!searchOpen) return
    if (!searchQuery) {
      searchRef.current?.clearDecorations()
      setSearchStats({ index: -1, count: 0 })
      return
    }
    runSearch('next', searchQuery, true)
  }, [searchOpen, searchQuery, searchCaseSensitive, searchRegex, searchWholeWord, runSearch])

  // Effect A：xterm 核心生命周期（绑定稳定 paneId，原地重连不销毁历史）
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    let disposed = false

    const initPrefs = latestRef.current.prefs
    const { terminal: initialTheme } = resolveEffectiveTerminalTheme(
      initPrefs,
      hostTerminalThemeId
    )

    const term = new Terminal({
      wordSeparator: TERMINAL_WORD_SEPARATOR,
      allowProposedApi: true,
      fastScrollSensitivity: 5,
      scrollOnUserInput: true,
      overviewRuler: { width: 8 }
    })
    applyTerminalDisplayOptions(term, initPrefs, initialTheme, zoomFontSizeRef.current)

    const fitAddon = new FitAddon()
    const searchAddon = new SearchAddon({ highlightLimit: 1000 })
    const unicode11Addon = new Unicode11Addon()
    const setHoverWithDelay = (hint: string | null) => {
      if (hoverHintTimerRef.current) clearTimeout(hoverHintTimerRef.current)
      if (completionTimerRef.current) clearTimeout(completionTimerRef.current)
      if (hint) setLinkHoverHint(hint)
      else hoverHintTimerRef.current = setTimeout(() => setLinkHoverHint(null), 120)
    }

    const webLinksAddon = new WebLinksAddon(
      (event, uri) => {
        if (event.ctrlKey || event.metaKey) window.open(uri, '_blank', 'noopener,noreferrer')
      },
      {
        hover: () => setHoverWithDelay(`按住 ${modKeyLabel()} 点击打开链接`),
        leave: () => setHoverWithDelay(null)
      }
    )

    term.loadAddon(fitAddon)
    term.loadAddon(searchAddon)
    term.loadAddon(unicode11Addon)
    term.unicode.activeVersion = '11'
    term.loadAddon(webLinksAddon)

    const lookupCwdForBufferLine = (lineZeroBased: number): string | null => {
      const markers = cwdMarkersRef.current
      let matchedCwd: string | null = null
      let matchedLine = -1
      for (let i = markers.length - 1; i >= 0; i -= 1) {
        const item = markers[i]
        if (item.marker.isDisposed || item.marker.line < 0) continue
        if (item.marker.line <= lineZeroBased && item.marker.line >= matchedLine) {
          matchedLine = item.marker.line
          matchedCwd = item.cwd
          break
        }
      }
      return matchedCwd
    }

    const pathLinkDisposable = term.registerLinkProvider(
      createTerminalPathLinkProvider({
        term,
        getSessionId: () => latestRef.current.sessionId,
        getShellId: () => latestRef.current.shellId,
        getLineCwd: lookupCwdForBufferLine,
        isLocalSession: () => isLocalSessionRef.current,
        onInsertCommand: (cmd) => {
          if (!cmd) return
          sendRawInput(cmd)
          term.focus()
        },
        onOpenPathMenu: (pos) => {
          setContextMenu(null)
          setSelectionBar(null)
          setPathMenu(pos)
        },
        onQuickBadge: showQuickBadge,
        onHoverHint: setHoverWithDelay
      })
    )

    // 监听标准 OSC 7337（远端唤起本地 IDE/编辑器），零 xterm 补丁
    const osc7337Disposable = term.parser.registerOscHandler(7337, (data) => {
      const target = (data || '').trim()
      if (!target) return false
      window.dispatchEvent(
        new CustomEvent(OSC_7337_EVENT, {
          detail: {
            sessionId: latestRef.current.sessionId,
            shellId: latestRef.current.shellId,
            payload: target
          }
        })
      )
      return true
    })

    const searchResultDisposable = searchAddon.onDidChangeResults((ev) => {
      if (!disposed) setSearchStats({ index: ev.resultIndex, count: ev.resultCount })
    })

    term.open(el)
    el.dataset.terminalAltBuffer = term.buffer.active.type === 'alternate' ? 'true' : 'false'
    const bufferChangeDisposable = term.buffer.onBufferChange((buf) => {
      el.dataset.terminalAltBuffer = buf.type === 'alternate' ? 'true' : 'false'
    })

    const helperTextarea = el.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null
    if (helperTextarea) {
      helperTextarea.autocapitalize = 'off'
      helperTextarea.autocomplete = 'off'
      helperTextarea.spellcheck = false
      helperTextarea.setAttribute('autocorrect', 'off')
      helperTextarea.setAttribute('data-gramm', 'false')
    }

    termRef.current = term
    fitRef.current = fitAddon
    searchRef.current = searchAddon
    if (latestRef.current.visible) acquireWebgl(webglPoolKey, term)

    const shortcutActions: Record<string, () => void> = {
      'terminal.copy': () => triggerCopySelection(false),
      'terminal.paste': triggerClipboardPaste,
      'terminal.search': openSearchOverlay,
      'terminal.clear': () => term.clear(),
      'terminal.zoomIn': zoomIn,
      'terminal.zoomOut': zoomOut,
      'terminal.zoomReset': resetZoom,
      'terminal.snippets': () =>
        window.dispatchEvent(
          new CustomEvent(OPEN_SNIPPETS_EVENT, {
            detail: { sessionId: latestRef.current.sessionId, shellId: latestRef.current.shellId }
          })
        ),
      'terminal.historySearch': () => useUiStore.getState().openHistorySearch(),
      'terminal.exportLog': () => void exportTerminalLog()
    }

    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.type !== 'keydown') return true

      const cur = latestRef.current
      const sessionDown = cur.sessionStatus === 'disconnected' || cur.sessionStatus === 'error'
      const shellDown = !cur.wsUrl || wsRef.current?.readyState === WebSocket.CLOSED
      if ((sessionDown || shellDown) && ev.key === 'Enter' && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && !ev.metaKey) {
        ev.preventDefault()
        ev.stopPropagation()
        if (!sessionDown && !cur.wsUrl && cur.onReopen) void cur.onReopen()
        else void triggerReconnect()
        return false
      }

      const completion = completionStateRef.current
      if (completion && completion.items.length > 0 && cur.visible) {
        if (ev.key === 'Escape' && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && !ev.metaKey) {
          ev.preventDefault()
          ev.stopPropagation()
          closeCompletionPopup()
          return false
        }
        if (ev.key === 'ArrowDown' && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && !ev.metaKey) {
          ev.preventDefault()
          ev.stopPropagation()
          setCompletionState((prev) =>
            prev
              ? {
                  ...prev,
                  selectedIndex: (prev.selectedIndex + 1) % prev.items.length
                }
              : prev
          )
          return false
        }
        if (
          ev.key === 'ArrowUp' &&
          !ev.ctrlKey &&
          !ev.altKey &&
          !ev.shiftKey &&
          !ev.metaKey &&
          completion.selectedIndex >= 0
        ) {
          ev.preventDefault()
          ev.stopPropagation()
          setCompletionState((prev) =>
            prev
              ? {
                  ...prev,
                  selectedIndex:
                    prev.selectedIndex <= 0 ? prev.items.length - 1 : prev.selectedIndex - 1
                }
              : prev
          )
          return false
        }
        if (ev.key === 'Tab' && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
          ev.preventDefault()
          ev.stopPropagation()
          const targetIdx = completion.selectedIndex >= 0 ? completion.selectedIndex : 0
          const chosen = completion.items[targetIdx]
          if (chosen) commitCompletionItem(chosen)
          return false
        }
        if (
          ev.key === 'Enter' &&
          completion.selectedIndex >= 0 &&
          !ev.ctrlKey &&
          !ev.altKey &&
          !ev.shiftKey &&
          !ev.metaKey
        ) {
          // 仅在用户主动上下键高亮选中后按 Enter 时填入建议文本（绝不代发回车执行），默认 selected = -1 时绝不劫持 Enter
          ev.preventDefault()
          ev.stopPropagation()
          const chosen = completion.items[completion.selectedIndex]
          if (chosen) commitCompletionItem(chosen)
          return false
        }
      }

      if (ghostSuggestionRef.current) {
        if (ev.key === 'ArrowRight' && !ev.ctrlKey && !ev.shiftKey && !ev.metaKey) {
          ev.preventDefault()
          ev.stopPropagation()
          const toInsert = ev.altKey
            ? extractNextWordSegment(ghostSuggestionRef.current)
            : ghostSuggestionRef.current
          if (toInsert) {
            inputLineRef.current += toInsert
            sendRawInput(toInsert)
            broadcastIfNeeded(toInsert)
            updateGhostSuggestion()
          }
          return false
        }
        if (ev.key === 'Escape' && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && !ev.metaKey) {
          clearGhostSuggestion()
        }
      }

      const keyLower = ev.key.toLowerCase()
      if (isMacOS()) {
        if (ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !ev.altKey && (ev.code === 'KeyC' || keyLower === 'c')) {
          return true
        }
        if (ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey) {
          if (ev.code === 'KeyC' || keyLower === 'c') {
            ev.preventDefault()
            ev.stopPropagation()
            if (term.hasSelection()) triggerCopySelection(false)
            return false
          }
          if (ev.code === 'KeyV' || keyLower === 'v') {
            ev.preventDefault()
            ev.stopPropagation()
            triggerClipboardPaste()
            return false
          }
        }
      } else if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && (ev.code === 'KeyC' || keyLower === 'c')) {
        if (term.hasSelection()) {
          ev.preventDefault()
          ev.stopPropagation()
          triggerCopySelection(true)
          return false
        }
        return true
      }

      const modPressed = isMacOS() ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey
      if (modPressed && !ev.altKey) {
        if (!ev.shiftKey && (ev.code === 'Backquote' || ev.key === '`')) return false
        if (ev.shiftKey && (ev.code === 'KeyE' || keyLower === 'e' || ev.code === 'KeyM' || keyLower === 'm')) {
          return false
        }
        if (!ev.shiftKey && (ev.code === 'KeyP' || keyLower === 'p') && term.buffer.active.type === 'normal') {
          return false
        }
      }

      const bindings = resolvedBindingsRef.current
      const matched = findMatchedShortcut(ev, bindings)
      const action = matched ? shortcutActions[matched] : undefined
      if (action) {
        ev.preventDefault()
        ev.stopPropagation()
        action()
        return false
      }
      return shouldPassKeyToTerminal(ev, bindings)
    })

    const onDataDisposable = term.onData((rawData) => {
      setSelectionBar(null)
      const cur = latestRef.current
      const data = consumeStickyModifiers(cur.shellId, rawData)

      // 输入法全角误触保护（常规非备用屏，非密码输入且非已弹窗阻塞时检测）
      if (
        cur.prefs.inputCompatGuard !== false &&
        !compatOpenRef.current &&
        term.buffer.active.type === 'normal' &&
        !passwordPromptRef.current &&
        isPlainScannableInput(data)
      ) {
        const scan = detectInputCompatIssues(data, inputLineRef.current)
        if (scan.hasIssues) {
          setCompatDialog({
            rawText: data,
            fixedText: scan.fixedText,
            issues: scan.issues,
            mode: 'type'
          })
          return
        }
      }

      sendRawInput(data)
      broadcastIfNeeded(data)

      if (term.buffer.active.type !== 'normal') {
        inputLineRef.current = ''
        closeCompletionPopup()
        return clearGhostSuggestion()
      }
      if (data === '\r' || data === '\n') {
        const cmd = inputLineRef.current
        inputLineRef.current = ''
        clearGhostSuggestion()
        closeCompletionPopup()
        // 回车提交前严格校验终端当前行是否真实回显用户输入，且排除密码框/子程序/分页提示符
        if (verifyTerminalCommandEcho(term, cmd, passwordPromptRef.current)) {
          recordCommand(cmd, cur.hostId)
        }
        passwordPromptRef.current = false
      } else if (data === '\x7f' || data === '\x08') {
        if (inputLineRef.current.length > 0) inputLineRef.current = inputLineRef.current.slice(0, -1)
        updateGhostSuggestion()
        scheduleMultiSourceCompletion()
      } else if (isPlainScannableInput(data) && data !== '\t') {
        if (!passwordPromptRef.current && inputLineRef.current.length < 512) {
          inputLineRef.current += data
          updateGhostSuggestion()
          scheduleMultiSourceCompletion()
        }
      } else {
        inputLineRef.current = ''
        clearGhostSuggestion()
        closeCompletionPopup()
      }
    })

    const onResizeDisposable = term.onResize(({ cols, rows }) => {
      if (latestRef.current.shellId) updateTerminalDimensions(latestRef.current.shellId, cols, rows)
      scheduleRemoteResize(cols, rows, false)
    })

    const observer = new ResizeObserver(() => scheduleRafFit(false, false))
    observer.observe(el)

    const handleWheel = (ev: WheelEvent) => {
      setSelectionBar(null)
      if (!ev.ctrlKey && !ev.metaKey) return
      ev.preventDefault()
      if (ev.deltaY < 0) zoomIn()
      else if (ev.deltaY > 0) zoomOut()
    }
    el.addEventListener('wheel', handleWheel, { passive: false })

    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    const handleVisualViewportResize = () => {
      if (disposed || !latestRef.current.visible) return
      scheduleRafFit(true, false)
      requestAnimationFrame(() => {
        if (!disposed) termRef.current?.scrollToBottom()
      })
    }
    vv?.addEventListener('resize', handleVisualViewportResize)

    const unbindTouch = bindTerminalTouchGestures(el, term, (pos) => {
      setPathMenu(null)
      setContextMenu(pos)
    })

    const onTerminalPasteEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ shellId?: string }>).detail
      const cur = latestRef.current
      if (detail?.shellId && detail.shellId !== cur.shellId) return
      if (!detail?.shellId && (!cur.visible || !cur.focused)) return
      triggerClipboardPaste()
    }
    const handleNativePaste = (ev: ClipboardEvent) => {
      const text = ev.clipboardData?.getData('text/plain') ?? ''
      if (!text) return
      ev.preventDefault()
      ev.stopPropagation()
      pasteTextSafe(text)
    }
    const onExportLogEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; shellId?: string }>).detail
      const cur = latestRef.current
      if (detail?.shellId) {
        if (detail.shellId !== cur.shellId) return
      } else if (detail?.sessionId) {
        if (detail.sessionId !== cur.sessionId || !cur.focused) return
      } else if (!cur.visible || !cur.focused) {
        return
      }
      void exportTerminalLog()
    }
    const onSftpCdTerminal = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; path?: string }>).detail
      const cur = latestRef.current
      if (!detail?.sessionId || !detail.path || detail.sessionId !== cur.sessionId || !cur.visible) return
      if (!cur.focused) {
        const state = useSessionsStore.getState()
        const activeTab = state.tabs.find((t) => t.tabId === state.activeTabId)
        const sameSessionLeaves = activeTab
          ? collectLeafPanes(activeTab.root).filter((l) => l.sessionId === cur.sessionId)
          : []
        if (sameSessionLeaves.length > 1) return
      }

      const idleCheck = inspectIdleShellPrompt(term, inputLineRef.current, passwordPromptRef.current)
      if (!idleCheck.ok) {
        toast.warning(isZhRef.current ? idleCheck.reasonZh : idleCheck.reasonEn)
        return
      }

      const sendCd = (targetPath: string) => {
        const cmd = `cd '${targetPath.replace(/'/g, "'\\''")}'\r`
        // 安全铁律：反向目录同步绝不调用 broadcastIfNeeded，永不群发到广播终端
        sendRawInput(cmd)
        termRef.current?.focus()
      }

      const sessionObj = useSessionsStore.getState().sessionById[cur.sessionId]
      const wslInfo = resolveWslDistroFromSession(sessionObj)
      if (wslInfo.isWsl && (detail.path.startsWith('\\\\') || /^[A-Za-z]:/.test(detail.path))) {
        void convertWslDropPathBridge(detail.path, wslInfo.distro).then((converted) => {
          const stillIdle = inspectIdleShellPrompt(term, inputLineRef.current, passwordPromptRef.current)
          if (!stillIdle.ok) {
            toast.warning(isZhRef.current ? stillIdle.reasonZh : stillIdle.reasonEn)
            return
          }
          sendCd(converted)
        })
        return
      }
      sendCd(detail.path)
    }

    window.addEventListener(TERMINAL_PASTE_EVENT, onTerminalPasteEvent)
    el.addEventListener('paste', handleNativePaste, true)
    window.addEventListener(EXPORT_TERMINAL_LOG_EVENT, onExportLogEvent)
    window.addEventListener(SFTP_CD_TERMINAL_EVENT, onSftpCdTerminal)

    scheduleRafFit(true, false)

    return () => {
      disposed = true
      unbindTouch()
      vv?.removeEventListener('resize', handleVisualViewportResize)
      window.removeEventListener(TERMINAL_PASTE_EVENT, onTerminalPasteEvent)
      window.removeEventListener(EXPORT_TERMINAL_LOG_EVENT, onExportLogEvent)
      window.removeEventListener(SFTP_CD_TERMINAL_EVENT, onSftpCdTerminal)
      if (fitRafIdRef.current) cancelAnimationFrame(fitRafIdRef.current)
      fitRafIdRef.current = 0
      if (remoteResizeTimerRef.current) clearTimeout(remoteResizeTimerRef.current)
      remoteResizeTimerRef.current = null
      if (zoomBadgeTimerRef.current) clearTimeout(zoomBadgeTimerRef.current)
      if (copyToastTimerRef.current) clearTimeout(copyToastTimerRef.current)
      if (hoverHintTimerRef.current) clearTimeout(hoverHintTimerRef.current)
      if (completionTimerRef.current) clearTimeout(completionTimerRef.current)
      el.removeEventListener('wheel', handleWheel)
      el.removeEventListener('paste', handleNativePaste, true)
      observer.disconnect()
      bufferChangeDisposable.dispose()
      pathLinkDisposable.dispose()
      osc7337Disposable.dispose()
      searchResultDisposable.dispose()
      for (const item of cwdMarkersRef.current) {
        try {
          item.marker.dispose()
        } catch {
          // 忽略已释放标记
        }
      }
      cwdMarkersRef.current = []
      onDataDisposable.dispose()
      onResizeDisposable.dispose()
      releaseWebgl(webglPoolKey)
      try {
        term.dispose()
      } catch {
        // 忽略窗口退出或画布提前回收时的底层释放异常
      }
      termRef.current = null
      fitRef.current = null
      searchRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webglPoolKey])

  // Effect B：WebSocket + 自适应 rAF 直写/合批 + 后台标签低频节流 + 切回瞬时 flush
  useEffect(() => {
    const term = termRef.current
    if (!term) return

    let closed = false
    let writeRafId = 0
    let backgroundTimer: ReturnType<typeof setTimeout> | null = null
    let ackFlushTimer: ReturnType<typeof setTimeout> | null = null

    let unregisterHandle = () => {}
    if (shellId) {
      const handle: TerminalHandle = {
        sessionId: latestRef.current.sessionId,
        fit: () => scheduleRafFit(true, false),
        focus: () => termRef.current?.focus(),
        sendInput: sendRawInput,
        clear: () => termRef.current?.clear(),
        openSearch: openSearchOverlay,
        zoomIn,
        zoomOut,
        resetZoom,
        getCwd: () => getCurrentTrackedCwd(latestRef.current.sessionId, shellId) || null,
        getSelection: () => termRef.current?.getSelection() ?? '',
        writeLocal: (text: string) => {
          if (text) termRef.current?.write(text)
        }
      }
      unregisterHandle = registerTerminal(shellId, handle)
      const unregisterIdleProbe = registerTerminalIdleProbe(shellId, () =>
        inspectIdleShellPrompt(termRef.current, inputLineRef.current, passwordPromptRef.current)
      )
      const prevUnregisterHandle = unregisterHandle
      unregisterHandle = () => {
        unregisterIdleProbe()
        prevUnregisterHandle()
      }
      if (term.cols > 0 && term.rows > 0) updateTerminalDimensions(shellId, term.cols, term.rows)
    }

    if (!wsUrl) {
      wsRef.current = null
      setExited(true)
      setExitCode(null)
      setExitReason('子终端已断开，可点击重新打开')
      return () => {
        closed = true
        unregisterHandle()
        if (shellId) clearTerminalDimensions(shellId)
      }
    }

    const isReattach = hasAttachedBeforeRef.current
    const switchedSession = isReattach && prevAttachedSessionIdRef.current !== latestRef.current.sessionId
    highlighterRef.current?.reset()

    let writeQueue: Uint8Array[] = []
    let queueHead = 0
    let queuedBytes = 0
    let pendingAckBytes = 0
    let flowAckActivated = false
    let lastWriteAt = 0
    let burstUntil = 0

    const ensureHighlighter = () => {
      if (highlighterRef.current) return highlighterRef.current
      const curPrefs = latestRef.current.prefs
      const resolved = resolveEffectiveTerminalTheme(curPrefs, hostTerminalThemeId)
      const mergedRules = [
        ...getTempHighlightRules(tempHighlightScope),
        ...curPrefs.terminalHighlightRules
      ]
      const instance = new TerminalSemanticHighlighter(
        resolved.mode,
        mergedRules,
        resolved.terminal
      )
      highlighterRef.current = instance
      return instance
    }

    const sendFlowAck = (bytes: number) => {
      const sock = wsRef.current
      if (!sock || sock.readyState !== WebSocket.OPEN || bytes <= 0) return
      const clamped = Math.min(bytes, 0xffffffff)
      const frame = new Uint8Array(5)
      frame[0] = 0x01
      frame[1] = (clamped >>> 24) & 0xff
      frame[2] = (clamped >>> 16) & 0xff
      frame[3] = (clamped >>> 8) & 0xff
      frame[4] = clamped & 0xff
      sock.send(frame.buffer)
      flowAckActivated = true
    }

    const onChunkParsed = (consumedBytes: number) => {
      if (closed || consumedBytes <= 0) return
      pendingAckBytes += consumedBytes
      if (pendingAckBytes >= ACK_THRESHOLD_BYTES) {
        const toAck = pendingAckBytes
        pendingAckBytes = 0
        if (ackFlushTimer) {
          clearTimeout(ackFlushTimer)
          ackFlushTimer = null
        }
        sendFlowAck(toAck)
      } else if (flowAckActivated && queuedBytes === 0 && !ackFlushTimer) {
        ackFlushTimer = setTimeout(() => {
          ackFlushTimer = null
          if (!closed && pendingAckBytes > 0) {
            const tail = pendingAckBytes
            pendingAckBytes = 0
            sendFlowAck(tail)
          }
        }, 120)
      }
    }

    const commitWrite = (payload: Uint8Array, isBackground: boolean) => {
      lastWriteAt = performance.now()
      if (!isBackground && payload.byteLength <= 512) {
        const tailBytes =
          payload.byteLength > 128 ? payload.subarray(payload.byteLength - 128) : payload
        if (PASSWORD_PROMPT_RE.test(utf8Decoder.decode(tailBytes))) {
          passwordPromptRef.current = true
          inputLineRef.current = ''
          clearGhostSuggestion()
        }
      }

      const writtenBytes = payload.byteLength
      let outputPayload = payload
      if (latestRef.current.prefs.terminalHighlightEnabled !== false) {
        const highlighter = ensureHighlighter()
        if (isBackground) {
          highlighter.feedPassthrough(payload)
        } else {
          outputPayload = highlighter.transform(payload, term.buffer.active.type === 'normal')
        }
      }
      term.write(outputPayload, () => onChunkParsed(writtenBytes))
    }

    const scheduleBackgroundFlush = () => {
      if (closed || backgroundTimer || queueHead >= writeQueue.length) return
      backgroundTimer = setTimeout(() => {
        backgroundTimer = null
        if (!closed) flushWriteQueue(!latestRef.current.visible)
      }, BACKGROUND_THROTTLE_MS)
    }

    const flushWriteQueue = (isBackground: boolean) => {
      if (!isBackground) writeRafId = 0
      if (closed || queueHead >= writeQueue.length) return

      let payload: Uint8Array
      const remainingCount = writeQueue.length - queueHead

      if (queuedBytes <= MAX_FRAME_WRITE_BYTES) {
        if (remainingCount === 1) {
          payload = writeQueue[queueHead]
        } else {
          payload = new Uint8Array(queuedBytes)
          let offset = 0
          for (let i = queueHead; i < writeQueue.length; i += 1) {
            payload.set(writeQueue[i], offset)
            offset += writeQueue[i].byteLength
          }
        }
        writeQueue.length = 0
        queueHead = 0
        queuedBytes = 0
      } else {
        payload = new Uint8Array(MAX_FRAME_WRITE_BYTES)
        let offset = 0
        let remaining = MAX_FRAME_WRITE_BYTES
        while (remaining > 0 && queueHead < writeQueue.length) {
          const head = writeQueue[queueHead]
          if (head.byteLength <= remaining) {
            payload.set(head, offset)
            offset += head.byteLength
            remaining -= head.byteLength
            queueHead += 1
          } else {
            payload.set(head.subarray(0, remaining), offset)
            writeQueue[queueHead] = head.subarray(remaining)
            offset += remaining
            remaining = 0
          }
        }
        queuedBytes -= MAX_FRAME_WRITE_BYTES

        if (queueHead >= writeQueue.length) {
          writeQueue.length = 0
          queueHead = 0
        } else if (queueHead >= 64 && queueHead * 2 >= writeQueue.length) {
          writeQueue = writeQueue.slice(queueHead)
          queueHead = 0
        }

        if (queueHead < writeQueue.length) {
          if (latestRef.current.visible) {
            writeRafId = requestAnimationFrame(() => flushWriteQueue(false))
          } else {
            scheduleBackgroundFlush()
          }
        }
      }

      commitWrite(payload, isBackground)
    }

    flushVisibleRef.current = () => {
      if (closed) return
      if (backgroundTimer) {
        clearTimeout(backgroundTimer)
        backgroundTimer = null
      }
      burstUntil = 0
      if (queueHead < writeQueue.length && !writeRafId) {
        flushWriteQueue(false)
      }
    }

    let activeSock: WebSocket | null = null
    let connectTimer: number | null = null
    let retryTimer: number | null = null
    let openedOnce = false
    let receivedExitCtrl = false
    let retryCount = 0

    const openSocket = () => {
      if (closed) return
      const sock = new WebSocket(wsUrl)
      sock.binaryType = 'arraybuffer'
      activeSock = sock
      wsRef.current = sock

      sock.onopen = () => {
        if (closed || activeSock !== sock) return sock.close()
        openedOnce = true
        retryCount = 0
        hasAttachedBeforeRef.current = true
        prevAttachedSessionIdRef.current = latestRef.current.sessionId
        lastRemoteSizeRef.current = { cols: 0, rows: 0 }
        setExited(false)
        setExitCode(null)
        setExitReason('')
        setAutoReconnectAttempt(0)
        setAutoReconnectCountdown(null)
        setAutoReconnectCancelled(false)

        if (isReattach) {
          const curHost = latestRef.current.hostName || ''
          const label = switchedSession ? `已切换会话 ${curHost}`.trim() : `已重新连接 ${curHost}`.trim()
          term.write(`\r\n\x1b[32m──────── ${label} (${formatNowTime()}) ────────\x1b[0m\r\n`)
        }
        scheduleRafFit(true, true)
        if (shellId) {
          const queuedCmd = useSessionsStore.getState().consumePendingShellCommand(shellId)
          if (queuedCmd) sendRawInput(queuedCmd)
        }
      }

      sock.onmessage = (ev) => {
        if (closed || activeSock !== sock) return
        if (ev.data instanceof ArrayBuffer) {
          const view = new Uint8Array(ev.data)
          if (view.byteLength <= 1 || view[0] !== 0x00) return
          const slice = view.subarray(1)

          if (!latestRef.current.visible) {
            writeQueue.push(slice)
            queuedBytes += slice.byteLength
            if (queuedBytes >= BACKGROUND_MAX_BUFFER_BYTES) {
              if (backgroundTimer) {
                clearTimeout(backgroundTimer)
                backgroundTimer = null
              }
              flushWriteQueue(true)
            } else {
              scheduleBackgroundFlush()
            }
            return
          }

          const now = performance.now()
          const queueIdle = queueHead >= writeQueue.length && !writeRafId
          const canDirectWrite =
            queueIdle &&
            now >= burstUntil &&
            (slice.byteLength <= MICRO_DIRECT_WRITE_MAX_BYTES ||
              (slice.byteLength <= FAST_DIRECT_WRITE_MAX_BYTES &&
                now - lastWriteAt > FAST_DIRECT_WRITE_IDLE_MS))

          if (canDirectWrite) return commitWrite(slice, false)

          if (slice.byteLength > FAST_DIRECT_WRITE_MAX_BYTES || !queueIdle) {
            burstUntil = now + BURST_WINDOW_MS
          }
          writeQueue.push(slice)
          queuedBytes += slice.byteLength
          if (!writeRafId) writeRafId = requestAnimationFrame(() => flushWriteQueue(false))
          return
        }

        if (typeof ev.data === 'string') {
          try {
            const ctrl = JSON.parse(ev.data) as { type: string; code?: number; reason?: string }
            if (ctrl.type === 'exit') {
              receivedExitCtrl = true
              setExited(true)
              setExitCode(typeof ctrl.code === 'number' ? ctrl.code : null)
              const reason = ctrl.reason || `终端已退出（代码 ${ctrl.code ?? 0}）`
              setExitReason(reason)
              term.writeln(`\r\n\x1b[33m[${reason}]\x1b[0m`)
            }
          } catch {
            // 忽略非 JSON 控制消息
          }
        }
      }

      sock.onclose = () => {
        if (closed || activeSock !== sock) return
        if (wsRef.current === sock) wsRef.current = null
        const sessionStillLive = latestRef.current.sessionStatus === 'connected'
        if (!receivedExitCtrl && ((!openedOnce && retryCount < 2) || (sessionStillLive && retryCount < 2))) {
          retryCount += 1
          retryTimer = window.setTimeout(() => {
            retryTimer = null
            if (!closed) openSocket()
          }, 200 * retryCount)
          return
        }
        setExited(true)
        setExitReason((prev) => prev || '连接已断开')
      }
    }

    connectTimer = window.setTimeout(() => {
      connectTimer = null
      openSocket()
    }, 0)

    return () => {
      closed = true
      flushVisibleRef.current = null
      if (connectTimer !== null) window.clearTimeout(connectTimer)
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      if (writeRafId) cancelAnimationFrame(writeRafId)
      if (backgroundTimer) clearTimeout(backgroundTimer)
      if (ackFlushTimer) clearTimeout(ackFlushTimer)
      writeQueue.length = 0
      queueHead = 0
      queuedBytes = 0
      unregisterHandle()
      if (shellId) clearTerminalDimensions(shellId)
      if (activeSock) {
        activeSock.onopen = null
        activeSock.onmessage = null
        activeSock.onclose = null
        activeSock.close()
        if (wsRef.current === activeSock) wsRef.current = null
        activeSock = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shellId, wsUrl])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    if (visible) {
      flushVisibleRef.current?.()
      acquireWebgl(webglPoolKey, term)
      setWebglVisible(webglPoolKey, true)
      const id = requestAnimationFrame(() => {
        performFit(true, false)
        if (latestRef.current.focused && !isEditableElementActive()) termRef.current?.focus()
      })
      return () => cancelAnimationFrame(id)
    }
    setWebglVisible(webglPoolKey, false)
    clearGhostSuggestion()
    setContextMenu(null)
    setPathMenu(null)
    setSelectionBar(null)
  }, [visible, webglPoolKey, performFit, clearGhostSuggestion])

  useEffect(() => {
    if (!visible || !focused) return
    const id = requestAnimationFrame(() => {
      if (!isEditableElementActive()) termRef.current?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [visible, focused])

  // 随 shell:cwd 变化用 term.registerMarker(0) 记录最多 200 条行级历史目录锚点，
  // 供回滚后 Ctrl/Cmd 点击压缩包名精准还原该行输出时对应的绝对路径。
  useEffect(() => {
    const term = termRef.current
    if (!term || !trackedCwd || !trackedCwd.startsWith('/') || isLocalSession) return
    const list = cwdMarkersRef.current
    const tail = list[list.length - 1]
    const curAbsLine = term.buffer.active.baseY + term.buffer.active.cursorY
    if (tail && !tail.marker.isDisposed && tail.cwd === trackedCwd && tail.marker.line === curAbsLine) {
      return
    }
    const marker = term.registerMarker(0)
    if (!marker) return
    list.push({ marker, cwd: trackedCwd })
    while (list.length > MAX_CWD_MARKERS) {
      const oldest = list.shift()
      try {
        oldest?.marker.dispose()
      } catch {
        // 忽略已释放标记
      }
    }
  }, [trackedCwd, isLocalSession])

  // 订阅当前主机/会话的临时关键词高亮变更，即时更新高亮器并触发视口重绘提示
  useEffect(() => {
    return subscribeTempHighlights((changedScope) => {
      if (changedScope !== tempHighlightScope) return
      setTempHighlightVersion((v) => v + 1)
    })
  }, [tempHighlightScope])

  useEffect(() => {
    const resolvedTheme = resolveEffectiveTerminalTheme(prefs, hostTerminalThemeId)
    const tempRules = getTempHighlightRules(tempHighlightScope)
    const mergedRules = tempRules.length > 0 ? [...tempRules, ...prefs.terminalHighlightRules] : prefs.terminalHighlightRules
    if (!highlighterRef.current) {
      highlighterRef.current = new TerminalSemanticHighlighter(
        resolvedTheme.mode,
        mergedRules,
        resolvedTheme.terminal
      )
    } else {
      highlighterRef.current.updateConfig(
        resolvedTheme.mode,
        mergedRules,
        resolvedTheme.terminal
      )
      if (prefs.terminalHighlightEnabled === false) highlighterRef.current.reset()
    }
    const term = termRef.current
    if (!term) return
    applyTerminalDisplayOptions(term, prefs, resolvedTheme.terminal, zoomFontSizeRef.current)
    // 临时高亮规则新增/变更时，利用 SearchAddon 对当前视口已有文本即时高亮命中（0 xterm 补丁）
    if (tempHighlightVersion > 0 && tempRules.length > 0 && searchRef.current) {
      const latestRule = tempRules[tempRules.length - 1]
      if (latestRule?.pattern) {
        try {
          searchRef.current.findPrevious(latestRule.pattern, {
            regex: true,
            caseSensitive: false,
            incremental: false,
            decorations: {
              matchBackground: '#854d0e',
              matchBorder: '#eab308',
              matchOverviewRuler: '#eab308',
              activeMatchBackground: '#a16207',
              activeMatchBorder: '#facc15',
              activeMatchColorOverviewRuler: '#facc15'
            }
          })
        } catch {
          // 忽略无效正则
        }
      }
    } else if (tempHighlightVersion > 0 && tempRules.length === 0 && !searchOpen) {
      searchRef.current?.clearDecorations()
    }
    if (prefs.terminalInlineGhost === false) clearGhostSuggestion()
    performFit(true, false)
  }, [prefs, hostTerminalThemeId, tempHighlightScope, tempHighlightVersion, searchOpen, performFit, clearGhostSuggestion])

  const isRestoredPlaceholder = useSessionsStore((s) => {
    const sess = s.sessionById[sessionId]
    return Boolean(sess && sess.status === 'disconnected' && sess.error === '__restored_placeholder__')
  })
  const isPendingPlaceholder = isPendingSessionId(sessionId)
  const isInitialConnecting = sessionStatus === 'connecting' && !wsUrl
  const isPendingFailed = isPendingPlaceholder && sessionStatus === 'error'
  const pendingErrorText = useSessionsStore((s) =>
    isPendingFailed ? s.sessionById[sessionId]?.error || '' : ''
  )
  const isSessionDisconnected = sessionStatus === 'disconnected' || sessionStatus === 'error'
  const isShellMissingOrExited = !isSessionDisconnected && !isInitialConnecting && (exited || !wsUrl)
  const showDisconnectBanner = !isInitialConnecting && (isSessionDisconnected || exited || !wsUrl)

  useEffect(() => {
    // 本地终端、重启恢复占位态与握手失败占位态绝不自动抢跑重连
    if (!isSessionDisconnected || !isPrimaryReconnectPane || isLocalSession || isRestoredPlaceholder || isPendingFailed) {
      setAutoReconnectCountdown(null)
      if (sessionStatus === 'connected') {
        setAutoReconnectAttempt(0)
        setAutoReconnectCancelled(false)
      }
      return
    }
    if (!prefs.autoReconnect || autoReconnectCancelled || reconnecting) {
      return setAutoReconnectCountdown(null)
    }

    // 监听本机网络恢复或窗口切回前台，无需等待长退避倒计时直接唤醒重连
    const wakeReconnectNow = () => {
      if (reconnectingRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setAutoReconnectCountdown(null)
      setAutoReconnectAttempt((n) => (n >= AUTO_RECONNECT_DELAYS.length ? 0 : n + 1))
      void triggerReconnect()
    }
    window.addEventListener('online', wakeReconnectNow)

    if (autoReconnectAttempt >= AUTO_RECONNECT_DELAYS.length) {
      setAutoReconnectCountdown(null)
      const onVisibilityResume = () => {
        if (document.visibilityState === 'visible') wakeReconnectNow()
      }
      document.addEventListener('visibilitychange', onVisibilityResume)
      return () => {
        window.removeEventListener('online', wakeReconnectNow)
        document.removeEventListener('visibilitychange', onVisibilityResume)
      }
    }

    let remaining: number = AUTO_RECONNECT_DELAYS[autoReconnectAttempt]
    setAutoReconnectCountdown(remaining)
    const timer = setInterval(() => {
      remaining -= 1
      if (remaining <= 0) {
        clearInterval(timer)
        setAutoReconnectCountdown(null)
        setAutoReconnectAttempt((n) => n + 1)
        void triggerReconnect()
      } else {
        setAutoReconnectCountdown(remaining)
      }
    }, 1000)
    return () => {
      clearInterval(timer)
      window.removeEventListener('online', wakeReconnectNow)
    }
  }, [
    isSessionDisconnected,
    isPrimaryReconnectPane,
    sessionStatus,
    prefs.autoReconnect,
    isRestoredPlaceholder,
    isPendingFailed,
    isLocalSession,
    autoReconnectCancelled,
    autoReconnectAttempt,
    reconnecting,
    triggerReconnect
  ])

  useEffect(() => {
    if (!contextMenu && !pathMenu && !selectionBar) return
    const closeAll = () => {
      setContextMenu(null)
      setPathMenu(null)
      setSelectionBar(null)
    }
    const onKeyDown = () => setSelectionBar(null)
    const onEscape = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') closeAll()
    }
    window.addEventListener('mousedown', closeAll)
    window.addEventListener('keydown', onEscape)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', closeAll)
    return () => {
      window.removeEventListener('mousedown', closeAll)
      window.removeEventListener('keydown', onEscape)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', closeAll)
    }
  }, [contextMenu, pathMenu, selectionBar])

  const handleMouseUp = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      const term = termRef.current
      if (!term || !term.hasSelection()) return setSelectionBar(null)
      const sel = term.getSelection()
      if (!sel || !sel.trim()) return setSelectionBar(null)

      if (latestRef.current.prefs.copyOnSelect) {
        void copyTextCrossPlatform(sel).then((ok) => {
          if (ok) showQuickBadge('已复制')
        })
      }
      const wrapper = wrapperRef.current
      if (!wrapper) return
      const rect = wrapper.getBoundingClientRect()
      const isPath = looksLikeSelectionPath(sel)
      const pillW = isPath ? 286 : 196
      const mouseY = e.clientY - rect.top
      const rawX = e.clientX - rect.left - pillW / 2
      setSelectionBar({
        x: Math.max(10, Math.min(rawX, Math.max(10, rect.width - pillW - 10))),
        y: rect.height - mouseY >= 44 ? Math.min(rect.height - 34, mouseY + 14) : Math.max(8, mouseY - 40),
        text: sel,
        isPath
      })
    },
    [showQuickBadge]
  )

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault()
      setPathMenu(null)
      setSelectionBar(null)
      const mode = latestRef.current.prefs.rightClickAction
      if (mode === 'paste') return triggerClipboardPaste()
      if (mode === 'smart' && !e.shiftKey) {
        if (termRef.current?.hasSelection()) triggerCopySelection(true)
        else triggerClipboardPaste()
        return
      }
      setContextMenu(clampMenuPosition(e.clientX, e.clientY, 216, 408))
    },
    [triggerClipboardPaste, triggerCopySelection]
  )

  const triggerAskAi = useCallback((rawText: string) => {
    const cleaned = rawText.replace(/\r\n/g, '\n')
    if (!cleaned.trim()) return
    const lines = cleaned.split('\n')
    const truncated = lines.length > MAX_ASK_AI_LINES
    const text = truncated ? lines.slice(-MAX_ASK_AI_LINES).join('\n') : cleaned
    const { sessionId: curSessionId, shellId: curShellId, hostName: curHost } = latestRef.current
    window.dispatchEvent(
      new CustomEvent(ASK_AI_EVENT, {
        detail: { text, sessionId: curSessionId, hostName: curHost || '', cwd: getCurrentTrackedCwd(curSessionId, curShellId) }
      })
    )
    if (truncated) toast.info(`已截取选区末尾 ${MAX_ASK_AI_LINES} 行发送给 AI 助手`)
  }, [])

  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!dropHint) setDropHint(true)
    },
    [dropHint]
  )

  const handleDragLeave = useCallback(() => {
    if (dropHint) setDropHint(false)
  }, [dropHint])

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)) return
      e.preventDefault()
      setDropHint(false)
      let remotePath = ''
      const rawJson = e.dataTransfer.getData(ARCSSH_REMOTE_DRAG_MIME)
      if (rawJson) {
        try {
          remotePath = (JSON.parse(rawJson) as RemoteDragPayload).path || ''
        } catch {
          remotePath = ''
        }
      }
      if (!remotePath) remotePath = e.dataTransfer.getData('text/plain') || ''
      if (!remotePath) return

      const insertQuotedPath = (targetPath: string) => {
        const snippet = `${quoteShellPath(targetPath)} `
        sendRawInput(snippet)
        broadcastIfNeeded(snippet)
        termRef.current?.focus()
      }

      const curSid = latestRef.current.sessionId
      const sessionObj = useSessionsStore.getState().sessionById[curSid]
      const wslInfo = resolveWslDistroFromSession(sessionObj)
      if (wslInfo.isWsl) {
        void convertWslDropPathBridge(remotePath, wslInfo.distro).then(insertQuotedPath)
        return
      }
      insertQuotedPath(remotePath)
    },
    [broadcastIfNeeded, sendRawInput]
  )

  const runSplitFromMenu = useCallback(async (direction: 'horizontal' | 'vertical') => {
    setContextMenu(null)
    const curPaneId = latestRef.current.paneId
    const tabId = resolveTabIdForPane(curPaneId)
    if (!tabId || !curPaneId) return toast.warning('当前窗格暂不支持分屏')
    try {
      const term = termRef.current
      await useSessionsStore.getState().splitPane(tabId, curPaneId, direction, { cols: term?.cols, rows: term?.rows })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const runSyncSftpCwd = useCallback(async () => {
    setContextMenu(null)
    const curShellId = latestRef.current.shellId
    const key = curShellId ? makeShellCwdKey(sessionId, curShellId) : ''
    let cwd = key ? useTelemetryStore.getState().cwdByShell[key] || '' : ''
    if (!cwd && curShellId) {
      try {
        cwd = await backendApi.getShellCwd(sessionId, curShellId)
      } catch {
        cwd = ''
      }
    }
    if (!cwd) cwd = useSessionsStore.getState().sessionById[sessionId]?.initialCwd || '/'
    dispatchSftpReveal(sessionId, cwd, false)
    navigateSftpToDir(sessionId, cwd)
    showQuickBadge('已同步目录')
  }, [sessionId, showQuickBadge])

  const runDuplicateSession = useCallback(async () => {
    setContextMenu(null)
    try {
      const term = termRef.current
      await useSessionsStore.getState().duplicateSession(sessionId, term?.cols, term?.rows)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [sessionId])

  const handleLocatePathInSftp = useCallback(
    async (remotePath: string) => {
      setPathMenu(null)
      dispatchSftpReveal(sessionId, remotePath, false)
      let targetDir = parentDirOf(remotePath)
      try {
        const stat = await backendApi.sftpStat(sessionId, remotePath)
        if (stat.isDir) targetDir = remotePath
      } catch {
        // 按父目录定位
      }
      navigateSftpToDir(sessionId, targetDir)
      showQuickBadge('已定位左侧')
    },
    [sessionId, showQuickBadge]
  )

  const contextMenuEntries = contextMenu
    ? buildTerminalContextMenuEntries({
        bindings: resolvedBindings,
        hasSelection: Boolean(termRef.current?.hasSelection()),
        onCopy: () => {
          triggerCopySelection(false)
          setContextMenu(null)
          termRef.current?.focus()
        },
        onAskAi: () => {
          const sel = termRef.current?.getSelection() ?? ''
          setContextMenu(null)
          if (sel.trim()) triggerAskAi(sel)
        },
        onPaste: () => {
          setContextMenu(null)
          triggerClipboardPaste()
        },
        onSelectAll: () => {
          termRef.current?.selectAll()
          setContextMenu(null)
          termRef.current?.focus()
        },
        onClear: () => {
          termRef.current?.clear()
          setContextMenu(null)
          termRef.current?.focus()
        },
        onSearch: () => {
          setContextMenu(null)
          openSearchOverlay()
        },
        onExportLog: () => {
          setContextMenu(null)
          void exportTerminalLog()
        },
        onSplitRight: () => void runSplitFromMenu('horizontal'),
        onSplitDown: () => void runSplitFromMenu('vertical'),
        onOpenSnippets: () => {
          setContextMenu(null)
          window.dispatchEvent(new CustomEvent(OPEN_SNIPPETS_EVENT, { detail: { sessionId, shellId, forceOpen: true } }))
        },
        onSyncSftp: () => void runSyncSftpCwd(),
        onReconnect: () => {
          setContextMenu(null)
          void triggerReconnect()
        },
        onDuplicate: () => void runDuplicateSession()
      })
    : []

  const pathMenuEntries = pathMenu
    ? buildTerminalPathMenuEntries({
        onLocate: () => void handleLocatePathInSftp(pathMenu.path),
        onEdit: () => {
          const remotePath = pathMenu.path
          setPathMenu(null)
          useUiStore.getState().openFileEditor(sessionId, remotePath, remotePath.split('/').filter(Boolean).pop())
        },
        onCopyPath: () => {
          const target = pathMenu.path
          setPathMenu(null)
          void copyTextCrossPlatform(target).then((ok) => {
            if (ok) showQuickBadge('已复制路径')
          })
        }
      })
    : []

  return (
    <div
      ref={wrapperRef}
      data-menu-open={searchOpen || contextMenu || pathMenu ? 'true' : undefined}
      className={cn('relative flex h-full w-full flex-col overflow-hidden bg-terminal', dropHint && 'ring-2 ring-inset ring-primary/80')}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onMouseUp={handleMouseUp}
      onContextMenu={handleContextMenu}
    >
      {showDisconnectBanner && (
        <TerminalDisconnectBanner
          isSessionDisconnected={isSessionDisconnected}
          isPrimaryReconnectPane={isPrimaryReconnectPane}
          isShellMissingOrExited={isShellMissingOrExited}
          reconnecting={reconnecting}
          autoReconnectCountdown={autoReconnectCountdown}
          exitReason={
            isRestoredPlaceholder
              ? '已恢复上次会话拓扑（按 Enter 或点击右侧按钮按需连上）'
              : isPendingFailed && pendingErrorText
                ? pendingErrorText
                : isLocalSession && !wsUrl
                  ? '本地终端已退出（按 Enter 或点击重新打开）'
                  : exitReason
          }
          exitCode={exitCode}
          hasReopen={Boolean(onReopen)}
          onCancelAutoReconnect={() => {
            setAutoReconnectCancelled(true)
            setAutoReconnectCountdown(null)
          }}
          onReopen={() => void onReopen?.()}
          onReconnect={() => void triggerReconnect()}
        />
      )}

      <div className="relative min-h-0 flex-1 bg-terminal px-2.5 py-2 sm:px-4 sm:py-3">
        {dropHint && (
          <div className="pointer-events-none absolute right-3 top-2 z-20 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface-3 px-2.5 py-1 text-sm font-medium text-foreground shadow-[var(--shadow-popover)]">
            <FileUp className="size-3.5 text-muted-foreground" />
            <span>释放以插入远端路径</span>
          </div>
        )}

        {searchOpen && (
          <TerminalSearchOverlay
            inputRef={searchInputRef}
            query={searchQuery}
            caseSensitive={searchCaseSensitive}
            wholeWord={searchWholeWord}
            regex={searchRegex}
            stats={searchStats}
            onQueryChange={setSearchQuery}
            onToggleCase={() => setSearchCaseSensitive((v) => !v)}
            onToggleWholeWord={() => setSearchWholeWord((v) => !v)}
            onToggleRegex={() => setSearchRegex((v) => !v)}
            onRunSearch={(dir) => runSearch(dir)}
            onClose={closeSearchOverlay}
          />
        )}

        {zoomBadge && (
          <div className="pointer-events-none absolute left-1/2 top-3 z-20 -translate-x-1/2 rounded-lg border border-line bg-surface-3 px-2.5 py-1 font-mono text-sm font-medium text-foreground shadow-[var(--shadow-popover)]">
            {zoomBadge}
          </div>
        )}

        {copyBadge && (
          <div className="pointer-events-none absolute bottom-2 right-3 z-20 inline-flex items-center gap-1 rounded-md border border-line bg-surface-3 px-2 py-0.5 text-xs font-medium text-success shadow-[var(--shadow-popover)]">
            <Check className="size-3" />
            <span>{copyBadge}</span>
          </div>
        )}

        {linkHoverHint && !copyBadge && (
          <div className="pointer-events-none absolute bottom-2 right-3 z-20 rounded-md border border-line bg-surface-3 px-2 py-0.5 text-xs text-muted-foreground shadow-[var(--shadow-popover)]">
            {linkHoverHint}
          </div>
        )}

        {isInitialConnecting && (
          <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-terminal">
            <Loader2 className="size-5 animate-spin text-brand" />
            <span className="max-w-[72%] truncate text-sm font-medium text-foreground">
              {hostName || '正在建立连接'}
            </span>
            <span className="text-xs text-muted-foreground">正在连接...</span>
          </div>
        )}

        <div
          ref={containerRef}
          data-pane-id={paneId}
          data-shell-id={shellId}
          data-broadcast={inBroadcast ? 'true' : undefined}
          className="arc-terminal-touch h-full w-full overflow-hidden bg-terminal"
        />
      </div>

      {selectionBar && visible && !contextMenu && !pathMenu && (
        <TerminalSelectionBar
          x={selectionBar.x}
          y={selectionBar.y}
          isPath={selectionBar.isPath}
          onCopy={() => {
            const target = selectionBar.text
            setSelectionBar(null)
            void copyTextCrossPlatform(target).then((ok) => {
              if (ok) showQuickBadge('已复制')
            })
            termRef.current?.focus()
          }}
          onLocatePath={() => {
            const resolved = resolveTerminalPath(selectionBar.text, sessionId, shellId)
            setSelectionBar(null)
            if (resolved) {
              const isFile = looksLikeRemoteFile(resolved)
              dispatchSftpReveal(sessionId, resolved, false)
              showQuickBadge(isFile ? '已在左侧定位文件' : '已在左侧定位目录')
            }
            termRef.current?.focus()
          }}
          onAskAi={() => {
            const target = selectionBar.text
            setSelectionBar(null)
            triggerAskAi(target)
          }}
          onSearch={() => {
            const q = selectionBar.text.replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
            setSelectionBar(null)
            if (q) {
              setSearchQuery(q)
              openSearchOverlay()
            }
          }}
        />
      )}

      {inlineGhost && visible && prefs.terminalInlineGhost !== false && (
        <div
          className="pointer-events-none absolute z-10 flex items-center gap-1.5 whitespace-pre select-none overflow-hidden"
          style={{
            left: `${inlineGhost.left}px`,
            top: `${inlineGhost.top}px`,
            height: `${inlineGhost.lineHeightPx}px`,
            lineHeight: `${inlineGhost.lineHeightPx}px`,
            fontSize: `${inlineGhost.fontSize}px`,
            fontFamily: inlineGhost.fontFamily,
            maxWidth: `calc(100% - ${inlineGhost.left + 12}px)`
          }}
        >
          <span className="truncate text-subtle-foreground">{inlineGhost.suffix}</span>
          <span className="shrink-0 rounded-sm bg-surface-3 px-1 font-sans text-xs leading-tight text-muted-foreground">
            →
          </span>
        </div>
      )}

      {contextMenu && <TerminalPopupMenu x={contextMenu.x} y={contextMenu.y} entries={contextMenuEntries} />}
      {pathMenu && (
        <TerminalPopupMenu x={pathMenu.x} y={pathMenu.y} header={pathMenu.path} entries={pathMenuEntries} />
      )}

      {visible && completionState && completionState.items.length > 0 && (
        <Suspense fallback={null}>
          <LazyCompletionPopup
            visible
            items={completionState.items}
            selectedIndex={completionState.selectedIndex}
            position={completionState.position}
            onSelectIndex={(idx) =>
              setCompletionState((prev) => (prev ? { ...prev, selectedIndex: idx } : prev))
            }
            onCommitItem={commitCompletionItem}
            onDismiss={closeCompletionPopup}
          />
        </Suspense>
      )}

      {shellId && (
        <div className="pointer-events-none absolute inset-x-0 bottom-1 z-20">
          <Suspense fallback={null}>
            <LazyInbandTransferBar sessionId={sessionId} shellId={shellId} />
          </Suspense>
        </div>
      )}

      {compatDialog && (
        <Suspense fallback={null}>
          <LazyInputCompatDialog
            open
            rawText={compatDialog.rawText}
            fixedText={compatDialog.fixedText}
            issues={compatDialog.issues}
            onUseAscii={() => {
              const { fixedText, mode } = compatDialog
              setCompatDialog(null)
              if (mode === 'paste') {
                deliverPastePayload(fixedText)
              } else {
                sendRawInput(fixedText)
                broadcastIfNeeded(fixedText)
                if (!passwordPromptRef.current && inputLineRef.current.length < 512) {
                  inputLineRef.current += fixedText
                }
                termRef.current?.focus()
              }
            }}
            onKeepOriginal={() => {
              const { rawText, mode } = compatDialog
              setCompatDialog(null)
              if (mode === 'paste') {
                deliverPastePayload(rawText)
              } else {
                sendRawInput(rawText)
                broadcastIfNeeded(rawText)
                if (!passwordPromptRef.current && inputLineRef.current.length < 512) {
                  inputLineRef.current += rawText
                }
                termRef.current?.focus()
              }
            }}
            onCancel={() => {
              setCompatDialog(null)
              termRef.current?.focus()
            }}
          />
        </Suspense>
      )}
    </div>
  )
})
