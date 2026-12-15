import { onEvent } from '@/api/backend'
import type {
  CommandCompletionItem,
  LocalShellProfile,
  MuxSessionItem,
  SessionInfo,
  SessionLogEntry,
  SessionLogSearchHit,
  SftpEntry,
  ShellInfo,
  TransferBannerEvent,
  WorkspaceTemplate
} from '@/types/arcssh'

export interface SessionLogReadResult {
  content: string
  offset: number
  nextOffset: number
  totalSize: number
  hasMore: boolean
}

export interface InbandTransferPromptEvent {
  transferId: string
  sessionId: string
  shellId: string
  protocol: string
  direction: string
  directory?: boolean
}

export interface MuxAttachedEvent {
  sessionId: string
  tool: string
  name: string
  shell: ShellInfo
}

export interface SftpEntriesUpdatedEvent {
  sessionId: string
  path: string
  entries: SftpEntry[]
}

type WailsAppRecord = Record<string, (...args: unknown[]) => Promise<unknown>>

const WORKSPACE_TEMPLATES_STORAGE_KEY = 'arcssh.workspace.templates.v1'
const SESSION_RESTORE_STORAGE_KEY = 'arcssh.session.restore.v1'

function getWailsApp(): WailsAppRecord | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { go?: { main?: { App?: WailsAppRecord } } }).go?.main?.App
}

