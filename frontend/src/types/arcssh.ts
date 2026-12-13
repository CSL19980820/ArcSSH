export interface Group {
  id: string
  name: string
  parentId?: string
  sortOrder: number
  createdAt: number
}

export type HostColor = '' | 'red' | 'orange' | 'blue' | 'green' | 'purple'
export type RightClickAction = 'menu' | 'smart' | 'paste'
export type SftpDockMode = 'left' | 'bottom'
export type TerminalFontWeight =
  | 'normal'
  | 'bold'
  | '100'
  | '200'
  | '300'
  | '400'
  | '500'
  | '600'
  | '700'
  | '800'
  | '900'
export type EditorOpenMode = 'split' | 'modal'
export type EditorSplitLayout = 'top' | 'right'
export type EditorTabSize = 2 | 4 | 8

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
  color?: HostColor | string
  tags?: string[]
  bookmarks?: string[]
  readOnly?: boolean
  isProduction?: boolean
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
  color?: HostColor | string
  tags?: string[]
  bookmarks?: string[]
  readOnly?: boolean
  isProduction?: boolean
  openFilesByDefault: boolean
  openMonitorByDefault: boolean
  followCwd: boolean
  monitorIntervalMs: number
  encoding?: string
  jumpEnabled: boolean
  proxyType: ProxyType
  hasPassword: boolean
  hasPrivateKey: boolean
  useCount: number
  lastConnectedAt: number
  createdAt: number
  updatedAt: number
}

export interface GlobalBookmark {
  id: string
  name: string
  path: string
  hostId?: string
}

export interface TerminalHighlightRule {
  id: string
  name: string
  pattern: string
  color: string
  enabled: boolean
  builtin?: boolean
}

export interface AppPrefs {
  theme: string
  accentColor: string
  uiFontFamily: string
  uiFontSize: number
  uiDensity: 'compact' | 'default' | 'comfortable'
  terminalLineHeight: number
  terminalCursorStyle: 'block' | 'underline' | 'bar'
  terminalCursorBlink: boolean
  terminalFontWeight: TerminalFontWeight
  terminalFontWeightBold: TerminalFontWeight
  terminalLetterSpacing: number
  terminalInlineGhost: boolean
  maxEditFileSizeMB: number
  privacyMask: boolean
  showHostMetrics: boolean
  sidebarCollapsed: boolean
  closeToTray: boolean
  fontFamily: string
  fontSize: number
  scrollback: number
  visibleColumns: string[]
  copyOnSelect: boolean
  rightClickAction: RightClickAction
  confirmMultiLinePaste: boolean
  autoReconnect: boolean
  sftpDockMode: SftpDockMode
  sftpSidebarWidth: number
  defaultDownloadDir: string
  showExtensions: boolean
  showSnippetBar: boolean
  sftpShowHidden: boolean
  editorOpenMode: EditorOpenMode
  editorSplitLayout: EditorSplitLayout
  editorWordWrap: boolean
  editorTabSize: EditorTabSize
  editorFontSize: number
  editorBackupBeforeSave: boolean
  defaultHostTimeoutMs: number
  defaultHostKeepaliveMs: number
  defaultHostKeepaliveMaxCount: number
  defaultHostTermType: string
  defaultHostEncoding: string
  defaultHostCompression: boolean
  defaultHostFollowCwd: boolean
  defaultHostOpenFiles: boolean
  defaultHostOpenMonitor: boolean
  keybindings?: Record<string, string>
  bookmarks: GlobalBookmark[]
  terminalHighlightEnabled: boolean
  terminalHighlightRules: TerminalHighlightRule[]
}

export interface EditableFile {
  path: string
  content: string
  encoding: string
  size: number
  isBinary: boolean
  maxSizeMB: number
  modTime?: number
  mode?: string
  permOctal?: string
}

