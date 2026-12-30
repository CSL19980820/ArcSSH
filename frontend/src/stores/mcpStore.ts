import { toast } from 'sonner'
import { create } from 'zustand'
import { backendApi, onEvent } from '@/api/backend'
import { normalizeAppPrefs, useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import type {
  AppPrefs,
  HostSummary,
  McpAccessLevel,
  McpApprovalRequest,
  McpApprovalResolvedEvent,
  McpAuditEntry,
  McpBinaryInstallResult,
  McpCallConfirmation,
  McpClientTarget,
  McpClientWritePreview,
  McpClientWriteResult,
  McpEffectiveHostAccess,
  McpHTTPConfig,
  McpHostRule,
  McpOpenTerminalEvent,
  McpPathScope,
  McpPolicy,
  McpStatus,
  McpVisibility
} from '@/types/arcssh'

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

/**
 * 风险分层审批路由判定：
 * 仅当请求来自内置 AI 抽屉、非高危、非生产主机且 AI 抽屉正处于打开态时，
 * 交由抽屉消息流内的紧凑审批卡片承接；
 * 生产主机、高危命令、外部 MCP 调用或抽屉关闭态一律保持红色强阻断弹窗，绝不降级。
 */
export function isInlineDrawerApproval(
  req: McpApprovalRequest,
  hosts: HostSummary[],
  piDrawerOpen: boolean
): boolean {
  if (!piDrawerOpen) return false
  if (req.callerSource !== 'pi-agent' && req.callerSource !== 'pi-agent-external') return false
  if (req.risk === 'high_risk') return false
  const matchedHost = hosts.find((h) => h.id === req.hostId)
  if (req.isProduction || matchedHost?.isProduction) return false
  return true
}

const LAST_CLIENT_STORAGE_KEY = 'arcssh:mcp:lastTemplateClient'
const DEFAULT_TEMPLATE_CLIENT = 'claude-code'

function readStoredTemplateClient(): string {
  try {
    const val = window.localStorage.getItem(LAST_CLIENT_STORAGE_KEY)?.trim()
    return val || DEFAULT_TEMPLATE_CLIENT
  } catch {
    return DEFAULT_TEMPLATE_CLIENT
  }
}

function writeStoredTemplateClient(clientId: string): void {
  try {
    window.localStorage.setItem(LAST_CLIENT_STORAGE_KEY, clientId)
  } catch {
    // 忽略受限环境下的 localStorage 写入失败
  }
}

const VALID_ACCESS_LEVELS = new Set<McpAccessLevel>(['inherit', 'none', 'read', 'write', 'full'])
const VALID_PATH_SCOPES = new Set<McpPathScope>(['all', 'selected', 'none'])

function normalizeDefaultAccess(val?: string): Exclude<McpAccessLevel, 'inherit'> {
  if (val === 'none' || val === 'read' || val === 'write' || val === 'full') return val
  return 'read'
}

function normalizeVisibility(val?: string): McpVisibility {
  return val === 'selected' ? 'selected' : 'all'
}

function normalizeCallConfirmation(
  callConfirmation?: string,
  legacyConfirmPolicy?: string
): McpCallConfirmation {
  if (
    callConfirmation === 'high_risk' ||
    callConfirmation === 'write_and_high_risk' ||
    callConfirmation === 'off'
  ) {
    return callConfirmation
  }
  if (legacyConfirmPolicy === 'off') return 'off'
  if (legacyConfirmPolicy === 'confirm_full_tools') return 'write_and_high_risk'
  return 'high_risk'
}

function normalizeHostRule(raw: unknown): McpHostRule {
  if (typeof raw === 'string') {
    const access = VALID_ACCESS_LEVELS.has(raw as McpAccessLevel)
      ? (raw as McpAccessLevel)
      : 'inherit'
    return { access, pathScope: 'all', allowedPaths: [] }
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Partial<McpHostRule>
    const access = VALID_ACCESS_LEVELS.has(obj.access as McpAccessLevel)
      ? (obj.access as McpAccessLevel)
      : 'inherit'
    const pathScope = VALID_PATH_SCOPES.has(obj.pathScope as McpPathScope)
      ? (obj.pathScope as McpPathScope)
      : 'all'
    const allowedPaths = Array.isArray(obj.allowedPaths)
      ? Array.from(new Set(obj.allowedPaths.map((p) => String(p).trim()).filter(Boolean)))
      : []
    return { access, pathScope, allowedPaths }
  }
  return { access: 'inherit', pathScope: 'all', allowedPaths: [] }
}

/**
 * 归一化后端返回的 McpPolicy（兼容 v2 扁平字段与 v3 嵌套结构）
 */
export function normalizeMcpPolicy(raw?: Partial<McpPolicy> | null): McpPolicy {
  const rawHttp: Partial<McpHTTPConfig> = raw?.http ?? {}
  const httpEnabled =
    typeof rawHttp.enabled === 'boolean'
      ? rawHttp.enabled
      : typeof raw?.httpEnabled === 'boolean'
        ? raw.httpEnabled
        : false
  const httpHost = (rawHttp.host || raw?.httpHost || '127.0.0.1').trim() || '127.0.0.1'
  const httpPort =
    typeof rawHttp.port === 'number' && rawHttp.port > 0
      ? rawHttp.port
      : typeof raw?.httpPort === 'number' && raw.httpPort > 0
        ? raw.httpPort
        : 18930
  const httpPath = (rawHttp.path || '/mcp').trim() || '/mcp'

  const groupRules: Record<string, McpAccessLevel> = {}
  if (raw?.groupRules && typeof raw.groupRules === 'object') {
    for (const [gid, level] of Object.entries(raw.groupRules)) {
      if (gid && VALID_ACCESS_LEVELS.has(level)) {
        groupRules[gid] = level
      }
    }
  }

  const hostRules: Record<string, McpHostRule> = {}
  if (raw?.hostRules && typeof raw.hostRules === 'object') {
    for (const [hid, rule] of Object.entries(raw.hostRules as Record<string, unknown>)) {
      if (hid) {
        hostRules[hid] = normalizeHostRule(rule)
      }
    }
  }

  const callConfirmation = normalizeCallConfirmation(raw?.callConfirmation, raw?.confirmPolicy)
  const approvalTimeoutSec =
    typeof raw?.approvalTimeoutSec === 'number' && raw.approvalTimeoutSec >= 15
      ? Math.min(600, Math.round(raw.approvalTimeoutSec))
      : 90
  const defaultExecTimeoutSec =
    typeof raw?.defaultExecTimeoutSec === 'number' && raw.defaultExecTimeoutSec >= 5
      ? Math.min(300, Math.round(raw.defaultExecTimeoutSec))
      : 30

  return {
    version: Math.max(3, raw?.version ?? 3),
    visibility: normalizeVisibility(raw?.visibility),
    allowedGroupIds: Array.isArray(raw?.allowedGroupIds)
      ? Array.from(new Set(raw.allowedGroupIds.filter(Boolean)))
      : [],
    allowedHostIds: Array.isArray(raw?.allowedHostIds)
      ? Array.from(new Set(raw.allowedHostIds.filter(Boolean)))
      : [],
    defaultAccess: normalizeDefaultAccess(raw?.defaultAccess),
    callConfirmation,
    confirmPolicy:
      callConfirmation === 'off'
        ? 'off'
        : callConfirmation === 'write_and_high_risk'
          ? 'confirm_full_tools'
          : 'high_risk',
    approvalTimeoutSec,
    defaultExecTimeoutSec,
    groupRules,
    hostRules,
    enabledTools: raw?.enabledTools ? { ...raw.enabledTools } : {},
    customRules: Array.isArray(raw?.customRules)
      ? raw.customRules.map((r) => ({ ...r }))
      : [],
    http: {
      enabled: httpEnabled,
      host: httpHost,
      port: httpPort,
      path: httpPath.startsWith('/') ? httpPath : `/${httpPath}`,
      allowRemote: Boolean(rawHttp.allowRemote),
      allowedHosts: Array.isArray(rawHttp.allowedHosts)
        ? rawHttp.allowedHosts.map((s) => s.trim()).filter(Boolean)
        : [],
      allowedOrigins: Array.isArray(rawHttp.allowedOrigins)
        ? rawHttp.allowedOrigins.map((s) => s.trim()).filter(Boolean)
        : []
    },
    httpEnabled,
    httpHost,
    httpPort,
    emergencyReadOnly: Boolean(raw?.emergencyReadOnly),
    auditRetentionDays: raw?.auditRetentionDays ?? 30,
    auditMaxEntries: raw?.auditMaxEntries ?? 2000,
    generation: raw?.generation ?? 0
  }
}

export function cloneMcpPolicy(policy: McpPolicy): McpPolicy {
  return normalizeMcpPolicy(policy)
}

function indexEffectiveAccess(
  list: McpEffectiveHostAccess[] | null | undefined
): Record<string, McpEffectiveHostAccess> {
  const map: Record<string, McpEffectiveHostAccess> = {}
  if (!Array.isArray(list)) return map
  for (const item of list) {
    if (item?.hostId) map[item.hostId] = item
  }
  return map
}

interface McpState {
  policy: McpPolicy | null
  status: McpStatus | null
  effectiveAccess: Record<string, McpEffectiveHostAccess>
  audit: McpAuditEntry[]
  diagnostics: string[]
  clientTargets: McpClientTarget[]
  approvalQueue: McpApprovalRequest[]
  /** 兼容旧引用，与 approvalQueue 始终保持同引用 */
  pendingApprovals: McpApprovalRequest[]
  lastTemplateClient: string
  loading: boolean
  saving: boolean
  checking: boolean
  installingBinary: boolean

  initEvents: () => void
  disposeEvents: () => void
  hydrateApprovals: () => Promise<void>
  loadSummary: () => Promise<void>
  loadAll: () => Promise<void>
  recheckStatus: () => Promise<void>
  savePolicy: (policy: McpPolicy) => Promise<McpPolicy>
  setEmergencyReadOnly: (enabled: boolean) => Promise<McpPolicy>
  setPseudonymize: (enabled: boolean) => Promise<AppPrefs>
  rotateToken: () => Promise<McpStatus>
  refreshAudit: (limit?: number) => Promise<void>
  clearAudit: () => Promise<void>
  refreshDiagnostics: () => Promise<void>
  installBinary: () => Promise<McpBinaryInstallResult>
  refreshClientTargets: () => Promise<void>
  previewClientConfig: (clientId: string, transport: string) => Promise<McpClientWritePreview>
  applyClientConfig: (clientId: string, transport: string) => Promise<McpClientWriteResult>
  respondApproval: (
    requestId: string,
    decision: 'once' | 'hour' | 'session' | 'deny',
    confirmWord?: string
  ) => Promise<void>
  setLastTemplateClient: (clientId: string) => void
}

let unsubEvents: Array<() => void> = []

export const useMcpStore = create<McpState>((set, get) => ({
  policy: null,
  status: null,
  effectiveAccess: {},
  audit: [],
  diagnostics: [],
  clientTargets: [],
  approvalQueue: [],
  pendingApprovals: [],
  lastTemplateClient: readStoredTemplateClient(),
  loading: false,
  saving: false,
  checking: false,
  installingBinary: false,

  initEvents: () => {
    if (unsubEvents.length > 0) return
    unsubEvents.push(
      onEvent<McpApprovalRequest>('mcp:approval', (req) => {
        if (!req?.requestId) return
        set((s) => {
          if (s.approvalQueue.some((a) => a.requestId === req.requestId)) return s
          const next = [...s.approvalQueue, req]
          return { approvalQueue: next, pendingApprovals: next }
        })
      }),
      onEvent<McpApprovalResolvedEvent>('mcp:approval:resolved', (ev) => {
        if (!ev?.requestId) return
        set((s) => {
          const next = s.approvalQueue.filter((a) => a.requestId !== ev.requestId)
          if (next.length === s.approvalQueue.length) return s
          return { approvalQueue: next, pendingApprovals: next }
        })
        void get().refreshAudit()
      }),
      onEvent<McpOpenTerminalEvent>('mcp:open-terminal', (ev) => {
        if (!ev?.hostId) return
        void useSessionsStore
          .getState()
          .openSessionAtPath(ev.hostId, ev.remoteDir)
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err)
            toast.error(`MCP 打开主机终端失败：${msg}`)
          })
      })
    )
    void get().hydrateApprovals()
    // 延后至首帧绘制后空闲时机再拉取 MCP 策略/状态/有效权限，避免与主机列表冷启动首屏抢占 IPC 与主线程
    const scheduleIdle = (cb: () => void): (() => void) => {
      if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
        const id = window.requestIdleCallback(cb, { timeout: 220 })
        return () => window.cancelIdleCallback(id)
      }
      const timer = setTimeout(cb, 80)
      return () => clearTimeout(timer)
    }
    const cancelDeferred = scheduleIdle(() => {
      void get().loadSummary()
    })
    unsubEvents.push(cancelDeferred)
  },

  disposeEvents: () => {
    for (const off of unsubEvents) off()
    unsubEvents = []
  },

  hydrateApprovals: async () => {
    try {
      const list = await backendApi.listPendingMcpApprovals()
      if (Array.isArray(list)) {
        set((s) => {
          const seen = new Set(s.approvalQueue.map((a) => a.requestId))
          const merged = [...s.approvalQueue]
          let changed = false
          for (const item of list) {
            if (item?.requestId && !seen.has(item.requestId)) {
              merged.push(item)
              seen.add(item.requestId)
              changed = true
            }
          }
          return changed ? { approvalQueue: merged, pendingApprovals: merged } : s
        })
      }
    } catch {
      // 桥接尚未就绪时静默忽略
    }
  },

  loadSummary: async () => {
    const [policyRes, statusRes, accessRes] = await Promise.allSettled([
      backendApi.getMcpPolicy(),
      backendApi.getMcpStatus(),
      backendApi.evaluateMcpAccess()
    ])
    set((s) => ({
      policy: policyRes.status === 'fulfilled' ? normalizeMcpPolicy(policyRes.value) : s.policy,
      status: statusRes.status === 'fulfilled' ? statusRes.value : s.status,
      effectiveAccess:
        accessRes.status === 'fulfilled' ? indexEffectiveAccess(accessRes.value) : s.effectiveAccess
    }))
  },

  loadAll: async () => {
    set({ loading: true })
    try {
      const [policyRes, statusRes, accessRes, auditRes, targetsRes, diagRes] =
        await Promise.allSettled([
          backendApi.getMcpPolicy(),
          backendApi.getMcpStatus(),
          backendApi.evaluateMcpAccess(),
          backendApi.listMcpAudit(200),
          backendApi.listMcpClientTargets(),
          backendApi.getMcpDiagnostics()
        ])

      if (policyRes.status === 'rejected' && statusRes.status === 'rejected') {
        throw policyRes.reason
      }

      set((s) => ({
        policy: policyRes.status === 'fulfilled' ? normalizeMcpPolicy(policyRes.value) : s.policy,
        status: statusRes.status === 'fulfilled' ? statusRes.value : s.status,
        effectiveAccess:
          accessRes.status === 'fulfilled'
            ? indexEffectiveAccess(accessRes.value)
            : s.effectiveAccess,
        audit: auditRes.status === 'fulfilled' ? (auditRes.value ?? []) : s.audit,
        clientTargets:
          targetsRes.status === 'fulfilled' ? (targetsRes.value ?? []) : s.clientTargets,
        diagnostics: diagRes.status === 'fulfilled' ? (diagRes.value ?? []) : s.diagnostics,
        loading: false
      }))
    } catch (err) {
      set({ loading: false })
      throw err
    }
  },

  recheckStatus: async () => {
    set({ checking: true })
    try {
      const [statusRes, accessRes, targetsRes, diagRes] = await Promise.allSettled([
        backendApi.getMcpStatus(),
        backendApi.evaluateMcpAccess(),
        backendApi.listMcpClientTargets(),
        backendApi.getMcpDiagnostics()
      ])
      set((s) => ({
        status: statusRes.status === 'fulfilled' ? statusRes.value : s.status,
        effectiveAccess:
          accessRes.status === 'fulfilled'
            ? indexEffectiveAccess(accessRes.value)
            : s.effectiveAccess,
        clientTargets:
          targetsRes.status === 'fulfilled' ? (targetsRes.value ?? []) : s.clientTargets,
        diagnostics: diagRes.status === 'fulfilled' ? (diagRes.value ?? []) : s.diagnostics,
        checking: false
      }))
    } catch (err) {
      set({ checking: false })
      throw err
    }
  },

  savePolicy: async (inputPolicy) => {
    set({ saving: true })
    const normalized = normalizeMcpPolicy(inputPolicy)
    try {
      const savedRaw = await backendApi.saveMcpPolicy(normalized)
      const saved = normalizeMcpPolicy(savedRaw)
      const [statusRes, accessRes, diagRes] = await Promise.allSettled([
        backendApi.getMcpStatus(),
        backendApi.evaluateMcpAccess(),
        backendApi.getMcpDiagnostics()
      ])
      set((s) => ({
        policy: saved,
        status: statusRes.status === 'fulfilled' ? statusRes.value : s.status,
        effectiveAccess:
          accessRes.status === 'fulfilled'
            ? indexEffectiveAccess(accessRes.value)
            : s.effectiveAccess,
        diagnostics: diagRes.status === 'fulfilled' ? (diagRes.value ?? []) : s.diagnostics,
        // 策略保存会递增 generation 并作废后端在途审批，同步刷新本地队列
        approvalQueue: [],
        pendingApprovals: [],
        saving: false
      }))
      void get().hydrateApprovals()
      return saved
    } catch (err) {
      set({ saving: false })
      throw err
    }
  },

  setEmergencyReadOnly: async (enabled) => {
    set({ saving: true })
    try {
      const savedRaw = await backendApi.setMcpEmergencyReadOnly(enabled)
      const saved = normalizeMcpPolicy(savedRaw)
      const [statusRes, accessRes] = await Promise.allSettled([
        backendApi.getMcpStatus(),
        backendApi.evaluateMcpAccess()
      ])
      set((s) => ({
        policy: saved,
        status:
          statusRes.status === 'fulfilled'
            ? statusRes.value
            : s.status
              ? { ...s.status, emergencyReadOnly: enabled }
              : s.status,
        effectiveAccess:
          accessRes.status === 'fulfilled'
            ? indexEffectiveAccess(accessRes.value)
            : s.effectiveAccess,
        saving: false
      }))
      return saved
    } catch (err) {
      set({ saving: false })
      throw err
    }
  },

  setPseudonymize: async (enabled) => {
    const saved = await invokeBackend<AppPrefs>('SetMcpPseudonymize', enabled)
    const normalized = normalizeAppPrefs(saved)
    useHostsStore.setState({ prefs: normalized })
    return normalized
  },

  rotateToken: async () => {
    const status = await backendApi.rotateMcpHttpToken()
    set({ status })
    return status
  },

  refreshAudit: async (limit = 200) => {
    try {
      const audit = await backendApi.listMcpAudit(limit)
      set({ audit: audit ?? [] })
    } catch {
      // 由调用方按需提示手动刷新错误
    }
  },

  clearAudit: async () => {
    await backendApi.clearMcpAudit()
    set({ audit: [] })
  },

  refreshDiagnostics: async () => {
    try {
      const diagnostics = await backendApi.getMcpDiagnostics()
      set({ diagnostics: diagnostics ?? [] })
    } catch {
      // 忽略诊断拉取失败
    }
  },

  installBinary: async () => {
    set({ installingBinary: true })
    try {
      const res = await backendApi.installMcpBinary()
      await get().recheckStatus()
      set({ installingBinary: false })
      return res
    } catch (err) {
      set({ installingBinary: false })
      throw err
    }
  },

  refreshClientTargets: async () => {
    try {
      const targets = await backendApi.listMcpClientTargets()
      set({ clientTargets: targets ?? [] })
    } catch {
      // 忽略探测异常
    }
  },

  previewClientConfig: async (clientId, transport) => {
    return backendApi.previewClientMcpConfig(clientId, transport)
  },

  applyClientConfig: async (clientId, transport) => {
    const res = await backendApi.applyClientMcpConfig(clientId, transport)
    void get().refreshClientTargets()
    return res
  },

  respondApproval: async (requestId, decision, confirmWord = '') => {
    await backendApi.mcpApprove(requestId, decision, confirmWord)
    set((s) => {
      const next = s.approvalQueue.filter((a) => a.requestId !== requestId)
      return { approvalQueue: next, pendingApprovals: next }
    })
    void get().refreshAudit()
  },

  setLastTemplateClient: (clientId) => {
    const clean = clientId.trim() || DEFAULT_TEMPLATE_CLIENT
    writeStoredTemplateClient(clean)
    set({ lastTemplateClient: clean })
  }
}))
