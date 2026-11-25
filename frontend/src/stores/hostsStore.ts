import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import type {
  AppPrefs,
  Group,
  HostConfig,
  HostKeyChallenge,
  HostProbeResult,
  HostSummary
} from '@/types/arcssh'

export type NavKey = 'all' | 'favorites' | 'recent' | 'frequent' | string
export type SearchScope = 'current' | 'all'

const DEFAULT_PREFS: AppPrefs = {
  theme: 'obsidian',
  accentColor: '',
  uiFontFamily: "'Inter', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif",
  uiFontSize: 13,
  uiDensity: 'compact',
  terminalLineHeight: 1.25,
  terminalCursorStyle: 'block',
  maxEditFileSizeMB: 5,
  privacyMask: true,
  showHostMetrics: false,
  sidebarCollapsed: false,
  fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace",
  fontSize: 14,
  scrollback: 3000,
  visibleColumns: ['favorite', 'os', 'latency', 'name', 'address', 'metrics', 'note', 'actions']
}

interface HostsState {
  groups: Group[]
  hosts: HostSummary[]
  prefs: AppPrefs
  loading: boolean
  selectedNav: NavKey
  searchQuery: string
  searchScope: SearchScope
  probes: Record<string, HostProbeResult>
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
  updatePrefs: (patch: Partial<AppPrefs>) => Promise<void>
  probeHosts: (hostIds: string[], includeMetrics?: boolean) => Promise<void>
  syncProbingLoop: (hostIds: string[]) => Promise<void>
  enqueueChallenge: (challenge: HostKeyChallenge) => void
  resolveChallenge: (challengeId: string, accept: boolean) => Promise<void>
}

let unsubEvents: Array<() => void> = []

export const useHostsStore = create<HostsState>((set, get) => ({
  groups: [],
  hosts: [],
  prefs: { ...DEFAULT_PREFS },
  loading: false,
  selectedNav: 'all',
  searchQuery: '',
  searchScope: 'current',
  probes: {},
  challengeQueue: [],

  setSelectedNav: (selectedNav) => set({ selectedNav }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setSearchScope: (searchScope) => set({ searchScope }),

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<HostProbeResult>('host:probe', (result) => {
        set((s) => ({
          probes: { ...s.probes, [result.hostId]: result }
        }))
      }),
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
      const prefs = { ...DEFAULT_PREFS, ...(payload.prefs ?? {}) }
      set((s) => {
        let nav = s.selectedNav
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
    set((s) => {
      const nextProbes = { ...s.probes }
      delete nextProbes[hostId]
      return { probes: nextProbes }
    })
    await get().refreshList()
  },

  duplicateHost: async (hostId) => {
    const copy = await backendApi.duplicateHost(hostId)
    await get().refreshList()
    return copy
  },

  toggleFavorite: async (host) => {
    const next = !host.favorite
    await backendApi.toggleFavorite(host.id, next)
    set((s) => ({
      hosts: s.hosts.map((h) => (h.id === host.id ? { ...h, favorite: next } : h))
    }))
  },

  updatePrefs: async (patch) => {
    const next: AppPrefs = { ...get().prefs, ...patch }
    set({ prefs: next })
    await backendApi.saveAppPrefs(next)
  },

  probeHosts: async (hostIds, includeMetrics) => {
    if (hostIds.length === 0) return
    const withMetrics = includeMetrics ?? get().prefs.showHostMetrics
    const results = await backendApi.probeHostsOnce(hostIds, withMetrics)
    if (!results) return
    set((s) => {
      const next = { ...s.probes }
      for (const r of results) next[r.hostId] = r
      return { probes: next }
    })
  },

  syncProbingLoop: async (hostIds) => {
    if (hostIds.length === 0) {
      await backendApi.stopHostProbing()
      return
    }
    await backendApi.startHostProbing(hostIds, get().prefs.showHostMetrics)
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

export function selectFilteredHosts(state: HostsState): HostSummary[] {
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
    base = state.hosts.filter((h) => h.groupId === state.selectedNav)
  }

  const q = state.searchQuery.trim().toLowerCase()
  if (!q) return base
  return base.filter(
    (h) =>
      h.name.toLowerCase().includes(q) ||
      h.host.toLowerCase().includes(q) ||
      h.username.toLowerCase().includes(q) ||
      h.note.toLowerCase().includes(q) ||
      `${h.username}@${h.host}`.toLowerCase().includes(q)
  )
}