async function callOptionalWails<T>(
  method: string,
  ...args: unknown[]
): Promise<{ ok: true; value: T } | { ok: false }> {
  const fn = getWailsApp()?.[method]
  if (typeof fn === 'function') {
    const value = (await fn(...args)) as T
    return { ok: true, value }
  }

  if (typeof fetch !== 'function') return { ok: false }

  try {
    const resp = await fetch(`/api/${encodeURIComponent(method)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args })
    })
    const text = await resp.text()
    if (!text) {
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      return { ok: true, value: undefined as unknown as T }
    }
    const parsed = JSON.parse(text) as { data?: T; error?: string }
    if (!resp.ok || parsed.error) {
      throw new Error(parsed.error || `HTTP ${resp.status}`)
    }
    return { ok: true, value: parsed.data as T }
  } catch (err) {
    // 浏览器环境遇到 404/未实现等接口错误时向上传递明确原因，无网络能力则降级
    if (err instanceof TypeError) {
      return { ok: false }
    }
    throw err
  }
}

export async function listLocalShellsBridge(): Promise<LocalShellProfile[]> {
  try {
    const res = await callOptionalWails<LocalShellProfile[]>('ListLocalShells')
    return res.ok && Array.isArray(res.value) ? res.value : []
  } catch {
    return []
  }
}

export async function openLocalTerminalBridge(
  profileId = '',
  cwd = '',
  cols = 100,
  rows = 30
): Promise<SessionInfo> {
  const res = await callOptionalWails<SessionInfo>('OpenLocalTerminal', profileId, cwd, cols, rows)
  if (!res.ok) {
    throw new Error('本地终端功能需要运行在桌面客户端环境中')
  }
  return res.value
}

export async function closeLocalTerminalBridge(sessionId: string): Promise<void> {
  await callOptionalWails<void>('CloseLocalTerminal', sessionId).catch(() => {})
}

export async function listSessionLogsBridge(hostId = '', limit = 200): Promise<SessionLogEntry[]> {
  try {
    const res = await callOptionalWails<SessionLogEntry[]>('ListSessionLogs', hostId, limit)
    return res.ok && Array.isArray(res.value) ? res.value : []
  } catch {
    return []
  }
}

export async function readSessionLogBridge(
  logId: string,
  offset = 0,
  maxBytes = 256 * 1024,
  tailBytes = 0
): Promise<SessionLogReadResult> {
  const res = await callOptionalWails<SessionLogReadResult>(
    'ReadSessionLog',
    logId,
    offset,
    maxBytes,
    tailBytes
  )
  if (!res.ok) {
    throw new Error('当前环境不支持读取本地会话日志文件')
  }
  return res.value
}

export async function searchSessionLogsBridge(
  query: string,
  hostId = '',
  limit = 120
): Promise<SessionLogSearchHit[]> {
  try {
    const res = await callOptionalWails<SessionLogSearchHit[]>('SearchSessionLogs', query, hostId, limit)
    return res.ok && Array.isArray(res.value) ? res.value : []
  } catch {
    return []
  }
}

export async function deleteSessionLogBridge(logId: string): Promise<void> {
  const res = await callOptionalWails<void>('DeleteSessionLog', logId)
  if (!res.ok) {
    throw new Error('当前环境不支持删除会话日志')
  }
}

export async function clearSessionLogsBridge(hostId = ''): Promise<number> {
  try {
    const res = await callOptionalWails<number>('ClearSessionLogs', hostId)
    return res.ok && typeof res.value === 'number' ? res.value : 0
  } catch {
    return 0
  }
}

export async function openSessionLogsDirBridge(): Promise<void> {
  await callOptionalWails<void>('OpenSessionLogsDir').catch(() => {})
}

export async function listWorkspaceTemplatesBridge(): Promise<WorkspaceTemplate[]> {
  try {
    const res = await callOptionalWails<WorkspaceTemplate[]>('ListWorkspaceTemplates')
    if (res.ok && Array.isArray(res.value)) return res.value
  } catch {
    // 降级本地存储
  }
  try {
    const raw = localStorage.getItem(WORKSPACE_TEMPLATES_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? (parsed as WorkspaceTemplate[]) : []
  } catch {
    return []
  }
}

export async function saveWorkspaceTemplateBridge(tpl: WorkspaceTemplate): Promise<WorkspaceTemplate> {
  try {
    const res = await callOptionalWails<WorkspaceTemplate>('SaveWorkspaceTemplate', tpl)
    if (res.ok && res.value) return res.value
  } catch {
    // 降级本地存储
  }
  const existing = await listWorkspaceTemplatesBridge()
  const now = Date.now()
  const saved: WorkspaceTemplate = {
    ...tpl,
    id: tpl.id || `tpl-${now.toString(36)}`,
    createdAt: tpl.createdAt || now,
    updatedAt: now
  }
  const idx = existing.findIndex((item) => item.id === saved.id)
  const next = idx >= 0 ? existing.map((item, i) => (i === idx ? saved : item)) : [...existing, saved]
  try {
    localStorage.setItem(WORKSPACE_TEMPLATES_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 忽略配额异常
  }
  return saved
}

export async function deleteWorkspaceTemplateBridge(id: string): Promise<void> {
  try {
    const res = await callOptionalWails<void>('DeleteWorkspaceTemplate', id)
    if (res.ok) return
  } catch {
    // 降级本地存储
  }
  const existing = await listWorkspaceTemplatesBridge()
  try {
    localStorage.setItem(
      WORKSPACE_TEMPLATES_STORAGE_KEY,
      JSON.stringify(existing.filter((item) => item.id !== id))
    )
  } catch {
    // 忽略配额异常
  }
}

export async function saveSessionRestoreSnapshotBridge(snapshotJSON: string): Promise<void> {
  try {
    localStorage.setItem(SESSION_RESTORE_STORAGE_KEY, snapshotJSON)
  } catch {
    // 忽略本地存储异常
  }
  try {
    await callOptionalWails<void>('SaveSessionRestoreSnapshot', snapshotJSON)
  } catch {
    // 非桌面环境静默跳过
  }
}

export async function loadSessionRestoreSnapshotBridge(): Promise<string> {
  try {
    const res = await callOptionalWails<string>('LoadSessionRestoreSnapshot')
    if (res.ok && typeof res.value === 'string' && res.value.trim()) {
      return res.value
    }
  } catch {
    // 降级本地存储
  }
  try {
    return localStorage.getItem(SESSION_RESTORE_STORAGE_KEY) || ''
  } catch {
    return ''
  }
}

// ============================================================
// Wave 3A 新增桥接：命令历史持久化、多源补全、远程复用器、带内传输、WSL 联动与异步目录更新
// ============================================================

export async function recordCommandHistoryBridge(
  hostID: string,
  cmd: string,
  scope = 'host'
): Promise<void> {
  try {
    await callOptionalWails<void>('RecordCommandHistory', hostID, cmd, scope)
  } catch {
    // 后端历史持久化失败不阻塞终端输入流程
  }
}

export async function suggestCompletionsBridge(
  sessionID: string,
  hostID: string,
  prefix: string,
  cwd: string
): Promise<CommandCompletionItem[]> {
  try {
    const res = await callOptionalWails<CommandCompletionItem[]>(
      'SuggestCompletions',
      sessionID,
      hostID,
      prefix,
      cwd
    )
    return res.ok && Array.isArray(res.value) ? res.value : []
  } catch {
    return []
  }
}

export async function listRemoteMuxSessionsBridge(sessionID: string): Promise<MuxSessionItem[]> {
  const res = await callOptionalWails<MuxSessionItem[]>('ListRemoteMuxSessions', sessionID)
  if (!res.ok) return []
  return Array.isArray(res.value) ? res.value : []
}

export async function attachRemoteMuxSessionBridge(
  sessionID: string,
  tool: string,
  name: string
): Promise<void> {
  const res = await callOptionalWails<void>('AttachRemoteMuxSession', sessionID, tool, name)
  if (!res.ok) {
    throw new Error('当前环境不支持附着远程复用器会话')
  }
}

export async function respondInbandTransferBridge(
  transferID: string,
  accept: boolean,
  saveDir: string
): Promise<void> {
  const res = await callOptionalWails<void>('RespondInbandTransfer', transferID, accept, saveDir)
  if (!res.ok) {
    throw new Error('当前环境不支持响应带内文件传输请求')
  }
}

export async function resolveWslLocalRootBridge(distro: string): Promise<string> {
  try {
    const res = await callOptionalWails<string>('ResolveWslLocalRoot', distro)
    return res.ok && typeof res.value === 'string' ? res.value : ''
  } catch {
    return ''
  }
}

export async function convertWslDropPathBridge(rawPath: string, distro: string): Promise<string> {
  try {
    const res = await callOptionalWails<string>('ConvertWslDropPath', rawPath, distro)
    return res.ok && typeof res.value === 'string' && res.value ? res.value : rawPath
  } catch {
    return rawPath
  }
}

export async function listWslDistrosBridge(): Promise<string[]> {
  try {
    const res = await callOptionalWails<string[]>('ListWslDistros')
    return res.ok && Array.isArray(res.value) ? res.value : []
  } catch {
    return []
  }
}

export async function sftpListAsyncBridge(
  sessionID: string,
  remotePath: string,
  showHidden: boolean
): Promise<SftpEntry[] | null> {
  try {
    const res = await callOptionalWails<SftpEntry[]>('SftpListAsync', sessionID, remotePath, showHidden)
    return res.ok && Array.isArray(res.value) ? res.value : null
  } catch {
    return null
  }
}

export function onInbandTransferPrompt(
  handler: (payload: InbandTransferPromptEvent) => void
): () => void {
  return onEvent<InbandTransferPromptEvent>('transfer:inband:prompt', (payload) => {
    if (payload && typeof payload === 'object') handler(payload)
  })
}

export function onTransferBanner(handler: (payload: TransferBannerEvent) => void): () => void {
  return onEvent<TransferBannerEvent>('transfer:banner', (payload) => {
    if (payload && typeof payload === 'object') handler(payload)
  })
}

export function onMuxAttached(handler: (payload: MuxAttachedEvent) => void): () => void {
  return onEvent<MuxAttachedEvent>('mux:attached', (payload) => {
    if (payload && typeof payload === 'object') handler(payload)
  })
}

export function onSftpEntriesUpdated(handler: (payload: SftpEntriesUpdatedEvent) => void): () => void {
  return onEvent<SftpEntriesUpdatedEvent>('sftp:entries-updated', (payload) => {
    if (payload && typeof payload === 'object') handler(payload)
  })
}
