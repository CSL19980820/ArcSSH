import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import { UI_FONT_PRESETS } from '@/lib/themes'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import type {
  AppPrefs,
  EditorOpenMode,
  EditorSplitLayout,
  EditorTabSize,
  GlobalBookmark,
  Group,
  HostConfig,
  HostKeyChallenge,
  HostSummary,
  RightClickAction,
  SftpDockMode,
  SshConfigCandidate,
  TerminalFontWeight,
  TerminalHighlightRule
} from '@/types/arcssh'

export type NavKey = 'all' | 'favorites' | 'recent' | 'frequent' | string
export type SearchScope = 'current' | 'all'

export interface GroupTreeNode {
  group: Group
  depth: number
  children: GroupTreeNode[]
  directHostCount: number
  totalHostCount: number
}

export const DEFAULT_PREFS: AppPrefs = {
  theme: 'obsidian',
  accentColor: '',
  uiFontFamily: UI_FONT_PRESETS[0].value,
  uiFontSize: 13,
  uiDensity: 'compact',
  terminalLineHeight: 1.25,
  terminalCursorStyle: 'block',
  terminalCursorBlink: true,
  terminalFontWeight: '400',
  terminalFontWeightBold: '600',
  terminalLetterSpacing: 0,
  terminalInlineGhost: true,
  maxEditFileSizeMB: 5,
  privacyMask: false,
  showHostMetrics: true,
  sidebarCollapsed: false,
  closeToTray: false,
  fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', 'Cascadia Mono', Consolas, monospace",
  fontSize: 14,
  scrollback: 3000,
  visibleColumns: ['favorite', 'os', 'latency', 'name', 'address', 'metrics', 'note', 'actions'],
  copyOnSelect: true,
  rightClickAction: 'menu',
  confirmMultiLinePaste: true,
  autoReconnect: true,
  sftpDockMode: 'left',
  sftpSidebarWidth: 260,
  defaultDownloadDir: '',
  showExtensions: false,
  showSnippetBar: false,
  sftpShowHidden: true,
  editorOpenMode: 'split',
  editorSplitLayout: 'top',
  editorWordWrap: true,
  editorTabSize: 2,
  editorFontSize: 13,
  editorBackupBeforeSave: false,
  defaultHostTimeoutMs: 10000,
  defaultHostKeepaliveMs: 10000,
  defaultHostKeepaliveMaxCount: 5,
  defaultHostTermType: 'xterm-256color',
  defaultHostEncoding: 'utf-8',
  defaultHostCompression: false,
  defaultHostFollowCwd: true,
  defaultHostOpenFiles: true,
  defaultHostOpenMonitor: false,
  keybindings: {},
  bookmarks: [],
  terminalHighlightEnabled: true,
  terminalHighlightRules: []
}

const VALID_DENSITIES = new Set<AppPrefs['uiDensity']>(['compact', 'default', 'comfortable'])
const VALID_CURSORS = new Set<AppPrefs['terminalCursorStyle']>(['block', 'underline', 'bar'])
const VALID_RIGHT_CLICK = new Set<RightClickAction>(['menu', 'smart', 'paste'])
const VALID_SFTP_DOCK = new Set<SftpDockMode>(['left', 'bottom'])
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
const VALID_EDITOR_OPEN_MODES = new Set<EditorOpenMode>(['split', 'modal'])
const VALID_EDITOR_SPLIT_LAYOUTS = new Set<EditorSplitLayout>(['top', 'right'])
const VALID_EDITOR_TAB_SIZES = new Set<EditorTabSize>([2, 4, 8])

function clampInt(value: unknown, minVal: number, maxVal: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(maxVal, Math.max(minVal, Math.round(value)))
}

function normalizeBookmarks(raw: unknown): GlobalBookmark[] {
  if (!Array.isArray(raw)) return []
  const out: GlobalBookmark[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<GlobalBookmark>
    const path = typeof rec.path === 'string' ? rec.path.trim() : ''
    if (!path) continue
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : `bm-${out.length + 1}-${path}`
    if (seen.has(id)) continue
    seen.add(id)
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : path === '/'
          ? '/'
          : path.split('/').filter(Boolean).pop() || path
    const hostId = typeof rec.hostId === 'string' && rec.hostId.trim() ? rec.hostId.trim() : undefined
    out.push(hostId ? { id, name, path, hostId } : { id, name, path })
  }
  return out
}

