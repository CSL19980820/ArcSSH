import type {
  LocalShellProfile,
  SessionInfo,
  SessionLogEntry,
  SessionLogSearchHit,
  WorkspaceTemplate
} from '@/types/arcssh'

export interface SessionLogReadResult {
  content: string
  offset: number
  nextOffset: number
  totalSize: number
  hasMore: boolean
}

type WailsAppRecord = Record<string, (...args: unknown[]) => Promise<unknown>>

const WORKSPACE_TEMPLATES_STORAGE_KEY = 'arcssh.workspace.templates.v1'
const SESSION_RESTORE_STORAGE_KEY = 'arcssh.session.restore.v1'

function getWailsApp(): WailsAppRecord | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { go?: { main?: { App?: WailsAppRecord } } }).go?.main?.App
}

async function callOptionalWails<T>(method: string, ...args: unknown[]): Promise<{ ok: true; value: T } | { ok: false }> {
  const fn = getWailsApp()?.[method]
  if (typeof fn !== 'function') return { ok: false }
  const value = (await fn(...args)) as T
  return { ok: true, value }
}

export async function listLocalShellsBridge(): Promise<LocalShellProfile[]> {
  const res = await callOptionalWails<LocalShellProfile[]>('ListLocalShells')
  return res.ok && Array.isArray(res.value) ? res.value : []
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
  const res = await callOptionalWails<SessionLogEntry[]>('ListSessionLogs', hostId, limit)
  return res.ok && Array.isArray(res.value) ? res.value : []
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
  const res = await callOptionalWails<SessionLogSearchHit[]>('SearchSessionLogs', query, hostId, limit)
  return res.ok && Array.isArray(res.value) ? res.value : []
}

export async function deleteSessionLogBridge(logId: string): Promise<void> {
  const res = await callOptionalWails<void>('DeleteSessionLog', logId)
  if (!res.ok) {
    throw new Error('当前环境不支持删除会话日志')
  }
}

export async function clearSessionLogsBridge(hostId = ''): Promise<number> {
  const res = await callOptionalWails<number>('ClearSessionLogs', hostId)
  return res.ok && typeof res.value === 'number' ? res.value : 0
}

export async function openSessionLogsDirBridge(): Promise<void> {
  await callOptionalWails<void>('OpenSessionLogsDir')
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
