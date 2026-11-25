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
  theme: string
  accentColor: string
  uiFontFamily: string
  uiFontSize: number
  uiDensity: 'compact' | 'default' | 'comfortable'
  terminalLineHeight: number
  terminalCursorStyle: 'block' | 'underline' | 'bar'
  maxEditFileSizeMB: number
  privacyMask: boolean
  showHostMetrics: boolean
  sidebarCollapsed: boolean
  fontFamily: string
  fontSize: number
  scrollback: number
  visibleColumns: string[]
}

export interface EditableFile {
  path: string
  content: string
  encoding: string
  size: number
  isBinary: boolean
  maxSizeMB: number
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
  bytesPerSec?: number
  transferId: string
  sessionId: string
  direction: 'upload' | 'download' | 'relay'
  fileName: string
  remotePath: string
  localPath: string
  srcSessionId?: string
  dstSessionId?: string
  srcPath?: string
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

export interface ServiceListener {
  addr: string
  port: number
}

export type ServiceAppType =
  | 'java'
  | 'redis'
  | 'dameng'
  | 'mysql'
  | 'postgres'
  | 'nacos'
  | 'nginx'
  | 'node'
  | 'python'
  | 'meilisearch'
  | 'kkfileview'
  | 'docker'
  | 'go'
  | 'other'

export interface DiscoveredService {
  pid: number | null
  name: string
  appType: ServiceAppType | string
  listeners: ServiceListener[]
  workDir: string | null
  execPath: string | null
  cmdline: string
  javaAppName: string
  javaJar: string
  javaPort: number | null
  javaXmx: string
  memBytes: number | null
  memPercent: number | null
  cpuPercent: number | null
  uptimeSeconds: number | null
  user: string
}

export interface ServiceDiscovery {
  hostId: string
  hostName: string
  observedAt: number
  warnings: string[]
  services: DiscoveredService[]
}

export type ServiceMatchMode = 'listen_port' | 'exe_exact' | 'cmdline_contains'

export interface MountedService {
  id: string
  hostId: string
  name: string
  appType: ServiceAppType | string
  matchMode: ServiceMatchMode
  matchPattern: string
  backendPorts: number[]
  frontendPort: number
  frontendUrl: string
  workDir: string
  logPath: string
  healthUrl: string
  note: string
  favorite: boolean
  createdAt: number
  updatedAt: number
}

export interface ServiceProbeResult {
  serviceId: string
  hostId: string
  processStatus: 'running' | 'stopped' | 'ambiguous' | 'unknown' | 'unreachable'
  healthStatus: 'healthy' | 'unhealthy' | 'none' | 'unknown'
  pid: number | null
  matchedPids: number[]
  activePorts: number[]
  memBytes: number | null
  memPercent: number | null
  cpuPercent: number | null
  uptimeSeconds: number | null
  observedAt: number
  error: string
}

export interface Snippet {
  id: string
  name: string
  body: string
  shell: 'linux' | 'powershell'
  tags: string[]
  createdAt: number
  updatedAt: number
}

export type McpAccessLevel = 'none' | 'read' | 'write' | 'full'
export type McpConfirmPolicy = 'off' | 'high_risk' | 'confirm_full_tools'

export interface McpCustomRule {
  id: string
  name: string
  pattern: string
  isRegex: boolean
  action: 'require_approval' | 'deny'
  enabled: boolean
}

export interface McpPolicy {
  version: number
  defaultAccess: McpAccessLevel
  confirmPolicy: McpConfirmPolicy
  approvalTimeoutSec: number
  groupRules: Record<string, McpAccessLevel>
  hostRules: Record<string, McpAccessLevel>
  enabledTools: Record<string, boolean>
  customRules: McpCustomRule[]
  httpEnabled: boolean
  httpHost: string
  httpPort: number
}

export interface McpApprovalRequest {
  requestId: string
  tool: string
  callerSource: 'external-mcp' | 'http-mcp' | 'pi-agent'
  hostId: string
  hostName: string
  command: string
  argumentsJson: string
  risk: 'read' | 'write' | 'high_risk'
  reasons: string[]
  allowTimed: boolean
  createdAt: number
  expiresAt: number
}

export interface McpApprovalResolvedEvent {
  requestId: string
  decision: string
}

export interface McpAuditEntry {
  id: string
  requestId: string
  timestamp: number
  callerSource: string
  hostId: string
  hostName: string
  tool: string
  summary: string
  command: string
  risk: string
  decision: 'allowed' | 'approved' | 'denied' | 'timeout' | 'policy_denied' | 'error'
  durationMs: number
  error: string
}

export interface McpStatus {
  bridgeRunning: boolean
  mcpBinaryPath: string
  dataDir: string
  httpEnabled: boolean
  httpRunning: boolean
  httpEndpoint: string
  httpToken: string
  httpError: string
}

export interface PiEnvItemView {
  key: string
  hasValue: boolean
}

export interface PiEnvMutation {
  key: string
  action: 'keep' | 'set' | 'clear'
  value?: string
}

export interface PiConfigView {
  cliPath: string
  model: string
  thinkingLevel: string
  allowWrites: boolean
  env: PiEnvItemView[]
}

export interface PiConfigSaveRequest {
  cliPath: string
  model: string
  thinkingLevel: string
  allowWrites: boolean
  env: PiEnvMutation[]
}

export interface PiStatus {
  available: boolean
  source: 'custom' | 'bundled' | 'path' | 'missing'
  resolvedPath: string
  nodePath: string
  version: string
  error: string
}

export interface PiModelInfo {
  id: string
  displayName: string
  provider: string
  thinkingLevels: string[]
}

export interface PiRunRequest {
  prompt: string
  hostIds: string[]
  activeHostId: string
  contextSummary: string
  model: string
  thinkingLevel: string
}

export interface PiRunEvent {
  runId: string
  type:
    | 'turn_start'
    | 'turn_end'
    | 'thinking_delta'
    | 'text_delta'
    | 'tool_call_start'
    | 'tool_call_end'
    | 'agent_end'
    | 'error'
  text?: string
  toolCallId?: string
  toolName?: string
  argsJson?: string
  resultText?: string
  isError?: boolean
  inputTokens?: number
  outputTokens?: number
  error?: string
}

export interface PiRunView {
  runId: string
  status: 'running' | 'completed' | 'aborted' | 'error'
  text: string
  error: string
  startedAt: number
  endedAt: number
}
