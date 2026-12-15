import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import type {
  AgentDriverConfig,
  AgentEnvironmentCheck,
  AgentModelListResult,
  AiMessage,
  AiRunStatus,
  AiRunStatusEvent,
  AiSessionSummary,
  AutoDetectDriversResult,
  PiConfigSaveRequest,
  PiConfigView,
  PiModelInfo,
  PiRunEvent,
  PiRunRequest,
  PiSkillInfo,
  PiStatus
} from '@/types/arcssh'

export interface PiToolCallItem {
  toolCallId: string
  toolName: string
  argsJson: string
  resultText: string
  isError: boolean
  done: boolean
}

export interface PiChatMessage {
  id: string
  role: 'user' | 'assistant'
  runId?: string
  text: string
  thinking: string
  toolCalls: PiToolCallItem[]
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  usageIncomplete?: boolean
  runStatus?: AiRunStatus
  runDetail?: string
  runToolName?: string
  elapsedMs?: number
  startedAt?: number
  error?: string
  status: 'streaming' | 'done' | 'aborted' | 'error'
  createdAt?: number
}

export interface AskAiPayload {
  text: string
  sessionId?: string
  hostId?: string
  hostName?: string
  cwd?: string
  autoSend?: boolean
}

export interface AgentInstallGuide {
  toolId: string
  installCmd: string
  hint: string
}

interface WailsBridgeWindow {
  go?: {
    main?: {
      App?: Record<string, (...args: unknown[]) => Promise<unknown>>
    }
  }
}

