import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { toast } from 'sonner'
import {
  ArrowLeftRight,
  Check,
  CornerLeftUp,
  Download,
  Edit3,
  FolderPlus,
  HardDrive,
  Home,
  Loader2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Server,
  Shield,
  Sliders,
  Trash2,
  Upload,
  X
} from '@/components/icons'
import {
  Group,
  Panel,
  Separator,
  type Layout
} from 'react-resizable-panels'
import { backendApi } from '@/api/backend'
import { DistroAvatar } from '@/components/host/DistroAvatar'
import { sftpExtApi } from '@/components/sftp/sftpApi'
import { renderEntryIcon } from './SftpEntryRow'
import { FileDeleteList } from './FileDeleteList'
import { useLocalDirectory } from './useLocalDirectory'
import { joinLocal, localBaseName, localListing, localParentDir } from './localFiles'
import { formatFileSize, formatModTime, joinRemote } from '@/components/sftp/sftpCache'
import { ARCSSH_LOCAL_DRAG_MIME, SftpPane } from '@/components/sftp/SftpPane'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { formatHostAddress } from '@/lib/hostAddress'
import { useIsMobileViewport } from '@/lib/platform'
import { ARCSSH_REMOTE_DRAG_MIME, type RemoteDragPayload } from '@/lib/remoteDrag'
import { safePairMins } from '@/lib/useResizableDimension'
import { cn } from '@/lib/utils'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { LocalFsEntry } from '@/types/arcssh'

/**
 * Dedicated independent dual-pane SFTP workspace (Local <-> Remote or Remote <-> Remote)
 * with multi-tab support, Windows drive dropdown, bidirectional drag-and-drop, and packed transfer support.
 */
