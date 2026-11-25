import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Columns2,
  Copy,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  KeyRound,
  Layers,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  PlayCircle,
  Plus,
  Radar,
  RefreshCw,
  Search,
  Server,
  Settings,
  Star,
  Terminal,
  Trash2
} from 'lucide-react'
import { backendApi } from '@/api/backend'
import { selectFilteredHosts, useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { Group, HostSummary } from '@/types/arcssh'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

const COLUMN_OPTIONS = [
  { key: 'favorite', label: '收藏' },
  { key: 'os', label: '系统' },
  { key: 'latency', label: '延迟' },
  { key: 'name', label: '名称' },
  { key: 'address', label: '地址' },
  { key: 'metrics', label: '信息' },
  { key: 'note', label: '备注' }
]

function maskAddress(host: string, port: number, masked: boolean): string {
  if (!masked) return `${host}:${port}`
  const portStr = String(port)
  const maskedPort = portStr.length > 1 ? `${portStr[0]}***` : portStr
  const parts = host.split('.')
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.***:${maskedPort}`
  }
  if (host.length > 6) {
    return `${host.slice(0, 4)}***:${maskedPort}`
  }
  return `${host}:${maskedPort}`
}

function fmtBytesShort(bytes: number): string {
  if (!bytes || bytes <= 0) return '0G'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)}T`
  if (gb >= 1) return `${Math.round(gb)}G`
  return `${Math.round(bytes / (1024 * 1024))}M`
}

function fmtRateShort(bps: number): string {
  if (!bps || bps <= 0) return '0 B'
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB`
  if (bps >= 1024) return `${(bps / 1024).toFixed(1)} KB`
  return `${Math.round(bps)} B`
}

function osBadge(osHint: string): { label: string; cls: string } {
  const hint = (osHint || '').toLowerCase()
  if (hint.includes('ubuntu')) return { label: 'UB', cls: 'bg-orange-500/12 text-orange-700 dark:text-orange-300 border-orange-500/30' }
  if (hint.includes('rocky')) return { label: 'RK', cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30' }
  if (hint.includes('centos')) return { label: 'CT', cls: 'bg-purple-500/12 text-purple-700 dark:text-purple-300 border-purple-500/30' }
  if (hint.includes('debian')) return { label: 'DB', cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/30' }
  if (hint.includes('alpine')) return { label: 'AL', cls: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/30' }
  return { label: 'LX', cls: 'bg-secondary text-secondary-foreground border-border' }
}

export function HostManagerView() {
  const hostsStore = useHostsStore()
  const services = useServicesStore((s) => s.services)
  const setServiceFilterHostId = useServicesStore((s) => s.setFilterHostId)
  const sessionsStore = useSessionsStore()
  const uiStore = useUiStore()

  const {
    groups,
    hosts,
    prefs,
    loading,
    selectedNav,
    searchQuery,
    searchScope,
    probes,
    setSelectedNav,
    setSearchQuery,
    setSearchScope,
    refreshList,
    saveGroup,
    deleteGroup,
    deleteHost,
    duplicateHost,
    toggleFavorite,
    updatePrefs,
    probeHosts,
    syncProbingLoop
  } = hostsStore

  const filteredHosts = useMemo(
    () => selectFilteredHosts(hostsStore),
    [hosts, selectedNav, searchQuery, searchScope]
  )

  const serviceCountByHost = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const item of services) {
      counts[item.hostId] = (counts[item.hostId] ?? 0) + 1
    }
    return counts
  }, [services])

  const favoriteHosts = useMemo(() => hosts.filter((h) => h.favorite), [hosts])
  const recentHosts = useMemo(
    () =>
      [...hosts]
        .filter((h) => h.lastConnectedAt > 0)
        .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
        .slice(0, 15),
    [hosts]
  )
  const frequentHosts = useMemo(
    () =>
      [...hosts]
        .filter((h) => h.useCount > 0)
        .sort((a, b) => b.useCount - a.useCount)
        .slice(0, 15),
    [hosts]
  )
  const hostsByGroup = useMemo(() => {
    const map: Record<string, HostSummary[]> = {}
    for (const g of groups) map[g.id] = []
    for (const h of hosts) {
      if (h.groupId && map[h.groupId]) map[h.groupId].push(h)
    }
    return map
  }, [groups, hosts])

  const currentNavTitle = useMemo(() => {
    if (selectedNav === 'all') return '全部'
    if (selectedNav === 'favorites') return '收藏'
    if (selectedNav === 'recent') return '最近'
    if (selectedNav === 'frequent') return '常用'
    return groups.find((g) => g.id === selectedNav)?.name ?? '全部'
  }, [selectedNav, groups])

  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({
    recent: true,
    frequent: true
  })
  const [checkedIds, setCheckedIds] = useState<string[]>([])
  const [probingNow, setProbingNow] = useState(false)
  const [connectingId, setConnectingId] = useState<string | null>(null)

  const [groupDialogOpen, setGroupDialogOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<Group | null>(null)
  const [groupNameInput, setGroupNameInput] = useState('')

  const [confirmTarget, setConfirmTarget] = useState<
    | { kind: 'host'; host: HostSummary }
    | { kind: 'group'; group: Group }
    | { kind: 'batch'; ids: string[] }
    | null
  >(null)

  const isColVisible = (key: string) => prefs.visibleColumns.includes(key)
  const activeGroupForCreate =
    selectedNav !== 'all' &&
    selectedNav !== 'favorites' &&
    selectedNav !== 'recent' &&
    selectedNav !== 'frequent'
      ? selectedNav
      : ''

  useEffect(() => {
    hostsStore.initEvents()
    void refreshList()
      .then(() => {
        const ids = selectFilteredHosts(useHostsStore.getState()).map((h) => h.id)
        void probeHosts(ids)
        void syncProbingLoop(ids)
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err))
      })
    return () => {
      void backendApi.stopHostProbing().catch(() => {})
    }
  }, [])

  useEffect(() => {
    const ids = filteredHosts.map((h) => h.id)
    void syncProbingLoop(ids).catch(() => {})
  }, [selectedNav, filteredHosts.length, prefs.showHostMetrics])

  const toggleNode = (key: string) =>
    setExpandedNodes((prev) => ({ ...prev, [key]: !prev[key] }))

  const toggleColumn = (key: string, checked: boolean) => {
    const next = new Set(prefs.visibleColumns)
    if (checked) next.add(key)
    else next.delete(key)
    void updatePrefs({ visibleColumns: Array.from(next) })
  }

  const allChecked =
    filteredHosts.length > 0 && filteredHosts.every((h) => checkedIds.includes(h.id))

  const toggleAllChecked = (checked: boolean) => {
    setCheckedIds(checked ? filteredHosts.map((h) => h.id) : [])
  }

  const toggleRowChecked = (id: string, checked: boolean) => {
    setCheckedIds((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((x) => x !== id)))
  }

  const handleConnect = async (row: HostSummary) => {
    if (connectingId) return
    setConnectingId(row.id)
    try {
      const fullCfg = await backendApi.getHostForEdit(row.id)
      await sessionsStore.connectHost(
        row.id,
        fullCfg.prefs?.openFilesByDefault ?? true,
        fullCfg.prefs?.openMonitorByDefault ?? true
      )
      void refreshList()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConnectingId(null)
    }
  }

  const handleOpenInSplit = async (row: HostSummary) => {
    if (connectingId) return
    setConnectingId(row.id)
    try {
      await sessionsStore.openInRightSplit(row.id)
      void refreshList()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConnectingId(null)
    }
  }

  const handleProbeNow = async () => {
    setProbingNow(true)
    try {
      await probeHosts(filteredHosts.map((h) => h.id))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setProbingNow(false)
    }
  }

  const handleToggleMetrics = async (val: boolean) => {
    await updatePrefs({ showHostMetrics: val })
    const ids = filteredHosts.map((h) => h.id)
    await syncProbingLoop(ids)
    if (val && ids.length > 0) {
      void probeHosts(ids, true)
    }
  }

  const handleCopyAddress = async (row: HostSummary) => {
    await navigator.clipboard.writeText(`${row.host}:${row.port}`)
    toast.success(`已复制 ${row.host}:${row.port}`)
  }

  const handleCopyConnInfo = async (hostId: string, includeSecret: boolean) => {
    try {
      const text = await backendApi.copyConnectionInfo(hostId, includeSecret)
      await navigator.clipboard.writeText(text)
      toast.success(includeSecret ? '已复制连接信息（含密码）' : '已复制连接信息')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDuplicate = async (row: HostSummary) => {
    try {
      await duplicateHost(row.id)
      toast.success(`已创建「${row.name}」的副本`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const submitGroup = async () => {
    const name = groupNameInput.trim()
    if (!name) {
      toast.warning('请输入分组名称')
      return
    }
    try {
      await saveGroup(
        editingGroup
          ? { ...editingGroup, name }
          : { id: '', name, sortOrder: groups.length + 1, createdAt: Date.now() }
      )
      setGroupDialogOpen(false)
      toast.success(editingGroup ? '分组已重命名' : '分组已创建')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const executeConfirm = async () => {
    if (!confirmTarget) return
    try {
      if (confirmTarget.kind === 'host') {
        await deleteHost(confirmTarget.host.id)
        setCheckedIds((prev) => prev.filter((id) => id !== confirmTarget.host.id))
        toast.success('已删除主机连接')
      } else if (confirmTarget.kind === 'group') {
        await deleteGroup(confirmTarget.group.id)
        toast.success('分组已删除')
      } else if (confirmTarget.kind === 'batch') {
        for (const id of confirmTarget.ids) {
          await deleteHost(id)
        }
        setCheckedIds([])
        toast.success(`已删除 ${confirmTarget.ids.length} 台主机`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConfirmTarget(null)
    }
  }

  const renderSidebarHosts = (list: HostSummary[], keyPrefix: string) => (
    <div className="pl-5 space-y-0.5 mt-0.5">
      {list.map((h) => (
        <button
          key={`${keyPrefix}-${h.id}`}
          type="button"
          className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground transition-colors"
          onClick={() => uiStore.openEditHostModal(h.id)}
          onDoubleClick={() => void handleConnect(h)}
        >
          <Terminal className="size-3 shrink-0 opacity-60" />
          <span className="truncate">{h.name}</span>
        </button>
      ))}
    </div>
  )

  return (
    <div className="flex h-full w-full overflow-hidden bg-background">
      {/* Left Group Sidebar */}
      {!prefs.sidebarCollapsed && (
        <aside className="flex h-full w-60 shrink-0 flex-col border-r bg-card/60">
          <div className="flex items-center justify-between gap-1 border-b px-2.5 py-2">
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void updatePrefs({ sidebarCollapsed: true })}
            >
              <PanelLeftClose className="size-3.5" />
              <span>收起</span>
            </Button>

            <div className="flex items-center gap-1">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="secondary"
                    size="icon-xs"
                    onClick={() => void refreshList()}
                  >
                    <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>刷新列表</TooltipContent>
              </Tooltip>

              <Button
                variant="secondary"
                size="xs"
                onClick={() => {
                  setEditingGroup(null)
                  setGroupNameInput('')
                  setGroupDialogOpen(true)
                }}
              >
                <FolderPlus className="size-3.5" />
                <span>分组</span>
              </Button>

              <Button
                variant="outline"
                size="xs"
                className="border-primary/40 text-primary hover:bg-primary/15 hover:text-primary"
                onClick={() => uiStore.openNewHostModal(activeGroupForCreate)}
              >
                <Plus className="size-3.5" />
                <span>SSH</span>
              </Button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5 text-[12.5px]">
            {/* All */}
            <button
              type="button"
              onClick={() => setSelectedNav('all')}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors',
                selectedNav === 'all'
                  ? 'bg-primary/15 text-primary font-medium'
                  : 'text-foreground/85 hover:bg-accent/70'
              )}
            >
              <Layers className="size-3.5 shrink-0" />
              <span>全部</span>
              <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
                ({hosts.length})
              </span>
            </button>

            {/* Favorites */}
            <div>
              <div
                onClick={() => setSelectedNav('favorites')}
                className={cn(
                  'flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 cursor-pointer transition-colors',
                  selectedNav === 'favorites'
                    ? 'bg-primary/15 text-primary font-medium'
                    : 'text-foreground/85 hover:bg-accent/70'
                )}
              >
                <button
                  type="button"
                  className="p-0.5 text-muted-foreground hover:text-foreground"
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleNode('favorites')
                  }}
                >
                  {expandedNodes.favorites ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                </button>
                <Star className="size-3.5 shrink-0" />
                <span>收藏</span>
                <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
                  ({favoriteHosts.length})
                </span>
              </div>
              {expandedNodes.favorites && renderSidebarHosts(favoriteHosts, 'fav')}
            </div>

            {/* Recent */}
            <div>
              <div
                onClick={() => setSelectedNav('recent')}
                className={cn(
                  'flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 cursor-pointer transition-colors',
                  selectedNav === 'recent'
                    ? 'bg-primary/15 text-primary font-medium'
                    : 'text-foreground/85 hover:bg-accent/70'
                )}
              >
                <button
                  type="button"
                  className="p-0.5 text-muted-foreground hover:text-foreground"
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleNode('recent')
                  }}
                >
                  {expandedNodes.recent ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                </button>
                <Clock className="size-3.5 shrink-0" />
                <span>最近</span>
                <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
                  ({recentHosts.length})
                </span>
              </div>
              {expandedNodes.recent && renderSidebarHosts(recentHosts, 'rec')}
            </div>

            {/* Frequent */}
            <div>
              <div
                onClick={() => setSelectedNav('frequent')}
                className={cn(
                  'flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 cursor-pointer transition-colors',
                  selectedNav === 'frequent'
                    ? 'bg-primary/15 text-primary font-medium'
                    : 'text-foreground/85 hover:bg-accent/70'
                )}
              >
                <button
                  type="button"
                  className="p-0.5 text-muted-foreground hover:text-foreground"
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleNode('frequent')
                  }}
                >
                  {expandedNodes.frequent ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                </button>
                <Folder className="size-3.5 shrink-0" />
                <span>常用</span>
                <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
                  ({frequentHosts.length})
                </span>
              </div>
              {expandedNodes.frequent && renderSidebarHosts(frequentHosts, 'freq')}
            </div>

            {/* User Groups */}
            {groups.map((grp) => {
              const members = hostsByGroup[grp.id] ?? []
              const active = selectedNav === grp.id
              return (
                <div key={grp.id}>
                  <div
                    onClick={() => setSelectedNav(grp.id)}
                    className={cn(
                      'group flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 cursor-pointer transition-colors',
                      active
                        ? 'bg-primary/15 text-primary font-medium'
                        : 'text-foreground/85 hover:bg-accent/70'
                    )}
                  >
                    <button
                      type="button"
                      className="p-0.5 text-muted-foreground hover:text-foreground"
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleNode(grp.id)
                      }}
                    >
                      {expandedNodes[grp.id] ? (
                        <ChevronDown className="size-3.5" />
                      ) : (
                        <ChevronRight className="size-3.5" />
                      )}
                    </button>
                    {active ? (
                      <FolderOpen className="size-3.5 shrink-0" />
                    ) : (
                      <Folder className="size-3.5 shrink-0" />
                    )}
                    <span className="truncate">{grp.name}</span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      ({members.length})
                    </span>
                    <div
                      className="ml-auto hidden items-center gap-0.5 group-hover:flex"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        title="重命名"
                        className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                        onClick={() => {
                          setEditingGroup(grp)
                          setGroupNameInput(grp.name)
                          setGroupDialogOpen(true)
                        }}
                      >
                        <Pencil className="size-3" />
                      </button>
                      <button
                        type="button"
                        title="删除分组"
                        className="rounded p-0.5 text-muted-foreground hover:bg-destructive/20 hover:text-destructive"
                        onClick={() => setConfirmTarget({ kind: 'group', group: grp })}
                      >
                        <Trash2 className="size-3" />
                      </button>
                    </div>
                  </div>
                  {expandedNodes[grp.id] && renderSidebarHosts(members, grp.id)}
                </div>
              )
            })}
          </div>
        </aside>
      )}

      {/* Right Host Table Panel */}
      <section className="flex min-w-0 flex-1 flex-col bg-background">
        <header className="flex items-center justify-between gap-3 border-b bg-card/40 px-3.5 py-2">
          <div className="flex items-center gap-2.5 min-w-0">
            {prefs.sidebarCollapsed && (
              <Button
                variant="outline"
                size="icon-sm"
                title="展开分组栏"
                onClick={() => void updatePrefs({ sidebarCollapsed: false })}
              >
                <PanelLeftOpen className="size-4" />
              </Button>
            )}
            <h2 className="text-sm font-semibold tracking-tight text-foreground whitespace-nowrap">
              {currentNavTitle}
            </h2>

            <div className="flex items-center gap-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="ssh root@** / 名称 / IP / 备注"
                  className="h-7 w-60 pl-8 text-xs"
                />
              </div>
              <Select
                value={searchScope}
                onValueChange={(v) => setSearchScope(v as 'current' | 'all')}
              >
                <SelectTrigger size="sm" className="h-7 w-24 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="current">当前组</SelectItem>
                  <SelectItem value="all">全部</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {checkedIds.length > 0 && (
              <div className="flex items-center gap-2 border-l pl-2.5 text-xs">
                <span className="text-muted-foreground tabular-nums">已选 {checkedIds.length}</span>
                <Button
                  variant="destructive"
                  size="xs"
                  onClick={() => setConfirmTarget({ kind: 'batch', ids: checkedIds })}
                >
                  批量删除
                </Button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" size="icon-sm" className="h-7 w-7" onClick={handleProbeNow}>
                  <RefreshCw className={cn('size-3.5', probingNow && 'animate-spin')} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>刷新延迟与状态</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="icon-sm"
                  className="h-7 w-7"
                  onClick={() => void updatePrefs({ privacyMask: !prefs.privacyMask })}
                >
                  {prefs.privacyMask ? (
                    <Eye className="size-3.5" />
                  ) : (
                    <EyeOff className="size-3.5" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {prefs.privacyMask ? '当前隐藏地址尾段（点击显示）' : '当前显示完整地址（点击隐藏）'}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon-sm"
                  className="h-7 w-7"
                  onClick={() => uiStore.openNewHostModal(activeGroupForCreate)}
                >
                  <Plus className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>新建 SSH 连接</TooltipContent>
            </Tooltip>
          </div>
        </header>

        {/* High-Density Host Table */}
        <div className="flex-1 overflow-auto">
          {filteredHosts.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
              <Server className="size-10 opacity-30" />
              <p className="text-sm">暂无主机连接，点击右上角 + 新建 SSH 连接</p>
              <Button size="sm" onClick={() => uiStore.openNewHostModal(activeGroupForCreate)}>
                <Plus className="size-4" />
                新建 SSH 连接
              </Button>
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 border-b bg-card/95 backdrop-blur-xs text-[11.5px] font-medium text-muted-foreground">
                <tr className="h-8">
                  <th className="w-9 px-2.5 text-center">
                    <Checkbox
                      checked={allChecked}
                      onCheckedChange={(v) => toggleAllChecked(Boolean(v))}
                    />
                  </th>
                  {isColVisible('favorite') && <th className="w-8 px-1" />}
                  {isColVisible('os') && <th className="w-12 px-2 text-center">系统</th>}
                  {isColVisible('latency') && (
                    <th className="w-22 px-2">
                      <div className="inline-flex items-center gap-1.5">
                        <span>延迟</span>
                        <button
                          type="button"
                          title="立即测速"
                          className="rounded p-0.5 hover:bg-accent hover:text-foreground"
                          onClick={handleProbeNow}
                        >
                          <RefreshCw className={cn('size-3', probingNow && 'animate-spin')} />
                        </button>
                      </div>
                    </th>
                  )}
                  {isColVisible('name') && <th className="min-w-36 px-2.5">名称</th>}
                  {isColVisible('address') && <th className="min-w-44 px-2.5">地址</th>}
                  {isColVisible('metrics') && (
                    <th className="min-w-68 px-2.5">
                      <div className="inline-flex items-center gap-2">
                        <span>信息</span>
                        <Switch
                          size="sm"
                          checked={prefs.showHostMetrics}
                          onCheckedChange={handleToggleMetrics}
                        />
                      </div>
                    </th>
                  )}
                  {isColVisible('note') && <th className="w-28 px-2.5">备注</th>}
                  <th className="sticky right-0 w-44 bg-card/95 px-2.5">
                    <div className="flex items-center justify-between">
                      <span>操作</span>
                      <Popover>
                        <PopoverTrigger asChild>
                          <button
                            type="button"
                            title="列显示设置"
                            className="rounded p-1 hover:bg-accent hover:text-foreground"
                          >
                            <Settings className="size-3.5" />
                          </button>
                        </PopoverTrigger>
                        <PopoverContent align="end" className="w-36 p-2.5 space-y-1.5">
                          <div className="text-[11px] font-medium text-muted-foreground mb-1">
                            显示列
                          </div>
                          {COLUMN_OPTIONS.map((opt) => (
                            <label
                              key={opt.key}
                              className="flex items-center gap-2 text-xs cursor-pointer py-0.5"
                            >
                              <Checkbox
                                checked={isColVisible(opt.key)}
                                onCheckedChange={(v) => toggleColumn(opt.key, Boolean(v))}
                              />
                              <span>{opt.label}</span>
                            </label>
                          ))}
                        </PopoverContent>
                      </Popover>
                    </div>
                  </th>
                </tr>
              </thead>

              <tbody className="divide-y divide-border/50">
                {filteredHosts.map((row) => {
                  const probe = probes[row.id]
                  const badge = osBadge(probe?.osName || row.osHint)
                  const metrics = probe?.metrics

                  return (
                    <tr
                      key={row.id}
                      onDoubleClick={() => void handleConnect(row)}
                      className="group h-10 cursor-pointer transition-colors hover:bg-accent/45"
                    >
                      <td
                        className="px-2.5 text-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Checkbox
                          checked={checkedIds.includes(row.id)}
                          onCheckedChange={(v) => toggleRowChecked(row.id, Boolean(v))}
                        />
                      </td>

                      {isColVisible('favorite') && (
                        <td
                          className="px-1 text-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => void toggleFavorite(row)}
                            className="rounded p-1 text-muted-foreground hover:text-amber-400"
                            title={row.favorite ? '取消收藏' : '加入收藏'}
                          >
                            <Star
                              className={cn(
                                'size-3.5',
                                row.favorite && 'fill-amber-400 text-amber-400'
                              )}
                            />
                          </button>
                        </td>
                      )}

                      {isColVisible('os') && (
                        <td className="px-2 text-center">
                          <span
                            title={probe?.osName || row.osHint || 'Linux'}
                            className={cn(
                              'inline-flex h-5.5 w-6 items-center justify-center rounded border text-[10px] font-bold',
                              badge.cls
                            )}
                          >
                            {badge.label}
                          </span>
                        </td>
                      )}

                      {isColVisible('latency') && (
                        <td className="px-2 tabular-nums">
                          {!probe ? (
                            <span className="text-muted-foreground">--</span>
                          ) : !probe.reachable ? (
                            <span
                              title={probe.error || '不可达'}
                              className="text-destructive"
                            >
                              离线
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                              <Clock className="size-3" />
                              <span>{probe.latencyMs} ms</span>
                            </span>
                          )}
                        </td>
                      )}

                      {isColVisible('name') && (
                        <td className="px-2.5 font-medium text-foreground max-w-52">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate">{row.name}</span>
                            {(serviceCountByHost[row.id] ?? 0) > 0 && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setServiceFilterHostId(row.id)
                                  sessionsStore.switchToServices()
                                }}
                                title="查看该主机已挂载服务"
                                className="inline-flex shrink-0 items-center gap-0.5 rounded border border-emerald-500/35 bg-emerald-500/12 px-1 py-0.5 text-[10px] font-normal tabular-nums text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20"
                              >
                                <Radar className="size-2.5" />
                                <span>{serviceCountByHost[row.id]}</span>
                              </button>
                            )}
                          </div>
                        </td>
                      )}

                      {isColVisible('address') && (
                        <td className="px-2.5 tabular-nums">
                          <div className="inline-flex items-center gap-1.5">
                            <span
                              className="font-mono text-[11.5px] text-muted-foreground"
                              title={`${row.username}@${row.host}:${row.port}`}
                            >
                              {maskAddress(row.host, row.port, prefs.privacyMask)}
                            </span>
                            <button
                              type="button"
                              title="复制地址"
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleCopyAddress(row)
                              }}
                              className="rounded p-0.5 text-primary/80 hover:text-primary"
                            >
                              <Copy className="size-3" />
                            </button>
                          </div>
                        </td>
                      )}

                      {isColVisible('metrics') && (
                        <td className="px-2.5 py-1 tabular-nums">
                          {!prefs.showHostMetrics ? null : !probe ? (
                            <span className="text-[11px] text-muted-foreground">探测中...</span>
                          ) : !probe.reachable || !metrics ? (
                            <span
                              title={probe.error}
                              className="text-[11px] text-muted-foreground"
                            >
                              {probe.error ? '采集受限' : ''}
                            </span>
                          ) : (
                            <div className="flex flex-col gap-0.5 text-[11px] leading-tight whitespace-nowrap">
                              <div className="flex items-center gap-1.5">
                                <span className="min-w-14 text-muted-foreground">
                                  核心({metrics.cpuCores}C)
                                </span>
                                <span className="h-1.5 w-9 overflow-hidden rounded-full bg-secondary">
                                  <span
                                    className={cn(
                                      'block h-full rounded-full',
                                      metrics.cpuPercent > 80 ? 'bg-destructive' : 'bg-emerald-400'
                                    )}
                                    style={{
                                      width: `${Math.min(100, Math.max(0, metrics.cpuPercent))}%`
                                    }}
                                  />
                                </span>
                                <span className="min-w-9 text-foreground">
                                  {metrics.cpuPercent.toFixed(1)}%
                                </span>
                                <span className="text-muted-foreground ml-1">网速</span>
                                <span className="text-emerald-600 dark:text-emerald-400">
                                  ↑ {fmtRateShort(metrics.netTxBytesPerSec)}
                                </span>
                                <span className="text-sky-600 dark:text-sky-400">
                                  ↓ {fmtRateShort(metrics.netRxBytesPerSec)}
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <span className="min-w-14 text-muted-foreground">
                                  内存({fmtBytesShort(metrics.memTotalBytes)})
                                </span>
                                <span className="h-1.5 w-9 overflow-hidden rounded-full bg-secondary">
                                  <span
                                    className={cn(
                                      'block h-full rounded-full',
                                      metrics.memPercent > 85 ? 'bg-amber-500' : 'bg-sky-500'
                                    )}
                                    style={{
                                      width: `${Math.min(100, Math.max(0, metrics.memPercent))}%`
                                    }}
                                  />
                                </span>
                                <span className="min-w-9 text-foreground">
                                  {metrics.memPercent.toFixed(1)}%
                                </span>
                                <span className="text-muted-foreground ml-1">
                                  磁盘({fmtBytesShort(metrics.diskTotalBytes)})
                                </span>
                                <span className="text-amber-600 dark:text-amber-400">
                                  • {metrics.diskPercent.toFixed(1)}%
                                </span>
                              </div>
                            </div>
                          )}
                        </td>
                      )}

                      {isColVisible('note') && (
                        <td className="px-2.5 text-muted-foreground max-w-32 truncate">
                          {row.note}
                        </td>
                      )}

                      <td
                        className="sticky right-0 bg-background/95 group-hover:bg-accent/45 px-2.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="flex items-center gap-1">
                          <Button
                            size="xs"
                            disabled={connectingId === row.id}
                            onClick={() => void handleConnect(row)}
                          >
                            {connectingId === row.id ? '连接中' : '连接'}
                          </Button>

                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => uiStore.openEditHostModal(row.id)}
                          >
                            编辑
                          </Button>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="xs" className="px-1.5">
                                <span>更多</span>
                                <MoreVertical className="size-3.5" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-56 whitespace-nowrap">
                              <DropdownMenuItem onClick={() => void handleConnect(row)}>
                                <PlayCircle />
                                <span>打开并发会话</span>
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => void handleOpenInSplit(row)}>
                                <Columns2 />
                                <span>在右侧分屏打开</span>
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => void handleDuplicate(row)}>
                                <Copy />
                                <span>创建副本</span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => void handleCopyConnInfo(row.id, true)}
                              >
                                <KeyRound />
                                <span>复制连接信息（含密码）</span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => void handleCopyConnInfo(row.id, false)}
                              >
                                <Server />
                                <span>复制连接信息</span>
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                variant="destructive"
                                onClick={() => setConfirmTarget({ kind: 'host', host: row })}
                              >
                                <Trash2 />
                                <span>删除</span>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* Group Create / Rename Dialog */}
      <Dialog open={groupDialogOpen} onOpenChange={setGroupDialogOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{editingGroup ? '重命名分组' : '新建分组'}</DialogTitle>
          </DialogHeader>
          <Input
            value={groupNameInput}
            onChange={(e) => setGroupNameInput(e.target.value)}
            placeholder="输入分组名称，如：研发二部"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitGroup()
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setGroupDialogOpen(false)}>
              取消
            </Button>
            <Button onClick={() => void submitGroup()}>确定</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation AlertDialog */}
      <AlertDialog
        open={confirmTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmTarget?.kind === 'group'
                ? '删除分组'
                : confirmTarget?.kind === 'batch'
                  ? '批量删除主机'
                  : '删除主机连接'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmTarget?.kind === 'host' &&
                `确定永久删除「${confirmTarget.host.name} (${confirmTarget.host.host}:${confirmTarget.host.port})」吗？`}
              {confirmTarget?.kind === 'group' &&
                `确定删除分组「${confirmTarget.group.name}」吗？组内主机将保留并移至「全部」。`}
              {confirmTarget?.kind === 'batch' &&
                `确定删除选中的 ${confirmTarget.ids.length} 台主机吗？`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void executeConfirm()}>
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
