import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { toast } from 'sonner'
import {
  BookMarked,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  ClipboardPaste,
  Columns2,
  CopyPlus,
  Download,
  Eraser,
  FileCode2,
  FileUp,
  FolderSync,
  PlugZap,
  RotateCcw,
  Rows2,
  Search,
  SquareCheckBig,
  X
} from '@/components/icons'
import { Terminal, type ILink, type ILinkProvider, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { backendApi, isWailsRuntime } from '@/api/backend'
import { recordCommand, suggestPrefix } from '@/lib/commandHistory'
import {
  findMatchedShortcut,
  formatShortcutDisplay,
  resolveKeybindings,
  shouldPassKeyToTerminal
} from '@/lib/keybindings'
import {
  copyTextCrossPlatform,
  isMacOS,
  modKeyLabel,
  triggerHapticTick
} from '@/lib/platform'
import {
  ARCSSH_REMOTE_DRAG_MIME,
  quoteShellPath,
  type RemoteDragPayload
} from '@/lib/remoteDrag'
import { TerminalSemanticHighlighter } from '@/lib/terminalHighlighter'
import { registerTerminal, type TerminalHandle } from '@/lib/terminalRegistry'
import { resolveEffectiveTerminalTheme } from '@/lib/themes'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import type {
  SessionStatus,
  ShellInfo,
  TerminalFontWeight,
  TerminalHighlightRule
} from '@/types/arcssh'
import {
  consumeStickyModifiers,
  TERMINAL_PASTE_EVENT
} from '@/components/terminal/MobileKeyBar'
import {
  acquireWebgl,
  releaseWebgl,
  setVisible as setWebglVisible
} from '@/components/terminal/webglPool'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

// ============================================================================
// 常量与轻量模块级终端尺寸注册表（供底部状态条零开销读取 cols×rows）
// ============================================================================

export const OPEN_SNIPPETS_EVENT = 'arcssh:open-snippets'
export const EXPORT_TERMINAL_LOG_EVENT = 'arcssh:export-terminal-log'
export const SFTP_REVEAL_EVENT = 'arcssh:sftp-reveal'
export const SFTP_CD_TERMINAL_EVENT = 'arcssh:sftp-cd-terminal'
export const ASK_AI_EVENT = 'arcssh:ask-ai'

const MAX_ASK_AI_LINES = 200
const EMPTY_HIGHLIGHT_RULES: readonly TerminalHighlightRule[] = []

const DEFAULT_TERMINAL_FONT_FAMILY =
  "'JetBrains Mono', 'Cascadia Code', 'Cascadia Mono', 'Fira Code', 'Sarasa Mono SC', 'SF Mono', Menlo, Consolas, monospace"
const LEGACY_DEFAULT_FONT_FAMILY = "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace"
const TERMINAL_WORD_SEPARATOR = " ()[]{}'\"`,;<>"

const MAX_FRAME_WRITE_BYTES = 256 * 1024 // 单 rAF 帧写入上限 256 KiB
const FAST_DIRECT_WRITE_MAX_BYTES = 4096 // 低频直写最大小包 4 KiB
const FAST_DIRECT_WRITE_IDLE_MS = 12 // 距上次写入超过 12ms 时 0ms 直写消除 VSync 等待
const ACK_THRESHOLD_BYTES = 64 * 1024 // 每消费满 64 KiB 回发二进制流控 ACK
const PASTE_CHUNK_BYTES = 16 * 1024 // 大粘贴分片大小 16 KiB
const REMOTE_RESIZE_DEBOUNCE_MS = 70 // 远端 WindowChange 尾端防抖
const MIN_FONT_SIZE = 10
const MAX_FONT_SIZE = 28
const AUTO_RECONNECT_DELAYS = [3, 6, 12] as const

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

const PASSWORD_PROMPT_RE =
  /(?:^|\n|\r)\s*(?:\[sudo\]\s*)?(?:enter\s+)?(?:password|passphrase|pin|passcode|otp|verification\s+code|secret|私钥口令|密码|验证码)[^:\n]{0,40}:\s*$/i

const REMOTE_PATH_RE =
  /(?<![A-Za-z0-9_.:/-])((?:\/(?:(?:etc|var|opt|home|usr|root|app|srv|tmp|data|mnt|proc|sys|run|boot|lib|lib64|bin|sbin|dev|media|snap|www)(?:\/[A-Za-z0-9._@+-]+)*|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._@+-]+)|~\/[A-Za-z0-9._@+/-]+|\.\.?\/[A-Za-z0-9._@+/-]+|[A-Za-z0-9._@+-]+\.(?:sh|bash|zsh|conf|cfg|ini|cnf|ya?ml|json|toml|env|log|out|txt|md|py|jsx?|tsx?|go|rs|java|kt|sql|xml|html|css|scss|vue|php|rb|service|timer|socket|properties|pem|key|pub|crt|csv|bak|tar|gz|tgz|zip|xz|bz2))(?::\d+(?::\d+)?)?)(?![A-Za-z0-9._@+/-])/g

const FILE_EXT_RE =
  /\.(?:sh|bash|zsh|conf|cfg|ini|cnf|ya?ml|json|toml|env|log|out|txt|md|py|jsx?|tsx?|go|rs|java|kt|c|h|cpp|hpp|sql|xml|html|css|scss|vue|php|rb|service|timer|socket|properties|pem|key|pub|crt|csv|lock|pid|bak|tar|gz|tgz|zip|xz|bz2|7z)$/i

const KNOWN_PLAIN_FILENAMES = new Set([
  'Dockerfile',
  'Makefile',
  'README',
  'hosts',
  'fstab',
  'crontab',
  'sshd_config',
  'authorized_keys',
  'known_hosts'
])

const NON_PATH_SHELL_WORDS = new Set([
  'cd', 'ls', 'll', 'la', 'pwd', 'cat', 'less', 'more', 'head', 'tail',
  'grep', 'find', 'awk', 'sed', 'vim', 'vi', 'nano', 'sudo', 'su',
  'rm', 'cp', 'mv', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown',
  'ps', 'top', 'htop', 'df', 'du', 'free', 'kill', 'pkill', 'echo',
  'export', 'env', 'clear', 'exit', 'logout', 'history', 'which',
  'systemctl', 'journalctl', 'docker', 'kubectl', 'git', 'curl', 'wget',
  'ssh', 'scp', 'tar', 'gzip', 'unzip', 'ping', 'netstat', 'ss', 'ip',
  'true', 'false', 'null', 'root', 'localhost', 'from', 'Last', 'login'
])

const VALID_FONT_WEIGHTS = new Set<TerminalFontWeight>([
  'normal',
  'bold',
  '100',
  '200',
  '300',
  '400',
  '500',
  '600',
  '700',
  '800',
  '900'
])

function resolveTerminalFontFamily(configured?: string): string {
  const trimmed = configured?.trim()
  if (!trimmed || trimmed === LEGACY_DEFAULT_FONT_FAMILY) {
    return DEFAULT_TERMINAL_FONT_FAMILY
  }
  // 规范化逗号分隔的多字体回退栈：为含空格字体名补引号并确保末尾存在等宽回退
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      if (
        (p.startsWith("'") && p.endsWith("'")) ||
        (p.startsWith('"') && p.endsWith('"')) ||
        !/\s/.test(p)
      ) {
        return p
      }
      return `'${p.replace(/'/g, "\\'")}'`
    })
  if (parts.length === 0) return DEFAULT_TERMINAL_FONT_FAMILY
  const hasGenericMono = parts.some((p) => p.toLowerCase() === 'monospace')
  return hasGenericMono ? parts.join(', ') : `${parts.join(', ')}, monospace`
}

function resolveTerminalLineHeight(configured?: number): number {
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    if (configured >= 1.0 && configured <= 2.0) {
      return Number(configured.toFixed(2))
    }
    return Math.max(1.0, Math.min(2.0, Number(configured.toFixed(2))))
  }
  return 1.25
}

function resolveTerminalFontWeight(
  configured: TerminalFontWeight | string | undefined,
  fallback: TerminalFontWeight
): TerminalFontWeight {
  if (configured && VALID_FONT_WEIGHTS.has(configured as TerminalFontWeight)) {
    return configured as TerminalFontWeight
  }
  return fallback
}

function resolveTerminalLetterSpacing(configured?: number): number {
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    return Math.max(-2, Math.min(6, Math.round(configured)))
  }
  return 0
}

function stripPathDecorations(raw: string): string {
  let s = raw.trim()
  // 去掉外层成对引号或括号
  while (
    s.length >= 2 &&
    ((s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith('`') && s.endsWith('`')) ||
      (s.startsWith('(') && s.endsWith(')')) ||
      (s.startsWith('[') && s.endsWith(']')))
  ) {
    s = s.slice(1, -1).trim()
  }
  // 去除末尾误带标点与 :行号:列号 后缀（如 /etc/nginx/nginx.conf:42:10）
  s = s.replace(/[;,]+$/, '')
  s = s.replace(/:\d+(?::\d+)?$/, '')
  return s
}

function normalizePosixPath(input: string): string {
  const parts = input.split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (stack.length > 0) stack.pop()
    } else {
      stack.push(part)
    }
  }
  return `/${stack.join('/')}`
}

function inferHomeDir(sessionId: string, cwd: string): string {
  if (cwd === '/root' || cwd.startsWith('/root/')) return '/root'
  const homeMatch = cwd.match(/^(\/home\/[^/]+)(?:\/|$)/)
  if (homeMatch) return homeMatch[1]
  const sess = useSessionsStore.getState().sessionById[sessionId]
  if (sess?.initialCwd && sess.initialCwd !== '/' && sess.initialCwd.startsWith('/')) {
    if (sess.initialCwd === '/root' || sess.initialCwd.startsWith('/root/')) return '/root'
    const initHome = sess.initialCwd.match(/^(\/home\/[^/]+)(?:\/|$)/)
    if (initHome) return initHome[1]
  }
  if (sess?.username === 'root') return '/root'
  if (sess?.username) return `/home/${sess.username}`
  return '/'
}

function withSeamlessRulerTheme(theme: ITheme): ITheme {
  return {
    ...theme,
    overviewRulerBorder: theme.background || '#101114'
  }
}

function getCurrentTrackedCwd(sessionId: string, shellId: string): string {
  if (shellId) {
    const key = makeShellCwdKey(sessionId, shellId)
    const tracked = useTelemetryStore.getState().cwdByShell[key]
    if (tracked) return tracked
  }
  const sess = useSessionsStore.getState().sessionById[sessionId]
  if (sess?.initialCwd) return sess.initialCwd
  return inferHomeDir(sessionId, '')
}

