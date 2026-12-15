import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderLock,
  History,
  Minus,
  Plus,
  Search,
  Server,
  ShieldAlert,
  Trash2
} from '@/components/icons'
import { buildGroupTree, type GroupTreeNode } from '@/stores/hostsStore'
import { cloneMcpPolicy } from '@/stores/mcpStore'
import type {
  Group,
  HostSummary,
  McpAccessLevel,
  McpEffectiveHostAccess,
  McpHostRule,
  McpPathScope,
  McpPolicy,
  McpVisibility
} from '@/types/arcssh'
import { cn } from '@/lib/utils'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { SegmentedTabs, type SegmentedTabItem } from '@/components/ui/segmented-tabs'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'

interface McpAccessTreeProps {
  draft: McpPolicy
  onChange: (next: McpPolicy) => void
  groups: Group[]
  hosts: HostSummary[]
  effectiveFallback?: Record<string, McpEffectiveHostAccess>
  onOpenHostAudit: (hostId: string) => void
}

const VISIBILITY_TABS: SegmentedTabItem<McpVisibility>[] = [
  { value: 'all', label: '全部主机' },
  { value: 'selected', label: '仅选中的' }
]

const PATH_SCOPE_TABS: SegmentedTabItem<McpPathScope>[] = [
  { value: 'all', label: '全部目录' },
  { value: 'selected', label: '指定目录' },
  { value: 'none', label: '禁止文件' }
]

const LEVEL_RANK: Record<Exclude<McpAccessLevel, 'inherit'>, number> = {
  none: 0,
  read: 1,
  write: 2,
  full: 3
}

const LEVEL_LABELS: Record<Exclude<McpAccessLevel, 'inherit'>, string> = {
  none: '禁止',
  read: '只读',
  write: '读写',
  full: '完全'
}

const LEVEL_TONES: Record<Exclude<McpAccessLevel, 'inherit'>, StatusTone> = {
  none: 'neutral',
  read: 'info',
  write: 'warning',
  full: 'danger'
}

interface ComputedHostEffective {
  visible: boolean
  effective: Exclude<McpAccessLevel, 'inherit'>
  sourceLabel: string
  pathScope: McpPathScope
  allowedPaths: string[]
}

interface PendingFullConfirm {
  kind: 'group' | 'host'
  id: string
  name: string
  isProduction?: boolean
}

interface PathScopeEditorState {
  hostId: string
  hostName: string
  hostAddr: string
  pathScope: McpPathScope
  allowedPaths: string[]
}

/**
 * 三态勾选框（对齐设计系统 14px / 1.5px 清晰边线，深浅主题可见）
 */
function TriStateCheckbox({
  state,
  disabled,
  title,
  onClick
}: {
  state: 'checked' | 'indeterminate' | 'unchecked'
  disabled?: boolean
  title?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === 'indeterminate' ? 'mixed' : state === 'checked'}
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={cn(
        'inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm border-[1.5px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
        state === 'checked' || state === 'indeterminate'
          ? 'border-brand bg-brand text-brand-foreground'
          : 'border-foreground/30 bg-transparent hover:border-foreground/50',
        disabled && 'opacity-45'
      )}
    >
      {state === 'checked' && <Check className="size-3" />}
      {state === 'indeterminate' && <Minus className="size-3" />}
    </button>
  )
}

function getGroupAncestorChain(
  groupId: string | undefined,
  groupById: Map<string, Group>
): Group[] {
  if (!groupId) return []
  const chain: Group[] = []
  const seen = new Set<string>()
  let curId: string | undefined = groupId
  while (curId && !seen.has(curId)) {
    const g = groupById.get(curId)
    if (!g) break
    seen.add(curId)
    chain.push(g)
    curId = g.parentId?.trim() || undefined
  }
  return chain.reverse()
}

function resolveInheritedForGroup(
  groupId: string,
  draft: McpPolicy,
  groupById: Map<string, Group>
): { level: Exclude<McpAccessLevel, 'inherit'>; from: string } {
  const chain = getGroupAncestorChain(groupId, groupById)
  const ancestors = chain.slice(0, -1)
  let level: Exclude<McpAccessLevel, 'inherit'> = draft.defaultAccess
  let from = '全局'
  for (const anc of ancestors) {
    const rule = draft.groupRules?.[anc.id]
    if (rule && rule !== 'inherit') {
      level = rule
      from = anc.name
    }
  }
  return { level, from }
}

