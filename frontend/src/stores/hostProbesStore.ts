import { create } from 'zustand'
import { onEvent } from '@/api/backend'
import type { HostProbeResult } from '@/types/arcssh'

interface HostProbesState {
  probes: Record<string, HostProbeResult>
  initEvents: () => void
  disposeEvents: () => void
  applyOne: (res: HostProbeResult) => void
  applyBatch: (list: HostProbeResult[]) => void
  removeProbe: (hostId: string) => void
  clearProbes: () => void
}

let unsubEvents: Array<() => void> = []

export const useHostProbesStore = create<HostProbesState>((set, get) => ({
  probes: {},

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<HostProbeResult>('host:probe', (res) => {
        if (!res?.hostId) return
        get().applyOne(res)
      }),
      onEvent<HostProbeResult[]>('host:probe:batch', (list) => {
        if (!Array.isArray(list) || list.length === 0) return
        get().applyBatch(list)
      })
    )
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
  },

  applyOne: (res) => {
    if (!res?.hostId) return
    set((s) => ({
      probes: { ...s.probes, [res.hostId]: res }
    }))
  },

  applyBatch: (list) => {
    if (!list || list.length === 0) return
    set((s) => {
      const next = { ...s.probes }
      let changed = false
      for (const item of list) {
        if (!item?.hostId) continue
        next[item.hostId] = item
        changed = true
      }
      return changed ? { probes: next } : s
    })
  },

  removeProbe: (hostId) => {
    if (!hostId || !(hostId in get().probes)) return
    set((s) => {
      const next = { ...s.probes }
      delete next[hostId]
      return { probes: next }
    })
  },

  clearProbes: () => {
    if (Object.keys(get().probes).length === 0) return
    set({ probes: {} })
  }
}))
