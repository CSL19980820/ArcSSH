import type {
  AppPrefs,
  EditableFile,
  Group,
  HostConfig,
  HostListPayload,
  HostProbeResult,
  HostSummary,
  McpApprovalRequest,
  McpAuditEntry,
  McpPolicy,
  McpStatus,
  MonitorSnapshot,
  MountedService,
  PiConfigSaveRequest,
  PiConfigView,
  PiModelInfo,
  PiRunRequest,
  PiRunView,
  PiStatus,
  ServiceDiscovery,
  ServiceProbeResult,
  SessionInfo,
  SftpEntry,
  ShellInfo,
  Snippet,
  TestConnectResult,
  TransferProgress
} from '@/types/arcssh'

interface WailsRuntime {
  EventsOn?: (eventName: string, callback: (...data: unknown[]) => void) => () => void
  WindowMinimise?: () => void
  WindowToggleMaximise?: () => void
  WindowIsMaximised?: () => Promise<boolean>
  WindowSetBackgroundColour?: (R: number, G: number, B: number, A: number) => void
  WindowSetDarkTheme?: () => void
  WindowSetLightTheme?: () => void
  Quit?: () => void
  OnFileDrop?: (callback: (x: number, y: number, paths: string[]) => void, useDropTarget: boolean) => void
  OnFileDropOff?: () => void
}

interface WailsWindow {
  go?: {
    main?: {
      App?: Record<string, (...args: unknown[]) => Promise<unknown>>
    }
  }
  runtime?: WailsRuntime
}

function getWailsApp(): Record<string, (...args: unknown[]) => Promise<unknown>> | undefined {
  return (window as unknown as WailsWindow).go?.main?.App
}

function getWailsRuntime(): WailsRuntime | undefined {
  return (window as unknown as WailsWindow).runtime
}

export function isWailsRuntime(): boolean {
  return typeof getWailsApp() !== 'undefined'
}

export function windowMinimise(): void {
  getWailsRuntime()?.WindowMinimise?.()
}

export function windowToggleMaximise(): void {
  getWailsRuntime()?.WindowToggleMaximise?.()
}

export async function windowIsMaximised(): Promise<boolean> {
  const fn = getWailsRuntime()?.WindowIsMaximised
  if (!fn) return false
  try {
    return Boolean(await fn())
  } catch {
    return false
  }
}

export function windowSetBackgroundColour(r: number, g: number, b: number, a = 255): void {
  getWailsRuntime()?.WindowSetBackgroundColour?.(r, g, b, a)
}

export function windowSetThemeMode(mode: 'dark' | 'light'): void {
  const rt = getWailsRuntime()
  if (!rt) return
  if (mode === 'light') rt.WindowSetLightTheme?.()
  else rt.WindowSetDarkTheme?.()
}

export function quitApp(): void {
  getWailsRuntime()?.Quit?.()
}

export function subscribeWailsFileDrop(
  callback: (x: number, y: number, paths: string[]) => void
): () => void {
  const rt = getWailsRuntime()
  if (!rt || typeof rt.OnFileDrop !== 'function') {
    return () => {}
  }
  rt.OnFileDrop(callback, true)
  return () => {
    rt.OnFileDropOff?.()
  }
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
  const wailsRuntime = getWailsRuntime()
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
  sftpReadEditableFile: (sessionId: string, remotePath: string, force: boolean) =>
    callBackend<EditableFile>('SftpReadEditableFile', sessionId, remotePath, force),
  sftpWriteEditableFile: (
    sessionId: string,
    remotePath: string,
    content: string,
    encoding: string
  ) => callBackend<void>('SftpWriteEditableFile', sessionId, remotePath, content, encoding),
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
  sftpRelayTransfer: (srcSessionId: string, srcPath: string, dstSessionId: string, dstPath: string) =>
    callBackend<string>('SftpRelayTransfer', srcSessionId, srcPath, dstSessionId, dstPath),
  sftpRelayTransferOverwrite: (
    srcSessionId: string,
    srcPath: string,
    dstSessionId: string,
    dstPath: string,
    overwrite: boolean
  ) =>
    callBackend<string>(
      'SftpRelayTransferOverwrite',
      srcSessionId,
      srcPath,
      dstSessionId,
      dstPath,
      overwrite
    ),
  getTransfer: (transferId: string) =>
    callBackend<TransferProgress>('GetTransfer', transferId),

  startMonitor: (sessionId: string, intervalMs: number) =>
    callBackend<void>('StartMonitor', sessionId, intervalMs),
  stopMonitor: (sessionId: string) => callBackend<void>('StopMonitor', sessionId),
  getMonitorSnapshot: (sessionId: string) =>
    callBackend<MonitorSnapshot>('GetMonitorSnapshot', sessionId),

  discoverHostServices: (hostId: string) =>
    callBackend<ServiceDiscovery>('DiscoverHostServices', hostId),
  listMountedServices: (hostId = '') =>
    callBackend<MountedService[]>('ListMountedServices', hostId),
  saveMountedService: (value: MountedService) =>
    callBackend<MountedService>('SaveMountedService', value),
  deleteMountedService: (serviceId: string) =>
    callBackend<void>('DeleteMountedService', serviceId),
  startServiceProbing: (serviceIds: string[], intervalMs: number) =>
    callBackend<void>('StartServiceProbing', serviceIds, intervalMs),
  stopServiceProbing: () => callBackend<void>('StopServiceProbing'),
  probeServicesOnce: (serviceIds: string[]) =>
    callBackend<ServiceProbeResult[]>('ProbeServicesOnce', serviceIds),

  listSnippets: () => callBackend<Snippet[]>('ListSnippets'),
  saveSnippet: (value: Snippet) => callBackend<Snippet>('SaveSnippet', value),
  deleteSnippet: (snippetId: string) => callBackend<void>('DeleteSnippet', snippetId),

  getMcpPolicy: () => callBackend<McpPolicy>('GetMcpPolicy'),
  saveMcpPolicy: (policy: McpPolicy) => callBackend<McpPolicy>('SaveMcpPolicy', policy),
  getMcpStatus: () => callBackend<McpStatus>('GetMcpStatus'),
  rotateMcpHttpToken: () => callBackend<McpStatus>('RotateMcpHttpToken'),
  listPendingMcpApprovals: () => callBackend<McpApprovalRequest[]>('ListPendingMcpApprovals'),
  respondMcpApproval: (requestId: string, decision: string) =>
    callBackend<void>('RespondMcpApproval', requestId, decision),
  listMcpAudit: (limit = 100) => callBackend<McpAuditEntry[]>('ListMcpAudit', limit),

  getPiConfig: () => callBackend<PiConfigView>('GetPiConfig'),
  savePiConfig: (req: PiConfigSaveRequest) => callBackend<PiConfigView>('SavePiConfig', req),
  checkPiStatus: () => callBackend<PiStatus>('CheckPiStatus'),
  listPiModels: () => callBackend<PiModelInfo[]>('ListPiModels'),
  startPiRun: (req: PiRunRequest) => callBackend<string>('StartPiRun', req),
  abortPiRun: (runId: string) => callBackend<void>('AbortPiRun', runId),
  getPiRun: (runId: string) => callBackend<PiRunView>('GetPiRun', runId)
}