function normalizeHighlightRules(raw: unknown): TerminalHighlightRule[] {
  if (!Array.isArray(raw)) return []
  const out: TerminalHighlightRule[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<TerminalHighlightRule>
    const pattern = typeof rec.pattern === 'string' ? rec.pattern.trim() : ''
    if (!pattern) continue
    const id =
      typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `hl-${out.length + 1}`
    if (seen.has(id)) continue
    seen.add(id)
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : pattern
    const color = typeof rec.color === 'string' && rec.color.trim() ? rec.color.trim() : 'cyan'
    out.push({
      id,
      name,
      pattern,
      color,
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
      ...(typeof rec.builtin === 'boolean' ? { builtin: rec.builtin } : {})
    })
  }
  return out
}

/**
 * 合并后端下发的 AppPrefs 与默认值，对旧配置缺省字段及零值做安全补全。
 */
export function normalizeAppPrefs(raw?: Partial<AppPrefs> | null): AppPrefs {
  if (!raw) {
    return {
      ...DEFAULT_PREFS,
      visibleColumns: [...DEFAULT_PREFS.visibleColumns],
      keybindings: {},
      bookmarks: [],
      terminalHighlightRules: []
    }
  }
  const normWeight = (v: unknown, fallback: TerminalFontWeight): TerminalFontWeight => {
    const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
    return VALID_FONT_WEIGHTS.has(s as TerminalFontWeight) ? (s as TerminalFontWeight) : fallback
  }
  return {
    theme: raw.theme?.trim() || DEFAULT_PREFS.theme,
    accentColor: typeof raw.accentColor === 'string' ? raw.accentColor : DEFAULT_PREFS.accentColor,
    uiFontFamily: raw.uiFontFamily?.trim() || DEFAULT_PREFS.uiFontFamily,
    uiFontSize:
      typeof raw.uiFontSize === 'number' && raw.uiFontSize >= 10 && raw.uiFontSize <= 22
        ? raw.uiFontSize
        : DEFAULT_PREFS.uiFontSize,
    uiDensity: VALID_DENSITIES.has(raw.uiDensity as AppPrefs['uiDensity'])
      ? (raw.uiDensity as AppPrefs['uiDensity'])
      : DEFAULT_PREFS.uiDensity,
    terminalLineHeight:
      typeof raw.terminalLineHeight === 'number' &&
      raw.terminalLineHeight >= 1 &&
      raw.terminalLineHeight <= 2
        ? raw.terminalLineHeight
        : DEFAULT_PREFS.terminalLineHeight,
    terminalCursorStyle: VALID_CURSORS.has(raw.terminalCursorStyle as AppPrefs['terminalCursorStyle'])
      ? (raw.terminalCursorStyle as AppPrefs['terminalCursorStyle'])
      : DEFAULT_PREFS.terminalCursorStyle,
    terminalCursorBlink:
      typeof raw.terminalCursorBlink === 'boolean'
        ? raw.terminalCursorBlink
        : DEFAULT_PREFS.terminalCursorBlink,
    terminalFontWeight: normWeight(raw.terminalFontWeight, DEFAULT_PREFS.terminalFontWeight),
    terminalFontWeightBold: normWeight(
      raw.terminalFontWeightBold,
      DEFAULT_PREFS.terminalFontWeightBold
    ),
    terminalLetterSpacing: clampInt(
      raw.terminalLetterSpacing,
      -2,
      6,
      DEFAULT_PREFS.terminalLetterSpacing
    ),
    terminalInlineGhost:
      typeof raw.terminalInlineGhost === 'boolean'
        ? raw.terminalInlineGhost
        : DEFAULT_PREFS.terminalInlineGhost,
    maxEditFileSizeMB:
      typeof raw.maxEditFileSizeMB === 'number' && raw.maxEditFileSizeMB > 0
        ? raw.maxEditFileSizeMB
        : DEFAULT_PREFS.maxEditFileSizeMB,
    privacyMask: typeof raw.privacyMask === 'boolean' ? raw.privacyMask : DEFAULT_PREFS.privacyMask,
    showHostMetrics:
      typeof raw.showHostMetrics === 'boolean'
        ? raw.showHostMetrics
        : DEFAULT_PREFS.showHostMetrics,
    sidebarCollapsed:
      typeof raw.sidebarCollapsed === 'boolean'
        ? raw.sidebarCollapsed
        : DEFAULT_PREFS.sidebarCollapsed,
    closeToTray:
      typeof raw.closeToTray === 'boolean' ? raw.closeToTray : DEFAULT_PREFS.closeToTray,
    fontFamily: raw.fontFamily?.trim() || DEFAULT_PREFS.fontFamily,
    fontSize:
      typeof raw.fontSize === 'number' && raw.fontSize >= 10 && raw.fontSize <= 32
        ? raw.fontSize
        : DEFAULT_PREFS.fontSize,
    scrollback:
      typeof raw.scrollback === 'number' && raw.scrollback >= 200
        ? raw.scrollback
        : DEFAULT_PREFS.scrollback,
    visibleColumns:
      Array.isArray(raw.visibleColumns) && raw.visibleColumns.length > 0
        ? raw.visibleColumns
        : [...DEFAULT_PREFS.visibleColumns],
    copyOnSelect:
      typeof raw.copyOnSelect === 'boolean' ? raw.copyOnSelect : DEFAULT_PREFS.copyOnSelect,
    rightClickAction: VALID_RIGHT_CLICK.has(raw.rightClickAction as RightClickAction)
      ? (raw.rightClickAction as RightClickAction)
      : DEFAULT_PREFS.rightClickAction,
    confirmMultiLinePaste:
      typeof raw.confirmMultiLinePaste === 'boolean'
        ? raw.confirmMultiLinePaste
        : DEFAULT_PREFS.confirmMultiLinePaste,
    autoReconnect:
      typeof raw.autoReconnect === 'boolean' ? raw.autoReconnect : DEFAULT_PREFS.autoReconnect,
    sftpDockMode: VALID_SFTP_DOCK.has(raw.sftpDockMode as SftpDockMode)
      ? (raw.sftpDockMode as SftpDockMode)
      : DEFAULT_PREFS.sftpDockMode,
    sftpSidebarWidth: clampInt(
      raw.sftpSidebarWidth && raw.sftpSidebarWidth > 0 ? raw.sftpSidebarWidth : undefined,
      200,
      480,
      DEFAULT_PREFS.sftpSidebarWidth
    ),
    defaultDownloadDir:
      typeof raw.defaultDownloadDir === 'string'
        ? raw.defaultDownloadDir
        : DEFAULT_PREFS.defaultDownloadDir,
    showExtensions:
      typeof raw.showExtensions === 'boolean' ? raw.showExtensions : DEFAULT_PREFS.showExtensions,
    showSnippetBar:
      typeof raw.showSnippetBar === 'boolean' ? raw.showSnippetBar : DEFAULT_PREFS.showSnippetBar,
    sftpShowHidden:
      typeof raw.sftpShowHidden === 'boolean' ? raw.sftpShowHidden : DEFAULT_PREFS.sftpShowHidden,
    editorOpenMode: VALID_EDITOR_OPEN_MODES.has(raw.editorOpenMode as EditorOpenMode)
      ? (raw.editorOpenMode as EditorOpenMode)
      : DEFAULT_PREFS.editorOpenMode,
    editorSplitLayout: VALID_EDITOR_SPLIT_LAYOUTS.has(raw.editorSplitLayout as EditorSplitLayout)
      ? (raw.editorSplitLayout as EditorSplitLayout)
      : DEFAULT_PREFS.editorSplitLayout,
    editorWordWrap:
      typeof raw.editorWordWrap === 'boolean' ? raw.editorWordWrap : DEFAULT_PREFS.editorWordWrap,
    editorTabSize: VALID_EDITOR_TAB_SIZES.has(raw.editorTabSize as EditorTabSize)
      ? (raw.editorTabSize as EditorTabSize)
      : DEFAULT_PREFS.editorTabSize,
    editorFontSize: clampInt(
      raw.editorFontSize && raw.editorFontSize > 0 ? raw.editorFontSize : undefined,
      11,
      20,
      DEFAULT_PREFS.editorFontSize
    ),
    editorBackupBeforeSave:
      typeof raw.editorBackupBeforeSave === 'boolean'
        ? raw.editorBackupBeforeSave
        : DEFAULT_PREFS.editorBackupBeforeSave,
    defaultHostTimeoutMs: clampInt(
      raw.defaultHostTimeoutMs && raw.defaultHostTimeoutMs > 0
        ? raw.defaultHostTimeoutMs
        : undefined,
      1000,
      120000,
      DEFAULT_PREFS.defaultHostTimeoutMs
    ),
    defaultHostKeepaliveMs: clampInt(
      raw.defaultHostKeepaliveMs,
      0,
      300000,
      DEFAULT_PREFS.defaultHostKeepaliveMs
    ),
    defaultHostKeepaliveMaxCount: clampInt(
      raw.defaultHostKeepaliveMaxCount && raw.defaultHostKeepaliveMaxCount > 0
        ? raw.defaultHostKeepaliveMaxCount
        : undefined,
      1,
      30,
      DEFAULT_PREFS.defaultHostKeepaliveMaxCount
    ),
    defaultHostTermType: raw.defaultHostTermType?.trim() || DEFAULT_PREFS.defaultHostTermType,
    defaultHostEncoding: raw.defaultHostEncoding?.trim() || DEFAULT_PREFS.defaultHostEncoding,
    defaultHostCompression:
      typeof raw.defaultHostCompression === 'boolean'
        ? raw.defaultHostCompression
        : DEFAULT_PREFS.defaultHostCompression,
    defaultHostFollowCwd:
      typeof raw.defaultHostFollowCwd === 'boolean'
        ? raw.defaultHostFollowCwd
        : DEFAULT_PREFS.defaultHostFollowCwd,
    defaultHostOpenFiles:
      typeof raw.defaultHostOpenFiles === 'boolean'
        ? raw.defaultHostOpenFiles
        : DEFAULT_PREFS.defaultHostOpenFiles,
    defaultHostOpenMonitor:
      typeof raw.defaultHostOpenMonitor === 'boolean'
        ? raw.defaultHostOpenMonitor
        : DEFAULT_PREFS.defaultHostOpenMonitor,
    keybindings:
      raw.keybindings && typeof raw.keybindings === 'object' ? { ...raw.keybindings } : {},
    bookmarks: normalizeBookmarks(raw.bookmarks),
    terminalHighlightEnabled:
      typeof raw.terminalHighlightEnabled === 'boolean'
        ? raw.terminalHighlightEnabled
        : DEFAULT_PREFS.terminalHighlightEnabled,
    terminalHighlightRules: normalizeHighlightRules(raw.terminalHighlightRules)
  }
}