function computeHostEffective(
  host: HostSummary,
  draft: McpPolicy,
  groupById: Map<string, Group>,
  allowedGroupSet: Set<string>,
  allowedHostSet: Set<string>,
  fallback?: McpEffectiveHostAccess
): ComputedHostEffective {
  const chain = getGroupAncestorChain(host.groupId, groupById)
  const hostRule: McpHostRule | undefined = draft.hostRules?.[host.id]
  const pathScope: McpPathScope = hostRule?.pathScope ?? 'all'
  const allowedPaths = hostRule?.allowedPaths ?? []

  let visible = true
  if (draft.visibility === 'selected') {
    const groupAllowed = chain.some((g) => allowedGroupSet.has(g.id))
    visible = groupAllowed || allowedHostSet.has(host.id)
  }

  if (!visible) {
    return {
      visible: false,
      effective: 'none',
      sourceLabel: '未开放可见',
      pathScope,
      allowedPaths
    }
  }

  let effective: Exclude<McpAccessLevel, 'inherit'> = draft.defaultAccess
  let sourceLabel = '来自全局'

  for (const g of chain) {
    const rule = draft.groupRules?.[g.id]
    if (rule && rule !== 'inherit') {
      effective = rule
      sourceLabel = `来自分组 ${g.name}`
    }
  }

  if (hostRule?.access && hostRule.access !== 'inherit') {
    effective = hostRule.access
    sourceLabel = '单独覆盖'
  }

  const readOnlyGuard = Boolean(host.readOnly || fallback?.readOnlyGuard)
  if (readOnlyGuard && LEVEL_RANK[effective] > LEVEL_RANK.read) {
    effective = 'read'
    sourceLabel = '只读保护'
  }

  if (draft.emergencyReadOnly && LEVEL_RANK[effective] > LEVEL_RANK.read) {
    effective = 'read'
    sourceLabel = '急停锁定'
  }

  return {
    visible: true,
    effective,
    sourceLabel,
    pathScope,
    allowedPaths
  }
}

function normalizeRemoteDir(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '')
}

