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
import { useVirtualizer } from '@tanstack/react-virtual'
import { toast } from 'sonner'
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Check,
  CornerLeftUp,
  Crosshair,
  Download,
  Eye,
  EyeOff,
  FilePlus,
  Folder,
  FolderInput,
  FolderPlus,
  FolderTree,
  Home,
  Link2,
  List,
  MoreHorizontal,
  PanelBottom,
  PanelLeft,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  Upload,
  X
} from '@/components/icons'
import { backendApi, isWailsRuntime, onEvent } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { probeTerminalIdleState, resolveWslDistroFromSession } from '@/lib/inputCompat'
import { FileOpenerDialog } from '@/components/sftp/FileOpenerDialog'
import {
  type DetectedEditor,
  getFileAssociation,
  sftpExtApi
} from '@/components/sftp/sftpApi'
import {
  convertWslDropPathBridge,
  listWslDistrosBridge,
  onSftpEntriesUpdated,
  resolveWslLocalRootBridge,
  sftpListAsyncBridge
} from '@/components/terminal/terminalBackendBridge'
import { copyTextCrossPlatform, useIsMobileViewport } from '@/lib/platform'
import {
  ARCSSH_REMOTE_DRAG_MIME,
  getActiveRemoteDrag,
  quoteShellPath,
  setActiveRemoteDrag,
  type RemoteDragPayload
} from '@/lib/remoteDrag'
import { focusTerminal, getTerminalCwd, sendInputToTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore, type ViewerOpenMode } from '@/stores/uiStore'
import type { SftpDockMode, SftpEntry } from '@/types/arcssh'
import { ChmodDialog } from '@/components/sftp/ChmodDialog'
import { resolveRemotePathInput, SftpBreadcrumbBar } from '@/components/sftp/SftpBreadcrumbBar'
import {
  type ContextMenuState,
  SftpContextMenu,
  type SftpRelayAction
} from '@/components/sftp/SftpContextMenu'
import {
  MOBILE_SFTP_ROW_HEIGHT,
  type SftpDisplayRow,
  SftpEntryRow,
  SftpTreePlaceholderRow
} from '@/components/sftp/SftpEntryRow'
import {
  createOptimisticEntry,
  dedupedListDir,
  getCachedDir,
  getCachedDirRecord,
  getSessionNavSnapshot,
  getSortedSftpEntries,
  hasCachedDir,
  isAutoPrefetchSkippedDir,
  isCachedDirFresh,
  isUncRemotePath,
  isWindowsRemotePath,
  joinRemote,
  makeSftpCacheBucketKey,
  mapLocalFsEntriesToSftp,
  mergeSftpEntriesUpdate,
  normalizeRemotePath,
  parentDir,
  peekCachedDir,
  prefetchDirIfNeeded,
  prefetchDirsBatch,
  removeEntriesInBucket,
  renameEntryInBucket,
  runOptimisticDirMutation,
  saveSessionNavSnapshot,
  setCachedDir,
  SFTP_CD_TERMINAL_EVENT,
  SFTP_DIR_FRESH_MS,
  SFTP_REFRESH_EVENT,
  SFTP_REVEAL_EVENT,
  type SftpSortField,
  type SftpSortOrder,
  subscribeSftpCache,
  toLocalFsPath,
  upsertEntryInBucket
} from '@/components/sftp/sftpCache'
import { TransferFooter } from '@/components/sftp/TransferFooter'
import { TransferManagerPopover } from '@/components/sftp/TransferManagerPopover'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { claimHoverMenu, releaseHoverMenu, type MenuAnchorRect } from '@/components/ui/hover-menu'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export type { SftpRelayAction }

const HISTORY_LIMIT = 50
const FOLLOW_CWD_DEBOUNCE_MS = 60
const SLOW_LOAD_BAR_DELAY_MS = 180
const REVEAL_DIR_PULSE_MS = 700
const REVEAL_FILE_HIGHLIGHT_MS = 1100
const NON_TEXT_EXT_RE =
  /\.(?:gz|tgz|tar|tar\.gz|tar\.xz|tar\.bz2|zip|xz|bz2|7z|rar|jar|war|ear|deb|rpm|png|jpe?g|gif|webp|bmp|ico|avif|tiff|psd|mp3|wav|flac|ogg|mp4|mkv|avi|mov|webm|pdf|docx?|xlsx?|pptx?|exe|dll|so|dylib|bin|o|a|class|pyc|wasm|db|sqlite3?|woff2?|ttf|otf|eot|iso|img|dmg|apk|ipa)$/i

// 极简内置文本预览判定，不从 InlineFileEditorPane 导入，彻底切断首屏同步拆包依赖（放开大文件由极速阅读器接管）
function isLikelyPreviewableTextFile(fileName: string): boolean {
  return !NON_TEXT_EXT_RE.test(fileName.trim())
}

type SortField = SftpSortField
type SortOrder = SftpSortOrder

interface SftpRevealDetail {
  sessionId?: string
  path?: string
  openEditor?: boolean
  __replayed?: boolean
}

const SORT_LABELS: Record<SortField, string> = {
  name: '名称',
  modTime: '修改时间',
  size: '大小',
  perm: '权限'
}

function getShellInitialCwd(shell: unknown): string {
  if (!shell || typeof shell !== 'object') return ''
  const maybeCwd = (shell as { cwd?: unknown }).cwd
  return typeof maybeCwd === 'string' && maybeCwd.trim() ? maybeCwd.trim() : ''
}

