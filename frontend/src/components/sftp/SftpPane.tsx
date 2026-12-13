import React, {
  type CSSProperties,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import { toast } from 'sonner'
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  CornerLeftUp,
  Crosshair,
  Download,
  Edit3,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode2,
  FileJson,
  FileKey2,
  FilePlus,
  FileTerminal,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Globe,
  Home,
  Link2,
  List,
  MoreHorizontal,
  PackageOpen,
  PanelBottom,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  Send,
  Server,
  Shield,
  Star,
  Terminal,
  Trash2,
  Upload,
  X
} from '@/components/icons'
import { backendApi, isWailsRuntime } from '@/api/backend'
import { copyTextCrossPlatform, useIsMobileViewport } from '@/lib/platform'
import {
  ARCSSH_REMOTE_DRAG_MIME,
  getActiveRemoteDrag,
  quoteShellPath,
  setActiveRemoteDrag,
  type RemoteDragPayload
} from '@/lib/remoteDrag'
import {
  focusTerminal,
  getTerminalCwd,
  sendInputToTerminal
} from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore } from '@/stores/uiStore'
import type { GlobalBookmark, SftpDockMode, SftpEntry } from '@/types/arcssh'
import { ChmodDialog } from '@/components/sftp/ChmodDialog'
import { isLikelyPreviewableTextFile } from '@/components/sftp/InlineFileEditorPane'
import { TransferFooter } from '@/components/sftp/TransferFooter'
import { TransferManagerPopover } from '@/components/sftp/TransferManagerPopover'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { SegmentedTabs } from '@/components/ui/segmented-tabs'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const DIR_CACHE_LIMIT = 12
const HISTORY_LIMIT = 50
const FOLLOW_CWD_DEBOUNCE_MS = 120
const FOLLOW_PULSE_MS = 500
const REVEAL_DIR_PULSE_MS = 700
const REVEAL_FILE_HIGHLIGHT_MS = 1100
const MOBILE_SFTP_ROW_HEIGHT = 42
const EXTRACTABLE_ARCHIVE_RE = /\.(tar\.gz|tgz|tar|tar\.bz2|tar\.xz|zip)$/i

interface SftpRevealDetail {
  sessionId?: string
  path?: string
  openEditor?: boolean
  __replayed?: boolean
}

function isExtractableArchive(name: string): boolean {
  return EXTRACTABLE_ARCHIVE_RE.test(name)
}

function isHiddenFileName(name: string): boolean {
  return name.startsWith('.') && name !== '.' && name !== '..'
}

function hasExecutableBit(permOctal?: string, mode?: string): boolean {
  if (mode && mode.includes('x')) return true
  const cleaned = (permOctal || '').trim()
  if (/^[0-7]{3,4}$/.test(cleaned)) {
    const bits = Number.parseInt(cleaned, 8)
    return (bits & 0o111) !== 0
  }
  return false
}

function getShellInitialCwd(shell: unknown): string {
  if (!shell || typeof shell !== 'object') return ''
  const maybeCwd = (shell as { cwd?: unknown }).cwd
  return typeof maybeCwd === 'string' && maybeCwd.trim() ? maybeCwd.trim() : ''
}

function resolveRemotePathInput(rawPath: string, homeDir: string, baseDir: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return '/'
  if (trimmed === '~') return normalizeRemotePath(homeDir || '/')
  if (trimmed.startsWith('~/')) {
    const base = normalizeRemotePath(homeDir || '/')
    const rest = trimmed.slice(2).replace(/^\/+/, '')
    return normalizeRemotePath(base === '/' ? `/${rest}` : `${base}/${rest}`)
  }
  if (trimmed.startsWith('/')) {
    return normalizeRemotePath(trimmed)
  }
  const base = normalizeRemotePath(baseDir || '/')
  const joined = base === '/' ? `/${trimmed}` : `${base}/${trimmed}`
  // 处理 ./ 与 ../ 相对片段
  const parts: string[] = []
  for (const seg of joined.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      parts.pop()
    } else {
      parts.push(seg)
    }
  }
  return parts.length === 0 ? '/' : `/${parts.join('/')}`
}

const SCRIPT_EXTS = new Set(['.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd'])
const CONFIG_EXTS = new Set([
  '.json',
  '.jsonc',
  '.yml',
  '.yaml',
  '.toml',
  '.conf',
  '.ini',
  '.env',
  '.properties',
  '.cfg',
  '.xml',
  '.plist'
])
const ARCHIVE_EXTS = new Set([
  '.gz',
  '.tgz',
  '.tar',
  '.zip',
  '.xz',
  '.bz2',
  '.7z',
  '.rar',
  '.jar',
  '.war',
  '.deb',
  '.rpm'
])
const LOG_DOC_EXTS = new Set(['.log', '.txt', '.md', '.markdown', '.csv', '.out', '.err'])
const CODE_EXTS = new Set([
  '.go',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.java',
  '.rs',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.sql',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.vue',
  '.php',
  '.rb'
])
const SECRET_EXTS = new Set([
  '.pem',
  '.key',
  '.crt',
  '.cer',
  '.pub',
  '.p12',
  '.pfx',
  '.jks',
  '.asc'
])

function getDirIconTone(): string {
  return 'text-info'
}

/**
 * 现代语义双色文件/目录图标（目录统一克制单色调，文件按类型着色便于辨识）。
 */
function renderEntryIcon(entry: SftpEntry, expanded = false): React.ReactNode {
  let baseIcon: React.ReactNode

  if (entry.isDir) {
    const tone = getDirIconTone()
    baseIcon = expanded ? (
      <FolderOpen className={cn('size-4 shrink-0 transition-transform duration-150', tone)} />
    ) : (
      <Folder className={cn('size-4 shrink-0 opacity-85 transition-opacity duration-150 group-hover/row:opacity-100', tone)} />
    )
  } else {
    const lower = entry.name.toLowerCase()
    const dotIdx = lower.lastIndexOf('.')
    const ext = dotIdx > 0 ? lower.slice(dotIdx) : ''
    const isConfigBase =
      lower.startsWith('.env') ||
      lower === 'dockerfile' ||
      lower.startsWith('dockerfile.') ||
      lower === 'makefile' ||
      lower.endsWith('.service')

    if (SECRET_EXTS.has(ext) || lower === 'id_rsa' || lower === 'id_ed25519') {
      baseIcon = <FileKey2 className="size-4 shrink-0 text-env-red" />
    } else if (
      ARCHIVE_EXTS.has(ext) ||
      lower.endsWith('.tar.gz') ||
      lower.endsWith('.tar.xz') ||
      lower.endsWith('.tar.bz2')
    ) {
      baseIcon = <FileArchive className="size-4 shrink-0 text-env-orange" />
    } else if (SCRIPT_EXTS.has(ext)) {
      baseIcon = <FileTerminal className="size-4 shrink-0 text-env-green" />
    } else if (CONFIG_EXTS.has(ext) || isConfigBase) {
      baseIcon = <FileJson className="size-4 shrink-0 text-env-purple" />
    } else if (CODE_EXTS.has(ext)) {
      baseIcon = <FileCode2 className="size-4 shrink-0 text-env-blue" />
    } else if (LOG_DOC_EXTS.has(ext)) {
      baseIcon = <FileText className="size-4 shrink-0 text-muted-foreground" />
    } else if (hasExecutableBit(entry.permOctal, entry.mode)) {
      baseIcon = <FileTerminal className="size-4 shrink-0 text-env-green" />
    } else {
      baseIcon = <File className="size-4 shrink-0 text-subtle-foreground" />
    }
  }

  if (!entry.isSymlink) return baseIcon

  return (
    <span className="relative inline-flex shrink-0 items-center justify-center">
      {baseIcon}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -right-1 -bottom-0.5 flex size-3 items-center justify-center rounded-full bg-surface-1"
      >
        <Link2 className="size-3 text-info" />
      </span>
    </span>
  )
}

function triggerStreamDownload(sessionId: string, entry: SftpEntry): void {
  const url = `/api/sftp/download?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(entry.path)}`
  const link = document.createElement('a')
  link.href = url
  link.download = entry.name
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

type SortField = 'name' | 'size' | 'modTime' | 'perm'
type SortOrder = 'asc' | 'desc'

interface DisplayRow {
  entry: SftpEntry
  depth: number
  expanded: boolean
}

interface ContextMenuState {
  x: number
  y: number
  entry: SftpEntry | null
}

export interface SftpRelayAction {
  label: string
  contextLabel: string
  disabled?: boolean
  onRelay: (entry: SftpEntry) => void
}

const EMPTY_GLOBAL_BOOKMARKS: GlobalBookmark[] = []
const EMPTY_LEGACY_BOOKMARKS: string[] = []

interface ResolvedBookmarkItem {
  id: string
  name: string
  path: string
  scope: 'host' | 'global'
  legacy?: boolean
}

function defaultBookmarkName(path: string): string {
  const clean = path.replace(/\/+$/, '')
  if (!clean || clean === '/') return '根目录'
  return clean.split('/').pop() || clean
}

function makeBookmarkId(): string {
  return `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/**
 * 右键菜单二级子菜单容器（最多两层，悬停流畅展开，自动防视口右/底边界溢出）。
 */
function ContextSubMenu({
  icon,
  label,
  disabled = false,
  children
}: {
  icon: React.ReactNode
  label: string
  disabled?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [flipLeft, setFlipLeft] = useState(false)
  const [shiftUp, setShiftUp] = useState(0)
  const triggerRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)

  const clearTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  useEffect(() => clearTimer, [])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !panelRef.current) return
    const triggerRect = triggerRef.current.getBoundingClientRect()
    const panelRect = panelRef.current.getBoundingClientRect()
    const pad = 8
    const willOverflowRight = triggerRect.right + panelRect.width + pad > window.innerWidth
    setFlipLeft(willOverflowRight && triggerRect.left - panelRect.width >= pad)
    const overflowBottom = triggerRect.top + panelRect.height + pad - window.innerHeight
    setShiftUp(overflowBottom > 0 ? Math.min(overflowBottom, triggerRect.top - pad) : 0)
  }, [open])

  const handleEnter = () => {
    if (disabled) return
    clearTimer()
    setOpen(true)
  }

  const handleLeave = () => {
    clearTimer()
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false)
      closeTimerRef.current = null
    }, 110)
  }

  return (
    <div
      ref={triggerRef}
      className="relative"
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation()
          if (!disabled) setOpen((v) => !v)
        }}
        className={cn(
          'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-foreground outline-none select-none transition-colors duration-150 hover:bg-hover disabled:opacity-45 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
          open && 'bg-hover'
        )}
      >
        {icon}
        <span className="flex-1 truncate">{label}</span>
        <ChevronRight className="size-3 shrink-0 text-subtle-foreground" />
      </button>

      {open && (
        <div
          ref={panelRef}
          role="menu"
          style={shiftUp > 0 ? { top: -shiftUp } : undefined}
          className={cn(
            'absolute top-0 z-50 min-w-44 rounded-lg border border-line bg-popover p-1 shadow-[var(--shadow-popover)]',
            flipLeft ? 'right-full mr-1' : 'left-full ml-1'
          )}
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
        >
          {children}
        </div>
      )}
    </div>
  )
}

export interface SftpPaneProps {
  sessionId: string
  shellId?: string
  dockMode: SftpDockMode
  onToggleDock?: () => void
  visible: boolean
  initialDir?: string
  relayAction?: SftpRelayAction
  onDirChange?: (dir: string) => void
  onClosePane?: () => void
}

function normalizeRemotePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '/') return '/'
  const noTrailing = trimmed.replace(/\/+$/, '')
  return noTrailing || '/'
}

function joinRemote(dir: string, name: string): string {
  if (!dir || dir === '/') return `/${name}`
  return `${dir.replace(/\/+$/, '')}/${name}`
}

function parentDir(path: string): string {
  if (!path || path === '/') return '/'
  const trimmed = path.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx <= 0 ? '/' : trimmed.slice(0, idx)
}

function fmtSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} K`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} M`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} G`
}

function fmtModTime(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return '--'
  const d = new Date(tsMs)
  if (Number.isNaN(d.getTime())) return '--'
  const pad = (n: number) => String(n).padStart(2, '0')
  const nowYear = new Date().getFullYear()
  const y = d.getFullYear()
  const m = pad(d.getMonth() + 1)
  const day = pad(d.getDate())
  const hh = pad(d.getHours())
  const mm = pad(d.getMinutes())
  if (y === nowYear) {
    return `${m}-${day} ${hh}:${mm}`
  }
  return `${y}-${m}-${day} ${hh}:${mm}`
}

function compareEntries(a: SftpEntry, b: SftpEntry, field: SortField, order: SortOrder): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  let cmp = 0
  if (field === 'name') {
    cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  } else if (field === 'size') {
    cmp = a.size - b.size
  } else if (field === 'modTime') {
    cmp = (a.modTime || 0) - (b.modTime || 0)
  } else if (field === 'perm') {
    cmp = (a.permOctal || '').localeCompare(b.permOctal || '')
  }
  if (cmp === 0) {
    cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  }
  return order === 'asc' ? cmp : -cmp
}

function readSftpRowHeight(density: string): number {
  if (typeof window !== 'undefined' && document?.documentElement) {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue('--sftp-row-height')
      .trim()
    const parsed = Number.parseFloat(raw)
    if (Number.isFinite(parsed) && parsed >= 18 && parsed <= 64) {
      return parsed
    }
  }
  if (density === 'compact') return 24
  if (density === 'comfortable') return 32
  return 28
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(reader.error || new Error(`读取文件失败：${file.name}`))
    reader.readAsDataURL(file)
  })
}

function updateLruDirCache(
  prev: Map<string, SftpEntry[]>,
  key: string,
  entries: SftpEntry[],
  protectedKey: string
): Map<string, SftpEntry[]> {
  const next = new Map(prev)
  next.delete(key)
  next.set(key, entries)
  if (next.size > DIR_CACHE_LIMIT) {
    for (const oldestKey of next.keys()) {
      if (next.size <= DIR_CACHE_LIMIT) break
      if (oldestKey === key || oldestKey === protectedKey) continue
      next.delete(oldestKey)
    }
  }
  return next
}

const SORT_LABELS: Record<SortField, string> = {
  name: '名称',
  modTime: '修改时间',
  size: '大小',
  perm: '权限'
}