function resolveTerminalPath(raw: string, sessionId: string, shellId: string): string {
  const cleaned = stripPathDecorations(raw)
  if (!cleaned) return ''
  const cwd = getCurrentTrackedCwd(sessionId, shellId)
  if (cleaned.startsWith('/')) {
    return normalizePosixPath(cleaned)
  }
  if (cleaned === '~') {
    return inferHomeDir(sessionId, cwd)
  }
  if (cleaned.startsWith('~/')) {
    return normalizePosixPath(`${inferHomeDir(sessionId, cwd)}/${cleaned.slice(2)}`)
  }
  const base = cwd && cwd.startsWith('/') ? cwd : '/'
  return normalizePosixPath(`${base}/${cleaned}`)
}

function looksLikeRemoteFile(rawPath: string): boolean {
  const cleaned = stripPathDecorations(rawPath)
  if (!cleaned || cleaned.endsWith('/')) return false
  const base = cleaned.split('/').pop() || ''
  if (!base || base === '.' || base === '..') return false
  return FILE_EXT_RE.test(base) || KNOWN_PLAIN_FILENAMES.has(base)
}

function isIpv4OrVersion(token: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(token)) return true
  if (/^v?\d+(?:\.\d+){1,3}$/i.test(token)) return true
  return false
}

