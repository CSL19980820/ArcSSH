import {
  memo,
  useCallback,
  useMemo,
  useState,
  type DragEvent
} from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { backendApi } from '@/api/backend'
import {
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Clock,
  Flame,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSync,
  KeyRound,
  Layers,
  Leaf,
  Lock,
  Network,
  Palette,
  PanelLeft,
  PanelLeftOpen,
  Pencil,
  Plus,
  Radar,
  ScrollText,
  Server,
  Settings,
  Star,
  Trash2
} from '@/components/icons'
import { ConfirmDialog, PromptDialog } from '@/components/ui/app-dialog'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useI18n } from '@/lib/i18n'
import { fitAllTerminals } from '@/lib/terminalRegistry'
import { buildEyeCareTogglePatch, resolveEffectiveShellTheme } from '@/lib/themes'
import { useResizableDimension } from '@/lib/useResizableDimension'
import { cn } from '@/lib/utils'
import { buildGroupTree, useHostsStore, type GroupTreeNode } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import { useUiStore, type GlobalActiveView } from '@/stores/uiStore'
import type { Group, HostSummary } from '@/types/arcssh'

export const VAULT_HOST_DRAG_MIME = 'application/x-arcssh-host-ids'
const SIDEBAR_DEFAULT_PX = 212
const SIDEBAR_MIN_PX = 180
const SIDEBAR_MAX_PX = 420

/** 极简轮廓太阳图标，与 Phosphor 线宽一致 */
function SunGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 256 256"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M120,40V16a8,8,0,0,1,16,0V40a8,8,0,0,1-16,0Zm72,88a64,64,0,1,1-64-64A64.07,64.07,0,0,1,192,128Zm-16,0a48,48,0,1,0-48,48A48.05,48.05,0,0,0,176,128ZM58.34,69.66A8,8,0,0,0,69.66,58.34l-16-16A8,8,0,0,0,42.34,53.66Zm0,116.68-16,16a8,8,0,0,0,11.32,11.32l16-16a8,8,0,0,0-11.32-11.32ZM192,72a8,8,0,0,0,5.66-2.34l16-16a8,8,0,0,0-11.32-11.32l-16,16A8,8,0,0,0,192,72Zm5.66,114.34a8,8,0,0,0-11.32,11.32l16,16a8,8,0,0,0,11.32-11.32ZM48,128a8,8,0,0,0-8-8H16a8,8,0,0,0,0,16H40A8,8,0,0,0,48,128Zm80,80a8,8,0,0,0-8,8v24a8,8,0,0,0,16,0V216A8,8,0,0,0,128,208Zm112-88H216a8,8,0,0,0,0,16h24a8,8,0,0,0,0-16Z" />
    </svg>
  )
}

/** 极简轮廓月亮图标，与 Phosphor 线宽一致 */
function MoonGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 256 256"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M233.54,142.23a8,8,0,0,0-8-2,88.08,88.08,0,0,1-109.8-109.8,8,8,0,0,0-10-10,104.84,104.84,0,0,0-52.91,37A104,104,0,0,0,136,224a103.09,103.09,0,0,0,62.52-20.88,104.84,104.84,0,0,0,37-52.91A8,8,0,0,0,233.54,142.23ZM188.9,190.34A88,88,0,0,1,65.66,67.11a89,89,0,0,1,31.4-26A106,106,0,0,0,96,56,104.11,104.11,0,0,0,200,160a106,106,0,0,0,14.92-1.06A89,89,0,0,1,188.9,190.34Z" />
    </svg>
  )
}

