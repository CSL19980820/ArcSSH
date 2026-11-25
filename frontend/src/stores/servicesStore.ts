import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import type { MountedService, ServiceDiscovery, ServiceProbeResult } from '@/types/arcssh'

interface ServicesState {
  services: MountedService[]
  probes: Record<string, ServiceProbeResult>
  loading: boolean
  probing: boolean
  discovering: boolean
  discoveryResult: ServiceDiscovery | null
  filterHostId: string
  initEvents: () => void
  disposeEvents: () => void
  setFilterHostId: (hostId: string) => void
  refreshServices: (hostId?: string) => Promise<void>
  saveService: (svc: MountedService) => Promise<MountedService>
  deleteService: (serviceId: string) => Promise<void>
  discoverHost: (hostId: string) => Promise<ServiceDiscovery>
  probeOnce: (serviceIds: string[]) => Promise<void>
  syncProbingLoop: (serviceIds: string[], intervalMs?: number) => Promise<void>
}

let unsubEvents: Array<() => void> = []

export const useServicesStore = create<ServicesState>((set, get) => ({
  services: [],
  probes: {},
  loading: false,
  probing: false,
  discovering: false,
  discoveryResult: null,
  filterHostId: '',

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<ServiceProbeResult>('service:probe', (res) => {
        set((s) => ({
          probes: { ...s.probes, [res.serviceId]: res }
        }))
      })
    )
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
  },

  setFilterHostId: (filterHostId) => set({ filterHostId }),

  refreshServices: async (hostId = '') => {
    set({ loading: true })
    try {
      const list = await backendApi.listMountedServices(hostId)
      set({ services: list ?? [], loading: false })
    } catch (err) {
      set({ loading: false })
      throw err
    }
  },

  saveService: async (svc) => {
    const saved = await backendApi.saveMountedService(svc)
    await get().refreshServices()
    return saved
  },

  deleteService: async (serviceId) => {
    await backendApi.deleteMountedService(serviceId)
    set((s) => {
      const next = { ...s.probes }
      delete next[serviceId]
      return {
        services: s.services.filter((item) => item.id !== serviceId),
        probes: next
      }
    })
  },

  discoverHost: async (hostId) => {
    set({ discovering: true })
    try {
      const res = await backendApi.discoverHostServices(hostId)
      set({ discoveryResult: res, discovering: false })
      return res
    } catch (err) {
      set({ discovering: false })
      throw err
    }
  },

  probeOnce: async (serviceIds) => {
    if (serviceIds.length === 0) return
    set({ probing: true })
    try {
      const list = await backendApi.probeServicesOnce(serviceIds)
      if (list) {
        set((s) => {
          const next = { ...s.probes }
          for (const item of list) next[item.serviceId] = item
          return { probes: next }
        })
      }
    } finally {
      set({ probing: false })
    }
  },

  syncProbingLoop: async (serviceIds, intervalMs = 10000) => {
    if (serviceIds.length === 0) {
      await backendApi.stopServiceProbing()
      return
    }
    await backendApi.startServiceProbing(serviceIds, intervalMs)
  }
}))