function readSftpRowHeight(density: string): number {
  if (typeof window !== 'undefined' && document?.documentElement) {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue('--sftp-row-height')
      .trim()
    const parsed = Number.parseFloat(raw)
    if (Number.isFinite(parsed) && parsed >= 18 && parsed <= 64) return parsed
  }
  return density === 'compact' ? 24 : density === 'comfortable' ? 32 : 28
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

function triggerStreamDownload(sessionId: string, entry: SftpEntry): void {
  const url = `/api/sftp/download?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(entry.rawPath ?? entry.path)}`
  const link = document.createElement('a')
  link.href = url
  link.download = entry.name
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

function ToolbarIconButton({
  icon,
  tip,
  ariaLabel,
  className,
  disabled,
  pressed,
  onClick
}: {
  icon: React.ReactNode
  tip: string
  ariaLabel?: string
  className?: string
  disabled?: boolean
  pressed?: boolean
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={ariaLabel || tip}
          aria-pressed={pressed}
          disabled={disabled}
          className={cn(
            pressed && 'bg-brand/12 text-brand hover:bg-brand/16 hover:text-brand',
            className
          )}
          onClick={onClick}
        >
          {icon}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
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
  const { isZh } = useI18n()
  const isZhRef = useRef(isZh)
  isZhRef.current = isZh
  const session = useSessionsStore((s) => s.sessionById[sessionId])
  const isLocalSession = Boolean(session?.isLocal)
  const isLocalSessionRef = useRef(isLocalSession)
  isLocalSessionRef.current = isLocalSession
  const wslInfo = useMemo(() => resolveWslDistroFromSession(session), [session])
  const wslInfoRef = useRef(wslInfo)
  wslInfoRef.current = wslInfo
  const isSessionConnected = session?.status === 'connected'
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
    return session.shells.find((sh) => sh.shellId === effectiveShellId) ?? session.shells[0]
  }, [session?.shells, effectiveShellId])

  const shellObjectCwd = getShellInitialCwd(activeShellObj)
  const [probedHomeDir, setProbedHomeDir] = useState('')

  const homeDir = useMemo(() => {
    if (initialDir && initialDir.trim()) return normalizeRemotePath(initialDir)
    if (probedHomeDir) return normalizeRemotePath(probedHomeDir)
    if (shellObjectCwd && shellObjectCwd !== '/') return normalizeRemotePath(shellObjectCwd)
    if (session?.initialCwd && session.initialCwd.trim()) {
      return normalizeRemotePath(session.initialCwd)
    }
    return '/'
  }, [initialDir, probedHomeDir, shellObjectCwd, session?.initialCwd])

  const savedSnapshot = getSessionNavSnapshot(sessionId)
  const initialStartDir = normalizeRemotePath(
    targetDirNav?.path || savedSnapshot?.currentDir || shellCwd || homeDir
  )

  const [viewMode, setViewMode] = useState<'tree' | 'list'>('tree')
  const [currentDir, setCurrentDir] = useState<string>(initialStartDir)
  const isAtRootDir = parentDir(currentDir) === currentDir
  const [filterOpen, setFilterOpen] = useState(false)
  const [filterText, setFilterText] = useState('')
  const deferredFilter = useDeferredValue(filterText)
  const [loading, setLoading] = useState(false)
  const [fetchingCurrentDir, setFetchingCurrentDir] = useState(false)
  const [slowLoading, setSlowLoading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [dragMode, setDragMode] = useState<'upload' | 'relay'>('upload')
  const [dropHoverDir, setDropHoverDir] = useState<string | null>(null)

  const [revealDirPulse, setRevealDirPulse] = useState(false)
  const [highlightedPath, setHighlightedPath] = useState<string | null>(null)
  const revealDirTimerRef = useRef<number | null>(null)
  const highlightTimerRef = useRef<number | null>(null)
  const slowLoadTimerRef = useRef<number | null>(null)

  const [followCwd, setFollowCwd] = useState<boolean>(() => hostSummary?.followCwd ?? true)
  const followCwdRef = useRef(followCwd)
  followCwdRef.current = followCwd
  const followInitSessionRef = useRef('')

  const [sortField, setSortField] = useState<SortField>('name')
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc')

  // 订阅模块级目录缓存（按 sessionId + showHidden + 相关路径过滤触发重渲染）
  const [cacheVersion, setCacheVersion] = useState(0)
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>(
    () => savedSnapshot?.expandedPaths ?? {}
  )
  const [loadingExpandedDirs, setLoadingExpandedDirs] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set())
  const anchorPathRef = useRef<string | null>(null)

  const historyRef = useRef<{ stack: string[]; index: number }>(
    savedSnapshot?.historyStack?.length
      ? { stack: [...savedSnapshot.historyStack], index: savedSnapshot.historyIndex }
      : { stack: [initialStartDir], index: 0 }
  )
  const [historyNav, setHistoryNav] = useState(() => ({
    canBack: historyRef.current.index > 0,
    canForward: historyRef.current.index < historyRef.current.stack.length - 1
  }))

  const [transferManagerOpen, setTransferManagerOpen] = useState(false)
  const [promptOpen, setPromptOpen] = useState(false)
  const [promptMode, setPromptMode] = useState<'mkdir' | 'mkfile' | 'rename' | 'compress' | 'move'>(
    'mkdir'
  )
  const [promptValue, setPromptValue] = useState('')
  const [promptTarget, setPromptTarget] = useState<SftpEntry | null>(null)
  const [compressTargets, setCompressTargets] = useState<SftpEntry[]>([])
  const [compressOverwriteConfirm, setCompressOverwriteConfirm] = useState<{
    paths: string[]
    archiveName: string
  } | null>(null)
  const [openerTarget, setOpenerTarget] = useState<SftpEntry | null>(null)
  const [detectedEditors, setDetectedEditors] = useState<DetectedEditor[]>([])
  const [filenameEncoding, setFilenameEncoding] = useState<'utf-8' | 'gb18030'>(() =>
    hostSummary?.remoteFilenameEncoding === 'gb18030' ? 'gb18030' : 'utf-8'
  )
  const [bottomColWidths, setBottomColWidths] = useState<[number, number, number, number]>([
    160, 76, 124, 64
  ])
  const paneRootRef = useRef<HTMLDivElement | null>(null)
  const [paneWidth, setPaneWidth] = useState<number>(0)
  const bottomFilterInputRef = useRef<HTMLInputElement | null>(null)
  const leftFilterInputRef = useRef<HTMLInputElement | null>(null)
  const [promptBusy, setPromptBusy] = useState(false)
  const [chmodTargets, setChmodTargets] = useState<SftpEntry[]>([])
  const [deleteTargets, setDeleteTargets] = useState<SftpEntry[]>([])
  const [overwriteConfirm, setOverwriteConfirm] = useState<{
    srcSessionId: string
    srcPath: string
    dstPath: string
    name: string
  } | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const contextMenuRef = useRef<ContextMenuState | null>(null)
  contextMenuRef.current = contextMenu
  const sftpHoverOpenTimerRef = useRef<number | null>(null)
  const sftpHoverCloseTimerRef = useRef<number | null>(null)
  const sftpHoverMenuIdRef = useRef(Symbol('sftp-row-menu'))

  const clearSftpMenuTimers = useCallback(() => {
    if (sftpHoverOpenTimerRef.current !== null) {
      window.clearTimeout(sftpHoverOpenTimerRef.current)
      sftpHoverOpenTimerRef.current = null
    }
    if (sftpHoverCloseTimerRef.current !== null) {
      window.clearTimeout(sftpHoverCloseTimerRef.current)
      sftpHoverCloseTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    const id = sftpHoverMenuIdRef.current
    return () => {
      clearSftpMenuTimers()
      releaseHoverMenu(id)
    }
  }, [clearSftpMenuTimers])

  const closeSftpContextMenu = useCallback(() => {
    clearSftpMenuTimers()
    releaseHoverMenu(sftpHoverMenuIdRef.current)
    setContextMenu(null)
  }, [clearSftpMenuTimers])

  const scrollParentRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dirInputRef = useRef<HTMLInputElement | null>(null)
  const uploadDirRef = useRef<string>(homeDir)
  const currentDirRef = useRef<string>(currentDir)
  currentDirRef.current = currentDir
  const onDirChangeRef = useRef(onDirChange)
  onDirChangeRef.current = onDirChange
  const homeDirRef = useRef<string>(homeDir)
  homeDirRef.current = homeDir
  const shellCwdRef = useRef<string | undefined>(shellCwd)
  shellCwdRef.current = shellCwd
  const expandedPathsRef = useRef<Record<string, boolean>>(expandedPaths)
  expandedPathsRef.current = expandedPaths
  const showHiddenRef = useRef<boolean>(showHidden)
  showHiddenRef.current = showHidden
  const sortFieldRef = useRef<SortField>(sortField)
  sortFieldRef.current = sortField
  const sortOrderRef = useRef<SortOrder>(sortOrder)
  sortOrderRef.current = sortOrder
  const selectedPathsRef = useRef<Set<string>>(selectedPaths)
  selectedPathsRef.current = selectedPaths
  const batchPrefetchTimerRef = useRef<number | null>(null)
  const scrollPrefetchTimerRef = useRef<number | null>(null)
  const lastRootPrefetchedKeyRef = useRef('')
  const visibleRef = useRef<boolean>(visible)
  visibleRef.current = visible
  const isConnectedRef = useRef<boolean>(isSessionConnected)
  isConnectedRef.current = isSessionConnected
  const prevConnectedRef = useRef<boolean>(isSessionConnected)
  const loadSeqByPathRef = useRef<Map<string, number>>(new Map())
  const fetchingDirRef = useRef<Map<string, number>>(new Map())
  const activeLoadsRef = useRef(0)
  const lastReadyDirRef = useRef('')
  const pendingScrollTopRef = useRef(false)
  const followReqSeqRef = useRef(0)
  const lastFollowedKeyRef = useRef('')
  const loadedKeyRef = useRef('')
  const lastTargetNonceRef = useRef(0)
  const probedHomeSessionRef = useRef('')
  const userNavigatedRef = useRef(false)
  const pendingRevealRef = useRef<SftpRevealDetail | null>(null)
  const pendingScrollFileRef = useRef<string | null>(null)
  const lastRevealHandledRef = useRef<{ sig: string; at: number }>({ sig: '', at: 0 })

  useEffect(() => {
    if (!isWailsRuntime()) return
    void sftpExtApi
      .sftpListLocalEditors()
      .then((list) => setDetectedEditors(Array.isArray(list) ? list : []))
      .catch(() => {})
  }, [])

  useEffect(() => {
    const offSync = onEvent<{
      sessionId?: string
      fileName?: string
      ok?: boolean
      error?: string
    }>('sftp:external-synced', (ev) => {
      if (!ev || ev.sessionId !== sessionId) return
      if (ev.ok) {
        toast.success(`已自动同步回传：${ev.fileName || '远端文件'}`)
        void loadDir(currentDirRef.current, { silent: true })
      } else if (ev.error) {
        toast.error(`外部编辑回传失败：${ev.error}`)
      }
    })
    const offProd = onEvent<{
      sessionId?: string
      hostName?: string
      editorId?: string
      readOnly?: boolean
    }>('sshbridge:production-warning', (ev) => {
      if (!ev || ev.sessionId !== sessionId) return
      toast.warning(
        `已通过 SSH Bridge 在 ${ev.editorId || 'IDE'} 中打开生产主机「${ev.hostName || ''}」${
          ev.readOnly ? '（当前已启用只读 SFTP 保护）' : '，请注意操作安全'
        }`
      )
    })
    return () => {
      offSync()
      offProd()
    }
  }, [sessionId])

  useEffect(() => {
    if (isLocalSession) return
    return onSftpEntriesUpdated((ev) => {
      if (!ev || ev.sessionId !== sessionId || !Array.isArray(ev.entries)) return
      mergeSftpEntriesUpdate(ev.sessionId, ev.path, ev.entries)
    })
  }, [isLocalSession, sessionId])

  useEffect(() => {
    const activeBucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
    return subscribeSftpCache((changedBucket, changedDirs) => {
      if (changedBucket !== activeBucketKey) return
      const cur = currentDirRef.current
      const ready = lastReadyDirRef.current
      const expanded = expandedPathsRef.current
      for (const dir of changedDirs) {
        if (dir === cur || dir === ready || expanded[dir]) {
          setCacheVersion((v) => v + 1)
          return
        }
      }
    })
  }, [sessionId, showHidden])

  useEffect(() => {
    saveSessionNavSnapshot(sessionId, {
      currentDir,
      expandedPaths,
      historyStack: historyRef.current.stack,
      historyIndex: historyRef.current.index
    })
  }, [sessionId, currentDir, expandedPaths])

  useEffect(() => {
    return () => {
      if (revealDirTimerRef.current !== null) window.clearTimeout(revealDirTimerRef.current)
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
      if (slowLoadTimerRef.current !== null) window.clearTimeout(slowLoadTimerRef.current)
      if (batchPrefetchTimerRef.current !== null) window.clearTimeout(batchPrefetchTimerRef.current)
      if (scrollPrefetchTimerRef.current !== null) window.clearTimeout(scrollPrefetchTimerRef.current)
    }
  }, [])

  const triggerTimerFlag = useCallback(
    (
      timerRef: React.MutableRefObject<number | null>,
      setter: (v: boolean) => void,
      ms: number
    ) => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      setter(true)
      timerRef.current = window.setTimeout(() => {
        setter(false)
        timerRef.current = null
      }, ms)
    },
    []
  )

  const triggerHighlightFile = useCallback((filePath: string) => {
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
    setHighlightedPath(filePath)
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedPath(null)
      highlightTimerRef.current = null
    }, REVEAL_FILE_HIGHLIGHT_MS)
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

  const [rowHeight, setRowHeight] = useState<number>(() => readSftpRowHeight(uiDensity))
  useEffect(() => {
    const id = requestAnimationFrame(() => setRowHeight(readSftpRowHeight(uiDensity)))
    return () => cancelAnimationFrame(id)
  }, [uiDensity])

  const syncHistoryFlags = useCallback(() => {
    const h = historyRef.current
    setHistoryNav({
      canBack: h.index > 0,
      canForward: h.index < h.stack.length - 1
    })
  }, [])

  const clearSlowLoadTimer = useCallback(() => {
    if (slowLoadTimerRef.current !== null) {
      window.clearTimeout(slowLoadTimerRef.current)
      slowLoadTimerRef.current = null
    }
  }, [])

  const syncFetchingState = useCallback(() => {
    const cur = currentDirRef.current
    const fetchingCur = (fetchingDirRef.current.get(cur) ?? 0) > 0
    setFetchingCurrentDir(fetchingCur)
    if (!fetchingCur) {
      clearSlowLoadTimer()
      setSlowLoading(false)
    }
  }, [clearSlowLoadTimer])

  const scheduleSlowLoadIndicator = useCallback(() => {
    clearSlowLoadTimer()
    slowLoadTimerRef.current = window.setTimeout(() => {
      slowLoadTimerRef.current = null
      const cur = currentDirRef.current
      if ((fetchingDirRef.current.get(cur) ?? 0) > 0 || fetchingDirRef.current.size > 0) {
        setSlowLoading(true)
      }
    }, SLOW_LOAD_BAR_DELAY_MS)
  }, [clearSlowLoadTimer])

  const clearPrefetchTimers = useCallback(() => {
    if (batchPrefetchTimerRef.current !== null) {
      window.clearTimeout(batchPrefetchTimerRef.current)
      batchPrefetchTimerRef.current = null
    }
    if (scrollPrefetchTimerRef.current !== null) {
      window.clearTimeout(scrollPrefetchTimerRef.current)
      scrollPrefetchTimerRef.current = null
    }
  }, [])

  const setDirExpandingLoading = useCallback((dirPath: string, active: boolean) => {
    setLoadingExpandedDirs((prev) => {
      const has = prev.has(dirPath)
      if (has === active) return prev
      const next = new Set(prev)
      if (active) next.add(dirPath)
      else next.delete(dirPath)
      return next
    })
  }, [])

  const fetchDirEntries = useCallback(
    async (dirPath: string, hidden: boolean): Promise<SftpEntry[]> => {
      if (isLocalSessionRef.current) {
        const list = await sftpExtApi.localFsList(toLocalFsPath(dirPath), hidden)
        return mapLocalFsEntriesToSftp(list)
      }
      const asyncEntries = await sftpListAsyncBridge(sessionId, dirPath, hidden)
      if (asyncEntries !== null) return asyncEntries
      return backendApi.sftpList(sessionId, dirPath, hidden)
    },
    [sessionId]
  )

  // SWR 加载：缓存命中立即 0ms 渲染，后台静默校验仅在数据真实变化时更新；同一目录在飞请求自动去重合并
  const loadDir = useCallback(
    async (
      targetPath: string,
      options?: {
        hidden?: boolean
        silent?: boolean
        force?: boolean
        skipGlobalSpinner?: boolean
        reportError?: boolean
      }
    ): Promise<boolean> => {
      if (!isLiveConnected()) return false
      const target = normalizeRemotePath(targetPath)
      const hidden = options?.hidden ?? showHiddenRef.current
      const cacheHit = getCachedDir(sessionId, hidden, target) !== undefined
      const showSpinner = !options?.silent && !options?.skipGlobalSpinner && !cacheHit

      const nextSeq = (loadSeqByPathRef.current.get(target) ?? 0) + 1
      loadSeqByPathRef.current.set(target, nextSeq)
      fetchingDirRef.current.set(target, (fetchingDirRef.current.get(target) ?? 0) + 1)
      if (target === currentDirRef.current && !cacheHit && !options?.skipGlobalSpinner) {
        setFetchingCurrentDir(true)
        scheduleSlowLoadIndicator()
      }
      if (showSpinner) {
        activeLoadsRef.current += 1
        setLoading(true)
      }
      try {
        await dedupedListDir(
          sessionId,
          hidden,
          target,
          (p) => fetchDirEntries(p, hidden),
          { force: options?.force, protectedDir: currentDirRef.current }
        )
        return loadSeqByPathRef.current.get(target) === nextSeq
      } catch (err) {
        if ((!options?.silent || options?.reportError) && isLiveConnected()) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
        return false
      } finally {
        const prevCount = fetchingDirRef.current.get(target) ?? 0
        if (prevCount <= 1) fetchingDirRef.current.delete(target)
        else fetchingDirRef.current.set(target, prevCount - 1)
        syncFetchingState()
        if (showSpinner) {
          activeLoadsRef.current = Math.max(0, activeLoadsRef.current - 1)
          if (activeLoadsRef.current === 0) setLoading(false)
        }
      }
    },
    [sessionId, isLiveConnected, fetchDirEntries, scheduleSlowLoadIndicator, syncFetchingState]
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
        skipLoad?: boolean
      }
    ): Promise<boolean> => {
      const normalized = normalizeRemotePath(targetPath)
      const shouldRecord = options?.recordHistory ?? true
      if (options?.userInitiated) userNavigatedRef.current = true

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

      const hidden = options?.hidden ?? showHiddenRef.current
      const alreadyCached = getCachedDir(sessionId, hidden, normalized) !== undefined

      clearPrefetchTimers()
      lastRootPrefetchedKeyRef.current = ''
      setCurrentDir(normalized)
      currentDirRef.current = normalized
      setExpandedPaths({})
      setLoadingExpandedDirs((prev) => (prev.size === 0 ? prev : new Set()))
      setSelectedPaths(new Set())
      anchorPathRef.current = null
      onDirChangeRef.current?.(normalized)
      if (options?.scrollTop) {
        if (alreadyCached) {
          pendingScrollTopRef.current = false
          if (scrollParentRef.current) scrollParentRef.current.scrollTop = 0
        } else {
          pendingScrollTopRef.current = true
        }
      }
      if (options?.skipLoad) {
        syncFetchingState()
        return true
      }
      return loadDir(normalized, { hidden: options?.hidden, silent: options?.silent })
    },
    [sessionId, loadDir, syncHistoryFlags, syncFetchingState, clearPrefetchTimers]
  )

  const goHistory = useCallback(
    (delta: -1 | 1) => {
      const h = historyRef.current
      const nextIndex = h.index + delta
      if (nextIndex < 0 || nextIndex >= h.stack.length) return
      h.index = nextIndex
      syncHistoryFlags()
      void navigateTo(h.stack[nextIndex], {
        recordHistory: false,
        scrollTop: true,
        userInitiated: true
      })
    },
    [navigateTo, syncHistoryFlags]
  )

  const prevSessionRef = useRef(sessionId)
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
    fetchingDirRef.current.clear()
    activeLoadsRef.current = 0
    lastReadyDirRef.current = ''
    pendingScrollTopRef.current = false
    followReqSeqRef.current += 1
    clearPrefetchTimers()
    lastRootPrefetchedKeyRef.current = ''
    clearSlowLoadTimer()
    setFetchingCurrentDir(false)
    setSlowLoading(false)

    const snap = getSessionNavSnapshot(sessionId)
    const startDir = normalizeRemotePath(
      targetDirNav?.path || snap?.currentDir || shellCwdRef.current || homeDir
    )
    historyRef.current = snap?.historyStack?.length
      ? { stack: [...snap.historyStack], index: snap.historyIndex }
      : { stack: [startDir], index: 0 }
    syncHistoryFlags()
    setCurrentDir(startDir)
    currentDirRef.current = startDir
    setExpandedPaths(snap?.expandedPaths ?? {})
    setLoadingExpandedDirs((prev) => (prev.size === 0 ? prev : new Set()))
    setSelectedPaths(new Set())
    anchorPathRef.current = null
    closeSftpContextMenu()
    setLoading(false)
  }, [sessionId, homeDir, targetDirNav?.path, syncHistoryFlags, closeSftpContextMenu, clearPrefetchTimers, clearSlowLoadTimer])

  useEffect(() => {
    if (!isSessionConnected || initialDir?.trim()) return
    if (probedHomeSessionRef.current === sessionId) return
    if (!isLocalSession && homeDir !== '/') {
      probedHomeSessionRef.current = sessionId
      return
    }
    let cancelled = false
    probedHomeSessionRef.current = sessionId

    const probeRoot = async () => {
      let resolvedRoot = ''
      if (isLocalSession) {
        if (wslInfo.isWsl) {
          let targetDistro = wslInfo.distro
          try {
            const distros = await listWslDistrosBridge()
            const matched = distros.find(
              (d) => d.toLowerCase() === wslInfo.distro.toLowerCase()
            )
            if (matched) targetDistro = matched
            else if (!targetDistro && distros.length > 0) targetDistro = distros[0]
          } catch {
            // 忽略发行版枚举失败
          }
          resolvedRoot = await resolveWslLocalRootBridge(targetDistro)
        }
        if (!resolvedRoot) {
          resolvedRoot = await sftpExtApi.localFsHomeDir().catch(() => '')
        }
      } else {
        resolvedRoot = await backendApi.getShellCwd(sessionId, effectiveShellId || '').catch(() => '')
      }
      if (cancelled || !resolvedRoot) return
      const normalized = normalizeRemotePath(resolvedRoot)
      if (!normalized || normalized === '/') return
      setProbedHomeDir(normalized)
      if (
        !userNavigatedRef.current &&
        !pendingRevealRef.current &&
        (currentDirRef.current === '/' || isLocalSession)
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
    }

    void probeRoot()
    return () => {
      cancelled = true
    }
  }, [
    isSessionConnected,
    isLocalSession,
    wslInfo.isWsl,
    wslInfo.distro,
    sessionId,
    effectiveShellId,
    initialDir,
    homeDir,
    navigateTo,
    syncHistoryFlags
  ])

  const executeReveal = useCallback(
    async (detail: SftpRevealDetail) => {
      if (!detail.path || !isLiveConnected()) return
      const baseDir = shellCwdRef.current || currentDirRef.current || homeDirRef.current || '/'
      const resolved = resolveRemotePathInput(detail.path, homeDirRef.current, baseDir)
      if (!resolved) return

      let isDir = false
      let entryExists = false
      let resolvedName = resolved.split('/').pop() || resolved

      const pDir = parentDir(resolved)
      const cachedHit = peekCachedDir(sessionId, showHiddenRef.current, pDir)?.find(
        (item) => item.path === resolved
      )
      if (cachedHit) {
        entryExists = true
        isDir = cachedHit.isDir
        resolvedName = cachedHit.name
      } else if (pDir === resolved) {
        entryExists = true
        isDir = true
      } else if (isLocalSessionRef.current) {
        entryExists = false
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
        if (ok) triggerTimerFlag(revealDirTimerRef, setRevealDirPulse, REVEAL_DIR_PULSE_MS)
        return
      }

      setFilterText('')
      pendingScrollFileRef.current = resolved
      if (
        currentDirRef.current !== pDir ||
        !hasCachedDir(sessionId, showHiddenRef.current, pDir)
      ) {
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
    [sessionId, isLiveConnected, navigateTo, triggerTimerFlag, triggerHighlightFile]
  )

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
    window.addEventListener(SFTP_REVEAL_EVENT, onReveal)
    return () => window.removeEventListener(SFTP_REVEAL_EVENT, onReveal)
  }, [sessionId, isLiveConnected, executeReveal])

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
      void loadDir(currentDirRef.current, { hidden: showHidden, silent: true })
      return
    }

    const isInitialForSession = !loadedKeyRef.current.startsWith(`${sessionId}|`)
    loadedKeyRef.current = loadKey

    if (isInitialForSession) {
      const preferredInitial =
        currentDirRef.current && currentDirRef.current !== '/'
          ? currentDirRef.current
          : (followCwdRef.current && shellCwdRef.current) || homeDir
      const startDir = normalizeRemotePath(preferredInitial)
      if (historyRef.current.stack.length <= 1 && historyRef.current.stack[0] === '/') {
        historyRef.current = { stack: [startDir], index: 0 }
        syncHistoryFlags()
      }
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
    targetDirNav?.nonce,
    targetDirNav?.path,
    navigateTo,
    loadDir,
    syncHistoryFlags,
    executeReveal
  ])

  useEffect(() => {
    const wasConnected = prevConnectedRef.current
    prevConnectedRef.current = isSessionConnected
    if (!wasConnected && isSessionConnected) {
      if (visible) void loadDir(currentDirRef.current, { silent: true })
      else loadedKeyRef.current = ''
    }
  }, [isSessionConnected, visible, loadDir])

  useEffect(() => {
    if (!isSessionConnected || !followCwd || !shellCwd) return
    const normalized = normalizeRemotePath(shellCwd)
    const followKey = `${effectiveShellId}|${normalized}`

    if (!visible) {
      if (normalized !== currentDirRef.current) {
        setCurrentDir(normalized)
        currentDirRef.current = normalized
        loadedKeyRef.current = ''
      }
      return
    }

    const alreadyCached = getCachedDir(sessionId, showHiddenRef.current, normalized) !== undefined
    if (normalized === currentDirRef.current && alreadyCached) {
      lastFollowedKeyRef.current = followKey
      return
    }
    if (followKey === lastFollowedKeyRef.current && alreadyCached) return

    let cancelled = false
    let slowFollowTimer: number | null = null
    const timer = window.setTimeout(() => {
      if (cancelled || !isLiveConnected()) return
      const seq = ++followReqSeqRef.current
      const hidden = showHiddenRef.current
      const cached = getCachedDir(sessionId, hidden, normalized) !== undefined
      if (cached) {
        void navigateTo(normalized, { silent: true, scrollTop: true }).then((ok) => {
          if (!cancelled && seq === followReqSeqRef.current && ok) {
            lastFollowedKeyRef.current = followKey
          }
        })
        return
      }
      // 未命中缓存时先静默预取目标目录，期间保持旧列表不变避免闪空；若超时 220ms 再显示顶边细微进度条
      slowFollowTimer = window.setTimeout(() => {
        slowFollowTimer = null
        if (!cancelled && seq === followReqSeqRef.current) {
          setSlowLoading(true)
        }
      }, 220)
      void loadDir(normalized, { hidden, silent: true }).then((ok) => {
        if (slowFollowTimer !== null) {
          window.clearTimeout(slowFollowTimer)
          slowFollowTimer = null
        }
        if (cancelled || seq !== followReqSeqRef.current || !isLiveConnected()) {
          syncFetchingState()
          return
        }
        setSlowLoading(false)
        if (ok) {
          lastFollowedKeyRef.current = followKey
          void navigateTo(normalized, { silent: true, scrollTop: true, skipLoad: true })
        }
      })
    }, FOLLOW_CWD_DEBOUNCE_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (slowFollowTimer !== null) {
        window.clearTimeout(slowFollowTimer)
        slowFollowTimer = null
      }
    }
  }, [
    visible,
    isSessionConnected,
    followCwd,
    effectiveShellId,
    shellCwd,
    sessionId,
    loadDir,
    navigateTo,
    isLiveConnected,
    syncFetchingState
  ])

  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; targetDir?: string }>).detail
      if (!detail || detail.sessionId !== sessionId || !isLiveConnected()) return
      const liveSession = useSessionsStore.getState().sessionById[sessionId]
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
    window.addEventListener(SFTP_REFRESH_EVENT, handler)
    return () => window.removeEventListener(SFTP_REFRESH_EVENT, handler)
  }, [sessionId, loadDir, isLiveConnected])

  const effectiveViewMode = isMobile || dockMode === 'bottom' ? 'list' : viewMode
  const effectiveViewModeRef = useRef<'tree' | 'list'>(effectiveViewMode)
  effectiveViewModeRef.current = effectiveViewMode
  const effectiveRowHeight = isMobile ? MOBILE_SFTP_ROW_HEIGHT : rowHeight

  const hasCurrentDirCache = hasCachedDir(sessionId, showHidden, currentDir)
  if (hasCurrentDirCache) {
    lastReadyDirRef.current = currentDir
  }
  const renderedDir = hasCurrentDirCache
    ? currentDir
    : lastReadyDirRef.current && hasCachedDir(sessionId, showHidden, lastReadyDirRef.current)
      ? lastReadyDirRef.current
      : currentDir
  const isInitialEmptyLoading =
    !hasCurrentDirCache && renderedDir === currentDir && (loading || fetchingCurrentDir)

  useLayoutEffect(() => {
    if (renderedDir === currentDir && pendingScrollTopRef.current) {
      pendingScrollTopRef.current = false
      if (scrollParentRef.current) {
        scrollParentRef.current.scrollTop = 0
      }
    }
  }, [renderedDir, currentDir])

  const { displayRows, entryCount } = useMemo(() => {
    const q = deferredFilter.trim().toLowerCase()

    if (effectiveViewMode === 'list') {
      const items = peekCachedDir(sessionId, showHidden, renderedDir) ?? []
      const filtered = q ? items.filter((e) => e.name.toLowerCase().includes(q)) : items
      const sorted = getSortedSftpEntries(filtered, sortField, sortOrder)
      const rows: SftpDisplayRow[] = sorted.map((entry) => ({
        kind: 'entry',
        key: entry.path,
        entry,
        depth: 0,
        expanded: false,
        isLoadingChildren: false
      }))
      return { displayRows: rows, entryCount: rows.length }
    }

    const out: SftpDisplayRow[] = []
    let totalEntries = 0
    const walk = (parentPath: string, depth: number) => {
      const items = peekCachedDir(sessionId, showHidden, parentPath)
      if (!items || items.length === 0) return
      const sorted = getSortedSftpEntries(items, sortField, sortOrder)
      for (const item of sorted) {
        if (q && !item.name.toLowerCase().includes(q) && !item.isDir) continue
        const expanded = Boolean(expandedPaths[item.path])
        const isLoadingChildren = expanded && loadingExpandedDirs.has(item.path)
        out.push({
          kind: 'entry',
          key: item.path,
          entry: item,
          depth,
          expanded,
          isLoadingChildren
        })
        totalEntries += 1
        if (item.isDir && expanded) {
          const children = peekCachedDir(sessionId, showHidden, item.path)
          if (children === undefined) {
            if (loadingExpandedDirs.has(item.path)) {
              out.push({
                kind: 'loading',
                key: `__loading__:${item.path}`,
                parentPath: item.path,
                depth: depth + 1
              })
            }
          } else if (children.length === 0) {
            if (!q) {
              out.push({
                kind: 'empty',
                key: `__empty__:${item.path}`,
                parentPath: item.path,
                depth: depth + 1
              })
            }
          } else {
            walk(item.path, depth + 1)
          }
        }
      }
    }
    walk(renderedDir, 0)
    return { displayRows: out, entryCount: totalEntries }
  }, [
    sessionId,
    showHidden,
    cacheVersion,
    renderedDir,
    expandedPaths,
    loadingExpandedDirs,
    deferredFilter,
    effectiveViewMode,
    sortField,
    sortOrder
  ])

  const displayRowsRef = useRef<SftpDisplayRow[]>(displayRows)
  displayRowsRef.current = displayRows

  const entryByPath = useMemo(() => {
    const map = new Map<string, SftpEntry>()
    for (const row of displayRows) {
      if (row.kind === 'entry') map.set(row.entry.path, row.entry)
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

  const rowVirtualizer = useVirtualizer({
    count: displayRows.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => effectiveRowHeight,
    overscan: 5
  })
  const rowVirtualizerRef = useRef(rowVirtualizer)
  rowVirtualizerRef.current = rowVirtualizer

  useEffect(() => {
    rowVirtualizer.measure()
  }, [effectiveRowHeight, dockMode, isMobile, rowVirtualizer])

  useEffect(() => {
    const targetPath = pendingScrollFileRef.current
    if (!targetPath || !visible) return
    const idx = displayRows.findIndex((r) => r.kind === 'entry' && r.entry.path === targetPath)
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

  const resolveEntryIfNeeded = useCallback(
    async (entry: SftpEntry): Promise<SftpEntry> => {
      if (isLocalSessionRef.current || !entry.isSymlink || entry.linkTarget || !isLiveConnected()) {
        return entry
      }
      try {
        const resolved = await backendApi.sftpStat(sessionId, entry.rawPath ?? entry.path)
        const pDir = parentDir(entry.path)
        const list = peekCachedDir(sessionId, showHiddenRef.current, pDir)
        if (list) {
          setCachedDir(
            sessionId,
            showHiddenRef.current,
            pDir,
            list.map((item) => (item.path === entry.path ? resolved : item)),
            { protectedDir: currentDirRef.current }
          )
        }
        return resolved
      } catch (err) {
        if (isLiveConnected()) toast.error(err instanceof Error ? err.message : String(err))
        return entry
      }
    },
    [sessionId, isLiveConnected]
  )

  const runBatchPrefetch = useCallback(
    (candidateDirs: string[], maxBatch = 12) => {
      if (
        isLocalSessionRef.current ||
        !visibleRef.current ||
        !isLiveConnected() ||
        effectiveViewModeRef.current !== 'tree' ||
        candidateDirs.length === 0
      ) {
        return
      }
      const hidden = showHiddenRef.current
      const protectedDirs = [currentDirRef.current]
      for (const [dirPath, isExp] of Object.entries(expandedPathsRef.current)) {
        if (isExp) protectedDirs.push(dirPath)
      }
      void prefetchDirsBatch(
        sessionId,
        hidden,
        candidateDirs,
        (batch) => backendApi.sftpListBatch(sessionId, batch, hidden),
        { protectedDirs, maxBatch }
      )
    },
    [sessionId, isLiveConnected]
  )

  const scheduleChildPrefetch = useCallback(
    (entries: SftpEntry[], delayMs = 30, maxCount = 8) => {
      if (
        !visibleRef.current ||
        !isLiveConnected() ||
        effectiveViewModeRef.current !== 'tree' ||
        entries.length === 0
      ) {
        return
      }
      const hidden = showHiddenRef.current
      const sorted = getSortedSftpEntries(entries, sortFieldRef.current, sortOrderRef.current)
      const candidates: string[] = []
      for (const item of sorted) {
        if (!item.isDir) continue
        if (item.isSymlink && !item.linkTarget) continue
        if (expandedPathsRef.current[item.path]) continue
        if (isAutoPrefetchSkippedDir(item.path)) continue
        if (hasCachedDir(sessionId, hidden, item.path)) continue
        candidates.push(item.path)
        if (candidates.length >= maxCount) break
      }
      if (candidates.length === 0) return

      if (batchPrefetchTimerRef.current !== null) {
        window.clearTimeout(batchPrefetchTimerRef.current)
      }
      batchPrefetchTimerRef.current = window.setTimeout(() => {
        batchPrefetchTimerRef.current = null
        runBatchPrefetch(candidates, maxCount)
      }, delayMs)
    },
    [sessionId, isLiveConnected, runBatchPrefetch]
  )

  // 当前目录首次渲染就绪后，波浪式批量预取前 12 个未缓存直属子目录
  useEffect(() => {
    if (!visible || !isSessionConnected || effectiveViewMode !== 'tree') return
    const rootEntries = peekCachedDir(sessionId, showHidden, currentDir)
    if (!rootEntries || rootEntries.length === 0) return
    const prefetchSig = `${sessionId}|${showHidden ? '1' : '0'}|${currentDir}|${rootEntries.length}`
    if (lastRootPrefetchedKeyRef.current === prefetchSig) return
    lastRootPrefetchedKeyRef.current = prefetchSig
    scheduleChildPrefetch(rootEntries, 40, 12)
  }, [
    visible,
    isSessionConnected,
    sessionId,
    showHidden,
    currentDir,
    effectiveViewMode,
    cacheVersion,
    scheduleChildPrefetch
  ])

  const handleScrollPrefetch = useCallback(() => {
    if (!visibleRef.current || !isLiveConnected() || effectiveViewModeRef.current !== 'tree') return
    if (scrollPrefetchTimerRef.current !== null) {
      window.clearTimeout(scrollPrefetchTimerRef.current)
    }
    scrollPrefetchTimerRef.current = window.setTimeout(() => {
      scrollPrefetchTimerRef.current = null
      if (!visibleRef.current || !isLiveConnected() || effectiveViewModeRef.current !== 'tree') return
      const vItems = rowVirtualizerRef.current.getVirtualItems()
      const rows = displayRowsRef.current
      const hidden = showHiddenRef.current
      const candidates: string[] = []
      for (const vItem of vItems) {
        const r = rows[vItem.index]
        if (!r || r.kind !== 'entry') continue
        const ent = r.entry
        if (!ent.isDir || r.expanded) continue
        if (ent.isSymlink && !ent.linkTarget) continue
        if (isAutoPrefetchSkippedDir(ent.path)) continue
        if (hasCachedDir(sessionId, hidden, ent.path)) continue
        candidates.push(ent.path)
        if (candidates.length >= 8) break
      }
      if (candidates.length > 0) {
        runBatchPrefetch(candidates, 8)
      }
    }, 120)
  }, [sessionId, isLiveConnected, runBatchPrefetch])

  const expandDirSync = useCallback(
    (target: SftpEntry) => {
      if (!target.isDir || !isLiveConnected()) return
      const hidden = showHiddenRef.current
      const next = !expandedPathsRef.current[target.path]
      if (!next) {
        if (expandedPathsRef.current[target.path]) {
          const nextMap = { ...expandedPathsRef.current }
          delete nextMap[target.path]
          expandedPathsRef.current = nextMap
          setExpandedPaths(nextMap)
        }
        setDirExpandingLoading(target.path, false)
        return
      }

      const rec = getCachedDirRecord(sessionId, hidden, target.path)
      if (!expandedPathsRef.current[target.path]) {
        const nextMap = { ...expandedPathsRef.current, [target.path]: true }
        expandedPathsRef.current = nextMap
        setExpandedPaths(nextMap)
      }

      if (rec !== undefined) {
        setDirExpandingLoading(target.path, false)
        scheduleChildPrefetch(rec.entries, 30, 8)
        if (!isCachedDirFresh(sessionId, hidden, target.path, SFTP_DIR_FRESH_MS)) {
          void loadDir(target.path, { hidden, silent: true, skipGlobalSpinner: true })
        }
        return
      }

      setDirExpandingLoading(target.path, true)
      void loadDir(target.path, {
        hidden,
        silent: true,
        skipGlobalSpinner: true,
        reportError: true
      }).then((ok) => {
        setDirExpandingLoading(target.path, false)
        if (!ok) {
          if (expandedPathsRef.current[target.path]) {
            const nextMap = { ...expandedPathsRef.current }
            delete nextMap[target.path]
            expandedPathsRef.current = nextMap
            setExpandedPaths(nextMap)
          }
          return
        }
        const loaded = peekCachedDir(sessionId, hidden, target.path)
        if (loaded && expandedPathsRef.current[target.path]) {
          scheduleChildPrefetch(loaded, 30, 8)
        }
      })
    },
    [sessionId, isLiveConnected, loadDir, setDirExpandingLoading, scheduleChildPrefetch]
  )

  const toggleTreeExpand = useCallback(
    (entry: SftpEntry) => {
      if (!isLiveConnected()) return
      if (!entry.isSymlink || entry.linkTarget) {
        expandDirSync(entry)
        return
      }
      void resolveEntryIfNeeded(entry).then((resolved) => {
        if (resolved.isDir) expandDirSync(resolved)
      })
    },
    [isLiveConnected, expandDirSync, resolveEntryIfNeeded]
  )

  const handleHoverPrefetchDir = useCallback(
    (dirPath: string) => {
      if (!isLiveConnected()) return
      void prefetchDirIfNeeded(
        sessionId,
        showHiddenRef.current,
        dirPath,
        (p) => fetchDirEntries(p, showHiddenRef.current),
        currentDirRef.current
      )
    },
    [sessionId, isLiveConnected, fetchDirEntries]
  )

  const openEntry = useCallback(
    async (entry: SftpEntry, options?: { preview?: boolean; viewerMode?: ViewerOpenMode }) => {
      const target = await resolveEntryIfNeeded(entry)
      if (target.isDir) {
        void navigateTo(target.path, { scrollTop: true, userInitiated: true })
      } else {
        if (isLocalSessionRef.current) {
          if (!options?.preview) {
            toast.info(
              isZhRef.current
                ? '本地/WSL 文件请直接在终端中查看或拖拽路径至终端'
                : 'Open local/WSL files in terminal or drag path to insert'
            )
          }
          return
        }
        if (
          !options?.preview &&
          (!options?.viewerMode || options.viewerMode === 'auto') &&
          isWailsRuntime()
        ) {
          const assoc = getFileAssociation(target.name)
          const serverPath = target.rawPath ?? target.path
          if (assoc?.mode === 'system' || assoc?.mode === 'custom') {
            void sftpExtApi
              .sftpOpenExternal(sessionId, serverPath, assoc.appPath || '')
              .then(() =>
                toast.success(`已使用外部程序打开 ${target.name}，保存后自动回传`)
              )
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
            return
          }
          if (assoc?.mode === 'ide' && assoc.editorId) {
            void sftpExtApi
              .sftpOpenInLocalIDE(sessionId, serverPath, assoc.editorId, false)
              .then(() => toast.success(`正在通过 SSH Bridge 启动 ${assoc.editorId}`))
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
            return
          }
        }
        useUiStore.getState().openFileEditor(sessionId, target.path, target.name, {
          preview: Boolean(options?.preview),
          viewerMode: options?.viewerMode
        })
      }
    },
    [resolveEntryIfNeeded, navigateTo, sessionId]
  )

  const handleRowClick = useCallback(
    (e: React.MouseEvent, entry: SftpEntry) => {
      const path = entry.path
      if (e.shiftKey && anchorPathRef.current) {
        const rows = displayRowsRef.current
        const startIdx = rows.findIndex(
          (r) => r.kind === 'entry' && r.entry.path === anchorPathRef.current
        )
        const endIdx = rows.findIndex((r) => r.kind === 'entry' && r.entry.path === path)
        if (startIdx >= 0 && endIdx >= 0) {
          const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx]
          const next = new Set(e.ctrlKey || e.metaKey ? selectedPathsRef.current : [])
          for (let i = lo; i <= hi; i += 1) {
            const item = rows[i]
            if (item.kind === 'entry') next.add(item.entry.path)
          }
          setSelectedPaths(next)
          return
        }
      }

      if (e.ctrlKey || e.metaKey) {
        const next = new Set(selectedPathsRef.current)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        setSelectedPaths(next)
        anchorPathRef.current = path
        return
      }

      setSelectedPaths(new Set([path]))
      anchorPathRef.current = path

      if (isMobile) {
        void openEntry(entry, { preview: false })
        return
      }
      if (effectiveViewModeRef.current === 'tree' && entry.isDir) {
        toggleTreeExpand(entry)
        return
      }
      if (!entry.isDir && isLikelyPreviewableTextFile(entry.name)) {
        void openEntry(entry, { preview: true })
      }
    },
    [isMobile, openEntry, toggleTreeExpand]
  )

  const handleRowContextMenu = useCallback(
    (e: React.MouseEvent, entry: SftpEntry) => {
      e.preventDefault()
      e.stopPropagation()
      if (!selectedPathsRef.current.has(entry.path)) {
        setSelectedPaths(new Set([entry.path]))
        anchorPathRef.current = entry.path
      }
      clearSftpMenuTimers()
      claimHoverMenu(sftpHoverMenuIdRef.current, () => {
        clearSftpMenuTimers()
        setContextMenu(null)
      })
      setContextMenu({ x: e.clientX, y: e.clientY, entry, source: 'context' })
    },
    [clearSftpMenuTimers]
  )

  const handleHoverSftpMenuEnter = useCallback(
    (el: HTMLElement, entry: SftpEntry) => {
      if (sftpHoverCloseTimerRef.current !== null) {
        window.clearTimeout(sftpHoverCloseTimerRef.current)
        sftpHoverCloseTimerRef.current = null
      }
      const cur = contextMenuRef.current
      if (cur?.entry?.path === entry.path) return

      if (sftpHoverOpenTimerRef.current !== null) {
        window.clearTimeout(sftpHoverOpenTimerRef.current)
      }
      const delay = cur?.source === 'hover' ? 40 : 90
      sftpHoverOpenTimerRef.current = window.setTimeout(() => {
        sftpHoverOpenTimerRef.current = null
        if (!el.isConnected) return
        const r = el.getBoundingClientRect()
        const anchorRect: MenuAnchorRect = {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom
        }
        claimHoverMenu(sftpHoverMenuIdRef.current, () => {
          clearSftpMenuTimers()
          setContextMenu(null)
        })
        setContextMenu({
          x: anchorRect.right,
          y: anchorRect.bottom + 4,
          entry,
          source: 'hover',
          anchorRect
        })
      }, delay)
    },
    [clearSftpMenuTimers]
  )

  const handleHoverSftpMenuLeave = useCallback(() => {
    if (sftpHoverOpenTimerRef.current !== null) {
      window.clearTimeout(sftpHoverOpenTimerRef.current)
      sftpHoverOpenTimerRef.current = null
    }
    if (contextMenuRef.current?.source !== 'hover') return
    if (sftpHoverCloseTimerRef.current !== null) {
      window.clearTimeout(sftpHoverCloseTimerRef.current)
    }
    sftpHoverCloseTimerRef.current = window.setTimeout(() => {
      sftpHoverCloseTimerRef.current = null
      if (contextMenuRef.current?.source === 'hover') {
        releaseHoverMenu(sftpHoverMenuIdRef.current)
        setContextMenu(null)
      }
    }, 190)
  }, [])

  const handleClickSftpMenu = useCallback(
    (el: HTMLElement, entry: SftpEntry) => {
      clearSftpMenuTimers()
      const cur = contextMenuRef.current
      const r = el.getBoundingClientRect()
      const anchorRect: MenuAnchorRect = {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom
      }
      if (cur?.entry?.path === entry.path) {
        if (cur.source === 'hover') {
          if (!selectedPathsRef.current.has(entry.path)) {
            setSelectedPaths(new Set([entry.path]))
            anchorPathRef.current = entry.path
          }
          setContextMenu({ ...cur, source: 'click', anchorRect })
          return
        }
        releaseHoverMenu(sftpHoverMenuIdRef.current)
        setContextMenu(null)
        return
      }
      setSelectedPaths(new Set([entry.path]))
      anchorPathRef.current = entry.path
      claimHoverMenu(sftpHoverMenuIdRef.current, () => {
        clearSftpMenuTimers()
        setContextMenu(null)
      })
      setContextMenu({
        x: anchorRect.right,
        y: anchorRect.bottom + 4,
        entry,
        source: 'click',
        anchorRect
      })
    },
    [clearSftpMenuTimers]
  )

  const handleSftpMenuPointerEnter = useCallback(() => {
    if (sftpHoverCloseTimerRef.current !== null) {
      window.clearTimeout(sftpHoverCloseTimerRef.current)
      sftpHoverCloseTimerRef.current = null
    }
  }, [])

  const handleSftpMenuPointerLeave = useCallback(() => {
    handleHoverSftpMenuLeave()
  }, [handleHoverSftpMenuLeave])

  const openPrompt = useCallback(
    (mode: 'mkdir' | 'mkfile' | 'rename' | 'move', target: SftpEntry | null) => {
      setPromptMode(mode)
      setPromptTarget(target)
      setCompressTargets([])
      setPromptValue(
        mode === 'rename' && target
          ? target.name
          : mode === 'move' && target
            ? parentDir(target.path)
            : ''
      )
      setPromptOpen(true)
    },
    []
  )

  const handlePasteClipboardUpload = useCallback(
    async (targetDir = currentDirRef.current) => {
      if (!isWailsRuntime()) return
      try {
        const files = await sftpExtApi.localFsReadClipboardFiles()
        if (!files || files.length === 0) {
          toast.info('剪贴板中没有可上传的本地文件')
          return
        }
        await backendApi.sftpUploadPaths(sessionId, targetDir, files)
        toast.success(`已从剪贴板上传 ${files.length} 项到 ${targetDir}`)
        void loadDir(targetDir, { silent: true })
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [sessionId]
  )

  const handleDuplicateEntry = useCallback(
    async (entry: SftpEntry) => {
      if (!isLiveConnected()) return
      if (isLocalSessionRef.current) {
        toast.info(isZhRef.current ? '本地目录暂不支持同目录复制副本' : 'Duplicate not supported locally')
        return
      }
      try {
        const created = await sftpExtApi.sftpDuplicate(sessionId, entry.rawPath ?? entry.path)
        toast.success(`已复制副本：${created.split('/').pop() || created}`)
        void loadDir(parentDir(entry.path), { silent: true })
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [sessionId, loadDir]
  )

  const handlePackedDownloadEntries = useCallback(
    async (targets: SftpEntry[]) => {
      if (targets.length === 0) return
      if (isLocalSessionRef.current) {
        toast.info(isZhRef.current ? '文件已在本地目录中' : 'Files are already local')
        return
      }
      try {
        await sftpExtApi.sftpPackedDownloadPaths(
          sessionId,
          targets.map((t) => t.rawPath ?? t.path),
          ''
        )
        toast.success(
          targets.length === 1
            ? `已启动流式打包下载：${targets[0].name}`
            : `已启动流式打包下载 (${targets.length} 项)`
        )
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [sessionId]
  )

  const handleOpenInLocalIDE = useCallback(
    async (remotePath: string, editorId: string, isDir: boolean) => {
      try {
        await sftpExtApi.sftpOpenInLocalIDE(sessionId, remotePath, editorId, isDir)
        toast.success(`正在通过原生 SSH Bridge 启动 ${editorId}`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [sessionId]
  )

  const handleToggleFilenameEncoding = useCallback(async () => {
    const next = filenameEncoding === 'utf-8' ? 'gb18030' : 'utf-8'
    try {
      await sftpExtApi.sftpSetSessionFilenameEncoding(sessionId, next)
      setFilenameEncoding(next)
      toast.success(`远端文件名编码已切换为 ${next.toUpperCase()}`)
      void loadDir(currentDirRef.current, { silent: true })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [filenameEncoding, sessionId])

  const startBottomColResize = useCallback(
    (colIndex: 0 | 1 | 2 | 3, e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const startX = e.clientX
      const startWidth = bottomColWidths[colIndex]
      const onMove = (ev: MouseEvent) => {
        const delta = ev.clientX - startX
        const minW = colIndex === 0 ? 140 : 56
        const maxW = colIndex === 0 ? 720 : 280
        const nextW = Math.max(minW, Math.min(maxW, startWidth + delta))
        setBottomColWidths((prev) => {
          const next: [number, number, number, number] = [...prev] as [
            number,
            number,
            number,
            number
          ]
          next[colIndex] = nextW
          return next
        })
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [bottomColWidths]
  )

  const openCompressPrompt = useCallback((targets: SftpEntry[]) => {
    if (targets.length === 0) return
    const firstName = targets[0].name.replace(/\/+$/, '') || 'archive'
    setPromptMode('compress')
    setPromptTarget(null)
    setCompressTargets(targets)
    setPromptValue(`${firstName}.tar.gz`)
    setPromptOpen(true)
  }, [])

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
        const allPaths: string[] = []
        for (const r of displayRowsRef.current) {
          if (r.kind === 'entry') allPaths.push(r.entry.path)
        }
        setSelectedPaths(new Set(allPaths))
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        e.preventDefault()
        void handlePasteClipboardUpload(currentDir)
      } else if (e.key === 'Escape') {
        if (contextMenu) closeSftpContextMenu()
        else if (selectedPaths.size > 0) setSelectedPaths(new Set())
      } else if (e.key === 'Delete' && selectedEntries.length > 0) {
        e.preventDefault()
        setDeleteTargets(selectedEntries)
      } else if (e.key === 'F2' && selectedEntries.length === 1) {
        e.preventDefault()
        openPrompt('rename', selectedEntries[0])
      } else if (e.key === 'Enter' && selectedEntries.length === 1) {
        e.preventDefault()
        void openEntry(selectedEntries[0], { preview: false })
      } else if (e.key === 'Backspace' && !isAtRootDir) {
        e.preventDefault()
        void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
      }
    },
    [
      contextMenu,
      selectedPaths.size,
      selectedEntries,
      openPrompt,
      openEntry,
      currentDir,
      isAtRootDir,
      navigateTo,
      closeSftpContextMenu,
      handlePasteClipboardUpload
    ]
  )

  const toggleSort = useCallback((field: SortField) => {
    setSortField((prevField) => {
      if (prevField === field) {
        setSortOrder((prevOrder) => (prevOrder === 'asc' ? 'desc' : 'asc'))
        return prevField
      }
      setSortOrder(field === 'modTime' || field === 'size' ? 'desc' : 'asc')
      return field
    })
  }, [])

  const syncFromTerminalCwd = useCallback(
    async (options?: { silentIfUnavailable?: boolean }) => {
      const seq = ++followReqSeqRef.current
      try {
        const liveCwd =
          (effectiveShellId ? getTerminalCwd(effectiveShellId) : null) || shellCwdRef.current
        const cwd = liveCwd || (await backendApi.getShellCwd(sessionId, effectiveShellId || ''))
        if (seq !== followReqSeqRef.current) return
        if (cwd) {
          const normalized = normalizeRemotePath(cwd)
          const hidden = showHiddenRef.current
          const alreadyCached = getCachedDir(sessionId, hidden, normalized) !== undefined
          if (normalized !== currentDirRef.current || !alreadyCached) {
            const ok = await navigateTo(normalized, { scrollTop: true, userInitiated: true })
            if (ok && seq === followReqSeqRef.current) {
              lastFollowedKeyRef.current = `${effectiveShellId}|${normalized}`
              triggerTimerFlag(revealDirTimerRef, setRevealDirPulse, REVEAL_DIR_PULSE_MS)
            }
          } else {
            lastFollowedKeyRef.current = `${effectiveShellId}|${normalized}`
            triggerTimerFlag(revealDirTimerRef, setRevealDirPulse, REVEAL_DIR_PULSE_MS)
          }
        } else if (!options?.silentIfUnavailable) {
          toast.info('未能获取终端当前目录')
        }
      } catch (err) {
        if (!options?.silentIfUnavailable) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      }
    },
    [sessionId, effectiveShellId, navigateTo, triggerTimerFlag]
  )

  const handleToggleFollowCwd = useCallback(() => {
    const next = !followCwdRef.current
    lastFollowedKeyRef.current = ''
    followReqSeqRef.current += 1
    setFollowCwd(next)
    if (next) {
      void syncFromTerminalCwd({ silentIfUnavailable: true })
    }
  }, [syncFromTerminalCwd])

  const handleExtractArchive = async (entry: SftpEntry) => {
    if (!isLiveConnected() || isLocalSessionRef.current) return
    const toastId = toast.loading(`正在解压 ${entry.name}...`)
    try {
      await backendApi.sftpExtract(sessionId, entry.rawPath ?? entry.path)
      toast.success(`已解压 ${entry.name}`, { id: toastId })
      await loadDir(currentDir, { silent: true })
      const pDir = parentDir(entry.path)
      if (pDir !== currentDir && expandedPathsRef.current[pDir]) {
        await loadDir(pDir, { silent: true })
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
    const hidden = showHiddenRef.current
    const isLocal = isLocalSessionRef.current
    setPromptBusy(true)
    try {
      if (promptMode === 'mkdir' || promptMode === 'mkfile') {
        const isDir = promptMode === 'mkdir'
        if (isLocal && !isDir) {
          setPromptOpen(false)
          toast.info(isZhRef.current ? '本地/WSL 新建文件请在终端中操作' : 'Use terminal to create local files')
          return
        }
        const newPath = joinRemote(baseDir, val)
        const optimisticEntry = createOptimisticEntry(baseDir, val, isDir)
        setPromptOpen(false)
        setPromptBusy(false)

        await runOptimisticDirMutation(
          sessionId,
          hidden,
          [baseDir],
          (bucket) => upsertEntryInBucket(bucket, baseDir, optimisticEntry),
          () =>
            isLocal
              ? sftpExtApi.localFsMkdir(toLocalFsPath(newPath))
              : isDir
                ? backendApi.sftpMkdir(sessionId, newPath)
                : backendApi.sftpCreateFile(sessionId, newPath)
        )
        void loadDir(baseDir, { hidden, silent: true })
        if (!isDir && !isLocal) {
          useUiStore.getState().openFileEditor(sessionId, newPath, val, { preview: false })
        }
      } else if (promptMode === 'rename' && promptTarget) {
        const target = promptTarget
        const pDir = parentDir(target.path)
        const newPath = joinRemote(pDir, val)
        setPromptOpen(false)
        setPromptBusy(false)

        await runOptimisticDirMutation(
          sessionId,
          hidden,
          [pDir],
          (bucket) => renameEntryInBucket(bucket, target.path, val),
          () =>
            isLocal
              ? sftpExtApi.localFsRename(
                  toLocalFsPath(target.rawPath ?? target.path),
                  toLocalFsPath(newPath)
                )
              : backendApi.sftpRename(sessionId, target.rawPath ?? target.path, newPath)
        )
        if (target.isDir && expandedPathsRef.current[target.path]) {
          setExpandedPaths((prev) => {
            const next = { ...prev }
            delete next[target.path]
            next[newPath] = true
            return next
          })
        }
        void loadDir(pDir, { hidden, silent: true })
      } else if (promptMode === 'move' && promptTarget) {
        if (isLocal) {
          setPromptOpen(false)
          toast.info(isZhRef.current ? '本地/WSL 移动文件请使用终端或文件管理器' : 'Move local files via terminal')
          return
        }
        const target = promptTarget
        const dstDir = resolveRemotePathInput(val, homeDir, currentDir)
        setPromptOpen(false)
        setPromptBusy(false)
        await sftpExtApi.sftpMove(sessionId, target.rawPath ?? target.path, dstDir)
        toast.success(`已移动至 ${dstDir}`)
        void loadDir(parentDir(target.path), { hidden, silent: true })
        void loadDir(dstDir, { hidden, silent: true })
      } else if (promptMode === 'compress' && compressTargets.length > 0) {
        if (isLocal) {
          setPromptOpen(false)
          toast.info(isZhRef.current ? '本地压缩请直接在终端运行 tar/zip' : 'Compress local files in terminal')
          return
        }
        const targetPaths = compressTargets.map((item) => item.rawPath ?? item.path)
        try {
          const archivePath = await sftpExtApi.sftpCompressWithOverwrite(
            sessionId,
            targetPaths,
            val,
            false
          )
          setPromptOpen(false)
          setCompressTargets([])
          toast.success(`已压缩为 ${archivePath.split('/').pop() || val}`)
          await loadDir(currentDir, { silent: true })
        } catch (compErr) {
          const msg = compErr instanceof Error ? compErr.message : String(compErr)
          if (msg.includes('ARCHIVE_EXISTS')) {
            setPromptOpen(false)
            setCompressOverwriteConfirm({ paths: targetPaths, archiveName: val })
          } else {
            throw compErr
          }
        }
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
    const hidden = showHiddenRef.current
    const isLocal = isLocalSessionRef.current
    const parents = Array.from(new Set(targets.map((t) => parentDir(t.path))))
    setDeleteTargets([])
    setSelectedPaths(new Set())

    try {
      await runOptimisticDirMutation(
        sessionId,
        hidden,
        parents,
        (bucket) => removeEntriesInBucket(bucket, targets.map((t) => t.path)),
        () => {
          if (isLocal) {
            return targets.length === 1
              ? sftpExtApi.localFsDelete(toLocalFsPath(targets[0].rawPath ?? targets[0].path))
              : sftpExtApi.localFsDeletePaths(
                  targets.map((t) => toLocalFsPath(t.rawPath ?? t.path))
                )
          }
          return targets.length === 1
            ? backendApi.sftpDelete(sessionId, targets[0].rawPath ?? targets[0].path)
            : backendApi.sftpDeletePaths(
                sessionId,
                targets.map((t) => t.rawPath ?? t.path)
              )
        }
      )
      toast.success(
        targets.length === 1 ? `已删除 ${targets[0].name}` : `已批量删除 ${targets.length} 项`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const triggerUpload = useCallback(
    async (targetDir = currentDir) => {
      if (isWailsRuntime()) {
        try {
          await backendApi.sftpUploadDialog(sessionId, targetDir)
          void loadDir(targetDir, { silent: true })
          if (targetDir !== currentDir) void loadDir(currentDir, { silent: true })
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      } else {
        uploadDirRef.current = targetDir
        fileInputRef.current?.click()
      }
    },
    [sessionId, currentDir, loadDir]
  )

  const triggerUploadDirectory = useCallback(
    async (targetDir = currentDir) => {
      if (isWailsRuntime()) {
        try {
          const uploaded = await backendApi.sftpUploadDirectoryDialog(sessionId, targetDir)
          if (uploaded && uploaded.length > 0) {
            toast.success(`已发起上传文件夹（${uploaded.length} 项）`)
          }
          void loadDir(targetDir, { silent: true })
          if (targetDir !== currentDir) void loadDir(currentDir, { silent: true })
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
        return
      }
      uploadDirRef.current = targetDir
      dirInputRef.current?.click()
    },
    [sessionId, currentDir, loadDir]
  )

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
          await backendApi.sftpMkdir(sessionId, walkDir).catch(() => {})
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
    if (uploadedCount > 0) toast.success(`已上传文件夹（${uploadedCount} 个文件）`)
    void loadDir(targetDir, { silent: true })
    if (targetDir !== currentDir) void loadDir(currentDir, { silent: true })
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
        if (ok) triggerTimerFlag(revealDirTimerRef, setRevealDirPulse, REVEAL_DIR_PULSE_MS)
      })
    },
    [navigateTo, triggerTimerFlag]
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
    void loadDir(targetDir, { silent: true })
    if (targetDir !== currentDir) void loadDir(currentDir, { silent: true })
  }

  const triggerDownloadEntries = useCallback(
    async (targets: SftpEntry[]) => {
      if (targets.length === 0) {
        toast.info('请先选择要下载的条目')
        return
      }
      if (isLocalSessionRef.current) {
        toast.info(isZhRef.current ? '文件已位于本机目录中' : 'Files are already stored locally')
        return
      }
      if (!isWailsRuntime()) {
        if (targets.some((t) => t.isDir)) {
          toast.info('移动端请先压缩为 .tar.gz 后下载')
          return
        }
        if (targets.length === 1) {
          triggerStreamDownload(sessionId, targets[0])
          toast.success(`已开始下载 ${targets[0].name}`)
        } else {
          targets.forEach((entry, idx) => {
            window.setTimeout(() => triggerStreamDownload(sessionId, entry), idx * 180)
          })
          toast.success(`已开始下载 ${targets.length} 个文件`)
        }
        return
      }
      try {
        const singleNoDefaultDir =
          targets.length === 1 && !targets[0].isDir && !defaultDownloadDir.trim()
        if (singleNoDefaultDir) {
          const saved = await backendApi.sftpDownloadDialog(
            sessionId,
            targets[0].rawPath ?? targets[0].path
          )
          if (saved) toast.success(`已开始下载 ${targets[0].name}`)
        } else {
          await backendApi.sftpDownloadPaths(
            sessionId,
            targets.map((t) => t.rawPath ?? t.path),
            ''
          )
          toast.success(
            targets.length === 1
              ? `已开始下载 ${targets[0].name}`
              : `已开始下载 ${targets.length} 项`
          )
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    },
    [sessionId, defaultDownloadDir]
  )

  const handleRelayDrop = async (payload: RemoteDragPayload, targetDir: string) => {
    if (!payload.path || payload.sessionId === sessionId) return
    const dstPath = joinRemote(targetDir, payload.name || payload.path.split('/').pop() || 'file')
    try {
      await backendApi.sftpRelayTransfer(payload.sessionId, payload.path, sessionId, dstPath)
      toast.success(`已发起跨机直传：${payload.name}`)
      window.setTimeout(() => {
        if (isLiveConnected()) void loadDir(currentDirRef.current, { silent: true })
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

  const handlePaneDrop = useCallback(
    async (e: React.DragEvent, targetDir: string) => {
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
            await handleRelayDrop(JSON.parse(raw) as RemoteDragPayload, targetDir)
            return
          } catch {
            // 忽略异常拖拽载荷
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
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionId]
  )

  const sendToActiveTerminal = useCallback(
    (cmd: string, focusAfter = false, successMsg?: string) => {
      if (!effectiveShellId || !sendInputToTerminal(effectiveShellId, cmd)) {
        toast.warning('当前没有活动终端')
        return
      }
      if (focusAfter) focusTerminal(effectiveShellId)
      if (successMsg) toast.success(successMsg)
    },
    [effectiveShellId]
  )

  const cdInTerminal = useCallback(
    (dirPath: string) => {
      const trimmed = dirPath.trim()
      if (!trimmed) return

      const curWsl = wslInfoRef.current
      if (curWsl.isWsl) {
        void convertWslDropPathBridge(trimmed, curWsl.distro).then((converted) => {
          window.dispatchEvent(
            new CustomEvent(SFTP_CD_TERMINAL_EVENT, {
              detail: { sessionId, path: converted }
            })
          )
        })
        return
      }

      if (isUncRemotePath(trimmed) || isWindowsRemotePath(trimmed) || /^[\/]?[A-Za-z]:/.test(trimmed)) {
        // 本地 Windows 终端盘符路径：先检验目标终端处于空闲提示符且绝不群发，不空闲则温和提示跳过
        if (effectiveShellId) {
          const idleCheck = probeTerminalIdleState(effectiveShellId)
          if (!idleCheck.ok) {
            toast.warning(isZhRef.current ? idleCheck.reasonZh : idleCheck.reasonEn)
            return
          }
        }
        const winPath = toLocalFsPath(trimmed)
        const safeWinPath = winPath.replace(/"/g, '')
        sendToActiveTerminal(`cd "${safeWinPath}"\r`, true)
        return
      }

      window.dispatchEvent(
        new CustomEvent(SFTP_CD_TERMINAL_EVENT, {
          detail: { sessionId, path: trimmed }
        })
      )
    },
    [effectiveShellId, sessionId, sendToActiveTerminal]
  )

  const copyPaths = useCallback((paths: string[]) => {
    if (paths.length === 0) return
    void copyTextCrossPlatform(paths.join('\n'))
    toast.success(paths.length === 1 ? '已复制完整路径' : `已复制 ${paths.length} 条路径`)
  }, [])

  const closePane = useCallback(() => {
    if (onClosePane) onClosePane()
    else useSessionsStore.getState().togglePane(sessionId, 'showFiles')
  }, [onClosePane, sessionId])

  const handleRowPaneDrop = useCallback(
    (e: React.DragEvent, dir: string) => {
      void handlePaneDrop(e, dir)
    },
    [handlePaneDrop]
  )
  const handleRowDoubleClick = useCallback(
    (target: SftpEntry) => {
      void openEntry(target, { preview: false })
    },
    [openEntry]
  )
  const handleRowToggleExpand = useCallback(
    (target: SftpEntry) => {
      toggleTreeExpand(target)
    },
    [toggleTreeExpand]
  )
  const handleRowCopyPath = useCallback((p: string) => copyPaths([p]), [copyPaths])
  const handleRowOpenEditor = useCallback(
    (target: SftpEntry) => {
      void openEntry(target, { preview: false })
    },
    [openEntry]
  )
  const handleRowDownload = useCallback(
    (target: SftpEntry) => {
      void triggerDownloadEntries([target])
    },
    [triggerDownloadEntries]
  )
  const handleRowOpenMenuAtButton = useCallback(
    (rect: DOMRect, target: SftpEntry) => {
      setSelectedPaths(new Set([target.path]))
      anchorPathRef.current = target.path
      clearSftpMenuTimers()
      claimHoverMenu(sftpHoverMenuIdRef.current, () => {
        clearSftpMenuTimers()
        setContextMenu(null)
      })
      setContextMenu({
        x: rect.right,
        y: rect.bottom + 2,
        entry: target,
        source: 'click',
        anchorRect: {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom
        }
      })
    },
    [clearSftpMenuTimers]
  )

  useEffect(() => {
    const el = paneRootRef.current
    if (!el) return
    const update = () => {
      if (el.clientWidth > 0) setPaneWidth(el.clientWidth)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [visible])

  const isBottom = dockMode === 'bottom' && !isMobile
  const canClosePane = Boolean(onClosePane || onToggleDock || shellId)
  const isNarrowBottom = isBottom && paneWidth > 0 && paneWidth < 760
  const isNarrowLeft = !isBottom && paneWidth > 0 && paneWidth < 292
  const isCompactSelectionBar = !isBottom || (paneWidth > 0 && paneWidth < 520)
  const iconBtnCls = isMobile ? 'size-8' : ''

  const currentSubDirNames = useMemo(() => {
    const entries = peekCachedDir(sessionId, showHidden, currentDir) ?? []
    return entries.filter((e) => e.isDir).map((e) => e.name)
  }, [sessionId, showHidden, currentDir, cacheVersion])

  const breadcrumbBar = (
    <SftpBreadcrumbBar
      hostId={hostId}
      hostLegacyBookmarks={hostSummary?.bookmarks}
      currentDir={currentDir}
      homeDir={homeDir}
      isBottom={isBottom}
      visible={visible}
      pulseHighlight={revealDirPulse}
      filterOpen={filterOpen}
      hasFilterText={Boolean(filterText)}
      recentPaths={historyRef.current.stack}
      subDirNames={currentSubDirNames}
      onNavigate={(p) => void navigateTo(p, { scrollTop: true, userInitiated: true })}
      onCdTerminal={cdInTerminal}
      onToggleFilter={() => setFilterOpen((v) => !v)}
    />
  )

  const renderSortHeader = (
    field: SortField,
    label: string,
    align: 'left' | 'center' | 'right' = 'center'
  ) => {
    const active = sortField === field
    return (
      <button
        type="button"
        onClick={() => toggleSort(field)}
        className={cn(
          'flex w-full items-center gap-1 whitespace-nowrap text-xs font-medium transition-colors hover:text-foreground',
          align === 'left'
            ? 'justify-start'
            : align === 'right'
              ? 'justify-end'
              : 'justify-center',
          active ? 'text-foreground' : 'text-muted-foreground'
        )}
      >
        <span>{label}</span>
        {active &&
          (sortOrder === 'asc' ? (
            <ArrowUp className="size-3 shrink-0 text-foreground" />
          ) : (
            <ArrowDown className="size-3 shrink-0 text-foreground" />
          ))}
      </button>
    )
  }

  if (!visible) return null

  const virtualItems = rowVirtualizer.getVirtualItems()
  const navButtons = [
    {
      key: 'back',
      tip: '后退',
      icon: <ArrowLeft className="size-3.5" />,
      disabled: !historyNav.canBack,
      onClick: () => goHistory(-1)
    },
    ...(isBottom && !isMobile && !isNarrowBottom
      ? [
          {
            key: 'forward',
            tip: '前进',
            icon: <ArrowRight className="size-3.5" />,
            disabled: !historyNav.canForward,
            onClick: () => goHistory(1)
          }
        ]
      : []),
    {
      key: 'up',
      tip: '上级目录',
      icon: <CornerLeftUp className="size-3.5" />,
      disabled: isAtRootDir,
      onClick: () =>
        void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
    },
    {
      key: 'home',
      tip: `家目录 (${homeDir})`,
      icon: <Home className="size-3.5" />,
      disabled: false,
      onClick: () => void navigateTo(homeDir, { scrollTop: true, userInitiated: true })
    }
  ]

  const sharedToolButtons = [
    {
      key: 'mkfile',
      tip: '新建文件',
      icon: <FilePlus className="size-3.5" />,
      onClick: () => openPrompt('mkfile', null)
    },
    {
      key: 'mkdir',
      tip: '新建目录',
      icon: <FolderPlus className="size-3.5" />,
      onClick: () => openPrompt('mkdir', null)
    },
    {
      key: 'refresh',
      tip: '刷新目录',
      icon: <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />,
      onClick: () => void loadDir(currentDir, { force: true })
    },
    {
      key: 'hidden',
      tip: showHidden ? '隐藏点文件' : '显示隐藏文件',
      pressed: showHidden,
      icon: showHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />,
      onClick: toggleShowHidden
    }
  ]

  const visibleLeftToolButtons = isNarrowLeft
    ? sharedToolButtons.filter((b) => b.key === 'refresh')
    : sharedToolButtons

  return (
    <div
      ref={paneRootRef}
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
        if (!isFiles && !isRemote) return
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
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line-subtle bg-surface-1 px-2.5">
          <div className="flex shrink-0 items-center gap-0.5">
            {navButtons.map((btn) => (
              <ToolbarIconButton
                key={btn.key}
                tip={btn.tip}
                icon={btn.icon}
                disabled={btn.disabled}
                className={iconBtnCls}
                onClick={btn.onClick}
              />
            ))}
          </div>
          {breadcrumbBar}

          <div className="flex shrink-0 items-center gap-1">
            <div className={cn('relative', isNarrowBottom ? 'w-28' : 'w-36')}>
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-subtle-foreground" />
              <Input
                ref={bottomFilterInputRef}
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && filterText) {
                    e.preventDefault()
                    e.stopPropagation()
                    setFilterText('')
                  }
                }}
                placeholder="筛选文件名"
                className="pl-7 pr-6 text-sm"
              />
              {filterText && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="清空筛选"
                      onClick={() => {
                        setFilterText('')
                        bottomFilterInputRef.current?.focus()
                      }}
                      className="absolute top-1/2 right-1.5 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                    >
                      <X className="size-3" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>清空筛选</TooltipContent>
                </Tooltip>
              )}
            </div>

            <div className="flex items-center gap-0.5">
              {!isNarrowBottom && (
                <>
                  <ToolbarIconButton
                    tip={
                      followCwd
                        ? '跟随终端目录：已开启（点击关闭）'
                        : '跟随终端目录：已关闭（点击开启并同步）'
                    }
                    ariaLabel={followCwd ? '跟随终端目录：已开启' : '跟随终端目录：已关闭'}
                    pressed={followCwd}
                    icon={<Link2 className="size-3.5" />}
                    className={cn(iconBtnCls, followCwd && 'ring-1 ring-brand/25')}
                    onClick={handleToggleFollowCwd}
                  />
                  <ToolbarIconButton
                    tip="同步终端目录"
                    icon={<Crosshair className="size-3.5" />}
                    className={iconBtnCls}
                    onClick={() => void syncFromTerminalCwd()}
                  />
                  {sharedToolButtons.map((btn) => (
                    <ToolbarIconButton
                      key={btn.key}
                      tip={btn.tip}
                      icon={btn.icon}
                      pressed={btn.pressed}
                      className={iconBtnCls}
                      onClick={btn.onClick}
                    />
                  ))}
                  <ToolbarIconButton
                    tip="上传文件"
                    icon={<Upload className="size-3.5" />}
                    className={iconBtnCls}
                    onClick={() => void triggerUpload(currentDir)}
                  />
                  <ToolbarIconButton
                    tip="上传文件夹"
                    icon={<FolderInput className="size-3.5" />}
                    className={iconBtnCls}
                    onClick={() => void triggerUploadDirectory(currentDir)}
                  />
                </>
              )}

              {isNarrowBottom && (
                <>
                  <ToolbarIconButton
                    tip="刷新目录"
                    icon={<RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />}
                    className={iconBtnCls}
                    onClick={() => void loadDir(currentDir, { force: true })}
                  />
                  <ToolbarIconButton
                    tip="上传文件"
                    icon={<Upload className="size-3.5" />}
                    className={iconBtnCls}
                    onClick={() => void triggerUpload(currentDir)}
                  />
                </>
              )}

              <TransferManagerPopover
                sessionId={sessionId}
                open={transferManagerOpen}
                onOpenChange={setTransferManagerOpen}
                onLocateDir={handleLocateTransferDir}
                iconBtnCls={iconBtnCls}
                align="end"
              />

              {isNarrowBottom && (
                <DropdownMenu openOnHover>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="更多操作"
                      className={iconBtnCls}
                    >
                      <MoreHorizontal className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem onClick={() => openPrompt('mkfile', null)}>
                      <FilePlus />
                      <span>新建文件</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => openPrompt('mkdir', null)}>
                      <FolderPlus />
                      <span>新建目录</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void triggerUploadDirectory(currentDir)}>
                      <FolderInput />
                      <span>上传文件夹</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={toggleShowHidden}>
                      {showHidden ? <Eye /> : <EyeOff />}
                      <span>{showHidden ? '隐藏点文件' : '显示隐藏文件'}</span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      disabled={!historyNav.canForward}
                      onClick={() => goHistory(1)}
                    >
                      <ArrowRight />
                      <span>前进目录</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handleToggleFollowCwd}>
                      <Link2 />
                      <span className="flex-1">跟随终端目录</span>
                      <Check className={cn('size-3.5', followCwd ? 'text-brand' : 'opacity-0')} />
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void syncFromTerminalCwd()}>
                      <Crosshair />
                      <span>同步终端目录</span>
                    </DropdownMenuItem>
                    {onToggleDock && !isMobile && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onClick={onToggleDock}>
                          <PanelLeft />
                          <span>切换到左侧边栏</span>
                        </DropdownMenuItem>
                      </>
                    )}
                    {canClosePane && (
                      <DropdownMenuItem onClick={closePane}>
                        <X />
                        <span>收起文件栏</span>
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}

              {!isNarrowBottom && onToggleDock && !isMobile && (
                <ToolbarIconButton
                  tip="切换到左侧边栏"
                  icon={<PanelLeft className="size-3.5" />}
                  className={iconBtnCls}
                  onClick={onToggleDock}
                />
              )}
              {!isNarrowBottom && canClosePane && (
                <ToolbarIconButton
                  tip="收起文件栏"
                  icon={<X className="size-3" />}
                  className={iconBtnCls}
                  onClick={closePane}
                />
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="shrink-0 border-b border-line-subtle bg-surface-1">
          <div className="flex h-9 items-center justify-between gap-2 px-2.5">
            <div className="flex min-w-0 shrink-0 items-center gap-1.5 whitespace-nowrap">
              <Folder className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="shrink-0 whitespace-nowrap text-base font-medium text-foreground">
                文件
              </span>
              <span className="shrink-0 whitespace-nowrap font-mono text-[11px] leading-none text-subtle-foreground tabular-nums">
                {entryCount}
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
                          else toast.info('请先选择要传输的条目')
                        }}
                      >
                        <ArrowLeftRight className="size-3.5" />
                      </Button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>{relayAction.label}</TooltipContent>
                </Tooltip>
              )}

              <ToolbarIconButton
                tip={
                  followCwd
                    ? '跟随终端目录：已开启（点击关闭）'
                    : '跟随终端目录：已关闭（点击开启并同步）'
                }
                ariaLabel={followCwd ? '跟随终端目录：已开启' : '跟随终端目录：已关闭'}
                pressed={followCwd}
                icon={<Link2 className="size-3.5" />}
                className={cn(iconBtnCls, followCwd && 'ring-1 ring-brand/25')}
                onClick={handleToggleFollowCwd}
              />

              {visibleLeftToolButtons.map((btn) => (
                <ToolbarIconButton
                  key={btn.key}
                  tip={btn.tip}
                  icon={btn.icon}
                  pressed={btn.pressed}
                  className={iconBtnCls}
                  onClick={btn.onClick}
                />
              ))}

              <TransferManagerPopover
                sessionId={sessionId}
                open={transferManagerOpen}
                onOpenChange={setTransferManagerOpen}
                onLocateDir={handleLocateTransferDir}
                iconBtnCls={iconBtnCls}
                align="start"
              />

              <DropdownMenu openOnHover>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="更多操作"
                    className={iconBtnCls}
                  >
                    <MoreHorizontal className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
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
                  <DropdownMenuItem onClick={() => openPrompt('mkfile', null)}>
                    <FilePlus />
                    <span>新建文件</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => openPrompt('mkdir', null)}>
                    <FolderPlus />
                    <span>新建目录</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void syncFromTerminalCwd()}>
                    <Crosshair />
                    <span>同步终端目录</span>
                  </DropdownMenuItem>

                  <DropdownMenuSeparator />

                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <CornerLeftUp />
                      <span>目录导航</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-40">
                      <DropdownMenuItem disabled={!historyNav.canBack} onClick={() => goHistory(-1)}>
                        <ArrowLeft />
                        <span>后退目录</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!historyNav.canForward}
                        onClick={() => goHistory(1)}
                      >
                        <ArrowRight />
                        <span>前进目录</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={isAtRootDir}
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
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>

                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <ArrowUpDown />
                      <span>视图与排序</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-44">
                      {!isMobile && (
                        <>
                          <DropdownMenuRadioGroup
                            value={viewMode}
                            onValueChange={(v) => setViewMode(v as 'tree' | 'list')}
                          >
                            <DropdownMenuRadioItem value="tree">
                              <FolderTree className="mr-1.5 inline size-3.5 text-muted-foreground" />
                              <span>树形视图</span>
                            </DropdownMenuRadioItem>
                            <DropdownMenuRadioItem value="list">
                              <List className="mr-1.5 inline size-3.5 text-muted-foreground" />
                              <span>列表视图</span>
                            </DropdownMenuRadioItem>
                          </DropdownMenuRadioGroup>
                          <DropdownMenuSeparator />
                        </>
                      )}
                      <DropdownMenuCheckboxItem
                        checked={showHidden}
                        onCheckedChange={toggleShowHidden}
                      >
                        <span>显示隐藏文件</span>
                      </DropdownMenuCheckboxItem>
                      <DropdownMenuSeparator />
                      {(['name', 'modTime', 'size', 'perm'] as SortField[]).map((field) => {
                        const active = sortField === field
                        return (
                          <DropdownMenuItem key={field} onClick={() => toggleSort(field)}>
                            <Check
                              className={cn('size-3.5', active ? 'text-brand' : 'opacity-0')}
                            />
                            <span className="flex-1">按{SORT_LABELS[field]}</span>
                            {active &&
                              (sortOrder === 'asc' ? (
                                <ArrowUp className="size-3 text-muted-foreground" />
                              ) : (
                                <ArrowDown className="size-3 text-muted-foreground" />
                              ))}
                          </DropdownMenuItem>
                        )
                      })}
                      <DropdownMenuSeparator />
                      <DropdownMenuRadioGroup
                        value={filenameEncoding}
                        onValueChange={(next) => {
                          if (next !== filenameEncoding) void handleToggleFilenameEncoding()
                        }}
                      >
                        <DropdownMenuRadioItem value="utf-8">
                          <span>编码 UTF-8</span>
                        </DropdownMenuRadioItem>
                        <DropdownMenuRadioItem value="gb18030">
                          <span>编码 GB18030</span>
                        </DropdownMenuRadioItem>
                      </DropdownMenuRadioGroup>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>

                  <DropdownMenuSeparator />

                  <DropdownMenuItem onClick={() => useUiStore.getState().setGlobalTransferOpen(true)}>
                    <ArrowLeftRight />
                    <span>全局传输中心</span>
                  </DropdownMenuItem>
                  {onToggleDock && !isMobile && (
                    <DropdownMenuItem onClick={onToggleDock}>
                      <PanelBottom />
                      <span>切换到底部宽表</span>
                    </DropdownMenuItem>
                  )}
                  {canClosePane && (
                    <DropdownMenuItem onClick={closePane}>
                      <X />
                      <span>收起文件栏</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          <div className="flex items-center px-2.5 pb-2">{breadcrumbBar}</div>

          {filterOpen && (
            <div className="px-2 pb-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
                <Input
                  ref={leftFilterInputRef}
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="筛选文件名"
                  autoFocus
                  className="pl-7 pr-6 text-sm"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      setFilterText('')
                      setFilterOpen(false)
                    }
                  }}
                />
                {filterText && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label="清空筛选"
                        onClick={() => {
                          setFilterText('')
                          leftFilterInputRef.current?.focus()
                        }}
                        className="absolute top-1/2 right-1.5 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                      >
                        <X className="size-3" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>清空筛选</TooltipContent>
                  </Tooltip>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {dragOver && !dropHoverDir && (
        <div className="mx-2 mt-1.5 flex shrink-0 items-center justify-between gap-2 rounded-md bg-selected px-2.5 py-1 text-xs text-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
            {dragMode === 'relay' ? (
              <ArrowLeftRight className="size-3.5 shrink-0 text-brand" />
            ) : (
              <Upload className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">
              {dragMode === 'relay' ? `跨机传至 ${currentDir}` : `上传至 ${currentDir}`}
            </span>
          </span>
        </div>
      )}

      {selectedEntries.length > 1 && (
        <div className="mx-2 mt-1.5 flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-1.5 rounded-md border border-line-subtle bg-surface-2 px-2 py-1 text-xs">
          <span className="shrink-0 whitespace-nowrap font-medium text-foreground tabular-nums">
            已选 {selectedEntries.length} 项
          </span>
          {isCompactSelectionBar ? (
            <div className="flex flex-wrap items-center gap-0.5">
              <ToolbarIconButton
                tip={`下载选中 (${selectedEntries.length})`}
                ariaLabel={`下载选中 ${selectedEntries.length} 项`}
                icon={<Download className="size-3.5" />}
                onClick={() => void triggerDownloadEntries(selectedEntries)}
              />
              <ToolbarIconButton
                tip="压缩选中"
                ariaLabel="压缩选中"
                icon={<Archive className="size-3.5" />}
                onClick={() => openCompressPrompt(selectedEntries)}
              />
              <ToolbarIconButton
                tip="修改权限"
                ariaLabel="修改权限"
                icon={<Shield className="size-3.5" />}
                onClick={() => setChmodTargets(selectedEntries)}
              />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="icon-xs"
                    variant="destructive-ghost"
                    aria-label="删除选中"
                    onClick={() => setDeleteTargets(selectedEntries)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>删除选中</TooltipContent>
              </Tooltip>
              <ToolbarIconButton
                tip="取消选中"
                ariaLabel="取消选中"
                icon={<X className="size-3.5" />}
                onClick={() => setSelectedPaths(new Set())}
              />
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1">
              <Button
                size="xs"
                variant="secondary"
                onClick={() => void triggerDownloadEntries(selectedEntries)}
              >
                <Download className="size-3.5" />
                <span>下载({selectedEntries.length})</span>
              </Button>
              <Button size="xs" variant="secondary" onClick={() => openCompressPrompt(selectedEntries)}>
                <Archive className="size-3.5" />
                <span>压缩</span>
              </Button>
              <Button size="xs" variant="secondary" onClick={() => setChmodTargets(selectedEntries)}>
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
              <Button variant="secondary" size="xs" onClick={() => setSelectedPaths(new Set())}>
                取消
              </Button>
            </div>
          )}
        </div>
      )}

      <div
        ref={scrollParentRef}
        tabIndex={0}
        style={
          isBottom
            ? ({
                '--sftp-bottom-cols': `minmax(${bottomColWidths[0]}px, 1fr) ${bottomColWidths[1]}px ${bottomColWidths[2]}px ${bottomColWidths[3]}px 88px`
              } as CSSProperties)
            : undefined
        }
        onKeyDown={handleListKeyDown}
        onScroll={handleScrollPrefetch}
        onContextMenu={(e) => {
          e.preventDefault()
          clearSftpMenuTimers()
          claimHoverMenu(sftpHoverMenuIdRef.current, () => {
            clearSftpMenuTimers()
            setContextMenu(null)
          })
          setContextMenu({ x: e.clientX, y: e.clientY, entry: null, source: 'context' })
        }}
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
        {slowLoading && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-20 h-[2px] bg-brand/35 arc-shimmer-track"
          />
        )}
        {isBottom && (
          <div
            style={{
              gridTemplateColumns:
                'var(--sftp-bottom-cols, minmax(160px, 1fr) 76px 124px 64px 88px)'
            }}
            className="sticky top-0 z-10 grid h-8 min-w-[520px] items-center gap-2 border-b border-line-subtle bg-surface-1 px-3"
          >
            <div className="relative flex min-w-0 items-center justify-center">
              {renderSortHeader('name', '文件名', 'center')}
              <span
                title="拖拽调整列宽"
                onMouseDown={(e) => startBottomColResize(0, e)}
                className="absolute top-0 -right-1 bottom-0 w-1.5 cursor-col-resize hover:bg-brand/40"
              />
            </div>
            <div className="relative flex min-w-0 items-center justify-center">
              {renderSortHeader('size', '大小', 'center')}
              <span
                title="拖拽调整列宽"
                onMouseDown={(e) => startBottomColResize(1, e)}
                className="absolute top-0 -right-1 bottom-0 w-1.5 cursor-col-resize hover:bg-brand/40"
              />
            </div>
            <div className="relative flex min-w-0 items-center justify-center">
              {renderSortHeader('modTime', '修改时间', 'center')}
              <span
                title="拖拽调整列宽"
                onMouseDown={(e) => startBottomColResize(2, e)}
                className="absolute top-0 -right-1 bottom-0 w-1.5 cursor-col-resize hover:bg-brand/40"
              />
            </div>
            <div className="relative flex min-w-0 items-center justify-center">
              {renderSortHeader('perm', '权限', 'center')}
              <span
                title="拖拽调整列宽"
                onMouseDown={(e) => startBottomColResize(3, e)}
                className="absolute top-0 -right-1 bottom-0 w-1.5 cursor-col-resize hover:bg-brand/40"
              />
            </div>
            <span className="sticky right-0 whitespace-nowrap bg-surface-1 text-center text-xs font-medium text-muted-foreground">
              操作
            </span>
          </div>
        )}

        {!isAtRootDir && !deferredFilter.trim() && isBottom && (
          <div
            role="button"
            tabIndex={0}
            title={`上级目录 (${parentDir(currentDir)})`}
            style={{
              height: 'var(--sftp-row-height)',
              gridTemplateColumns:
                'var(--sftp-bottom-cols, minmax(160px, 1fr) 76px 124px 64px 88px)'
            }}
            onClick={() =>
              void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
            }
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
              }
            }}
            className="mx-1.5 mt-1 grid min-w-[520px] cursor-pointer items-center gap-2 rounded-md px-2 text-base text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <CornerLeftUp className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="font-mono text-sm font-medium">..</span>
            </div>
            <span className="pr-2 text-right font-mono text-xs text-subtle-foreground tabular-nums">--</span>
            <span className="pl-1 text-left font-mono text-xs text-subtle-foreground tabular-nums">--</span>
            <span className="text-center font-mono text-xs text-subtle-foreground tabular-nums">--</span>
            <span />
          </div>
        )}

        {displayRows.length === 0 ? (
          <div className="flex h-full min-h-20 items-center justify-center text-sm text-muted-foreground">
            {isInitialEmptyLoading
              ? '读取目录中...'
              : deferredFilter.trim()
                ? '无匹配文件'
                : hasCurrentDirCache
                  ? '空目录'
                  : '读取目录中...'}
          </div>
        ) : (
          <div
            key={renderedDir}
            className={cn(
              'arc-dir-swap',
              isBottom && 'min-w-[520px]',
              slowLoading && 'opacity-70 transition-opacity duration-150'
            )}
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative'
            }}
          >
            {virtualItems.map((vRow) => {
              const row = displayRows[vRow.index]
              if (!row) return null
              if (row.kind !== 'entry') {
                return (
                  <SftpTreePlaceholderRow
                    key={row.key}
                    kind={row.kind}
                    depth={row.depth}
                    startY={vRow.start}
                    isMobile={isMobile}
                  />
                )
              }
              const { entry, depth, expanded, isLoadingChildren } = row
              return (
                <SftpEntryRow
                  key={row.key}
                  sessionId={sessionId}
                  entry={entry}
                  depth={depth}
                  expanded={expanded}
                  isLoadingChildren={isLoadingChildren}
                  startY={vRow.start}
                  isBottom={isBottom}
                  isMobile={isMobile}
                  effectiveViewMode={effectiveViewMode}
                  isSelected={selectedPaths.has(entry.path)}
                  isEditingActive={activeEditorPath === entry.path}
                  isHighlighted={highlightedPath === entry.path}
                  isDropHovered={entry.isDir && dropHoverDir === entry.path}
                  onDragMode={setDragMode}
                  onDragOverFlag={setDragOver}
                  onDropHoverDir={setDropHoverDir}
                  onPaneDrop={handleRowPaneDrop}
                  onClick={handleRowClick}
                  onDoubleClick={handleRowDoubleClick}
                  onContextMenu={handleRowContextMenu}
                  onToggleExpand={handleRowToggleExpand}
                  onCdTerminal={cdInTerminal}
                  onCopyPath={handleRowCopyPath}
                  onOpenEditor={handleRowOpenEditor}
                  onDownload={handleRowDownload}
                  onOpenContextMenuAtButton={handleRowOpenMenuAtButton}
                  isMenuOpen={contextMenu?.entry?.path === entry.path}
                  onHoverContextMenuEnter={handleHoverSftpMenuEnter}
                  onHoverContextMenuLeave={handleHoverSftpMenuLeave}
                  onClickContextMenuAtButton={handleClickSftpMenu}
                  onHoverPrefetchDir={handleHoverPrefetchDir}
                />
              )
            })}
          </div>
        )}
      </div>

      <TransferFooter
        sessionId={sessionId}
        onOpenManager={() => setTransferManagerOpen(true)}
        onLocateDir={handleLocateTransferDir}
      />

      <SftpContextMenu
        menu={contextMenu}
        currentDir={currentDir}
        selectedEntries={selectedEntries}
        selectedPaths={selectedPaths}
        relayAction={relayAction}
        detectedEditors={detectedEditors}
        onClose={closeSftpContextMenu}
        onMenuPointerEnter={handleSftpMenuPointerEnter}
        onMenuPointerLeave={handleSftpMenuPointerLeave}
        onOpenFile={(target) => {
          if (isLocalSessionRef.current) {
            toast.info(
              isZhRef.current
                ? '本地/WSL 文件请直接在终端中查看或拖拽路径至终端'
                : 'Open local/WSL files in terminal or drag path to insert'
            )
            return
          }
          useUiStore.getState().openFileEditor(sessionId, target.path, target.name, { preview: false })
        }}
        onOpenLargeFile={(target) =>
          void openEntry(target, { preview: false, viewerMode: 'large' })
        }
        onOpenDir={(dirPath) =>
          void navigateTo(dirPath, { scrollTop: true, userInitiated: true })
        }
        onOpenExternal={(target) => setOpenerTarget(target)}
        onOpenInIDE={(remotePath, editorId, isDir) =>
          void handleOpenInLocalIDE(remotePath, editorId, isDir)
        }
        onDownload={(entries) => void triggerDownloadEntries(entries)}
        onPackedDownload={(entries) => void handlePackedDownloadEntries(entries)}
        onCopyPaths={copyPaths}
        onRename={(target) => openPrompt('rename', target)}
        onDuplicate={(target) => void handleDuplicateEntry(target)}
        onMoveTo={(target) => openPrompt('move', target)}
        onPasteUpload={(dirPath) => void handlePasteClipboardUpload(dirPath)}
        onTailFile={(filePath) => {
          const escaped = `'${filePath.replace(/'/g, `'\\''`)}'`
          sendToActiveTerminal(`tail -f ${escaped}\r`, true)
        }}
        onExtract={(target) => void handleExtractArchive(target)}
        onUploadFile={(dirPath) => void triggerUpload(dirPath)}
        onUploadDir={(dirPath) => void triggerUploadDirectory(dirPath)}
        onNewFile={(targetDirEntry) => openPrompt('mkfile', targetDirEntry)}
        onNewDir={(targetDirEntry) => openPrompt('mkdir', targetDirEntry)}
        onCdTerminal={cdInTerminal}
        onInsertPath={(p) => {
          const curWsl = wslInfoRef.current
          if (curWsl.isWsl) {
            void convertWslDropPathBridge(p, curWsl.distro).then((converted) => {
              sendToActiveTerminal(`${quoteShellPath(converted)} `, false, '已插入路径')
            })
            return
          }
          sendToActiveTerminal(`${quoteShellPath(p)} `, false, '已插入路径')
        }}
        onChmod={(entries) => setChmodTargets(entries)}
        onCompress={openCompressPrompt}
        onRefresh={() => void loadDir(currentDir, { silent: true, force: true })}
        onDelete={(entries) => setDeleteTargets(entries)}
      />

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
            ? '新建目录'
            : promptMode === 'mkfile'
              ? '新建文件'
              : promptMode === 'compress'
                ? '远程压缩（支持 .tar.gz / .zip）'
                : promptMode === 'move'
                  ? `移动「${promptTarget?.name || ''}」至目标目录`
                  : '重命名'
        }
        placeholder={
          promptMode === 'compress'
            ? 'backup.tar.gz 或 backup.zip'
            : promptMode === 'move'
              ? '/opt/target-dir'
              : undefined
        }
        confirmText={
          promptMode === 'compress' ? '开始压缩' : promptMode === 'move' ? '移动' : '确定'
        }
        loading={promptBusy}
        value={promptValue}
        onValueChange={setPromptValue}
        onSubmit={submitPrompt}
      />

      <FileOpenerDialog
        open={openerTarget !== null}
        onOpenChange={(open) => {
          if (!open) setOpenerTarget(null)
        }}
        sessionId={sessionId}
        entry={openerTarget}
        onOpenBuiltin={(target) => {
          if (isLocalSessionRef.current) {
            toast.info(
              isZhRef.current
                ? '本地/WSL 文件请直接在终端中查看或拖拽路径至终端'
                : 'Open local/WSL files in terminal or drag path to insert'
            )
            return
          }
          useUiStore.getState().openFileEditor(sessionId, target.path, target.name, { preview: false })
        }}
      />

      <ConfirmDialog
        open={compressOverwriteConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setCompressOverwriteConfirm(null)
        }}
        tone="warning"
        title="覆盖已有归档文件"
        description={`目标归档「${compressOverwriteConfirm?.archiveName || ''}」已存在，是否覆盖？`}
        confirmText="覆盖压缩"
        onConfirm={() => {
          const pending = compressOverwriteConfirm
          setCompressOverwriteConfirm(null)
          if (!pending) return
          void sftpExtApi
            .sftpCompressWithOverwrite(sessionId, pending.paths, pending.archiveName, true)
            .then((archivePath) => {
              toast.success(`已覆盖压缩为 ${archivePath.split('/').pop() || pending.archiveName}`)
              void loadDir(currentDir, { silent: true })
            })
            .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
        }}
      />

      <ChmodDialog
        open={chmodTargets.length > 0}
        onOpenChange={(open) => {
          if (!open) setChmodTargets([])
        }}
        sessionId={sessionId}
        showHidden={showHidden}
        entries={chmodTargets}
        onApplied={() => void loadDir(currentDir, { silent: true })}
      />

      <ConfirmDialog
        open={deleteTargets.length > 0}
        onOpenChange={(open) => {
          if (!open) setDeleteTargets([])
        }}
        tone="danger"
        title={deleteTargets.length > 1 ? `删除 ${deleteTargets.length} 项` : '删除远程文件'}
        description={(() => {
          const isProd = Boolean(hostSummary?.isProduction)
          const hostLabel = session?.hostName || hostSummary?.name || session?.host || ''
          const detailText =
            deleteTargets.length === 1
              ? `删除「${deleteTargets[0].path}」${deleteTargets[0].isDir ? '及全部子项' : ''}后不可恢复。`
              : `删除已选 ${deleteTargets.length} 个条目后不可恢复。`
          if (!isProd) return detailText
          return (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger">
                  生产
                </span>
                <span className="font-mono text-sm font-medium text-foreground">
                  {hostLabel || '生产主机'}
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
        title="覆盖已有文件"
        description={`「${overwriteConfirm?.dstPath}」已存在，是否覆盖？`}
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