function compareGroups(a: Group, b: Group): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder
  return a.name.localeCompare(b.name, 'zh-CN')
}

/**
 * 按 parentId 构建多级分组树，容错悬空父节点与循环引用，并统计直属/累计主机数量。
 */
export function buildGroupTree(groups: Group[], hosts: HostSummary[]): GroupTreeNode[] {
  const directCount = new Map<string, number>()
  for (const h of hosts) {
    if (!h.groupId) continue
    directCount.set(h.groupId, (directCount.get(h.groupId) ?? 0) + 1)
  }

  const byId = new Map<string, Group>()
  for (const g of groups) byId.set(g.id, g)

  const childrenMap = new Map<string, Group[]>()
  const roots: Group[] = []

  const hasCycleToSelf = (groupId: string): boolean => {
    const visited = new Set<string>([groupId])
    let cur = byId.get(groupId)?.parentId
    while (cur) {
      if (visited.has(cur)) return true
      visited.add(cur)
      cur = byId.get(cur)?.parentId
    }
    return false
  }

  for (const g of groups) {
    const pid = g.parentId?.trim() || ''
    if (!pid || !byId.has(pid) || pid === g.id || hasCycleToSelf(g.id)) {
      roots.push(g)
    } else {
      const list = childrenMap.get(pid) ?? []
      list.push(g)
      childrenMap.set(pid, list)
    }
  }

  roots.sort(compareGroups)
  for (const list of childrenMap.values()) list.sort(compareGroups)

  const buildNode = (group: Group, depth: number): GroupTreeNode => {
    const childGroups = childrenMap.get(group.id) ?? []
    const children = childGroups.map((child) => buildNode(child, depth + 1))
    const direct = directCount.get(group.id) ?? 0
    const total = children.reduce((sum, c) => sum + c.totalHostCount, direct)
    return {
      group,
      depth,
      children,
      directHostCount: direct,
      totalHostCount: total
    }
  }

  return roots.map((g) => buildNode(g, 0))
}

