import type { ILink, ILinkProvider, Terminal, ITheme } from '@xterm/xterm'
import { formatShortcutDisplay } from '@/lib/keybindings'
import { modKeyLabel, triggerHapticTick } from '@/lib/platform'
import { useHostsStore } from '@/stores/hostsStore'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import type { TerminalFontWeight } from '@/types/arcssh'

export const OPEN_SNIPPETS_EVENT = 'arcssh:open-snippets'
export const EXPORT_TERMINAL_LOG_EVENT = 'arcssh:export-terminal-log'
export const SFTP_REVEAL_EVENT = 'arcssh:sftp-reveal'
export const SFTP_CD_TERMINAL_EVENT = 'arcssh:sftp-cd-terminal'
export const ASK_AI_EVENT = 'arcssh:ask-ai'
export const OSC_7337_EVENT = 'arcssh:osc-7337'
export const OPEN_SESSION_LOGS_EVENT = 'arcssh:open-session-logs'
export const OPEN_MUX_MODAL_EVENT = 'arcssh:open-mux-modal'

const DEFAULT_TERMINAL_FONT_FAMILY =
  "'JetBrains Mono', 'Cascadia Code', 'Cascadia Mono', 'Fira Code', 'Sarasa Mono SC', 'SF Mono', Menlo, Consolas, monospace"
const LEGACY_DEFAULT_FONT_FAMILY = "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace"

export const PASSWORD_PROMPT_RE =
  /(?:^|\n|\r)\s*(?:\[sudo\]\s*)?(?:enter\s+)?(?:password|passphrase|pin|passcode|otp|verification\s+code|secret|私钥口令|密码|验证码)[^:\n]{0,40}:\s*$/i

export const REMOTE_PATH_RE =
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
  'normal', 'bold', '100', '200', '300', '400', '500', '600', '700', '800', '900'
])

export function resolveTerminalFontFamily(configured?: string): string {
  const trimmed = configured?.trim()
  if (!trimmed || trimmed === LEGACY_DEFAULT_FONT_FAMILY) {
    return DEFAULT_TERMINAL_FONT_FAMILY
  }
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      if ((p.startsWith("'") && p.endsWith("'")) || (p.startsWith('"') && p.endsWith('"')) || !/\s/.test(p)) {
        return p
      }
      return `'${p.replace(/'/g, "\\'")}'`
    })
  if (parts.length === 0) return DEFAULT_TERMINAL_FONT_FAMILY
  return parts.some((p) => p.toLowerCase() === 'monospace')
    ? parts.join(', ')
    : `${parts.join(', ')}, monospace`
}

export function resolveTerminalLineHeight(configured?: number): number {
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    return Math.max(1.0, Math.min(2.0, Number(configured.toFixed(2))))
  }
  return 1.25
}

export function resolveTerminalFontWeight(
  configured: TerminalFontWeight | string | undefined,
  fallback: TerminalFontWeight
): TerminalFontWeight {
  return configured && VALID_FONT_WEIGHTS.has(configured as TerminalFontWeight)
    ? (configured as TerminalFontWeight)
    : fallback
}

export function resolveTerminalLetterSpacing(configured?: number): number {
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    return Math.max(-2, Math.min(6, Math.round(configured)))
  }
  return 0
}

export function withSeamlessRulerTheme(theme: ITheme): ITheme {
  return { ...theme, overviewRulerBorder: theme.background || '#101114' }
}

export function stripPathDecorations(raw: string): string {
  let s = raw.trim()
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
  return s.replace(/[;,]+$/, '').replace(/:\d+(?::\d+)?$/, '')
}

