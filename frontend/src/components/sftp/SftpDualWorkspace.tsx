import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { toast } from 'sonner'
import {
  ArrowLeftRight,
  CornerLeftUp,
  Download,
  Edit3,
  Eye,
  EyeOff,
  File,
  Folder,
  FolderPlus,
  HardDrive,
  Home,
  Loader2,
  PackageOpen,
  Plus,
  RefreshCw,
  Search,
  Server,
  Shield,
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
import { formatFileSize, formatModTime, joinRemote } from '@/components/sftp/sftpCache'
import { SftpPane } from '@/components/sftp/SftpPane'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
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
import { useIsMobileViewport } from '@/lib/platform'
import { ARCSSH_REMOTE_DRAG_MIME, type RemoteDragPayload } from '@/lib/remoteDrag'
import { safePairMins } from '@/lib/useResizableDimension'
import { cn } from '@/lib/utils'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { LocalFsEntry } from '@/types/arcssh'

const ARCSSH_LOCAL_DRAG_MIME = 'application/x-arcssh-local-paths'

interface LocalTab {
  id: string
  dir: string
  title: string
}

function localParentDir(p: string): string {
  const clean = p.replace(/[\\/]+$/, '')
  if (!clean) return p
  const sep = clean.includes('\\') ? '\\' : '/'
  const idx = clean.lastIndexOf(sep)
  if (idx < 0) return p
  if (idx === 0) return '/'
  const parent = clean.slice(0, idx)
  // Keep Windows drive root like C:\
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`
  return parent
}

function localBaseName(p: string): string {
  const clean = p.replace(/[\\/]+$/, '')
  if (!clean) return p
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function joinLocal(dir: string, name: string): string {
  const sep = dir.includes('\\') ? '\\' : '/'
  const trimmed = dir.replace(/[\\/]+$/, '')
  if (!trimmed) return name
  return `${trimmed}${sep}${name}`
}

/**
 * Dedicated independent dual-pane SFTP workspace (Local <-> Remote or Remote <-> Remote)
 * with multi-tab support, Windows drive dropdown, bidirectional drag-and-drop, and packed transfer support.
 */
export function SftpDualWorkspace({ visible = true }: { visible?: boolean } = {}) {
  const sessions = useSessionsStore((s) => s.sessions)
  const activeSessionId = useSessionsStore((s) => s.activeSessionId)
  const hosts = useHostsStore((s) => s.hosts)
  const probes = useHostProbesStore((s) => s.probes)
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
  const [localTabs, setLocalTabs] = useState<LocalTab[]>([
    { id: 'local-1', dir: '', title: '本机' }
  ])
  const [activeLocalTabId, setActiveLocalTabId] = useState('local-1')
  const [localRoots, setLocalRoots] = useState<LocalFsEntry[]>([])
  const [localEntries, setLocalEntries] = useState<LocalFsEntry[]>([])
  const [localHasLoaded, setLocalHasLoaded] = useState(false)
  const [localLoading, setLocalLoading] = useState(false)
  const wasVisibleRef = useRef(visible)
  const [localShowHidden, setLocalShowHidden] = useState(false)
  const [localFilter, setLocalFilter] = useState('')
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

  const activeLocalTab = useMemo(
    () => localTabs.find((t) => t.id === activeLocalTabId) ?? localTabs[0],
    [localTabs, activeLocalTabId]
  )
  const currentLocalDir = activeLocalTab?.dir || ''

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
                正在连接 {connectingHost.name || connectingHost.host}…
              </span>
            </span>
          ) : (
            <SelectValue
              placeholder={
                side === 'left' ? '选择左侧远端会话或主机' : '选择右侧远端会话或主机'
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
                      {s.hostName} ({s.host})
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
                      {h.name} ({h.username}@{h.host})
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

  const loadLocalDir = useCallback(
    async (dir: string, hidden = localShowHidden, silent = false) => {
      if (!silent) setLocalLoading(true)
      try {
        let target = dir
        if (!target) {
          target = await sftpExtApi.localFsHomeDir()
        }
        const rows = await sftpExtApi.localFsList(target, hidden)
        setLocalEntries(Array.isArray(rows) ? rows : [])
        setLocalHasLoaded(true)
        if (!silent) setLocalSelected(new Set())
        setLocalTabs((prev) =>
          prev.map((tab) =>
            tab.id === activeLocalTabId
              ? { ...tab, dir: target, title: localBaseName(target) || target }
              : tab
          )
        )
      } catch (err) {
        if (!silent) toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        if (!silent) setLocalLoading(false)
      }
    },
    [activeLocalTabId, localShowHidden]
  )

  useEffect(() => {
    void sftpExtApi
      .localFsRoots()
      .then((roots) => setLocalRoots(Array.isArray(roots) ? roots : []))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (paneMode === 'local-remote') {
      void loadLocalDir(currentLocalDir, localShowHidden, false)
    }
  }, [paneMode, activeLocalTabId, localShowHidden])

  useEffect(() => {
    const prev = wasVisibleRef.current
    wasVisibleRef.current = visible
    if (visible && !prev) {
      void sftpExtApi
        .localFsRoots()
        .then((roots) => setLocalRoots(Array.isArray(roots) ? roots : []))
        .catch(() => {})
      if (paneMode === 'local-remote' && localHasLoaded) {
        void loadLocalDir(currentLocalDir, localShowHidden, true)
      }
    }
  }, [visible, paneMode, localHasLoaded, currentLocalDir, localShowHidden, loadLocalDir])

  const filteredLocalEntries = useMemo(() => {
    const q = localFilter.trim().toLowerCase()
    if (!q) return localEntries
    return localEntries.filter((item) => item.name.toLowerCase().includes(q))
  }, [localEntries, localFilter])

  const localVirtualizer = useVirtualizer({
    count: filteredLocalEntries.length,
    getScrollElement: () => localScrollRef.current,
    estimateSize: () => 30,
    overscan: 12
  })

  const selectedLocalEntries = useMemo(
    () => filteredLocalEntries.filter((e) => localSelected.has(e.path)),
    [filteredLocalEntries, localSelected]
  )

  const handleUploadSelectedToRight = async (entries: LocalFsEntry[], usePacked = packedEnabled) => {
    if (!rightSessionId) {
      toast.warning('请先在右侧选择一个已连接的服务器会话')
      return
    }
    if (entries.length === 0) return
    try {
      const dirs = entries.filter((e) => e.isDir)
      const files = entries.filter((e) => !e.isDir)
      if (files.length > 0) {
        await backendApi.sftpUploadPaths(
          rightSessionId,
          rightRemoteDir || '/',
          files.map((f) => f.path)
        )
      }
      for (const dir of dirs) {
        await sftpExtApi.sftpUploadDirectoryPath(
          rightSessionId,
          rightRemoteDir || '/',
          dir.path,
          usePacked
        )
      }
      toast.success(`已发起上传 ${entries.length} 项至 ${rightRemoteDir || '/'}`)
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
    if (!currentLocalDir) return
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
      toast.success(`已开始下载 ${payload.name} 至 ${currentLocalDir}`)
      window.setTimeout(() => void loadLocalDir(currentLocalDir), 800)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDropLocalIntoRightWrapper = async (e: React.DragEvent) => {
    const raw = e.dataTransfer?.getData(ARCSSH_LOCAL_DRAG_MIME)
    if (!raw || !rightSessionId) return
    e.preventDefault()
    e.stopPropagation()
    try {
      const paths = JSON.parse(raw) as string[]
      const matched = localEntries.filter((item) => paths.includes(item.path))
      if (matched.length > 0) {
        await handleUploadSelectedToRight(matched)
      }
    } catch {
      // ignore
    }
  }

  const handleAddLocalTab = async () => {
    const id = `local-${Date.now()}`
    const dir = currentLocalDir || (await sftpExtApi.localFsHomeDir().catch(() => ''))
    setLocalTabs((prev) => [...prev, { id, dir, title: localBaseName(dir) || '本机' }])
    setActiveLocalTabId(id)
  }

  const handleCloseLocalTab = (id: string) => {
    if (localTabs.length <= 1) return
    setLocalTabs((prev) => {
      const next = prev.filter((t) => t.id !== id)
      if (activeLocalTabId === id && next[0]) {
        setActiveLocalTabId(next[0].id)
      }
      return next
    })
  }

  const submitLocalPrompt = async () => {
    if (!localPrompt || !localPrompt.value.trim()) return
    const val = localPrompt.value.trim()
    try {
      if (localPrompt.mode === 'mkdir') {
        await sftpExtApi.localFsMkdir(joinLocal(currentLocalDir, val))
      } else if (localPrompt.mode === 'rename' && localPrompt.target) {
        const parent = localParentDir(localPrompt.target.path)
        await sftpExtApi.localFsRename(localPrompt.target.path, joinLocal(parent, val))
      }
      setLocalPrompt(null)
      await loadLocalDir(currentLocalDir)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const confirmDeleteLocal = async () => {
    if (localDeleteTargets.length === 0) return
    const targets = localDeleteTargets
    setLocalDeleteTargets([])
    try {
      await sftpExtApi.localFsDeletePaths(targets.map((t) => t.path))
      toast.success(`已删除 ${targets.length} 项本地文件`)
      await loadLocalDir(currentLocalDir)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleToggleBridgeReadOnly = async () => {
    try {
      const next = !bridgeReadOnly
      await sftpExtApi.sftpSetBridgeReadOnly(next)
      await useHostsStore.getState().updatePrefs({ bridgeReadOnly: next })
      toast.success(next ? 'SSH Bridge 已切换为只读保护模式' : 'SSH Bridge 已允许远端写入')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-surface-1">
      {/* Top workspace bar */}
      <div className="no-scrollbar flex h-10 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-line-subtle bg-surface-2/60 px-3">
        <div className="flex shrink-0 items-center gap-2">
          <span className="shrink-0 whitespace-nowrap text-sm font-semibold text-foreground">
            双栏文件传输
          </span>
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
          <Button
            variant="secondary"
            size="xs"
            aria-pressed={packedEnabled}
            onClick={() =>
              void useHostsStore.getState().updatePrefs({ packedTransferEnabled: !packedEnabled })
            }
            title="目录传输优先使用流式 tar.gz 零落盘直传，不可用自动回退普通 SFTP"
          >
            <PackageOpen className="size-3.5" />
            <span>流式打包：{packedEnabled ? '开' : '关'}</span>
          </Button>
          <Button
            variant="secondary"
            size="xs"
            aria-pressed={bridgeReadOnly}
            onClick={() => void handleToggleBridgeReadOnly()}
            title="保护生产主机：限制本机 IDE 通过 SSH Bridge 仅可执行只读 SFTP"
          >
            <Shield className={cn('size-3.5', bridgeReadOnly && 'text-warning')} />
            <span>IDE 桥只读：{bridgeReadOnly ? '开' : '关'}</span>
          </Button>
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
                  'flex h-full min-h-0 flex-col overflow-hidden bg-surface-1',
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
                    onClick={() => setActiveLocalTabId(tab.id)}
                    className={cn(
                      'group flex h-6 max-w-[150px] shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs transition-colors',
                      tab.id === activeLocalTabId
                        ? 'border border-line-subtle bg-surface-3 font-medium text-foreground shadow-xs'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    <span className="truncate">{tab.title}</span>
                    {localTabs.length > 1 && (
                      <button
                        type="button"
                        title="关闭标签页"
                        aria-label={`关闭 ${tab.title} 标签页`}
                        onClick={(e) => {
                          e.stopPropagation()
                          handleCloseLocalTab(tab.id)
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
                  onClick={() => void handleAddLocalTab()}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                >
                  <Plus className="size-3.5" />
                </button>
              </div>
              {selectedLocalEntries.length > 0 && rightSessionId && (
                <Button
                  size="xs"
                  onClick={() => void handleUploadSelectedToRight(selectedLocalEntries)}
                >
                  <Upload className="size-3.5" />
                  <span>上传选中 ({selectedLocalEntries.length})</span>
                </Button>
              )}
            </div>

            {/* Local toolbar */}
            <div className="flex shrink-0 items-center gap-1 border-b border-line-subtle px-2 py-1.5">
              {localRoots.length > 0 && (
                <Select
                  value={
                    localRoots.find((r) =>
                      currentLocalDir.toLowerCase().startsWith(r.path.toLowerCase())
                    )?.path ?? ''
                  }
                  onValueChange={(val) => void loadLocalDir(val)}
                >
                  <SelectTrigger size="xs" className="h-7 w-auto min-w-[68px] max-w-[140px] shrink-0 font-mono text-xs">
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
                onClick={() => void loadLocalDir(localParentDir(currentLocalDir))}
              >
                <CornerLeftUp className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                title="回到主目录"
                onClick={() => void loadLocalDir('')}
              >
                <Home className="size-3.5" />
              </Button>

              {localPathEditing ? (
                <Input
                  value={localPathDraft}
                  autoFocus
                  onChange={(e) => setLocalPathDraft(e.target.value)}
                  onBlur={() => setLocalPathEditing(false)}
                  onKeyDown={(e) => {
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
                variant="ghost"
                size="icon-xs"
                title="新建本地文件夹"
                onClick={() => setLocalPrompt({ mode: 'mkdir', value: '' })}
              >
                <FolderPlus className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                title={localShowHidden ? '隐藏点文件' : '显示隐藏文件'}
                onClick={() => setLocalShowHidden((v) => !v)}
              >
                {localShowHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                title="刷新本地目录"
                onClick={() => void loadLocalDir(currentLocalDir)}
              >
                <RefreshCw className={cn('size-3.5', localLoading && 'animate-spin')} />
              </Button>
            </div>

            {/* Local filter */}
            <div className="flex shrink-0 items-center gap-1.5 border-b border-line-subtle px-2 py-1">
              <Search className="size-3.5 shrink-0 text-subtle-foreground" />
              <input
                ref={localFilterInputRef}
                value={localFilter}
                onChange={(e) => setLocalFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && localFilter) {
                    e.preventDefault()
                    e.stopPropagation()
                    setLocalFilter('')
                  }
                }}
                placeholder="筛选本机文件"
                className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-subtle-foreground"
              />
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
              {selectedLocalEntries.length === 1 && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title="重命名"
                  aria-label="重命名"
                  onClick={() =>
                    setLocalPrompt({
                      mode: 'rename',
                      target: selectedLocalEntries[0],
                      value: selectedLocalEntries[0].name
                    })
                  }
                >
                  <Edit3 className="size-3.5" />
                </Button>
              )}
              {selectedLocalEntries.length > 0 && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title="删除选中本地项"
                  aria-label="删除选中本地项"
                  onClick={() => setLocalDeleteTargets(selectedLocalEntries)}
                >
                  <Trash2 className="size-3.5 text-danger" />
                </Button>
              )}
            </div>

            {/* Compact local column header */}
            <div className="flex h-7 shrink-0 items-center gap-2 border-b border-line-subtle bg-surface-2/35 px-3.5 text-xs font-medium text-muted-foreground select-none">
              <span className="min-w-0 flex-1 truncate whitespace-nowrap text-center">文件名</span>
              <span className="w-16 shrink-0 whitespace-nowrap text-center">大小</span>
              <span className="hidden w-28 shrink-0 whitespace-nowrap text-center lg:inline">
                修改时间
              </span>
              {rightSessionId && (
                <span className="w-8 shrink-0 whitespace-nowrap text-center">操作</span>
              )}
            </div>

            {/* Local file list */}
            <div ref={localScrollRef} className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1">
              {filteredLocalEntries.length === 0 ? (
                !localHasLoaded || localLoading ? (
                  <div className="flex h-32 items-center justify-center">
                    <Loader2 className="size-4 animate-spin text-muted-foreground" />
                  </div>
                ) : (
                  <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">
                    空目录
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
                        draggable
                        onDragStart={(e) => {
                          const dragPaths = isSel
                            ? Array.from(localSelected)
                            : [entry.path]
                          e.dataTransfer.setData(ARCSSH_LOCAL_DRAG_MIME, JSON.stringify(dragPaths))
                          e.dataTransfer.effectAllowed = 'copy'
                        }}
                        onClick={(e) => {
                          if (e.ctrlKey || e.metaKey) {
                            setLocalSelected((prev) => {
                              const next = new Set(prev)
                              if (next.has(entry.path)) next.delete(entry.path)
                              else next.add(entry.path)
                              return next
                            })
                          } else {
                            setLocalSelected(new Set([entry.path]))
                          }
                        }}
                        onDoubleClick={() => {
                          if (entry.isDir) {
                            void loadLocalDir(entry.path)
                          } else if (rightSessionId) {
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
                          isSel ? 'bg-selected text-foreground' : 'text-foreground hover:bg-hover'
                        )}
                      >
                        {entry.isDir ? (
                          <Folder className="size-4 shrink-0 text-info" />
                        ) : (
                          <File className="size-4 shrink-0 text-muted-foreground" />
                        )}
                        <span title={entry.name} className="min-w-0 flex-1 truncate text-left">
                          {entry.name}
                        </span>
                        <span className="w-16 shrink-0 text-center font-mono text-[11px] text-muted-foreground tabular-nums">
                          {entry.isDir ? '--' : formatFileSize(entry.size)}
                        </span>
                        <span className="hidden w-28 shrink-0 text-center font-mono text-[11px] text-subtle-foreground lg:inline">
                          {formatModTime(entry.modTime)}
                        </span>
                        {rightSessionId && (
                          <div className="inline-flex w-8 shrink-0 items-center justify-center">
                            <button
                              type="button"
                              title="上传到右侧远端目录"
                              aria-label={`上传 ${entry.name} 到右侧远端目录`}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleUploadSelectedToRight([entry])
                              }}
                              className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity hover:bg-surface-2 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                            >
                              <Upload className="size-3" />
                            </button>
                          </div>
                        )}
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
                  <span>正在连接 {leftConnectingHost.name || leftConnectingHost.host}…</span>
                </div>
              ) : leftSessionId ? (
                <SftpPane
                  key={leftSessionId}
                  sessionId={leftSessionId}
                  dockMode="bottom"
                  visible={visible}
                  onDirChange={setLeftRemoteDir}
                  relayAction={
                    rightSessionId && rightSessionId !== leftSessionId
                      ? {
                          label: '直传到右侧主机',
                          contextLabel: '跨机零落盘直传到右侧',
                          onRelay: (entry) => {
                            const dst = joinRemote(rightRemoteDir || '/', entry.name)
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
              onDrop={(e) => void handleDropLocalIntoRightWrapper(e)}
            >
          <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-surface-2/40 px-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Server className="size-3.5 shrink-0 text-brand" />
              {renderRemoteSelector('right')}
            </div>
            {paneMode === 'local-remote' && rightSessionId && currentLocalDir && (
              <Button
                variant="ghost"
                size="xs"
                title="将右侧当前远端目录流式打包下载到左侧本地目录"
                onClick={() => {
                  void sftpExtApi
                    .sftpPackedDownloadPaths(rightSessionId, [rightRemoteDir || '/'], currentLocalDir)
                    .then(() => {
                      toast.success(`已开始流式打包下载至 ${currentLocalDir}`)
                      window.setTimeout(() => void loadLocalDir(currentLocalDir), 800)
                    })
                    .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
                }}
              >
                <Download className="size-3.5" />
                <span>打包下载到左栏</span>
              </Button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-hidden">
            {rightConnectingHost ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-5 animate-spin text-brand" />
                <span>正在连接 {rightConnectingHost.name || rightConnectingHost.host}…</span>
              </div>
            ) : rightSessionId ? (
              <SftpPane
                key={rightSessionId}
                sessionId={rightSessionId}
                dockMode="bottom"
                visible={visible}
                onDirChange={setRightRemoteDir}
                relayAction={
                  paneMode === 'remote-remote' && leftSessionId && leftSessionId !== rightSessionId
                    ? {
                        label: '直传到左侧主机',
                        contextLabel: '跨机零落盘直传到左侧',
                        onRelay: (entry) => {
                          const dst = joinRemote(leftRemoteDir || '/', entry.name)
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
        onOpenChange={(o) => !o && setLocalPrompt(null)}
        title={localPrompt?.mode === 'mkdir' ? '新建本地文件夹' : '重命名本地项'}
        value={localPrompt?.value ?? ''}
        onValueChange={(value) =>
          setLocalPrompt((prev) => (prev ? { ...prev, value } : null))
        }
        onSubmit={submitLocalPrompt}
      />

      <ConfirmDialog
        open={localDeleteTargets.length > 0}
        onOpenChange={(o) => !o && setLocalDeleteTargets([])}
        tone="danger"
        title={`删除 ${localDeleteTargets.length} 项本地文件？`}
        description="本地文件将被永久删除且无法恢复。"
        confirmText="确认删除"
        onConfirm={confirmDeleteLocal}
      />
    </div>
  )
}
