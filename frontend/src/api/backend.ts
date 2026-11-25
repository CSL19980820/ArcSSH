import type {
  AppPrefs,
  Group,
  HostConfig,
  HostListPayload,
  HostProbeResult,
  HostSummary,
  MonitorSnapshot,
  SessionInfo,
  SftpEntry,
  ShellInfo,
  TestConnectResult
} from '@/types/arcssh'

interface WailsWindow {
  go?: {
    main?: {
      App?: Record<string, (...args: unknown[]) => Promise<unknown>>
    }
  }
  runtime?: {
    EventsOn?: (eventName: string, callback: (...data: unknown[]) => void) => () => void
  }
}

function getWailsApp(): Record<string, (...args: unknown[]) => Promise<unknown>> | undefined {
  return (window as unknown as WailsWindow).go?.main?.App
}

export function isWailsRuntime(): boolean {
  return typeof getWailsApp() !== 'undefined'
}

async function callBackend<T>(method: string, ...args: unknown[]): Promise<T> {
  const wailsApp = getWailsApp()
  if (wailsApp && typeof wailsApp[method] === 'function') {
    return (await wailsApp[method](...args)) as T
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

// Single shared SSE multiplexer when running in browser devserver mode
let sseSource: EventSource | null = null
const sseListeners = new Map<string, Set<(data: unknown) => void>>()

function ensureSseAttached(eventName: string) {
  if (!sseSource) {
    sseSource = new EventSource('/events')
  }
  if (sseListeners.has(eventName)) return
  const handlers = new Set<(data: unknown) => void>()
  sseListeners.set(eventName, handlers)
  sseSource.addEventListener(eventName, (ev) => {
    const msg = ev as MessageEvent<string>
    let payload: unknown = msg.data
    try {
      payload = JSON.parse(msg.data)
    } catch {
      // Keep raw string when non-JSON
    }
    for (const fn of handlers) {
      fn(payload)
    }
  })
}

export function onEvent<T>(eventName: string, handler: (payload: T) => void): () => void {
  const wailsRuntime = (window as unknown as WailsWindow).runtime
  if (wailsRuntime && typeof wailsRuntime.EventsOn === 'function') {
    return wailsRuntime.EventsOn(eventName, (data: unknown) => {
      handler(data as T)
    })
  }

  ensureSseAttached(eventName)
  const set = sseListeners.get(eventName)!
  const wrapped = (data: unknown) => handler(data as T)
  set.add(wrapped)

  return () => {
    set.delete(wrapped)
    let total = 0
    for (const s of sseListeners.values()) total += s.size
    if (total === 0 && sseSource) {
      sseSource.close()
      sseSource = null
      sseListeners.clear()
    }
  }
}

export const backendApi = {
  listHosts: () => callBackend<HostListPayload>('ListHosts'),
  saveGroup: (group: Group) => callBackend<Group>('SaveGroup', group),
  deleteGroup: (groupId: string) => callBackend<void>('DeleteGroup', groupId),
  saveHost: (cfg: HostConfig) => callBackend<HostSummary>('SaveHost', cfg),
  getHostForEdit: (hostId: string) => callBackend<HostConfig>('GetHostForEdit', hostId),
  deleteHost: (hostId: string) => callBackend<void>('DeleteHost', hostId),
  duplicateHost: (hostId: string) => callBackend<HostSummary>('DuplicateHost', hostId),
  toggleFavorite: (hostId: string, favorite: boolean) =>
    callBackend<void>('ToggleFavorite', hostId, favorite),
  copyConnectionInfo: (hostId: string, includeSecret: boolean) =>
    callBackend<string>('CopyConnectionInfo', hostId, includeSecret),
  saveAppPrefs: (prefs: AppPrefs) => callBackend<void>('SaveAppPrefs', prefs),
  selectPrivateKeyFile: () => callBackend<string>('SelectPrivateKeyFile'),

  testConnection: (cfg: HostConfig) => callBackend<TestConnectResult>('TestConnection', cfg),
  respondHostKey: (challengeId: string, accept: boolean) =>
    callBackend<void>('RespondHostKey', challengeId, accept),
  startHostProbing: (hostIds: string[], includeMetrics: boolean) =>
    callBackend<void>('StartHostProbing', hostIds, includeMetrics),
  stopHostProbing: () => callBackend<void>('StopHostProbing'),
  probeHostsOnce: (hostIds: string[], includeMetrics: boolean) =>
    callBackend<HostProbeResult[]>('ProbeHostsOnce', hostIds, includeMetrics),

  connectHost: (hostId: string) => callBackend<SessionInfo>('ConnectHost', hostId),
  openShell: (sessionId: string) => callBackend<ShellInfo>('OpenShell', sessionId),
  closeShell: (sessionId: string, shellId: string) =>
    callBackend<void>('CloseShell', sessionId, shellId),
  closeSession: (sessionId: string) => callBackend<void>('CloseSession', sessionId),
  listSessions: () => callBackend<SessionInfo[]>('ListSessions'),
  getShellCwd: (sessionId: string, shellId: string) =>
    callBackend<string>('GetShellCwd', sessionId, shellId),

  sftpList: (sessionId: string, path: string, showHidden: boolean) =>
    callBackend<SftpEntry[]>('SftpList', sessionId, path, showHidden),
  sftpMkdir: (sessionId: string, path: string) => callBackend<void>('SftpMkdir', sessionId, path),
  sftpCreateFile: (sessionId: string, path: string) =>
    callBackend<void>('SftpCreateFile', sessionId, path),
  sftpRename: (sessionId: string, oldPath: string, newPath: string) =>
    callBackend<void>('SftpRename', sessionId, oldPath, newPath),
  sftpDelete: (sessionId: string, path: string) => callBackend<void>('SftpDelete', sessionId, path),
  sftpChmod: (sessionId: string, path: string, modeOctal: string) =>
    callBackend<void>('SftpChmod', sessionId, path, modeOctal),
  sftpReadText: (sessionId: string, path: string) =>
    callBackend<string>('SftpReadText', sessionId, path),
  sftpWriteText: (sessionId: string, path: string, content: string) =>
    callBackend<void>('SftpWriteText', sessionId, path, content),
  sftpUploadDialog: (sessionId: string, remoteDir: string) =>
    callBackend<string[]>('SftpUploadDialog', sessionId, remoteDir),
  sftpUploadPaths: (sessionId: string, remoteDir: string, localPaths: string[]) =>
    callBackend<string[]>('SftpUploadPaths', sessionId, remoteDir, localPaths),
  sftpUploadBytes: (sessionId: string, remotePath: string, base64Data: string) =>
    callBackend<string>('SftpUploadBytes', sessionId, remotePath, base64Data),
  sftpDownloadDialog: (sessionId: string, remotePath: string) =>
    callBackend<string>('SftpDownloadDialog', sessionId, remotePath),
  sftpCancelTransfer: (transferId: string) =>
    callBackend<void>('SftpCancelTransfer', transferId),

  startMonitor: (sessionId: string, intervalMs: number) =>
    callBackend<void>('StartMonitor', sessionId, intervalMs),
  stopMonitor: (sessionId: string) => callBackend<void>('StopMonitor', sessionId),
  getMonitorSnapshot: (sessionId: string) =>
    callBackend<MonitorSnapshot>('GetMonitorSnapshot', sessionId)
}
