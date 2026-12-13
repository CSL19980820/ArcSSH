import React, {
  type CSSProperties,
  useCallback,
  useDeferredValue,
  useEffect,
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
  Check,
  CornerLeftUp,
  Crosshair,
  Download,
  Eye,
  EyeOff,
  FilePlus,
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
import { backendApi, isWailsRuntime } from '@/api/backend'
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
import { useUiStore } from '@/stores/uiStore'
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
  SftpEntryRow
} from '@/components/sftp/SftpEntryRow'
import {
  createOptimisticEntry,
  getCachedDir,
  getSessionDirMap,
  getSessionNavSnapshot,
  joinRemote,
  makeSftpCacheBucketKey,
  normalizeRemotePath,
  parentDir,
  prefetchDirIfNeeded,
  removeEntriesInBucket,
  renameEntryInBucket,
  runOptimisticDirMutation,
  saveSessionNavSnapshot,
  setCachedDir,
  SFTP_CD_TERMINAL_EVENT,
  SFTP_REFRESH_EVENT,
  SFTP_REVEAL_EVENT,
  subscribeSftpCache,
  upsertEntryInBucket
} from '@/components/sftp/sftpCache'
import { TransferFooter } from '@/components/sftp/TransferFooter'
import { TransferManagerPopover } from '@/components/sftp/TransferManagerPopover'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export type { SftpRelayAction }

const HISTORY_LIMIT = 50
const FOLLOW_CWD_DEBOUNCE_MS = 120
const FOLLOW_PULSE_MS = 500
const REVEAL_DIR_PULSE_MS = 700
const REVEAL_FILE_HIGHLIGHT_MS = 1100
const NON_TEXT_EXT_RE =
  /\.(?:gz|tgz|tar|tar\.gz|tar\.xz|tar\.bz2|zip|xz|bz2|7z|rar|jar|war|ear|deb|rpm|png|jpe?g|gif|webp|bmp|ico|avif|tiff|psd|mp3|wav|flac|ogg|mp4|mkv|avi|mov|webm|pdf|docx?|xlsx?|pptx?|exe|dll|so|dylib|bin|o|a|class|pyc|wasm|db|sqlite3?|woff2?|ttf|otf|eot|iso|img|dmg|apk|ipa)$/i

// 极简内置文本预览判定，不从 InlineFileEditorPane 导入，彻底切断首屏同步拆包依赖
function isLikelyPreviewableTextFile(
  fileName: string,
  sizeBytes: number,
  maxEditFileSizeMB: number
): boolean {
  const maxBytes = Math.max(1, maxEditFileSizeMB || 5) * 1024 * 1024
  return sizeBytes <= maxBytes && !NON_TEXT_EXT_RE.test(fileName.trim())
}