/**
 * 收集指定分组及其全部子孙分组 ID（含自身），用于选中父分组时展示全量下属主机。
 */
export function collectDescendantGroupIds(groups: Group[], rootGroupId: string): Set<string> {
  const result = new Set<string>([rootGroupId])
  let expanded = true
  while (expanded) {
    expanded = false
    for (const g of groups) {
      if (g.parentId && result.has(g.parentId) && !result.has(g.id)) {
        result.add(g.id)
        expanded = true
      }
    }
  }
  return result
}

export interface HostsState {
  groups: Group[]
  hosts: HostSummary[]
  prefs: AppPrefs
  loading: boolean
  selectedNav: NavKey
  searchQuery: string
  searchScope: SearchScope
  challengeQueue: HostKeyChallenge[]
  setSelectedNav: (nav: NavKey) => void
  setSearchQuery: (q: string) => void
  setSearchScope: (scope: SearchScope) => void
  initEvents: () => void
  disposeEvents: () => void
  refreshList: () => Promise<void>
  saveGroup: (group: Group) => Promise<Group>
  deleteGroup: (groupId: string) => Promise<void>
  saveHost: (cfg: HostConfig) => Promise<HostSummary>
  deleteHost: (hostId: string) => Promise<void>
  duplicateHost: (hostId: string) => Promise<HostSummary>
  toggleFavorite: (host: HostSummary) => Promise<void>
  markHostConnected: (hostId: string) => void
  updateHostBookmarks: (hostId: string, bookmarks: string[]) => Promise<HostSummary>
  parseOpenSSHConfig: () => Promise<SshConfigCandidate[]>
  importOpenSSHConfigs: (items: SshConfigCandidate[], groupId?: string) => Promise<HostSummary[]>
  exportHostsJSON: (includeSecrets?: boolean) => Promise<string>
  importHostsJSON: (rawJSON: string) => Promise<number>
  updatePrefs: (patch: Partial<AppPrefs>) => Promise<void>
  probeHosts: (hostIds: string[], includeMetrics?: boolean) => Promise<void>
  syncProbingLoop: (hostIds: string[]) => Promise<void>
  stopProbingLoop: () => Promise<void>
  enqueueChallenge: (challenge: HostKeyChallenge) => void
  resolveChallenge: (challengeId: string, accept: boolean) => Promise<void>
}

