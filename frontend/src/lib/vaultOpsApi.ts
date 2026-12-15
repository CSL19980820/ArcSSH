import { onEvent } from '@/api/backend'
import type {
  AppLockStatus,
  BackupEntry,
  CredentialKey,
  Identity,
  ProxyProfile,
  SyncConfig,
  SyncStatus,
  TunnelRule,
  TunnelStatus
} from '@/types/arcssh'

interface WailsWindow {
  go?: {
    main?: {
      App?: Record<string, (...args: unknown[]) => Promise<unknown>>
    }
  }
}

async function invokeApp<T>(method: string, ...args: unknown[]): Promise<T> {
  const wailsApp = (window as unknown as WailsWindow).go?.main?.App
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

export interface KeyGenerateRequest {
  name: string
  keyType: 'ed25519' | 'rsa-2048' | 'rsa-4096' | 'ecdsa-256' | 'ecdsa-384'
  passphrase?: string
  comment?: string
  note?: string
}

export interface DeployPublicKeyResult {
  hostId: string
  keyId: string
  alreadyPresent: boolean
  switchedHostKey: boolean
  message: string
}

export interface QuickTunnelResult {
  ruleId: string
  localHost: string
  localPort: number
  localAddr: string
  url?: string
  launchedOs?: boolean
}

export interface ImportCandidateItem {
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
  items: ImportCandidateItem[]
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

export interface SysProcess {
  pid: number
  user: string
  cpuPercent: number
  memPercent: number
  state: string
  command: string
}

export interface ListeningPort {
  proto: string
  address: string
  port: number
  pid?: number
  process?: string
}

export interface SystemdUnit {
  unit: string
  load: string
  active: string
  sub: string
  description: string
}

export interface ContainerInfo {
  id: string
  name: string
  image: string
  status: string
  state: string
  ports: string
  runtime: 'docker' | 'podman' | string
}

export const vaultOpsApi = {
  // 钥匙串 / 身份 / 代理档案
  listCredentialKeys: () => invokeApp<CredentialKey[]>('ListCredentialKeys'),
  saveCredentialKey: (key: CredentialKey) => invokeApp<CredentialKey>('SaveCredentialKey', key),
  deleteCredentialKey: (id: string) => invokeApp<void>('DeleteCredentialKey', id),
  generateCredentialKey: (req: KeyGenerateRequest) =>
    invokeApp<CredentialKey>('GenerateCredentialKey', req),
  deployPublicKeyToHost: (keyId: string, hostId: string, switchHostAuth: boolean) =>
    invokeApp<DeployPublicKeyResult>('DeployPublicKeyToHost', keyId, hostId, switchHostAuth),

  listIdentities: () => invokeApp<Identity[]>('ListIdentities'),
  saveIdentity: (item: Identity) => invokeApp<Identity>('SaveIdentity', item),
  deleteIdentity: (id: string) => invokeApp<void>('DeleteIdentity', id),

  listProxyProfiles: () => invokeApp<ProxyProfile[]>('ListProxyProfiles'),
  saveProxyProfile: (item: ProxyProfile) => invokeApp<ProxyProfile>('SaveProxyProfile', item),
  deleteProxyProfile: (id: string) => invokeApp<void>('DeleteProxyProfile', id),

  // 5 大老牌工具搬家导入
  getCSVImportTemplate: () => invokeApp<string>('GetCSVImportTemplate'),
  previewThirdPartyImport: (format: string, content: string, fileName = '') =>
    invokeApp<ThirdPartyImportPreview>('PreviewThirdPartyImport', format, content, fileName),
  importThirdPartyHosts: (format: string, content: string, fileName = '', targetGroupId = '') =>
    invokeApp<ThirdPartyImportResult>(
      'ImportThirdPartyHosts',
      format,
      content,
      fileName,
      targetGroupId
    ),

  // 端口转发隧道
  listTunnelRules: () => invokeApp<TunnelRule[]>('ListTunnelRules'),
  saveTunnelRule: (rule: TunnelRule) => invokeApp<TunnelRule>('SaveTunnelRule', rule),
  deleteTunnelRule: (id: string) => invokeApp<void>('DeleteTunnelRule', id),
  startTunnel: (ruleId: string) => invokeApp<TunnelStatus>('StartTunnel', ruleId),
  stopTunnel: (ruleId: string) => invokeApp<void>('StopTunnel', ruleId),
  listTunnelStatuses: () => invokeApp<TunnelStatus[]>('ListTunnelStatuses'),
  startQuickServiceTunnel: (
    hostId: string,
    remoteHost: string,
    remotePort: number,
    scheme: string,
    name: string,
    openInBrowser: boolean
  ) =>
    invokeApp<QuickTunnelResult>(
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
    invokeApp<QuickTunnelResult>(
      'LaunchRemoteDesktopViaTunnel',
      hostId,
      protocol,
      remoteHost,
      remotePort
    ),
  onTunnelStatus: (handler: (st: TunnelStatus) => void) =>
    onEvent<TunnelStatus>('tunnel:status', handler),

  // 加密云同步与本地快照
  getSyncConfig: () => invokeApp<SyncConfig>('GetSyncConfig'),
  saveSyncConfig: (cfg: SyncConfig, masterPassword = '') =>
    invokeApp<SyncConfig>('SaveSyncConfig', cfg, masterPassword),
  getSyncStatus: () => invokeApp<SyncStatus>('GetSyncStatus'),
  testSyncConnection: () => invokeApp<void>('TestSyncConnection'),
  runCloudSync: (masterPassword: string, forcePushShrink = false, pullOnly = false) =>
    invokeApp<SyncStatus>('RunCloudSync', masterPassword, forcePushShrink, pullOnly),
  listLocalBackups: () => invokeApp<BackupEntry[]>('ListLocalBackups'),
  createLocalBackup: (reason = 'manual') => invokeApp<BackupEntry>('CreateLocalBackup', reason),
  restoreLocalBackup: (backupId: string) => invokeApp<BackupEntry>('RestoreLocalBackup', backupId),
  exportSyncMobileQRPayload: (pin: string) =>
    invokeApp<string>('ExportSyncMobileQRPayload', pin),
  onSyncStatus: (handler: (st: SyncStatus) => void) => onEvent<SyncStatus>('sync:status', handler),

  // 应用锁
  getAppLockStatus: () => invokeApp<AppLockStatus>('GetAppLockStatus'),
  setupAppLock: (currentPassword: string, newPassword: string, idleTimeoutMin: number) =>
    invokeApp<AppLockStatus>('SetupAppLock', currentPassword, newPassword, idleTimeoutMin),
  setAppLockIdleTimeout: (idleTimeoutMin: number) =>
    invokeApp<AppLockStatus>('SetAppLockIdleTimeout', idleTimeoutMin),
  disableAppLock: (currentPassword: string) =>
    invokeApp<AppLockStatus>('DisableAppLock', currentPassword),
  lockApp: () => invokeApp<AppLockStatus>('LockApp'),
  unlockApp: (password: string) => invokeApp<AppLockStatus>('UnlockApp', password),
  unlockAppBiometricVerified: () => invokeApp<AppLockStatus>('UnlockAppBiometricVerified'),
  touchAppLockActivity: () => invokeApp<void>('TouchAppLockActivity'),
  onAppLockStatus: (handler: (st: AppLockStatus) => void) =>
    onEvent<AppLockStatus>('applock:status', handler),

  // 受控系统运维侧栏
  listSessionProcesses: (sessionId: string, limit = 100) =>
    invokeApp<SysProcess[]>('ListSessionProcesses', sessionId, limit),
  signalSessionProcess: (
    sessionId: string,
    pid: number,
    signal: string,
    confirmProduction: boolean
  ) => invokeApp<void>('SignalSessionProcess', sessionId, pid, signal, confirmProduction),
  listSessionListeningPorts: (sessionId: string) =>
    invokeApp<ListeningPort[]>('ListSessionListeningPorts', sessionId),
  listSessionSystemdUnits: (sessionId: string) =>
    invokeApp<SystemdUnit[]>('ListSessionSystemdUnits', sessionId),
  controlSessionSystemdUnit: (
    sessionId: string,
    unit: string,
    action: 'start' | 'stop' | 'restart' | 'reload',
    confirmProduction: boolean
  ) => invokeApp<void>('ControlSessionSystemdUnit', sessionId, unit, action, confirmProduction),
  listSessionContainers: (sessionId: string) =>
    invokeApp<ContainerInfo[]>('ListSessionContainers', sessionId),
  controlSessionContainer: (
    sessionId: string,
    runtimeName: string,
    containerId: string,
    action: 'start' | 'stop' | 'restart',
    confirmProduction: boolean
  ) =>
    invokeApp<void>(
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
    invokeApp<string>(
      'FetchSessionContainerLogs',
      sessionId,
      runtimeName,
      containerId,
      tailLines
    )
}
