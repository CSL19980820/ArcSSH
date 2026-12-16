import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import { resolveLocale } from '@/lib/i18n'
import { useHostsStore } from '@/stores/hostsStore'
import type {
  AgentDriverConfig,
  AgentEnvironmentCheck,
  AgentModelListResult,
  AiMessage,
  AiPlanEntry,
  AiQuestionRequest,
  AiQuestionResponse,
  AiRunStatus,
  AiRunStatusEvent,
  AiSessionSummary,
  AiTimelineBlock,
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
  title?: string
  kind?: string
  argsJson: string
  resultText: string
  isError: boolean
  done: boolean
  startedAt?: number
  durationMs?: number
}

export interface PiChatMessage {
  id: string
  role: 'user' | 'assistant'
  runId?: string
  text: string
  thinking: string
  toolCalls: PiToolCallItem[]
  blocks: AiTimelineBlock[]
  plan: AiPlanEntry[]
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  contextUsed?: number
  contextSize?: number
  firstTokenMs?: number
  stepCount?: number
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

export function buildFallbackBlocks(
  text: string,
  thinking: string,
  toolCalls: PiToolCallItem[]
): AiTimelineBlock[] {
  const blocks: AiTimelineBlock[] = []
  if (thinking) {
    blocks.push({ id: 'legacy-thk-0', type: 'thinking', text: thinking })
  }
  toolCalls.forEach((tc, idx) => {
    blocks.push({
      id: `legacy-tool-${idx}`,
      type: 'tool',
      toolCallId: tc.toolCallId,
      startedAt: tc.startedAt
    })
  })
  if (text) {
    blocks.push({ id: 'legacy-txt-0', type: 'text', text })
  }
  return blocks
}

function mapPersistedMessages(list: AiMessage[] | null | undefined): PiChatMessage[] {
  if (!Array.isArray(list)) return []
  return list
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m, idx) => {
      const text = m.content ?? ''
      const thinking = m.thinking ?? ''
      const toolCalls: PiToolCallItem[] = (m.toolCalls ?? []).map((tc, tIdx) => ({
        toolCallId: tc.id || `tc-${idx}-${tIdx}`,
        toolName: tc.name || 'tool',
        title: tc.title,
        kind: tc.kind,
        argsJson: tc.argsJson || '{}',
        resultText: tc.resultText || '',
        isError: Boolean(tc.isError || tc.status === 'error'),
        done: tc.status !== 'running',
        startedAt: tc.startedAt,
        durationMs: tc.durationMs
      }))
      const blocks =
        Array.isArray(m.blocks) && m.blocks.length > 0
          ? m.blocks
          : buildFallbackBlocks(text, thinking, toolCalls)
      return {
        id: m.id || `hist-${idx}-${m.createdAt || Date.now()}`,
        role: m.role === 'user' ? 'user' : 'assistant',
        text,
        thinking,
        toolCalls,
        blocks,
        plan: Array.isArray(m.plan) ? m.plan : [],
        elapsedMs: m.elapsedMs,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        totalTokens: m.totalTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        thoughtTokens: m.thoughtTokens,
        contextUsed: m.contextUsed,
        contextSize: m.contextSize,
        firstTokenMs: m.firstTokenMs,
        stepCount: m.stepCount,
        usageIncomplete: m.usageIncomplete,
        status: 'done',
        createdAt: m.createdAt
      }
    })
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

