import type {
  AgentDriverConfig,
  AgentEnvironmentCheck,
  AgentModelListResult,
  AiMessage,
  AiSessionSummary,
  AppLockStatus,
  AppPrefs,
  AutoDetectDriversResult,
  BackupEntry,
  BuildInfo,
  CrashLogSummary,
  CredentialKey,
  DiagReportResult,
  EditableFile,
  FileChunkRequest,
  FileChunkResponse,
  Group,
  HostConfig,
  HostListPayload,
  HostProbeResult,
  HostSummary,
  Identity,
  KnownHostEntry,
  LargeFileMeta,
  LargeFileSearchRequest,
  LargeFileSearchResponse,
  LocalFsEntry,
  LocalShellProfile,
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
  OfflineBackupResult,
  PiConfigSaveRequest,
  PiConfigView,
  PiModelInfo,
  PiRunRequest,
  PiRunView,
  PiSkillInfo,
  PiStatus,
  ProxyProfile,
  QuickConnectRequest,
  ServiceDiscovery,
  ServiceProbeResult,
  SessionInfo,
  SessionLogEntry,
  SessionLogSearchHit,
  SftpConflictItem,
  SftpEntry,
  SftpSaveEditableResult,
  ShellInfo,
  SmartOpenFileRequest,
  SmartOpenFileResponse,
  Snippet,
  SshConfigCandidate,
  SyncConfig,
  SyncStatus,
  TestConnectResult,
  TransferProgress,
  TransferRecord,
  TunnelRule,
  TunnelStatus,
  UpdateApplyStatus,
  UpdateCheckResult,
  UpdateInstallCapability,
  WorkspaceTemplate
} from '@/types/arcssh'

export interface DevReleaseImportStatus {
  isDevBuild: boolean
  eligible: boolean
  currentEmpty: boolean
  alreadyImported: boolean
  releaseDataDir?: string
  hasReleaseData: boolean
  hostCount?: number
  groupCount?: number
  keyCount?: number
  reason?: string
}

export interface DevReleaseImportResult {
  imported: boolean
  releaseDataDir: string
  hostCount: number
  groupCount: number
  keyCount: number
  identityCount: number
  proxyCount: number
  snippetCount: number
  serviceCount: number
  tunnelCount: number
}

export interface ThirdPartyImportCandidate {
  name: string
  host: string
  port: number
  username: string
  authMethod: string
  hasPassword: boolean
  keyPath?: string
  groupPath?: string
  proxyJump?: string
  note?: string
  tags?: string[]
  alreadyExists: boolean
}

export interface ThirdPartyImportPreview {
  format: string
  items: ThirdPartyImportCandidate[]
  groups: string[]
  warnings: string[]
  parsed: number
  valid: number
  skipped: number
  duplicates: number
}

export interface ThirdPartyImportResult {
  format: string
  imported: number
  skipped: number
  warnings: string[]
}

export interface TotpCodeResult {
  code: string
  remainingSec: number
}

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