async function invokeBackend<T>(method: string, ...args: unknown[]): Promise<T> {
  const app = (window as unknown as WailsBridgeWindow).go?.main?.App
  if (app && typeof app[method] === 'function') {
    return (await app[method](...args)) as T
  }
  const resp = await fetch(`/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ args })
  })
  const rawText = await resp.text()
  let parsed: { data?: T; error?: string } = {}
  if (rawText) {
    parsed = JSON.parse(rawText) as { data?: T; error?: string }
  }
  if (!resp.ok || parsed.error) {
    throw new Error(parsed.error || `请求失败 (${resp.status})`)
  }
  return parsed.data as T
}

function mapPersistedMessages(list: AiMessage[] | null | undefined): PiChatMessage[] {
  if (!Array.isArray(list)) return []
  return list
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m, idx) => ({
      id: m.id || `hist-${idx}-${m.createdAt || Date.now()}`,
      role: m.role === 'user' ? 'user' : 'assistant',
      text: m.content ?? '',
      thinking: m.thinking ?? '',
      toolCalls: (m.toolCalls ?? []).map((tc, tIdx) => ({
        toolCallId: tc.id || `tc-${idx}-${tIdx}`,
        toolName: tc.name || 'tool',
        argsJson: tc.argsJson || '{}',
        resultText: tc.resultText || '',
        isError: Boolean(tc.isError || tc.status === 'error'),
        done: tc.status !== 'running'
      })),
      status: 'done',
      createdAt: m.createdAt
    }))
}

function deriveSessionTitle(prompt: string): string {
  const firstLine = prompt
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((s) => s.trim())
    .find(Boolean)
  if (!firstLine) return '新对话'
  return firstLine.length > 26 ? `${firstLine.slice(0, 26)}…` : firstLine
}

interface PiState {
  config: PiConfigView | null
  status: PiStatus | null
  envCheck: AgentEnvironmentCheck | null
  envLoading: boolean
  autoDetecting: boolean
  drivers: AgentDriverConfig[]
  activeDriverId: string
  sessions: AiSessionSummary[]
  sessionsLoading: boolean
  activeSessionId: string | null
  sessionSearch: string
  models: PiModelInfo[]
  modelResult: AgentModelListResult | null
  modelsLoading: boolean
  skills: PiSkillInfo[]
  skillsLoading: boolean
  messages: PiChatMessage[]
  selectedHostIds: string[]
  selectedModel: string
  selectedThinking: string
  activeRunId: string | null
  running: boolean
  pendingAskAi: AskAiPayload | null
  initEvents: () => void
  disposeEvents: () => void
  setSelectedHostIds: (ids: string[]) => void
  toggleHostId: (id: string) => void
  setSelectedModel: (model: string) => void
  setSelectedThinking: (level: string) => void
  setSessionSearch: (query: string) => void
  loadStatusAndConfig: () => Promise<void>
  detectEnvironment: () => Promise<AgentEnvironmentCheck>
  autoDetectDrivers: () => Promise<AutoDetectDriversResult>
  getInstallGuide: (toolId: string) => Promise<AgentInstallGuide>
  loadDrivers: () => Promise<AgentDriverConfig[]>
  saveDriver: (driver: AgentDriverConfig) => Promise<PiConfigView>
  deleteDriver: (id: string) => Promise<PiConfigView>
  setActiveDriver: (id: string) => Promise<PiConfigView>
  saveDriverModel: (driverId: string, model: string, thinking?: string) => Promise<PiConfigView>
  loadSessions: (query?: string) => Promise<AiSessionSummary[]>
  createSession: (title?: string, hostId?: string, driverId?: string) => Promise<AiSessionSummary>
  selectSession: (id: string) => Promise<void>
  renameSession: (id: string, title: string) => Promise<AiSessionSummary>
  deleteSession: (id: string) => Promise<void>
  undoLastTurn: () => Promise<void>
  saveConfig: (req: PiConfigSaveRequest) => Promise<PiConfigView>
  setAllowWrites: (allowWrites: boolean) => Promise<PiConfigView>
  loadModels: (driverId?: string, forceRefresh?: boolean) => Promise<AgentModelListResult>
  loadSkills: () => Promise<PiSkillInfo[]>
  setSkillEnabled: (id: string, enabled: boolean) => Promise<PiSkillInfo[]>
  importSkillDialog: () => Promise<PiSkillInfo[]>
  deleteCustomSkill: (id: string) => Promise<PiSkillInfo[]>
  readSkillContent: (id: string) => Promise<string>
  queueAskAi: (payload: AskAiPayload) => void
  consumePendingAskAi: () => AskAiPayload | null
  startRun: (prompt: string, activeHostId: string, contextSummary: string, hostIdsOverride?: string[]) => Promise<void>
  abortRun: () => Promise<void>
  clearMessages: () => void
}

let unsubEvents: Array<() => void> = []
const earlyEventBuffer = new Map<string, PiRunEvent[]>()
const earlyStatusBuffer = new Map<string, AiRunStatusEvent[]>()

function applyStatusToMessage(msg: PiChatMessage, ev: AiRunStatusEvent): PiChatMessage {
  const usage = ev.usage
  const hasUsage = Boolean(usage)
  const isFinal = ev.status === 'completed' || ev.status === 'stopped' || ev.status === 'failed'
  return {
    ...msg,
    runStatus: ev.status,
    runDetail: ev.detail ?? msg.runDetail,
    runToolName: ev.toolName ?? msg.runToolName,
    elapsedMs:
      typeof ev.elapsedMs === 'number' && ev.elapsedMs >= 0
        ? ev.elapsedMs
        : isFinal && msg.startedAt
          ? Math.max(0, Date.now() - msg.startedAt)
          : msg.elapsedMs,
    inputTokens: hasUsage && usage?.inputTokens != null ? usage.inputTokens : msg.inputTokens,
    outputTokens: hasUsage && usage?.outputTokens != null ? usage.outputTokens : msg.outputTokens,
    totalTokens: hasUsage && usage?.totalTokens != null ? usage.totalTokens : msg.totalTokens,
    usageIncomplete:
      typeof ev.usageIncomplete === 'boolean' ? ev.usageIncomplete : msg.usageIncomplete,
    error: ev.error || msg.error
  }
}

function applyEventToMessage(msg: PiChatMessage, ev: PiRunEvent): PiChatMessage {
  switch (ev.type) {
    case 'thinking_delta':
      return { ...msg, thinking: msg.thinking + (ev.text ?? '') }
    case 'text_delta':
      return { ...msg, text: msg.text + (ev.text ?? '') }
    case 'tool_call_start': {
      const id = ev.toolCallId || `${ev.toolName}-${msg.toolCalls.length + 1}`
      const nextCalls = [...msg.toolCalls]
      if (!nextCalls.some((c) => c.toolCallId === id)) {
        nextCalls.push({
          toolCallId: id,
          toolName: ev.toolName || 'tool',
          argsJson: ev.argsJson || '{}',
          resultText: '',
          isError: false,
          done: false
        })
      }
      return { ...msg, toolCalls: nextCalls }
    }
    case 'tool_call_end': {
      const id = ev.toolCallId || ''
      const nextCalls = msg.toolCalls.map((c) =>
        (id ? c.toolCallId === id : c.toolName === ev.toolName && !c.done)
          ? {
              ...c,
              resultText: ev.resultText ?? '',
              isError: Boolean(ev.isError),
              done: true
            }
          : c
      )
      return { ...msg, toolCalls: nextCalls }
    }
    case 'agent_end':
      return {
        ...msg,
        inputTokens: ev.inputTokens ?? msg.inputTokens,
        outputTokens: ev.outputTokens ?? msg.outputTokens,
        status: msg.error ? 'error' : 'done'
      }
    case 'error':
      return {
        ...msg,
        error: ev.error || ev.text || '执行失败',
        status: 'error'
      }
    default:
      return msg
  }
}

export const usePiStore = create<PiState>((set, get) => ({
  config: null,
  status: null,
  envCheck: null,
  envLoading: false,
  autoDetecting: false,
  drivers: [],
  activeDriverId: '',
  sessions: [],
  sessionsLoading: false,
  activeSessionId: null,
  sessionSearch: '',
  models: [],
  modelResult: null,
  modelsLoading: false,
  skills: [],
  skillsLoading: false,
  messages: [],
  selectedHostIds: [],
  selectedModel: '',
  selectedThinking: '',
  activeRunId: null,
  running: false,
  pendingAskAi: null,

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<PiRunEvent>('pi:event', (ev) => {
        const hasMsg = get().messages.some((m) => m.role === 'assistant' && m.runId === ev.runId)
        if (!hasMsg) {
          const list = earlyEventBuffer.get(ev.runId) ?? []
          list.push(ev)
          earlyEventBuffer.set(ev.runId, list)
          return
        }
        const settled = ev.type === 'agent_end' || ev.type === 'error'
        set((s) => {
          const nextMsgs = s.messages.map((m) => {
            if (m.role !== 'assistant' || m.runId !== ev.runId) return m
            const updated = applyEventToMessage(m, ev)
            if (!settled) return updated
            const finalRunStatus: AiRunStatus =
              updated.status === 'error'
                ? 'failed'
                : updated.runStatus === 'stopped'
                  ? 'stopped'
                  : 'completed'
            return {
              ...updated,
              runStatus: finalRunStatus,
              elapsedMs:
                updated.elapsedMs ??
                (updated.startedAt ? Math.max(0, Date.now() - updated.startedAt) : undefined)
            }
          })
          return {
            messages: nextMsgs,
            running: settled && s.activeRunId === ev.runId ? false : s.running,
            activeRunId: settled && s.activeRunId === ev.runId ? null : s.activeRunId
          }
        })
        if (settled) {
          void get().loadSessions(get().sessionSearch).catch(() => {})
        }
      }),
      onEvent<AiRunStatusEvent>('pi:status', (ev) => {
        if (!ev?.runId) return
        const hasMsg = get().messages.some((m) => m.role === 'assistant' && m.runId === ev.runId)
        if (!hasMsg) {
          const list = earlyStatusBuffer.get(ev.runId) ?? []
          list.push(ev)
          earlyStatusBuffer.set(ev.runId, list)
          return
        }
        set((s) => ({
          messages: s.messages.map((m) =>
            m.role === 'assistant' && m.runId === ev.runId ? applyStatusToMessage(m, ev) : m
          )
        }))
      })
    )
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
    earlyEventBuffer.clear()
    earlyStatusBuffer.clear()
  },

  setSelectedHostIds: (selectedHostIds) => set({ selectedHostIds }),

  toggleHostId: (id) =>
    set((s) => ({
      selectedHostIds: s.selectedHostIds.includes(id)
        ? s.selectedHostIds.filter((x) => x !== id)
        : [...s.selectedHostIds, id]
    })),

  setSelectedModel: (selectedModel) => set({ selectedModel }),
  setSelectedThinking: (selectedThinking) => set({ selectedThinking }),
  setSessionSearch: (sessionSearch) => set({ sessionSearch }),

  loadStatusAndConfig: async () => {
    const [config, status] = await Promise.all([
      backendApi.getPiConfig(),
      backendApi.checkPiStatus()
    ])
    const nextDrivers = config.drivers ?? []
    const nextActiveId = config.activeDriverId || ''
    const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
    set((s) => ({
      config,
      status,
      drivers: nextDrivers,
      activeDriverId: nextActiveId,
      selectedModel: activeDrv?.model || s.selectedModel || config.model || 'default',
      selectedThinking: activeDrv?.thinkingLevel || s.selectedThinking || config.thinkingLevel || 'medium'
    }))
  },

  detectEnvironment: async () => {
    set({ envLoading: true })
    try {
      const envCheck = await invokeBackend<AgentEnvironmentCheck>('DetectAgentEnvironment')
      set({ envCheck, envLoading: false })
      return envCheck
    } catch (err) {
      set({ envLoading: false })
      throw err
    }
  },

  autoDetectDrivers: async () => {
    set({ autoDetecting: true, envLoading: true })
    try {
      const res = await backendApi.autoDetectAgentDrivers()
      const status = await backendApi.checkPiStatus().catch(() => get().status)
      const nextDrivers = res.config.drivers ?? []
      const nextActiveId = res.config.activeDriverId || ''
      const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
      set((s) => ({
        config: res.config,
        envCheck: res.env,
        status,
        drivers: nextDrivers,
        activeDriverId: nextActiveId,
        selectedModel: activeDrv?.model || s.selectedModel || 'default',
        selectedThinking: activeDrv?.thinkingLevel || s.selectedThinking || 'medium',
        autoDetecting: false,
        envLoading: false
      }))
      return res
    } catch (err) {
      set({ autoDetecting: false, envLoading: false })
      throw err
    }
  },

  getInstallGuide: async (toolId) => {
    return invokeBackend<AgentInstallGuide>('GetAgentInstallGuide', toolId)
  },

  loadDrivers: async () => {
    const list = (await invokeBackend<AgentDriverConfig[]>('ListAgentDrivers')) ?? []
    set({ drivers: list })
    return list
  },

  saveDriver: async (driver) => {
    const saved = await invokeBackend<PiConfigView>('SaveAgentDriver', driver)
    const status = await backendApi.checkPiStatus().catch(() => get().status)
    const nextDrivers = saved.drivers ?? []
    const nextActiveId = saved.activeDriverId || ''
    const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
    set({
      config: saved,
      status,
      drivers: nextDrivers,
      activeDriverId: nextActiveId,
      selectedModel: activeDrv?.model || 'default',
      selectedThinking: activeDrv?.thinkingLevel || saved.thinkingLevel || 'medium'
    })
    return saved
  },

  deleteDriver: async (id) => {
    const saved = await invokeBackend<PiConfigView>('DeleteAgentDriver', id)
    const status = await backendApi.checkPiStatus().catch(() => get().status)
    const nextDrivers = saved.drivers ?? []
    const nextActiveId = saved.activeDriverId || ''
    const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
    set({
      config: saved,
      status,
      drivers: nextDrivers,
      activeDriverId: nextActiveId,
      modelResult: nextActiveId ? get().modelResult : null,
      models: nextActiveId ? get().models : [],
      selectedModel: activeDrv?.model || 'default',
      selectedThinking: activeDrv?.thinkingLevel || saved.thinkingLevel || 'medium'
    })
    return saved
  },

  setActiveDriver: async (id) => {
    const saved = await invokeBackend<PiConfigView>('SetActiveAgentDriver', id)
    const status = await backendApi.checkPiStatus().catch(() => get().status)
    const nextDrivers = saved.drivers ?? []
    const nextActiveId = saved.activeDriverId || id || ''
    const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
    set({
      config: saved,
      status,
      drivers: nextDrivers,
      activeDriverId: nextActiveId,
      selectedModel: activeDrv?.model || 'default',
      selectedThinking: activeDrv?.thinkingLevel || saved.thinkingLevel || 'medium'
    })
    return saved
  },

  saveDriverModel: async (driverId, model, thinking = '') => {
    const saved = await backendApi.setAgentDriverModel(driverId, model, thinking)
    const nextDrivers = saved.drivers ?? get().drivers
    set((s) => ({
      config: saved,
      drivers: nextDrivers,
      selectedModel: model || s.selectedModel,
      selectedThinking: thinking || s.selectedThinking
    }))
    return saved
  },

  loadSessions: async (query) => {
    const effectiveQuery = query !== undefined ? query : get().sessionSearch
    set({ sessionsLoading: true })
    try {
      const list = (await invokeBackend<AiSessionSummary[]>('ListAiSessions', effectiveQuery)) ?? []
      set({ sessions: list, sessionsLoading: false })
      return list
    } catch (err) {
      set({ sessionsLoading: false })
      throw err
    }
  },

  createSession: async (title = '', hostId = '', driverId) => {
    const effDriver = driverId || get().activeDriverId || ''
    const summary = await invokeBackend<AiSessionSummary>(
      'CreateAiSession',
      title,
      hostId,
      effDriver
    )
    set((s) => ({
      activeSessionId: summary.id,
      messages: [],
      sessions: [summary, ...s.sessions.filter((item) => item.id !== summary.id)]
    }))
    return summary
  },

  selectSession: async (id) => {
    if (!id || get().running) return
    const rawMsgs = await invokeBackend<AiMessage[]>('GetAiSessionMessages', id)
    set({
      activeSessionId: id,
      messages: mapPersistedMessages(rawMsgs)
    })
  },

  renameSession: async (id, title) => {
    const updated = await invokeBackend<AiSessionSummary>('RenameAiSession', id, title)
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === id ? updated : item))
    }))
    return updated
  },

  deleteSession: async (id) => {
    if (get().running && get().activeSessionId === id) return
    await invokeBackend<void>('DeleteAiSession', id)
    set((s) => {
      const remaining = s.sessions.filter((item) => item.id !== id)
      const deletedActive = s.activeSessionId === id
      return {
        sessions: remaining,
        activeSessionId: deletedActive ? null : s.activeSessionId,
        messages: deletedActive ? [] : s.messages
      }
    })
  },

  undoLastTurn: async () => {
    const sid = get().activeSessionId
    if (!sid || get().running) return
    const rawMsgs = await invokeBackend<AiMessage[]>('UndoAiSessionLastTurn', sid)
    set({ messages: mapPersistedMessages(rawMsgs) })
    void get().loadSessions(get().sessionSearch).catch(() => {})
  },

  saveConfig: async (req) => {
    const saved = await backendApi.savePiConfig(req)
    const status = await backendApi.checkPiStatus()
    set({
      config: saved,
      status,
      drivers: saved.drivers ?? get().drivers,
      activeDriverId: saved.activeDriverId || get().activeDriverId || '',
      selectedModel: saved.model || 'default',
      selectedThinking: saved.thinkingLevel || 'medium'
    })
    return saved
  },

  setAllowWrites: async (allowWrites) => {
    const current = get().config ?? (await backendApi.getPiConfig())
    const req: PiConfigSaveRequest = {
      cliPath: current.cliPath,
      model: current.model || 'default',
      thinkingLevel: current.thinkingLevel || 'medium',
      allowWrites,
      activeDriverId: current.activeDriverId || get().activeDriverId || '',
      env: (current.env ?? []).map((item) => ({
        key: item.key,
        action: 'keep'
      }))
    }
    const saved = await backendApi.savePiConfig(req)
    set({
      config: saved,
      drivers: saved.drivers ?? get().drivers,
      activeDriverId: saved.activeDriverId || get().activeDriverId || ''
    })
    return saved
  },

  loadModels: async (driverId, forceRefresh = false) => {
    const targetId = driverId ?? get().activeDriverId
    if (!targetId) {
      const empty: AgentModelListResult = { driverId: '', models: [], source: 'preset' }
      set({ models: [], modelResult: empty, modelsLoading: false })
      return empty
    }
    set({ modelsLoading: true })
    try {
      const result = await backendApi.listAgentModels(targetId, forceRefresh)
      const list = result?.models ?? []
      set((s) => ({
        models: list,
        modelResult: result,
        modelsLoading: false,
        selectedModel:
          s.selectedModel && s.selectedModel !== 'default'
            ? s.selectedModel
            : result.currentModel || 'default'
      }))
      return result
    } catch (err) {
      set({ modelsLoading: false })
      throw err
    }
  },

  loadSkills: async () => {
    set({ skillsLoading: true })
    try {
      const list = (await backendApi.listPiSkills()) ?? []
      set({ skills: list, skillsLoading: false })
      return list
    } catch (err) {
      set({ skillsLoading: false })
      throw err
    }
  },

  setSkillEnabled: async (id, enabled) => {
    const list = (await backendApi.setPiSkillEnabled(id, enabled)) ?? []
    set({ skills: list })
    return list
  },

  importSkillDialog: async () => {
    const list = (await backendApi.importPiSkillDialog()) ?? []
    set({ skills: list })
    return list
  },

  deleteCustomSkill: async (id) => {
    const list = (await backendApi.deleteCustomPiSkill(id)) ?? []
    set({ skills: list })
    return list
  },

  readSkillContent: async (id) => {
    return (await backendApi.readPiSkillContent(id)) ?? ''
  },

  queueAskAi: (payload) => {
    set((s) => {
      const nextHostIds =
        payload.hostId && !s.selectedHostIds.includes(payload.hostId)
          ? [...s.selectedHostIds, payload.hostId]
          : s.selectedHostIds
      return {
        pendingAskAi: payload,
        selectedHostIds: nextHostIds
      }
    })
  },

  consumePendingAskAi: () => {
    const current = get().pendingAskAi
    if (current) {
      set({ pendingAskAi: null })
    }
    return current
  },

  startRun: async (prompt, activeHostId, contextSummary, hostIdsOverride) => {
    const trimmed = prompt.trim()
    if (!trimmed || get().running) return

    get().initEvents()

    const effectiveHostIds = hostIdsOverride ?? get().selectedHostIds
    const driverId = get().activeDriverId || get().config?.activeDriverId || ''
    let sessionId = get().activeSessionId
    if (!sessionId) {
      try {
        const created = await invokeBackend<AiSessionSummary>(
          'CreateAiSession',
          deriveSessionTitle(trimmed),
          activeHostId || effectiveHostIds[0] || '',
          driverId
        )
        sessionId = created.id
        set((s) => ({
          activeSessionId: created.id,
          sessions: [created, ...s.sessions.filter((item) => item.id !== created.id)]
        }))
      } catch {
        // 创建持久化会话失败时不阻断单次提问执行
        sessionId = null
      }
    }

    const assistantMsgId = `pi-a-${Date.now()}`
    const userMsgId = `pi-u-${Date.now()}`

    set((s) => ({
      running: true,
      messages: [
        ...s.messages,
        {
          id: userMsgId,
          role: 'user',
          text: trimmed,
          thinking: '',
          toolCalls: [],
          status: 'done',
          createdAt: Date.now()
        },
        {
          id: assistantMsgId,
          role: 'assistant',
          runId: '',
          text: '',
          thinking: '',
          toolCalls: [],
          runStatus: 'waiting_model',
          startedAt: Date.now(),
          status: 'streaming',
          createdAt: Date.now()
        }
      ]
    }))

    const req: PiRunRequest = {
      prompt: trimmed,
      hostIds: effectiveHostIds,
      activeHostId,
      contextSummary,
      model: get().selectedModel || get().config?.model || 'default',
      thinkingLevel: get().selectedThinking || get().config?.thinkingLevel || 'medium',
      sessionId: sessionId || undefined,
      driverId
    }

    try {
      const runId = await backendApi.startPiRun(req)
      const buffered = earlyEventBuffer.get(runId) ?? []
      earlyEventBuffer.delete(runId)
      const bufferedStatuses = earlyStatusBuffer.get(runId) ?? []
      earlyStatusBuffer.delete(runId)

      let settled = false
      set((s) => {
        const nextMsgs = s.messages.map((m) => {
          if (m.id !== assistantMsgId) return m
          let updated: PiChatMessage = { ...m, runId }
          for (const stEv of bufferedStatuses) {
            updated = applyStatusToMessage(updated, stEv)
          }
          for (const ev of buffered) {
            updated = applyEventToMessage(updated, ev)
            if (ev.type === 'agent_end' || ev.type === 'error') settled = true
          }
          return updated
        })
        return {
          messages: nextMsgs,
          activeRunId: settled ? null : runId,
          running: !settled
        }
      })

      if (settled) {
        void get().loadSessions(get().sessionSearch).catch(() => {})
      } else {
        const view = await backendApi.getPiRun(runId).catch(() => null)
        if (view && view.status !== 'running') {
          set((s) => ({
            running: false,
            activeRunId: s.activeRunId === runId ? null : s.activeRunId,
            messages: s.messages.map((m) =>
              m.id === assistantMsgId
                ? {
                    ...m,
                    text: m.text || view.text,
                    error: view.error || m.error,
                    status: view.status === 'aborted' ? 'aborted' : view.error ? 'error' : 'done'
                  }
                : m
            )
          }))
          void get().loadSessions(get().sessionSearch).catch(() => {})
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      set((s) => ({
        running: false,
        activeRunId: null,
        messages: s.messages.map((m) =>
          m.id === assistantMsgId ? { ...m, error: msg, status: 'error' } : m
        )
      }))
    }
  },

  abortRun: async () => {
    const runId = get().activeRunId
    if (!runId) return
    await backendApi.abortPiRun(runId)
    set((s) => ({
      running: false,
      activeRunId: null,
      messages: s.messages.map((m) =>
        m.runId === runId && m.status === 'streaming' ? { ...m, status: 'aborted' } : m
      )
    }))
  },

  clearMessages: () => {
    if (get().running) return
    set({ messages: [], activeSessionId: null })
  }
}))
