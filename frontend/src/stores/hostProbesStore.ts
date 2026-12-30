import { create } from 'zustand'
import { onEvent } from '@/api/backend'
import type { HostProbeResult } from '@/types/arcssh'

interface HostProbesState {
  probes: Record<string, HostProbeResult>
  initEvents: () => void
  disposeEvents: () => void
  applyOne: (res: HostProbeResult) => void
  applyBatch: (list: HostProbeResult[]) => void
  removeProbes: (hostIds: string[]) => void
  clearProbes: () => void
}

let unsubEvents: Array<() => void> = []

// A reachable host whose metric sample failed once (slow command, transient
// timeout) keeps its last metrics for a few rounds instead of flashing to "—".
// Likewise, a single transient reachability timeout on a previously online host
// is absorbed for 1 round before flipping the row to offline.
const METRICS_KEEP_ROUNDS = 3
const REACHABLE_GRACE_ROUNDS = 1
const metricsMissRounds = new Map<string, number>()
const offlineMissRounds = new Map<string, number>()

function mergeProbe(prev: HostProbeResult | undefined, next: HostProbeResult): HostProbeResult {
  if (!next.reachable) {
    if (prev?.reachable) {
      const offlineMisses = (offlineMissRounds.get(next.hostId) ?? 0) + 1
      if (offlineMisses <= REACHABLE_GRACE_ROUNDS) {
        offlineMissRounds.set(next.hostId, offlineMisses)
        return {
          ...prev,
          error: next.error || prev.error
        }
      }
    }
    offlineMissRounds.delete(next.hostId)
    metricsMissRounds.delete(next.hostId)
    return next
  }

  offlineMissRounds.delete(next.hostId)
  if (next.metrics) {
    metricsMissRounds.delete(next.hostId)
    return next
  }
  if (!prev?.metrics) return next
  const misses = (metricsMissRounds.get(next.hostId) ?? 0) + 1
  if (misses > METRICS_KEEP_ROUNDS) {
    metricsMissRounds.delete(next.hostId)
    return next
  }
  metricsMissRounds.set(next.hostId, misses)
  return { ...next, metrics: prev.metrics, osName: next.osName || prev.osName }
}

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
      probes: { ...s.probes, [res.hostId]: mergeProbe(s.probes[res.hostId], res) }
    }))
  },

  applyBatch: (list) => {
    if (!list || list.length === 0) return
    set((s) => {
      const next = { ...s.probes }
      let changed = false
      for (const item of list) {
        if (!item?.hostId) continue
        next[item.hostId] = mergeProbe(s.probes[item.hostId], item)
        changed = true
      }
      return changed ? { probes: next } : s
    })
  },

  removeProbes: (hostIds) => {
    const { probes } = get()
    let next: typeof probes | undefined
    for (const id of hostIds) {
      metricsMissRounds.delete(id)
      offlineMissRounds.delete(id)
      if (!(id in probes)) continue
      next ??= { ...probes }
      delete next[id]
    }
    if (next) set({ probes: next })
  },

  clearProbes: () => {
    metricsMissRounds.clear()
    offlineMissRounds.clear()
    if (Object.keys(get().probes).length === 0) return
    set({ probes: {} })
  }
}))