let unsubEvents: Array<() => void> = []
let initialNavApplied = false

export const useHostsStore = create<HostsState>((set, get) => ({
  groups: [],
  hosts: [],
  prefs: normalizeAppPrefs(DEFAULT_PREFS),
  loading: false,
  selectedNav: 'all',
  searchQuery: '',
  searchScope: 'current',
  challengeQueue: [],

  setSelectedNav: (selectedNav) => set({ selectedNav }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setSearchScope: (searchScope) => set({ searchScope }),

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<HostKeyChallenge>('hostkey:challenge', (challenge) => {
        set((s) => {
          if (s.challengeQueue.some((c) => c.challengeId === challenge.challengeId)) return s
          return { challengeQueue: [...s.challengeQueue, challenge] }
        })
      })
    )
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
  },

  refreshList: async () => {
    set({ loading: true })
    try {
      const payload = await backendApi.listHosts()
      const groups = payload.groups ?? []
      const hosts = payload.hosts ?? []
      const prefs = normalizeAppPrefs(payload.prefs)
      set((s) => {
        let nav = s.selectedNav
        // First load after startup opens the first group instead of "all hosts".
        if (!initialNavApplied) {
          initialNavApplied = true
          if (nav === 'all') nav = buildGroupTree(groups, hosts)[0]?.group.id ?? 'all'
        }
        if (
          nav !== 'all' &&
          nav !== 'favorites' &&
          nav !== 'recent' &&
          nav !== 'frequent' &&
          !groups.some((g) => g.id === nav)
        ) {
          nav = 'all'
        }
        return { groups, hosts, prefs, selectedNav: nav, loading: false }
      })
    } catch (err) {
      set({ loading: false })
      throw err
    }
  },

  saveGroup: async (group) => {
    const saved = await backendApi.saveGroup(group)
    await get().refreshList()
    return saved
  },

  deleteGroup: async (groupId) => {
    await backendApi.deleteGroup(groupId)
    if (get().selectedNav === groupId) set({ selectedNav: 'all' })
    await get().refreshList()
  },

  saveHost: async (cfg) => {
    const saved = await backendApi.saveHost(cfg)
    await get().refreshList()
    return saved
  },

  deleteHost: async (hostId) => {
    await backendApi.deleteHost(hostId)
    useHostProbesStore.getState().removeProbe(hostId)
    await get().refreshList()
  },

  duplicateHost: async (hostId) => {
    const copy = await backendApi.duplicateHost(hostId)
    await get().refreshList()
    return copy
  },

  toggleFavorite: async (host) => {
    const next = !host.favorite
    set((s) => ({
      hosts: s.hosts.map((h) => (h.id === host.id ? { ...h, favorite: next } : h))
    }))
    try {
      await backendApi.toggleFavorite(host.id, next)
    } catch (err) {
      set((s) => ({
        hosts: s.hosts.map((h) => (h.id === host.id ? { ...h, favorite: host.favorite } : h))
      }))
      throw err
    }
  },

  markHostConnected: (hostId) => {
    if (!hostId) return
    const now = Date.now()
    set((s) => {
      if (!s.hosts.some((h) => h.id === hostId)) return s
      return {
        hosts: s.hosts.map((h) =>
          h.id === hostId ? { ...h, useCount: (h.useCount || 0) + 1, lastConnectedAt: now } : h
        )
      }
    })
  },

  updateHostBookmarks: async (hostId, bookmarks) => {
    const cleaned = Array.from(
      new Set(bookmarks.map((b) => b.trim()).filter(Boolean))
    )
    const updated = await backendApi.updateHostBookmarks(hostId, cleaned)
    set((s) => ({
      hosts: s.hosts.map((h) => (h.id === hostId ? updated : h))
    }))
    return updated
  },

  parseOpenSSHConfig: () => backendApi.parseOpenSSHConfig(),

  importOpenSSHConfigs: async (items, groupId = '') => {
    const created = await backendApi.importOpenSSHConfigs(items, groupId)
    await get().refreshList()
    return created ?? []
  },

  exportHostsJSON: (includeSecrets = false) => backendApi.exportHostsJSON(includeSecrets),

  importHostsJSON: async (rawJSON) => {
    const importedCount = await backendApi.importHostsJSON(rawJSON)
    if (importedCount > 0) {
      await get().refreshList()
    }
    return importedCount
  },

  updatePrefs: async (patch) => {
    const next = normalizeAppPrefs({ ...get().prefs, ...patch })
    set({ prefs: next })
    await backendApi.saveAppPrefs(next)
  },

  probeHosts: async (hostIds, includeMetrics) => {
    if (hostIds.length === 0) return
    const withMetrics = includeMetrics ?? get().prefs.showHostMetrics
    const results = await backendApi.probeHostsOnce(hostIds, withMetrics)
    if (!results || results.length === 0) return
    useHostProbesStore.getState().applyBatch(results)
  },

  syncProbingLoop: async (hostIds) => {
    if (hostIds.length === 0) {
      await backendApi.stopHostProbing()
      return
    }
    await backendApi.startHostProbing(hostIds, get().prefs.showHostMetrics)
  },

  stopProbingLoop: async () => {
    await backendApi.stopHostProbing()
  },

  enqueueChallenge: (challenge) => {
    set((s) => {
      if (s.challengeQueue.some((c) => c.challengeId === challenge.challengeId)) return s
      return { challengeQueue: [...s.challengeQueue, challenge] }
    })
  },

  resolveChallenge: async (challengeId, accept) => {
    await backendApi.respondHostKey(challengeId, accept)
    set((s) => ({
      challengeQueue: s.challengeQueue.filter((c) => c.challengeId !== challengeId)
    }))
  }
}))