function normalizePosixPath(input: string): string {
  const stack: string[] = []
  for (const part of input.split('/')) {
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
  if (sess?.initialCwd && sess.initialCwd.startsWith('/')) {
    if (sess.initialCwd === '/root' || sess.initialCwd.startsWith('/root/')) return '/root'
    const initHome = sess.initialCwd.match(/^(\/home\/[^/]+)(?:\/|$)/)
    if (initHome) return initHome[1]
  }
  if (sess?.username === 'root') return '/root'
  if (sess?.username) return `/home/${sess.username}`
  return '/'
}

export function getCurrentTrackedCwd(sessionId: string, shellId: string): string {
  if (shellId) {
    const tracked = useTelemetryStore.getState().cwdByShell[makeShellCwdKey(sessionId, shellId)]
    if (tracked) return tracked
  }
  const sess = useSessionsStore.getState().sessionById[sessionId]
  return sess?.initialCwd || inferHomeDir(sessionId, '')
}

export function resolveTerminalPath(raw: string, sessionId: string, shellId: string): string {
  const cleaned = stripPathDecorations(raw)
  if (!cleaned) return ''
  const cwd = getCurrentTrackedCwd(sessionId, shellId)
  if (cleaned.startsWith('/')) return normalizePosixPath(cleaned)
  if (cleaned === '~') return inferHomeDir(sessionId, cwd)
  if (cleaned.startsWith('~/')) {
    return normalizePosixPath(`${inferHomeDir(sessionId, cwd)}/${cleaned.slice(2)}`)
  }
  const base = cwd && cwd.startsWith('/') ? cwd : '/'
  return normalizePosixPath(`${base}/${cleaned}`)
}

export function looksLikeRemoteFile(rawPath: string): boolean {
  const cleaned = stripPathDecorations(rawPath)
  if (!cleaned || cleaned.endsWith('/')) return false
  const base = cleaned.split('/').pop() || ''
  if (!base || base === '.' || base === '..') return false
  return FILE_EXT_RE.test(base) || KNOWN_PLAIN_FILENAMES.has(base)
}

export function isIpv4OrVersion(token: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(token) || /^v?\d+(?:\.\d+){1,3}$/i.test(token)
}

export function looksLikeSelectionPath(raw: string): boolean {
  if (!raw || /[\r\n]/.test(raw)) return false
  const cleaned = stripPathDecorations(raw)
  if (!cleaned || cleaned.length > 240) return false
  if (/\s/.test(cleaned) || /^https?:\/\//i.test(cleaned) || isIpv4OrVersion(cleaned)) return false
  if (cleaned === '~' || cleaned.startsWith('~/')) return true
  if (cleaned.startsWith('/') && cleaned.length > 1) return true
  if (cleaned.startsWith('./') || cleaned.startsWith('../')) return true
  if (cleaned.includes('/') && /^[A-Za-z0-9._@+/-]+$/.test(cleaned)) return true
  if (looksLikeRemoteFile(cleaned)) return true
  return (
    /^[A-Za-z0-9._@-]{2,64}$/.test(cleaned) &&
    !/^\d+$/.test(cleaned) &&
    !NON_PATH_SHELL_WORDS.has(cleaned)
  )
}

export function dispatchSftpReveal(sessionId: string, path: string, openEditor = false): void {
  if (!sessionId || !path) return
  window.dispatchEvent(new CustomEvent(SFTP_REVEAL_EVENT, { detail: { sessionId, path, openEditor } }))
}

export interface TerminalDimensions {
  cols: number
  rows: number
}

const dimensionsMap = new Map<string, TerminalDimensions>()
const dimensionsListeners = new Map<string, Set<() => void>>()

function notifyDimensionListeners(shellId: string): void {
  const listeners = dimensionsListeners.get(shellId)
  if (!listeners) return
  for (const fn of listeners) fn()
}

export function updateTerminalDimensions(shellId: string, cols: number, rows: number): void {
  if (!shellId || cols <= 0 || rows <= 0) return
  const prev = dimensionsMap.get(shellId)
  if (prev && prev.cols === cols && prev.rows === rows) return
  dimensionsMap.set(shellId, { cols, rows })
  notifyDimensionListeners(shellId)
}

export function clearTerminalDimensions(shellId: string): void {
  if (!shellId) return
  dimensionsMap.delete(shellId)
  notifyDimensionListeners(shellId)
}

export function getTerminalDimensions(shellId: string): TerminalDimensions | undefined {
  return shellId ? dimensionsMap.get(shellId) : undefined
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

export function clampMenuPosition(x: number, y: number, width: number, height: number) {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  return {
    x: Math.max(8, Math.min(x, vw - width - 8)),
    y: Math.max(8, Math.min(y, vh - height - 8))
  }
}

export function formatNowTime(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function buildLogFileName(hostName?: string): string {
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

export function extractTerminalLogText(term: Terminal): string {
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

export function triggerBrowserTextDownload(fileName: string, content: string): void {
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

export function resolveTabIdForPane(paneId?: string): string | null {
  const state = useSessionsStore.getState()
  if (paneId) {
    for (const tab of state.tabs) {
      if (collectLeafPanes(tab.root).some((l) => l.paneId === paneId)) return tab.tabId
    }
  }
  return state.activeTabId
}

export function isPaneInBroadcastTargets(paneId?: string): boolean {
  const state = useSessionsStore.getState()
  if (!state.broadcast.enabled || state.broadcast.inputMode !== 'realtime') return false
  if (state.broadcast.mode === 'tab') {
    const activeTab = state.tabs.find((t) => t.tabId === state.activeTabId)
    if (!activeTab) return false
    return !paneId || collectLeafPanes(activeTab.root).some((l) => l.paneId === paneId)
  }
  return Boolean(paneId && state.broadcast.targetPaneIds.includes(paneId))
}

export function hasProductionPasteTarget(hostId: string | undefined, inBroadcast: boolean): boolean {
  const hostsList = useHostsStore.getState().hosts
  if (hostId && hostsList.find((h) => h.id === hostId)?.isProduction) return true
  if (!inBroadcast) return false
  const prodHostIds = new Set(hostsList.filter((h) => h.isProduction).map((h) => h.id))
  if (prodHostIds.size === 0) return false
  const sState = useSessionsStore.getState()
  if (sState.broadcast.mode === 'tab') {
    const tab = sState.tabs.find((t) => t.tabId === sState.activeTabId)
    return Boolean(
      tab &&
        collectLeafPanes(tab.root).some((leaf) => {
          const hid = sState.sessionById[leaf.sessionId]?.hostId
          return Boolean(hid && prodHostIds.has(hid))
        })
    )
  }
  const targetSet = new Set(sState.broadcast.targetPaneIds)
  return sState.tabs.some((t) =>
    collectLeafPanes(t.root).some((leaf) => {
      if (!targetSet.has(leaf.paneId)) return false
      const hid = sState.sessionById[leaf.sessionId]?.hostId
      return Boolean(hid && prodHostIds.has(hid))
    })
  )
}

export function navigateSftpToDir(sessionId: string, dirPath: string): void {
  const cleaned = dirPath.trim()
  if (!cleaned) return
  useSessionsStore.setState((s) => ({
    panesBySession: {
      ...s.panesBySession,
      [sessionId]: { ...(s.panesBySession[sessionId] ?? { showMonitor: false }), showFiles: true }
    },
    targetDirBySession: {
      ...s.targetDirBySession,
      [sessionId]: { path: cleaned, nonce: Date.now() }
    }
  }))
}

export function parentDirOf(remotePath: string): string {
  const cleaned = remotePath.replace(/\/+$/, '')
  if (!cleaned || cleaned === '/') return '/'
  const idx = cleaned.lastIndexOf('/')
  return idx <= 0 ? '/' : cleaned.slice(0, idx)
}

export function extractNextWordSegment(suffix: string): string {
  const match = suffix.match(/^\s*\S+/)
  return match ? match[0] : suffix
}

export function shortcutHint(binding: string | undefined): string | undefined {
  if (!binding) return undefined
  const formatted = formatShortcutDisplay(binding)
  return formatted === '未绑定' ? undefined : formatted
}

export function isEditableElementActive(): boolean {
  const activeEl = document.activeElement as HTMLElement | null
  if (!activeEl) return false
  const tag = activeEl.tagName
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    activeEl.isContentEditable ||
    Boolean(activeEl.closest('.cm-editor'))
  )
}

export interface TerminalDisplayPrefs {
  fontSize?: number
  fontFamily?: string
  terminalFontWeight?: TerminalFontWeight
  terminalFontWeightBold?: TerminalFontWeight
  terminalLetterSpacing?: number
  terminalLineHeight?: number
  terminalCursorStyle?: 'block' | 'underline' | 'bar'
  terminalCursorBlink?: boolean
  scrollback?: number
}

export function applyTerminalDisplayOptions(
  term: Terminal,
  prefs: TerminalDisplayPrefs,
  terminalTheme: ITheme,
  zoomFontSize: number | null
): void {
  term.options.theme = withSeamlessRulerTheme(terminalTheme)
  term.options.fontSize = zoomFontSize ?? (prefs.fontSize || 14)
  term.options.fontFamily = resolveTerminalFontFamily(prefs.fontFamily)
  term.options.fontWeight = resolveTerminalFontWeight(prefs.terminalFontWeight, '400')
  term.options.fontWeightBold = resolveTerminalFontWeight(prefs.terminalFontWeightBold, '600')
  term.options.letterSpacing = resolveTerminalLetterSpacing(prefs.terminalLetterSpacing)
  term.options.lineHeight = resolveTerminalLineHeight(prefs.terminalLineHeight)
  term.options.cursorStyle = prefs.terminalCursorStyle || 'block'
  term.options.cursorBlink = prefs.terminalCursorBlink
  term.options.scrollback = prefs.scrollback || 3000
}

const ARCHIVE_EXT_RE = /\.(?:tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|tar|zip)$/i

export function isSupportedArchiveName(raw: string): boolean {
  const cleaned = stripPathDecorations(raw)
  if (!cleaned || cleaned.endsWith('/') || /\s/.test(cleaned)) return false
  return ARCHIVE_EXT_RE.test(cleaned)
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function resolveTerminalPathWithBase(
  raw: string,
  sessionId: string,
  shellId: string,
  baseCwdOverride?: string | null
): string {
  const cleaned = stripPathDecorations(raw)
  if (!cleaned) return ''
  const cwd =
    baseCwdOverride && baseCwdOverride.startsWith('/')
      ? baseCwdOverride
      : getCurrentTrackedCwd(sessionId, shellId)
  if (cleaned.startsWith('/')) return normalizePosixPath(cleaned)
  if (cleaned === '~') return inferHomeDir(sessionId, cwd)
  if (cleaned.startsWith('~/')) {
    return normalizePosixPath(`${inferHomeDir(sessionId, cwd)}/${cleaned.slice(2)}`)
  }
  const base = cwd && cwd.startsWith('/') ? cwd : '/'
  return normalizePosixPath(`${base}/${cleaned}`)
}

export function buildArchiveExtractCommand(absPath: string): string | null {
  const cleaned = absPath.trim()
  if (!cleaned || !cleaned.startsWith('/')) return null
  const lower = cleaned.toLowerCase()
  const parentDir = parentDirOf(cleaned)
  const quotedFile = shellSingleQuote(cleaned)
  const quotedDir = shellSingleQuote(parentDir)
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    return `tar -xvzf ${quotedFile} -C ${quotedDir}`
  }
  if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) {
    return `tar -xvjf ${quotedFile} -C ${quotedDir}`
  }
  if (lower.endsWith('.tar.xz')) {
    return `tar -xvJf ${quotedFile} -C ${quotedDir}`
  }
  if (lower.endsWith('.tar')) {
    return `tar -xvf ${quotedFile} -C ${quotedDir}`
  }
  if (lower.endsWith('.zip')) {
    return `unzip ${quotedFile} -d ${quotedDir}`
  }
  return null
}

/**
 * 检查终端光标前一格是否有非空字符，按需补前导空格防止与已输入内容粘连。
 */
export function formatCommandInsertionWithSpacing(term: Terminal, cmd: string): string {
  if (!cmd) return ''
  try {
    const buf = term.buffer.active
    const line = buf.getLine(buf.baseY + buf.cursorY)
    if (line && buf.cursorX > 0) {
      const prevCell = line.getCell(buf.cursorX - 1)
      const prevChars = prevCell?.getChars() || ''
      if (prevChars && !/\s/.test(prevChars)) {
        return ` ${cmd}`
      }
    }
  } catch {
    // 忽略只读缓冲区异常
  }
  return cmd
}

export function createTerminalPathLinkProvider(opts: {
  term: Terminal
  getSessionId: () => string
  getShellId: () => string
  getLineCwd?: (bufferLineZeroBased: number) => string | null
  isLocalSession?: () => boolean
  onInsertCommand?: (cmd: string) => void
  onOpenPathMenu: (pos: { x: number; y: number; path: string }) => void
  onQuickBadge: (text: string) => void
  onHoverHint: (hint: string | null) => void
}): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const line = opts.term.buffer.active.getLine(bufferLineNumber - 1)
      if (!line) return callback(undefined)
      const text = line.translateToString(true)
      if (!text.includes('/') && !text.includes('.')) return callback(undefined)

      const links: ILink[] = []
      REMOTE_PATH_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = REMOTE_PATH_RE.exec(text)) !== null) {
        const matchedToken = match[1]
        if (!matchedToken || isIpv4OrVersion(stripPathDecorations(matchedToken))) continue
        const startIdx = match.index + match[0].indexOf(matchedToken)
        if (/https?:\/\/[^\s]*$/i.test(text.slice(Math.max(0, startIdx - 16), startIdx))) {
          continue
        }
        const isArchive = isSupportedArchiveName(matchedToken)
        links.push({
          text: matchedToken,
          range: {
            start: { x: startIdx + 1, y: bufferLineNumber },
            end: { x: startIdx + matchedToken.length, y: bufferLineNumber }
          },
          activate(event, linkText) {
            if (!event.ctrlKey && !event.metaKey) return
            event.preventDefault()
            if (opts.isLocalSession?.()) return
            const sid = opts.getSessionId()
            const lineCwd = opts.getLineCwd?.(bufferLineNumber - 1)
            const resolved = resolveTerminalPathWithBase(linkText, sid, opts.getShellId(), lineCwd)
            if (!resolved) return
            if (event.shiftKey) {
              const pos = clampMenuPosition(event.clientX + 4, event.clientY + 4, 196, 124)
              opts.onOpenPathMenu({ x: pos.x, y: pos.y, path: resolved })
              return
            }
            if (
              isArchive &&
              opts.onInsertCommand &&
              opts.term.buffer.active.type === 'normal'
            ) {
              const extractCmd = buildArchiveExtractCommand(resolved)
              if (extractCmd) {
                opts.onInsertCommand(formatCommandInsertionWithSpacing(opts.term, extractCmd))
                opts.onQuickBadge('已填入解压命令（未回车）')
                return
              }
            }
            const isFile = looksLikeRemoteFile(resolved)
            dispatchSftpReveal(sid, resolved, isFile)
            opts.onQuickBadge(isFile ? '正在打开编辑' : '已在左侧定位')
          },
          hover() {
            if (opts.isLocalSession?.()) return
            if (isArchive && opts.onInsertCommand && opts.term.buffer.active.type === 'normal') {
              opts.onHoverHint(`${modKeyLabel()}+点击 填入绝对路径解压命令（+Shift 打开菜单）`)
            } else {
              opts.onHoverHint(`${modKeyLabel()}+点击 在左侧定位 / 打开`)
            }
          },
          leave() {
            opts.onHoverHint(null)
          }
        })
      }
      callback(links.length > 0 ? links : undefined)
    }
  }
}

export function bindTerminalTouchGestures(
  el: HTMLElement,
  term: Terminal,
  onLongPress: (pos: { x: number; y: number }) => void
): () => void {
  let touchTracking = false
  let touchStartX = 0
  let touchStartY = 0
  let touchLastY = 0
  let touchAccumPx = 0
  let longPressTimer: ReturnType<typeof setTimeout> | null = null

  const cancelLongPress = () => {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer)
      longPressTimer = null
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
    longPressTimer = setTimeout(() => {
      longPressTimer = null
      touchTracking = false
      triggerHapticTick()
      onLongPress(clampMenuPosition(pressX, pressY, 216, 408))
    }, 500)
  }

  const handleTouchMove = (ev: TouchEvent) => {
    if (!touchTracking || ev.touches.length !== 1) return cancelLongPress()
    const t = ev.touches[0]
    if (Math.abs(t.clientX - touchStartX) > 10 || Math.abs(t.clientY - touchStartY) > 10) {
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

  return () => {
    cancelLongPress()
    el.removeEventListener('touchstart', handleTouchStart)
    el.removeEventListener('touchmove', handleTouchMove)
    el.removeEventListener('touchend', handleTouchEnd)
    el.removeEventListener('touchcancel', handleTouchEnd)
  }
}
