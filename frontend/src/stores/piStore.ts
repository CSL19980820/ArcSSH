import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import type {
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
  error?: string
  status: 'streaming' | 'done' | 'aborted' | 'error'
}

export interface AskAiPayload {
  text: string
  sessionId?: string
  hostId?: string
  hostName?: string
  cwd?: string
  autoSend?: boolean
}

interface PiState {
  config: PiConfigView | null
  status: PiStatus | null
  models: PiModelInfo[]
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
  loadStatusAndConfig: () => Promise<void>
  saveConfig: (req: PiConfigSaveRequest) => Promise<PiConfigView>
  setAllowWrites: (allowWrites: boolean) => Promise<PiConfigView>
  loadModels: () => Promise<PiModelInfo[]>
  loadSkills: () => Promise<PiSkillInfo[]>
  setSkillEnabled: (id: string, enabled: boolean) => Promise<PiSkillInfo[]>
  importSkillDialog: () => Promise<PiSkillInfo[]>
  deleteCustomSkill: (id: string) => Promise<PiSkillInfo[]>
  readSkillContent: (id: string) => Promise<string>
  queueAskAi: (payload: AskAiPayload) => void
  consumePendingAskAi: () => AskAiPayload | null
  startRun: (prompt: string, activeHostId: string, contextSummary: string) => Promise<void>
  abortRun: () => Promise<void>
  clearMessages: () => void
}

let unsubEvents: Array<() => void> = []
const earlyEventBuffer = new Map<string, PiRunEvent[]>()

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
  models: [],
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
        set((s) => {
          const nextMsgs = s.messages.map((m) =>
            m.role === 'assistant' && m.runId === ev.runId ? applyEventToMessage(m, ev) : m
          )
          const settled = ev.type === 'agent_end' || ev.type === 'error'
          return {
            messages: nextMsgs,
            running: settled && s.activeRunId === ev.runId ? false : s.running,
            activeRunId: settled && s.activeRunId === ev.runId ? null : s.activeRunId
          }
        })
      })
    )
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
    earlyEventBuffer.clear()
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

  loadStatusAndConfig: async () => {
    const [config, status] = await Promise.all([
      backendApi.getPiConfig(),
      backendApi.checkPiStatus()
    ])
    set((s) => ({
      config,
      status,
      selectedModel: s.selectedModel || config.model || 'default',
      selectedThinking: s.selectedThinking || config.thinkingLevel || 'medium'
    }))
  },

  saveConfig: async (req) => {
    const saved = await backendApi.savePiConfig(req)
    const status = await backendApi.checkPiStatus()
    set({
      config: saved,
      status,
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
      env: (current.env ?? []).map((item) => ({
        key: item.key,
        action: 'keep'
      }))
    }
    const saved = await backendApi.savePiConfig(req)
    set({ config: saved })
    return saved
  },

  loadModels: async () => {
    set({ modelsLoading: true })
    try {
      const models = await backendApi.listPiModels()
      set({ models: models ?? [], modelsLoading: false })
      return models ?? []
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

  startRun: async (prompt, activeHostId, contextSummary) => {
    const trimmed = prompt.trim()
    if (!trimmed || get().running) return

    // Ensure streaming event listener is active even when extensions are disabled.
    get().initEvents()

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
          status: 'done'
        },
        {
          id: assistantMsgId,
          role: 'assistant',
          runId: '',
          text: '',
          thinking: '',
          toolCalls: [],
          status: 'streaming'
        }
      ]
    }))

    const req: PiRunRequest = {
      prompt: trimmed,
      hostIds: get().selectedHostIds,
      activeHostId,
      contextSummary,
      model: get().selectedModel || get().config?.model || 'default',
      thinkingLevel: get().selectedThinking || get().config?.thinkingLevel || 'medium'
    }

    try {
      const runId = await backendApi.startPiRun(req)
      const buffered = earlyEventBuffer.get(runId) ?? []
      earlyEventBuffer.delete(runId)

      let settled = false
      set((s) => {
        const nextMsgs = s.messages.map((m) => {
          if (m.id !== assistantMsgId) return m
          let updated: PiChatMessage = { ...m, runId }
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

      if (!settled) {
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
    set({ messages: [] })
  }
}))