async function callBackendWithSignal<T>(
  method: string,
  args: unknown[],
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException('请求已取消', 'AbortError')
  }

  const wailsApp = getWailsApp()
  if (wailsApp && typeof wailsApp[method] === 'function') {
    return (await wailsApp[method](...args)) as T
  }

  const resp = await fetch(`/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ args }),
    signal
  })

  const rawText = await resp.text()
  let parsed: { data?: T; error?: string } = {}
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as { data?: T; error?: string }
    } catch {
      if (!resp.ok) {
        throw new Error(`请求失败 (${resp.status})`)
      }
      throw new Error(`后端返回数据格式异常 (${method})`)
    }
  }
  if (!resp.ok || parsed.error) {
    throw new Error(parsed.error || `请求失败 (${resp.status})`)
  }
  return parsed.data as T
}

async function callBackend<T>(method: string, ...args: unknown[]): Promise<T> {
  return callBackendWithSignal<T>(method, args)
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
  deleteHosts: (hostIds: string[]) => callBackend<void>('DeleteHosts', hostIds),
  moveHostsToGroup: (hostIds: string[], groupId: string) =>
    callBackend<HostSummary[]>('MoveHostsToGroup', hostIds, groupId),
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
  notifyUIReady: () => callBackend<void>('NotifyUIReady'),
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
  sftpListBatch: (sessionId: string, paths: string[], showHidden: boolean) =>
    callBackend<Record<string, SftpEntry[]>>('SftpListBatch', sessionId, paths, showHidden),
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
  readPiSkillContent: (id: string) => callBackend<string>('ReadPiSkillContent', id),

  // 启动命令行意图消费（--open-dir / ssh://）
  consumePendingLaunchIntent: () =>
    callBackend<{ openDir?: string; sshReq?: QuickConnectRequest } | null>(
      'ConsumePendingLaunchIntent'
    ),

  // 战线 B：本地终端、流式会话日志、工作区模板与重启恢复、资源管理器右键
  listLocalShells: () => callBackend<LocalShellProfile[]>('ListLocalShells'),
  openLocalTerminal: (profileId = '', cwd = '', cols = 100, rows = 30) =>
    callBackend<SessionInfo>('OpenLocalTerminal', profileId, cwd, cols, rows),
  closeLocalTerminal: (sessionId: string) =>
    callBackend<void>('CloseLocalTerminal', sessionId),
  listSessionLogs: (hostId = '', limit = 200) =>
    callBackend<SessionLogEntry[]>('ListSessionLogs', hostId, limit),
  readSessionLog: (logId: string, offset = 0, maxBytes = 256 * 1024, tailBytes = 0) =>
    callBackend<{
      content: string
      offset: number
      nextOffset: number
      totalSize: number
      hasMore: boolean
    }>('ReadSessionLog', logId, offset, maxBytes, tailBytes),
  searchSessionLogs: (query: string, hostId = '', limit = 120) =>
    callBackend<SessionLogSearchHit[]>('SearchSessionLogs', query, hostId, limit),
  deleteSessionLog: (logId: string) => callBackend<void>('DeleteSessionLog', logId),
  clearSessionLogs: (hostId = '') => callBackend<number>('ClearSessionLogs', hostId),
  openSessionLogsDir: () => callBackend<void>('OpenSessionLogsDir'),
  syncSessionLogPolicy: (enabled: boolean, maxMB: number, retentionDays: number) =>
    callBackend<void>('SyncSessionLogPolicy', enabled, maxMB, retentionDays),
  listWorkspaceTemplates: () => callBackend<WorkspaceTemplate[]>('ListWorkspaceTemplates'),
  saveWorkspaceTemplate: (tpl: WorkspaceTemplate) =>
    callBackend<WorkspaceTemplate>('SaveWorkspaceTemplate', tpl),
  deleteWorkspaceTemplate: (id: string) => callBackend<void>('DeleteWorkspaceTemplate', id),
  saveSessionRestoreSnapshot: (snapshotJSON: string) =>
    callBackend<void>('SaveSessionRestoreSnapshot', snapshotJSON),
  loadSessionRestoreSnapshot: () => callBackend<string>('LoadSessionRestoreSnapshot'),
  getExplorerContextMenuEnabled: () => callBackend<boolean>('GetExplorerContextMenuEnabled'),
  setExplorerContextMenuEnabled: (enabled: boolean) =>
    callBackend<boolean>('SetExplorerContextMenuEnabled', enabled),

  // 战线 C：本地文件系统、SFTP 冲突守卫、持久化传输中心、打包/外部打开与原生 SSH Bridge
  localFsHomeDir: () => callBackend<string>('LocalFsHomeDir'),
  localFsRoots: () => callBackend<LocalFsEntry[]>('LocalFsRoots'),
  localFsList: (dir: string, showHidden: boolean) =>
    callBackend<LocalFsEntry[]>('LocalFsList', dir, showHidden),
  localFsMkdir: (target: string) => callBackend<void>('LocalFsMkdir', target),
  localFsRename: (oldPath: string, newPath: string) =>
    callBackend<void>('LocalFsRename', oldPath, newPath),
  localFsDelete: (target: string) => callBackend<void>('LocalFsDelete', target),
  localFsDeletePaths: (targets: string[]) => callBackend<void>('LocalFsDeletePaths', targets),
  localFsReadClipboardFiles: () => callBackend<string[]>('LocalFsReadClipboardFiles'),
  sftpResolveConflict: (transferId: string, action: string, applyToAll: boolean) =>
    callBackend<void>('SftpResolveConflict', transferId, action, applyToAll),
  sftpPendingConflicts: () => callBackend<SftpConflictItem[]>('SftpPendingConflicts'),
  sftpListTransfers: () => callBackend<TransferRecord[]>('SftpListTransfers'),
  sftpListTransferChildren: (parentId: string) =>
    callBackend<TransferRecord[]>('SftpListTransferChildren', parentId),
  sftpPauseTransfer: (transferId: string) => callBackend<void>('SftpPauseTransfer', transferId),
  sftpResumeTransfer: (transferId: string) => callBackend<void>('SftpResumeTransfer', transferId),
  sftpClearCompletedTransfers: () => callBackend<void>('SftpClearCompletedTransfers'),
  sftpRemoveTransfer: (transferId: string) => callBackend<void>('SftpRemoveTransfer', transferId),
  sftpPackedDownloadPaths: (sessionId: string, remotePaths: string[], localDir: string) =>
    callBackend<void>('SftpPackedDownloadPaths', sessionId, remotePaths, localDir),
  sftpUploadDirectoryPath: (
    sessionId: string,
    remoteDir: string,
    localDir: string,
    packed: boolean
  ) => callBackend<string[]>('SftpUploadDirectoryPath', sessionId, remoteDir, localDir, packed),
  sftpCompressWithOverwrite: (
    sessionId: string,
    remotePaths: string[],
    archiveName: string,
    overwrite: boolean
  ) =>
    callBackend<string>('SftpCompressWithOverwrite', sessionId, remotePaths, archiveName, overwrite),
  sftpDuplicate: (sessionId: string, remotePath: string) =>
    callBackend<string>('SftpDuplicate', sessionId, remotePath),
  sftpMove: (sessionId: string, srcPath: string, dstDir: string) =>
    callBackend<string>('SftpMove', sessionId, srcPath, dstDir),
  sftpSetSessionFilenameEncoding: (sessionId: string, encoding: string) =>
    callBackend<void>('SftpSetSessionFilenameEncoding', sessionId, encoding),
  sftpOpenExternal: (sessionId: string, remotePath: string, appPath: string) =>
    callBackend<unknown>('SftpOpenExternal', sessionId, remotePath, appPath),
  sftpListExternalWatches: () => callBackend<unknown[]>('SftpListExternalWatches'),
  sftpStopExternalWatch: (watchId: string) => callBackend<void>('SftpStopExternalWatch', watchId),
  sftpListLocalEditors: () => callBackend<unknown[]>('SftpListLocalEditors'),
  sftpGetBridgeStatus: () => callBackend<unknown>('SftpGetBridgeStatus'),
  sftpSetBridgeReadOnly: (readOnly: boolean) =>
    callBackend<void>('SftpSetBridgeReadOnly', readOnly),
  sftpSetupBridgeSSHConfig: () => callBackend<string>('SftpSetupBridgeSSHConfig'),
  sftpOpenInLocalIDE: (
    sessionId: string,
    remotePath: string,
    editorId: string,
    isDir: boolean
  ) => callBackend<string>('SftpOpenInLocalIDE', sessionId, remotePath, editorId, isDir),
  sftpHandleOsc7337: (sessionId: string, payload: string) =>
    callBackend<string>('SftpHandleOsc7337', sessionId, payload),
  sftpValidateRemoteConfig: (sessionId: string, remotePath: string) =>
    callBackend<unknown>('SftpValidateRemoteConfig', sessionId, remotePath),
  sftpRestoreFromBackup: (sessionId: string, remotePath: string) =>
    callBackend<void>('SftpRestoreFromBackup', sessionId, remotePath),
  sftpInspectFile: (sessionId: string, remotePath: string, signal?: AbortSignal) =>
    callBackendWithSignal<LargeFileMeta>('SftpInspectFile', [sessionId, remotePath], signal),
  sftpOpenFileSmart: (
    sessionId: string,
    remotePath: string,
    req: SmartOpenFileRequest,
    signal?: AbortSignal
  ) =>
    callBackendWithSignal<SmartOpenFileResponse>(
      'SftpOpenFileSmart',
      [sessionId, remotePath, req],
      signal
    ),
  sftpReadFileChunk: (
    sessionId: string,
    remotePath: string,
    req: FileChunkRequest,
    signal?: AbortSignal
  ) => callBackendWithSignal<FileChunkResponse>('SftpReadFileChunk', [sessionId, remotePath, req], signal),
  sftpSearchLargeFile: (
    sessionId: string,
    remotePath: string,
    req: LargeFileSearchRequest,
    signal?: AbortSignal
  ) =>
    callBackendWithSignal<LargeFileSearchResponse>(
      'SftpSearchLargeFile',
      [sessionId, remotePath, req],
      signal
    ),
  sftpJumpToLine: (
    sessionId: string,
    remotePath: string,
    lineNumber: number,
    windowBytes: number,
    encoding: string,
    signal?: AbortSignal
  ) =>
    callBackendWithSignal<FileChunkResponse>(
      'SftpJumpToLine',
      [sessionId, remotePath, lineNumber, windowBytes, encoding],
      signal
    ),

  // 战线 D：钥匙串/身份/代理、5 大搬家导入、端口转发、云同步与快照、应用锁与受控运维
  listCredentialKeys: () => callBackend<CredentialKey[]>('ListCredentialKeys'),
  saveCredentialKey: (key: CredentialKey) => callBackend<CredentialKey>('SaveCredentialKey', key),
  deleteCredentialKey: (id: string) => callBackend<void>('DeleteCredentialKey', id),
  generateCredentialKey: (req: unknown) => callBackend<CredentialKey>('GenerateCredentialKey', req),
  deployPublicKeyToHost: (keyId: string, hostId: string, switchHostAuth: boolean) =>
    callBackend<unknown>('DeployPublicKeyToHost', keyId, hostId, switchHostAuth),
  listIdentities: () => callBackend<Identity[]>('ListIdentities'),
  saveIdentity: (item: Identity) => callBackend<Identity>('SaveIdentity', item),
  deleteIdentity: (id: string) => callBackend<void>('DeleteIdentity', id),
  listProxyProfiles: () => callBackend<ProxyProfile[]>('ListProxyProfiles'),
  saveProxyProfile: (item: ProxyProfile) => callBackend<ProxyProfile>('SaveProxyProfile', item),
  deleteProxyProfile: (id: string) => callBackend<void>('DeleteProxyProfile', id),
  getCSVImportTemplate: () => callBackend<string>('GetCSVImportTemplate'),
  previewThirdPartyImport: (format: string, content: string, fileName = '') =>
    callBackend<ThirdPartyImportPreview>('PreviewThirdPartyImport', format, content, fileName),
  importThirdPartyHosts: (format: string, content: string, fileName = '', targetGroupId = '') =>
    callBackend<ThirdPartyImportResult>('ImportThirdPartyHosts', format, content, fileName, targetGroupId),
  previewThirdPartyImportFile: (format: string, filePath: string) =>
    callBackend<ThirdPartyImportPreview>('PreviewThirdPartyImportFile', format, filePath),
  importThirdPartyHostsFromFile: (format: string, filePath: string, targetGroupId = '') =>
    callBackend<ThirdPartyImportResult>(
      'ImportThirdPartyHostsFromFile',
      format,
      filePath,
      targetGroupId
    ),
  listTunnelRules: () => callBackend<TunnelRule[]>('ListTunnelRules'),
  saveTunnelRule: (rule: TunnelRule) => callBackend<TunnelRule>('SaveTunnelRule', rule),
  deleteTunnelRule: (id: string) => callBackend<void>('DeleteTunnelRule', id),
  startTunnel: (ruleId: string) => callBackend<TunnelStatus>('StartTunnel', ruleId),
  stopTunnel: (ruleId: string) => callBackend<void>('StopTunnel', ruleId),
  listTunnelStatuses: () => callBackend<TunnelStatus[]>('ListTunnelStatuses'),
  startQuickServiceTunnel: (
    hostId: string,
    remoteHost: string,
    remotePort: number,
    scheme: string,
    name: string,
    openInBrowser: boolean
  ) =>
    callBackend<unknown>(
      'StartQuickServiceTunnel',
      hostId,
      remoteHost,
      remotePort,
      scheme,
      name,
      openInBrowser
    ),
  launchRemoteDesktopViaTunnel: (
    hostId: string,
    protocol: 'rdp' | 'vnc',
    remoteHost: string,
    remotePort: number
  ) =>
    callBackend<unknown>(
      'LaunchRemoteDesktopViaTunnel',
      hostId,
      protocol,
      remoteHost,
      remotePort
    ),
  getSyncConfig: () => callBackend<SyncConfig>('GetSyncConfig'),
  saveSyncConfig: (cfg: SyncConfig, masterPassword = '') =>
    callBackend<SyncConfig>('SaveSyncConfig', cfg, masterPassword),
  getSyncStatus: () => callBackend<SyncStatus>('GetSyncStatus'),
  testSyncConnection: () => callBackend<void>('TestSyncConnection'),
  runCloudSync: (masterPassword: string, forcePushShrink = false, pullOnly = false) =>
    callBackend<SyncStatus>('RunCloudSync', masterPassword, forcePushShrink, pullOnly),
  listLocalBackups: () => callBackend<BackupEntry[]>('ListLocalBackups'),
  createLocalBackup: (reason = 'manual') => callBackend<BackupEntry>('CreateLocalBackup', reason),
  restoreLocalBackup: (backupId: string) => callBackend<BackupEntry>('RestoreLocalBackup', backupId),
  exportSyncMobileQRPayload: (pin: string) =>
    callBackend<string>('ExportSyncMobileQRPayload', pin),
  getAppLockStatus: () => callBackend<AppLockStatus>('GetAppLockStatus'),
  setupAppLock: (currentPassword: string, newPassword: string, idleTimeoutMin: number) =>
    callBackend<AppLockStatus>('SetupAppLock', currentPassword, newPassword, idleTimeoutMin),
  setAppLockIdleTimeout: (idleTimeoutMin: number) =>
    callBackend<AppLockStatus>('SetAppLockIdleTimeout', idleTimeoutMin),
  disableAppLock: (currentPassword: string) =>
    callBackend<AppLockStatus>('DisableAppLock', currentPassword),
  lockApp: () => callBackend<AppLockStatus>('LockApp'),
  unlockApp: (password: string) => callBackend<AppLockStatus>('UnlockApp', password),
  unlockAppBiometricVerified: () => callBackend<AppLockStatus>('UnlockAppBiometricVerified'),
  touchAppLockActivity: () => callBackend<void>('TouchAppLockActivity'),
  listSessionProcesses: (sessionId: string, limit = 100) =>
    callBackend<unknown[]>('ListSessionProcesses', sessionId, limit),
  signalSessionProcess: (
    sessionId: string,
    pid: number,
    signal: string,
    confirmProduction: boolean
  ) => callBackend<void>('SignalSessionProcess', sessionId, pid, signal, confirmProduction),
  listSessionListeningPorts: (sessionId: string) =>
    callBackend<unknown[]>('ListSessionListeningPorts', sessionId),
  listSessionSystemdUnits: (sessionId: string) =>
    callBackend<unknown[]>('ListSessionSystemdUnits', sessionId),
  controlSessionSystemdUnit: (
    sessionId: string,
    unit: string,
    action: 'start' | 'stop' | 'restart' | 'reload',
    confirmProduction: boolean
  ) => callBackend<void>('ControlSessionSystemdUnit', sessionId, unit, action, confirmProduction),
  listSessionContainers: (sessionId: string) =>
    callBackend<unknown[]>('ListSessionContainers', sessionId),
  controlSessionContainer: (
    sessionId: string,
    runtimeName: string,
    containerId: string,
    action: 'start' | 'stop' | 'restart',
    confirmProduction: boolean
  ) =>
    callBackend<void>(
      'ControlSessionContainer',
      sessionId,
      runtimeName,
      containerId,
      action,
      confirmProduction
    ),
  fetchSessionContainerLogs: (
    sessionId: string,
    runtimeName: string,
    containerId: string,
    tailLines = 200
  ) =>
    callBackend<string>(
      'FetchSessionContainerLogs',
      sessionId,
      runtimeName,
      containerId,
      tailLines
    ),

  // 战线 E：AI/ACP 自动探测、协助安装、多驱动配置、多轮持久化会话与 MCP 假名脱敏
  setMcpPseudonymize: (enabled: boolean) =>
    callBackend<AppPrefs>('SetMcpPseudonymize', enabled),
  detectAgentEnvironment: () => callBackend<AgentEnvironmentCheck>('DetectAgentEnvironment'),
  getAgentInstallGuide: (toolId: string) =>
    callBackend<{ toolId: string; installCmd: string; hint: string }>(
      'GetAgentInstallGuide',
      toolId
    ),
  listAgentDrivers: () => callBackend<AgentDriverConfig[]>('ListAgentDrivers'),
  saveAgentDriver: (driver: AgentDriverConfig) =>
    callBackend<PiConfigView>('SaveAgentDriver', driver),
  deleteAgentDriver: (id: string) => callBackend<PiConfigView>('DeleteAgentDriver', id),
  setActiveAgentDriver: (id: string) => callBackend<PiConfigView>('SetActiveAgentDriver', id),
  autoDetectAgentDrivers: () =>
    callBackend<AutoDetectDriversResult>('AutoDetectAgentDrivers'),
  listAgentModels: (driverId = '', forceRefresh = false) =>
    callBackend<AgentModelListResult>('ListAgentModels', driverId, forceRefresh),
  setAgentDriverModel: (driverId: string, modelId: string, thinking = '') =>
    callBackend<PiConfigView>('SetAgentDriverModel', driverId, modelId, thinking),
  listAiSessions: (query = '') => callBackend<AiSessionSummary[]>('ListAiSessions', query),
  createAiSession: (title: string, hostId = '', driverId = '') =>
    callBackend<AiSessionSummary>('CreateAiSession', title, hostId, driverId),
  getAiSessionMessages: (id: string) => callBackend<AiMessage[]>('GetAiSessionMessages', id),
  renameAiSession: (id: string, title: string) =>
    callBackend<AiSessionSummary>('RenameAiSession', id, title),
  deleteAiSession: (id: string) => callBackend<void>('DeleteAiSession', id),
  undoAiSessionLastTurn: (id: string) => callBackend<AiMessage[]>('UndoAiSessionLastTurn', id),

  // Wave 2：离线加密备份、known_hosts、诊断与崩溃、自更新、开发导入、FIDO2、TOTP、流式监控与容器终端
  exportOfflineBackup: (password: string, includeLocalKeys: boolean) =>
    callBackend<OfflineBackupResult>('ExportOfflineBackup', password, includeLocalKeys),
  exportOfflineBackupToPath: (outputPath: string, password: string, includeLocalKeys: boolean) =>
    callBackend<OfflineBackupResult>(
      'ExportOfflineBackupToPath',
      outputPath,
      password,
      includeLocalKeys
    ),
  importOfflineBackup: (filePath: string, password: string) =>
    callBackend<void>('ImportOfflineBackup', filePath, password),
  listKnownHosts: () => callBackend<KnownHostEntry[]>('ListKnownHosts'),
  deleteKnownHost: (id: string) => callBackend<void>('DeleteKnownHost', id),
  exportDiagnosticReport: () => callBackend<DiagReportResult>('ExportDiagnosticReport'),
  getLastCrashSummary: () => callBackend<CrashLogSummary | null>('GetLastCrashSummary'),
  dismissCrashSummary: () => callBackend<void>('DismissCrashSummary'),
  getUpdateCapability: () => callBackend<UpdateInstallCapability>('GetUpdateCapability'),
  downloadAndApplyUpdate: () => callBackend<UpdateApplyStatus>('DownloadAndApplyUpdate'),
  applyUpdateCommand: () => callBackend<void>('ApplyUpdateCommand'),
  checkDevReleaseImport: () => callBackend<DevReleaseImportStatus>('CheckDevReleaseImport'),
  importFromReleaseData: (releaseDir = '') =>
    callBackend<DevReleaseImportResult>('ImportFromReleaseData', releaseDir),
  dismissDevReleaseImport: () => callBackend<void>('DismissDevReleaseImport'),
  respondFidoAskpass: (challengeId: string, secret: string, cancelled: boolean) =>
    callBackend<void>('RespondFidoAskpass', challengeId, secret, cancelled),
  mcpApprove: (id: string, decision: string, confirmWord = '') =>
    callBackend<void>('McpApprove', id, decision, confirmWord),
  generateTOTPCode: async (hostId: string): Promise<TotpCodeResult> => {
    const raw = await callBackend<unknown>('GenerateTOTPCode', hostId)
    const fallbackRemaining = 30 - (Math.floor(Date.now() / 1000) % 30)
    if (Array.isArray(raw)) {
      const code = String(raw[0] ?? '')
      const rem = Number(raw[1])
      return { code, remainingSec: Number.isFinite(rem) && rem >= 0 ? rem : fallbackRemaining }
    }
    if (raw && typeof raw === 'object') {
      const obj = raw as { code?: unknown; remainingSec?: unknown }
      const rem = Number(obj.remainingSec)
      return {
        code: String(obj.code ?? ''),
        remainingSec: Number.isFinite(rem) && rem >= 0 ? rem : fallbackRemaining
      }
    }
    return { code: String(raw ?? ''), remainingSec: fallbackRemaining }
  },
  openContainerShell: (
    sessionId: string,
    runtimeName: string,
    containerId: string,
    preferredShell = '',
    cols = 100,
    rows = 30
  ) =>
    callBackend<ShellInfo>(
      'OpenContainerShell',
      sessionId,
      runtimeName,
      containerId,
      preferredShell,
      cols,
      rows
    ),
  startStreamMonitor: (sessionId: string) => callBackend<void>('StartStreamMonitor', sessionId),
  stopStreamMonitor: (sessionId: string) => callBackend<void>('StopStreamMonitor', sessionId),
  listWslDistros: () => callBackend<string[]>('ListWslDistros'),
  startWslStreamMonitor: (distro = '') => callBackend<string>('StartWslStreamMonitor', distro),
  stopWslStreamMonitor: (monitorId: string) =>
    callBackend<void>('StopWslStreamMonitor', monitorId)
}