export function computeEffectiveHostIds(
  openHostIds: string[],
  manualHostIds: string[],
  dismissedOpenHostIds: string[],
  validAllHostIds: string[]
): string[] {
  const validSet = new Set(validAllHostIds)
  const dismissedSet = new Set(dismissedOpenHostIds)
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of openHostIds) {
    if (!id || !validSet.has(id) || dismissedSet.has(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  for (const id of manualHostIds) {
    if (!id || !validSet.has(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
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
  manualHostIds: string[]
  dismissedOpenHostIds: string[]
  pendingQuestions: AiQuestionRequest[]
  selectedModel: string
  selectedThinking: string
  activeRunId: string | null
  running: boolean
  pendingAskAi: AskAiPayload | null
  initEvents: () => void
  disposeEvents: () => void
  attachHostId: (id: string) => void
  detachHostId: (id: string, openHostIds: string[]) => void
  toggleContextHost: (id: string, openHostIds: string[]) => void
  resetHostsToOpen: () => void
  clearAllContextHosts: (openHostIds: string[]) => void
  selectAllContextHosts: (allHostIds: string[]) => void
  respondQuestion: (resp: AiQuestionResponse) => Promise<void>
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
  warmupDriver: (driverId?: string) => Promise<void>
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
let modelLoadSeq = 0
const earlyEventBuffer = new Map<string, PiRunEvent[]>()
const earlyStatusBuffer = new Map<string, AiRunStatusEvent[]>()

// 帧级微批合并队列：将同一动画帧内的大量流式 text_delta / thinking_delta / 状态更新合并为单次状态提交
let queuedRunEvents: PiRunEvent[] = []
let queuedStatusEvents: AiRunStatusEvent[] = []
let flushFrameId: number | null = null
let flushRunner: (() => void) | null = null

function cancelQueuedFlush() {
  if (flushFrameId !== null) {
    if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(flushFrameId)
    } else {
      clearTimeout(flushFrameId)
    }
    flushFrameId = null
  }
  queuedRunEvents = []
  queuedStatusEvents = []
}

function scheduleQueuedFlush(runFlush: () => void) {
  flushRunner = runFlush
  if (flushFrameId !== null) return
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    flushFrameId = window.requestAnimationFrame(() => {
      flushFrameId = null
      flushRunner?.()
    })
  } else {
    flushFrameId = setTimeout(() => {
      flushFrameId = null
      flushRunner?.()
    }, 16) as unknown as number
  }
}

function pushCoalescedRunEvent(ev: PiRunEvent) {
  const isCoalescableText = ev.type === 'text_delta' || ev.type === 'thinking_delta'
  if (isCoalescableText && queuedRunEvents.length > 0) {
    const prev = queuedRunEvents[queuedRunEvents.length - 1]
    if (prev.runId === ev.runId && prev.type === ev.type) {
      queuedRunEvents[queuedRunEvents.length - 1] = {
        ...prev,
        text: (prev.text ?? '') + (ev.text ?? '')
      }
      return
    }
  }
  queuedRunEvents.push(ev)
}

function closeTrailingThinkingBlock(blocks: AiTimelineBlock[], now: number): AiTimelineBlock[] {
  if (blocks.length === 0) return blocks
  const last = blocks[blocks.length - 1]
  if (last.type !== 'thinking' || last.endedAt) return blocks
  const next = [...blocks]
  next[next.length - 1] = { ...last, endedAt: now }
  return next
}

function closeAllOpenThinkingBlocks(blocks: AiTimelineBlock[], now: number): AiTimelineBlock[] {
  let changed = false
  const next = blocks.map((b) => {
    if (b.type === 'thinking' && !b.endedAt) {
      changed = true
      return { ...b, endedAt: now }
    }
    return b
  })
  return changed ? next : blocks
}

export function applyStatusToMessage(msg: PiChatMessage, ev: AiRunStatusEvent): PiChatMessage {
  const usage = ev.usage
  const hasUsage = Boolean(usage)
  const isFinal = ev.status === 'completed' || ev.status === 'stopped' || ev.status === 'failed'
  const keepToolName = ev.status === 'using_tool' || ev.status === 'needs_approval'
  return {
    ...msg,
    runStatus: ev.status,
    runDetail: ev.detail ?? '',
    runToolName: keepToolName ? (ev.toolName || msg.runToolName) : undefined,
    elapsedMs:
      typeof ev.elapsedMs === 'number' && ev.elapsedMs >= 0
        ? ev.elapsedMs
        : isFinal && msg.startedAt
          ? Math.max(0, Date.now() - msg.startedAt)
          : msg.elapsedMs,
    inputTokens: hasUsage && usage?.inputTokens != null ? usage.inputTokens : msg.inputTokens,
    outputTokens: hasUsage && usage?.outputTokens != null ? usage.outputTokens : msg.outputTokens,
    totalTokens: hasUsage && usage?.totalTokens != null ? usage.totalTokens : msg.totalTokens,
    cacheReadTokens:
      hasUsage && usage?.cacheReadTokens != null ? usage.cacheReadTokens : msg.cacheReadTokens,
    cacheWriteTokens:
      hasUsage && usage?.cacheWriteTokens != null ? usage.cacheWriteTokens : msg.cacheWriteTokens,
    thoughtTokens:
      hasUsage && usage?.thoughtTokens != null ? usage.thoughtTokens : msg.thoughtTokens,
    contextUsed:
      hasUsage && usage?.contextUsed != null && usage.contextUsed > 0
        ? usage.contextUsed
        : msg.contextUsed,
    contextSize:
      hasUsage && usage?.contextSize != null && usage.contextSize > 0
        ? usage.contextSize
        : msg.contextSize,
    firstTokenMs:
      hasUsage && usage?.firstTokenMs != null && usage.firstTokenMs >= 0
        ? usage.firstTokenMs
        : msg.firstTokenMs,
    stepCount:
      hasUsage && usage?.stepCount != null && usage.stepCount > 0 ? usage.stepCount : msg.stepCount,
    usageIncomplete:
      typeof ev.usageIncomplete === 'boolean' ? ev.usageIncomplete : msg.usageIncomplete,
    error: ev.error || msg.error
  }
}

function applyEventToMessage(msg: PiChatMessage, ev: PiRunEvent): PiChatMessage {
  const now = Date.now()
  const curBlocks = msg.blocks ?? []

  switch (ev.type) {
    case 'thinking_delta': {
      const delta = ev.text ?? ''
      if (!delta) return msg
      const last = curBlocks[curBlocks.length - 1]
      let nextBlocks: AiTimelineBlock[]
      if (last && last.type === 'thinking' && !last.endedAt) {
        nextBlocks = [...curBlocks]
        nextBlocks[nextBlocks.length - 1] = { ...last, text: (last.text ?? '') + delta }
      } else {
        nextBlocks = [
          ...curBlocks,
          { id: `thk-${curBlocks.length + 1}`, type: 'thinking', text: delta, startedAt: now }
        ]
      }
      return { ...msg, thinking: msg.thinking + delta, blocks: nextBlocks }
    }
    case 'text_delta': {
      const delta = ev.text ?? ''
      if (!delta) return msg
      const closed = closeTrailingThinkingBlock(curBlocks, now)
      const last = closed[closed.length - 1]
      let nextBlocks: AiTimelineBlock[]
      if (last && last.type === 'text') {
        nextBlocks = [...closed]
        nextBlocks[nextBlocks.length - 1] = { ...last, text: (last.text ?? '') + delta }
      } else {
        nextBlocks = [
          ...closed,
          { id: `txt-${closed.length + 1}`, type: 'text', text: delta }
        ]
      }
      return { ...msg, text: msg.text + delta, blocks: nextBlocks }
    }
    case 'tool_call_start': {
      const closed = closeTrailingThinkingBlock(curBlocks, now)
      const id = ev.toolCallId || `${ev.toolName || 'tool'}-${msg.toolCalls.length + 1}`
      const idx = msg.toolCalls.findIndex((c) => c.toolCallId === id)
      if (idx >= 0) {
        const nextCalls = msg.toolCalls.map((c, i) =>
          i === idx
            ? {
                ...c,
                toolName:
                  c.toolName === 'tool' || !c.toolName ? ev.toolName || c.toolName : c.toolName,
                title: c.title || ev.title,
                kind: c.kind || ev.kind,
                argsJson:
                  ev.argsJson && ev.argsJson !== '{}' && (!c.argsJson || c.argsJson === '{}')
                    ? ev.argsJson
                    : c.argsJson
              }
            : c
        )
        return { ...msg, toolCalls: nextCalls, blocks: closed }
      }
      const nextCalls: PiToolCallItem[] = [
        ...msg.toolCalls,
        {
          toolCallId: id,
          toolName: ev.toolName || 'tool',
          title: ev.title,
          kind: ev.kind,
          argsJson: ev.argsJson || '{}',
          resultText: '',
          isError: false,
          done: false,
          startedAt: now
        }
      ]
      const nextBlocks: AiTimelineBlock[] = [
        ...closed,
        { id: `tool-${closed.length + 1}`, type: 'tool', toolCallId: id, startedAt: now }
      ]
      return { ...msg, toolCalls: nextCalls, blocks: nextBlocks }
    }
    case 'tool_call_update': {
      const closed = closeTrailingThinkingBlock(curBlocks, now)
      const id = ev.toolCallId || ''
      const idx = msg.toolCalls.findIndex((c) =>
        id ? c.toolCallId === id : c.toolName === ev.toolName && !c.done
      )
      if (idx < 0) {
        if (!id) return { ...msg, blocks: closed }
        const nextCalls: PiToolCallItem[] = [
          ...msg.toolCalls,
          {
            toolCallId: id,
            toolName: ev.toolName || ev.title || 'tool',
            title: ev.title,
            kind: ev.kind,
            argsJson: ev.argsJson || '{}',
            resultText: ev.resultText ?? '',
            isError: false,
            done: false,
            startedAt: now
          }
        ]
        const nextBlocks: AiTimelineBlock[] = [
          ...closed,
          { id: `tool-${closed.length + 1}`, type: 'tool', toolCallId: id, startedAt: now }
        ]
        return { ...msg, toolCalls: nextCalls, blocks: nextBlocks }
      }
      const nextCalls = msg.toolCalls.map((c, i) =>
        i === idx
          ? {
              ...c,
              toolName:
                ev.toolName && (!c.toolName || c.toolName === 'tool') ? ev.toolName : c.toolName,
              title: ev.title || c.title,
              kind: ev.kind || c.kind,
              argsJson: ev.argsJson && ev.argsJson !== '{}' ? ev.argsJson : c.argsJson,
              resultText: ev.resultText ? ev.resultText : c.resultText
            }
          : c
      )
      return { ...msg, toolCalls: nextCalls, blocks: closed }
    }
    case 'tool_call_end': {
      const closed = closeTrailingThinkingBlock(curBlocks, now)
      const id = ev.toolCallId || ''
      const idx = msg.toolCalls.findIndex((c) =>
        id ? c.toolCallId === id : c.toolName === ev.toolName && !c.done
      )
      if (idx < 0) {
        if (!id && !ev.toolName) return { ...msg, blocks: closed }
        const fallbackId = id || `${ev.toolName || 'tool'}-${msg.toolCalls.length + 1}`
        const nextCalls: PiToolCallItem[] = [
          ...msg.toolCalls,
          {
            toolCallId: fallbackId,
            toolName: ev.toolName || ev.title || 'tool',
            title: ev.title,
            kind: ev.kind,
            argsJson: ev.argsJson || '{}',
            resultText: ev.resultText ?? '',
            isError: Boolean(ev.isError),
            done: true,
            startedAt: now,
            durationMs: ev.durationMs ?? 0
          }
        ]
        const nextBlocks: AiTimelineBlock[] = [
          ...closed,
          { id: `tool-${closed.length + 1}`, type: 'tool', toolCallId: fallbackId, startedAt: now }
        ]
        return { ...msg, toolCalls: nextCalls, blocks: nextBlocks }
      }
      const nextCalls = msg.toolCalls.map((c, i) =>
        i === idx
          ? {
              ...c,
              title: ev.title || c.title,
              kind: ev.kind || c.kind,
              argsJson: ev.argsJson && ev.argsJson !== '{}' ? ev.argsJson : c.argsJson,
              resultText: ev.resultText !== undefined && ev.resultText !== '' ? ev.resultText : c.resultText,
              isError: Boolean(ev.isError),
              done: true,
              durationMs:
                typeof ev.durationMs === 'number' && ev.durationMs >= 0
                  ? ev.durationMs
                  : c.startedAt
                    ? Math.max(0, now - c.startedAt)
                    : c.durationMs
            }
          : c
      )
      return { ...msg, toolCalls: nextCalls, blocks: closed }
    }
    case 'plan_update':
      return { ...msg, plan: Array.isArray(ev.plan) ? ev.plan : msg.plan }
    case 'agent_end': {
      const finalBlocks = closeAllOpenThinkingBlocks(curBlocks, now)
      const finalCalls = msg.toolCalls.map((c) =>
        c.done
          ? c
          : {
              ...c,
              done: true,
              isError: Boolean(msg.error) || c.isError,
              durationMs: c.startedAt ? Math.max(0, now - c.startedAt) : c.durationMs
            }
      )
      const inTok = ev.inputTokens ?? msg.inputTokens
      const outTok = ev.outputTokens ?? msg.outputTokens
      const totTok =
        ev.totalTokens ??
        msg.totalTokens ??
        (inTok != null && outTok != null && (inTok > 0 || outTok > 0) ? inTok + outTok : undefined)
      return {
        ...msg,
        blocks: finalBlocks,
        toolCalls: finalCalls,
        inputTokens: inTok,
        outputTokens: outTok,
        totalTokens: totTok,
        cacheReadTokens: ev.cacheReadTokens ?? msg.cacheReadTokens,
        cacheWriteTokens: ev.cacheWriteTokens ?? msg.cacheWriteTokens,
        thoughtTokens: ev.thoughtTokens ?? msg.thoughtTokens,
        contextUsed: ev.contextUsed && ev.contextUsed > 0 ? ev.contextUsed : msg.contextUsed,
        contextSize: ev.contextSize && ev.contextSize > 0 ? ev.contextSize : msg.contextSize,
        firstTokenMs: ev.firstTokenMs ?? msg.firstTokenMs,
        stepCount: ev.stepCount && ev.stepCount > 0 ? ev.stepCount : msg.stepCount,
        usageIncomplete:
          typeof ev.usageIncomplete === 'boolean' ? ev.usageIncomplete : msg.usageIncomplete,
        status: msg.error ? 'error' : 'done'
      }
    }
    case 'error': {
      const errText = ev.error || ev.text || '执行失败'
      const finalBlocks = closeAllOpenThinkingBlocks(curBlocks, now)
      const finalCalls = msg.toolCalls.map((c) =>
        c.done
          ? c
          : {
              ...c,
              done: true,
              isError: true,
              resultText: c.resultText || errText,
              durationMs: c.startedAt ? Math.max(0, now - c.startedAt) : c.durationMs
            }
      )
      return {
        ...msg,
        blocks: finalBlocks,
        toolCalls: finalCalls,
        error: errText,
        status: 'error'
      }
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
  manualHostIds: [],
  dismissedOpenHostIds: [],
  pendingQuestions: [],
  selectedModel: '',
  selectedThinking: '',
  activeRunId: null,
  running: false,
  pendingAskAi: null,

  initEvents: () => {
    if (unsubEvents.length > 0) return

    const flushBatch = () => {
      if (flushFrameId !== null) {
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(flushFrameId)
        } else {
          clearTimeout(flushFrameId)
        }
        flushFrameId = null
      }
      if (queuedRunEvents.length === 0 && queuedStatusEvents.length === 0) return
      const runBatch = queuedRunEvents
      const statusBatch = queuedStatusEvents
      queuedRunEvents = []
      queuedStatusEvents = []

      let anySettled = false
      set((s) => {
        let nextMsgs = s.messages
        let changed = false
        let nextRunning = s.running
        let nextActiveRunId = s.activeRunId

        const ensureCloned = () => {
          if (!changed) {
            nextMsgs = [...s.messages]
            changed = true
          }
        }

        const findIdx = (runId: string) => {
          for (let i = nextMsgs.length - 1; i >= 0; i--) {
            const m = nextMsgs[i]
            if (m.role === 'assistant' && m.runId === runId) return i
          }
          return -1
        }

        for (const ev of runBatch) {
          const idx = findIdx(ev.runId)
          if (idx < 0) {
            const list = earlyEventBuffer.get(ev.runId) ?? []
            list.push(ev)
            earlyEventBuffer.set(ev.runId, list)
            continue
          }
          const settled = ev.type === 'agent_end' || ev.type === 'error'
          const cur = nextMsgs[idx]
          let updated = applyEventToMessage(cur, ev)
          if (settled) {
            anySettled = true
            const finalRunStatus: AiRunStatus =
              updated.status === 'error'
                ? 'failed'
                : updated.runStatus === 'stopped'
                  ? 'stopped'
                  : 'completed'
            updated = {
              ...updated,
              runStatus: finalRunStatus,
              elapsedMs:
                updated.elapsedMs ??
                (updated.startedAt ? Math.max(0, Date.now() - updated.startedAt) : undefined)
            }
            if (nextActiveRunId === ev.runId) {
              nextRunning = false
              nextActiveRunId = null
            }
          }
          if (updated !== cur) {
            ensureCloned()
            nextMsgs[idx] = updated
          }
        }

        for (const stEv of statusBatch) {
          const idx = findIdx(stEv.runId)
          if (idx < 0) {
            const list = earlyStatusBuffer.get(stEv.runId) ?? []
            list.push(stEv)
            earlyStatusBuffer.set(stEv.runId, list)
            continue
          }
          const cur = nextMsgs[idx]
          const updated = applyStatusToMessage(cur, stEv)
          if (updated !== cur) {
            ensureCloned()
            nextMsgs[idx] = updated
          }
        }

        if (!changed && nextRunning === s.running && nextActiveRunId === s.activeRunId) {
          return s
        }
        return {
          messages: nextMsgs,
          running: nextRunning,
          activeRunId: nextActiveRunId
        }
      })

      if (anySettled) {
        void get().loadSessions(get().sessionSearch).catch(() => {})
      }
    }

    unsubEvents.push(
      onEvent<PiRunEvent>('pi:event', (ev) => {
        if (!ev?.runId) return
        const hasMsg = get().messages.some((m) => m.role === 'assistant' && m.runId === ev.runId)
        if (!hasMsg) {
          const list = earlyEventBuffer.get(ev.runId) ?? []
          list.push(ev)
          earlyEventBuffer.set(ev.runId, list)
          return
        }
        pushCoalescedRunEvent(ev)
        const urgent =
          ev.type === 'agent_end' ||
          ev.type === 'error' ||
          ev.type === 'tool_call_start' ||
          ev.type === 'tool_call_end' ||
          ev.type === 'plan_update'
        if (urgent) {
          flushBatch()
        } else {
          scheduleQueuedFlush(flushBatch)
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
        queuedStatusEvents.push(ev)
        const urgent =
          ev.status === 'completed' ||
          ev.status === 'stopped' ||
          ev.status === 'failed' ||
          ev.status === 'needs_approval'
        if (urgent) {
          flushBatch()
        } else {
          scheduleQueuedFlush(flushBatch)
        }
      }),
      onEvent<AiQuestionRequest>('pi:ask_user', (req) => {
        if (!req?.requestId) return
        set((s) => {
          if (s.pendingQuestions.some((q) => q.requestId === req.requestId)) return s
          return { pendingQuestions: [...s.pendingQuestions, req] }
        })
      }),
      onEvent<{ requestId?: string }>('pi:ask_user:resolved', (ev) => {
        const id = ev?.requestId?.trim()
        if (!id) return
        set((s) => ({
          pendingQuestions: s.pendingQuestions.filter((q) => q.requestId !== id)
        }))
      })
    )
    void invokeBackend<AiQuestionRequest[]>('ListPendingAiQuestions')
      .then((list) => {
        if (!Array.isArray(list) || list.length === 0) return
        set((s) => {
          const seen = new Set(s.pendingQuestions.map((q) => q.requestId))
          const merged = [...s.pendingQuestions]
          for (const item of list) {
            if (item?.requestId && !seen.has(item.requestId)) {
              seen.add(item.requestId)
              merged.push(item)
            }
          }
          return { pendingQuestions: merged }
        })
      })
      .catch(() => {})
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
    cancelQueuedFlush()
    earlyEventBuffer.clear()
    earlyStatusBuffer.clear()
  },

  attachHostId: (id) => {
    if (!id) return
    set((s) => ({
      dismissedOpenHostIds: s.dismissedOpenHostIds.filter((x) => x !== id),
      manualHostIds: s.manualHostIds.includes(id) ? s.manualHostIds : [...s.manualHostIds, id]
    }))
  },

  detachHostId: (id, openHostIds) => {
    if (!id) return
    set((s) => {
      const nextManual = s.manualHostIds.filter((x) => x !== id)
      const inOpen = openHostIds.includes(id)
      const nextDismissed =
        inOpen && !s.dismissedOpenHostIds.includes(id)
          ? [...s.dismissedOpenHostIds, id]
          : s.dismissedOpenHostIds
      return {
        manualHostIds: nextManual,
        dismissedOpenHostIds: nextDismissed
      }
    })
  },

  toggleContextHost: (id, openHostIds) => {
    const s = get()
    const isOpen = openHostIds.includes(id)
    const isDismissed = s.dismissedOpenHostIds.includes(id)
    const isManual = s.manualHostIds.includes(id)
    const currentlyActive = (isOpen && !isDismissed) || isManual
    if (currentlyActive) {
      s.detachHostId(id, openHostIds)
    } else {
      s.attachHostId(id)
    }
  },

  resetHostsToOpen: () => set({ manualHostIds: [], dismissedOpenHostIds: [] }),

  clearAllContextHosts: (openHostIds) =>
    set({
      manualHostIds: [],
      dismissedOpenHostIds: Array.from(new Set(openHostIds))
    }),

  selectAllContextHosts: (allHostIds) =>
    set({
      dismissedOpenHostIds: [],
      manualHostIds: Array.from(new Set(allHostIds))
    }),

  respondQuestion: async (resp) => {
    try {
      await invokeBackend<void>('RespondAiQuestion', resp)
      set((s) => ({
        pendingQuestions: s.pendingQuestions.filter((q) => q.requestId !== resp.requestId)
      }))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('already resolved')) {
        set((s) => ({
          pendingQuestions: s.pendingQuestions.filter((q) => q.requestId !== resp.requestId)
        }))
        return
      }
      throw err
    }
  },

  setSelectedModel: (selectedModel) => set({ selectedModel }),
  setSelectedThinking: (selectedThinking) => set({ selectedThinking }),
  setSessionSearch: (sessionSearch) => set({ sessionSearch }),

  loadStatusAndConfig: async () => {
    const prevActiveId = get().activeDriverId
    const [config, status] = await Promise.all([
      backendApi.getPiConfig(),
      backendApi.checkPiStatus()
    ])
    const nextDrivers = config.drivers ?? []
    const nextActiveId = config.activeDriverId || ''
    const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
    const driverChanged = Boolean(prevActiveId && prevActiveId !== nextActiveId)
    if (driverChanged) {
      modelLoadSeq += 1
    }
    set((s) => ({
      config,
      status,
      drivers: nextDrivers,
      activeDriverId: nextActiveId,
      models: driverChanged ? [] : s.models,
      modelResult: driverChanged ? null : s.modelResult,
      modelsLoading: driverChanged ? false : s.modelsLoading,
      selectedModel: driverChanged
        ? activeDrv?.model || config.model || 'default'
        : activeDrv?.model || s.selectedModel || config.model || 'default',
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
    const prevActiveId = get().activeDriverId
    set({ autoDetecting: true, envLoading: true })
    try {
      const res = await backendApi.autoDetectAgentDrivers()
      const status = await backendApi.checkPiStatus().catch(() => get().status)
      const nextDrivers = res.config.drivers ?? []
      const nextActiveId = res.config.activeDriverId || ''
      const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
      const driverChanged = nextActiveId !== prevActiveId || res.updated.length > 0
      if (driverChanged) {
        modelLoadSeq += 1
      }
      set((s) => ({
        config: res.config,
        envCheck: res.env,
        status,
        drivers: nextDrivers,
        activeDriverId: nextActiveId,
        models: driverChanged ? [] : s.models,
        modelResult: driverChanged ? null : s.modelResult,
        modelsLoading: driverChanged ? false : s.modelsLoading,
        selectedModel: driverChanged
          ? activeDrv?.model || 'default'
          : activeDrv?.model || s.selectedModel || 'default',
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
    const prevActiveId = get().activeDriverId
    const saved = await invokeBackend<PiConfigView>('SaveAgentDriver', driver)
    const status = await backendApi.checkPiStatus().catch(() => get().status)
    const nextDrivers = saved.drivers ?? []
    const nextActiveId = saved.activeDriverId || ''
    const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
    const driverChanged = nextActiveId !== prevActiveId || driver.id === nextActiveId
    if (driverChanged) {
      modelLoadSeq += 1
    }
    set((s) => ({
      config: saved,
      status,
      drivers: nextDrivers,
      activeDriverId: nextActiveId,
      models: driverChanged ? [] : s.models,
      modelResult: driverChanged ? null : s.modelResult,
      modelsLoading: driverChanged ? false : s.modelsLoading,
      selectedModel: activeDrv?.model || 'default',
      selectedThinking: activeDrv?.thinkingLevel || saved.thinkingLevel || 'medium'
    }))
    return saved
  },

  deleteDriver: async (id) => {
    const prevActiveId = get().activeDriverId
    const saved = await invokeBackend<PiConfigView>('DeleteAgentDriver', id)
    const status = await backendApi.checkPiStatus().catch(() => get().status)
    const nextDrivers = saved.drivers ?? []
    const nextActiveId = saved.activeDriverId || ''
    const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
    const driverChanged = nextActiveId !== prevActiveId || !nextActiveId
    if (driverChanged) {
      modelLoadSeq += 1
    }
    set((s) => ({
      config: saved,
      status,
      drivers: nextDrivers,
      activeDriverId: nextActiveId,
      modelResult: driverChanged ? null : s.modelResult,
      models: driverChanged ? [] : s.models,
      modelsLoading: driverChanged ? false : s.modelsLoading,
      selectedModel: activeDrv?.model || 'default',
      selectedThinking: activeDrv?.thinkingLevel || saved.thinkingLevel || 'medium'
    }))
    return saved
  },

  setActiveDriver: async (id) => {
    const saved = await invokeBackend<PiConfigView>('SetActiveAgentDriver', id)
    const status = await backendApi.checkPiStatus().catch(() => get().status)
    const nextDrivers = saved.drivers ?? []
    const nextActiveId = saved.activeDriverId || id || ''
    const activeDrv = nextDrivers.find((d) => d.id === nextActiveId)
    modelLoadSeq += 1
    set({
      config: saved,
      status,
      drivers: nextDrivers,
      activeDriverId: nextActiveId,
      models: [],
      modelResult: null,
      modelsLoading: false,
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
    const forActiveDriver = !driverId || targetId === get().activeDriverId
    if (!targetId) {
      const empty: AgentModelListResult = { driverId: '', models: [], source: 'empty' }
      if (forActiveDriver) {
        modelLoadSeq += 1
        set({ models: [], modelResult: empty, modelsLoading: false })
      }
      return empty
    }
    const seq = forActiveDriver ? ++modelLoadSeq : 0
    if (forActiveDriver) {
      set({ modelsLoading: true })
    }
    try {
      const result = await backendApi.listAgentModels(targetId, forceRefresh)
      const list = result?.models ?? []
      if (forActiveDriver) {
        if (seq !== modelLoadSeq || get().activeDriverId !== targetId) {
          return result
        }
        const drvModel = get().drivers.find((d) => d.id === targetId)?.model || ''
        set((s) => ({
          models: list,
          modelResult: result,
          modelsLoading: false,
          selectedModel:
            drvModel ||
            (s.selectedModel && s.selectedModel !== 'default'
              ? s.selectedModel
              : result.currentModel || 'default')
        }))
      }
      return result
    } catch (err) {
      if (forActiveDriver && seq === modelLoadSeq && get().activeDriverId === targetId) {
        set({ modelsLoading: false })
      }
      throw err
    }
  },

  warmupDriver: async (driverId) => {
    const targetId = driverId ?? get().activeDriverId
    if (!targetId) return
    const locale = resolveLocale(useHostsStore.getState().prefs.language)
    await invokeBackend<void>('WarmupAgentDriver', targetId, locale).catch(() => {})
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
      const hid = payload.hostId?.trim()
      if (!hid) {
        return { pendingAskAi: payload }
      }
      return {
        pendingAskAi: payload,
        dismissedOpenHostIds: s.dismissedOpenHostIds.filter((x) => x !== hid),
        manualHostIds: s.manualHostIds.includes(hid) ? s.manualHostIds : [...s.manualHostIds, hid]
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

    const effectiveHostIds = hostIdsOverride ?? get().manualHostIds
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
          blocks: [{ id: 'u-txt-1', type: 'text', text: trimmed }],
          plan: [],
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
          blocks: [],
          plan: [],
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
      driverId,
      locale: resolveLocale(useHostsStore.getState().prefs.language)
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
          const now = Date.now()
          const failedOrAborted = view.status === 'aborted' || Boolean(view.error)
          set((s) => ({
            running: false,
            activeRunId: s.activeRunId === runId ? null : s.activeRunId,
            messages: s.messages.map((m) =>
              m.id === assistantMsgId
                ? {
                    ...m,
                    text: m.text || view.text,
                    blocks: closeAllOpenThinkingBlocks(m.blocks ?? [], now),
                    toolCalls: m.toolCalls.map((c) =>
                      c.done ? c : { ...c, done: true, isError: failedOrAborted || c.isError }
                    ),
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
      const now = Date.now()
      set((s) => ({
        running: false,
        activeRunId: null,
        messages: s.messages.map((m) =>
          m.id === assistantMsgId
            ? {
                ...m,
                blocks: closeAllOpenThinkingBlocks(m.blocks ?? [], now),
                toolCalls: m.toolCalls.map((c) =>
                  c.done ? c : { ...c, done: true, isError: true }
                ),
                error: msg,
                status: 'error'
              }
            : m
        )
      }))
    }
  },

  abortRun: async () => {
    const runId = get().activeRunId
    if (!runId) return
    await backendApi.abortPiRun(runId)
    const now = Date.now()
    set((s) => ({
      running: false,
      activeRunId: null,
      messages: s.messages.map((m) =>
        m.runId === runId && m.status === 'streaming'
          ? {
              ...m,
              blocks: closeAllOpenThinkingBlocks(m.blocks ?? [], now),
              toolCalls: m.toolCalls.map((c) =>
                c.done ? c : { ...c, done: true, isError: true }
              ),
              status: 'aborted'
            }
          : m
      )
    }))
  },

  clearMessages: () => {
    if (get().running) return
    set({ messages: [], activeSessionId: null })
  }
}))