export function McpAccessTree({
  draft,
  onChange,
  groups,
  hosts,
  effectiveFallback,
  onOpenHostAudit
}: McpAccessTreeProps) {
  const [search, setSearch] = useState('')
  const [onlyExceptions, setOnlyExceptions] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [pendingFull, setPendingFull] = useState<PendingFullConfirm | null>(null)
  const [pathEditor, setPathEditor] = useState<PathScopeEditorState | null>(null)
  const [newPathInput, setNewPathInput] = useState('')

  const groupById = useMemo(() => {
    const map = new Map<string, Group>()
    for (const g of groups) map.set(g.id, g)
    return map
  }, [groups])

  const groupTree = useMemo(() => buildGroupTree(groups, hosts), [groups, hosts])

  const directHostsByGroup = useMemo(() => {
    const map = new Map<string, HostSummary[]>()
    for (const h of hosts) {
      if (!h.groupId || !groupById.has(h.groupId)) continue
      const list = map.get(h.groupId) ?? []
      list.push(h)
      map.set(h.groupId, list)
    }
    return map
  }, [hosts, groupById])

  const ungroupedHosts = useMemo(
    () => hosts.filter((h) => !h.groupId || !groupById.has(h.groupId)),
    [hosts, groupById]
  )

  const allowedGroupSet = useMemo(
    () => new Set(draft.allowedGroupIds ?? []),
    [draft.allowedGroupIds]
  )
  const allowedHostSet = useMemo(
    () => new Set(draft.allowedHostIds ?? []),
    [draft.allowedHostIds]
  )

  const groupScopeIndex = useMemo(() => {
    const descendantGroups = new Map<string, Set<string>>()
    const descendantHosts = new Map<string, HostSummary[]>()

    const walk = (node: GroupTreeNode): { gIds: Set<string>; allHosts: HostSummary[] } => {
      const gIds = new Set<string>([node.group.id])
      const allHosts: HostSummary[] = [...(directHostsByGroup.get(node.group.id) ?? [])]
      for (const child of node.children) {
        const sub = walk(child)
        for (const id of sub.gIds) gIds.add(id)
        allHosts.push(...sub.allHosts)
      }
      descendantGroups.set(node.group.id, gIds)
      descendantHosts.set(node.group.id, allHosts)
      return { gIds, allHosts }
    }

    for (const root of groupTree) walk(root)
    return { descendantGroups, descendantHosts }
  }, [groupTree, directHostsByGroup])

  const effectiveByHostId = useMemo(() => {
    const map = new Map<string, ComputedHostEffective>()
    for (const h of hosts) {
      map.set(
        h.id,
        computeHostEffective(
          h,
          draft,
          groupById,
          allowedGroupSet,
          allowedHostSet,
          effectiveFallback?.[h.id]
        )
      )
    }
    return map
  }, [hosts, draft, groupById, allowedGroupSet, allowedHostSet, effectiveFallback])

  const query = search.trim().toLowerCase()

  const hostMatchesFilter = (h: HostSummary): boolean => {
    if (query) {
      const hit =
        h.name.toLowerCase().includes(query) ||
        h.host.toLowerCase().includes(query) ||
        h.username.toLowerCase().includes(query) ||
        (h.note || '').toLowerCase().includes(query)
      if (!hit) return false
    }
    if (onlyExceptions) {
      const rule = draft.hostRules?.[h.id]
      const hasAccessOverride = Boolean(rule?.access && rule.access !== 'inherit')
      const hasPathOverride = Boolean(rule?.pathScope && rule.pathScope !== 'all')
      const hasGuard = Boolean(h.readOnly || h.isProduction)
      const isSelectedItem = draft.visibility === 'selected' && allowedHostSet.has(h.id)
      return hasAccessOverride || hasPathOverride || hasGuard || isSelectedItem
    }
    return true
  }

  const groupIsOwnException = (groupId: string): boolean => {
    const rule = draft.groupRules?.[groupId]
    const hasRule = Boolean(rule && rule !== 'inherit')
    const isSelected = draft.visibility === 'selected' && allowedGroupSet.has(groupId)
    return hasRule || isSelected
  }

  const visibleTreeIds = useMemo(() => {
    if (!query && !onlyExceptions) return null
    const visibleGroups = new Set<string>()
    const visibleHosts = new Set<string>()

    const walk = (node: GroupTreeNode, ancestorMatchedQuery: boolean): boolean => {
      const nameMatched = query ? node.group.name.toLowerCase().includes(query) : true
      const ownQueryMatched = ancestorMatchedQuery || (Boolean(query) && nameMatched)
      let anyVisible = false

      const directHosts = directHostsByGroup.get(node.group.id) ?? []
      for (const h of directHosts) {
        const hit = ownQueryMatched
          ? !onlyExceptions || hostMatchesFilter(h)
          : hostMatchesFilter(h)
        if (hit) {
          visibleHosts.add(h.id)
          anyVisible = true
        }
      }

      for (const child of node.children) {
        if (walk(child, ownQueryMatched)) {
          anyVisible = true
        }
      }

      const selfMatches =
        (!query || ownQueryMatched) &&
        (!onlyExceptions || groupIsOwnException(node.group.id))

      if (selfMatches || anyVisible) {
        visibleGroups.add(node.group.id)
        return true
      }
      return false
    }

    for (const root of groupTree) walk(root, false)
    for (const h of ungroupedHosts) {
      if (hostMatchesFilter(h)) visibleHosts.add(h.id)
    }

    return { visibleGroups, visibleHosts }
  }, [
    query,
    onlyExceptions,
    groupTree,
    directHostsByGroup,
    ungroupedHosts,
    draft,
    allowedGroupSet,
    allowedHostSet
  ])

  const updateDraft = (mutator: (next: McpPolicy) => void) => {
    const next = cloneMcpPolicy(draft)
    mutator(next)
    onChange(next)
  }

  const handleVisibilityChange = (vis: McpVisibility) => {
    if (vis === draft.visibility) return
    updateDraft((next) => {
      next.visibility = vis
    })
  }

  const handleToggleGroupVisibility = (groupId: string) => {
    const chain = getGroupAncestorChain(groupId, groupById)
    const ancestorSelected = chain.slice(0, -1).some((g) => allowedGroupSet.has(g.id))
    if (ancestorSelected) return

    const descGroups = groupScopeIndex.descendantGroups.get(groupId) ?? new Set([groupId])
    const descHosts = groupScopeIndex.descendantHosts.get(groupId) ?? []
    const descHostIds = new Set(descHosts.map((h) => h.id))

    const explicitlySelected = allowedGroupSet.has(groupId)

    updateDraft((next) => {
      const nextGroups = new Set(next.allowedGroupIds ?? [])
      const nextHosts = new Set(next.allowedHostIds ?? [])
      if (explicitlySelected) {
        for (const gid of descGroups) nextGroups.delete(gid)
        for (const hid of descHostIds) nextHosts.delete(hid)
      } else {
        for (const gid of descGroups) nextGroups.delete(gid)
        for (const hid of descHostIds) nextHosts.delete(hid)
        nextGroups.add(groupId)
      }
      next.allowedGroupIds = Array.from(nextGroups)
      next.allowedHostIds = Array.from(nextHosts)
    })
  }

  const handleToggleHostVisibility = (host: HostSummary) => {
    const chain = getGroupAncestorChain(host.groupId, groupById)
    const ancestorSelected = chain.some((g) => allowedGroupSet.has(g.id))
    if (ancestorSelected) return

    updateDraft((next) => {
      const nextHosts = new Set(next.allowedHostIds ?? [])
      if (nextHosts.has(host.id)) nextHosts.delete(host.id)
      else nextHosts.add(host.id)
      next.allowedHostIds = Array.from(nextHosts)
    })
  }

  const applyGroupAccess = (groupId: string, level: McpAccessLevel) => {
    updateDraft((next) => {
      const rules = { ...(next.groupRules ?? {}) }
      if (level === 'inherit') delete rules[groupId]
      else rules[groupId] = level
      next.groupRules = rules
    })
  }

  const applyHostAccess = (hostId: string, level: McpAccessLevel) => {
    updateDraft((next) => {
      const rules = { ...(next.hostRules ?? {}) }
      const existing = rules[hostId] ?? { access: 'inherit', pathScope: 'all', allowedPaths: [] }
      const updated: McpHostRule = { ...existing, access: level }
      if (
        updated.access === 'inherit' &&
        (!updated.pathScope || updated.pathScope === 'all') &&
        (!updated.allowedPaths || updated.allowedPaths.length === 0)
      ) {
        delete rules[hostId]
      } else {
        rules[hostId] = updated
      }
      next.hostRules = rules
    })
  }

  const requestAccessChange = (
    kind: 'group' | 'host',
    id: string,
    name: string,
    currentVal: McpAccessLevel,
    nextVal: McpAccessLevel,
    isProduction?: boolean
  ) => {
    if (nextVal === 'full' && currentVal !== 'full') {
      setPendingFull({ kind, id, name, isProduction })
      return
    }
    if (kind === 'group') applyGroupAccess(id, nextVal)
    else applyHostAccess(id, nextVal)
  }

  const openPathScopeEditor = (host: HostSummary) => {
    const rule = draft.hostRules?.[host.id]
    setPathEditor({
      hostId: host.id,
      hostName: host.name,
      hostAddr: host.host,
      pathScope: rule?.pathScope ?? 'all',
      allowedPaths: [...(rule?.allowedPaths ?? [])]
    })
    setNewPathInput('')
  }

  const handleAddAllowedPath = () => {
    if (!pathEditor) return
    const clean = normalizeRemoteDir(newPathInput)
    if (!clean) return
    if (!clean.startsWith('/')) {
      toast.warning('允许目录必须是以 / 开头的绝对路径')
      return
    }
    if (pathEditor.allowedPaths.includes(clean)) {
      setNewPathInput('')
      return
    }
    setPathEditor({
      ...pathEditor,
      allowedPaths: [...pathEditor.allowedPaths, clean]
    })
    setNewPathInput('')
  }

  const handleSavePathScope = () => {
    if (!pathEditor) return
    if (pathEditor.pathScope === 'selected' && pathEditor.allowedPaths.length === 0) {
      toast.warning('请至少添加一个允许访问的远端目录')
      return
    }
    updateDraft((next) => {
      const rules = { ...(next.hostRules ?? {}) }
      const existing = rules[pathEditor.hostId] ?? {
        access: 'inherit',
        pathScope: 'all',
        allowedPaths: []
      }
      const updated: McpHostRule = {
        ...existing,
        pathScope: pathEditor.pathScope,
        allowedPaths:
          pathEditor.pathScope === 'selected' ? [...pathEditor.allowedPaths] : []
      }
      if (
        updated.access === 'inherit' &&
        updated.pathScope === 'all' &&
        (updated.allowedPaths?.length ?? 0) === 0
      ) {
        delete rules[pathEditor.hostId]
      } else {
        rules[pathEditor.hostId] = updated
      }
      next.hostRules = rules
    })
    setPathEditor(null)
  }

  const renderHostRow = (host: HostSummary, depth: number) => {
    if (visibleTreeIds && !visibleTreeIds.visibleHosts.has(host.id)) return null

    const chain = getGroupAncestorChain(host.groupId, groupById)
    const ancestorSelected = chain.some((g) => allowedGroupSet.has(g.id))
    const hostSelected = ancestorSelected || allowedHostSet.has(host.id)

    const hostRule = draft.hostRules?.[host.id]
    const currentAccess: McpAccessLevel = hostRule?.access ?? 'inherit'

    let inheritedLevel: Exclude<McpAccessLevel, 'inherit'> = draft.defaultAccess
    for (const g of chain) {
      const r = draft.groupRules?.[g.id]
      if (r && r !== 'inherit') inheritedLevel = r
    }

    const eff = effectiveByHostId.get(host.id) ?? {
      visible: true,
      effective: inheritedLevel,
      sourceLabel: '来自全局',
      pathScope: 'all' as McpPathScope,
      allowedPaths: [] as string[]
    }

    const pathBadgeText =
      eff.pathScope === 'none'
        ? '禁文件'
        : eff.pathScope === 'selected'
          ? `${eff.allowedPaths.length}目录`
          : null

    return (
      <tr key={host.id} className="h-9 transition-colors hover:bg-hover">
        <td className="py-1.5 pr-2 pl-3 text-left">
          <div
            className="flex min-w-0 items-center gap-1.5"
            style={{ paddingLeft: `${depth * 14 + 16}px` }}
          >
            <Server className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate text-base font-medium text-foreground" title={`${host.name} (${host.host})`}>
              {host.name}
            </span>
            <span className="hidden shrink-0 font-mono text-xs text-muted-foreground xl:inline">
              {host.host}
            </span>
            {host.isProduction && <StatusBadge tone="danger" className="shrink-0 whitespace-nowrap">生产</StatusBadge>}
            {host.readOnly && <StatusBadge tone="info" className="shrink-0 whitespace-nowrap">只读</StatusBadge>}
          </div>
        </td>

        <td className="px-2 py-1.5 text-center whitespace-nowrap">
          {draft.visibility === 'all' ? (
            <span className="whitespace-nowrap text-sm text-muted-foreground">
              {eff.effective === 'none' ? '已禁' : '可见'}
            </span>
          ) : (
            <div className="inline-flex items-center justify-center">
              <TriStateCheckbox
                state={hostSelected ? 'checked' : 'unchecked'}
                disabled={ancestorSelected}
                title={ancestorSelected ? '已随上级分组开放，若需限制请设权限为禁止' : '切换主机可见性'}
                onClick={() => handleToggleHostVisibility(host)}
              />
            </div>
          )}
        </td>

        <td className="px-2 py-1.5 text-center whitespace-nowrap">
          <Select
            value={currentAccess}
            onValueChange={(val) =>
              requestAccessChange(
                'host',
                host.id,
                host.name,
                currentAccess,
                val as McpAccessLevel,
                host.isProduction
              )
            }
          >
            <SelectTrigger size="xs" className="mx-auto w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="inherit">继承 ({LEVEL_LABELS[inheritedLevel]})</SelectItem>
              {(['none', 'read', 'write', 'full'] as const).map((lv) => (
                <SelectItem key={lv} value={lv}>{LEVEL_LABELS[lv]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </td>

        <td className="py-1.5 pr-3 pl-2 text-center whitespace-nowrap">
          <div className="flex min-w-0 items-center justify-center gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <StatusBadge tone={eff.visible ? LEVEL_TONES[eff.effective] : 'neutral'} className="shrink-0 whitespace-nowrap">
                {eff.visible ? LEVEL_LABELS[eff.effective] : '不可见'}
              </StatusBadge>
              <span className="min-w-0 truncate text-xs text-muted-foreground" title={eff.sourceLabel}>
                {eff.sourceLabel}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant={pathBadgeText ? 'secondary' : 'ghost'}
                className={cn('whitespace-nowrap', pathBadgeText && 'text-info')}
                title="配置 SFTP 目录白名单"
                onClick={() => openPathScopeEditor(host)}
              >
                <FolderLock className="size-3.5 shrink-0" />
                <span>{pathBadgeText ?? '目录'}</span>
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="查看该主机 MCP 调用审计"
                onClick={() => onOpenHostAudit(host.id)}
              >
                <History className="size-3.5" />
              </Button>
            </div>
          </div>
        </td>
      </tr>
    )
  }

  const renderGroupBranch = (node: GroupTreeNode): React.ReactNode => {
    if (visibleTreeIds && !visibleTreeIds.visibleGroups.has(node.group.id)) return null

    const g = node.group
    const expanded = query || onlyExceptions ? true : !(collapsedGroups[g.id] ?? false)
    const chain = getGroupAncestorChain(g.id, groupById)
    const ancestorSelected = chain.slice(0, -1).some((anc) => allowedGroupSet.has(anc.id))
    const explicitlySelected = allowedGroupSet.has(g.id)

    const descHosts = groupScopeIndex.descendantHosts.get(g.id) ?? []
    const descGroups = groupScopeIndex.descendantGroups.get(g.id) ?? new Set<string>()

    let selectedHostCount = 0
    if (draft.visibility === 'selected') {
      if (ancestorSelected || explicitlySelected) {
        selectedHostCount = descHosts.length
      } else {
        for (const h of descHosts) {
          const hChain = getGroupAncestorChain(h.groupId, groupById)
          if (allowedHostSet.has(h.id) || hChain.some((anc) => allowedGroupSet.has(anc.id))) {
            selectedHostCount += 1
          }
        }
      }
    }

    let hasDescendantSelection = false
    if (!ancestorSelected && !explicitlySelected && draft.visibility === 'selected') {
      for (const dg of descGroups) {
        if (dg !== g.id && allowedGroupSet.has(dg)) {
          hasDescendantSelection = true
          break
        }
      }
      if (!hasDescendantSelection) {
        hasDescendantSelection = selectedHostCount > 0
      }
    }

    const triState: 'checked' | 'indeterminate' | 'unchecked' =
      ancestorSelected || explicitlySelected
        ? 'checked'
        : hasDescendantSelection
          ? 'indeterminate'
          : 'unchecked'

    const currentRule: McpAccessLevel = draft.groupRules?.[g.id] ?? 'inherit'
    const inherited = resolveInheritedForGroup(g.id, draft, groupById)
    const groupEffective: Exclude<McpAccessLevel, 'inherit'> =
      currentRule !== 'inherit' ? currentRule : inherited.level
    const effectiveFinal: Exclude<McpAccessLevel, 'inherit'> =
      draft.emergencyReadOnly && LEVEL_RANK[groupEffective] > LEVEL_RANK.read
        ? 'read'
        : groupEffective

    const groupSourceLabel =
      draft.emergencyReadOnly && LEVEL_RANK[groupEffective] > LEVEL_RANK.read
        ? '急停锁定'
        : currentRule !== 'inherit'
          ? '分组覆盖'
          : `来自${inherited.from}`

    const directHosts = directHostsByGroup.get(g.id) ?? []

    return (
      <FragmentWithKey key={g.id}>
        <tr className="h-9 bg-surface-1 transition-colors hover:bg-hover">
          <td className="py-1.5 pr-2 pl-3 text-left">
            <div
              className="flex min-w-0 items-center gap-1.5"
              style={{ paddingLeft: `${node.depth * 16}px` }}
            >
              <button
                type="button"
                onClick={() =>
                  setCollapsedGroups((prev) => ({ ...prev, [g.id]: expanded }))
                }
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                aria-label={expanded ? '折叠分组' : '展开分组'}
              >
                {expanded ? (
                  <ChevronDown className="size-3" />
                ) : (
                  <ChevronRight className="size-3" />
                )}
              </button>
              <Folder className="size-3.5 shrink-0 text-warning" />
              <span className="truncate text-base font-medium text-foreground">{g.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {draft.visibility === 'selected'
                  ? `${selectedHostCount}/${descHosts.length}`
                  : `${descHosts.length}`}
              </span>
            </div>
          </td>

          <td className="px-2 py-1.5 text-center whitespace-nowrap">
            {draft.visibility === 'all' ? (
              <span className="whitespace-nowrap text-sm text-muted-foreground">全部</span>
            ) : (
              <div className="inline-flex items-center justify-center">
                <TriStateCheckbox
                  state={triState}
                  disabled={ancestorSelected}
                  title={
                    ancestorSelected
                      ? '已随上级分组开放'
                      : triState === 'indeterminate'
                        ? `仅部分已选（${selectedHostCount}/${descHosts.length}），点击可开放整组`
                        : triState === 'checked'
                          ? '整组开放（含未来新增主机），点击取消'
                          : '点击开放整组（含未来新增主机）'
                  }
                  onClick={() => handleToggleGroupVisibility(g.id)}
                />
              </div>
            )}
          </td>

          <td className="px-2 py-1.5 text-center whitespace-nowrap">
            <Select
              value={currentRule}
              onValueChange={(val) =>
                requestAccessChange(
                  'group',
                  g.id,
                  `分组「${g.name}」`,
                  currentRule,
                  val as McpAccessLevel
                )
              }
            >
              <SelectTrigger size="xs" className="mx-auto w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">继承 ({LEVEL_LABELS[inherited.level]})</SelectItem>
                {(['none', 'read', 'write', 'full'] as const).map((lv) => (
                  <SelectItem key={lv} value={lv}>{LEVEL_LABELS[lv]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </td>

          <td className="py-1.5 pr-3 pl-2 text-center whitespace-nowrap">
            <div className="flex min-w-0 items-center justify-center gap-1.5">
              <StatusBadge
                tone={
                  draft.visibility === 'selected' && triState === 'unchecked'
                    ? 'neutral'
                    : LEVEL_TONES[effectiveFinal]
                }
                className="shrink-0 whitespace-nowrap"
              >
                {draft.visibility === 'selected' && triState === 'unchecked'
                  ? '未开放'
                  : LEVEL_LABELS[effectiveFinal]}
              </StatusBadge>
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {draft.visibility === 'selected' && triState === 'indeterminate'
                  ? `半选 ${groupSourceLabel}`
                  : draft.visibility === 'selected' && triState === 'unchecked'
                    ? '仅选中可见'
                    : groupSourceLabel}
              </span>
            </div>
          </td>
        </tr>

        {expanded && (
          <>
            {node.children.map((child) => renderGroupBranch(child))}
            {directHosts.map((h) => renderHostRow(h, node.depth + 1))}
          </>
        )}
      </FragmentWithKey>
    )
  }

  const visibleUngrouped = ungroupedHosts.filter(
    (h) => !visibleTreeIds || visibleTreeIds.visibleHosts.has(h.id)
  )
  const hasAnyRow =
    groupTree.some((root) => !visibleTreeIds || visibleTreeIds.visibleGroups.has(root.group.id)) ||
    visibleUngrouped.length > 0

  return (
    <div>
      {/* 顶部控制条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
        <SegmentedTabs
          size="xs"
          items={VISIBILITY_TABS}
          value={draft.visibility}
          onChange={handleVisibilityChange}
        />

        <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
          <div className="relative min-w-32 flex-1 max-w-52">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索分组或主机"
              className="pl-8"
            />
          </div>
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-sm whitespace-nowrap text-foreground select-none">
            <Switch size="sm" checked={onlyExceptions} onCheckedChange={setOnlyExceptions} />
            <span>仅看例外</span>
          </label>
        </div>
      </div>

      {/* 4 列权限控制树（固定列宽防折行与横向滚动） */}
      <div className="max-h-96 overflow-y-auto overflow-x-hidden bg-surface-2">
        {hosts.length === 0 && groups.length === 0 ? (
          <EmptyState compact icon={Server} title="暂无已保存主机" />
        ) : !hasAnyRow ? (
          <EmptyState compact icon={Search} title="没有匹配的分组或主机" />
        ) : (
          <table className="w-full table-fixed border-collapse text-left">
            <colgroup>
              <col />
              <col className="w-14" />
              <col className="w-40" />
              <col className="w-[228px]" />
            </colgroup>
            <thead className="sticky top-0 z-10 border-b border-line-subtle bg-surface-2 text-sm font-medium text-muted-foreground">
              <tr className="h-8">
                <th className="py-1.5 pr-2 pl-3 text-left font-medium whitespace-nowrap">主机与分组</th>
                <th className="px-2 py-1.5 text-center font-medium whitespace-nowrap">可见</th>
                <th className="px-2 py-1.5 text-center font-medium whitespace-nowrap">权限设置</th>
                <th className="py-1.5 pr-3 pl-2 text-center font-medium whitespace-nowrap">生效结果与操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle">
              {groupTree.map((root) => renderGroupBranch(root))}
              {visibleUngrouped.map((h) => renderHostRow(h, 0))}
            </tbody>
          </table>
        )}
      </div>

      <ConfirmDialog
        open={pendingFull !== null}
        onOpenChange={(open) => {
          if (!open) setPendingFull(null)
        }}
        tone="warning"
        icon={<ShieldAlert className="size-4" />}
        title="授予完全权限"
        description={
          pendingFull
            ? `将为 ${pendingFull.name} 开放高危命令。`
            : undefined
        }
        confirmText="确认授予"
        cancelText="取消"
        onConfirm={() => {
          if (!pendingFull) return
          if (pendingFull.kind === 'group') applyGroupAccess(pendingFull.id, 'full')
          else applyHostAccess(pendingFull.id, 'full')
          setPendingFull(null)
        }}
      >
        {pendingFull?.isProduction && (
          <div className="flex items-center gap-2 rounded-md bg-[var(--status-danger-bg)] px-3 py-2 text-sm text-danger">
            <StatusBadge tone="danger">生产</StatusBadge>
            <span>目标为生产主机，高危操作仍需逐次人工审核。</span>
          </div>
        )}
      </ConfirmDialog>

      <AppModal
        open={pathEditor !== null}
        onOpenChange={(open) => {
          if (!open) setPathEditor(null)
        }}
        title={pathEditor ? `目录白名单（${pathEditor.hostName}）` : '目录白名单'}
        description={pathEditor?.hostAddr}
        icon={<FolderLock className="size-4" />}
        size="sm"
        footerRight={
          <>
            <Button variant="secondary" size="lg" onClick={() => setPathEditor(null)}>
              取消
            </Button>
            <Button size="lg" onClick={handleSavePathScope}>
              保存白名单
            </Button>
          </>
        }
      >
        {pathEditor && (
          <div className="space-y-3">
            <SegmentedTabs
              fullWidth
              size="sm"
              items={PATH_SCOPE_TABS}
              value={pathEditor.pathScope}
              onChange={(scope) => setPathEditor({ ...pathEditor, pathScope: scope })}
            />

            {pathEditor.pathScope === 'selected' && (
              <div className="space-y-2">
                <div className="flex gap-2">
                  <Input
                    value={newPathInput}
                    onChange={(e) => setNewPathInput(e.target.value)}
                    placeholder="绝对路径，如 /var/log/app"
                    className="font-mono"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        handleAddAllowedPath()
                      }
                    }}
                  />
                  <Button type="button" size="md" variant="secondary" onClick={handleAddAllowedPath}>
                    <Plus className="size-4" />
                    <span>添加</span>
                  </Button>
                </div>

                <div className="max-h-40 divide-y divide-line-subtle overflow-auto rounded-md bg-surface-1">
                  {pathEditor.allowedPaths.length === 0 ? (
                    <div className="px-3 py-4 text-center text-sm text-muted-foreground">
                      尚未添加允许目录
                    </div>
                  ) : (
                    pathEditor.allowedPaths.map((dir) => (
                      <div
                        key={dir}
                        className="flex items-center justify-between gap-2 px-3 py-1.5"
                      >
                        <code className="truncate font-mono text-sm text-foreground">{dir}</code>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="destructive-ghost"
                          onClick={() =>
                            setPathEditor({
                              ...pathEditor,
                              allowedPaths: pathEditor.allowedPaths.filter((d) => d !== dir)
                            })
                          }
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {pathEditor.pathScope === 'none' && (
              <div className="rounded-md bg-[var(--status-warning-bg)] px-3 py-2 text-sm text-warning">
                将禁止外部工具读写或浏览该主机文件。
              </div>
            )}
          </div>
        )}
      </AppModal>
    </div>
  )
}

function FragmentWithKey({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