function looksLikeSelectionPath(raw: string): boolean {
  if (!raw || /[\r\n]/.test(raw)) return false
  const cleaned = stripPathDecorations(raw)
  if (!cleaned || cleaned.length > 240) return false
  if (/\s/.test(cleaned) || /^https?:\/\//i.test(cleaned)) return false
  if (isIpv4OrVersion(cleaned)) return false
  if (cleaned === '~' || cleaned.startsWith('~/')) return true
  if (cleaned.startsWith('/') && cleaned.length > 1) return true
  if (cleaned.startsWith('./') || cleaned.startsWith('../')) return true
  if (cleaned.includes('/') && /^[A-Za-z0-9._@+/-]+$/.test(cleaned)) return true
  if (looksLikeRemoteFile(cleaned)) return true
  // ls 输出的单个常见目录或文件名令牌（如 backups、base_url）
  if (
    /^[A-Za-z0-9._@-]{2,64}$/.test(cleaned) &&
    !/^\d+$/.test(cleaned) &&
    !NON_PATH_SHELL_WORDS.has(cleaned)
  ) {
    return true
  }
  return false
}

function dispatchSftpReveal(sessionId: string, path: string, openEditor = false): void {
  if (!sessionId || !path) return
  window.dispatchEvent(
    new CustomEvent(SFTP_REVEAL_EVENT, {
      detail: { sessionId, path, openEditor }
    })
  )
}

export interface TerminalDimensions {
  cols: number
  rows: number
}

const dimensionsMap = new Map<string, TerminalDimensions>()
const dimensionsListeners = new Map<string, Set<() => void>>()

function updateTerminalDimensions(shellId: string, cols: number, rows: number): void {
  if (!shellId || cols <= 0 || rows <= 0) return
  const prev = dimensionsMap.get(shellId)
  if (prev && prev.cols === cols && prev.rows === rows) return
  dimensionsMap.set(shellId, { cols, rows })
  const listeners = dimensionsListeners.get(shellId)
  if (listeners) {
    for (const fn of listeners) fn()
  }
}

function clearTerminalDimensions(shellId: string): void {
  if (!shellId) return
  dimensionsMap.delete(shellId)
  const listeners = dimensionsListeners.get(shellId)
  if (listeners) {
    for (const fn of listeners) fn()
  }
}

export function getTerminalDimensions(shellId: string): TerminalDimensions | undefined {
  if (!shellId) return undefined
  return dimensionsMap.get(shellId)
}

export function subscribeTerminalDimensions(shellId: string, listener: () => void): () => void {
  if (!shellId) return () => {}
  let set = dimensionsListeners.get(shellId)
  if (!set) {
    set = new Set()
    dimensionsListeners.set(shellId, set)
  }
  set.add(listener)
  return () => {
    const cur = dimensionsListeners.get(shellId)
    if (!cur) return
    cur.delete(listener)
    if (cur.size === 0) dimensionsListeners.delete(shellId)
  }
}

function clampMenuPosition(x: number, y: number, width: number, height: number) {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  return {
    x: Math.max(8, Math.min(x, vw - width - 8)),
    y: Math.max(8, Math.min(y, vh - height - 8))
  }
}

function formatNowTime(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function buildLogFileName(hostName?: string): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const safeHost = (hostName || 'terminal')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return `${safeHost || 'terminal'}-${stamp}.log`
}

function extractTerminalLogText(term: Terminal): string {
  const buf = term.buffer.active
  const logicalLines: string[] = []
  for (let i = 0; i < buf.length; i += 1) {
    const line = buf.getLine(i)
    if (!line) continue
    const text = line.translateToString(true)
    if (line.isWrapped && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += text
    } else {
      logicalLines.push(text)
    }
  }
  while (logicalLines.length > 0 && logicalLines[logicalLines.length - 1].trim() === '') {
    logicalLines.pop()
  }
  return logicalLines.join('\n')
}

function triggerBrowserTextDownload(fileName: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function resolveTabIdForPane(paneId?: string): string | null {
  const state = useSessionsStore.getState()
  if (paneId) {
    for (const tab of state.tabs) {
      if (collectLeafPanes(tab.root).some((l) => l.paneId === paneId)) {
        return tab.tabId
      }
    }
  }
  return state.activeTabId
}

function isPaneInBroadcastTargets(paneId?: string): boolean {
  const state = useSessionsStore.getState()
  if (!state.broadcast.enabled || state.broadcast.inputMode !== 'realtime') return false
  if (state.broadcast.mode === 'tab') {
    const activeTab = state.tabs.find((t) => t.tabId === state.activeTabId)
    if (!activeTab) return false
    if (!paneId) return true
    return collectLeafPanes(activeTab.root).some((l) => l.paneId === paneId)
  }
  if (!paneId) return false
  return state.broadcast.targetPaneIds.includes(paneId)
}

function navigateSftpToDir(sessionId: string, dirPath: string): void {
  const cleaned = dirPath.trim()
  if (!cleaned) return
  useSessionsStore.setState((s) => ({
    panesBySession: {
      ...s.panesBySession,
      [sessionId]: {
        ...(s.panesBySession[sessionId] ?? { showMonitor: false }),
        showFiles: true
      }
    },
    targetDirBySession: {
      ...s.targetDirBySession,
      [sessionId]: { path: cleaned, nonce: Date.now() }
    }
  }))
}

function parentDirOf(remotePath: string): string {
  const cleaned = remotePath.replace(/\/+$/, '')
  if (!cleaned || cleaned === '/') return '/'
  const idx = cleaned.lastIndexOf('/')
  if (idx <= 0) return '/'
  return cleaned.slice(0, idx)
}

function extractNextWordSegment(suffix: string): string {
  const match = suffix.match(/^\s*\S+/)
  return match ? match[0] : suffix
}

function shortcutHint(binding: string | undefined): string | undefined {
  if (!binding) return undefined
  const formatted = formatShortcutDisplay(binding)
  return formatted === '未绑定' ? undefined : formatted
}

interface ContextMenuState {
  x: number
  y: number
}

interface PathMenuState {
  x: number
  y: number
  path: string
}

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
      autoReconnect: s.prefs.autoReconnect,
      keybindings: s.prefs.keybindings
    }))
  )

  const resolvedBindings = useMemo(() => resolveKeybindings(prefs.keybindings), [prefs.keybindings])

  // 同会话多分屏时，仅首个/聚焦窗格承担完整重连倒计时与按钮，避免多窗格重复刷屏与并发重连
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
    const primaryId = focusedPaneForSession || boundPaneIds[0]
    return primaryId === paneId
  })

  // WebGL 池稳定键：优先使用稳定 paneId，原地重连换 shellId 时直接复用 GPU 上下文与纹理图集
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

  const lastPixelRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 })
  const lastRemoteSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 })
  const remoteResizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fitRafIdRef = useRef<number>(0)

  // 记录本终端实例是否已成功附着过连接，用于原地重连/切会话时打印分割线并保留历史输出
  const hasAttachedBeforeRef = useRef(false)
  const prevAttachedSessionIdRef = useRef(sessionId)

  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const focusedRef = useRef(focused)
  focusedRef.current = focused
  const paneIdRef = useRef(paneId)
  paneIdRef.current = paneId
  const shellIdRef = useRef(shellId)
  shellIdRef.current = shellId
  const wsUrlRef = useRef(wsUrl)
  wsUrlRef.current = wsUrl
  const hostIdRef = useRef(hostId)
  hostIdRef.current = hostId
  const hostNameRef = useRef(hostName)
  hostNameRef.current = hostName
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const sessionStatusRef = useRef(sessionStatus)
  sessionStatusRef.current = sessionStatus
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  const onReopenRef = useRef(onReopen)
  onReopenRef.current = onReopen
  const onReconnectHostRef = useRef(onReconnectHost)
  onReconnectHostRef.current = onReconnectHost

  // 局部临时缩放（独立于全局偏好，按 Ctrl+0 重置）
  const zoomFontSizeRef = useRef<number | null>(null)
  const zoomBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 命令历史行缓冲与安全抑制状态
  const inputLineRef = useRef('')
  const passwordPromptRef = useRef(false)
  const ghostSuggestionRef = useRef('')

  // 界面状态
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false)
  const [searchRegex, setSearchRegex] = useState(false)
  const [searchWholeWord, setSearchWholeWord] = useState(false)
  const [searchStats, setSearchStats] = useState<{ index: number; count: number }>({
    index: -1,
    count: 0
  })

  const [exited, setExited] = useState(false)
  const [exitCode, setExitCode] = useState<number | null>(null)
  const [exitReason, setExitReason] = useState('')
  const [reconnecting, setReconnecting] = useState(false)
  const reconnectingRef = useRef(false)
  const [autoReconnectAttempt, setAutoReconnectAttempt] = useState(0)
  const [autoReconnectCountdown, setAutoReconnectCountdown] = useState<number | null>(null)
  const [autoReconnectCancelled, setAutoReconnectCancelled] = useState(false)

  const [dropHint, setDropHint] = useState(false)
  const [zoomBadge, setZoomBadge] = useState<string | null>(null)
  const [copyBadge, setCopyBadge] = useState<string | null>(null)
  const [linkHoverHint, setLinkHoverHint] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [pathMenu, setPathMenu] = useState<PathMenuState | null>(null)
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
    if (payload.byteLength <= PASTE_CHUNK_BYTES) {
      const frame = new Uint8Array(payload.byteLength + 1)
      frame[0] = 0x00
      frame.set(payload, 1)
      sock.send(frame.buffer)
      return
    }
    // 超过 16 KiB 的大段粘贴分片直发，防止触发后端 1 MiB 单帧限制
    for (let offset = 0; offset < payload.byteLength; offset += PASTE_CHUNK_BYTES) {
      const chunk = payload.subarray(
        offset,
        Math.min(offset + PASTE_CHUNK_BYTES, payload.byteLength)
      )
      const frame = new Uint8Array(chunk.byteLength + 1)
      frame[0] = 0x00
      frame.set(chunk, 1)
      sock.send(frame.buffer)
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
      if (immediate) {
        flushRemoteResize(cols, rows)
        return
      }
      remoteResizeTimerRef.current = setTimeout(() => {
        remoteResizeTimerRef.current = null
        const term = termRef.current
        if (!term) return
        flushRemoteResize(term.cols, term.rows)
      }, REMOTE_RESIZE_DEBOUNCE_MS)
    },
    [flushRemoteResize]
  )

  const performFit = useCallback(
    (force = false, immediateRemote = false) => {
      const el = containerRef.current
      const fit = fitRef.current
      const term = termRef.current
      if (!visibleRef.current || !el || !fit || !term) return
      const w = el.clientWidth
      const h = el.clientHeight
      if (w <= 0 || h <= 0) return

      if (!force && lastPixelRef.current.w === w && lastPixelRef.current.h === h) {
        return
      }
      lastPixelRef.current = { w, h }

      const proposed = fit.proposeDimensions()
      if (!proposed || proposed.cols <= 0 || proposed.rows <= 0) return

      if (proposed.cols !== term.cols || proposed.rows !== term.rows) {
        term.resize(proposed.cols, proposed.rows)
      }
      if (shellIdRef.current) {
        updateTerminalDimensions(shellIdRef.current, term.cols, term.rows)
      }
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
      const term = termRef.current
      if (term) {
        term.options.fontSize = clamped
        performFit(true, false)
      }
      if (showToast) showZoomToast(clamped)
    },
    [performFit, showZoomToast]
  )

  const zoomIn = useCallback(() => {
    const base = zoomFontSizeRef.current ?? prefsRef.current.fontSize ?? 14
    applyFontSize(base + 1)
  }, [applyFontSize])

  const zoomOut = useCallback(() => {
    const base = zoomFontSizeRef.current ?? prefsRef.current.fontSize ?? 14
    applyFontSize(base - 1)
  }, [applyFontSize])

  const resetZoom = useCallback(() => {
    const base = prefsRef.current.fontSize || 14
    zoomFontSizeRef.current = null
    const term = termRef.current
    if (term) {
      term.options.fontSize = base
      performFit(true, false)
    }
    showZoomToast(base)
  }, [performFit, showZoomToast])

  const clearGhostSuggestion = useCallback(() => {
    if (ghostSuggestionRef.current) {
      ghostSuggestionRef.current = ''
      setInlineGhost(null)
    }
  }, [])

  const updateGhostSuggestion = useCallback(() => {
    const term = termRef.current
    const wrapper = wrapperRef.current
    const line = inputLineRef.current

    if (
      prefsRef.current.terminalInlineGhost === false ||
      !term ||
      !wrapper ||
      passwordPromptRef.current ||
      term.buffer.active.type !== 'normal' ||
      line.length < 2 ||
      /^\s/.test(line)
    ) {
      clearGhostSuggestion()
      return
    }

    const suggestions = suggestPrefix(line, { hostId: hostIdRef.current, limit: 1 })
    if (suggestions.length === 0) {
      clearGhostSuggestion()
      return
    }
    const full = suggestions[0].command
    const suffix = full.slice(line.length)
    if (!suffix) {
      clearGhostSuggestion()
      return
    }

    const screenEl = term.element?.querySelector('.xterm-screen') as HTMLElement | null
    if (!screenEl || term.cols <= 0 || term.rows <= 0) {
      clearGhostSuggestion()
      return
    }

    const screenRect = screenEl.getBoundingClientRect()
    const wrapRect = wrapper.getBoundingClientRect()
    const cellW = screenRect.width / term.cols
    const cellH = screenRect.height / term.rows
    if (cellW <= 0 || cellH <= 0) {
      clearGhostSuggestion()
      return
    }

    const cursorX = term.buffer.active.cursorX
    const cursorY = term.buffer.active.cursorY
    const left = screenRect.left - wrapRect.left + cursorX * cellW
    const top = screenRect.top - wrapRect.top + cursorY * cellH

    ghostSuggestionRef.current = suffix
    setInlineGhost({
      suffix,
      left,
      top,
      fontSize: term.options.fontSize || 14,
      lineHeightPx: cellH,
      fontFamily: term.options.fontFamily || "'Cascadia Mono', Consolas, monospace"
    })
  }, [clearGhostSuggestion])

  const broadcastIfNeeded = useCallback((payload: string) => {
    if (!payload) return
    if (isPaneInBroadcastTargets(paneIdRef.current)) {
      useSessionsStore.getState().sendBroadcastInput(payload, shellIdRef.current)
    }
  }, [])

  const deliverPastePayload = useCallback(
    (text: string) => {
      if (!text) return
      const term = termRef.current
      let payload: string
      if (term?.modes.bracketedPasteMode) {
        const sanitized = text.replace(/\x1b\[201~/g, '')
        payload = `\x1b[200~${sanitized}\x1b[201~`
      } else {
        payload = text.replace(/\r\n/g, '\r').replace(/\n/g, '\r')
      }
      inputLineRef.current = ''
      clearGhostSuggestion()
      sendRawInput(payload)
      broadcastIfNeeded(payload)
      term?.focus()
    },
    [broadcastIfNeeded, clearGhostSuggestion, sendRawInput]
  )

  const pasteTextSafe = useCallback(
    (rawText: string) => {
      if (!rawText) return
      const hasLineBreak = /[\r\n]/.test(rawText)
      if (hasLineBreak && prefsRef.current.confirmMultiLinePaste) {
        const lineCount = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').length
        const inBroadcast = isPaneInBroadcastTargets(paneIdRef.current)
        const targetLabel = inBroadcast
          ? `${hostNameRef.current || '当前终端'} · 广播模式`
          : hostNameRef.current || undefined
        const hostsList = useHostsStore.getState().hosts
        const currentIsProd = Boolean(
          hostIdRef.current && hostsList.find((h) => h.id === hostIdRef.current)?.isProduction
        )
        const broadcastHasProd = (() => {
          if (!inBroadcast) return false
          const sState = useSessionsStore.getState()
          const prodHostIds = new Set(hostsList.filter((h) => h.isProduction).map((h) => h.id))
          if (prodHostIds.size === 0) return false
          if (sState.broadcast.mode === 'tab') {
            const tab = sState.tabs.find((t) => t.tabId === sState.activeTabId)
            if (!tab) return false
            return collectLeafPanes(tab.root).some((leaf) => {
              const hid = sState.sessionById[leaf.sessionId]?.hostId
              return Boolean(hid && prodHostIds.has(hid))
            })
          }
          const targetSet = new Set(sState.broadcast.targetPaneIds)
          return sState.tabs.some((t) =>
            collectLeafPanes(t.root).some((leaf) => {
              if (!targetSet.has(leaf.paneId)) return false
              const hid = sState.sessionById[leaf.sessionId]?.hostId
              return Boolean(hid && prodHostIds.has(hid))
            })
          )
        })()
        useUiStore.getState().requestPasteConfirm({
          text: rawText,
          lineCount,
          targetLabel,
          isProduction: currentIsProd || broadcastHasProd,
          onConfirm: (finalText) => {
            deliverPastePayload(finalText)
          },
          onCancel: () => {
            termRef.current?.focus()
          }
        })
        return
      }
      deliverPastePayload(rawText)
    },
    [deliverPastePayload]
  )

  const triggerClipboardPaste = useCallback(() => {
    void navigator.clipboard
      .readText()
      .then((text) => {
        if (text) pasteTextSafe(text)
      })
      .catch(() => {
        toast.error('无法读取系统剪贴板')
      })
  }, [pasteTextSafe])

  const triggerCopySelection = useCallback(
    (clearAfter = false) => {
      const term = termRef.current
      if (!term) return false
      const sel = term.getSelection()
      if (!sel) return false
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
      if (onReconnectHostRef.current) {
        onReconnectHostRef.current()
      } else {
        await useSessionsStore.getState().reconnectSession(sessionIdRef.current, cols, rows)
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
    if (!content) {
      toast.info('当前终端缓冲区暂无可导出的日志内容')
      return
    }
    const fileName = buildLogFileName(hostNameRef.current)
    try {
      if (isWailsRuntime()) {
        const savedPath = await backendApi.saveTextFileDialog(fileName, content)
        if (savedPath) {
          toast.success(`已导出日志：${savedPath}`)
        }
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
    requestAnimationFrame(() => {
      termRef.current?.focus()
    })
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
      if (direction === 'prev') {
        addon.findPrevious(queryStr, opts)
      } else {
        addon.findNext(queryStr, opts)
      }
    },
    [buildSearchOptions, searchQuery]
  )

  // 搜索条件变化时实时重新高亮计数
  useEffect(() => {
    if (!searchOpen) return
    if (!searchQuery) {
      searchRef.current?.clearDecorations()
      setSearchStats({ index: -1, count: 0 })
      return
    }
    runSearch('next', searchQuery, true)
  }, [searchOpen, searchQuery, searchCaseSensitive, searchRegex, searchWholeWord, runSearch])

  // =========================================================================
  // Effect A：xterm 核心生命周期（绑定稳定 paneId，原地重连绝不销毁重建，100% 保留屏幕历史）
  // =========================================================================
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    let disposed = false

    const initPrefs = prefsRef.current
    const { terminal: initialTheme } = resolveEffectiveTerminalTheme({
      theme: initPrefs.theme,
      accentColor: initPrefs.accentColor
    })

    const effectiveFontSize = zoomFontSizeRef.current ?? (initPrefs.fontSize || 14)

    const term = new Terminal({
      cursorBlink: initPrefs.terminalCursorBlink,
      cursorStyle: initPrefs.terminalCursorStyle || 'block',
      lineHeight: resolveTerminalLineHeight(initPrefs.terminalLineHeight),
      scrollback: initPrefs.scrollback || 3000,
      fontSize: effectiveFontSize,
      fontFamily: resolveTerminalFontFamily(initPrefs.fontFamily),
      fontWeight: resolveTerminalFontWeight(initPrefs.terminalFontWeight, '400'),
      fontWeightBold: resolveTerminalFontWeight(initPrefs.terminalFontWeightBold, '600'),
      letterSpacing: resolveTerminalLetterSpacing(initPrefs.terminalLetterSpacing),
      wordSeparator: TERMINAL_WORD_SEPARATOR,
      allowProposedApi: true,
      fastScrollSensitivity: 5,
      scrollOnUserInput: true,
      overviewRuler: { width: 8 },
      theme: withSeamlessRulerTheme(initialTheme)
    })

    const fitAddon = new FitAddon()
    const searchAddon = new SearchAddon({ highlightLimit: 1000 })
    const unicode11Addon = new Unicode11Addon()
    const webLinksAddon = new WebLinksAddon(
      (event, uri) => {
        if (!event.ctrlKey && !event.metaKey) return
        window.open(uri, '_blank', 'noopener,noreferrer')
      },
      {
        hover: () => {
          if (hoverHintTimerRef.current) clearTimeout(hoverHintTimerRef.current)
          setLinkHoverHint(`按住 ${modKeyLabel()} 点击打开链接`)
        },
        leave: () => {
          hoverHintTimerRef.current = setTimeout(() => setLinkHoverHint(null), 120)
        }
      }
    )

    term.loadAddon(fitAddon)
    term.loadAddon(searchAddon)
    term.loadAddon(unicode11Addon)
    term.unicode.activeVersion = '11'
    term.loadAddon(webLinksAddon)

    // 注册智能远端路径链接识别器：识别绝对路径、~/家目录、./相对路径及常见运维文件名
    const pathLinkProvider: ILinkProvider = {
      provideLinks(bufferLineNumber, callback) {
        const line = term.buffer.active.getLine(bufferLineNumber - 1)
        if (!line) {
          callback(undefined)
          return
        }
        const text = line.translateToString(true)
        if (!text.includes('/') && !text.includes('.')) {
          callback(undefined)
          return
        }
        const links: ILink[] = []
        const re = new RegExp(REMOTE_PATH_RE.source, 'g')
        let match: RegExpExecArray | null
        while ((match = re.exec(text)) !== null) {
          const matchedToken = match[1]
          if (!matchedToken || isIpv4OrVersion(stripPathDecorations(matchedToken))) continue
          const startIdx = match.index + match[0].indexOf(matchedToken)
          const before = text.slice(Math.max(0, startIdx - 16), startIdx)
          if (/https?:\/\/[^\s]*$/i.test(before)) continue
          const endIdx = startIdx + matchedToken.length
          links.push({
            text: matchedToken,
            range: {
              start: { x: startIdx + 1, y: bufferLineNumber },
              end: { x: endIdx, y: bufferLineNumber }
            },
            activate(event, linkText) {
              if (!event.ctrlKey && !event.metaKey) return
              event.preventDefault()
              const resolved = resolveTerminalPath(
                linkText,
                sessionIdRef.current,
                shellIdRef.current
              )
              if (!resolved) return

              // 按住 Shift 弹出三选一操作菜单；常规 Ctrl/Cmd+点击 直接在左侧定位或打开编辑器
              if (event.shiftKey) {
                const pos = clampMenuPosition(event.clientX + 4, event.clientY + 4, 196, 124)
                setContextMenu(null)
                setSelectionBar(null)
                setPathMenu({ x: pos.x, y: pos.y, path: resolved })
                return
              }

              const isFile = looksLikeRemoteFile(resolved)
              dispatchSftpReveal(sessionIdRef.current, resolved, isFile)
              showQuickBadge(isFile ? '正在打开编辑' : '已在左侧定位')
            },
            hover() {
              if (hoverHintTimerRef.current) clearTimeout(hoverHintTimerRef.current)
              setLinkHoverHint(`${modKeyLabel()}+点击 在左侧定位 / 打开`)
            },
            leave() {
              hoverHintTimerRef.current = setTimeout(() => setLinkHoverHint(null), 120)
            }
          })
        }
        callback(links.length > 0 ? links : undefined)
      }
    }
    const pathLinkDisposable = term.registerLinkProvider(pathLinkProvider)

    const searchResultDisposable = searchAddon.onDidChangeResults((ev) => {
      if (disposed) return
      setSearchStats({ index: ev.resultIndex, count: ev.resultCount })
    })

    term.open(el)

    // 标记当前是否处于备用屏（vim/less/top 等全屏 TUI），供工作台 Ctrl+P 避让判断
    el.dataset.terminalAltBuffer = term.buffer.active.type === 'alternate' ? 'true' : 'false'
    const bufferChangeDisposable = term.buffer.onBufferChange((buf) => {
      el.dataset.terminalAltBuffer = buf.type === 'alternate' ? 'true' : 'false'
    })

    // 移动端软键盘防护：关闭 xterm 内部隐藏输入框的自动纠错、首字母大写与拼写检查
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

    if (visibleRef.current) {
      acquireWebgl(webglPoolKey, term)
    }

    // 快捷键精确路由：严格避让 Bash/Vim 单 Ctrl 控制键（含 Ctrl+F/P/C/R/W/A/E/L/U/K），接管智能 Ctrl+C 与已绑定终端键
    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.type !== 'keydown') return true

      // 断线或子终端未恢复状态下按 Enter 直接触发重连 / 重新打开子终端
      const sessionDown =
        sessionStatusRef.current === 'disconnected' || sessionStatusRef.current === 'error'
      const shellDown = !wsUrlRef.current || wsRef.current?.readyState === WebSocket.CLOSED
      if (
        (sessionDown || shellDown) &&
        ev.key === 'Enter' &&
        !ev.ctrlKey &&
        !ev.altKey &&
        !ev.shiftKey &&
        !ev.metaKey
      ) {
        ev.preventDefault()
        ev.stopPropagation()
        if (!sessionDown && !wsUrlRef.current && onReopenRef.current) {
          void onReopenRef.current()
        } else {
          void triggerReconnect()
        }
        return false
      }

      // 行内历史联想采纳（→ 采纳整段，Alt+→ 采纳下一词，Esc 隐藏）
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

      // 智能复制与 SIGINT 跨平台分流：
      // - macOS：Ctrl+C 永远透传给远端发 SIGINT；Cmd+C 复制选区、Cmd+V 触发安全粘贴；
      // - Windows / Linux：Ctrl+C 有选区时复制并清除选区，无选区透传发 SIGINT。
      if (isMacOS()) {
        if (
          ev.ctrlKey &&
          !ev.metaKey &&
          !ev.shiftKey &&
          !ev.altKey &&
          (ev.code === 'KeyC' || ev.key.toLowerCase() === 'c')
        ) {
          return true
        }
        if (
          ev.metaKey &&
          !ev.ctrlKey &&
          !ev.shiftKey &&
          !ev.altKey &&
          (ev.code === 'KeyC' || ev.key.toLowerCase() === 'c')
        ) {
          ev.preventDefault()
          ev.stopPropagation()
          if (term.hasSelection()) {
            triggerCopySelection(false)
          }
          return false
        }
        if (
          ev.metaKey &&
          !ev.ctrlKey &&
          !ev.shiftKey &&
          !ev.altKey &&
          (ev.code === 'KeyV' || ev.key.toLowerCase() === 'v')
        ) {
          ev.preventDefault()
          ev.stopPropagation()
          triggerClipboardPaste()
          return false
        }
      } else if (
        ev.ctrlKey &&
        !ev.shiftKey &&
        !ev.altKey &&
        !ev.metaKey &&
        (ev.code === 'KeyC' || ev.key.toLowerCase() === 'c')
      ) {
        if (term.hasSelection()) {
          ev.preventDefault()
          ev.stopPropagation()
          triggerCopySelection(true)
          return false
        }
        return true
      }

      // 工作区级高频快捷键直接让出给 SessionWorkspace（不透传控制字符给远端 Shell）
      const modPressed = isMacOS() ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey
      if (modPressed && !ev.altKey) {
        const lk = ev.key.toLowerCase()
        if (!ev.shiftKey && (ev.code === 'Backquote' || ev.key === '`')) {
          return false
        }
        if (ev.shiftKey && (ev.code === 'KeyE' || lk === 'e' || ev.code === 'KeyM' || lk === 'm')) {
          return false
        }
        if (
          !ev.shiftKey &&
          (ev.code === 'KeyP' || lk === 'p') &&
          term.buffer.active.type === 'normal'
        ) {
          return false
        }
      }

      const bindings = resolveKeybindings(prefsRef.current.keybindings)
      const matched = findMatchedShortcut(ev, bindings)

      if (matched === 'terminal.copy') {
        ev.preventDefault()
        ev.stopPropagation()
        triggerCopySelection(false)
        return false
      }
      if (matched === 'terminal.paste') {
        ev.preventDefault()
        ev.stopPropagation()
        triggerClipboardPaste()
        return false
      }
      if (matched === 'terminal.search') {
        ev.preventDefault()
        ev.stopPropagation()
        openSearchOverlay()
        return false
      }
      if (matched === 'terminal.clear') {
        ev.preventDefault()
        ev.stopPropagation()
        term.clear()
        return false
      }
      if (matched === 'terminal.zoomIn') {
        ev.preventDefault()
        ev.stopPropagation()
        zoomIn()
        return false
      }
      if (matched === 'terminal.zoomOut') {
        ev.preventDefault()
        ev.stopPropagation()
        zoomOut()
        return false
      }
      if (matched === 'terminal.zoomReset') {
        ev.preventDefault()
        ev.stopPropagation()
        resetZoom()
        return false
      }
      if (matched === 'terminal.snippets') {
        ev.preventDefault()
        ev.stopPropagation()
        window.dispatchEvent(
          new CustomEvent(OPEN_SNIPPETS_EVENT, {
            detail: { sessionId: sessionIdRef.current, shellId: shellIdRef.current }
          })
        )
        return false
      }
      if (matched === 'terminal.historySearch') {
        ev.preventDefault()
        ev.stopPropagation()
        useUiStore.getState().openHistorySearch()
        return false
      }
      if (matched === 'terminal.exportLog') {
        ev.preventDefault()
        ev.stopPropagation()
        void exportTerminalLog()
        return false
      }

      // 其余按键严格交给统一避让函数裁决（Bash/Vim 单 Ctrl 控制键全部放行，应用级快捷键冒泡交全局处理）
      return shouldPassKeyToTerminal(ev, bindings)
    })

    // 用户输入：支持移动端粘滞 Ctrl/Alt 修饰键转换 + 0ms 直发 + 广播同步 + 安全本地命令历史追踪
    const onDataDisposable = term.onData((rawData) => {
      setSelectionBar(null)
      const data = consumeStickyModifiers(shellIdRef.current, rawData)
      sendRawInput(data)
      broadcastIfNeeded(data)

      if (term.buffer.active.type !== 'normal') {
        inputLineRef.current = ''
        clearGhostSuggestion()
        return
      }

      if (data === '\r' || data === '\n') {
        const cmd = inputLineRef.current
        inputLineRef.current = ''
        clearGhostSuggestion()
        if (!passwordPromptRef.current && cmd.trim().length >= 2) {
          recordCommand(cmd, hostIdRef.current)
        }
        passwordPromptRef.current = false
      } else if (data === '\x7f' || data === '\x08') {
        if (inputLineRef.current.length > 0) {
          inputLineRef.current = inputLineRef.current.slice(0, -1)
        }
        updateGhostSuggestion()
      } else if (data.length === 1 && data.charCodeAt(0) >= 0x20) {
        if (!passwordPromptRef.current && inputLineRef.current.length < 512) {
          inputLineRef.current += data
          updateGhostSuggestion()
        }
      } else {
        inputLineRef.current = ''
        clearGhostSuggestion()
      }
    })

    const onResizeDisposable = term.onResize(({ cols, rows }) => {
      if (shellIdRef.current) {
        updateTerminalDimensions(shellIdRef.current, cols, rows)
      }
      scheduleRemoteResize(cols, rows, false)
    })

    // ResizeObserver：严格 rAF + 像素去重 + 不抢焦点
    const observer = new ResizeObserver(() => {
      scheduleRafFit(false, false)
    })
    observer.observe(el)

    // Ctrl / Cmd + 滚轮缩放（跨 Windows/Linux/macOS）；普通滚轮时顺手收起选区浮条
    const handleWheel = (ev: WheelEvent) => {
      setSelectionBar(null)
      if (!ev.ctrlKey && !ev.metaKey) return
      ev.preventDefault()
      if (ev.deltaY < 0) zoomIn()
      else if (ev.deltaY > 0) zoomOut()
    }
    el.addEventListener('wheel', handleWheel, { passive: false })

    // 移动端软键盘弹起/收起联动：visualViewport resize 时立即 fit 并保持光标可见
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    const handleVisualViewportResize = () => {
      if (disposed || !visibleRef.current) return
      scheduleRafFit(true, false)
      requestAnimationFrame(() => {
        if (!disposed) termRef.current?.scrollToBottom()
      })
    }
    vv?.addEventListener('resize', handleVisualViewportResize)

    // 移动端触控体验：单指垂直平滑滚屏 + 500ms 静止长按唤起操作菜单
    let touchTracking = false
    let touchStartX = 0
    let touchStartY = 0
    let touchLastY = 0
    let touchAccumPx = 0
    let touchLongPressTimer: ReturnType<typeof setTimeout> | null = null

    const cancelLongPress = () => {
      if (touchLongPressTimer !== null) {
        clearTimeout(touchLongPressTimer)
        touchLongPressTimer = null
      }
    }

    const handleTouchStart = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) {
        touchTracking = false
        cancelLongPress()
        return
      }
      const t = ev.touches[0]
      touchTracking = true
      touchStartX = t.clientX
      touchStartY = t.clientY
      touchLastY = t.clientY
      touchAccumPx = 0
      cancelLongPress()

      const pressX = t.clientX
      const pressY = t.clientY
      touchLongPressTimer = setTimeout(() => {
        touchLongPressTimer = null
        touchTracking = false
        triggerHapticTick()
        const pos = clampMenuPosition(pressX, pressY, 216, 408)
        setPathMenu(null)
        setContextMenu(pos)
      }, 500)
    }

    const handleTouchMove = (ev: TouchEvent) => {
      if (!touchTracking || ev.touches.length !== 1) {
        cancelLongPress()
        return
      }
      const t = ev.touches[0]
      const movedX = Math.abs(t.clientX - touchStartX)
      const movedY = Math.abs(t.clientY - touchStartY)
      if (movedX > 10 || movedY > 10) {
        cancelLongPress()
      }

      const deltaY = touchLastY - t.clientY
      touchLastY = t.clientY
      touchAccumPx += deltaY

      const rowHeight = Math.max(12, el.clientHeight / Math.max(1, term.rows || 24))
      const lines = Math.trunc(touchAccumPx / rowHeight)
      if (lines !== 0) {
        term.scrollLines(lines)
        touchAccumPx -= lines * rowHeight
        if (ev.cancelable) ev.preventDefault()
      }
    }

    const handleTouchEnd = () => {
      touchTracking = false
      cancelLongPress()
    }

    el.addEventListener('touchstart', handleTouchStart, { passive: true })
    el.addEventListener('touchmove', handleTouchMove, { passive: false })
    el.addEventListener('touchend', handleTouchEnd, { passive: true })
    el.addEventListener('touchcancel', handleTouchEnd, { passive: true })

    // 监听移动端虚拟键栏派发的粘贴事件（统一走多行粘贴确认 + 括号粘贴 + 广播管线）
    const onTerminalPasteEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; shellId?: string }>).detail
      if (detail?.shellId && detail.shellId !== shellIdRef.current) return
      if (!detail?.shellId && (!visibleRef.current || !focusedRef.current)) return
      triggerClipboardPaste()
    }
    window.addEventListener(TERMINAL_PASTE_EVENT, onTerminalPasteEvent)

    // 捕获原生粘贴事件：统一走安全粘贴管线
    const handleNativePaste = (ev: ClipboardEvent) => {
      const text = ev.clipboardData?.getData('text/plain') ?? ''
      if (!text) return
      ev.preventDefault()
      ev.stopPropagation()
      pasteTextSafe(text)
    }
    el.addEventListener('paste', handleNativePaste, true)

    // 监听全局导出日志事件（仅精确匹配或当前聚焦可见窗格响应，避免多窗格重复触发）
    const onExportLogEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; shellId?: string }>).detail
      if (detail?.shellId) {
        if (detail.shellId !== shellIdRef.current) return
      } else if (detail?.sessionId) {
        if (detail.sessionId !== sessionIdRef.current || !focusedRef.current) return
      } else if (!visibleRef.current || !focusedRef.current) {
        return
      }
      void exportTerminalLog()
    }
    window.addEventListener(EXPORT_TERMINAL_LOG_EVENT, onExportLogEvent)

    // 监听左侧 SFTP 双向跳转终端事件：严格 POSIX 单引号转义并 cd 至目标目录
    const onSftpCdTerminal = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; path?: string }>).detail
      if (!detail?.sessionId || !detail.path) return
      if (detail.sessionId !== sessionIdRef.current) return
      if (!visibleRef.current) return
      // 同会话多分屏时仅聚焦窗格响应；单窗格直接响应
      if (!focusedRef.current) {
        const state = useSessionsStore.getState()
        const activeTab = state.tabs.find((t) => t.tabId === state.activeTabId)
        const sameSessionLeaves = activeTab
          ? collectLeafPanes(activeTab.root).filter((l) => l.sessionId === sessionIdRef.current)
          : []
        if (sameSessionLeaves.length > 1) return
      }
      const escaped = detail.path.replace(/'/g, "'\\''")
      const cmd = `cd '${escaped}'\r`
      sendRawInput(cmd)
      broadcastIfNeeded(cmd)
      termRef.current?.focus()
    }
    window.addEventListener(SFTP_CD_TERMINAL_EVENT, onSftpCdTerminal)

    scheduleRafFit(true, false)

    return () => {
      disposed = true
      cancelLongPress()
      vv?.removeEventListener('resize', handleVisualViewportResize)
      el.removeEventListener('touchstart', handleTouchStart)
      el.removeEventListener('touchmove', handleTouchMove)
      el.removeEventListener('touchend', handleTouchEnd)
      el.removeEventListener('touchcancel', handleTouchEnd)
      window.removeEventListener(TERMINAL_PASTE_EVENT, onTerminalPasteEvent)
      window.removeEventListener(EXPORT_TERMINAL_LOG_EVENT, onExportLogEvent)
      window.removeEventListener(SFTP_CD_TERMINAL_EVENT, onSftpCdTerminal)
      if (fitRafIdRef.current) {
        cancelAnimationFrame(fitRafIdRef.current)
        fitRafIdRef.current = 0
      }
      if (remoteResizeTimerRef.current) {
        clearTimeout(remoteResizeTimerRef.current)
        remoteResizeTimerRef.current = null
      }
      if (zoomBadgeTimerRef.current) clearTimeout(zoomBadgeTimerRef.current)
      if (copyToastTimerRef.current) clearTimeout(copyToastTimerRef.current)
      if (hoverHintTimerRef.current) clearTimeout(hoverHintTimerRef.current)

      el.removeEventListener('wheel', handleWheel)
      el.removeEventListener('paste', handleNativePaste, true)
      observer.disconnect()
      bufferChangeDisposable.dispose()
      pathLinkDisposable.dispose()
      searchResultDisposable.dispose()
      onDataDisposable.dispose()
      onResizeDisposable.dispose()

      releaseWebgl(webglPoolKey)
      term.dispose()
      termRef.current = null
      fitRef.current = null
      searchRef.current = null
    }
    // 严格仅绑定稳定 paneId / poolKey：原地重连更换 shellId/wsUrl 时绝不销毁 xterm 与历史缓冲
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webglPoolKey])

  // =========================================================================
  // Effect B：WebSocket 连接 + rAF 游标合批 + 64 KiB 二进制流控 ACK + terminalRegistry
  // 仅在 shellId / wsUrl 变化时平滑切换底层连接，完整保留原 xterm 屏幕历史
  // =========================================================================
  useEffect(() => {
    const term = termRef.current
    if (!term) return

    let closed = false
    let writeRafId = 0
    let ackFlushTimer: ReturnType<typeof setTimeout> | null = null

    // 注册当前 shellId 控制句柄（即使 wsUrl 暂时缺失也允许查选区/缩放/清屏/写本地提示）
    let unregisterHandle = () => {}
    if (shellId) {
      const handle: TerminalHandle = {
        sessionId: sessionIdRef.current,
        fit: () => scheduleRafFit(true, false),
        focus: () => termRef.current?.focus(),
        sendInput: (data: string) => sendRawInput(data),
        clear: () => termRef.current?.clear(),
        openSearch: () => openSearchOverlay(),
        zoomIn: () => zoomIn(),
        zoomOut: () => zoomOut(),
        resetZoom: () => resetZoom(),
        getCwd: () => {
          const key = makeShellCwdKey(sessionIdRef.current, shellId)
          const tracked = useTelemetryStore.getState().cwdByShell[key]
          if (tracked) return tracked
          const sess = useSessionsStore.getState().sessionById[sessionIdRef.current]
          return sess?.initialCwd || null
        },
        getSelection: () => termRef.current?.getSelection() ?? '',
        writeLocal: (text: string) => {
          if (text) termRef.current?.write(text)
        }
      }
      unregisterHandle = registerTerminal(shellId, handle)
      if (term.cols > 0 && term.rows > 0) {
        updateTerminalDimensions(shellId, term.cols, term.rows)
      }
    }

    // 降级保护：当辅助分屏子终端重连补建失败导致无有效 wsUrl 时，保留历史并提示手动重新打开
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
    const switchedSession =
      isReattach && prevAttachedSessionIdRef.current !== sessionIdRef.current

    // 切换或重连 WebSocket 时重置流式语义高亮状态机，避免跨连接残留转义状态
    highlighterRef.current?.reset()

    // 游标队列：低频小包 0ms 直写消除单键回显 VSync 等待；高频大流自动转 rAF 256 KiB 合批
    let writeQueue: Uint8Array[] = []
    let queueHead = 0
    let queuedBytes = 0
    let pendingAckBytes = 0
    let flowAckActivated = false
    let lastWriteAt = 0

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

    const commitWrite = (payload: Uint8Array) => {
      lastWriteAt = performance.now()
      // 仅对小包交互输出检测密码提示（大流量日志刷屏零解码开销）
      if (payload.byteLength <= 512) {
        const tailBytes =
          payload.byteLength > 128 ? payload.subarray(payload.byteLength - 128) : payload
        const tailText = utf8Decoder.decode(tailBytes)
        if (PASSWORD_PROMPT_RE.test(tailText)) {
          passwordPromptRef.current = true
          inputLineRef.current = ''
          clearGhostSuggestion()
        }
      }

      const writtenBytes = payload.byteLength
      let outputPayload = payload
      if (prefsRef.current.terminalHighlightEnabled !== false) {
        let highlighter = highlighterRef.current
        if (!highlighter) {
          const resolved = resolveEffectiveTerminalTheme({
            theme: prefsRef.current.theme,
            accentColor: prefsRef.current.accentColor
          })
          highlighter = new TerminalSemanticHighlighter(
            resolved.mode,
            prefsRef.current.terminalHighlightRules,
            resolved.terminal
          )
          highlighterRef.current = highlighter
        }
        const isNormalBuffer = term.buffer.active.type === 'normal'
        outputPayload = highlighter.transform(payload, isNormalBuffer)
      }
      term.write(outputPayload, () => onChunkParsed(writtenBytes))
    }

    const flushWriteQueue = () => {
      writeRafId = 0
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
          writeRafId = requestAnimationFrame(flushWriteQueue)
        }
      }

      commitWrite(payload)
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
        if (closed || activeSock !== sock) {
          sock.close()
          return
        }
        openedOnce = true
        retryCount = 0
        hasAttachedBeforeRef.current = true
        prevAttachedSessionIdRef.current = sessionIdRef.current
        lastRemoteSizeRef.current = { cols: 0, rows: 0 }
        setExited(false)
        setExitCode(null)
        setExitReason('')
        setAutoReconnectAttempt(0)
        setAutoReconnectCountdown(null)
        setAutoReconnectCancelled(false)

        if (isReattach) {
          const label = switchedSession
            ? `已切换会话 ${hostNameRef.current || ''}`.trim()
            : `已重新连接 ${hostNameRef.current || ''}`.trim()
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
          if (view.byteLength > 1 && view[0] === 0x00) {
            const slice = view.subarray(1)
            // 低频小包 0ms 同步直写（省去 1 个 16.6ms VSync 帧等待），高频流/大包自动走 rAF 合批
            if (
              queueHead >= writeQueue.length &&
              !writeRafId &&
              slice.byteLength <= FAST_DIRECT_WRITE_MAX_BYTES &&
              performance.now() - lastWriteAt > FAST_DIRECT_WRITE_IDLE_MS
            ) {
              commitWrite(slice)
              return
            }
            writeQueue.push(slice)
            queuedBytes += slice.byteLength
            if (!writeRafId) {
              writeRafId = requestAnimationFrame(flushWriteQueue)
            }
          }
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
        if (wsRef.current === sock) {
          wsRef.current = null
        }
        // 首次附着尚未成功且未收到后端退出控制消息时，自动短退避重试以兜底极短释放竞态（如 409）
        if (!openedOnce && !receivedExitCtrl && retryCount < 2) {
          retryCount += 1
          const delayMs = 180 * retryCount
          retryTimer = window.setTimeout(() => {
            retryTimer = null
            if (!closed) openSocket()
          }, delayMs)
          return
        }
        setExited(true)
        setExitReason((prev) => prev || '连接已断开')
      }
    }

    // 延迟至下一个宏任务发起首次 WebSocket 握手：
    // React 19 StrictMode 开发态同步 mount → unmount → mount 时，首次挂载的 timer 会被 cleanup 直接取消，
    // 彻底避免同一 shellId 并发双握手撞上后端 409 Conflict。
    connectTimer = window.setTimeout(() => {
      connectTimer = null
      openSocket()
    }, 0)

    return () => {
      closed = true
      if (connectTimer !== null) {
        window.clearTimeout(connectTimer)
        connectTimer = null
      }
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer)
        retryTimer = null
      }
      if (writeRafId) cancelAnimationFrame(writeRafId)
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
        if (wsRef.current === activeSock) {
          wsRef.current = null
        }
        activeSock = null
      }
    }
    // 仅在底层 shellId / wsUrl 切换时平滑重附 WebSocket
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shellId, wsUrl])

  // 可见性切换：接入 WebGL LRU 池（不立即销毁隐藏实例，切回 0ms 零闪烁）
  useEffect(() => {
    const term = termRef.current
    if (!term) return

    if (visible) {
      acquireWebgl(webglPoolKey, term)
      setWebglVisible(webglPoolKey, true)
      const id = requestAnimationFrame(() => {
        performFit(true, false)
        if (focusedRef.current) {
          const activeEl = document.activeElement as HTMLElement | null
          const activeTag = activeEl?.tagName
          const isInputActive =
            activeTag === 'INPUT' ||
            activeTag === 'TEXTAREA' ||
            activeTag === 'SELECT' ||
            Boolean(activeEl?.isContentEditable || activeEl?.closest('.cm-editor'))
          if (!isInputActive) {
            termRef.current?.focus()
          }
        }
      })
      return () => cancelAnimationFrame(id)
    }

    setWebglVisible(webglPoolKey, false)
    clearGhostSuggestion()
    setContextMenu(null)
    setPathMenu(null)
    setSelectionBar(null)
  }, [visible, webglPoolKey, performFit, clearGhostSuggestion])

  // 聚焦态变化时把输入焦点交给终端（仅当无弹窗或内联编辑器占位时）
  useEffect(() => {
    if (!visible || !focused) return
    const id = requestAnimationFrame(() => {
      const activeEl = document.activeElement as HTMLElement | null
      const activeTag = activeEl?.tagName
      if (
        activeTag === 'INPUT' ||
        activeTag === 'TEXTAREA' ||
        activeTag === 'SELECT' ||
        activeEl?.isContentEditable ||
        activeEl?.closest('.cm-editor')
      ) {
        return
      }
      termRef.current?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [visible, focused])

  // 终端外观与偏好热更新（尊重 terminalCursorBlink、新字体粗细/字距、行内联想开关、语义高亮与临时缩放）
  useEffect(() => {
    const resolvedTheme = resolveEffectiveTerminalTheme({
      theme: prefs.theme,
      accentColor: prefs.accentColor
    })

    if (!highlighterRef.current) {
      highlighterRef.current = new TerminalSemanticHighlighter(
        resolvedTheme.mode,
        prefs.terminalHighlightRules,
        resolvedTheme.terminal
      )
    } else {
      highlighterRef.current.updateConfig(
        resolvedTheme.mode,
        prefs.terminalHighlightRules,
        resolvedTheme.terminal
      )
      if (prefs.terminalHighlightEnabled === false) {
        highlighterRef.current.reset()
      }
    }

    const term = termRef.current
    if (!term) return
    term.options.theme = withSeamlessRulerTheme(resolvedTheme.terminal)
    term.options.fontSize = zoomFontSizeRef.current ?? (prefs.fontSize || 14)
    term.options.fontFamily = resolveTerminalFontFamily(prefs.fontFamily)
    term.options.fontWeight = resolveTerminalFontWeight(prefs.terminalFontWeight, '400')
    term.options.fontWeightBold = resolveTerminalFontWeight(prefs.terminalFontWeightBold, '600')
    term.options.letterSpacing = resolveTerminalLetterSpacing(prefs.terminalLetterSpacing)
    term.options.lineHeight = resolveTerminalLineHeight(prefs.terminalLineHeight)
    term.options.cursorStyle = prefs.terminalCursorStyle || 'block'
    term.options.cursorBlink = prefs.terminalCursorBlink
    term.options.scrollback = prefs.scrollback || 3000
    if (prefs.terminalInlineGhost === false) {
      clearGhostSuggestion()
    }
    performFit(true, false)
  }, [
    prefs.theme,
    prefs.accentColor,
    prefs.fontSize,
    prefs.fontFamily,
    prefs.terminalFontWeight,
    prefs.terminalFontWeightBold,
    prefs.terminalLetterSpacing,
    prefs.terminalInlineGhost,
    prefs.terminalHighlightEnabled,
    prefs.terminalHighlightRules,
    prefs.terminalLineHeight,
    prefs.terminalCursorStyle,
    prefs.terminalCursorBlink,
    prefs.scrollback,
    performFit,
    clearGhostSuggestion
  ])

  // 自动重连指数退避（3s -> 6s -> 12s，可取消）
  const isSessionDisconnected = sessionStatus === 'disconnected' || sessionStatus === 'error'
  const isShellMissingOrExited = !isSessionDisconnected && (exited || !wsUrl)
  const showDisconnectBanner = isSessionDisconnected || exited || !wsUrl

  useEffect(() => {
    if (!isSessionDisconnected || !isPrimaryReconnectPane) {
      setAutoReconnectCountdown(null)
      if (sessionStatus === 'connected') {
        setAutoReconnectAttempt(0)
        setAutoReconnectCancelled(false)
      }
      return
    }
    if (!prefs.autoReconnect || autoReconnectCancelled || reconnecting) {
      setAutoReconnectCountdown(null)
      return
    }
    if (autoReconnectAttempt >= AUTO_RECONNECT_DELAYS.length) {
      setAutoReconnectCountdown(null)
      return
    }

    const totalSec = AUTO_RECONNECT_DELAYS[autoReconnectAttempt]
    setAutoReconnectCountdown(totalSec)
    let remaining = totalSec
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

    return () => clearInterval(timer)
  }, [
    isSessionDisconnected,
    isPrimaryReconnectPane,
    sessionStatus,
    prefs.autoReconnect,
    autoReconnectCancelled,
    autoReconnectAttempt,
    reconnecting,
    triggerReconnect
  ])

  // 全局关闭右键菜单、路径菜单与选区悬浮微条
  useEffect(() => {
    if (!contextMenu && !pathMenu && !selectionBar) return
    const closeAll = () => {
      setContextMenu(null)
      setPathMenu(null)
      setSelectionBar(null)
    }
    const onKeyDown = () => {
      setSelectionBar(null)
    }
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

  // 选中即复制（copyOnSelect）+ 克制精致的选区悬浮微操作条
  const handleMouseUp = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      const term = termRef.current
      if (!term || !term.hasSelection()) {
        setSelectionBar(null)
        return
      }
      const sel = term.getSelection()
      if (!sel || !sel.trim()) {
        setSelectionBar(null)
        return
      }

      if (prefsRef.current.copyOnSelect) {
        void copyTextCrossPlatform(sel).then((ok) => {
          if (ok) showQuickBadge('已复制')
        })
      }

      const wrapper = wrapperRef.current
      if (wrapper) {
        const rect = wrapper.getBoundingClientRect()
        const isPath = looksLikeSelectionPath(sel)
        const pillW = isPath ? 286 : 196
        const mouseY = e.clientY - rect.top
        const rawX = e.clientX - rect.left - pillW / 2
        const clampedX = Math.max(10, Math.min(rawX, Math.max(10, rect.width - pillW - 10)))
        // 优先浮在选区下方约 6px，避免遮挡上一行命令；仅当靠近终端底缘空间不足 44px 时自动翻转到上方
        const spaceBelow = rect.height - mouseY
        const clampedY =
          spaceBelow >= 44
            ? Math.min(rect.height - 34, mouseY + 14)
            : Math.max(8, mouseY - 40)
        setSelectionBar({ x: clampedX, y: clampedY, text: sel, isPath })
      }
    },
    [showQuickBadge]
  )

  // 三模式右键菜单（menu / smart / paste）
  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault()
      setPathMenu(null)
      setSelectionBar(null)
      const mode = prefsRef.current.rightClickAction

      if (mode === 'paste') {
        triggerClipboardPaste()
        return
      }

      if (mode === 'smart' && !e.shiftKey) {
        const term = termRef.current
        if (term?.hasSelection()) {
          triggerCopySelection(true)
        } else {
          triggerClipboardPaste()
        }
        return
      }

      const pos = clampMenuPosition(e.clientX, e.clientY, 216, 408)
      setContextMenu(pos)
    },
    [triggerClipboardPaste, triggerCopySelection]
  )

  // 将选区内容（超 200 行时截断仅保留末尾 200 行）连同主机名与当前目录送往 AI 助手
  const triggerAskAi = useCallback((rawText: string) => {
    const cleaned = rawText.replace(/\r\n/g, '\n')
    if (!cleaned.trim()) return
    const lines = cleaned.split('\n')
    const truncated = lines.length > MAX_ASK_AI_LINES
    const text = truncated ? lines.slice(-MAX_ASK_AI_LINES).join('\n') : cleaned
    const curSessionId = sessionIdRef.current
    const curShellId = shellIdRef.current
    const trackedCwd =
      curShellId && curSessionId
        ? useTelemetryStore.getState().cwdByShell[makeShellCwdKey(curSessionId, curShellId)]
        : undefined
    const fallbackCwd = curSessionId
      ? useSessionsStore.getState().sessionById[curSessionId]?.initialCwd
      : undefined
    const cwd = trackedCwd || fallbackCwd || ''
    window.dispatchEvent(
      new CustomEvent(ASK_AI_EVENT, {
        detail: {
          text,
          sessionId: curSessionId,
          hostName: hostNameRef.current || '',
          cwd
        }
      })
    )
    if (truncated) {
      toast.info(`已截取选区末尾 ${MAX_ASK_AI_LINES} 行发送给 AI 助手`)
    }
  }, [])

  // 拖拽远端文件路径到终端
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
      if (!remotePath) {
        remotePath = e.dataTransfer.getData('text/plain') || ''
      }
      if (!remotePath) return
      const snippet = `${quoteShellPath(remotePath)} `
      sendRawInput(snippet)
      broadcastIfNeeded(snippet)
      termRef.current?.focus()
    },
    [broadcastIfNeeded, sendRawInput]
  )

  // 右键菜单执行动作
  const runSplitFromMenu = useCallback(async (direction: 'horizontal' | 'vertical') => {
    setContextMenu(null)
    const tabId = resolveTabIdForPane(paneIdRef.current)
    const targetPaneId = paneIdRef.current
    if (!tabId || !targetPaneId) {
      toast.warning('当前窗格暂不支持分屏')
      return
    }
    try {
      const term = termRef.current
      await useSessionsStore.getState().splitPane(tabId, targetPaneId, direction, {
        cols: term?.cols,
        rows: term?.rows
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const runSyncSftpCwd = useCallback(async () => {
    setContextMenu(null)
    const curShellId = shellIdRef.current
    const key = curShellId ? makeShellCwdKey(sessionId, curShellId) : ''
    let cwd = key ? useTelemetryStore.getState().cwdByShell[key] || '' : ''
    if (!cwd && curShellId) {
      try {
        cwd = await backendApi.getShellCwd(sessionId, curShellId)
      } catch {
        cwd = ''
      }
    }
    if (!cwd) {
      cwd = useSessionsStore.getState().sessionById[sessionId]?.initialCwd || '/'
    }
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
        // 无法 stat 时按常规路径推断父目录
      }
      navigateSftpToDir(sessionId, targetDir)
      showQuickBadge('已定位左侧')
    },
    [sessionId, showQuickBadge]
  )

  const handleEditRemotePath = useCallback(
    (remotePath: string) => {
      setPathMenu(null)
      const name = remotePath.split('/').filter(Boolean).pop()
      useUiStore.getState().openFileEditor(sessionId, remotePath, name)
    },
    [sessionId]
  )

  const hasSelection = Boolean(termRef.current?.hasSelection())
  const searchCountLabel = !searchQuery
    ? ''
    : searchStats.count > 0
      ? `${searchStats.index >= 0 ? searchStats.index + 1 : 0} / ${searchStats.count}`
      : '0 / 0'

  return (
    <div
      ref={wrapperRef}
      className={cn(
        'relative flex h-full w-full flex-col overflow-hidden bg-terminal',
        dropHint && 'ring-2 ring-inset ring-primary/80'
      )}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onMouseUp={handleMouseUp}
      onContextMenu={handleContextMenu}
    >
      {/* 推流式 32px 极细断连 / 重连条（位于终端上方普通流中，100% 不压盖前两行日志文字） */}
      {showDisconnectBanner && (
        <div
          className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-[var(--status-warning-bg)] px-2.5 text-sm select-none"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {isSessionDisconnected && !isPrimaryReconnectPane ? (
            <span className="truncate text-warning">连接已断开，等待主窗格重连</span>
          ) : (
            <>
              <span className="min-w-0 truncate font-medium text-warning">
                {reconnecting
                  ? '正在重新连接...'
                  : autoReconnectCountdown !== null
                    ? `${autoReconnectCountdown}s 后自动重连`
                    : exitReason || (exitCode === 0 ? '终端已退出' : '会话连接已断开')}
              </span>

              <div className="flex shrink-0 items-center gap-1.5">
                {autoReconnectCountdown !== null && (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setAutoReconnectCancelled(true)
                      setAutoReconnectCountdown(null)
                    }}
                  >
                    取消
                  </Button>
                )}

                {isShellMissingOrExited && onReopen ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => void onReopen()}
                  >
                    <RotateCcw className="size-3.5" />
                    <span>重新打开终端</span>
                  </Button>
                ) : (
                  <Button
                    size="xs"
                    disabled={reconnecting}
                    onClick={() => void triggerReconnect()}
                  >
                    <PlugZap className="size-3.5" />
                    <span>{reconnecting ? '重连中' : '立即重连 (Enter)'}</span>
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* 终端主视区（桌面端舒适呼吸留白 px-4 py-3，移动端紧凑 px-2.5 py-2；FitAddon 测算纯内嵌容器确保 0 裁切） */}
      <div className="relative min-h-0 flex-1 bg-terminal px-2.5 py-2 sm:px-4 sm:py-3">
        {/* 拖拽远端路径提示 */}
        {dropHint && (
          <div className="pointer-events-none absolute right-3 top-2 z-20 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface-3 px-2.5 py-1 text-sm font-medium text-foreground shadow-[var(--shadow-popover)]">
            <FileUp className="size-3.5 text-muted-foreground" />
            <span>释放以插入远端路径</span>
          </div>
        )}

        {/* 终端内搜索增强浮层 */}
        {searchOpen && (
          <div
            className="absolute right-3 top-2 z-20 flex items-center gap-1 rounded-lg border border-line bg-surface-3 p-1 shadow-[var(--shadow-popover)]"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <Input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="查找终端输出..."
              className="h-6 w-44 px-2 text-sm"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  runSearch(e.shiftKey ? 'prev' : 'next')
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  closeSearchOverlay()
                }
              }}
            />

            {searchCountLabel && (
              <span
                className={cn(
                  'min-w-[44px] px-1 text-center font-mono text-xs tabular-nums',
                  searchStats.count === 0 ? 'text-danger' : 'text-muted-foreground'
                )}
              >
                {searchCountLabel}
              </span>
            )}

            <Button
              variant="ghost"
              size="icon-xs"
              aria-pressed={searchCaseSensitive}
              title="区分大小写"
              className="font-mono text-xs"
              onClick={() => setSearchCaseSensitive((v) => !v)}
            >
              Aa
            </Button>

            <Button
              variant="ghost"
              size="icon-xs"
              aria-pressed={searchWholeWord}
              title="全词匹配"
              className="font-mono text-xs"
              onClick={() => setSearchWholeWord((v) => !v)}
            >
              W
            </Button>

            <Button
              variant="ghost"
              size="icon-xs"
              aria-pressed={searchRegex}
              title="正则表达式"
              className="font-mono text-xs"
              onClick={() => setSearchRegex((v) => !v)}
            >
              .*
            </Button>

            <div className="ml-0.5 flex items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon-xs"
                title="上一个 (Shift+Enter)"
                onClick={() => runSearch('prev')}
              >
                <ChevronUp className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                title="下一个 (Enter)"
                onClick={() => runSearch('next')}
              >
                <ChevronDown className="size-3.5" />
              </Button>
              <Button variant="ghost" size="icon-xs" title="关闭 (Esc)" onClick={closeSearchOverlay}>
                <X className="size-3" />
              </Button>
            </div>
          </div>
        )}

        {/* 滚轮 / 快捷键缩放瞬态字号浮标 */}
        {zoomBadge && (
          <div className="pointer-events-none absolute left-1/2 top-3 z-20 -translate-x-1/2 rounded-lg border border-line bg-surface-3 px-2.5 py-1 font-mono text-sm font-medium text-foreground shadow-[var(--shadow-popover)]">
            {zoomBadge}
          </div>
        )}

        {/* 选中即复制 / 轻量操作反馈徽章 */}
        {copyBadge && (
          <div className="pointer-events-none absolute bottom-2 right-3 z-20 inline-flex items-center gap-1 rounded-md border border-line bg-surface-3 px-2 py-0.5 text-xs font-medium text-success shadow-[var(--shadow-popover)]">
            <Check className="size-3" />
            <span>{copyBadge}</span>
          </div>
        )}

        {/* Ctrl+点击链接提示 */}
        {linkHoverHint && !copyBadge && (
          <div className="pointer-events-none absolute bottom-2 right-3 z-20 rounded-md border border-line bg-surface-3 px-2 py-0.5 text-xs text-muted-foreground shadow-[var(--shadow-popover)]">
            {linkHoverHint}
          </div>
        )}

        {/* 终端 DOM 宿主（纯净无外加 padding + .arc-terminal-touch 触控滚屏优化，确保 FitAddon 精确测算零裁切） */}
        <div
          ref={containerRef}
          data-pane-id={paneId}
          data-shell-id={shellId}
          data-broadcast={inBroadcast ? 'true' : undefined}
          className="arc-terminal-touch h-full w-full overflow-hidden bg-terminal"
        />
      </div>

      {/* 选中文本克制悬浮微操作条 */}
      {selectionBar && visible && !contextMenu && !pathMenu && (
        <div
          className="absolute z-20 inline-flex h-7 items-center gap-0.5 rounded-lg border border-line bg-surface-3 px-1 text-sm text-foreground shadow-[var(--shadow-popover)]"
          style={{ left: `${selectionBar.x}px`, top: `${selectionBar.y}px` }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              const target = selectionBar.text
              setSelectionBar(null)
              void copyTextCrossPlatform(target).then((ok) => {
                if (ok) showQuickBadge('已复制')
              })
              termRef.current?.focus()
            }}
          >
            <ClipboardCopy className="size-3.5" />
            <span>复制</span>
          </Button>

          {selectionBar.isPath && (
            <Button
              variant="ghost"
              size="xs"
              className="text-foreground"
              onClick={() => {
                const resolved = resolveTerminalPath(
                  selectionBar.text,
                  sessionId,
                  shellId
                )
                setSelectionBar(null)
                if (resolved) {
                  const isFile = looksLikeRemoteFile(resolved)
                  dispatchSftpReveal(sessionId, resolved, false)
                  showQuickBadge(isFile ? '已在左侧定位文件' : '已在左侧定位目录')
                }
                termRef.current?.focus()
              }}
            >
              <FolderSync className="size-3.5" />
              <span>左侧定位</span>
            </Button>
          )}

          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              const target = selectionBar.text
              setSelectionBar(null)
              triggerAskAi(target)
            }}
          >
            <Bot className="size-3.5" />
            <span>问 AI</span>
          </Button>

          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              const q = selectionBar.text.replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
              setSelectionBar(null)
              if (q) {
                setSearchQuery(q)
                setSearchOpen(true)
                requestAnimationFrame(() => {
                  searchInputRef.current?.focus()
                  searchInputRef.current?.select()
                })
              }
            }}
          >
            <Search className="size-3.5" />
            <span>搜索</span>
          </Button>
        </div>
      )}

      {/* 本地命令历史行内灰色联想提示（按 → 采纳，受 prefs.terminalInlineGhost 控制） */}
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

      {/* 单实例终端右键菜单 */}
      {contextMenu && (
        <div
          role="menu"
          className="fixed z-50 w-52 rounded-lg border border-line bg-surface-3 p-1 text-base text-foreground shadow-[var(--shadow-popover)]"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <MenuAction
            icon={<ClipboardCopy className="size-3.5" />}
            label="复制"
            shortcut={shortcutHint(resolvedBindings['terminal.copy'])}
            disabled={!hasSelection}
            onClick={() => {
              triggerCopySelection(false)
              setContextMenu(null)
              termRef.current?.focus()
            }}
          />
          <MenuAction
            icon={<Bot className="size-3.5" />}
            label="问 AI 助手"
            disabled={!hasSelection}
            onClick={() => {
              const sel = termRef.current?.getSelection() ?? ''
              setContextMenu(null)
              if (sel.trim()) {
                triggerAskAi(sel)
              }
            }}
          />
          <MenuAction
            icon={<ClipboardPaste className="size-3.5" />}
            label="粘贴"
            shortcut={shortcutHint(resolvedBindings['terminal.paste'])}
            onClick={() => {
              setContextMenu(null)
              triggerClipboardPaste()
            }}
          />
          <MenuAction
            icon={<SquareCheckBig className="size-3.5" />}
            label="全选"
            onClick={() => {
              termRef.current?.selectAll()
              setContextMenu(null)
              termRef.current?.focus()
            }}
          />
          <MenuAction
            icon={<Eraser className="size-3.5" />}
            label="清屏"
            shortcut={shortcutHint(resolvedBindings['terminal.clear'])}
            onClick={() => {
              termRef.current?.clear()
              setContextMenu(null)
              termRef.current?.focus()
            }}
          />
          <MenuAction
            icon={<Search className="size-3.5" />}
            label="查找"
            shortcut={shortcutHint(resolvedBindings['terminal.search'])}
            onClick={() => {
              setContextMenu(null)
              openSearchOverlay()
            }}
          />
          <MenuAction
            icon={<Download className="size-3.5" />}
            label="导出终端日志"
            shortcut={shortcutHint(resolvedBindings['terminal.exportLog'])}
            onClick={() => {
              setContextMenu(null)
              void exportTerminalLog()
            }}
          />

          <div className="my-1 h-px bg-line-subtle" />

          <MenuAction
            icon={<Columns2 className="size-3.5" />}
            label="向右分屏"
            shortcut={shortcutHint(resolvedBindings['pane.splitRight'])}
            onClick={() => void runSplitFromMenu('horizontal')}
          />
          <MenuAction
            icon={<Rows2 className="size-3.5" />}
            label="向下分屏"
            shortcut={shortcutHint(resolvedBindings['pane.splitDown'])}
            onClick={() => void runSplitFromMenu('vertical')}
          />
          <MenuAction
            icon={<BookMarked className="size-3.5" />}
            label="快捷命令"
            shortcut={shortcutHint(resolvedBindings['terminal.snippets'])}
            onClick={() => {
              setContextMenu(null)
              window.dispatchEvent(
                new CustomEvent(OPEN_SNIPPETS_EVENT, {
                  detail: { sessionId, shellId, forceOpen: true }
                })
              )
            }}
          />
          <MenuAction
            icon={<FolderSync className="size-3.5" />}
            label="SFTP 同步当前目录"
            onClick={() => void runSyncSftpCwd()}
          />

          <div className="my-1 h-px bg-line-subtle" />

          <MenuAction
            icon={<PlugZap className="size-3.5" />}
            label="原地重连"
            onClick={() => {
              setContextMenu(null)
              void triggerReconnect()
            }}
          />
          <MenuAction
            icon={<CopyPlus className="size-3.5" />}
            label="复制会话"
            onClick={() => void runDuplicateSession()}
          />
        </div>
      )}

      {/* Ctrl+点击远端路径操作小菜单 */}
      {pathMenu && (
        <div
          role="menu"
          className="fixed z-50 w-52 rounded-lg border border-line bg-surface-3 p-1 text-base text-foreground shadow-[var(--shadow-popover)]"
          style={{ left: `${pathMenu.x}px`, top: `${pathMenu.y}px` }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="mb-1 truncate rounded-md bg-hover px-2 py-1 font-mono text-xs text-muted-foreground">
            {pathMenu.path}
          </div>
          <MenuAction
            icon={<FolderSync className="size-3.5" />}
            label="定位到 SFTP"
            onClick={() => void handleLocatePathInSftp(pathMenu.path)}
          />
          <MenuAction
            icon={<FileCode2 className="size-3.5" />}
            label="在线编辑"
            onClick={() => handleEditRemotePath(pathMenu.path)}
          />
          <MenuAction
            icon={<ClipboardCopy className="size-3.5" />}
            label="复制路径"
            onClick={() => {
              const target = pathMenu.path
              setPathMenu(null)
              void copyTextCrossPlatform(target).then((ok) => {
                if (ok) showQuickBadge('已复制路径')
              })
            }}
          />
        </div>
      )}
    </div>
  )
})

function MenuAction({
  icon,
  label,
  shortcut,
  disabled = false,
  onClick
}: {
  icon: React.ReactNode
  label: string
  shortcut?: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-sm transition-colors duration-150',
        disabled
          ? 'cursor-not-allowed opacity-45'
          : 'text-foreground hover:bg-hover'
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="text-muted-foreground">{icon}</span>
        <span className="truncate">{label}</span>
      </span>
      {shortcut && (
        <span className="shrink-0 font-mono text-xs text-subtle-foreground">{shortcut}</span>
      )}
    </button>
  )
}