export function selectFilteredHosts(
  state: Pick<HostsState, 'groups' | 'hosts' | 'selectedNav' | 'searchQuery' | 'searchScope'>
): HostSummary[] {
  let base: HostSummary[]
  if (state.searchQuery.trim() && state.searchScope === 'all') {
    base = state.hosts
  } else if (state.selectedNav === 'all') {
    base = state.hosts
  } else if (state.selectedNav === 'favorites') {
    base = state.hosts.filter((h) => h.favorite)
  } else if (state.selectedNav === 'recent') {
    base = [...state.hosts]
      .filter((h) => h.lastConnectedAt > 0)
      .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
      .slice(0, 15)
  } else if (state.selectedNav === 'frequent') {
    base = [...state.hosts]
      .filter((h) => h.useCount > 0)
      .sort((a, b) => b.useCount - a.useCount)
      .slice(0, 15)
  } else {
    const groupIds = collectDescendantGroupIds(state.groups, state.selectedNav)
    base = state.hosts.filter((h) => groupIds.has(h.groupId))
  }

  const q = state.searchQuery.trim().toLowerCase()
  if (!q) return base
  return base.filter((h) => {
    if (
      h.name.toLowerCase().includes(q) ||
      h.host.toLowerCase().includes(q) ||
      h.username.toLowerCase().includes(q) ||
      h.note.toLowerCase().includes(q) ||
      `${h.username}@${h.host}`.toLowerCase().includes(q)
    ) {
      return true
    }
    if (h.tags && h.tags.some((t) => t.toLowerCase().includes(q))) {
      return true
    }
    return false
  })
}