export const SftpPane = React.memo(function SftpPane({
  sessionId,
  shellId,
  dockMode,
  onToggleDock,
  visible,
  initialDir,
  relayAction,
  onDirChange,
  onClosePane
}: SftpPaneProps) {
  const session = useSessionsStore((s) => s.sessionById[sessionId])
  const sessionStatus = session?.status
  const isSessionConnected = sessionStatus === 'connected'
  const storeActiveShellId = useSessionsStore((s) =>
    shellId ? undefined : s.activeShellBySession[sessionId]
  )
  const targetDirNav = useSessionsStore((s) => s.targetDirBySession[sessionId])

  const effectiveShellId = shellId || storeActiveShellId || session?.shells[0]?.shellId || ''
  const hostId = session?.hostId || ''

  const hostSummary = useHostsStore((s) =>
    hostId ? s.hosts.find((h) => h.id === hostId) : undefined
  )
  const uiDensity = useHostsStore((s) => s.prefs.uiDensity)
  const defaultDownloadDir = useHostsStore((s) => s.prefs.defaultDownloadDir)
  const showHidden = useHostsStore((s) => Boolean(s.prefs.sftpShowHidden))
  const maxEditFileSizeMB = useHostsStore((s) => s.prefs.maxEditFileSizeMB)
  const activeEditorPath = useUiStore((s) => {
    const ed = s.editorBySession[sessionId]
    return ed?.open ? ed.activePath : null
  })
  const isMobile = useIsMobileViewport()

  const shellCwd = useTelemetryStore((s) =>
    effectiveShellId ? s.cwdByShell[makeShellCwdKey(sessionId, effectiveShellId)] : undefined
  )

  const activeShellObj = useMemo(() => {
    if (!session?.shells?.length) return undefined
    return (
      session.shells.find((sh) => sh.shellId === effectiveShellId) ?? session.shells[0]
    )
  }, [session?.shells, effectiveShellId])

  const shellObjectCwd = getShellInitialCwd(activeShellObj)
  const [probedHomeDir, setProbedHomeDir] = useState<string>('')

  const homeDir = useMemo(() => {
    if (initialDir && initialDir.trim()) return normalizeRemotePath(initialDir)
    if (probedHomeDir) return normalizeRemotePath(probedHomeDir)
    if (shellObjectCwd && shellObjectCwd !== '/') return normalizeRemotePath(shellObjectCwd)
    if (session?.initialCwd && session.initialCwd.trim()) {
      return normalizeRemotePath(session.initialCwd)
    }
    return '/'
  }, [initialDir, probedHomeDir, shellObjectCwd, session?.initialCwd])

  const [viewMode, setViewMode] = useState<'tree' | 'list'>('tree')
  const [currentDir, setCurrentDir] = useState<string>(() =>
    normalizeRemotePath(shellCwd || homeDir)
  )
  const [editingPath, setEditingPath] = useState(false)
  const [pathInput, setPathInput] = useState('')
  const [filterOpen, setFilterOpen] = useState(false)
  const [filterText, setFilterText] = useState('')
  const deferredFilter = useDeferredValue(filterText)
  const [loading, setLoading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [dragMode, setDragMode] = useState<'upload' | 'relay'>('upload')
  const [dropHoverDir, setDropHoverDir] = useState<string | null>(null)

  // 跟随脉冲与定位微光高亮状态（克制无打扰反馈）
  const [followPulse, setFollowPulse] = useState(false)
  const [revealDirPulse, setRevealDirPulse] = useState(false)
  const [highlightedPath, setHighlightedPath] = useState<string | null>(null)
  const followPulseTimerRef = useRef<number | null>(null)
  const revealDirTimerRef = useRef<number | null>(null)
  const highlightTimerRef = useRef<number | null>(null)

  // 跟随终端目录开关（默认读取主机配置）
  const [followCwd, setFollowCwd] = useState<boolean>(() => hostSummary?.followCwd ?? true)
  const followInitSessionRef = useRef<string>('')

  // 排序状态
  const [sortField, setSortField] = useState<SortField>('name')
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc')

  // 目录缓存（LRU 上限 12）与树展开态
  const [dirCache, setDirCache] = useState<Map<string, SftpEntry[]>>(() => new Map())
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({})

  // 多选状态
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set())
  const anchorPathRef = useRef<string | null>(null)

  // 导航历史（后退 / 前进）
  const historyRef = useRef<{ stack: string[]; index: number }>({
    stack: [normalizeRemotePath(shellCwd || homeDir)],
    index: 0
  })
  const [historyNav, setHistoryNav] = useState({ canBack: false, canForward: false })

  // 书签管理状态（兼容当前主机历史 bookmarks 与全局 AppPrefs.bookmarks）
  const [localBookmarks, setLocalBookmarks] = useState<string[]>([])
  const [bookmarksOpen, setBookmarksOpen] = useState(false)
  const [bookmarkScopeTab, setBookmarkScopeTab] = useState<'host' | 'global'>(() =>
    hostId ? 'host' : 'global'
  )
  const [bookmarkFormOpen, setBookmarkFormOpen] = useState(false)
  const [editingBookmarkId, setEditingBookmarkId] = useState<string | null>(null)
  const [editingLegacyPath, setEditingLegacyPath] = useState<string | null>(null)
  const [bookmarkNameInput, setBookmarkNameInput] = useState('')
  const [bookmarkPathInput, setBookmarkPathInput] = useState('')
  const [bookmarkScopeInput, setBookmarkScopeInput] = useState<'host' | 'global'>(() =>
    hostId ? 'host' : 'global'
  )

  // 传输管理弹层开关
  const [transferManagerOpen, setTransferManagerOpen] = useState(false)

  // 弹窗状态
  const [promptOpen, setPromptOpen] = useState(false)
  const [promptMode, setPromptMode] = useState<'mkdir' | 'mkfile' | 'rename' | 'compress'>('mkdir')
  const [promptValue, setPromptValue] = useState('')
  const [promptTarget, setPromptTarget] = useState<SftpEntry | null>(null)
  const [compressTargets, setCompressTargets] = useState<SftpEntry[]>([])
  const [promptBusy, setPromptBusy] = useState(false)

  const [chmodTargets, setChmodTargets] = useState<SftpEntry[]>([])
  const [deleteTargets, setDeleteTargets] = useState<SftpEntry[]>([])
  const [overwriteConfirm, setOverwriteConfirm] = useState<{
    srcSessionId: string
    srcPath: string
    dstPath: string
    name: string
  } | null>(null)

  // 单一共享受控右键菜单
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  // Refs
  const scrollParentRef = useRef<HTMLDivElement | null>(null)
  const breadcrumbScrollRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dirInputRef = useRef<HTMLInputElement | null>(null)
  const uploadDirRef = useRef<string>(homeDir)
  const currentDirRef = useRef<string>(currentDir)
  currentDirRef.current = currentDir
  const homeDirRef = useRef<string>(homeDir)
  homeDirRef.current = homeDir
  const shellCwdRef = useRef<string | undefined>(shellCwd)
  shellCwdRef.current = shellCwd
  const dirCacheRef = useRef<Map<string, SftpEntry[]>>(dirCache)
  dirCacheRef.current = dirCache
  const expandedPathsRef = useRef<Record<string, boolean>>(expandedPaths)
  expandedPathsRef.current = expandedPaths
  const showHiddenRef = useRef<boolean>(showHidden)
  showHiddenRef.current = showHidden
  const visibleRef = useRef<boolean>(visible)
  visibleRef.current = visible
  const isConnectedRef = useRef<boolean>(isSessionConnected)
  isConnectedRef.current = isSessionConnected
  const prevConnectedRef = useRef<boolean>(isSessionConnected)
  const loadSeqByPathRef = useRef<Map<string, number>>(new Map())
  const activeLoadsRef = useRef<number>(0)
  const lastFollowedKeyRef = useRef<string>('')
  const loadedKeyRef = useRef<string>('')
  const lastTargetNonceRef = useRef<number>(0)
  const probedHomeSessionRef = useRef<string>('')
  const userNavigatedRef = useRef<boolean>(false)
  const pendingRevealRef = useRef<SftpRevealDetail | null>(null)
  const pendingScrollFileRef = useRef<string | null>(null)
  const lastRevealHandledRef = useRef<{ sig: string; at: number }>({ sig: '', at: 0 })

  const triggerFollowPulse = useCallback(() => {
    if (followPulseTimerRef.current !== null) {
      window.clearTimeout(followPulseTimerRef.current)
    }
    setFollowPulse(true)
    followPulseTimerRef.current = window.setTimeout(() => {
      setFollowPulse(false)
      followPulseTimerRef.current = null
    }, FOLLOW_PULSE_MS)
  }, [])

  const triggerRevealDirPulse = useCallback(() => {
    if (revealDirTimerRef.current !== null) {
      window.clearTimeout(revealDirTimerRef.current)
    }
    setRevealDirPulse(true)
    revealDirTimerRef.current = window.setTimeout(() => {
      setRevealDirPulse(false)
      revealDirTimerRef.current = null
    }, REVEAL_DIR_PULSE_MS)
  }, [])

  const triggerHighlightFile = useCallback((filePath: string) => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
    }
    setHighlightedPath(filePath)
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedPath(null)
      highlightTimerRef.current = null
    }, REVEAL_FILE_HIGHLIGHT_MS)
  }, [])

  useEffect(() => {
    return () => {
      if (followPulseTimerRef.current !== null) window.clearTimeout(followPulseTimerRef.current)
      if (revealDirTimerRef.current !== null) window.clearTimeout(revealDirTimerRef.current)
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
    }
  }, [])

  const isLiveConnected = useCallback(
    () =>
      isConnectedRef.current &&
      useSessionsStore.getState().sessionById[sessionId]?.status === 'connected',
    [sessionId]
  )

  const toggleShowHidden = useCallback(() => {
    void useHostsStore
      .getState()
      .updatePrefs({ sftpShowHidden: !showHiddenRef.current })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
  }, [])

  const prefBookmarks = useHostsStore((s) => s.prefs.bookmarks ?? EMPTY_GLOBAL_BOOKMARKS)
  const legacyHostBookmarks = hostId
    ? (hostSummary?.bookmarks ?? EMPTY_LEGACY_BOOKMARKS)
    : localBookmarks

  const hostBookmarkItems = useMemo<ResolvedBookmarkItem[]>(() => {
    const list: ResolvedBookmarkItem[] = []
    const seenPaths = new Set<string>()
    if (hostId) {
      for (const bm of prefBookmarks) {
        if (bm.hostId !== hostId) continue
        const norm = normalizeRemotePath(bm.path)
        seenPaths.add(norm)
        list.push({
          id: bm.id,
          name: bm.name?.trim() || defaultBookmarkName(norm),
          path: norm,
          scope: 'host'
        })
      }
    }
    for (const rawPath of legacyHostBookmarks) {
      const norm = normalizeRemotePath(rawPath)
      if (seenPaths.has(norm)) continue
      seenPaths.add(norm)
      list.push({
        id: `legacy:${norm}`,
        name: defaultBookmarkName(norm),
        path: norm,
        scope: 'host',
        legacy: true
      })
    }
    return list
  }, [hostId, prefBookmarks, legacyHostBookmarks])

  const globalBookmarkItems = useMemo<ResolvedBookmarkItem[]>(() => {
    const list: ResolvedBookmarkItem[] = []
    for (const bm of prefBookmarks) {
      if (bm.hostId) continue
      const norm = normalizeRemotePath(bm.path)
      list.push({
        id: bm.id,
        name: bm.name?.trim() || defaultBookmarkName(norm),
        path: norm,
        scope: 'global'
      })
    }
    return list
  }, [prefBookmarks])

  const isCurrentBookmarked = useMemo(() => {
    const normCur = normalizeRemotePath(currentDir)
    return (
      hostBookmarkItems.some((b) => b.path === normCur) ||
      globalBookmarkItems.some((b) => b.path === normCur)
    )
  }, [currentDir, hostBookmarkItems, globalBookmarkItems])

  // 主机配置就绪时初始化一次 followCwd
  useEffect(() => {
    if (followInitSessionRef.current === sessionId) return
    if (hostSummary) {
      setFollowCwd(hostSummary.followCwd)
      followInitSessionRef.current = sessionId
    } else if (!hostId) {
      setFollowCwd(true)
      followInitSessionRef.current = sessionId
    }
  }, [sessionId, hostId, hostSummary])

  // 读取实际行高并在密度切换时更新虚拟化
  const [rowHeight, setRowHeight] = useState<number>(() => readSftpRowHeight(uiDensity))
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      setRowHeight(readSftpRowHeight(uiDensity))
    })
    return () => cancelAnimationFrame(id)
  }, [uiDensity])

  const syncHistoryFlags = useCallback(() => {
    const h = historyRef.current
    setHistoryNav({
      canBack: h.index > 0,
      canForward: h.index < h.stack.length - 1
    })
  }, [])

  const loadDir = useCallback(
    async (
      targetPath: string,
      options?: { hidden?: boolean; silent?: boolean }
    ): Promise<boolean> => {
      if (!isLiveConnected()) return false
      const target = normalizeRemotePath(targetPath)
      const hidden = options?.hidden ?? showHiddenRef.current
      const nextSeq = (loadSeqByPathRef.current.get(target) ?? 0) + 1
      loadSeqByPathRef.current.set(target, nextSeq)
      if (!options?.silent) {
        activeLoadsRef.current += 1
        setLoading(true)
      }
      try {
        const entries = await backendApi.sftpList(sessionId, target, hidden)
        if (loadSeqByPathRef.current.get(target) !== nextSeq) {
          return false
        }
        setDirCache((prev) =>
          updateLruDirCache(prev, target, entries ?? [], currentDirRef.current)
        )
        return true
      } catch (err) {
        // 断线或重连瞬间的竞态报错静默忽略，待重连恢复后自动补刷
        if (!options?.silent && isLiveConnected()) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
        return false
      } finally {
        if (!options?.silent) {
          activeLoadsRef.current = Math.max(0, activeLoadsRef.current - 1)
          if (activeLoadsRef.current === 0) {
            setLoading(false)
          }
        }
      }
    },
    [sessionId, isLiveConnected]
  )

  const navigateTo = useCallback(
    async (
      targetPath: string,
      options?: {
        recordHistory?: boolean
        silent?: boolean
        hidden?: boolean
        scrollTop?: boolean
        userInitiated?: boolean
      }
    ): Promise<boolean> => {
      const normalized = normalizeRemotePath(targetPath)
      const shouldRecord = options?.recordHistory ?? true
      if (options?.userInitiated) {
        userNavigatedRef.current = true
      }

      if (shouldRecord) {
        const h = historyRef.current
        if (h.stack[h.index] !== normalized) {
          const nextStack = h.stack.slice(0, h.index + 1)
          nextStack.push(normalized)
          if (nextStack.length > HISTORY_LIMIT) {
            nextStack.splice(0, nextStack.length - HISTORY_LIMIT)
          }
          historyRef.current = { stack: nextStack, index: nextStack.length - 1 }
          syncHistoryFlags()
        }
      }

      setCurrentDir(normalized)
      currentDirRef.current = normalized
      setExpandedPaths({})
      setSelectedPaths(new Set())
      anchorPathRef.current = null
      onDirChange?.(normalized)
      if (options?.scrollTop && scrollParentRef.current) {
        scrollParentRef.current.scrollTop = 0
      }
      return loadDir(normalized, { hidden: options?.hidden, silent: options?.silent })
    },
    [loadDir, onDirChange, syncHistoryFlags]
  )

  const goBack = useCallback(() => {
    const h = historyRef.current
    if (h.index <= 0) return
    h.index -= 1
    syncHistoryFlags()
    void navigateTo(h.stack[h.index], { recordHistory: false, scrollTop: true, userInitiated: true })
  }, [navigateTo, syncHistoryFlags])

  const goForward = useCallback(() => {
    const h = historyRef.current
    if (h.index >= h.stack.length - 1) return
    h.index += 1
    syncHistoryFlags()
    void navigateTo(h.stack[h.index], { recordHistory: false, scrollTop: true, userInitiated: true })
  }, [navigateTo, syncHistoryFlags])

  // 会话切换时重置本地上下文
  const prevSessionRef = useRef<string>(sessionId)
  useEffect(() => {
    if (prevSessionRef.current === sessionId) return
    prevSessionRef.current = sessionId
    loadedKeyRef.current = ''
    lastFollowedKeyRef.current = ''
    lastTargetNonceRef.current = 0
    probedHomeSessionRef.current = ''
    userNavigatedRef.current = false
    pendingRevealRef.current = null
    pendingScrollFileRef.current = null
    setProbedHomeDir('')
    setHighlightedPath(null)
    loadSeqByPathRef.current.clear()
    activeLoadsRef.current = 0
    const startDir = normalizeRemotePath(targetDirNav?.path || shellCwdRef.current || homeDir)
    historyRef.current = { stack: [startDir], index: 0 }
    syncHistoryFlags()
    setCurrentDir(startDir)
    currentDirRef.current = startDir
    setDirCache(new Map())
    setExpandedPaths({})
    setSelectedPaths(new Set())
    anchorPathRef.current = null
    setContextMenu(null)
    setLoading(false)
  }, [sessionId, homeDir, targetDirNav?.path, syncHistoryFlags])

  // 初始真实登录目录兜底探测：若首屏初始目录仅为 "/" 且未外部显式指定，轻量查询真实登录家目录
  useEffect(() => {
    if (!isSessionConnected || initialDir?.trim()) return
    if (probedHomeSessionRef.current === sessionId) return
    if (homeDir !== '/') {
      probedHomeSessionRef.current = sessionId
      return
    }
    let cancelled = false
    probedHomeSessionRef.current = sessionId
    const fallbackShell = effectiveShellId || ''
    void backendApi
      .getShellCwd(sessionId, fallbackShell)
      .then((cwd) => {
        if (cancelled || !cwd) return
        const normalized = normalizeRemotePath(cwd)
        if (!normalized || normalized === '/') return
        setProbedHomeDir(normalized)
        // 若用户尚未主动跳往别的目录且当前仍落 "/"，平滑切至真实登录目录
        if (
          !userNavigatedRef.current &&
          !pendingRevealRef.current &&
          currentDirRef.current === '/'
        ) {
          historyRef.current = { stack: [normalized], index: 0 }
          syncHistoryFlags()
          if (visibleRef.current) {
            void navigateTo(normalized, { recordHistory: false, silent: true, scrollTop: true })
          } else {
            setCurrentDir(normalized)
            currentDirRef.current = normalized
            loadedKeyRef.current = ''
          }
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [
    isSessionConnected,
    sessionId,
    effectiveShellId,
    initialDir,
    homeDir,
    navigateTo,
    syncHistoryFlags
  ])

  // 处理来自终端或工作区的统一路径定位事件（目录直进微光 / 文件进父目录滚动居中高亮 / 可选打开编辑器）
  const executeReveal = useCallback(
    async (detail: SftpRevealDetail) => {
      if (!detail.path || !isLiveConnected()) return
      const baseDir = shellCwdRef.current || currentDirRef.current || homeDirRef.current || '/'
      const resolved = resolveRemotePathInput(detail.path, homeDirRef.current, baseDir)
      if (!resolved) return

      let isDir = false
      let entryExists = false
      let resolvedName = resolved.split('/').pop() || resolved

      // 优先查本地目录缓存，未命中再调 sftpStat 校验远端真实类型
      const pDir = parentDir(resolved)
      const cachedParent = dirCacheRef.current.get(pDir)
      const cachedHit = cachedParent?.find((item) => item.path === resolved)
      if (cachedHit) {
        entryExists = true
        isDir = cachedHit.isDir
        resolvedName = cachedHit.name
      } else if (resolved === '/') {
        entryExists = true
        isDir = true
      } else {
        try {
          const stat = await backendApi.sftpStat(sessionId, resolved)
          entryExists = true
          isDir = stat.isDir
          resolvedName = stat.name || resolvedName
        } catch {
          entryExists = false
        }
      }

      if (!entryExists) {
        toast.info(`未找到远程路径：${resolved}`)
        return
      }

      if (isDir) {
        pendingScrollFileRef.current = null
        setFilterText('')
        const ok = await navigateTo(resolved, { scrollTop: true, userInitiated: true })
        if (ok) {
          triggerRevealDirPulse()
        }
        return
      }

      // 目标为文件：进入父目录，等待列表就绪后滚动居中高亮，按需同时打开编辑器
      setFilterText('')
      pendingScrollFileRef.current = resolved
      const alreadyInParent = currentDirRef.current === pDir && dirCacheRef.current.has(pDir)
      if (!alreadyInParent) {
        await navigateTo(pDir, { userInitiated: true })
      } else {
        setSelectedPaths(new Set([resolved]))
        anchorPathRef.current = resolved
        triggerHighlightFile(resolved)
      }

      if (detail.openEditor) {
        useUiStore.getState().openFileEditor(sessionId, resolved, resolvedName, { preview: false })
      }
    },
    [sessionId, isLiveConnected, navigateTo, triggerRevealDirPulse, triggerHighlightFile]
  )

  // 监听全局 arcssh:sftp-reveal 事件（即使面板当前关闭也能捕获并在展开后无缝消费；兼容工作区 60ms __replayed 重放去重）
  useEffect(() => {
    const onReveal = (ev: Event) => {
      const detail = (ev as CustomEvent<SftpRevealDetail>).detail
      if (!detail || detail.sessionId !== sessionId || !detail.path) return
      const sig = `${detail.sessionId}|${detail.path}|${detail.openEditor ? '1' : '0'}`
      const now = Date.now()
      if (
        detail.__replayed &&
        lastRevealHandledRef.current.sig === sig &&
        now - lastRevealHandledRef.current.at < 800
      ) {
        return
      }
      lastRevealHandledRef.current = { sig, at: now }
      if (visibleRef.current && isLiveConnected()) {
        pendingRevealRef.current = null
        void executeReveal(detail)
      } else {
        pendingRevealRef.current = detail
        loadedKeyRef.current = ''
      }
    }
    window.addEventListener('arcssh:sftp-reveal', onReveal)
    return () => window.removeEventListener('arcssh:sftp-reveal', onReveal)
  }, [sessionId, isLiveConnected, executeReveal])

  // 合并首次挂载、showHidden 切换、外部 targetDirNav 与挂起的 arcssh:sftp-reveal 跳转
  useEffect(() => {
    const hasPendingTarget =
      Boolean(targetDirNav?.path) && targetDirNav!.nonce !== lastTargetNonceRef.current

    if (!visible || !isSessionConnected) {
      if (hasPendingTarget && targetDirNav?.path) {
        const nextDir = normalizeRemotePath(targetDirNav.path)
        lastTargetNonceRef.current = targetDirNav.nonce
        setCurrentDir(nextDir)
        currentDirRef.current = nextDir
        loadedKeyRef.current = ''
      }
      return
    }

    const loadKey = `${sessionId}|${showHidden ? '1' : '0'}`

    // 优先消费面板关闭期间收到的终端定位请求，确保零断层
    if (pendingRevealRef.current) {
      const reveal = pendingRevealRef.current
      pendingRevealRef.current = null
      loadedKeyRef.current = loadKey
      void executeReveal(reveal)
      return
    }

    if (hasPendingTarget && targetDirNav?.path) {
      lastTargetNonceRef.current = targetDirNav.nonce
      const isInitialForSession = !loadedKeyRef.current.startsWith(`${sessionId}|`)
      loadedKeyRef.current = loadKey
      const nextDir = normalizeRemotePath(targetDirNav.path)
      if (isInitialForSession) {
        historyRef.current = { stack: [nextDir], index: 0 }
        syncHistoryFlags()
      }
      void navigateTo(nextDir, {
        recordHistory: !isInitialForSession,
        hidden: showHidden,
        scrollTop: true
      })
      return
    }

    if (loadedKeyRef.current === loadKey) {
      if (!dirCacheRef.current.has(currentDirRef.current)) {
        void loadDir(currentDirRef.current, { hidden: showHidden })
      }
      return
    }

    const isInitialForSession = !loadedKeyRef.current.startsWith(`${sessionId}|`)
    loadedKeyRef.current = loadKey

    if (isInitialForSession) {
      const preferredInitial =
        currentDirRef.current && currentDirRef.current !== '/'
          ? currentDirRef.current
          : (followCwd && shellCwdRef.current) || homeDir
      const startDir = normalizeRemotePath(preferredInitial)
      historyRef.current = { stack: [startDir], index: 0 }
      syncHistoryFlags()
      void navigateTo(startDir, { recordHistory: false, hidden: showHidden, scrollTop: true })
    } else {
      void loadDir(currentDirRef.current, { hidden: showHidden })
    }
  }, [
    visible,
    isSessionConnected,
    sessionId,
    showHidden,
    homeDir,
    followCwd,
    targetDirNav?.nonce,
    targetDirNav?.path,
    navigateTo,
    loadDir,
    syncHistoryFlags,
    executeReveal
  ])

  // 会话从断线/重连状态恢复为 connected 后，静默补刷一次当前目录
  useEffect(() => {
    const wasConnected = prevConnectedRef.current
    prevConnectedRef.current = isSessionConnected
    if (!wasConnected && isSessionConnected) {
      if (visible) {
        void loadDir(currentDirRef.current, { silent: true })
      } else {
        loadedKeyRef.current = ''
      }
    }
  }, [isSessionConnected, visible, loadDir])

  // 打通 followCwd：按 sessionId + effectiveShellId 订阅 shell:cwd 静默自动跟随（列表/树形均直切基准目录 + 600ms 轻柔微脉冲，零 Toast）
  useEffect(() => {
    if (!isSessionConnected || !followCwd || !shellCwd) return
    const normalized = normalizeRemotePath(shellCwd)
    const followKey = `${effectiveShellId}|${normalized}`

    // 面板隐藏时先记录最新目录，下次展开直接定位
    if (!visible) {
      if (normalized !== currentDirRef.current) {
        setCurrentDir(normalized)
        currentDirRef.current = normalized
        loadedKeyRef.current = ''
      }
      return
    }

    const alreadyInCache = dirCacheRef.current.has(normalized)
    if (normalized === currentDirRef.current && alreadyInCache) {
      lastFollowedKeyRef.current = followKey
      return
    }
    if (followKey === lastFollowedKeyRef.current && alreadyInCache) {
      return
    }

    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled || !isLiveConnected()) return
      if (normalized === currentDirRef.current && dirCacheRef.current.has(normalized)) {
        lastFollowedKeyRef.current = followKey
        return
      }
      const dirChanged = normalized !== currentDirRef.current
      void navigateTo(normalized, { silent: true, scrollTop: dirChanged }).then((ok) => {
        if (!cancelled && ok) {
          lastFollowedKeyRef.current = followKey
          if (dirChanged) {
            triggerFollowPulse()
          }
        }
      })
    }, FOLLOW_CWD_DEBOUNCE_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    visible,
    isSessionConnected,
    followCwd,
    effectiveShellId,
    shellCwd,
    navigateTo,
    isLiveConnected,
    triggerFollowPulse
  ])

  // 监听来自 TransferFooter / FileEditModal 的局部刷新事件
  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; targetDir?: string }>).detail
      if (!detail || detail.sessionId !== sessionId || !isLiveConnected()) return
      const liveSession = useSessionsStore
        .getState()
        .sessions.find((s) => s.sessionId === sessionId)
      if (!liveSession || liveSession.status !== 'connected') return
      void loadDir(currentDirRef.current, { silent: true })
      if (detail.targetDir) {
        const normalizedTarget = normalizeRemotePath(detail.targetDir)
        if (
          normalizedTarget !== currentDirRef.current &&
          expandedPathsRef.current[normalizedTarget]
        ) {
          void loadDir(normalizedTarget, { silent: true })
        }
      }
    }
    window.addEventListener('arcssh:sftp-refresh', handler)
    return () => window.removeEventListener('arcssh:sftp-refresh', handler)
  }, [sessionId, loadDir, isLiveConnected])

  // 路径面包屑
  const pathSegments = useMemo(() => {
    const clean = currentDir === '/' ? '' : currentDir.replace(/\/+$/, '')
    if (!clean) return []
    const parts = clean.split('/').filter(Boolean)
    return parts.map((name, idx) => ({
      name,
      path: '/' + parts.slice(0, idx + 1).join('/')
    }))
  }, [currentDir])

  // 底部模式与移动端窄屏强制列表模式；桌面左侧支持树形与列表
  const effectiveViewMode = isMobile || dockMode === 'bottom' ? 'list' : viewMode
  const effectiveRowHeight = isMobile ? MOBILE_SFTP_ROW_HEIGHT : rowHeight

  const displayRows = useMemo<DisplayRow[]>(() => {
    const q = deferredFilter.trim().toLowerCase()
    const sortList = (items: SftpEntry[]) => {
      const copy = [...items]
      copy.sort((a, b) => compareEntries(a, b, sortField, sortOrder))
      return copy
    }

    if (effectiveViewMode === 'list') {
      const items = dirCache.get(currentDir) ?? []
      const filtered = q ? items.filter((e) => e.name.toLowerCase().includes(q)) : items
      return sortList(filtered).map((entry) => ({ entry, depth: 0, expanded: false }))
    }

    const out: DisplayRow[] = []
    const walk = (parentPath: string, depth: number) => {
      const items = dirCache.get(parentPath)
      if (!items || items.length === 0) return
      const sorted = sortList(items)
      for (const item of sorted) {
        if (q && !item.name.toLowerCase().includes(q) && !item.isDir) continue
        const expanded = Boolean(expandedPaths[item.path])
        out.push({ entry: item, depth, expanded })
        if (item.isDir && expanded) {
          walk(item.path, depth + 1)
        }
      }
    }
    walk(currentDir, 0)
    return out
  }, [dirCache, currentDir, expandedPaths, deferredFilter, effectiveViewMode, sortField, sortOrder])

  const entryByPath = useMemo(() => {
    const map = new Map<string, SftpEntry>()
    for (const row of displayRows) {
      map.set(row.entry.path, row.entry)
    }
    return map
  }, [displayRows])

  const selectedEntries = useMemo(() => {
    const list: SftpEntry[] = []
    for (const p of selectedPaths) {
      const item = entryByPath.get(p)
      if (item) list.push(item)
    }
    return list
  }, [selectedPaths, entryByPath])

  // @tanstack/react-virtual 虚拟滚动器
  const rowVirtualizer = useVirtualizer({
    count: displayRows.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => effectiveRowHeight,
    overscan: 10
  })

  useEffect(() => {
    rowVirtualizer.measure()
  }, [effectiveRowHeight, dockMode, isMobile, rowVirtualizer])

  // 消费待滚动定位的文件目标：列表更新后平滑居中滚至该文件并触发微光高亮
  useEffect(() => {
    const targetPath = pendingScrollFileRef.current
    if (!targetPath || !visible) return
    const idx = displayRows.findIndex((r) => r.entry.path === targetPath)
    if (idx < 0) return
    pendingScrollFileRef.current = null
    setSelectedPaths(new Set([targetPath]))
    anchorPathRef.current = targetPath
    triggerHighlightFile(targetPath)
    requestAnimationFrame(() => {
      try {
        rowVirtualizer.scrollToIndex(idx, { align: 'center', behavior: 'smooth' })
      } catch {
        rowVirtualizer.scrollToIndex(idx, { align: 'center' })
      }
    })
  }, [displayRows, visible, rowVirtualizer, triggerHighlightFile])

  // 右键菜单视口边界钳位与全局关闭监听
  useLayoutEffect(() => {
    if (!contextMenu || !menuRef.current) return
    const el = menuRef.current
    const rect = el.getBoundingClientRect()
    const pad = 8
    const clampedX = Math.max(pad, Math.min(contextMenu.x, window.innerWidth - rect.width - pad))
    const clampedY = Math.max(pad, Math.min(contextMenu.y, window.innerHeight - rect.height - pad))
    el.style.left = `${clampedX}px`
    el.style.top = `${clampedY}px`
  }, [contextMenu])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return
      close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', close)
    }
  }, [contextMenu])

  // 按需解析未解析的符号链接（大目录阈值外延迟解析）
  const resolveEntryIfNeeded = useCallback(
    async (entry: SftpEntry): Promise<SftpEntry> => {
      if (!entry.isSymlink || entry.linkTarget) return entry
      if (!isLiveConnected()) return entry
      try {
        const resolved = await backendApi.sftpStat(sessionId, entry.path)
        const pDir = parentDir(entry.path)
        setDirCache((prev) => {
          const list = prev.get(pDir)
          if (!list) return prev
          const updatedList = list.map((item) => (item.path === entry.path ? resolved : item))
          return updateLruDirCache(prev, pDir, updatedList, currentDirRef.current)
        })
        return resolved
      } catch (err) {
        if (isLiveConnected()) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
        return entry
      }
    },
    [sessionId, isLiveConnected]
  )

  const toggleTreeExpand = useCallback(
    async (entry: SftpEntry) => {
      if (!isLiveConnected()) return
      const target = await resolveEntryIfNeeded(entry)
      if (!target.isDir) return
      const next = !expandedPathsRef.current[target.path]
      setExpandedPaths((prev) => ({ ...prev, [target.path]: next }))
      if (next) {
        try {
          const children = await backendApi.sftpList(sessionId, target.path, showHiddenRef.current)
          setDirCache((prev) =>
            updateLruDirCache(prev, target.path, children ?? [], currentDirRef.current)
          )
        } catch (err) {
          setExpandedPaths((prev) => ({ ...prev, [target.path]: false }))
          if (isLiveConnected()) {
            toast.error(err instanceof Error ? err.message : String(err))
          }
        }
      }
    },
    [resolveEntryIfNeeded, sessionId, isLiveConnected]
  )

  const openEntry = useCallback(
    async (entry: SftpEntry, options?: { preview?: boolean }) => {
      const target = await resolveEntryIfNeeded(entry)
      if (target.isDir) {
        void navigateTo(target.path, { scrollTop: true, userInitiated: true })
      } else {
        useUiStore.getState().openFileEditor(sessionId, target.path, target.name, {
          preview: Boolean(options?.preview)
        })
      }
    },
    [resolveEntryIfNeeded, navigateTo, sessionId]
  )

  // 行点击：支持普通单选、Ctrl 离散多选、Shift 区间连选；桌面端单击可编辑文本文件预览打开（斜体标签），二进制/超大文件仅选中
  const handleRowClick = useCallback(
    (e: React.MouseEvent, row: DisplayRow) => {
      const path = row.entry.path
      if (e.shiftKey && anchorPathRef.current) {
        const startIdx = displayRows.findIndex((r) => r.entry.path === anchorPathRef.current)
        const endIdx = displayRows.findIndex((r) => r.entry.path === path)
        if (startIdx >= 0 && endIdx >= 0) {
          const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx]
          const next = new Set(e.ctrlKey || e.metaKey ? selectedPaths : [])
          for (let i = lo; i <= hi; i += 1) {
            next.add(displayRows[i].entry.path)
          }
          setSelectedPaths(next)
          return
        }
      }

      if (e.ctrlKey || e.metaKey) {
        const next = new Set(selectedPaths)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        setSelectedPaths(next)
        anchorPathRef.current = path
        return
      }

      setSelectedPaths(new Set([path]))
      anchorPathRef.current = path

      if (isMobile) {
        void openEntry(row.entry, { preview: false })
        return
      }

      // 左侧树形模式下单击目录同时展开/收起
      if (effectiveViewMode === 'tree' && row.entry.isDir) {
        void toggleTreeExpand(row.entry)
        return
      }

      // 桌面端单击文本文件（非二进制且未超大小上限）在内联分栏中斜体预览打开
      if (
        !row.entry.isDir &&
        isLikelyPreviewableTextFile(row.entry.name, row.entry.size, maxEditFileSizeMB)
      ) {
        void openEntry(row.entry, { preview: true })
      }
    },
    [
      displayRows,
      selectedPaths,
      isMobile,
      openEntry,
      effectiveViewMode,
      toggleTreeExpand,
      maxEditFileSizeMB
    ]
  )

  const handleRowContextMenu = useCallback(
    (e: React.MouseEvent, entry: SftpEntry) => {
      e.preventDefault()
      e.stopPropagation()
      if (!selectedPaths.has(entry.path)) {
        setSelectedPaths(new Set([entry.path]))
        anchorPathRef.current = entry.path
      }
      setContextMenu({ x: e.clientX, y: e.clientY, entry })
    },
    [selectedPaths]
  )

  const handleEmptyContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY, entry: null })
  }, [])

  // 键盘快捷键：Ctrl+A 全选、Enter 打开/编辑、F2 重命名、Delete 删除、Backspace 返回上级、Esc 清空选择
  const handleListKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null
      if (
        targetEl &&
        (targetEl.tagName === 'INPUT' ||
          targetEl.tagName === 'TEXTAREA' ||
          targetEl.isContentEditable)
      ) {
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        setSelectedPaths(new Set(displayRows.map((r) => r.entry.path)))
      } else if (e.key === 'Escape') {
        if (contextMenu) setContextMenu(null)
        else if (selectedPaths.size > 0) setSelectedPaths(new Set())
      } else if (e.key === 'Delete' && selectedEntries.length > 0) {
        e.preventDefault()
        setDeleteTargets(selectedEntries)
      } else if (e.key === 'F2' && selectedEntries.length === 1) {
        e.preventDefault()
        const target = selectedEntries[0]
        setPromptMode('rename')
        setPromptTarget(target)
        setCompressTargets([])
        setPromptValue(target.name)
        setPromptOpen(true)
      } else if (e.key === 'Enter' && selectedEntries.length === 1) {
        e.preventDefault()
        void openEntry(selectedEntries[0], { preview: false })
      } else if (e.key === 'Backspace' && currentDir !== '/') {
        e.preventDefault()
        void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
      }
    },
    [displayRows, contextMenu, selectedPaths.size, selectedEntries, openEntry, currentDir, navigateTo]
  )

  const toggleSort = useCallback((field: SortField) => {
    setSortField((prevField) => {
      if (prevField === field) {
        setSortOrder((prevOrder) => (prevOrder === 'asc' ? 'desc' : 'asc'))
        return prevField
      }
      // 切换至修改时间或大小时默认倒序（秒找最新日志与大文件）
      setSortOrder(field === 'modTime' || field === 'size' ? 'desc' : 'asc')
      return field
    })
  }, [])

  const syncFromTerminalCwd = useCallback(async () => {
    try {
      const liveCwd = effectiveShellId ? getTerminalCwd(effectiveShellId) : null
      const cwd =
        liveCwd || (await backendApi.getShellCwd(sessionId, effectiveShellId || ''))
      if (cwd) {
        const normalized = normalizeRemotePath(cwd)
        const ok = await navigateTo(normalized, { scrollTop: true, userInitiated: true })
        if (ok) {
          lastFollowedKeyRef.current = `${effectiveShellId}|${normalized}`
          triggerFollowPulse()
        }
      } else {
        toast.info('未能获取当前终端路径')
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [sessionId, effectiveShellId, navigateTo, triggerFollowPulse])

  const openNewBookmarkForm = useCallback(
    (initialScope?: 'host' | 'global') => {
      const targetScope = initialScope ?? (hostId ? bookmarkScopeTab : 'global')
      setEditingBookmarkId(null)
      setEditingLegacyPath(null)
      setBookmarkNameInput(defaultBookmarkName(currentDir))
      setBookmarkPathInput(currentDir)
      setBookmarkScopeInput(hostId ? targetScope : 'global')
      setBookmarkFormOpen(true)
    },
    [hostId, bookmarkScopeTab, currentDir]
  )

  const openEditBookmarkForm = useCallback(
    (item: ResolvedBookmarkItem) => {
      setEditingBookmarkId(item.legacy ? null : item.id)
      setEditingLegacyPath(item.legacy ? item.path : null)
      setBookmarkNameInput(item.name)
      setBookmarkPathInput(item.path)
      setBookmarkScopeInput(hostId ? item.scope : 'global')
      setBookmarkFormOpen(true)
    },
    [hostId]
  )

  const handleSaveBookmarkForm = useCallback(async () => {
    const rawPath = bookmarkPathInput.trim()
    if (!rawPath) {
      toast.warning('路径不能为空')
      return
    }
    const normPath = normalizeRemotePath(rawPath)
    const name = bookmarkNameInput.trim() || defaultBookmarkName(normPath)
    const scope: 'host' | 'global' = hostId ? bookmarkScopeInput : 'global'
    const targetHostId = scope === 'host' && hostId ? hostId : undefined

    const currentList = useHostsStore.getState().prefs.bookmarks ?? []
    let nextList: GlobalBookmark[]

    if (editingBookmarkId) {
      nextList = currentList.map((item) =>
        item.id === editingBookmarkId
          ? { ...item, name, path: normPath, hostId: targetHostId }
          : item
      )
    } else {
      const dupIdx = currentList.findIndex(
        (item) =>
          normalizeRemotePath(item.path) === normPath &&
          (item.hostId || '') === (targetHostId || '')
      )
      if (dupIdx >= 0) {
        nextList = currentList.map((item, i) =>
          i === dupIdx ? { ...item, name, path: normPath, hostId: targetHostId } : item
        )
      } else {
        nextList = [
          { id: makeBookmarkId(), name, path: normPath, hostId: targetHostId },
          ...currentList
        ]
      }
    }

    try {
      await useHostsStore.getState().updatePrefs({ bookmarks: nextList })
      // 若是从历史纯路径书签升级编辑，同步清理旧 host.bookmarks 中的冗余项
      if (editingLegacyPath) {
        const remainingLegacy = legacyHostBookmarks.filter(
          (p) => normalizeRemotePath(p) !== normalizeRemotePath(editingLegacyPath)
        )
        if (hostId) {
          await useHostsStore.getState().updateHostBookmarks(hostId, remainingLegacy)
        } else {
          setLocalBookmarks(remainingLegacy)
        }
      }
      setBookmarkFormOpen(false)
      setEditingBookmarkId(null)
      setEditingLegacyPath(null)
      setBookmarkScopeTab(scope)
      toast.success(editingBookmarkId || editingLegacyPath ? '已更新书签' : '已添加书签')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [
    bookmarkPathInput,
    bookmarkNameInput,
    bookmarkScopeInput,
    hostId,
    editingBookmarkId,
    editingLegacyPath,
    legacyHostBookmarks
  ])

  const handleDeleteBookmark = useCallback(
    async (item: ResolvedBookmarkItem) => {
      try {
        if (item.legacy) {
          const nextLegacy = legacyHostBookmarks.filter(
            (p) => normalizeRemotePath(p) !== item.path
          )
          if (hostId) {
            await useHostsStore.getState().updateHostBookmarks(hostId, nextLegacy)
          } else {
            setLocalBookmarks(nextLegacy)
          }
        } else {
          const currentList = useHostsStore.getState().prefs.bookmarks ?? []
          const nextList = currentList.filter((bm) => bm.id !== item.id)
          await useHostsStore.getState().updatePrefs({ bookmarks: nextList })
        }
        toast.success('已删除书签')
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [hostId, legacyHostBookmarks]
  )

  const openPrompt = (mode: 'mkdir' | 'mkfile' | 'rename', target: SftpEntry | null) => {
    setPromptMode(mode)
    setPromptTarget(target)
    setCompressTargets([])
    setPromptValue(mode === 'rename' && target ? target.name : '')
    setPromptOpen(true)
  }

  const openCompressPrompt = (targets: SftpEntry[]) => {
    if (targets.length === 0) return
    const firstName = targets[0].name.replace(/\/+$/, '') || 'archive'
    setPromptMode('compress')
    setPromptTarget(null)
    setCompressTargets(targets)
    setPromptValue(`${firstName}.tar.gz`)
    setPromptOpen(true)
  }

  const handleExtractArchive = async (entry: SftpEntry) => {
    if (!isLiveConnected()) return
    const toastId = toast.loading(`正在解压 ${entry.name}...`)
    try {
      await backendApi.sftpExtract(sessionId, entry.path)
      toast.success(`已解压 ${entry.name}`, { id: toastId })
      await loadDir(currentDir)
      const pDir = parentDir(entry.path)
      if (pDir !== currentDir && expandedPathsRef.current[pDir]) {
        await loadDir(pDir)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err), { id: toastId })
    }
  }

  const submitPrompt = async () => {
    const val = promptValue.trim()
    if (!val) {
      toast.warning('名称不能为空')
      return
    }
    if (!isLiveConnected() || promptBusy) return
    const baseDir = promptTarget?.isDir ? promptTarget.path : currentDir
    setPromptBusy(true)
    try {
      if (promptMode === 'mkdir') {
        await backendApi.sftpMkdir(sessionId, joinRemote(baseDir, val))
        setPromptOpen(false)
        await loadDir(currentDir)
        if (promptTarget?.isDir) await loadDir(promptTarget.path)
      } else if (promptMode === 'mkfile') {
        const newPath = joinRemote(baseDir, val)
        await backendApi.sftpCreateFile(sessionId, newPath)
        setPromptOpen(false)
        await loadDir(currentDir)
        if (promptTarget?.isDir) await loadDir(promptTarget.path)
        useUiStore.getState().openFileEditor(sessionId, newPath, val, { preview: false })
      } else if (promptMode === 'rename' && promptTarget) {
        await backendApi.sftpRename(
          sessionId,
          promptTarget.path,
          joinRemote(parentDir(promptTarget.path), val)
        )
        setPromptOpen(false)
        await loadDir(currentDir)
      } else if (promptMode === 'compress' && compressTargets.length > 0) {
        const archivePath = await backendApi.sftpCompress(
          sessionId,
          compressTargets.map((item) => item.path),
          val
        )
        const archiveName = archivePath.split('/').pop() || val
        setPromptOpen(false)
        setCompressTargets([])
        toast.success(`已压缩为 ${archiveName}`)
        await loadDir(currentDir)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setPromptBusy(false)
    }
  }

  const executeDelete = async () => {
    if (deleteTargets.length === 0) return
    const targets = deleteTargets
    setDeleteTargets([])
    try {
      if (targets.length === 1) {
        await backendApi.sftpDelete(sessionId, targets[0].path)
        toast.success(`已删除 ${targets[0].name}`)
      } else {
        await backendApi.sftpDeletePaths(
          sessionId,
          targets.map((t) => t.path)
        )
        toast.success(`已批量删除 ${targets.length} 项`)
      }
      setSelectedPaths(new Set())
      const parents = new Set(targets.map((t) => parentDir(t.path)))
      parents.add(currentDir)
      for (const dir of parents) {
        if (dir === currentDir || expandedPathsRef.current[dir]) {
          await loadDir(dir)
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const triggerUpload = async (targetDir = currentDir) => {
    if (isWailsRuntime()) {
      try {
        await backendApi.sftpUploadDialog(sessionId, targetDir)
        await loadDir(targetDir)
        if (targetDir !== currentDir) await loadDir(currentDir)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    } else {
      uploadDirRef.current = targetDir
      fileInputRef.current?.click()
    }
  }

  const triggerUploadDirectory = async (targetDir = currentDir) => {
    if (isWailsRuntime()) {
      try {
        const uploaded = await backendApi.sftpUploadDirectoryDialog(sessionId, targetDir)
        if (uploaded && uploaded.length > 0) {
          toast.success(`已发起上传文件夹（${uploaded.length} 项）`)
        }
        await loadDir(targetDir)
        if (targetDir !== currentDir) await loadDir(currentDir)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
      return
    }
    uploadDirRef.current = targetDir
    dirInputRef.current?.click()
  }

  const uploadBrowserDirectoryFiles = async (files: FileList | null, targetDir: string) => {
    if (!files || files.length === 0) return
    const createdDirs = new Set<string>()
    let uploadedCount = 0
    for (const file of Array.from(files)) {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
      const parts = rel.split('/').filter(Boolean)
      const fileName = parts.pop() || file.name
      let walkDir = targetDir
      for (const seg of parts) {
        walkDir = joinRemote(walkDir, seg)
        if (!createdDirs.has(walkDir)) {
          createdDirs.add(walkDir)
          try {
            await backendApi.sftpMkdir(sessionId, walkDir)
          } catch {
            // 目录已存在时忽略继续上传
          }
        }
      }
      try {
        const base64 = await readFileAsBase64(file)
        await backendApi.sftpUploadBytes(sessionId, joinRemote(walkDir, fileName), base64)
        uploadedCount += 1
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
    if (dirInputRef.current) dirInputRef.current.value = ''
    if (uploadedCount > 0) {
      toast.success(`已上传文件夹（${uploadedCount} 个文件）`)
    }
    await loadDir(targetDir)
    if (targetDir !== currentDir) await loadDir(currentDir)
  }

  useEffect(() => {
    const el = dirInputRef.current
    if (!el) return
    el.setAttribute('webkitdirectory', '')
    el.setAttribute('directory', '')
  }, [])

  const handleLocateTransferDir = useCallback(
    (dirPath: string) => {
      const normalized = normalizeRemotePath(dirPath || currentDirRef.current)
      void navigateTo(normalized, { scrollTop: true, userInitiated: true }).then((ok) => {
        if (ok) triggerRevealDirPulse()
      })
    },
    [navigateTo, triggerRevealDirPulse]
  )

  const uploadBrowserFiles = async (files: FileList | null, targetDir: string) => {
    if (!files || files.length === 0) return
    for (const file of Array.from(files)) {
      try {
        const base64 = await readFileAsBase64(file)
        await backendApi.sftpUploadBytes(sessionId, joinRemote(targetDir, file.name), base64)
        toast.success(`已上传 ${file.name}`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = ''
    await loadDir(targetDir)
    if (targetDir !== currentDir) await loadDir(currentDir)
  }

  const triggerDownloadEntries = async (targets: SftpEntry[]) => {
    if (targets.length === 0) {
      toast.info('请先选择要下载的文件或目录')
      return
    }
    // 非 Wails 环境（Android APK / 浏览器模式）走 HTTP 流式下载，规避桌面原生保存框报错
    if (!isWailsRuntime()) {
      if (targets.some((t) => t.isDir)) {
        toast.info('移动端请先右键压缩为 .tar.gz 后下载')
        return
      }
      if (targets.length === 1) {
        triggerStreamDownload(sessionId, targets[0])
        toast.success(`已开始下载 ${targets[0].name}`)
      } else {
        targets.forEach((entry, idx) => {
          window.setTimeout(() => {
            triggerStreamDownload(sessionId, entry)
          }, idx * 180)
        })
        toast.success(`已开始下载 ${targets.length} 个文件`)
      }
      return
    }
    try {
      const singleFileNoDefaultDir =
        targets.length === 1 && !targets[0].isDir && !defaultDownloadDir.trim()
      if (singleFileNoDefaultDir) {
        const saved = await backendApi.sftpDownloadDialog(sessionId, targets[0].path)
        if (saved) toast.success(`已开始下载 ${targets[0].name}`)
      } else {
        await backendApi.sftpDownloadPaths(
          sessionId,
          targets.map((t) => t.path),
          ''
        )
        toast.success(
          targets.length === 1
            ? `已开始下载 ${targets[0].name}`
            : `已开始批量下载 ${targets.length} 项`
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRelayDrop = async (payload: RemoteDragPayload, targetDir: string) => {
    if (!payload.path || payload.sessionId === sessionId) return
    const dstPath = joinRemote(targetDir, payload.name || payload.path.split('/').pop() || 'file')
    try {
      await backendApi.sftpRelayTransfer(payload.sessionId, payload.path, sessionId, dstPath)
      toast.success(`已发起跨机直传：${payload.name}`)
      window.setTimeout(() => {
        if (isLiveConnected()) {
          void loadDir(currentDirRef.current, { silent: true })
        }
      }, 600)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.toLowerCase().includes('already exists')) {
        setOverwriteConfirm({
          srcSessionId: payload.sessionId,
          srcPath: payload.path,
          dstPath,
          name: payload.name
        })
      } else {
        toast.error(msg)
      }
    }
  }

  const handlePaneDrop = async (e: React.DragEvent, targetDir: string) => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    setDropHoverDir(null)
    const fallbackRemote = getActiveRemoteDrag()
    setActiveRemoteDrag(null)

    if (e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME) || fallbackRemote) {
      const raw = e.dataTransfer?.getData(ARCSSH_REMOTE_DRAG_MIME)
      if (raw) {
        try {
          const payload = JSON.parse(raw) as RemoteDragPayload
          await handleRelayDrop(payload, targetDir)
          return
        } catch {
          // 忽略格式异常的拖拽数据
        }
      }
      if (fallbackRemote && fallbackRemote.sessionId !== sessionId) {
        await handleRelayDrop(fallbackRemote, targetDir)
        return
      }
      if (e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)) return
    }

    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      await uploadBrowserFiles(e.dataTransfer.files, targetDir)
    }
  }

  const sendToActiveTerminal = (cmd: string, focusAfter = false, successMsg?: string) => {
    if (!effectiveShellId || !sendInputToTerminal(effectiveShellId, cmd)) {
      toast.warning('当前没有活动的终端')
      return
    }
    if (focusAfter) focusTerminal(effectiveShellId)
    if (successMsg) toast.success(successMsg)
  }

  const insertPathToTerminal = (remotePath: string) => {
    sendToActiveTerminal(`${quoteShellPath(remotePath)} `, false, '已插入路径到终端')
  }

  const cdInTerminal = (dirPath: string) => {
    const normalized = normalizeRemotePath(dirPath)
    window.dispatchEvent(
      new CustomEvent('arcssh:sftp-cd-terminal', {
        detail: { sessionId, path: normalized }
      })
    )
  }

  const tailFileInTerminal = (filePath: string) => {
    const escaped = `'${filePath.replace(/'/g, `'\\''`)}'`
    sendToActiveTerminal(`tail -f ${escaped}\r`, true)
  }

  const copyPaths = (paths: string[]) => {
    if (paths.length === 0) return
    void copyTextCrossPlatform(paths.join('\n'))
    toast.success(paths.length === 1 ? '已复制完整路径' : `已复制 ${paths.length} 条路径`)
  }

  const closePane = () => {
    if (onClosePane) onClosePane()
    else useSessionsStore.getState().togglePane(sessionId, 'showFiles')
  }

  const isBottom = dockMode === 'bottom' && !isMobile

  const iconBtnCls = isMobile ? 'size-8' : ''

  const activeBookmarkList =
    bookmarkScopeTab === 'host' ? hostBookmarkItems : globalBookmarkItems

  // 书签管理弹出层（支持当前主机 / 全局共享、新建与编辑命名书签、一键跳转与终端 cd）
  const bookmarksControl = (
    <Popover
      open={bookmarksOpen}
      onOpenChange={(nextOpen) => {
        setBookmarksOpen(nextOpen)
        if (!nextOpen) {
          setBookmarkFormOpen(false)
          setEditingBookmarkId(null)
          setEditingLegacyPath(null)
        }
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              onClick={(e) => e.stopPropagation()}
              className={cn(
                'inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                isCurrentBookmarked && 'text-warning hover:text-warning'
              )}
              aria-label="书签管理"
            >
              <Star className={cn('size-3.5', isCurrentBookmarked && 'fill-current')} />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>目录书签管理</TooltipContent>
      </Tooltip>

      <PopoverContent
        align={isBottom ? 'end' : 'start'}
        sideOffset={6}
        collisionPadding={12}
        className="flex h-[min(420px,64vh)] w-[390px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-line bg-popover p-2.5 shadow-[var(--shadow-popover)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 单行顶栏：分段切换 + 新建按钮 */}
        <div className="flex shrink-0 items-center justify-between gap-2">
          <SegmentedTabs<'host' | 'global'>
            size="xs"
            value={bookmarkScopeTab}
            onChange={setBookmarkScopeTab}
            items={[
              {
                value: 'host',
                label: '当前主机',
                icon: Server,
                count: hostBookmarkItems.length
              },
              {
                value: 'global',
                label: '全局共享',
                icon: Globe,
                count: globalBookmarkItems.length
              }
            ]}
          />
          <Button
            variant={bookmarkFormOpen ? 'secondary' : 'ghost'}
            size="xs"
            className="shrink-0 whitespace-nowrap"
            onClick={() => {
              if (bookmarkFormOpen) {
                setBookmarkFormOpen(false)
                setEditingBookmarkId(null)
                setEditingLegacyPath(null)
              } else {
                openNewBookmarkForm()
              }
            }}
          >
            {!bookmarkFormOpen && <Plus className="size-3.5" />}
            <span>{bookmarkFormOpen ? '收起' : '新建'}</span>
          </Button>
        </div>

        {/* 紧凑两行新建/编辑表单 */}
        {bookmarkFormOpen && (
          <div className="mt-2 shrink-0 space-y-2 rounded-lg bg-group p-2">
            <div className="flex items-center gap-1.5">
              <Input
                value={bookmarkNameInput}
                onChange={(e) => setBookmarkNameInput(e.target.value)}
                placeholder="名称（如 Nginx）"
                aria-label="书签名称"
                className="h-7 w-[38%] shrink-0 text-sm"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleSaveBookmarkForm()
                  } else if (e.key === 'Escape') {
                    e.stopPropagation()
                    setBookmarkFormOpen(false)
                  }
                }}
              />
              <Input
                value={bookmarkPathInput}
                onChange={(e) => setBookmarkPathInput(e.target.value)}
                placeholder="/etc/nginx"
                aria-label="远端路径"
                className="h-7 min-w-0 flex-1 font-mono text-sm"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleSaveBookmarkForm()
                  } else if (e.key === 'Escape') {
                    e.stopPropagation()
                    setBookmarkFormOpen(false)
                  }
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <SegmentedTabs<'host' | 'global'>
                size="xs"
                value={hostId ? bookmarkScopeInput : 'global'}
                onChange={setBookmarkScopeInput}
                items={[
                  { value: 'host', label: '仅当前主机', disabled: !hostId },
                  { value: 'global', label: '全局共享' }
                ]}
              />

              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setBookmarkFormOpen(false)
                    setEditingBookmarkId(null)
                    setEditingLegacyPath(null)
                  }}
                >
                  取消
                </Button>
                <Button size="xs" onClick={() => void handleSaveBookmarkForm()}>
                  保存
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* 书签单行列表（固定高度内滚动） */}
        <div className="mt-2 min-h-0 flex-1 space-y-0.5 overflow-y-auto">
          {activeBookmarkList.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2.5 text-sm text-muted-foreground">
              <span>
                {bookmarkScopeTab === 'host' ? '当前主机暂无书签' : '暂无全局共享书签'}
              </span>
              {!bookmarkFormOpen && (
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => openNewBookmarkForm(bookmarkScopeTab)}
                >
                  <Plus className="size-3.5" />
                  <span>收藏当前目录</span>
                </Button>
              )}
            </div>
          ) : (
            activeBookmarkList.map((item) => {
              const isCurrent = item.path === normalizeRemotePath(currentDir)
              return (
                <div
                  key={item.id}
                  className={cn(
                    'group flex h-8 items-center justify-between gap-2 rounded-md px-2 transition-colors duration-150 hover:bg-hover',
                    isCurrent && 'bg-selected'
                  )}
                >
                  <button
                    type="button"
                    title={`${item.name} — ${item.path}`}
                    className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
                    onClick={() => {
                      setBookmarksOpen(false)
                      void navigateTo(item.path, { scrollTop: true, userInitiated: true })
                    }}
                  >
                    <span
                      className={cn(
                        'shrink-0 max-w-[44%] truncate text-sm text-foreground',
                        isCurrent && 'font-medium'
                      )}
                    >
                      {item.name}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-subtle-foreground">
                      {item.path}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
                    <button
                      type="button"
                      title="在终端 cd 进入此目录"
                      aria-label={`终端进入 ${item.name}`}
                      className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
                      onClick={(e) => {
                        e.stopPropagation()
                        setBookmarksOpen(false)
                        cdInTerminal(item.path)
                      }}
                    >
                      <Terminal className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      title="编辑书签"
                      aria-label={`编辑 ${item.name}`}
                      className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
                      onClick={(e) => {
                        e.stopPropagation()
                        openEditBookmarkForm(item)
                      }}
                    >
                      <Pencil className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      title="删除书签"
                      aria-label={`删除 ${item.name}`}
                      className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-[var(--status-danger-bg)] hover:text-danger"
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleDeleteBookmark(item)
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )

  const enterEditPath = () => {
    setPathInput(currentDir)
    setEditingPath(true)
  }

  const maxVisibleTailSegments = isBottom ? 4 : 3
  const collapsedSegments =
    pathSegments.length > maxVisibleTailSegments
      ? pathSegments.slice(0, pathSegments.length - maxVisibleTailSegments)
      : []
  const visibleTailSegments =
    collapsedSegments.length > 0
      ? pathSegments.slice(pathSegments.length - maxVisibleTailSegments)
      : pathSegments

  useLayoutEffect(() => {
    if (editingPath || !visible) return
    const el = breadcrumbScrollRef.current
    if (!el) return
    el.scrollLeft = el.scrollWidth
  }, [currentDir, editingPath, visible, dockMode])

  // 现代胶囊路径栏：最左内置轻巧返回上级图标，末级目录清晰加粗，零老旧双框堆叠感
  const breadcrumbBar = (
    <div
      className={cn(
        'group/path flex h-7 min-w-0 flex-1 items-center justify-between gap-1 rounded-lg border border-line-subtle px-1.5 text-sm transition-[background-color,border-color,box-shadow] duration-160 ease-[var(--ease-spring)]',
        revealDirPulse || followPulse
          ? 'border-brand/35 bg-selected'
          : editingPath
            ? 'border-brand/70 bg-[var(--control-bg-focus)] ring-[3px] ring-brand/20'
            : 'bg-surface-2/75 hover:border-line hover:bg-surface-2'
      )}
      onClick={(e) => {
        if (!editingPath && e.target === e.currentTarget) {
          enterEditPath()
        }
      }}
      onDoubleClick={() => {
        if (!editingPath) enterEditPath()
      }}
    >
      {!editingPath ? (
        <>
          <div
            ref={breadcrumbScrollRef}
            className="no-scrollbar flex min-w-0 flex-1 items-center justify-start gap-0.5 overflow-x-auto whitespace-nowrap"
            onClick={(e) => {
              if (e.target === e.currentTarget) enterEditPath()
            }}
          >
            {!isBottom && currentDir !== '/' && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="返回上级目录"
                    onClick={(e) => {
                      e.stopPropagation()
                      void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
                    }}
                    className="mr-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-150 active:scale-90 hover:bg-hover hover:text-foreground"
                  >
                    <CornerLeftUp className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>返回上级 ({parentDir(currentDir)})</TooltipContent>
              </Tooltip>
            )}
            <button
              type="button"
              title="/"
              className={cn(
                'shrink-0 rounded-sm px-1 py-0.5 font-mono text-xs transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                pathSegments.length === 0 ? 'font-medium text-foreground' : 'text-subtle-foreground'
              )}
              onClick={(e) => {
                e.stopPropagation()
                void navigateTo('/', { scrollTop: true, userInitiated: true })
              }}
            >
              /
            </button>

            {collapsedSegments.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5">
                <ChevronRight className="size-2.5 shrink-0 text-subtle-foreground/65" />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      title={collapsedSegments.map((s) => s.name).join(' / ')}
                      onClick={(e) => e.stopPropagation()}
                      className="rounded-sm px-1 py-0.5 font-mono text-xs leading-none text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground"
                    >
                      …
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="min-w-44">
                    {collapsedSegments.map((seg) => (
                      <DropdownMenuItem
                        key={seg.path}
                        onClick={() => void navigateTo(seg.path, { scrollTop: true, userInitiated: true })}
                      >
                        <Folder className="size-4 shrink-0 text-info" />
                        <span className="truncate font-mono text-sm">{seg.path}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            )}

            {visibleTailSegments.map((seg, idx) => {
              const isLast = idx === visibleTailSegments.length - 1
              return (
                <span key={seg.path} className="inline-flex shrink-0 items-center gap-0.5">
                  <ChevronRight className="size-2.5 shrink-0 text-subtle-foreground/65" />
                  <button
                    type="button"
                    title={seg.path}
                    className={cn(
                      'shrink-0 truncate rounded-sm px-1 py-0.5 text-left font-mono text-xs transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                      isLast
                        ? isBottom
                          ? 'max-w-[200px] font-medium text-foreground'
                          : 'max-w-[150px] font-medium text-foreground'
                        : isBottom
                          ? 'max-w-[140px] text-muted-foreground'
                          : 'max-w-[90px] text-muted-foreground'
                    )}
                    onClick={(e) => {
                      e.stopPropagation()
                      void navigateTo(seg.path, { scrollTop: true, userInitiated: true })
                    }}
                  >
                    {seg.name}
                  </button>
                </span>
              )
            })}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              title="编辑路径"
              onClick={(e) => {
                e.stopPropagation()
                enterEditPath()
              }}
              className="inline-flex h-5 w-0 shrink-0 items-center justify-center overflow-hidden rounded-sm text-muted-foreground opacity-0 transition-[opacity,background-color,color] duration-150 hover:bg-hover hover:text-foreground group-hover/path:w-5 group-hover/path:opacity-100 focus-visible:w-5 focus-visible:opacity-100"
            >
              <Pencil className="size-3" />
            </button>
            {bookmarksControl}
            {!isBottom && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="筛选文件"
                    onClick={(e) => {
                      e.stopPropagation()
                      setFilterOpen((v) => !v)
                    }}
                    className={cn(
                      'inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                      (filterOpen || filterText) && 'bg-selected text-foreground'
                    )}
                  >
                    <Search className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>筛选当前目录</TooltipContent>
              </Tooltip>
            )}
          </div>
        </>
      ) : (
        <input
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          className="h-6 min-w-0 flex-1 bg-transparent px-1 font-mono text-sm text-foreground outline-none"
          onBlur={() => setEditingPath(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              setEditingPath(false)
              if (pathInput.trim()) {
                const resolved = resolveRemotePathInput(pathInput, homeDir, currentDir)
                void navigateTo(resolved, { scrollTop: true, userInitiated: true })
              }
            } else if (e.key === 'Escape') {
              setEditingPath(false)
            }
          }}
        />
      )}
    </div>
  )

  // 跟随终端目录开关
  const followToggleBtn = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-pressed={followCwd}
          className={cn(
            iconBtnCls,
            followPulse && 'bg-[var(--status-info-bg)] text-info'
          )}
          onClick={() => setFollowCwd((v) => !v)}
        >
          <Link2 className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{followCwd ? '跟随终端目录：已开启' : '跟随终端目录：已关闭'}</TooltipContent>
    </Tooltip>
  )

  // 切换停靠按钮
  const dockToggleBtn =
    onToggleDock && !isMobile ? (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-xs" className={iconBtnCls} onClick={onToggleDock}>
            {dockMode === 'left' ? <PanelBottom className="size-3.5" /> : <PanelLeft className="size-3.5" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          {dockMode === 'left' ? '切换到底部宽表' : '切换到左侧边栏'}
        </TooltipContent>
      </Tooltip>
    ) : null

  // 导航按钮组
  const navGroup = (
    <div className="flex shrink-0 items-center gap-0.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className={iconBtnCls}
            disabled={!historyNav.canBack}
            onClick={goBack}
          >
            <ArrowLeft className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>后退</TooltipContent>
      </Tooltip>

      {isBottom && !isMobile && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className={iconBtnCls}
              disabled={!historyNav.canForward}
              onClick={goForward}
            >
              <ArrowRight className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>前进</TooltipContent>
        </Tooltip>
      )}

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className={iconBtnCls}
            disabled={currentDir === '/'}
            onClick={() => void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })}
          >
            <CornerLeftUp className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>上级目录</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className={iconBtnCls}
            onClick={() => void navigateTo(homeDir, { scrollTop: true, userInitiated: true })}
          >
            <Home className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>家目录 ({homeDir})</TooltipContent>
      </Tooltip>
    </div>
  )

  // 渲染表头排序箭头
  const renderSortHeader = (
    field: SortField,
    label: string,
    _alignRight = false,
    extraClass?: string
  ) => {
    const active = sortField === field
    return (
      <button
        type="button"
        onClick={() => toggleSort(field)}
        className={cn(
          'flex w-full items-center justify-center gap-1 text-sm font-medium transition-colors hover:text-foreground',
          active ? 'text-foreground' : 'text-muted-foreground',
          extraClass
        )}
      >
        <span>{label}</span>
        {active &&
          (sortOrder === 'asc' ? (
            <ArrowUp className="size-3 text-foreground" />
          ) : (
            <ArrowDown className="size-3 text-foreground" />
          ))}
      </button>
    )
  }

  // 分级右键菜单：高频项保留一级并标快捷键（Enter / F2 / Del），低频项收拢至二级子菜单（最多两层）
  const renderContextMenu = () => {
    if (!contextMenu) return null
    const target = contextMenu.entry
    const isMulti = Boolean(target && selectedPaths.size > 1 && selectedPaths.has(target.path))
    const menuItemCls =
      'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-foreground outline-none select-none transition-colors duration-150 hover:bg-hover disabled:opacity-45 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground'
    const dangerItemCls =
      'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-danger outline-none select-none transition-colors duration-150 hover:bg-[var(--status-danger-bg)] [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-danger'
    const kbdCls = 'ml-auto pl-3 font-mono text-xs text-subtle-foreground'
    const sep = <div className="my-1 h-px bg-line-subtle" />

    const runAndClose = (fn: () => void) => {
      setContextMenu(null)
      fn()
    }

    const uploadTargetDir = target?.isDir ? target.path : currentDir
    const newTargetEntry = target?.isDir ? target : null
    const terminalTargetDir = target ? (target.isDir ? target.path : parentDir(target.path)) : currentDir

    return createPortal(
      <div
        ref={menuRef}
        role="menu"
        style={{ left: contextMenu.x, top: contextMenu.y }}
        className="fixed z-50 min-w-48 rounded-lg border border-line bg-popover p-1 shadow-[var(--shadow-popover)]"
        onContextMenu={(e) => e.preventDefault()}
      >
        {isMulti ? (
          <>
            <button
              type="button"
              className={menuItemCls}
              onClick={() => runAndClose(() => void triggerDownloadEntries(selectedEntries))}
            >
              <Download />
              <span>下载选中 ({selectedEntries.length})</span>
            </button>
            <button
              type="button"
              className={menuItemCls}
              onClick={() =>
                runAndClose(() => copyPaths(selectedEntries.map((item) => item.path)))
              }
            >
              <Copy />
              <span>复制路径 ({selectedEntries.length})</span>
            </button>
            {sep}
            <ContextSubMenu icon={<MoreHorizontal />} label="其他">
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => openCompressPrompt(selectedEntries))}
              >
                <Archive />
                <span>压缩为 .tar.gz ({selectedEntries.length})</span>
              </button>
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => setChmodTargets(selectedEntries))}
              >
                <Shield />
                <span>批量修改权限 ({selectedEntries.length})</span>
              </button>
            </ContextSubMenu>
            {sep}
            <button
              type="button"
              className={dangerItemCls}
              onClick={() => runAndClose(() => setDeleteTargets(selectedEntries))}
            >
              <Trash2 />
              <span>删除选中 ({selectedEntries.length})</span>
              <span className="ml-auto pl-3 font-mono text-xs text-danger/70">Del</span>
            </button>
          </>
        ) : target ? (
          <>
            {/* 一级高频项 */}
            {!target.isDir ? (
              <>
                <button
                  type="button"
                  className={menuItemCls}
                  onClick={() =>
                    runAndClose(() =>
                      useUiStore
                        .getState()
                        .openFileEditor(sessionId, target.path, target.name, { preview: false })
                    )
                  }
                >
                  <FileCode2 />
                  <span>在线编辑</span>
                  <span className={kbdCls}>Enter</span>
                </button>
                <button
                  type="button"
                  className={menuItemCls}
                  onClick={() => runAndClose(() => void triggerDownloadEntries([target]))}
                >
                  <Download />
                  <span>下载文件</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={menuItemCls}
                  onClick={() =>
                    runAndClose(() =>
                      void navigateTo(target.path, { scrollTop: true, userInitiated: true })
                    )
                  }
                >
                  <FolderOpen />
                  <span>打开目录</span>
                  <span className={kbdCls}>Enter</span>
                </button>
                <button
                  type="button"
                  className={menuItemCls}
                  onClick={() => runAndClose(() => void triggerDownloadEntries([target]))}
                >
                  <Download />
                  <span>下载文件夹</span>
                </button>
              </>
            )}

            <button
              type="button"
              className={menuItemCls}
              onClick={() => runAndClose(() => copyPaths([target.path]))}
            >
              <Copy />
              <span>复制完整路径</span>
            </button>
            <button
              type="button"
              className={menuItemCls}
              onClick={() => runAndClose(() => openPrompt('rename', target))}
            >
              <Edit3 />
              <span>重命名</span>
              <span className={kbdCls}>F2</span>
            </button>

            {sep}

            {/* 二级分级子菜单 */}
            {!target.isDir && (
              <ContextSubMenu icon={<FileCode2 />} label="打开方式">
                <button
                  type="button"
                  className={menuItemCls}
                  onClick={() =>
                    runAndClose(() =>
                      useUiStore
                        .getState()
                        .openFileEditor(sessionId, target.path, target.name, { preview: false })
                    )
                  }
                >
                  <FileCode2 />
                  <span>在线编辑</span>
                </button>
                <button
                  type="button"
                  className={menuItemCls}
                  onClick={() => runAndClose(() => tailFileInTerminal(target.path))}
                >
                  <ScrollText />
                  <span>终端 tail -f 追踪</span>
                </button>
                {isExtractableArchive(target.name) && (
                  <button
                    type="button"
                    className={menuItemCls}
                    onClick={() => runAndClose(() => void handleExtractArchive(target))}
                  >
                    <PackageOpen />
                    <span>原地解压</span>
                  </button>
                )}
              </ContextSubMenu>
            )}

            <ContextSubMenu icon={<Upload />} label="上传">
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => void triggerUpload(uploadTargetDir))}
              >
                <Upload />
                <span>{target.isDir ? '上传文件到此目录' : '上传文件'}</span>
              </button>
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => void triggerUploadDirectory(uploadTargetDir))}
              >
                <FolderInput />
                <span>{target.isDir ? '上传文件夹到此目录' : '上传文件夹'}</span>
              </button>
            </ContextSubMenu>

            <ContextSubMenu icon={<FilePlus />} label="新建">
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => openPrompt('mkfile', newTargetEntry))}
              >
                <FilePlus />
                <span>新建文件并编辑</span>
              </button>
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => openPrompt('mkdir', newTargetEntry))}
              >
                <FolderPlus />
                <span>新建文件夹</span>
              </button>
            </ContextSubMenu>

            <ContextSubMenu icon={<Terminal />} label="终端">
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => cdInTerminal(terminalTargetDir))}
              >
                <Terminal />
                <span>{target.isDir ? '在终端打开此目录' : '在终端打开所在目录'}</span>
              </button>
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => insertPathToTerminal(target.path))}
              >
                <Send />
                <span>插入路径到终端</span>
              </button>
            </ContextSubMenu>

            <ContextSubMenu icon={<MoreHorizontal />} label="其他">
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => setChmodTargets([target]))}
              >
                <Shield />
                <span>可视化权限</span>
              </button>
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => openCompressPrompt([target]))}
              >
                <Archive />
                <span>压缩为 .tar.gz</span>
              </button>
              {relayAction && (
                <button
                  type="button"
                  disabled={relayAction.disabled}
                  className={menuItemCls}
                  onClick={() => runAndClose(() => relayAction.onRelay(target))}
                >
                  <ArrowLeftRight />
                  <span>{relayAction.contextLabel}</span>
                </button>
              )}
            </ContextSubMenu>

            {sep}

            <button
              type="button"
              className={menuItemCls}
              onClick={() => runAndClose(() => void loadDir(currentDir))}
            >
              <RefreshCw />
              <span>刷新</span>
            </button>

            <button
              type="button"
              className={dangerItemCls}
              onClick={() => runAndClose(() => setDeleteTargets([target]))}
            >
              <Trash2 />
              <span>删除</span>
              <span className="ml-auto pl-3 font-mono text-xs text-danger/70">Del</span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={menuItemCls}
              onClick={() => runAndClose(() => void loadDir(currentDir))}
            >
              <RefreshCw />
              <span>刷新目录</span>
            </button>

            <ContextSubMenu icon={<Upload />} label="上传">
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => void triggerUpload(currentDir))}
              >
                <Upload />
                <span>上传文件</span>
              </button>
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => void triggerUploadDirectory(currentDir))}
              >
                <FolderInput />
                <span>上传文件夹</span>
              </button>
            </ContextSubMenu>

            <ContextSubMenu icon={<FilePlus />} label="新建">
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => openPrompt('mkfile', null))}
              >
                <FilePlus />
                <span>新建文件并编辑</span>
              </button>
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => openPrompt('mkdir', null))}
              >
                <FolderPlus />
                <span>新建文件夹</span>
              </button>
            </ContextSubMenu>

            {sep}

            <ContextSubMenu icon={<Terminal />} label="终端">
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => cdInTerminal(currentDir))}
              >
                <Terminal />
                <span>在终端打开此目录</span>
              </button>
              <button
                type="button"
                className={menuItemCls}
                onClick={() => runAndClose(() => insertPathToTerminal(currentDir))}
              >
                <Send />
                <span>插入当前路径到终端</span>
              </button>
            </ContextSubMenu>

            <button
              type="button"
              className={menuItemCls}
              onClick={() => runAndClose(() => copyPaths([currentDir]))}
            >
              <Copy />
              <span>复制当前路径</span>
            </button>
          </>
        )}
      </div>,
      document.body
    )
  }

  // 不可见时保留轻量空壳以维持目录状态与历史，不渲染虚拟列表 DOM
  if (!visible) {
    return null
  }

  const virtualItems = rowVirtualizer.getVirtualItems()

  return (
    <div
      style={{ '--wails-drop-target': 'drop' } as CSSProperties}
      data-sftp-drop-session={sessionId}
      data-sftp-drop-dir={currentDir}
      className={cn(
        'arc-slide-in-left relative flex h-full w-full flex-col overflow-hidden bg-surface-1',
        dragOver && 'wails-drop-target-active'
      )}
      onDragOver={(e) => {
        const isRemote = e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)
        const isFiles = e.dataTransfer?.types.includes('Files')
        if (!isFiles && !isRemote) {
          return
        }
        if (isRemote) {
          const active = getActiveRemoteDrag()
          if (active && active.sessionId === sessionId) return
          setDragMode('relay')
        } else {
          setDragMode('upload')
        }
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        setDragOver(false)
        setDropHoverDir(null)
      }}
      onDrop={(e) => void handlePaneDrop(e, currentDir)}
    >
      {isBottom ? (
        /* 底部宽表模式：单行工具条 */
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line-subtle bg-surface-1 px-2.5">
          {navGroup}
          {breadcrumbBar}

          <div className="flex shrink-0 items-center gap-1.5">
            <div className="relative w-36">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-subtle-foreground" />
              <Input
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="筛选文件..."
                className="pl-7 pr-6 text-sm"
              />
              {filterText && (
                <button
                  type="button"
                  onClick={() => setFilterText('')}
                  className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-0.5">
              {followToggleBtn}

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-xs" className={iconBtnCls} onClick={() => void syncFromTerminalCwd()}>
                    <Crosshair className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>同步终端当前目录</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-xs" className={iconBtnCls} onClick={() => openPrompt('mkfile', null)}>
                    <FilePlus className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>新建文件并编辑</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-xs" className={iconBtnCls} onClick={() => openPrompt('mkdir', null)}>
                    <FolderPlus className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>新建目录</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-xs" className={iconBtnCls} onClick={() => void loadDir(currentDir)}>
                    <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>刷新</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-pressed={showHidden}
                    className={iconBtnCls}
                    onClick={toggleShowHidden}
                  >
                    {showHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{showHidden ? '隐藏点文件' : '显示隐藏文件'}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className={iconBtnCls}
                    onClick={() => void triggerUpload(currentDir)}
                  >
                    <Upload className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>上传文件</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className={iconBtnCls}
                    onClick={() => void triggerUploadDirectory(currentDir)}
                  >
                    <FolderInput className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>上传文件夹</TooltipContent>
              </Tooltip>

              <TransferManagerPopover
                sessionId={sessionId}
                open={transferManagerOpen}
                onOpenChange={setTransferManagerOpen}
                onLocateDir={handleLocateTransferDir}
                iconBtnCls={iconBtnCls}
                align="end"
              />

              {dockToggleBtn}

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-xs" className={iconBtnCls} onClick={closePane}>
                    <X className="size-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>收起文件栏</TooltipContent>
              </Tooltip>
            </div>
          </div>
        </div>
      ) : (
        /* 左侧边栏模式：头部统一纯图标排布（跨机传按需展示 + 新建文件 + 新建目录 + 刷新 + 显示隐藏 + 更多） */
        <div className="shrink-0 border-b border-line-subtle bg-surface-1">
          <div className="flex h-9 items-center justify-between gap-2 px-2.5">
            <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
              <span className="shrink-0 whitespace-nowrap text-base font-semibold text-foreground">
                文件
              </span>
              <span className="shrink-0 whitespace-nowrap text-xs leading-none text-subtle-foreground tabular-nums">
                {displayRows.length}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              {relayAction && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="inline-flex">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={relayAction.label}
                        className={iconBtnCls}
                        disabled={relayAction.disabled || selectedEntries.length === 0}
                        onClick={() => {
                          const target = selectedEntries[0]
                          if (target) relayAction.onRelay(target)
                          else toast.info('请先选择要传输的文件或目录')
                        }}
                      >
                        <ArrowLeftRight className="size-3.5" />
                      </Button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    {relayAction.label}（可直接拖拽文件到对侧）
                  </TooltipContent>
                </Tooltip>
              )}

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="新建文件并编辑"
                    className={iconBtnCls}
                    onClick={() => openPrompt('mkfile', null)}
                  >
                    <FilePlus className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>新建文件并编辑</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="新建目录"
                    className={iconBtnCls}
                    onClick={() => openPrompt('mkdir', null)}
                  >
                    <FolderPlus className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>新建目录</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="刷新"
                    className={iconBtnCls}
                    onClick={() => void loadDir(currentDir)}
                  >
                    <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>刷新</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="显示隐藏文件"
                    aria-pressed={showHidden}
                    className={iconBtnCls}
                    onClick={toggleShowHidden}
                  >
                    {showHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{showHidden ? '隐藏点文件' : '显示隐藏文件'}</TooltipContent>
              </Tooltip>

              <TransferManagerPopover
                sessionId={sessionId}
                open={transferManagerOpen}
                onOpenChange={setTransferManagerOpen}
                onLocateDir={handleLocateTransferDir}
                iconBtnCls={iconBtnCls}
                align="start"
              />

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-xs" className={iconBtnCls} title="更多操作">
                    <MoreHorizontal className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-44 rounded-lg border border-line bg-popover p-1 shadow-[var(--shadow-popover)]"
                >
                  <DropdownMenuItem onClick={() => void triggerUpload(currentDir)}>
                    <Upload />
                    <span>上传文件</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void triggerUploadDirectory(currentDir)}>
                    <FolderInput />
                    <span>上传文件夹</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={selectedEntries.length === 0}
                    onClick={() => void triggerDownloadEntries(selectedEntries)}
                  >
                    <Download />
                    <span>下载选中</span>
                  </DropdownMenuItem>
                  {relayAction && (
                    <DropdownMenuItem
                      disabled={relayAction.disabled || selectedEntries.length === 0}
                      onClick={() => {
                        const target = selectedEntries[0]
                        if (target) relayAction.onRelay(target)
                      }}
                    >
                      <ArrowLeftRight />
                      <span className="truncate">{relayAction.label}</span>
                    </DropdownMenuItem>
                  )}

                  <DropdownMenuSeparator />

                  <DropdownMenuItem disabled={!historyNav.canBack} onClick={goBack}>
                    <ArrowLeft />
                    <span>后退目录</span>
                  </DropdownMenuItem>
                  {historyNav.canForward && (
                    <DropdownMenuItem onClick={goForward}>
                      <ArrowRight />
                      <span>前进目录</span>
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    disabled={currentDir === '/'}
                    onClick={() =>
                      void navigateTo(parentDir(currentDir), {
                        scrollTop: true,
                        userInitiated: true
                      })
                    }
                  >
                    <CornerLeftUp />
                    <span>上级目录</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() =>
                      void navigateTo(homeDir, { scrollTop: true, userInitiated: true })
                    }
                  >
                    <Home />
                    <span>回到家目录</span>
                  </DropdownMenuItem>

                  <DropdownMenuSeparator />

                  <DropdownMenuItem onClick={() => setFollowCwd((v) => !v)}>
                    <Link2 />
                    <span className="flex-1">跟随终端目录</span>
                    <Check className={cn('size-3.5', followCwd ? 'text-foreground' : 'opacity-0')} />
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void syncFromTerminalCwd()}>
                    <Crosshair />
                    <span>同步终端目录</span>
                  </DropdownMenuItem>
                  {!isMobile && (
                    <DropdownMenuItem
                      onClick={() => setViewMode((m) => (m === 'tree' ? 'list' : 'tree'))}
                    >
                      {viewMode === 'tree' ? <List /> : <FolderTree />}
                      <span>{viewMode === 'tree' ? '切列表视图' : '切树形视图'}</span>
                    </DropdownMenuItem>
                  )}

                  <DropdownMenuSeparator />

                  {(['name', 'modTime', 'size', 'perm'] as SortField[]).map((field) => {
                    const active = sortField === field
                    return (
                      <DropdownMenuItem key={field} onClick={() => toggleSort(field)}>
                        <Check className={cn('size-3.5', active ? 'text-foreground' : 'opacity-0')} />
                        <span className="flex-1">按{SORT_LABELS[field]}排序</span>
                        {active &&
                          (sortOrder === 'asc' ? (
                            <ArrowUp className="size-3 text-foreground" />
                          ) : (
                            <ArrowDown className="size-3 text-foreground" />
                          ))}
                      </DropdownMenuItem>
                    )
                  })}

                  {(dockToggleBtn || onClosePane || !isMobile) && (
                    <>
                      <DropdownMenuSeparator />
                      {onToggleDock && !isMobile && (
                        <DropdownMenuItem onClick={onToggleDock}>
                          <PanelBottom />
                          <span>切换到底部宽表</span>
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onClick={closePane}>
                        <X />
                        <span>收起文件栏</span>
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          {/* 全宽左对齐路径面包屑条 */}
          <div className="flex items-center px-2.5 pb-2">
            {breadcrumbBar}
          </div>

          {filterOpen && (
            <div className="px-2 pb-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
                <Input
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="输入文件名筛选..."
                  autoFocus
                  className="pl-7 pr-6 text-sm"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setFilterText('')
                      setFilterOpen(false)
                    }
                  }}
                />
                {filterText && (
                  <button
                    type="button"
                    onClick={() => setFilterText('')}
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 拖入外部文件或对侧跨机文件悬浮落点提示条 */}
      {dragOver && !dropHoverDir && (
        <div className="mx-2 mt-1.5 flex shrink-0 items-center justify-between gap-2 rounded-md bg-selected px-2.5 py-1 text-xs text-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
            {dragMode === 'relay' ? (
              <ArrowLeftRight className="size-3.5 shrink-0 text-brand" />
            ) : (
              <Upload className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">
              {dragMode === 'relay'
                ? `松手跨机传至 ${currentDir}`
                : `松手上传至 ${currentDir}`}
            </span>
          </span>
        </div>
      )}

      {/* 多选紧凑批量操作条 */}
      {selectedEntries.length > 1 && (
        <div className="mx-2 mt-1.5 flex h-8 shrink-0 items-center justify-between gap-1.5 rounded-md bg-surface-2 px-2 text-xs">
          <span className="font-medium text-foreground tabular-nums">
            已选 {selectedEntries.length} 项
          </span>
          <div className="flex items-center gap-1">
            <Button
              size="xs"
              variant="secondary"
              onClick={() => void triggerDownloadEntries(selectedEntries)}
            >
              <Download className="size-3.5" />
              <span>下载({selectedEntries.length})</span>
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => openCompressPrompt(selectedEntries)}
            >
              <Archive className="size-3.5" />
              <span>压缩</span>
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => setChmodTargets(selectedEntries)}
            >
              <Shield className="size-3.5" />
              <span>改权限</span>
            </Button>
            <Button
              size="xs"
              variant="destructive-outline"
              onClick={() => setDeleteTargets(selectedEntries)}
            >
              <Trash2 className="size-3.5" />
              <span>删除</span>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => setSelectedPaths(new Set())}
            >
              取消
            </Button>
          </div>
        </div>
      )}

      {/* 文件列表主体（底部宽表模式支持横向滚动 + 右侧粘性操作列永不裁切） */}
      <div
        ref={scrollParentRef}
        tabIndex={0}
        onKeyDown={handleListKeyDown}
        onContextMenu={handleEmptyContextMenu}
        onClick={(e) => {
          if (e.target === e.currentTarget && selectedPaths.size > 0) {
            setSelectedPaths(new Set())
          }
        }}
        className={cn(
          'arc-list-contain relative flex-1 overflow-y-auto outline-none',
          isBottom ? 'overflow-x-auto pb-1' : 'py-1',
          isMobile && 'arc-touch-scroll'
        )}
      >
        {/* 底部宽表列头（表头居中，右侧操作列 sticky 永不裁切） */}
        {isBottom && (
          <div className="sticky top-0 z-10 grid h-8 min-w-[540px] grid-cols-[minmax(180px,1fr)_80px_132px_68px_88px] items-center gap-2 border-b border-line-subtle bg-surface-1 px-3">
            {renderSortHeader('name', '文件名')}
            {renderSortHeader('size', '大小')}
            {renderSortHeader('modTime', '修改时间')}
            {renderSortHeader('perm', '权限')}
            <span className="sticky right-0 bg-surface-1 text-center text-sm font-medium text-muted-foreground">
              操作
            </span>
          </div>
        )}

        {/* 顶部 .. 返回上级目录快捷行 */}
        {currentDir !== '/' && !deferredFilter.trim() && (
          isBottom ? (
            <div
              role="button"
              tabIndex={0}
              title={`返回上级目录 (${parentDir(currentDir)})`}
              style={{ height: 'var(--sftp-row-height)' }}
              onClick={() => void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })}
              onDoubleClick={() => void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
                }
              }}
              className="mx-1.5 mt-1 grid min-w-[540px] cursor-pointer grid-cols-[minmax(180px,1fr)_80px_132px_68px_88px] items-center gap-2 rounded-md px-2 text-base text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground"
            >
                <div className="flex min-w-0 items-center gap-1.5">
                  <CornerLeftUp className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="font-mono text-sm font-medium">..</span>
                </div>
                <span className="text-center font-mono text-xs text-subtle-foreground">--</span>
                <span className="text-center font-mono text-xs text-subtle-foreground">--</span>
                <span className="text-center font-mono text-xs text-subtle-foreground">--</span>
                <span />
              </div>
            ) : null
          )}

        {displayRows.length === 0 ? (
          <div className="flex h-full min-h-20 items-center justify-center text-sm text-muted-foreground">
            {loading ? '正在加载目录...' : deferredFilter.trim() ? '无匹配文件' : '空目录'}
          </div>
        ) : (
          <div
            className={isBottom ? 'min-w-[540px]' : undefined}
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative'
            }}
          >
            {virtualItems.map((vRow) => {
              const row = displayRows[vRow.index]
              const { entry, depth, expanded } = row
              const isSelected = selectedPaths.has(entry.path)
              const isEditingActive = activeEditorPath === entry.path
              const isHighlighted = highlightedPath === entry.path
              const isDropHovered = entry.isDir && dropHoverDir === entry.path
              const isHiddenItem = isHiddenFileName(entry.name)

              const dragHandlers = {
                draggable: true,
                'data-sftp-drop-session': entry.isDir ? sessionId : undefined,
                'data-sftp-drop-dir': entry.isDir ? entry.path : undefined,
                onDragStart: (e: React.DragEvent) => {
                  const payload: RemoteDragPayload = {
                    sessionId,
                    path: entry.path,
                    name: entry.name,
                    isDir: entry.isDir
                  }
                  setActiveRemoteDrag(payload)
                  e.dataTransfer.setData(ARCSSH_REMOTE_DRAG_MIME, JSON.stringify(payload))
                  e.dataTransfer.setData('text/plain', entry.path)
                  e.dataTransfer.effectAllowed = 'copy'
                },
                onDragEnd: () => {
                  setActiveRemoteDrag(null)
                },
                onDragOver: (e: React.DragEvent) => {
                  if (!entry.isDir) return
                  const isRemote = e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)
                  const isFiles = e.dataTransfer?.types.includes('Files')
                  if (!isFiles && !isRemote) {
                    return
                  }
                  if (isRemote) {
                    const active = getActiveRemoteDrag()
                    if (active && active.sessionId === sessionId) return
                    setDragMode('relay')
                  } else {
                    setDragMode('upload')
                  }
                  e.preventDefault()
                  e.stopPropagation()
                  setDragOver(true)
                  if (dropHoverDir !== entry.path) setDropHoverDir(entry.path)
                },
                onDragLeave: (e: React.DragEvent) => {
                  if (!entry.isDir) return
                  e.stopPropagation()
                  if (dropHoverDir === entry.path) setDropHoverDir(null)
                },
                onDrop: (e: React.DragEvent) => {
                  if (!entry.isDir) return
                  void handlePaneDrop(e, entry.path)
                }
              }

              const rowStyle: CSSProperties = {
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: isMobile ? `${MOBILE_SFTP_ROW_HEIGHT}px` : 'var(--sftp-row-height)',
                transform: `translateY(${vRow.start}px)`
              }

              if (isBottom) {
                return (
                  <div
                    key={entry.path}
                    style={rowStyle}
                    {...dragHandlers}
                    onClick={(e) => handleRowClick(e, row)}
                    onDoubleClick={() => void openEntry(entry, { preview: false })}
                    onContextMenu={(e) => handleRowContextMenu(e, entry)}
                    className="arc-row-contain px-1.5"
                  >
                    <div
                      className={cn(
                        'group grid h-full w-full cursor-pointer grid-cols-[minmax(180px,1fr)_80px_132px_68px_88px] items-center gap-2 rounded-md px-2 text-base whitespace-nowrap transition-[background-color,color] duration-150',
                        isDropHovered
                          ? 'bg-pressed text-foreground'
                          : isHighlighted
                            ? 'bg-[var(--status-info-bg)] text-foreground'
                            : isSelected || isEditingActive
                              ? 'bg-selected text-foreground'
                              : 'text-foreground hover:bg-hover',
                        isHiddenItem && !isSelected && !isHighlighted && 'opacity-70 hover:opacity-100'
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        {renderEntryIcon(entry, expanded)}
                        <span
                          className={cn(
                            'truncate',
                            isEditingActive && 'font-medium',
                            entry.isSymlink && 'shrink-0 max-w-[72%]'
                          )}
                          title={
                            entry.isSymlink && entry.linkTarget
                              ? `${entry.name} → ${entry.linkTarget}`
                              : entry.name
                          }
                        >
                          {entry.name}
                        </span>
                        {entry.isSymlink && (
                          <span className="min-w-0 flex-1 truncate font-mono text-xs text-subtle-foreground">
                            {entry.linkTarget ? `→ ${entry.linkTarget}` : '→'}
                          </span>
                        )}
                      </div>

                      <span className="text-center text-sm text-muted-foreground tabular-nums">
                        {entry.isDir ? '--' : fmtSize(entry.size)}
                      </span>

                      <span className="text-center text-sm text-muted-foreground tabular-nums">
                        {fmtModTime(entry.modTime)}
                      </span>

                      <span className="text-center font-mono text-xs text-subtle-foreground tabular-nums">
                        {entry.permOctal || '--'}
                      </span>

                      <div
                        className="sticky right-0 flex items-center justify-center gap-0.5 bg-surface-1 opacity-75 transition-opacity duration-150 group-hover:opacity-100"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {entry.isDir ? (
                          <>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="在终端中打开此目录"
                              onClick={() => cdInTerminal(entry.path)}
                            >
                              <Terminal className="size-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="复制完整路径"
                              onClick={() => copyPaths([entry.path])}
                            >
                              <Copy className="size-3.5" />
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="在线编辑"
                              onClick={() => void openEntry(entry, { preview: false })}
                            >
                              <FileCode2 className="size-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              title="下载文件"
                              onClick={() => void triggerDownloadEntries([entry])}
                            >
                              <Download className="size-3.5" />
                            </Button>
                          </>
                        )}
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          title="更多操作"
                          onClick={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect()
                            setSelectedPaths(new Set([entry.path]))
                            anchorPathRef.current = entry.path
                            setContextMenu({ x: rect.right, y: rect.bottom + 2, entry })
                          }}
                        >
                          <MoreHorizontal className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  </div>
                )
              }

              return (
                <div
                  key={entry.path}
                  style={rowStyle}
                  {...dragHandlers}
                  onClick={(e) => handleRowClick(e, row)}
                  onDoubleClick={() => void openEntry(entry, { preview: false })}
                  onContextMenu={(e) => handleRowContextMenu(e, entry)}
                  className="arc-row-contain px-1.5"
                >
                  <div
                    style={{
                      paddingLeft: `${effectiveViewMode === 'tree' ? 8 + depth * 14 : 10}px`
                    }}
                    className={cn(
                      'group/row relative flex h-full w-full cursor-pointer items-center gap-2 rounded-md pr-2 text-base whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 ease-[var(--ease-spring)]',
                      isDropHovered
                        ? 'bg-brand/15 text-foreground ring-1 ring-brand/45'
                        : isHighlighted
                          ? 'bg-[var(--status-info-bg)] text-foreground'
                          : isSelected || isEditingActive
                            ? 'bg-selected font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
                            : 'text-foreground/92 hover:bg-hover hover:text-foreground',
                      isHiddenItem && !isSelected && !isHighlighted && 'opacity-65 hover:opacity-100'
                    )}
                  >
                    {/* 现代 IDE 风格纤细缩进层级引导线 */}
                    {effectiveViewMode === 'tree' &&
                      depth > 0 &&
                      Array.from({ length: depth }).map((_, lvl) => (
                        <span
                          key={lvl}
                          aria-hidden="true"
                          style={{ left: `${14 + lvl * 14}px` }}
                          className="pointer-events-none absolute inset-y-0 w-px bg-line-subtle"
                        />
                      ))}
                    {effectiveViewMode === 'tree' && (
                      <span
                        role={entry.isDir ? 'button' : undefined}
                        className={cn(
                          'flex w-3.5 shrink-0 items-center justify-center text-subtle-foreground transition-colors',
                          entry.isDir && 'cursor-pointer hover:text-foreground'
                        )}
                        onClick={(e) => {
                          if (!entry.isDir && !entry.isSymlink) return
                          e.stopPropagation()
                          void toggleTreeExpand(entry)
                        }}
                      >
                        {entry.isDir ? (
                          <ChevronRight
                            className={cn(
                              'size-3 transition-transform duration-160 ease-[var(--ease-spring)]',
                              expanded && 'rotate-90 text-muted-foreground'
                            )}
                          />
                        ) : null}
                      </span>
                    )}

                    {renderEntryIcon(entry, expanded)}

                    <span
                      className={cn(
                        'truncate',
                        isEditingActive && 'font-medium',
                        entry.isSymlink ? 'shrink-0 max-w-[74%]' : 'min-w-0'
                      )}
                      title={
                        entry.isSymlink && entry.linkTarget
                          ? `${entry.name} → ${entry.linkTarget}`
                          : entry.name
                      }
                    >
                      {entry.name}
                    </span>

                    {isDropHovered ? (
                      <span className="ml-auto shrink-0 rounded-sm bg-primary px-1.5 py-0.5 text-xs font-medium leading-none text-primary-foreground">
                        上传至此
                      </span>
                    ) : entry.isSymlink && entry.linkTarget ? (
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-subtle-foreground">
                        → {entry.linkTarget}
                      </span>
                    ) : !entry.isDir ? (
                      <span
                        className={cn(
                          'ml-auto flex shrink-0 items-center gap-1.5 text-xs text-subtle-foreground tabular-nums',
                          !isMobile && 'group-hover/row:hidden'
                        )}
                      >
                        {effectiveViewMode === 'list' && !isMobile && (
                          <span className="font-mono">{entry.permOctal}</span>
                        )}
                        <span>{fmtSize(entry.size)}</span>
                      </span>
                    ) : effectiveViewMode === 'list' && !isMobile ? (
                      <span className="ml-auto shrink-0 font-mono text-xs text-subtle-foreground group-hover/row:hidden">
                        {entry.permOctal}
                      </span>
                    ) : null}

                    {/* 桌面端行悬停微动作按钮 */}
                    {!isMobile && !isDropHovered && (
                      <div
                        className={cn(
                          'hidden shrink-0 items-center gap-0.5 group-hover/row:inline-flex',
                          !(entry.isSymlink && entry.linkTarget) && 'ml-auto'
                        )}
                        onClick={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => e.stopPropagation()}
                      >
                        {entry.isDir ? (
                          <>
                            <button
                              type="button"
                              title="在终端中打开此目录"
                              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-selected hover:text-foreground"
                              onClick={() => cdInTerminal(entry.path)}
                            >
                              <Terminal className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title="复制完整路径"
                              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-selected hover:text-foreground"
                              onClick={() => copyPaths([entry.path])}
                            >
                              <Copy className="size-3.5" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              title="固定标签编辑"
                              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-selected hover:text-foreground"
                              onClick={() => void openEntry(entry, { preview: false })}
                            >
                              <FileCode2 className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title="下载文件"
                              className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-selected hover:text-foreground"
                              onClick={() => void triggerDownloadEntries([entry])}
                            >
                              <Download className="size-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    )}

                    {isMobile && (
                      <Button
                        variant="ghost"
                        size="icon-lg"
                        title="更多操作"
                        className={!isDropHovered && entry.isDir ? 'ml-auto' : undefined}
                        onClick={(e) => {
                          e.stopPropagation()
                          const rect = e.currentTarget.getBoundingClientRect()
                          setSelectedPaths(new Set([entry.path]))
                          anchorPathRef.current = entry.path
                          setContextMenu({ x: rect.right, y: rect.bottom + 2, entry })
                        }}
                      >
                        <MoreHorizontal className="size-4" />
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 独立传输队列底栏：每 100ms 刷新时主列表零重渲染 */}
      <TransferFooter
        sessionId={sessionId}
        onOpenManager={() => setTransferManagerOpen(true)}
        onLocateDir={handleLocateTransferDir}
      />

      {renderContextMenu()}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void uploadBrowserFiles(e.target.files, uploadDirRef.current)}
      />

      <input
        ref={dirInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void uploadBrowserDirectoryFiles(e.target.files, uploadDirRef.current)}
      />

      <PromptDialog
        open={promptOpen}
        onOpenChange={setPromptOpen}
        title={
          promptMode === 'mkdir'
            ? '新建文件夹'
            : promptMode === 'mkfile'
              ? '新建文件并编辑'
              : promptMode === 'compress'
                ? '压缩为 .tar.gz'
                : '重命名'
        }
        placeholder={
          promptMode === 'compress' ? '例如：backup.tar.gz' : undefined
        }
        confirmText={promptMode === 'compress' ? '开始压缩' : '确定'}
        loading={promptBusy}
        value={promptValue}
        onValueChange={setPromptValue}
        onSubmit={submitPrompt}
      />

      <ChmodDialog
        open={chmodTargets.length > 0}
        onOpenChange={(open) => {
          if (!open) setChmodTargets([])
        }}
        sessionId={sessionId}
        entries={chmodTargets}
        onApplied={() => void loadDir(currentDir)}
      />

      <ConfirmDialog
        open={deleteTargets.length > 0}
        onOpenChange={(open) => {
          if (!open) setDeleteTargets([])
        }}
        tone="danger"
        title={deleteTargets.length > 1 ? `批量删除 ${deleteTargets.length} 项` : '删除远程文件'}
        description={(() => {
          const isProd = Boolean(hostSummary?.isProduction)
          const hostLabel = session?.hostName || hostSummary?.name || session?.host || ''
          const detailText =
            deleteTargets.length === 1
              ? `确定永久删除「${deleteTargets[0].path}」${deleteTargets[0].isDir ? '及其全部子项' : ''}吗？此操作不可恢复。`
              : `确定永久删除已选中的 ${deleteTargets.length} 个远程条目吗？此操作不可恢复。`
          if (!isProd) return detailText
          return (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger">
                  生产
                </span>
                <span className="font-mono text-sm font-medium text-foreground">
                  {hostLabel || '当前生产主机'}
                </span>
              </div>
              <p>{detailText}</p>
            </div>
          )
        })()}
        confirmText="确认删除"
        onConfirm={executeDelete}
      />

      <ConfirmDialog
        open={overwriteConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setOverwriteConfirm(null)
        }}
        tone="warning"
        title="目标文件已存在"
        description={`目标路径「${overwriteConfirm?.dstPath}」已存在，是否覆盖写入？`}
        confirmText="确认覆盖"
        onConfirm={() => {
          const target = overwriteConfirm
          setOverwriteConfirm(null)
          if (!target) return
          void backendApi
            .sftpRelayTransferOverwrite(
              target.srcSessionId,
              target.srcPath,
              sessionId,
              target.dstPath,
              true
            )
            .then(() => toast.success(`已覆盖直传：${target.name}`))
            .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
        }}
      />
    </div>
  )
})