type SortField = 'name' | 'size' | 'modTime' | 'perm'
type SortOrder = 'asc' | 'desc'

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
          className={className}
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
  const session = useSessionsStore((s) => s.sessionById[sessionId])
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
  const [filterOpen, setFilterOpen] = useState(false)
  const [filterText, setFilterText] = useState('')
  const deferredFilter = useDeferredValue(filterText)
  const [loading, setLoading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [dragMode, setDragMode] = useState<'upload' | 'relay'>('upload')
  const [dropHoverDir, setDropHoverDir] = useState<string | null>(null)

  const [followPulse, setFollowPulse] = useState(false)
  const [revealDirPulse, setRevealDirPulse] = useState(false)
  const [highlightedPath, setHighlightedPath] = useState<string | null>(null)
  const followPulseTimerRef = useRef<number | null>(null)
  const revealDirTimerRef = useRef<number | null>(null)
  const highlightTimerRef = useRef<number | null>(null)

  const [followCwd, setFollowCwd] = useState<boolean>(() => hostSummary?.followCwd ?? true)
  const followInitSessionRef = useRef('')

  const [sortField, setSortField] = useState<SortField>('name')
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc')

  // 订阅模块级目录缓存（按 sessionId + showHidden 隔离）
  const [cacheVersion, setCacheVersion] = useState(0)
  const dirCache = useMemo(
    () => getSessionDirMap(sessionId, showHidden),
    [sessionId, showHidden, cacheVersion]
  )
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>(
    () => savedSnapshot?.expandedPaths ?? {}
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
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)

  const scrollParentRef = useRef<HTMLDivElement | null>(null)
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
  const activeLoadsRef = useRef(0)
  const lastFollowedKeyRef = useRef('')
  const loadedKeyRef = useRef('')
  const lastTargetNonceRef = useRef(0)
  const probedHomeSessionRef = useRef('')
  const userNavigatedRef = useRef(false)
  const pendingRevealRef = useRef<SftpRevealDetail | null>(null)
  const pendingScrollFileRef = useRef<string | null>(null)
  const lastRevealHandledRef = useRef<{ sig: string; at: number }>({ sig: '', at: 0 })

  useEffect(() => {
    const activeBucketKey = makeSftpCacheBucketKey(sessionId, showHidden)
    return subscribeSftpCache((changedBucket) => {
      if (changedBucket === activeBucketKey) {
        setCacheVersion((v) => v + 1)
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
      if (followPulseTimerRef.current !== null) window.clearTimeout(followPulseTimerRef.current)
      if (revealDirTimerRef.current !== null) window.clearTimeout(revealDirTimerRef.current)
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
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

  // SWR 加载：缓存命中立即 0ms 渲染，后台静默校验仅在数据真实变化时更新
  const loadDir = useCallback(
    async (
      targetPath: string,
      options?: { hidden?: boolean; silent?: boolean }
    ): Promise<boolean> => {
      if (!isLiveConnected()) return false
      const target = normalizeRemotePath(targetPath)
      const hidden = options?.hidden ?? showHiddenRef.current
      const cacheHit = getCachedDir(sessionId, hidden, target) !== undefined
      const showSpinner = !options?.silent && !cacheHit

      const nextSeq = (loadSeqByPathRef.current.get(target) ?? 0) + 1
      loadSeqByPathRef.current.set(target, nextSeq)
      if (showSpinner) {
        activeLoadsRef.current += 1
        setLoading(true)
      }
      try {
        const entries = await backendApi.sftpList(sessionId, target, hidden)
        if (loadSeqByPathRef.current.get(target) !== nextSeq) return false
        setCachedDir(sessionId, hidden, target, entries ?? [], {
          protectedDir: currentDirRef.current
        })
        return true
      } catch (err) {
        if (showSpinner && isLiveConnected()) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
        return false
      } finally {
        if (showSpinner) {
          activeLoadsRef.current = Math.max(0, activeLoadsRef.current - 1)
          if (activeLoadsRef.current === 0) setLoading(false)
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
    activeLoadsRef.current = 0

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
    setSelectedPaths(new Set())
    anchorPathRef.current = null
    setContextMenu(null)
    setLoading(false)
  }, [sessionId, homeDir, targetDirNav?.path, syncHistoryFlags])

  useEffect(() => {
    if (!isSessionConnected || initialDir?.trim()) return
    if (probedHomeSessionRef.current === sessionId) return
    if (homeDir !== '/') {
      probedHomeSessionRef.current = sessionId
      return
    }
    let cancelled = false
    probedHomeSessionRef.current = sessionId
    void backendApi
      .getShellCwd(sessionId, effectiveShellId || '')
      .then((cwd) => {
        if (cancelled || !cwd) return
        const normalized = normalizeRemotePath(cwd)
        if (!normalized || normalized === '/') return
        setProbedHomeDir(normalized)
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
  }, [isSessionConnected, sessionId, effectiveShellId, initialDir, homeDir, navigateTo, syncHistoryFlags])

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
      const cachedHit = dirCacheRef.current.get(pDir)?.find((item) => item.path === resolved)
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
        if (ok) triggerTimerFlag(revealDirTimerRef, setRevealDirPulse, REVEAL_DIR_PULSE_MS)
        return
      }

      setFilterText('')
      pendingScrollFileRef.current = resolved
      if (currentDirRef.current !== pDir || !dirCacheRef.current.has(pDir)) {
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
          : (followCwd && shellCwdRef.current) || homeDir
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
    followCwd,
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
    const timer = window.setTimeout(() => {
      if (cancelled || !isLiveConnected()) return
      const dirChanged = normalized !== currentDirRef.current
      void navigateTo(normalized, { silent: true, scrollTop: dirChanged }).then((ok) => {
        if (!cancelled && ok) {
          lastFollowedKeyRef.current = followKey
          if (dirChanged) triggerTimerFlag(followPulseTimerRef, setFollowPulse, FOLLOW_PULSE_MS)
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
    sessionId,
    navigateTo,
    isLiveConnected,
    triggerTimerFlag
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
  const effectiveRowHeight = isMobile ? MOBILE_SFTP_ROW_HEIGHT : rowHeight

  const displayRows = useMemo<SftpDisplayRow[]>(() => {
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

    const out: SftpDisplayRow[] = []
    const walk = (parentPath: string, depth: number) => {
      const items = dirCache.get(parentPath)
      if (!items || items.length === 0) return
      for (const item of sortList(items)) {
        if (q && !item.name.toLowerCase().includes(q) && !item.isDir) continue
        const expanded = Boolean(expandedPaths[item.path])
        out.push({ entry: item, depth, expanded })
        if (item.isDir && expanded) walk(item.path, depth + 1)
      }
    }
    walk(currentDir, 0)
    return out
  }, [dirCache, currentDir, expandedPaths, deferredFilter, effectiveViewMode, sortField, sortOrder])

  const entryByPath = useMemo(() => {
    const map = new Map<string, SftpEntry>()
    for (const row of displayRows) map.set(row.entry.path, row.entry)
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
    overscan: 10
  })

  useEffect(() => {
    rowVirtualizer.measure()
  }, [effectiveRowHeight, dockMode, isMobile, rowVirtualizer])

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

  const resolveEntryIfNeeded = useCallback(
    async (entry: SftpEntry): Promise<SftpEntry> => {
      if (!entry.isSymlink || entry.linkTarget || !isLiveConnected()) return entry
      try {
        const resolved = await backendApi.sftpStat(sessionId, entry.path)
        const pDir = parentDir(entry.path)
        const list = dirCacheRef.current.get(pDir)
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

  const toggleTreeExpand = useCallback(
    async (entry: SftpEntry) => {
      if (!isLiveConnected()) return
      const target = await resolveEntryIfNeeded(entry)
      if (!target.isDir) return
      const next = !expandedPathsRef.current[target.path]
      setExpandedPaths((prev) => ({ ...prev, [target.path]: next }))
      if (next) {
        const hidden = showHiddenRef.current
        const cached = getCachedDir(sessionId, hidden, target.path)
        if (cached !== undefined) {
          // 悬停预取或已有缓存：0ms 立即展开，后台静默校验更新
          void loadDir(target.path, { hidden, silent: true })
          return
        }
        const ok = await loadDir(target.path, { hidden })
        if (!ok) {
          setExpandedPaths((prev) => ({ ...prev, [target.path]: false }))
        }
      }
    },
    [resolveEntryIfNeeded, sessionId, isLiveConnected, loadDir]
  )

  const handleHoverPrefetchDir = useCallback(
    (dirPath: string) => {
      if (!isLiveConnected()) return
      void prefetchDirIfNeeded(
        sessionId,
        showHiddenRef.current,
        dirPath,
        (p) => backendApi.sftpList(sessionId, p, showHiddenRef.current),
        currentDirRef.current
      )
    },
    [sessionId, isLiveConnected]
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

  const handleRowClick = useCallback(
    (e: React.MouseEvent, row: SftpDisplayRow) => {
      const path = row.entry.path
      if (e.shiftKey && anchorPathRef.current) {
        const startIdx = displayRows.findIndex((r) => r.entry.path === anchorPathRef.current)
        const endIdx = displayRows.findIndex((r) => r.entry.path === path)
        if (startIdx >= 0 && endIdx >= 0) {
          const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx]
          const next = new Set(e.ctrlKey || e.metaKey ? selectedPaths : [])
          for (let i = lo; i <= hi; i += 1) next.add(displayRows[i].entry.path)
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
      if (effectiveViewMode === 'tree' && row.entry.isDir) {
        void toggleTreeExpand(row.entry)
        return
      }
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

  const openPrompt = useCallback(
    (mode: 'mkdir' | 'mkfile' | 'rename', target: SftpEntry | null) => {
      setPromptMode(mode)
      setPromptTarget(target)
      setCompressTargets([])
      setPromptValue(mode === 'rename' && target ? target.name : '')
      setPromptOpen(true)
    },
    []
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
        setSelectedPaths(new Set(displayRows.map((r) => r.entry.path)))
      } else if (e.key === 'Escape') {
        if (contextMenu) setContextMenu(null)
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
      } else if (e.key === 'Backspace' && currentDir !== '/') {
        e.preventDefault()
        void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
      }
    },
    [
      displayRows,
      contextMenu,
      selectedPaths.size,
      selectedEntries,
      openPrompt,
      openEntry,
      currentDir,
      navigateTo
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

  const syncFromTerminalCwd = useCallback(async () => {
    try {
      const liveCwd = effectiveShellId ? getTerminalCwd(effectiveShellId) : null
      const cwd = liveCwd || (await backendApi.getShellCwd(sessionId, effectiveShellId || ''))
      if (cwd) {
        const normalized = normalizeRemotePath(cwd)
        const ok = await navigateTo(normalized, { scrollTop: true, userInitiated: true })
        if (ok) {
          lastFollowedKeyRef.current = `${effectiveShellId}|${normalized}`
          triggerTimerFlag(followPulseTimerRef, setFollowPulse, FOLLOW_PULSE_MS)
        }
      } else {
        toast.info('未能获取终端当前目录')
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [sessionId, effectiveShellId, navigateTo, triggerTimerFlag])

  const handleExtractArchive = async (entry: SftpEntry) => {
    if (!isLiveConnected()) return
    const toastId = toast.loading(`正在解压 ${entry.name}...`)
    try {
      await backendApi.sftpExtract(sessionId, entry.path)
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
    setPromptBusy(true)
    try {
      if (promptMode === 'mkdir' || promptMode === 'mkfile') {
        const isDir = promptMode === 'mkdir'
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
            isDir
              ? backendApi.sftpMkdir(sessionId, newPath)
              : backendApi.sftpCreateFile(sessionId, newPath)
        )
        void loadDir(baseDir, { hidden, silent: true })
        if (!isDir) {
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
          () => backendApi.sftpRename(sessionId, target.path, newPath)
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
      } else if (promptMode === 'compress' && compressTargets.length > 0) {
        const archivePath = await backendApi.sftpCompress(
          sessionId,
          compressTargets.map((item) => item.path),
          val
        )
        setPromptOpen(false)
        setCompressTargets([])
        toast.success(`已压缩为 ${archivePath.split('/').pop() || val}`)
        await loadDir(currentDir, { silent: true })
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
    const parents = Array.from(new Set(targets.map((t) => parentDir(t.path))))
    setDeleteTargets([])
    setSelectedPaths(new Set())

    try {
      await runOptimisticDirMutation(
        sessionId,
        hidden,
        parents,
        (bucket) => removeEntriesInBucket(bucket, targets.map((t) => t.path)),
        () =>
          targets.length === 1
            ? backendApi.sftpDelete(sessionId, targets[0].path)
            : backendApi.sftpDeletePaths(
                sessionId,
                targets.map((t) => t.path)
              )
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
      window.dispatchEvent(
        new CustomEvent(SFTP_CD_TERMINAL_EVENT, {
          detail: { sessionId, path: normalizeRemotePath(dirPath) }
        })
      )
    },
    [sessionId]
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

  const isBottom = dockMode === 'bottom' && !isMobile
  const iconBtnCls = isMobile ? 'size-8' : ''

  const breadcrumbBar = (
    <SftpBreadcrumbBar
      hostId={hostId}
      hostLegacyBookmarks={hostSummary?.bookmarks}
      currentDir={currentDir}
      homeDir={homeDir}
      isBottom={isBottom}
      visible={visible}
      pulseHighlight={revealDirPulse || followPulse}
      filterOpen={filterOpen}
      hasFilterText={Boolean(filterText)}
      onNavigate={(p) => void navigateTo(p, { scrollTop: true, userInitiated: true })}
      onCdTerminal={cdInTerminal}
      onToggleFilter={() => setFilterOpen((v) => !v)}
    />
  )

  const renderSortHeader = (field: SortField, label: string) => {
    const active = sortField === field
    return (
      <button
        type="button"
        onClick={() => toggleSort(field)}
        className={cn(
          'flex w-full items-center justify-center gap-1 text-sm font-medium transition-colors hover:text-foreground',
          active ? 'text-foreground' : 'text-muted-foreground'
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
    ...(isBottom && !isMobile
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
      disabled: currentDir === '/',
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
      onClick: () => void loadDir(currentDir)
    },
    {
      key: 'hidden',
      tip: showHidden ? '隐藏点文件' : '显示隐藏文件',
      pressed: showHidden,
      icon: showHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />,
      onClick: toggleShowHidden
    }
  ]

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
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line-subtle bg-surface-1 px-2.5">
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

          <div className="flex shrink-0 items-center gap-1.5">
            <div className="relative w-36">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-subtle-foreground" />
              <Input
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="筛选文件名"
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
              <ToolbarIconButton
                tip={followCwd ? '跟随终端目录：已开启' : '跟随终端目录：已关闭'}
                pressed={followCwd}
                icon={<Link2 className="size-3.5" />}
                className={cn(iconBtnCls, followPulse && 'bg-[var(--status-info-bg)] text-info')}
                onClick={() => setFollowCwd((v) => !v)}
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
              <TransferManagerPopover
                sessionId={sessionId}
                open={transferManagerOpen}
                onOpenChange={setTransferManagerOpen}
                onLocateDir={handleLocateTransferDir}
                iconBtnCls={iconBtnCls}
                align="end"
              />
              {onToggleDock && !isMobile && (
                <ToolbarIconButton
                  tip="切换到左侧边栏"
                  icon={<PanelLeft className="size-3.5" />}
                  className={iconBtnCls}
                  onClick={onToggleDock}
                />
              )}
              <ToolbarIconButton
                tip="收起文件栏"
                icon={<X className="size-3" />}
                className={iconBtnCls}
                onClick={closePane}
              />
            </div>
          </div>
        </div>
      ) : (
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

                  <DropdownMenuItem disabled={!historyNav.canBack} onClick={() => goHistory(-1)}>
                    <ArrowLeft />
                    <span>后退目录</span>
                  </DropdownMenuItem>
                  {historyNav.canForward && (
                    <DropdownMenuItem onClick={() => goHistory(1)}>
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
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="筛选文件名"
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
        </div>
      )}

      <div
        ref={scrollParentRef}
        tabIndex={0}
        onKeyDown={handleListKeyDown}
        onContextMenu={(e) => {
          e.preventDefault()
          setContextMenu({ x: e.clientX, y: e.clientY, entry: null })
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

        {currentDir !== '/' && !deferredFilter.trim() && isBottom && (
          <div
            role="button"
            tabIndex={0}
            title={`上级目录 (${parentDir(currentDir)})`}
            style={{ height: 'var(--sftp-row-height)' }}
            onClick={() =>
              void navigateTo(parentDir(currentDir), { scrollTop: true, userInitiated: true })
            }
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
        )}

        {displayRows.length === 0 ? (
          <div className="flex h-full min-h-20 items-center justify-center text-sm text-muted-foreground">
            {loading ? '读取目录中...' : deferredFilter.trim() ? '无匹配文件' : '空目录'}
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
              const { entry } = row
              return (
                <SftpEntryRow
                  key={entry.path}
                  sessionId={sessionId}
                  row={row}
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
                  onPaneDrop={(e, dir) => void handlePaneDrop(e, dir)}
                  onClick={handleRowClick}
                  onDoubleClick={(target) => void openEntry(target, { preview: false })}
                  onContextMenu={handleRowContextMenu}
                  onToggleExpand={(target) => void toggleTreeExpand(target)}
                  onCdTerminal={cdInTerminal}
                  onCopyPath={(p) => copyPaths([p])}
                  onOpenEditor={(target) => void openEntry(target, { preview: false })}
                  onDownload={(target) => void triggerDownloadEntries([target])}
                  onOpenContextMenuAtButton={(rect, target) => {
                    setSelectedPaths(new Set([target.path]))
                    anchorPathRef.current = target.path
                    setContextMenu({ x: rect.right, y: rect.bottom + 2, entry: target })
                  }}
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
        onClose={() => setContextMenu(null)}
        onOpenFile={(target) =>
          useUiStore.getState().openFileEditor(sessionId, target.path, target.name, { preview: false })
        }
        onOpenDir={(dirPath) =>
          void navigateTo(dirPath, { scrollTop: true, userInitiated: true })
        }
        onDownload={(entries) => void triggerDownloadEntries(entries)}
        onCopyPaths={copyPaths}
        onRename={(target) => openPrompt('rename', target)}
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
        onInsertPath={(p) => sendToActiveTerminal(`${quoteShellPath(p)} `, false, '已插入路径')}
        onChmod={(entries) => setChmodTargets(entries)}
        onCompress={openCompressPrompt}
        onRefresh={() => void loadDir(currentDir, { silent: true })}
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
                ? '压缩为 .tar.gz'
                : '重命名'
        }
        placeholder={promptMode === 'compress' ? 'backup.tar.gz' : undefined}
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
