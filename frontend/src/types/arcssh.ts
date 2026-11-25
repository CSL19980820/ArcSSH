export interface Group {
  id: string
  name: string
  sortOrder: number
  createdAt: number
}

export type AuthMethod = 'password' | 'key' | 'keyboard-interactive'
export type ProxyType = 'none' | 'socks5' | 'http'

export interface AuthConfig {
  method: AuthMethod
  username: string
  password: string
  privateKeyPath: string
  privateKeyPem: string
  passphrase: string
  authOrder: string[]
}

export interface JumpConfig {
  enabled: boolean
  hostId: string
}

export interface ProxyConfig {
  type: ProxyType
  host: string
  port: number
  username: string
  password: string
}

export interface HostPrefs {
  timeoutMs: number
  keepaliveMs: number
  keepaliveMaxCount: number
  termType: string
  encoding: string
  compression: boolean
  defaultRemoteDir: string
  followCwd: boolean
  monitorIntervalMs: number
  openFilesByDefault: boolean
  openMonitorByDefault: boolean
  initCommands: string[]
}

export interface HostConfig {
  id: string
  name: string
  groupId: string
  host: string
  port: number
  note: string
  favorite: boolean
  osHint: string
  auth: AuthConfig
  jump: JumpConfig
  proxy: ProxyConfig
  prefs: HostPrefs
  useCount: number
  lastConnectedAt: number
  createdAt: number
  updatedAt: number
}

export interface HostSummary {
  id: string
  name: string
  groupId: string
  host: string
  port: number
  username: string
  authMethod: AuthMethod
  note: string
  favorite: boolean
  osHint: string
  jumpEnabled: boolean
  proxyType: ProxyType
  hasPassword: boolean
  hasPrivateKey: boolean
  useCount: number
  lastConnectedAt: number
  createdAt: number
  updatedAt: number
}

export interface AppPrefs {
  privacyMask: boolean
  showHostMetrics: boolean
  sidebarCollapsed: boolean
  fontFamily: string
  fontSize: number
  scrollback: number
  visibleColumns: string[]
}

export interface HostListPayload {
  groups: Group[]
  hosts: HostSummary[]
  prefs: AppPrefs
}

export interface HostMetricsSummary {
  cpuCores: number
  cpuPercent: number
  memTotalBytes: number
  memPercent: number
  netRxBytesPerSec: number
  netTxBytesPerSec: number
  diskTotalBytes: number
  diskPercent: number
}

export interface HostProbeResult {
  hostId: string
  reachable: boolean
  latencyMs: number
  osName: string
  error: string
  metrics: HostMetricsSummary | null
}

export interface HostKeyChallenge {
  challengeId: string
  host: string
  port: number
  keyType: string
  fingerprint: string
  status: 'unknown' | 'mismatch'
  previousFingerprint: string
}

export interface TestConnectResult {
  ok: boolean
  latencyMs: number
  osName: string
  osVersion: string
  error: string
  hostKeyPending: HostKeyChallenge | null
}

export interface ShellInfo {
  shellId: string
  sessionId: string
  title: string
  wsUrl: string
  createdAt: number
}

export type SessionStatus = 'connecting' | 'connected' | 'disconnected' | 'error'

export interface SessionInfo {
  sessionId: string
  hostId: string
  hostName: string
  host: string
  port: number
  username: string
  status: SessionStatus
  error: string
  osName: string
  osVersion: string
  initialCwd: string
  shells: ShellInfo[]
  wsBaseUrl: string
  wsToken: string
}

export interface SessionStatusEvent {
  sessionId: string
  status: SessionStatus
  error: string
}

export interface SftpEntry {
  name: string
  path: string
  isDir: boolean
  isSymlink: boolean
  linkTarget: string
  size: number
  mode: string
  permOctal: string
  modTime: number
}

export interface TransferProgress {
  transferId: string
  sessionId: string
  direction: 'upload' | 'download'
  fileName: string
  remotePath: string
  localPath: string
  bytesDone: number
  bytesTotal: number
  status: 'running' | 'done' | 'error' | 'cancelled'
  error: string
}

export interface DiskMount {
  filesystem: string
  mountPoint: string
  totalBytes: number
  usedBytes: number
  percent: number
}

export interface MonitorSnapshot {
  sessionId: string
  timestamp: number
  ip: string
  osName: string
  osVersion: string
  timezone: string
  uptimeSeconds: number
  cpuTotalPercent: number
  cpuCores: number[]
  memTotalBytes: number
  memUsedBytes: number
  memCachedBytes: number
  memFreeBytes: number
  swapTotalBytes: number
  swapUsedBytes: number
  netTxBytesPerSec: number
  netRxBytesPerSec: number
  netTxTotalBytes: number
  netRxTotalBytes: number
  diskTotalBytes: number
  diskUsedBytes: number
  disks: DiskMount[]
}