/** 共享主机移动分组辅助：被左侧统一导航栏与主机清单页面共同调用 */
export async function moveHostsToGroupShared(
  hostIds: string[],
  targetGroupId: string
): Promise<void> {
  const state = useHostsStore.getState()
  const targets = hostIds
    .map((id) => state.hosts.find((h) => h.id === id))
    .filter((h): h is HostSummary => Boolean(h && h.groupId !== targetGroupId))
  if (targets.length === 0) return

  const targetGroupName =
    targetGroupId === ''
      ? '未分组'
      : state.groups.find((g) => g.id === targetGroupId)?.name ?? '目标分组'

  let moved = 0
  for (const item of targets) {
    try {
      const fullCfg = await backendApi.getHostForEdit(item.id)
      await state.saveHost({ ...fullCfg, groupId: targetGroupId })
      moved += 1
    } catch (err) {
      toast.error(
        `移动「${item.name}」失败：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }
  if (moved > 0) {
    toast.success(
      moved === 1
        ? `已将「${targets[0].name}」归入「${targetGroupName}」`
        : `已将 ${moved} 台主机归入「${targetGroupName}」`
    )
  }
}

/** 仅当开启扩展开关时挂载，保证纯 SSH 模式冷启动零订阅 servicesStore */
const ServicesNavItem = memo(function ServicesNavItem({
  active,
  collapsed,
  label,
  onSelect
}: {
  active: boolean
  collapsed: boolean
  label: string
  onSelect: () => void
}) {
  const count = useServicesStore((s) => s.services.length)
  const btn = (
    <button
      type="button"
      onClick={onSelect}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group relative flex items-center rounded-md text-base transition-[color,background-color,transform] duration-130 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
        collapsed ? 'mx-auto size-9 justify-center' : 'h-8 w-full gap-2.5 px-2.5 text-left',
        active
          ? 'bg-selected font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
          : 'text-muted-foreground hover:bg-hover hover:text-foreground'
      )}
    >
      <Radar
        className={cn(
          'size-4 shrink-0 transition-colors',
          active ? 'text-brand' : 'text-muted-foreground group-hover:text-foreground'
        )}
      />
      {!collapsed && <span className="min-w-0 flex-1 truncate">{label}</span>}
      {!collapsed && count > 0 && (
        <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
          {count}
        </span>
      )}
    </button>
  )

  if (!collapsed) return btn
  return (
    <Tooltip>
      <TooltipTrigger asChild>{btn}</TooltipTrigger>
      <TooltipContent side="right">{count > 0 ? `${label} (${count})` : label}</TooltipContent>
    </Tooltip>
  )
})

const TransferShortcutBtn = memo(function TransferShortcutBtn({
  label,
  side = 'top'
}: {
  label: string
  side?: 'top' | 'right'
}) {
  const open = useUiStore((s) => s.globalTransferOpen)
  const activeCount = useTelemetryStore((s) => {
    let n = 0
    for (const list of Object.values(s.transfersBySession)) {
      for (const item of list) {
        if (item.status === 'running' || item.status === 'paused') n += 1
      }
    }
    return n
  })

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={open}
          onClick={() => useUiStore.getState().toggleGlobalTransferOpen()}
          className={cn(
            'relative inline-flex size-8 items-center justify-center rounded-md transition-[color,background-color,transform] duration-125 ease-[var(--ease-press)] active:scale-95 outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
            open
              ? 'bg-selected text-brand'
              : 'text-muted-foreground hover:bg-hover hover:text-foreground'
          )}
        >
          <ArrowUpDown className={cn('size-4', activeCount > 0 && 'text-brand')} />
          {activeCount > 0 && (
            <span className="absolute top-0.5 right-0.5 inline-flex min-w-3.5 items-center justify-center rounded-full bg-brand px-1 font-mono text-[9px] font-bold leading-3.5 tabular-nums text-brand-foreground">
              {activeCount > 99 ? '99+' : activeCount}
            </span>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side={side}>
        {activeCount > 0 ? `${label} (${activeCount})` : label}
      </TooltipContent>
    </Tooltip>
  )
})

export const VaultNavSidebar = memo(function VaultNavSidebar({
  activeView
}: {
  activeView: GlobalActiveView
}) {
  const { t, isZh } = useI18n()
  const {
    groups,
    hosts,
    prefs,
    selectedNav,
    setSelectedNav,
    saveGroup,
    deleteGroup,
    updatePrefs
  } = useHostsStore(
    useShallow((s) => ({
      groups: s.groups,
      hosts: s.hosts,
      prefs: s.prefs,
      selectedNav: s.selectedNav,
      setSelectedNav: s.setSelectedNav,
      saveGroup: s.saveGroup,
      deleteGroup: s.deleteGroup,
      updatePrefs: s.updatePrefs
    }))
  )

  const { quickThemeOpen, appLockEnabled } = useUiStore(
    useShallow((s) => ({
      quickThemeOpen: s.quickThemeOpen,
      appLockEnabled: s.appLockStatus.enabled
    }))
  )

  const collapsed = Boolean(prefs.sidebarCollapsed)
  const sidebarResize = useResizableDimension({
    axis: 'horizontal',
    edge: 'end',
    value: prefs.vaultSidebarWidth || SIDEBAR_DEFAULT_PX,
    defaultValue: SIDEBAR_DEFAULT_PX,
    min: SIDEBAR_MIN_PX,
    max: (vw) => Math.max(SIDEBAR_MIN_PX, Math.min(SIDEBAR_MAX_PX, vw - 480)),
    storageKey: 'arcssh:vault-sidebar-width',
    label: isZh ? '调整导航栏宽度' : 'Resize navigation sidebar',
    onLiveResize: () => {
      fitAllTerminals()
    },
    onCommit: (next) => {
      void updatePrefs({ vaultSidebarWidth: next })
        .then(() => window.requestAnimationFrame(() => fitAllTerminals()))
        .catch(() => {})
    }
  })

  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null)

  const [groupDialogOpen, setGroupDialogOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<Group | null>(null)
  const [newGroupParent, setNewGroupParent] = useState<Group | null>(null)
  const [groupNameInput, setGroupNameInput] = useState('')
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState<Group | null>(null)

  const navigateGlobalView = useCallback((view: GlobalActiveView) => {
    useUiStore.getState().setActiveView(view)
    if (view === 'hosts') {
      useSessionsStore.getState().switchToHosts()
    } else if (view === 'services') {
      useSessionsStore.getState().switchToServices()
    }
  }, [])

  const groupTree = useMemo(() => buildGroupTree(groups, hosts), [groups, hosts])
  const favoriteCount = useMemo(() => hosts.filter((h) => h.favorite).length, [hosts])
  const recentCount = useMemo(
    () => Math.min(15, hosts.filter((h) => h.lastConnectedAt > 0).length),
    [hosts]
  )
  const frequentCount = useMemo(
    () => Math.min(15, hosts.filter((h) => h.useCount > 0).length),
    [hosts]
  )

  const effectiveTheme = useMemo(
    () =>
      resolveEffectiveShellTheme({
        theme: prefs.theme,
        themeMode: prefs.themeMode,
        darkTheme: prefs.darkTheme,
        lightTheme: prefs.lightTheme,
        eyeCareTheme: prefs.eyeCareTheme
      }),
    [prefs.theme, prefs.themeMode, prefs.darkTheme, prefs.lightTheme, prefs.eyeCareTheme]
  )
  const isEyeCare = prefs.themeMode === 'eye-care' || Boolean(effectiveTheme.eyeCare)
  const isDarkActive = !isEyeCare && effectiveTheme.mode === 'dark'
  const isLightActive = !isEyeCare && effectiveTheme.mode === 'light'

  const switchThemeMode = useCallback(
    (target: 'dark' | 'light' | 'eye-care') => {
      if (target === 'eye-care') {
        if (isEyeCare) return
        void updatePrefs(
          buildEyeCareTogglePatch({
            theme: prefs.theme,
            themeMode: prefs.themeMode,
            darkTheme: prefs.darkTheme,
            lightTheme: prefs.lightTheme,
            eyeCareTheme: prefs.eyeCareTheme
          })
        )
        return
      }
      if (target === 'dark') {
        const nextTheme = prefs.darkTheme?.trim() || 'obsidian'
        void updatePrefs({ themeMode: 'dark', theme: nextTheme })
        return
      }
      const nextTheme = prefs.lightTheme?.trim() || 'paper-light'
      void updatePrefs({ themeMode: 'light', theme: nextTheme })
    },
    [isEyeCare, prefs.theme, prefs.themeMode, prefs.darkTheme, prefs.lightTheme, prefs.eyeCareTheme, updatePrefs]
  )

  const handleGroupDragOver = useCallback((e: DragEvent<HTMLElement>, targetKey: string) => {
    if (!e.dataTransfer.types.includes(VAULT_HOST_DRAG_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverTarget((prev) => (prev === targetKey ? prev : targetKey))
  }, [])

  const handleGroupDrop = useCallback((e: DragEvent<HTMLElement>, targetGroupId: string) => {
    setDragOverTarget(null)
    const raw = e.dataTransfer.getData(VAULT_HOST_DRAG_MIME)
    if (!raw) return
    e.preventDefault()
    try {
      const ids = JSON.parse(raw) as unknown
      if (Array.isArray(ids) && ids.length > 0) {
        void moveHostsToGroupShared(
          ids.filter((x): x is string => typeof x === 'string'),
          targetGroupId
        )
      }
    } catch {
      // 忽略非法拖拽数据
    }
  }, [])

  const openCreateGroupDialog = useCallback((parent: Group | null = null) => {
    setEditingGroup(null)
    setNewGroupParent(parent)
    setGroupNameInput('')
    setGroupDialogOpen(true)
  }, [])

  const openRenameGroupDialog = useCallback((grp: Group) => {
    setEditingGroup(grp)
    setNewGroupParent(null)
    setGroupNameInput(grp.name)
    setGroupDialogOpen(true)
  }, [])

  const submitGroup = async () => {
    const name = groupNameInput.trim()
    if (!name) {
      toast.warning(isZh ? '请填写分组名称' : 'Please enter a group name')
      return
    }
    try {
      await saveGroup(
        editingGroup
          ? { ...editingGroup, name }
          : {
              id: '',
              name,
              parentId: newGroupParent?.id ?? '',
              sortOrder: groups.length + 1,
              createdAt: Date.now()
            }
      )
      if (newGroupParent) {
        setExpandedGroups((prev) => ({ ...prev, [newGroupParent.id]: true }))
      }
      setGroupDialogOpen(false)
      toast.success(editingGroup ? (isZh ? '已重命名分组' : 'Group renamed') : isZh ? '已创建分组' : 'Group created')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const executeDeleteGroup = async () => {
    if (!confirmDeleteGroup) return
    try {
      await deleteGroup(confirmDeleteGroup.id)
      toast.success(isZh ? '已删除分组' : 'Group deleted')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConfirmDeleteGroup(null)
    }
  }

  const primaryModules = [
    {
      id: 'hosts' as const,
      label: isZh ? '主机资产' : 'Hosts',
      icon: Server,
      count: hosts.length
    },
    {
      id: 'sftp-dual' as const,
      label: isZh ? '双栏文件' : 'Dual SFTP',
      icon: FolderSync,
      count: 0
    },
    {
      id: 'tunnels' as const,
      label: isZh ? '端口转发' : 'Tunnels',
      icon: Network,
      count: 0
    },
    {
      id: 'keychain' as const,
      label: isZh ? '钥匙串' : 'Keychain',
      icon: KeyRound,
      count: 0
    },
    {
      id: 'logs' as const,
      label: isZh ? '连接日志' : 'Logs',
      icon: ScrollText,
      count: 0
    }
  ]

  const hostFilterItems = [
    {
      id: 'all',
      label: t('hosts.allHosts'),
      count: hosts.length,
      icon: Layers,
      tone: 'text-info',
      droppable: true
    },
    {
      id: 'favorites',
      label: t('hosts.favorites'),
      count: favoriteCount,
      icon: Star,
      tone: 'text-warning',
      droppable: false
    },
    {
      id: 'recent',
      label: t('hosts.recent'),
      count: recentCount,
      icon: Clock,
      tone: 'text-success',
      droppable: false
    },
    {
      id: 'frequent',
      label: t('hosts.frequent'),
      count: frequentCount,
      icon: Flame,
      tone: 'text-env-orange',
      droppable: false
    }
  ] as const

  const renderGroupNodes = (nodes: GroupTreeNode[]) =>
    nodes.map((node) => {
      const grp = node.group
      const hasChildren = node.children.length > 0
      const expanded = Boolean(expandedGroups[grp.id])
      const active = selectedNav === grp.id
      const isDragOver = dragOverTarget === grp.id

      return (
        <div key={grp.id}>
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div
                role="button"
                tabIndex={0}
                style={{ paddingLeft: `${node.depth * 14 + 8}px` }}
                onClick={() => setSelectedNav(grp.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelectedNav(grp.id)
                  }
                }}
                onDragOver={(e) => handleGroupDragOver(e, grp.id)}
                onDragLeave={() =>
                  setDragOverTarget((prev) => (prev === grp.id ? null : prev))
                }
                onDrop={(e) => handleGroupDrop(e, grp.id)}
                className={cn(
                  'group/grp flex h-7 w-full items-center gap-1.5 rounded-md pr-1.5 text-base cursor-pointer transition-[color,background-color,transform] duration-125 active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  isDragOver
                    ? 'bg-selected text-foreground ring-1 ring-brand/60'
                    : active
                      ? 'bg-selected font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                {hasChildren ? (
                  <button
                    type="button"
                    aria-label={expanded ? '折叠子分组' : '展开子分组'}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-subtle-foreground hover:bg-hover hover:text-foreground"
                    onClick={(e) => {
                      e.stopPropagation()
                      setExpandedGroups((prev) => ({ ...prev, [grp.id]: !prev[grp.id] }))
                    }}
                  >
                    {expanded ? (
                      <ChevronDown className="size-3" />
                    ) : (
                      <ChevronRight className="size-3" />
                    )}
                  </button>
                ) : (
                  <span className="w-1 shrink-0" aria-hidden="true" />
                )}
                {active || expanded ? (
                  <FolderOpen
                    className={cn(
                      'size-3.5 shrink-0 transition-colors',
                      active ? 'text-info' : 'text-info/80'
                    )}
                  />
                ) : (
                  <Folder className="size-3.5 shrink-0 text-info/70 transition-colors group-hover/grp:text-info" />
                )}
                <span className="min-w-0 flex-1 truncate">{grp.name}</span>
                <span className="shrink-0 font-mono text-xs text-subtle-foreground tabular-nums group-hover/grp:hidden">
                  {node.totalHostCount}
                </span>
                <div
                  className="hidden shrink-0 items-center gap-0.5 group-hover/grp:flex"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    title={isZh ? '新建子分组' : 'New subgroup'}
                    aria-label={isZh ? '新建子分组' : 'New subgroup'}
                    className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                    onClick={() => openCreateGroupDialog(grp)}
                  >
                    <FolderPlus className="size-3" />
                  </button>
                  <button
                    type="button"
                    title={isZh ? '重命名分组' : 'Rename group'}
                    aria-label={isZh ? '重命名分组' : 'Rename group'}
                    className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                    onClick={() => openRenameGroupDialog(grp)}
                  >
                    <Pencil className="size-3" />
                  </button>
                  <button
                    type="button"
                    title={isZh ? '删除分组' : 'Delete group'}
                    aria-label={isZh ? '删除分组' : 'Delete group'}
                    className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-[var(--status-danger-bg)] hover:text-danger"
                    onClick={() => setConfirmDeleteGroup(grp)}
                  >
                    <Trash2 className="size-3" />
                  </button>
                </div>
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent className="w-40">
              <ContextMenuItem
                onSelect={() => useUiStore.getState().openNewHostModal(grp.id)}
              >
                <Plus className="size-3.5" />
                <span>{t('hosts.newHost')}</span>
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => openCreateGroupDialog(grp)}>
                <FolderPlus className="size-3.5" />
                <span>{isZh ? '新建子分组' : 'New Subgroup'}</span>
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => openRenameGroupDialog(grp)}>
                <Pencil className="size-3.5" />
                <span>{isZh ? '重命名分组' : 'Rename Group'}</span>
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem
                variant="destructive"
                onSelect={() => setConfirmDeleteGroup(grp)}
              >
                <Trash2 className="size-3.5" />
                <span>{isZh ? '删除分组' : 'Delete Group'}</span>
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
          {hasChildren && expanded && (
            <div className="mt-0.5 space-y-0.5">{renderGroupNodes(node.children)}</div>
          )}
        </div>
      )
    })

  return (
    <>
      <aside
        data-section="vault-sidebar"
        style={{ width: collapsed ? '52px' : `${sidebarResize.size}px` }}
        className={cn(
          'relative flex h-full shrink-0 flex-col bg-surface-1 select-none',
          collapsed && 'border-r border-line-subtle'
        )}
      >
        {/* 顶部栏：展开态显示工作区标题与折叠钮，折叠态仅展示展开钮 */}
        <div
          className={cn(
            'flex h-10 shrink-0 items-center',
            collapsed ? 'justify-center px-1.5' : 'justify-between px-3'
          )}
        >
          {!collapsed && (
            <span className="truncate text-sm font-semibold tracking-[0.01em] text-muted-foreground">
              {isZh ? '资产导航' : 'Workspace'}
            </span>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={
                  collapsed
                    ? isZh
                      ? '展开左侧导航栏'
                      : 'Expand navigation sidebar'
                    : isZh
                      ? '收起左侧导航栏'
                      : 'Collapse navigation sidebar'
                }
                onClick={() => void updatePrefs({ sidebarCollapsed: !collapsed })}
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
              >
                {collapsed ? (
                  <PanelLeftOpen className="size-4" />
                ) : (
                  <PanelLeft className="size-4" />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">
              {collapsed
                ? isZh
                  ? '展开导航栏'
                  : 'Expand sidebar'
                : isZh
                  ? '收起为图标栏'
                  : 'Collapse to rail'}
            </TooltipContent>
          </Tooltip>
        </div>

        {/* 顶部全局资产模块列表 */}
        <nav
          aria-label={isZh ? '全局资产导航' : 'Global workspace navigation'}
          className={cn('shrink-0 space-y-0.5', collapsed ? 'px-1.5' : 'px-2')}
        >
          {primaryModules.map((mod) => {
            const Icon = mod.icon
            const active = activeView === mod.id
            const btn = (
              <button
                key={mod.id}
                type="button"
                onClick={() => navigateGlobalView(mod.id)}
                aria-label={mod.label}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'group relative flex items-center rounded-md text-base transition-[color,background-color,transform] duration-130 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  collapsed
                    ? 'mx-auto size-9 justify-center'
                    : 'h-8 w-full gap-2.5 px-2.5 text-left',
                  active
                    ? 'bg-selected font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
                    : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                <Icon
                  className={cn(
                    'size-4 shrink-0 transition-colors',
                    active ? 'text-brand' : 'text-muted-foreground group-hover:text-foreground'
                  )}
                />
                {!collapsed && <span className="min-w-0 flex-1 truncate">{mod.label}</span>}
                {!collapsed && mod.count > 0 && (
                  <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
                    {mod.count}
                  </span>
                )}
              </button>
            )

            if (!collapsed) return btn
            return (
              <Tooltip key={mod.id}>
                <TooltipTrigger asChild>{btn}</TooltipTrigger>
                <TooltipContent side="right">
                  {mod.count > 0 ? `${mod.label} (${mod.count})` : mod.label}
                </TooltipContent>
              </Tooltip>
            )
          })}

          {prefs.showExtensions && (
            <ServicesNavItem
              active={activeView === 'services'}
              collapsed={collapsed}
              label={isZh ? '服务监控' : 'Services'}
              onSelect={() => navigateGlobalView('services')}
            />
          )}
        </nav>

        {/* 中部上下文区域：仅在主机资产页面展示单层主机分类与分组树 */}
        {!collapsed && activeView === 'hosts' ? (
          <div className="mt-2.5 flex min-h-0 flex-1 flex-col overflow-hidden border-t border-line-subtle pt-2.5">
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
              <div className="space-y-0.5">
                {hostFilterItems.map((item) => {
                  const Icon = item.icon
                  const active = selectedNav === item.id
                  const isDragOver = item.droppable && dragOverTarget === '__ungroup__'
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedNav(item.id)}
                      onDragOver={
                        item.droppable
                          ? (e) => handleGroupDragOver(e, '__ungroup__')
                          : undefined
                      }
                      onDragLeave={
                        item.droppable
                          ? () =>
                              setDragOverTarget((prev) =>
                                prev === '__ungroup__' ? null : prev
                              )
                          : undefined
                      }
                      onDrop={
                        item.droppable ? (e) => handleGroupDrop(e, '') : undefined
                      }
                      className={cn(
                        'group flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-base transition-[color,background-color,transform] duration-125 ease-[var(--ease-press)] active:scale-[0.985] outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                        isDragOver
                          ? 'bg-selected text-foreground ring-1 ring-brand/60'
                          : active
                            ? 'bg-selected font-medium text-foreground'
                            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                      )}
                    >
                      <Icon
                        className={cn(
                          'size-3.5 shrink-0 transition-opacity',
                          item.tone,
                          active ? 'opacity-100' : 'opacity-80 group-hover:opacity-100'
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
                        {item.count}
                      </span>
                    </button>
                  )
                })}
              </div>

              <div className="mx-1.5 my-2.5 h-px bg-line-subtle" aria-hidden="true" />

              <div>
                <div className="group/sec flex h-6 items-center justify-between px-2">
                  <span className="text-xs font-medium tracking-[0.02em] text-subtle-foreground">
                    {isZh ? '分组' : 'Groups'}
                  </span>
                  <button
                    type="button"
                    title={t('hosts.newGroup')}
                    aria-label={t('hosts.newGroup')}
                    onClick={() => openCreateGroupDialog(null)}
                    className="inline-flex size-5 items-center justify-center rounded-sm text-subtle-foreground transition-colors hover:bg-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>
                {groupTree.length > 0 && (
                  <div className="mt-0.5 space-y-0.5">{renderGroupNodes(groupTree)}</div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1" aria-hidden="true" />
        )}

        {/* 底部主题与辅助切换区 */}
        <div
          className={cn(
            'shrink-0 border-t border-line-subtle',
            collapsed ? 'flex flex-col items-center gap-1 px-1.5 py-2' : 'space-y-1.5 p-2'
          )}
        >
          {collapsed ? (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={
                      isDarkActive
                        ? isZh
                          ? '切换为浅色主题'
                          : 'Switch to light mode'
                        : isZh
                          ? '切换为深色主题'
                          : 'Switch to dark mode'
                    }
                    onClick={() => switchThemeMode(isDarkActive ? 'light' : 'dark')}
                    className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                  >
                    {isDarkActive ? (
                      <MoonGlyph className="size-4" />
                    ) : (
                      <SunGlyph className="size-4" />
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {isDarkActive
                    ? isZh
                      ? '深色（点击切换浅色）'
                      : 'Dark (switch to Light)'
                    : isZh
                      ? '浅色（点击切换深色）'
                      : 'Light (switch to Dark)'}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={isEyeCare ? t('nav.eyeCareOff') : t('nav.eyeCareOn')}
                    aria-pressed={isEyeCare}
                    onClick={() =>
                      void updatePrefs(
                        buildEyeCareTogglePatch({
                          theme: prefs.theme,
                          themeMode: prefs.themeMode,
                          darkTheme: prefs.darkTheme,
                          lightTheme: prefs.lightTheme,
                          eyeCareTheme: prefs.eyeCareTheme
                        })
                      )
                    }
                    className={cn(
                      'inline-flex size-8 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                      isEyeCare
                        ? 'bg-selected text-brand'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    <Leaf className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {isEyeCare ? t('nav.eyeCareOff') : t('nav.eyeCareOn')}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('nav.quickTheme')}
                    aria-pressed={quickThemeOpen}
                    onClick={() => useUiStore.getState().toggleQuickThemeOpen()}
                    className={cn(
                      'inline-flex size-8 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                      quickThemeOpen
                        ? 'bg-selected text-brand'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    <Palette className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">{t('nav.quickTheme')}</TooltipContent>
              </Tooltip>

              <TransferShortcutBtn label={t('nav.transfers')} side="right" />

              {appLockEnabled && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={t('nav.lockApp')}
                      onClick={() => window.dispatchEvent(new CustomEvent('arcssh:lock-app'))}
                      className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                    >
                      <Lock className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="right">{t('nav.lockApp')}</TooltipContent>
                </Tooltip>
              )}

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('nav.settings')}
                    onClick={() => useUiStore.getState().openSettingsModal('appearance')}
                    className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                  >
                    <Settings className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">{t('nav.settings')}</TooltipContent>
              </Tooltip>
            </>
          ) : (
            <>
              {/* 展开态三态主题快捷切换条 */}
              <div
                role="group"
                aria-label={isZh ? '外观模式切换' : 'Theme mode'}
                className="grid grid-cols-3 gap-0.5 rounded-lg border border-line-subtle bg-surface-2/75 p-0.5"
              >
                <button
                  type="button"
                  onClick={() => switchThemeMode('dark')}
                  aria-pressed={isDarkActive}
                  className={cn(
                    'flex h-6 items-center justify-center gap-1 rounded-md text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    isDarkActive
                      ? 'bg-surface-3 font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  <MoonGlyph className="size-3" />
                  <span>{t('settings.themeDark')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => switchThemeMode('light')}
                  aria-pressed={isLightActive}
                  className={cn(
                    'flex h-6 items-center justify-center gap-1 rounded-md text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    isLightActive
                      ? 'bg-surface-3 font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  <SunGlyph className="size-3" />
                  <span>{t('settings.themeLight')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => switchThemeMode('eye-care')}
                  aria-pressed={isEyeCare}
                  className={cn(
                    'flex h-6 items-center justify-center gap-1 rounded-md text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    isEyeCare
                      ? 'bg-surface-3 font-medium text-brand shadow-[var(--btn-secondary-shadow)]'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  <Leaf className="size-3" />
                  <span>{t('settings.themeEyeCare')}</span>
                </button>
              </div>

              {/* 辅助快捷工具行 */}
              <div className="flex items-center justify-between gap-1 px-0.5">
                <div className="flex items-center gap-0.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label={t('nav.quickTheme')}
                        aria-pressed={quickThemeOpen}
                        onClick={() => useUiStore.getState().toggleQuickThemeOpen()}
                        className={cn(
                          'inline-flex size-8 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                          quickThemeOpen
                            ? 'bg-selected text-brand'
                            : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                        )}
                      >
                        <Palette className="size-4" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>{t('nav.quickTheme')}</TooltipContent>
                  </Tooltip>

                  <TransferShortcutBtn label={t('nav.transfers')} />

                  {appLockEnabled && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label={t('nav.lockApp')}
                          onClick={() =>
                            window.dispatchEvent(new CustomEvent('arcssh:lock-app'))
                          }
                          className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                        >
                          <Lock className="size-4" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{t('nav.lockApp')}</TooltipContent>
                    </Tooltip>
                  )}
                </div>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={t('nav.settings')}
                      onClick={() => useUiStore.getState().openSettingsModal('appearance')}
                      className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                    >
                      <Settings className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{t('nav.settings')}</TooltipContent>
                </Tooltip>
              </div>
            </>
          )}
        </div>
      </aside>

      {!collapsed && <div {...sidebarResize.handleProps} className="arc-split-handle-v" />}

      <PromptDialog
        open={groupDialogOpen}
        onOpenChange={setGroupDialogOpen}
        title={
          editingGroup
            ? isZh
              ? '重命名分组'
              : 'Rename Group'
            : newGroupParent
              ? isZh
                ? `新建子分组（${newGroupParent.name}）`
                : `New Subgroup (${newGroupParent.name})`
              : t('hosts.newGroup')
        }
        label={isZh ? '分组名称' : 'Group Name'}
        value={groupNameInput}
        onValueChange={setGroupNameInput}
        placeholder={isZh ? '生产集群' : 'Production Cluster'}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        onSubmit={submitGroup}
      />

      <ConfirmDialog
        open={confirmDeleteGroup !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteGroup(null)
        }}
        tone="danger"
        title={isZh ? '删除分组' : 'Delete Group'}
        description={
          confirmDeleteGroup
            ? isZh
              ? `删除分组「${confirmDeleteGroup.name}」，主机将移至顶级。`
              : `Delete group "${confirmDeleteGroup.name}"? Its hosts will become ungrouped.`
            : undefined
        }
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        onConfirm={executeDeleteGroup}
      />
    </>
  )
})