export function SftpDualWorkspace({ visible = true }: { visible?: boolean } = {}) {
  const sessions = useSessionsStore((s) => s.sessions)
  const activeSessionId = useSessionsStore((s) => s.activeSessionId)
  const hosts = useHostsStore((s) => s.hosts)
  const probes = useHostProbesStore((s) => s.probes)
  const privacyMask = useHostsStore((s) => s.prefs.privacyMask)
  const address = (host: string) => formatHostAddress(host, undefined, privacyMask)
  const hostName = (name: string, host: string) => (name && name !== host ? name : address(host))
  const packedEnabled = useHostsStore((s) => Boolean(s.prefs.packedTransferEnabled))
  const bridgeReadOnly = useHostsStore((s) => Boolean(s.prefs.bridgeReadOnly))
  const isMobile = useIsMobileViewport()
  const dualWrapRef = useRef<HTMLDivElement | null>(null)
  const [dualWidth, setDualWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1200
  )
  const [leftPct, setLeftPct] = useState<number>(() => {
    if (typeof window === 'undefined') return 50
    try {
      const raw = window.localStorage.getItem('arcssh:sftp-dual-split-pct')
      const num = raw ? Number.parseFloat(raw) : NaN
      if (Number.isFinite(num) && num >= 25 && num <= 75) return num
    } catch {
      // 忽略本地存储读取异常
    }
    return 50
  })

  useEffect(() => {
    const el = dualWrapRef.current
    if (!el) return
    const sync = () => {
      if (el.clientWidth > 0) setDualWidth(el.clientWidth)
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const [minLeftPx, minRightPx] = useMemo(
    () => safePairMins(Math.max(320, dualWidth - 12), 260, 260),
    [dualWidth]
  )

  const handleDualLayoutChanged = useCallback((layout: Layout) => {
    const pct = layout['sftp-dual-left']
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return
    const clamped = Math.max(25, Math.min(75, pct))
    setLeftPct(clamped)
    try {
      window.localStorage.setItem('arcssh:sftp-dual-split-pct', String(Math.round(clamped * 10) / 10))
    } catch {
      // 忽略本地存储写入异常
    }
  }, [])

  const connectedSessions = useMemo(
    () => sessions.filter((s) => s.status === 'connected' && !s.isLocal),
    [sessions]
  )
  const connectedHostIds = useMemo(
    () => new Set(connectedSessions.map((s) => s.hostId).filter(Boolean)),
    [connectedSessions]
  )
  const unconnectedHosts = useMemo(
    () => hosts.filter((h) => !connectedHostIds.has(h.id)),
    [hosts, connectedHostIds]
  )

  const [paneMode, setPaneMode] = useState<'local-remote' | 'remote-remote'>('local-remote')
  const [leftSessionId, setLeftSessionId] = useState<string>('')
  const [rightSessionId, setRightSessionId] = useState<string>(() => {
    const active = connectedSessions.find((s) => s.sessionId === activeSessionId)
    return active?.sessionId ?? connectedSessions[0]?.sessionId ?? ''
  })
  const [leftConnectingHostId, setLeftConnectingHostId] = useState<string | null>(null)
  const [rightConnectingHostId, setRightConnectingHostId] = useState<string | null>(null)
  const [rightRemoteDir, setRightRemoteDir] = useState('/')
  const [leftRemoteDir, setLeftRemoteDir] = useState('/')

  // Local multi-tab state
  const local = useLocalDirectory(visible && paneMode === 'local-remote')
  const {
    tabs: localTabs, tab: activeLocalTab, roots: localRoots, dir: currentLocalDir, hidden: localShowHidden,
    setHidden: setLocalShowHidden, loading: localLoading, error: localError, navigate: loadLocalDir,
    refresh: refreshLocalDir
  } = local
  const localReady = Boolean(currentLocalDir && !localError && (!localLoading || local.entries.length))
  const localAnchor = useRef(-1)
  const [localCursor, setLocalCursor] = useState(-1)
  const [localSubmitting, setLocalSubmitting] = useState(false)
  const [localFilter, setLocalFilter] = useState('')
  const [localFilterOpen, setLocalFilterOpen] = useState(false)
  const localFilterButton = useRef<HTMLButtonElement>(null)
  const [localSelected, setLocalSelected] = useState<Set<string>>(() => new Set())
  const [localPathEditing, setLocalPathEditing] = useState(false)
  const [localPathDraft, setLocalPathDraft] = useState('')
  const [localDragOver, setLocalDragOver] = useState(false)

  // Local file dialogs
  const [localPrompt, setLocalPrompt] = useState<{
    mode: 'mkdir' | 'rename'
    target?: LocalFsEntry
    value: string
  } | null>(null)
  const [localDeleteTargets, setLocalDeleteTargets] = useState<LocalFsEntry[]>([])

  const localScrollRef = useRef<HTMLDivElement | null>(null)
  const localFilterInputRef = useRef<HTMLInputElement | null>(null)

  useLayoutEffect(() => {
    setLocalSelected(new Set())
  }, [activeLocalTab, localShowHidden])

  useLayoutEffect(() => {
    setLocalFilter('')
    setLocalFilterOpen(false)
    setLocalPathEditing(false)
  }, [activeLocalTab])

  // Keep selected remote sessions synced with available live sessions.
  useEffect(() => {
    if (connectedSessions.length === 0) {
      if (rightSessionId) setRightSessionId('')
      if (leftSessionId) setLeftSessionId('')
      return
    }
    let resolvedRight = rightSessionId
    if (!connectedSessions.some((s) => s.sessionId === rightSessionId)) {
      const preferred =
        connectedSessions.find((s) => s.sessionId === activeSessionId) ?? connectedSessions[0]
      resolvedRight = preferred.sessionId
      setRightSessionId(resolvedRight)
    }
    const leftInvalid = Boolean(leftSessionId && !connectedSessions.some((s) => s.sessionId === leftSessionId))
    if (leftInvalid) {
      const other = connectedSessions.find((s) => s.sessionId !== resolvedRight)
      setLeftSessionId(other?.sessionId ?? '')
    } else if (paneMode === 'remote-remote' && !leftSessionId) {
      const other = connectedSessions.find((s) => s.sessionId !== resolvedRight)
      if (other) setLeftSessionId(other.sessionId)
    }
  }, [connectedSessions, rightSessionId, leftSessionId, activeSessionId, paneMode])

  const handleSelectRemote = useCallback(
    async (side: 'left' | 'right', rawValue: string) => {
      if (!rawValue || rawValue === '__no_hosts__') return
      const setSideSessionId = side === 'left' ? setLeftSessionId : setRightSessionId
      const setConnectingHostId =
        side === 'left' ? setLeftConnectingHostId : setRightConnectingHostId

      if (rawValue.startsWith('sess:')) {
        setSideSessionId(rawValue.slice(5))
        return
      }
      if (!rawValue.startsWith('host:')) return
      const hostId = rawValue.slice(5)
      const existing = connectedSessions.find((s) => s.hostId === hostId)
      if (existing) {
        setSideSessionId(existing.sessionId)
        return
      }

      setConnectingHostId(hostId)
      try {
        const info = await useSessionsStore.getState().connectHost(hostId, {
          reuseExisting: true,
          immediateNavigate: false,
          stayInCurrentView: true
        })
        setSideSessionId(info.sessionId)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setConnectingHostId((cur) => (cur === hostId ? null : cur))
      }
    },
    [connectedSessions]
  )

  const leftConnectingHost = useMemo(
    () => (leftConnectingHostId ? hosts.find((h) => h.id === leftConnectingHostId) ?? null : null),
    [hosts, leftConnectingHostId]
  )
  const rightConnectingHost = useMemo(
    () =>
      rightConnectingHostId ? hosts.find((h) => h.id === rightConnectingHostId) ?? null : null,
    [hosts, rightConnectingHostId]
  )

  const leftTarget = !leftConnectingHostId && connectedSessions.find(s => s.sessionId === leftSessionId)
  const rightTarget = !rightConnectingHostId && connectedSessions.find(s => s.sessionId === rightSessionId)
  const leftLabel = isMobile ? '上方' : '左侧'
  const rightLabel = isMobile ? '下方' : '右侧'

  const renderRemoteSelector = (side: 'left' | 'right') => {
    const sessionId = side === 'left' ? leftSessionId : rightSessionId
    const connectingHost = side === 'left' ? leftConnectingHost : rightConnectingHost
    const validSessionId =
      sessionId && connectedSessions.some((s) => s.sessionId === sessionId)
        ? `sess:${sessionId}`
        : ''
    return (
      <Select
        value={connectingHost ? '' : validSessionId}
        disabled={Boolean(connectingHost)}
        onValueChange={(val) => void handleSelectRemote(side, val)}
      >
        <SelectTrigger size="xs" className="h-6 min-w-0 flex-1 text-xs">
          {connectingHost ? (
            <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground">
              <Loader2 className="size-3 shrink-0 animate-spin text-brand" />
              <span className="truncate">
                正在连接 {hostName(connectingHost.name, connectingHost.host)}…
              </span>
            </span>
          ) : (
            <SelectValue
              placeholder={
                '选择' + (side === 'left' ? leftLabel : rightLabel) + '远端会话或主机'
              }
            />
          )}
        </SelectTrigger>
        <SelectContent className="max-h-80">
          {connectedSessions.length > 0 && (
            <SelectGroup>
              <SelectLabel>已连接会话</SelectLabel>
              {connectedSessions.map((s) => (
                <SelectItem key={s.sessionId} value={`sess:${s.sessionId}`}>
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <span className="size-1.5 shrink-0 rounded-full bg-success" />
                    <span className="truncate">
                      {hostName(s.hostName, s.host)}
                      {s.hostName && s.hostName !== s.host && ` (${address(s.host)})`}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          )}
          {connectedSessions.length > 0 && unconnectedHosts.length > 0 && <SelectSeparator />}
          {unconnectedHosts.length > 0 && (
            <SelectGroup>
              <SelectLabel>选择主机并连接</SelectLabel>
              {unconnectedHosts.map((h) => (
                <SelectItem key={h.id} value={`host:${h.id}`}>
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <DistroAvatar
                      osName={probes[h.id]?.osName}
                      osHint={h.osHint}
                      hostName={h.name}
                      tags={h.tags}
                      size={16}
                      showTitle={false}
                    />
                    <span className="truncate">
                      {h.name && h.name !== h.host && h.name + ' '}({h.username}@{address(h.host)})
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          )}
          {connectedSessions.length === 0 && unconnectedHosts.length === 0 && (
            <SelectItem value="__no_hosts__" disabled>
              暂无可用主机，请先在主机管理中添加
            </SelectItem>
          )}
        </SelectContent>
      </Select>
    )
  }

  const listing = useMemo(() => localListing(local.entries), [local.entries])
  const filteredLocalEntries = useMemo(() => listing.filter(localFilter), [listing, localFilter])

  useLayoutEffect(() => {
    localAnchor.current = -1
    setLocalCursor(-1)
  }, [filteredLocalEntries])

  useLayoutEffect(() => {
    if (localScrollRef.current) localScrollRef.current.scrollTop = 0
  }, [activeLocalTab, localFilter])

  const localVirtualizer = useVirtualizer({
    count: filteredLocalEntries.length,
    getScrollElement: () => localScrollRef.current,
    estimateSize: () => 30,
    overscan: 12
  })

  const selectedLocalEntries = useMemo(
    () => listing.selected(localSelected, localFilter, localCursor),
    [listing, localFilter, localSelected, localCursor]
  )

  const handleUploadSelectedToRight = async (entries: LocalFsEntry[], targetDir = rightRemoteDir) => {
    if (!rightTarget) {
      toast.warning('请先在' + rightLabel + '选择一个已连接的服务器会话')
      return
    }
    if (entries.length === 0) return
    try {
      const dirs = entries.filter((e) => e.isDir)
      const files = entries.filter((e) => !e.isDir)
      if (files.length > 0) {
        await backendApi.sftpUploadPaths(
          rightSessionId,
          targetDir,
          files.map((f) => f.path)
        )
      }
      for (const dir of dirs) {
        await sftpExtApi.sftpUploadDirectoryPath(
          rightSessionId,
          targetDir,
          dir.path,
          packedEnabled
        )
      }
      toast.success(`已发起上传 ${entries.length} 项至 ${targetDir}`)
      window.dispatchEvent(
        new CustomEvent('arcssh:sftp-refresh', { detail: { sessionId: rightSessionId } })
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDropRemoteIntoLocal = async (e: React.DragEvent) => {
    e.preventDefault()
    setLocalDragOver(false)
    if (!localReady) return
    const raw = e.dataTransfer?.getData(ARCSSH_REMOTE_DRAG_MIME)
    if (!raw) return
    try {
      const payload = JSON.parse(raw) as RemoteDragPayload
      if (!payload?.sessionId || !payload?.path) return
      if (packedEnabled && payload.isDir) {
        await sftpExtApi.sftpPackedDownloadPaths(
          payload.sessionId,
          [payload.path],
          currentLocalDir
        )
      } else {
        await backendApi.sftpDownloadPaths(payload.sessionId, [payload.path], currentLocalDir)
      }
      toast.success(`下载完成 ${payload.name} 至 ${currentLocalDir}`)
      refreshLocalDir()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleLocalDrop = (raw: string, targetDir: string) => {
    let paths: unknown
    try {
      paths = JSON.parse(raw)
    } catch {
      return
    }
    if (!Array.isArray(paths)) return
    const visibleEntries = listing.selected(new Set(paths), localFilter, localCursor)
    if (visibleEntries.length) void handleUploadSelectedToRight(visibleEntries, targetDir)
  }

  const clearSelection = () => {
    localAnchor.current = -1
    setLocalSelected(new Set())
    setLocalCursor(-1)
  }

  const selectLocal = (event: React.MouseEvent | React.KeyboardEvent, index: number) => {
    const entry = filteredLocalEntries[index]
    const additive = event.ctrlKey || event.metaKey
    const anchor = event.shiftKey && localAnchor.current < filteredLocalEntries.length ? localAnchor.current : -1
    setLocalCursor(index)
    if (anchor >= 0) {
      setLocalSelected(prev => {
        const next = new Set(additive ? prev : [])
        for (let i = Math.min(anchor, index); i <= Math.max(anchor, index); i++) {
          next.add(filteredLocalEntries[i].path)
        }
        return next
      })
    } else {
      localAnchor.current = index
      setLocalSelected(prev => {
        const next = new Set(additive ? prev : [])
        if (!next.delete(entry.path)) next.add(entry.path)
        return next
      })
    }
  }

  const renameLocal = () => {
    const target = selectedLocalEntries[0]
    setLocalPrompt({ mode: 'rename', target, value: target.name })
  }

  const handleLocalKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.altKey) return
    const count = filteredLocalEntries.length
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      setLocalSelected(new Set(filteredLocalEntries.map(entry => entry.path)))
    } else if (event.key === 'Escape') {
      clearSelection()
    } else if (event.key === 'F2' && selectedLocalEntries.length === 1) {
      renameLocal()
    } else if (event.key === 'Delete' && selectedLocalEntries.length) {
      setLocalDeleteTargets(selectedLocalEntries)
    } else if (event.key === 'Backspace') {
      loadLocalDir(localParentDir(currentLocalDir))
    } else if (event.key === 'Enter' && selectedLocalEntries.length === 1 && selectedLocalEntries[0].isDir) {
      loadLocalDir(selectedLocalEntries[0].path)
    } else if (count && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
        : Math.max(0, Math.min(count - 1, localCursor + (event.key === 'ArrowUp' ? -1 : 1)))
      selectLocal(event, next)
      localVirtualizer.scrollToIndex(next, { align: 'auto' })
    } else {
      return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  const submitLocalPrompt = async () => {
    if (localSubmitting || !localPrompt || !localPrompt.value.trim()) return
    const val = localPrompt.value.trim()
    setLocalSubmitting(true)
    try {
      if (localPrompt.mode === 'mkdir') {
        await sftpExtApi.localFsMkdir(joinLocal(currentLocalDir, val))
      } else if (localPrompt.mode === 'rename' && localPrompt.target) {
        const parent = localParentDir(localPrompt.target.path)
        await sftpExtApi.localFsRename(localPrompt.target.path, joinLocal(parent, val))
      }
      setLocalPrompt(null)
      setLocalSelected(new Set())
      refreshLocalDir()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLocalSubmitting(false)
    }
  }

  const confirmDeleteLocal = async () => {
    if (localSubmitting || !localDeleteTargets.length) return
    const targets = localDeleteTargets
    setLocalSubmitting(true)
    try {
      await sftpExtApi.localFsDeletePaths(targets.map((t) => t.path))
      toast.success(`已删除 ${targets.length} 项本地文件`)
      setLocalSelected(new Set())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLocalSubmitting(false)
      setLocalDeleteTargets([])
      // 本机逐项删除可能部分成功，按实际目录保留未删项目。
      refreshLocalDir()
    }
  }

  const handleToggleBridgeReadOnly = async () => {
    try {
      const next = !bridgeReadOnly
      await sftpExtApi.sftpSetBridgeReadOnly(next)
      await useHostsStore.getState().updatePrefs({ bridgeReadOnly: next })
      toast.success(next ? '开发工具桥接已设为只读' : '开发工具桥接已允许写入')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-surface-1">
      {/* Top workspace bar */}
      <div className="no-scrollbar flex h-10 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-line-subtle bg-surface-2/60 px-3">
        <div className="flex shrink-0 items-center gap-2">
          {dualWidth >= 560 && (
            <span className="shrink-0 whitespace-nowrap text-sm font-semibold text-foreground">
              双栏文件传输
            </span>
          )}
          <div className="flex shrink-0 items-center rounded-lg border border-line-subtle bg-surface-1 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setPaneMode('local-remote')}
              className={cn(
                'shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition-colors',
                paneMode === 'local-remote'
                  ? 'bg-selected text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              本地 ↔ 远端
            </button>
            <button
              type="button"
              onClick={() => setPaneMode('remote-remote')}
              className={cn(
                'shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition-colors',
                paneMode === 'remote-remote'
                  ? 'bg-selected text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              远端 ↔ 远端
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="xs"
                aria-label="传输设置"
                title={bridgeReadOnly ? '传输设置 · 开发工具桥接只读' : '传输设置'}
              >
                {bridgeReadOnly ? <Shield className="size-3.5 text-warning" /> : <Sliders className="size-3.5" />}
                {dualWidth >= 400 && <span>传输设置</span>}
                {bridgeReadOnly && dualWidth >= 560 && <span className="text-warning">桥接只读</span>}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuCheckboxItem
                checked={packedEnabled}
                onCheckedChange={(enabled) => {
                  void useHostsStore.getState().updatePrefs({ packedTransferEnabled: enabled })
                    .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                }}
              >
                优先打包传输目录
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem checked={bridgeReadOnly} onCheckedChange={handleToggleBridgeReadOnly}>
                开发工具桥接只读
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => useUiStore.getState().toggleGlobalTransferOpen()}
          >
            <ArrowLeftRight className="size-3.5" />
            <span>传输中心</span>
          </Button>
        </div>
      </div>

      {/* Dual columns */}
      <div ref={dualWrapRef} className="min-h-0 flex-1 overflow-hidden">
        {(() => {
          const leftPane =
            paneMode === 'local-remote' ? (
              <div
                className={cn(
                  '@container/local flex h-full min-h-0 flex-col overflow-hidden bg-surface-1',
                  localDragOver && 'ring-2 ring-inset ring-brand/50'
                )}
                onDragOver={(e) => {
                  if (e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)) {
                    e.preventDefault()
                    setLocalDragOver(true)
                  }
                }}
                onDragLeave={() => setLocalDragOver(false)}
                onDrop={(e) => void handleDropRemoteIntoLocal(e)}
              >
            {/* Local tabs */}
            <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line-subtle bg-surface-2/40 px-2">
              <HardDrive className="size-3.5 shrink-0 text-info" />
              <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                {localTabs.map((tab) => (
                  <div
                    key={tab.id}
                    className={cn(
                      'group flex h-6 max-w-[150px] shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs transition-colors',
                      tab === activeLocalTab
                        ? 'border border-line-subtle bg-surface-3 font-medium text-foreground shadow-xs'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    <button
                      type="button"
                      title={tab.dir || local.home}
                      aria-pressed={tab === activeLocalTab}
                      className="truncate rounded-sm focus-visible:ring-1 focus-visible:ring-brand/40"
                      onClick={() => local.setActiveID(tab.id)}
                    >
                      {localBaseName(tab.dir || local.home) || '本机'}
                    </button>
                    {localTabs.length > 1 && (
                      <button
                        type="button"
                        title="关闭标签页"
                        aria-label={`关闭 ${localBaseName(tab.dir || local.home) || '本机'} 标签页`}
                        onClick={(e) => {
                          e.stopPropagation()
                          local.closeTab(tab.id)
                        }}
                        className="rounded-sm opacity-60 hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </div>
                ))}
                <button
                  type="button"
                  title="新建本地标签页"
                  aria-label="新建本地标签页"
                  onClick={local.addTab}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                >
                  <Plus className="size-3.5" />
                </button>
              </div>
              {selectedLocalEntries.length > 0 && (
                <div role="group" aria-label="本机选中操作" className="flex shrink-0 items-center gap-0.5">
                  {rightTarget ? (
                    <Button
                      size="xs"
                      aria-label={`上传选中 (${selectedLocalEntries.length})`}
                      title={`上传到${rightLabel} · ${hostName(rightTarget.hostName, rightTarget.host)} · ${rightRemoteDir}`}
                      onClick={() => void handleUploadSelectedToRight(selectedLocalEntries)}
                    >
                      <Upload className="size-3.5" />
                      <span className="hidden @min-[360px]/local:inline">上传选中</span>
                      <span>({selectedLocalEntries.length})</span>
                    </Button>
                  ) : (
                    <span className="px-1 text-xs text-muted-foreground">已选 {selectedLocalEntries.length} 项</span>
                  )}
                  {selectedLocalEntries.length === 1 && (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="重命名 (F2)"
                      aria-label="重命名"
                      onClick={renameLocal}
                    >
                      <Edit3 className="size-3.5" />
                    </Button>
                  )}
                  <Button
                    variant="destructive-ghost"
                    size="icon-xs"
                    title="删除选中本地项"
                    aria-label="删除选中本地项"
                    onClick={() => setLocalDeleteTargets(selectedLocalEntries)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon-xs" title="取消选中" aria-label="取消选中"
                    onClick={clearSelection}>
                    <X className="size-3.5" />
                  </Button>
                </div>
              )}
            </div>

            {/* Local toolbar */}
            <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line-subtle px-2">
              {localRoots.length > 0 && (
                <Select
                  value={
                    localRoots.find((r) =>
                      currentLocalDir.toLowerCase().startsWith(r.path.toLowerCase())
                    )?.path ?? ''
                  }
                  onValueChange={(val) => void loadLocalDir(val)}
                >
                  <SelectTrigger size="xs" aria-label="本机盘符" className="h-7 w-auto max-w-16 shrink-0 font-mono text-xs @min-[400px]/local:max-w-32">
                    <SelectValue placeholder="盘符" />
                  </SelectTrigger>
                  <SelectContent>
                    {localRoots.map((r) => (
                      <SelectItem key={r.path} value={r.path}>
                        {r.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}

              <Button
                variant="ghost"
                size="icon-xs"
                title="返回上级"
                aria-label="返回上级"
                onClick={() => void loadLocalDir(localParentDir(currentLocalDir))}
              >
                <CornerLeftUp className="size-3.5" />
              </Button>

              {localPathEditing ? (
                <Input
                  value={localPathDraft}
                  autoFocus
                  onChange={(e) => setLocalPathDraft(e.target.value)}
                  onBlur={() => setLocalPathEditing(false)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if (e.key === 'Enter') {
                      setLocalPathEditing(false)
                      if (localPathDraft.trim()) void loadLocalDir(localPathDraft.trim())
                    } else if (e.key === 'Escape') {
                      setLocalPathEditing(false)
                    }
                  }}
                  className="h-7 min-w-0 flex-1 font-mono text-xs"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setLocalPathDraft(currentLocalDir)
                    setLocalPathEditing(true)
                  }}
                  title="点击编辑本地路径"
                  className="flex h-7 min-w-0 flex-1 items-center truncate rounded-md border border-line-subtle bg-surface-2/70 px-2 text-left font-mono text-xs text-foreground hover:border-line"
                >
                  <span className="truncate">{currentLocalDir || '...'}</span>
                </button>
              )}

              <Button
                ref={localFilterButton}
                variant="ghost"
                size="icon-xs"
                title="筛选本机文件"
                aria-label="筛选本机文件"
                aria-expanded={localFilterOpen}
                className={localFilterOpen ? 'bg-selected text-foreground' : undefined}
                onClick={() => {
                  if (localFilterOpen) setLocalFilter('')
                  setLocalFilterOpen(!localFilterOpen)
                }}
              >
                <Search className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                title="刷新本地目录"
                aria-label="刷新本地目录"
                onClick={refreshLocalDir}
              >
                <RefreshCw className={cn('size-3.5', localLoading && 'animate-spin')} />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-xs" title="更多本地文件操作" aria-label="更多本地文件操作">
                    <MoreHorizontal className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-40">
                  <DropdownMenuItem disabled={!localReady} onClick={() => setLocalPrompt({ mode: 'mkdir', value: '' })}>
                    <FolderPlus />
                    新建本地文件夹
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void loadLocalDir('')}>
                    <Home />
                    回到主目录
                  </DropdownMenuItem>
                  <DropdownMenuCheckboxItem checked={localShowHidden} onCheckedChange={setLocalShowHidden}>
                    显示隐藏文件
                  </DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {localFilterOpen && (
              <div className="flex shrink-0 items-center gap-1.5 border-b border-line-subtle px-2 py-1">
                <Search className="size-3.5 shrink-0 text-subtle-foreground" />
                <input
                  ref={localFilterInputRef}
                  autoFocus
                  value={localFilter}
                  onChange={(e) => setLocalFilter(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Escape' || e.nativeEvent.isComposing || e.keyCode === 229) return
                    e.preventDefault()
                    e.stopPropagation()
                    if (localFilter) setLocalFilter('')
                    else {
                      setLocalFilterOpen(false)
                      localFilterButton.current?.focus()
                    }
                  }}
                  aria-label="筛选本机文件"
                  placeholder="筛选本机文件"
                  className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-subtle-foreground"
                />
                {localFilter.trim() && (
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {filteredLocalEntries.length.toLocaleString()} / {local.entries.length.toLocaleString()}
                  </span>
                )}
                {localFilter && (
                  <button
                    type="button"
                    title="清空筛选"
                    aria-label="清空筛选"
                    onClick={() => {
                      setLocalFilter('')
                      localFilterInputRef.current?.focus()
                    }}
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            )}

            {/* Compact local column header */}
            <div className="flex h-7 shrink-0 items-center gap-2 border-b border-line-subtle bg-surface-2/35 px-3.5 text-xs font-medium text-muted-foreground select-none">
              <span className="min-w-0 flex-1 truncate whitespace-nowrap pl-[22px] text-left">文件名</span>
              <span className="w-16 shrink-0 whitespace-nowrap text-center">大小</span>
              <span className="hidden w-28 shrink-0 whitespace-nowrap text-center @min-[440px]/local:inline">
                修改时间
              </span>
              <span aria-hidden="true" className="w-8 shrink-0" />
            </div>

            {/* Local file list */}
            <div
              ref={localScrollRef}
              tabIndex={0}
              role="grid"
              aria-label="本机文件"
              aria-rowcount={filteredLocalEntries.length}
              aria-multiselectable="true"
              onKeyDown={handleLocalKey}
              className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-brand/50"
            >
              {localError ? (
                <div role="alert" className="flex min-h-32 flex-col items-center justify-center gap-2 p-3 text-center">
                  <span className="max-w-full text-xs break-all text-foreground">{localError}</span>
                  <Button variant="secondary" size="xs" onClick={refreshLocalDir}>
                    <RefreshCw className="size-3.5" />
                    重试
                  </Button>
                </div>
              ) : filteredLocalEntries.length === 0 ? (
                localLoading ? (
                  <div className="flex h-32 items-center justify-center">
                    <Loader2 className="size-4 animate-spin text-muted-foreground" />
                  </div>
                ) : (
                  <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">
                    {localFilter.trim() ? '没有匹配的本机文件' : '空目录'}
                  </div>
                )
              ) : (
                <div
                  style={{
                    height: `${localVirtualizer.getTotalSize()}px`,
                    width: '100%',
                    position: 'relative'
                  }}
                >
                  {localVirtualizer.getVirtualItems().map((vRow) => {
                    const entry = filteredLocalEntries[vRow.index]
                    const isSel = localSelected.has(entry.path)
                    return (
                      <div
                        key={entry.path}
                        role="row"
                        aria-rowindex={vRow.index + 1}
                        aria-selected={isSel}
                        data-local-entry={entry.path}
                        draggable
                        onDragStart={(e) => {
                          const dragPaths = isSel
                            ? selectedLocalEntries.map(item => item.path)
                            : [entry.path]
                          e.dataTransfer.setData(ARCSSH_LOCAL_DRAG_MIME, JSON.stringify(dragPaths))
                          e.dataTransfer.effectAllowed = 'copy'
                        }}
                        onClick={(e) => {
                          localScrollRef.current?.focus({ preventScroll: true })
                          selectLocal(e, vRow.index)
                        }}
                        onDoubleClick={() => {
                          if (entry.isDir) {
                            void loadLocalDir(entry.path)
                          } else if (rightTarget) {
                            void handleUploadSelectedToRight([entry])
                          }
                        }}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          height: '30px',
                          transform: `translateY(${vRow.start}px)`
                        }}
                        className={cn(
                          'group flex cursor-pointer items-center gap-2 rounded-md px-2 text-xs select-none',
                          isSel ? 'bg-brand/10 text-foreground' : 'text-foreground hover:bg-hover'
                        )}
                      >
                        {renderEntryIcon(entry)}
                        <span role="gridcell" title={entry.name} className="min-w-0 flex-1 truncate text-left">
                          {entry.name}
                        </span>
                        <span role="gridcell" className="w-16 shrink-0 text-center font-mono text-[11px] text-muted-foreground tabular-nums">
                          {entry.isDir ? '--' : formatFileSize(entry.size)}
                        </span>
                        <span role="gridcell" className="hidden w-28 shrink-0 text-center font-mono text-[11px] text-subtle-foreground @min-[440px]/local:inline">
                          {formatModTime(entry.modTime)}
                        </span>
                        <div className="relative inline-flex w-8 shrink-0 items-center justify-center">
                          {isSel && (
                            <Check aria-hidden="true" className={cn('pointer-events-none absolute size-3.5 text-brand', rightTarget && 'group-hover:hidden group-focus-within:hidden')} />
                          )}
                          {rightTarget && (
                            <button
                              type="button"
                              title={`上传到${rightLabel} · ${hostName(rightTarget.hostName, rightTarget.host)} · ${rightRemoteDir}`}
                              aria-label={`上传 ${entry.name} 到${rightLabel}远端目录`}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleUploadSelectedToRight([entry])
                              }}
                              className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity hover:bg-surface-2 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                            >
                              <Upload className="size-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        ) : (
          /* Left remote pane (Remote <-> Remote mode) */
          <div className="flex h-full min-h-0 flex-col overflow-hidden">
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line-subtle bg-surface-2/40 px-2.5">
              <Server className="size-3.5 shrink-0 text-brand" />
              {renderRemoteSelector('left')}
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              {leftConnectingHost ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-5 animate-spin text-brand" />
                  <span>正在连接 {hostName(leftConnectingHost.name, leftConnectingHost.host)}…</span>
                </div>
              ) : leftSessionId ? (
                <SftpPane
                  key={leftSessionId}
                  sessionId={leftSessionId}
                  dockMode="bottom"
                  dualPane
                  visible={visible}
                  onDirChange={setLeftRemoteDir}
                  relayAction={
                    rightTarget && rightSessionId !== leftSessionId
                      ? {
                          label: `直传到${rightLabel}主机`,
                          destination: `${hostName(rightTarget.hostName, rightTarget.host)} · ${rightRemoteDir}`,
                          contextLabel: `直传到${rightLabel}`,
                          onRelay: (entry) => {
                            const dst = joinRemote(rightRemoteDir, entry.name)
                            void backendApi
                              .sftpRelayTransfer(leftSessionId, entry.path, rightSessionId, dst)
                              .then(() => toast.success(`已发起跨机直传：${entry.name}`))
                              .catch((err) =>
                                toast.error(err instanceof Error ? err.message : String(err))
                              )
                          }
                        }
                      : undefined
                  }
                />
              ) : hosts.length > 0 ? (
                <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                  请在上方选择远端会话或主机
                </div>
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                  <span>暂无已保存主机</span>
                  <Button
                    size="sm"
                    onClick={() => {
                      useUiStore.getState().setActiveView('hosts')
                      useSessionsStore.getState().switchToHosts()
                    }}
                  >
                    前往主机管理
                  </Button>
                </div>
              )}
            </div>
          </div>
        )

          const rightPane = (
            /* RIGHT PANE (Remote session) */
            <div
              className="flex h-full min-h-0 flex-col overflow-hidden"
              onDragOver={(e) => {
                if (e.dataTransfer?.types.includes(ARCSSH_LOCAL_DRAG_MIME)) {
                  e.preventDefault()
                }
              }}
              onDrop={(e) => {
                if (paneMode !== 'local-remote' || !e.dataTransfer.types.includes(ARCSSH_LOCAL_DRAG_MIME)) return
                e.preventDefault()
                e.stopPropagation()
                handleLocalDrop(e.dataTransfer.getData(ARCSSH_LOCAL_DRAG_MIME), rightRemoteDir)
              }}
            >
          <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-surface-2/40 px-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Server className="size-3.5 shrink-0 text-brand" />
              {renderRemoteSelector('right')}
            </div>
            {paneMode === 'local-remote' && rightTarget && currentLocalDir && (
              <Button
                variant="ghost"
                size="xs"
                title={`打包下载 ${rightRemoteDir} 到 ${currentLocalDir}`}
                aria-label="下载整个目录"
                disabled={!localReady}
                onClick={() => {
                  void sftpExtApi
                    .sftpPackedDownloadPaths(rightSessionId, [rightRemoteDir], currentLocalDir)
                    .then(() => {
                      toast.success(`已下载至 ${currentLocalDir}`)
                      refreshLocalDir()
                    })
                    .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                }}
              >
                <Download className="size-3.5" />
                <span>下载整个目录</span>
              </Button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-hidden">
            {rightConnectingHost ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-5 animate-spin text-brand" />
                <span>正在连接 {hostName(rightConnectingHost.name, rightConnectingHost.host)}…</span>
              </div>
            ) : rightSessionId ? (
              <SftpPane
                key={rightSessionId}
                sessionId={rightSessionId}
                dockMode="bottom"
                dualPane
                visible={visible}
                onDirChange={setRightRemoteDir}
                onLocalDrop={paneMode === 'local-remote' ? handleLocalDrop : undefined}
                relayAction={
                  paneMode === 'remote-remote' && leftTarget && leftSessionId !== rightSessionId
                    ? {
                        label: `直传到${leftLabel}主机`,
                        destination: `${hostName(leftTarget.hostName, leftTarget.host)} · ${leftRemoteDir}`,
                        contextLabel: `直传到${leftLabel}`,
                        onRelay: (entry) => {
                          const dst = joinRemote(leftRemoteDir, entry.name)
                          void backendApi
                            .sftpRelayTransfer(rightSessionId, entry.path, leftSessionId, dst)
                            .then(() => toast.success(`已发起跨机直传：${entry.name}`))
                            .catch((err) =>
                              toast.error(err instanceof Error ? err.message : String(err))
                            )
                        }
                      }
                    : undefined
                }
              />
            ) : hosts.length > 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                请在上方选择远端会话或主机
              </div>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                <span>暂无已保存主机</span>
                <Button
                  size="sm"
                  onClick={() => {
                    useUiStore.getState().setActiveView('hosts')
                    useSessionsStore.getState().switchToHosts()
                  }}
                >
                  前往主机管理
                </Button>
              </div>
            )}
          </div>
        </div>
          )

          if (isMobile) {
            return (
              <div className="grid h-full min-h-0 grid-cols-1 divide-y divide-line-subtle">
                {leftPane}
                {rightPane}
              </div>
            )
          }

          return (
            <Group
              orientation="horizontal"
              onLayoutChanged={handleDualLayoutChanged}
              className="h-full w-full"
            >
              <Panel id="sftp-dual-left" defaultSize={`${leftPct}%`} minSize={minLeftPx}>
                {leftPane}
              </Panel>
              <Separator className="arc-split-handle-v" />
              <Panel id="sftp-dual-right" minSize={minRightPx}>
                {rightPane}
              </Panel>
            </Group>
          )
        })()}
      </div>

      <PromptDialog
        open={localPrompt !== null}
        loading={localSubmitting}
        onOpenChange={(o) => !o && !localSubmitting && setLocalPrompt(null)}
        title={localPrompt?.mode === 'mkdir' ? '新建本地文件夹' : '重命名本地项'}
        value={localPrompt?.value ?? ''}
        onValueChange={(value) =>
          setLocalPrompt((prev) => (prev ? { ...prev, value } : null))
        }
        onSubmit={submitLocalPrompt}
      />

      <ConfirmDialog
        open={localDeleteTargets.length > 0}
        loading={localSubmitting}
        onOpenChange={(o) => !o && !localSubmitting && setLocalDeleteTargets([])}
        tone="danger"
        title={`删除 ${localDeleteTargets.length} 个本机项目？`}
        description="选中的文件和目录将永久删除。"
        confirmText="确认删除"
        onConfirm={confirmDeleteLocal}
      >
        <FileDeleteList entries={localDeleteTargets} />
      </ConfirmDialog>
    </div>
  )
}