export interface SftpSaveEditableResult {
  saved: boolean
  conflict: boolean
  modTime: number
  size: number
  mode: string
  permOctal: string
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

export interface AuthPromptQuestion {
  prompt: string
  echo: boolean
}

export interface AuthPromptChallenge {
  challengeId: string
  host: string
  port: number
  username: string
  title: string
  instruction: string
  questions: AuthPromptQuestion[]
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
  cwd?: string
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
  encoding?: string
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
  startedAt?: number
  updatedAt?: number
}

export interface DiskMount {
  filesystem: string
  mountPoint: string
  totalBytes: number
  usedBytes: number
  percent: number
}

export interface ProcInfo {
  pid: number
  user: string
  cpuPercent: number
  memPercent: number
  command: string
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
  load1: number
  load5: number
  load15: number
  topProcs?: ProcInfo[]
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

export interface QuickConnectRequest {
  host: string
  port: number
  username: string
  authMethod: 'password' | 'key'
  password?: string
  privateKeyPath?: string
  passphrase?: string
  saveHost: boolean
  name?: string
  groupId?: string
  color?: HostColor | string
  cols?: number
  rows?: number
}

export interface SshConfigCandidate {
  alias: string
  host: string
  port: number
  username: string
  identityFile?: string
  proxyJump?: string
  alreadyExists: boolean
}

export interface ShellCwdEvent {
  sessionId: string
  shellId: string
  cwd: string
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
  pinned?: boolean
  dangerous?: boolean
  createdAt: number
  updatedAt: number
}

export type McpAccessLevel = 'inherit' | 'none' | 'read' | 'write' | 'full'
export type McpConfirmPolicy = 'off' | 'high_risk' | 'confirm_full_tools'
export type McpCallConfirmation = 'high_risk' | 'write_and_high_risk' | 'off'
export type McpVisibility = 'all' | 'selected'
export type McpPathScope = 'all' | 'selected' | 'none'

export interface McpCustomRule {
  id: string
  name: string
  pattern: string
  isRegex: boolean
  action: 'require_approval' | 'deny'
  enabled: boolean
}

export interface McpHostRule {
  access: McpAccessLevel
  pathScope?: McpPathScope
  allowedPaths?: string[]
}

export interface McpHTTPConfig {
  enabled: boolean
  host: string
  port: number
  path?: string
  allowRemote?: boolean
  allowedHosts?: string[]
  allowedOrigins?: string[]
}

export interface McpPolicy {
  version: number
  visibility: McpVisibility
  allowedGroupIds?: string[]
  allowedHostIds?: string[]
  defaultAccess: Exclude<McpAccessLevel, 'inherit'>
  callConfirmation: McpCallConfirmation
  confirmPolicy?: McpConfirmPolicy
  approvalTimeoutSec: number
  defaultExecTimeoutSec: number
  groupRules?: Record<string, McpAccessLevel>
  hostRules?: Record<string, McpHostRule>
  enabledTools?: Record<string, boolean>
  customRules?: McpCustomRule[]
  http: McpHTTPConfig
  httpEnabled?: boolean
  httpHost?: string
  httpPort?: number
  emergencyReadOnly?: boolean
  auditRetentionDays?: number
  auditMaxEntries?: number
  generation?: number
}

export interface McpEffectiveHostAccess {
  hostId: string
  visible: boolean
  effective: Exclude<McpAccessLevel, 'inherit'>
  source: string
  readOnlyGuard: boolean
  isProduction: boolean
  pathScope: McpPathScope | string
  allowedPaths?: string[]
}

export interface McpApprovalRequest {
  requestId: string
  tool: string
  callerSource: 'external-mcp' | 'http-mcp' | 'pi-agent'
  clientName?: string
  hostId: string
  hostName: string
  isProduction?: boolean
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
  transport?: 'stdio' | 'http' | 'pi' | string
  clientName?: string
  clientVersion?: string
  approvalDecision?: string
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
  stableBinaryPath?: string
  stableBinaryInstalled?: boolean
  dataDir: string
  dataDirMode?: 'env' | 'portable' | 'standard' | string
  emergencyReadOnly?: boolean
  httpEnabled: boolean
  httpRunning: boolean
  httpEndpoint: string
  httpPath?: string
  httpToken: string
  httpError: string
}

export interface McpBinaryInstallResult {
  sourcePath: string
  targetPath: string
  version: string
  pathUpdated: boolean
  message?: string
}

export interface McpClientTarget {
  id: string
  name: string
  format: 'json' | 'toml' | string
  configPath: string
  detected: boolean
  configured: boolean
  supportedTransport: ('stdio' | 'http' | string)[]
}

export interface McpClientWritePreview {
  clientId: string
  clientName: string
  transport: string
  configPath: string
  exists: boolean
  format: string
  before: string
  after: string
  snippet: string
}

export interface McpClientWriteResult {
  clientId: string
  configPath: string
  backupPath?: string
  updated: boolean
  message?: string
}

export interface McpOpenTerminalEvent {
  hostId: string
  remoteDir?: string
}

export interface BuildInfo {
  version: string
  commit: string
  buildDate: string
  os: string
  arch: string
  dataDir: string
  dataDirMode: 'env' | 'portable' | 'standard' | string
}

export interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string
  hasUpdate: boolean
  releaseUrl?: string
  downloadUrl?: string
  sha256?: string
  notes?: string
  publishedAt?: string
  checkedAt: number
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

export interface PiSkillInfo {
  id: string
  name: string
  description: string
  source: 'builtin' | 'custom' | 'system'
  origin?: string
  path: string
  enabled: boolean
  editable: boolean
}
