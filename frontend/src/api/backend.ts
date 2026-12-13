import type {
  AppPrefs,
  BuildInfo,
  EditableFile,
  Group,
  HostConfig,
  HostListPayload,
  HostProbeResult,
  HostSummary,
  McpApprovalRequest,
  McpAuditEntry,
  McpBinaryInstallResult,
  McpClientTarget,
  McpClientWritePreview,
  McpClientWriteResult,
  McpEffectiveHostAccess,
  McpPolicy,
  McpStatus,
  MonitorSnapshot,
  MountedService,
  PiConfigSaveRequest,
  PiConfigView,
  PiModelInfo,
  PiRunRequest,
  PiRunView,
  PiSkillInfo,
  PiStatus,
  QuickConnectRequest,
  ServiceDiscovery,
  ServiceProbeResult,
  SessionInfo,
  SftpEntry,
  SftpSaveEditableResult,
  ShellInfo,
  Snippet,
  SshConfigCandidate,
  TestConnectResult,
  TransferProgress,
  UpdateCheckResult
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
  updateHostBookmarks: (hostId: string, bookmarks: string[]) =>
    callBackend<HostSummary>('UpdateHostBookmarks', hostId, bookmarks),
  parseOpenSSHConfig: () => callBackend<SshConfigCandidate[]>('ParseOpenSSHConfig'),
  importOpenSSHConfigs: (items: SshConfigCandidate[], groupId = '') =>
    callBackend<HostSummary[]>('ImportOpenSSHConfigs', items, groupId),
  exportHostsJSON: (includeSecrets = false) =>
    callBackend<string>('ExportHostsJSON', includeSecrets),
  importHostsJSON: (rawJSON: string) => callBackend<number>('ImportHostsJSON', rawJSON),
  saveAppPrefs: (prefs: AppPrefs) => callBackend<void>('SaveAppPrefs', prefs),
  selectPrivateKeyFile: () => callBackend<string>('SelectPrivateKeyFile'),
  listLocalSSHKeys: () => callBackend<string[]>('ListLocalSSHKeys'),
  saveTextFileDialog: (defaultName: string, content: string) =>
    callBackend<string>('SaveTextFileDialog', defaultName, content),
  forceQuit: () => callBackend<void>('ForceQuit'),
  hideToTray: () => callBackend<void>('HideToTray'),
  getAppBuildInfo: () => callBackend<BuildInfo>('GetAppBuildInfo'),
  checkForUpdates: () => callBackend<UpdateCheckResult>('CheckForUpdates'),
  openDataDir: () => callBackend<void>('OpenDataDir'),

  testConnection: (cfg: HostConfig) => callBackend<TestConnectResult>('TestConnection', cfg),
  respondHostKey: (challengeId: string, accept: boolean) =>
    callBackend<void>('RespondHostKey', challengeId, accept),
  respondAuthPrompt: (challengeId: string, answers: string[], accept: boolean) =>
    callBackend<void>('RespondAuthPrompt', challengeId, answers, accept),
  startHostProbing: (hostIds: string[], includeMetrics: boolean) =>
    callBackend<void>('StartHostProbing', hostIds, includeMetrics),
  stopHostProbing: () => callBackend<void>('StopHostProbing'),
  probeHostsOnce: (hostIds: string[], includeMetrics: boolean) =>
    callBackend<HostProbeResult[]>('ProbeHostsOnce', hostIds, includeMetrics),

  connectHost: (hostId: string) => callBackend<SessionInfo>('ConnectHost', hostId),
  connectHostWithSize: (hostId: string, cols: number, rows: number) =>
    callBackend<SessionInfo>('ConnectHostWithSize', hostId, cols, rows),
  openShell: (sessionId: string) => callBackend<ShellInfo>('OpenShell', sessionId),
  openShellWithSize: (sessionId: string, cols: number, rows: number) =>
    callBackend<ShellInfo>('OpenShellWithSize', sessionId, cols, rows),
  reconnectSession: (sessionId: string, cols = 80, rows = 24) =>
    callBackend<SessionInfo>('ReconnectSession', sessionId, cols, rows),
  quickConnect: (req: QuickConnectRequest) => callBackend<SessionInfo>('QuickConnect', req),
  closeShell: (sessionId: string, shellId: string) =>
    callBackend<void>('CloseShell', sessionId, shellId),
  closeSession: (sessionId: string) => callBackend<void>('CloseSession', sessionId),
  listSessions: () => callBackend<SessionInfo[]>('ListSessions'),
  getShellCwd: (sessionId: string, shellId: string) =>
    callBackend<string>('GetShellCwd', sessionId, shellId),
  getRemoteShellHistory: (sessionId: string, limit?: number) =>
    callBackend<string[]>('GetRemoteShellHistory', sessionId, limit ?? 300),

  sftpList: (sessionId: string, path: string, showHidden: boolean) =>
    callBackend<SftpEntry[]>('SftpList', sessionId, path, showHidden),
  sftpMkdir: (sessionId: string, path: string) => callBackend<void>('SftpMkdir', sessionId, path),
  sftpCreateFile: (sessionId: string, path: string) =>
    callBackend<void>('SftpCreateFile', sessionId, path),
  sftpRename: (sessionId: string, oldPath: string, newPath: string) =>
    callBackend<void>('SftpRename', sessionId, oldPath, newPath),
  sftpDelete: (sessionId: string, path: string) => callBackend<void>('SftpDelete', sessionId, path),
  sftpDeletePaths: (sessionId: string, remotePaths: string[]) =>
    callBackend<void>('SftpDeletePaths', sessionId, remotePaths),
  sftpChmod: (sessionId: string, path: string, modeOctal: string) =>
    callBackend<void>('SftpChmod', sessionId, path, modeOctal),
  sftpChmodRecursive: (sessionId: string, remotePath: string, permOctal: string, recursive: boolean) =>
    callBackend<void>('SftpChmodRecursive', sessionId, remotePath, permOctal, recursive),
  sftpStat: (sessionId: string, remotePath: string) =>
    callBackend<SftpEntry>('SftpStat', sessionId, remotePath),
  sftpCompress: (sessionId: string, remotePaths: string[], archiveName: string) =>
    callBackend<string>('SftpCompress', sessionId, remotePaths, archiveName),
  sftpExtract: (sessionId: string, remotePath: string) =>
    callBackend<void>('SftpExtract', sessionId, remotePath),
  sftpReadText: (sessionId: string, path: string) =>
    callBackend<string>('SftpReadText', sessionId, path),
  sftpWriteText: (sessionId: string, path: string, content: string) =>
    callBackend<void>('SftpWriteText', sessionId, path, content),
  sftpReadEditableFile: (sessionId: string, remotePath: string, force: boolean) =>
    callBackend<EditableFile>('SftpReadEditableFile', sessionId, remotePath, force),
  sftpReadEditableFileWithEncoding: (
    sessionId: string,
    remotePath: string,
    force: boolean,
    encoding: string
  ) =>
    callBackend<EditableFile>(
      'SftpReadEditableFileWithEncoding',
      sessionId,
      remotePath,
      force,
      encoding
    ),
  sftpWriteEditableFile: (
    sessionId: string,
    remotePath: string,
    content: string,
    encoding: string
  ) => callBackend<void>('SftpWriteEditableFile', sessionId, remotePath, content, encoding),
  sftpSaveEditableFile: (
    sessionId: string,
    remotePath: string,
    content: string,
    encoding: string,
    expectedModTime: number,
    expectedSize: number
  ) =>
    callBackend<SftpSaveEditableResult>(
      'SftpSaveEditableFile',
      sessionId,
      remotePath,
      content,
      encoding,
      expectedModTime,
      expectedSize
    ),
  sftpUploadDialog: (sessionId: string, remoteDir: string) =>
    callBackend<string[]>('SftpUploadDialog', sessionId, remoteDir),
  sftpUploadDirectoryDialog: (sessionId: string, remoteDir: string) =>
    callBackend<string[]>('SftpUploadDirectoryDialog', sessionId, remoteDir),
  sftpUploadPaths: (sessionId: string, remoteDir: string, localPaths: string[]) =>
    callBackend<string[]>('SftpUploadPaths', sessionId, remoteDir, localPaths),
  sftpUploadBytes: (sessionId: string, remotePath: string, base64Data: string) =>
    callBackend<string>('SftpUploadBytes', sessionId, remotePath, base64Data),
  sftpDownloadDialog: (sessionId: string, remotePath: string) =>
    callBackend<string>('SftpDownloadDialog', sessionId, remotePath),
  sftpDownloadPaths: (sessionId: string, remotePaths: string[], localDir = '') =>
    callBackend<void>('SftpDownloadPaths', sessionId, remotePaths, localDir),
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
  setMonitorMode: (sessionId: string, intervalMs: number, includeProcs: boolean) =>
    callBackend<void>('SetMonitorMode', sessionId, intervalMs, includeProcs),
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
  evaluateMcpAccess: () => callBackend<McpEffectiveHostAccess[]>('EvaluateMcpAccess'),
  setMcpEmergencyReadOnly: (enabled: boolean) =>
    callBackend<McpPolicy>('SetMcpEmergencyReadOnly', enabled),
  getMcpStatus: () => callBackend<McpStatus>('GetMcpStatus'),
  getMcpDiagnostics: () => callBackend<string[]>('GetMcpDiagnostics'),
  rotateMcpHttpToken: () => callBackend<McpStatus>('RotateMcpHttpToken'),
  listPendingMcpApprovals: () => callBackend<McpApprovalRequest[]>('ListPendingMcpApprovals'),
  respondMcpApproval: (requestId: string, decision: string) =>
    callBackend<void>('RespondMcpApproval', requestId, decision),
  listMcpAudit: (limit = 100) => callBackend<McpAuditEntry[]>('ListMcpAudit', limit),
  clearMcpAudit: () => callBackend<void>('ClearMcpAudit'),
  installMcpBinary: () => callBackend<McpBinaryInstallResult>('InstallMcpBinary'),
  listMcpClientTargets: () => callBackend<McpClientTarget[]>('ListMcpClientTargets'),
  previewClientMcpConfig: (clientId: string, transport: string) =>
    callBackend<McpClientWritePreview>('PreviewClientMcpConfig', clientId, transport),
  applyClientMcpConfig: (clientId: string, transport: string) =>
    callBackend<McpClientWriteResult>('ApplyClientMcpConfig', clientId, transport),

  getPiConfig: () => callBackend<PiConfigView>('GetPiConfig'),
  savePiConfig: (req: PiConfigSaveRequest) => callBackend<PiConfigView>('SavePiConfig', req),
  checkPiStatus: () => callBackend<PiStatus>('CheckPiStatus'),
  listPiModels: () => callBackend<PiModelInfo[]>('ListPiModels'),
  startPiRun: (req: PiRunRequest) => callBackend<string>('StartPiRun', req),
  abortPiRun: (runId: string) => callBackend<void>('AbortPiRun', runId),
  getPiRun: (runId: string) => callBackend<PiRunView>('GetPiRun', runId),
  listPiSkills: () => callBackend<PiSkillInfo[]>('ListPiSkills'),
  setPiSkillEnabled: (id: string, enabled: boolean) =>
    callBackend<PiSkillInfo[]>('SetPiSkillEnabled', id, enabled),
  importPiSkillDialog: () => callBackend<PiSkillInfo[]>('ImportPiSkillDialog'),
  deleteCustomPiSkill: (id: string) => callBackend<PiSkillInfo[]>('DeleteCustomPiSkill', id),
  readPiSkillContent: (id: string) => callBackend<string>('ReadPiSkillContent', id)
}
