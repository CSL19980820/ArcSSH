import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import type {
  McpApprovalRequest,
  McpApprovalResolvedEvent,
  McpAuditEntry,
  McpPolicy,
  McpStatus
} from '@/types/arcssh'

interface McpState {
  policy: McpPolicy | null
  status: McpStatus | null
  audit: McpAuditEntry[]
  pendingApprovals: McpApprovalRequest[]
  loading: boolean
  saving: boolean
  initEvents: () => void
  disposeEvents: () => void
  hydrateApprovals: () => Promise<void>
  loadAll: () => Promise<void>
  savePolicy: (policy: McpPolicy) => Promise<McpPolicy>
  rotateToken: () => Promise<McpStatus>
  refreshAudit: (limit?: number) => Promise<void>
  respondApproval: (requestId: string, decision: 'once' | 'hour' | 'deny') => Promise<void>
}

let unsubEvents: Array<() => void> = []

export const useMcpStore = create<McpState>((set, get) => ({
  policy: null,
  status: null,
  audit: [],
  pendingApprovals: [],
  loading: false,
  saving: false,

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<McpApprovalRequest>('mcp:approval', (req) => {
        set((s) => {
          if (s.pendingApprovals.some((a) => a.requestId === req.requestId)) return s
          return { pendingApprovals: [...s.pendingApprovals, req] }
        })
      }),
      onEvent<McpApprovalResolvedEvent>('mcp:approval:resolved', (ev) => {
        set((s) => ({
          pendingApprovals: s.pendingApprovals.filter((a) => a.requestId !== ev.requestId)
        }))
        void get().refreshAudit()
      })
    )
    void get().hydrateApprovals()
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
  },

  hydrateApprovals: async () => {
    try {
      const list = await backendApi.listPendingMcpApprovals()
      if (list && list.length > 0) {
        set((s) => {
          const seen = new Set(s.pendingApprovals.map((a) => a.requestId))
          const merged = [...s.pendingApprovals]
          for (const item of list) {
            if (!seen.has(item.requestId)) merged.push(item)
          }
          return { pendingApprovals: merged }
        })
      }
    } catch {
      // Ignore startup error if bridge not active yet
    }
  },

  loadAll: async () => {
    set({ loading: true })
    try {
      const [policy, status, audit] = await Promise.all([
        backendApi.getMcpPolicy(),
        backendApi.getMcpStatus(),
        backendApi.listMcpAudit(100)
      ])
      set({
        policy,
        status,
        audit: audit ?? [],
        loading: false
      })
    } catch (err) {
      set({ loading: false })
      throw err
    }
  },

  savePolicy: async (policy) => {
    set({ saving: true })
    try {
      const saved = await backendApi.saveMcpPolicy(policy)
      const status = await backendApi.getMcpStatus()
      set({ policy: saved, status, saving: false })
      return saved
    } catch (err) {
      set({ saving: false })
      throw err
    }
  },

  rotateToken: async () => {
    const status = await backendApi.rotateMcpHttpToken()
    set({ status })
    return status
  },

  refreshAudit: async (limit = 100) => {
    try {
      const audit = await backendApi.listMcpAudit(limit)
      set({ audit: audit ?? [] })
    } catch {
      // Surface manual refresh errors in callers when needed
    }
  },

  respondApproval: async (requestId, decision) => {
    await backendApi.respondMcpApproval(requestId, decision)
    set((s) => ({
      pendingApprovals: s.pendingApprovals.filter((a) => a.requestId !== requestId)
    }))
    void get().refreshAudit()
  }
}))
