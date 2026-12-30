export interface GroupDefaults {
  username?: string
  port?: number
  identityId?: string
  proxyProfileId?: string
  jumpHostId?: string
}

export interface Group {
  id: string
  name: string
  parentId?: string
  sortOrder: number
  defaults?: GroupDefaults
  createdAt: number
}

export type CredentialKeyType = 'ed25519' | 'rsa' | 'ecdsa' | 'dsa' | string
export type IdentityAuthType = 'password' | 'key' | 'keyboard-interactive' | 'agent' | string
export type ProxyProfileType = 'socks5' | 'http' | 'command' | string

export interface CredentialKey {
  id: string
  name: string
  keyType: CredentialKeyType
  publicKey: string
  privateKeyRef: string
  passphraseRef?: string
  fingerprint?: string
  note?: string
  certificateData?: string
  isSecurityKey?: boolean
  createdAt: number
  updatedAt?: number
}

export interface Identity {
  id: string
  name: string
  username: string
  authType: IdentityAuthType
  passwordRef?: string
  keyId?: string
  note?: string
  createdAt: number
  updatedAt?: number
}

export interface ProxyProfile {
  id: string
  name: string
  type: ProxyProfileType
  host?: string
  port?: number
  username?: string
  passwordRef?: string
  command?: string
  note?: string
  createdAt?: number
  updatedAt?: number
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

export type AppLanguage = '' | 'zh-CN' | 'en'
export type ThemeMode = 'dark' | 'light' | 'eye-care' | 'system'
export type HostViewMode = 'grid' | 'list' | 'tree' | 'monitor'
export type SftpConflictStrategy = 'ask' | 'skip' | 'keep-both' | 'merge' | 'overwrite'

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

export type AlgorithmPolicy = '' | 'default' | 'compatible' | 'custom'
export type AutoFillRuleKind = 'password' | 'totp' | 'passphrase' | 'key' | 'text' | string

export interface AutoFillRule {
  id: string
  name: string
  pattern: string
  secretRef?: string
  kind?: AutoFillRuleKind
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
  credentialKeyId?: string
  identityId?: string
  proxyProfileId?: string
  terminalThemeId?: string
  sudoSftp?: boolean
  remoteFilenameEncoding?: string
  useSshAgent?: boolean
  forwardAgent?: boolean
  proxyCommand?: string
  identitiesOnly?: boolean
  certificatePath?: string
  certificateData?: string
  algorithmPolicy?: AlgorithmPolicy | string
  customKex?: string[]
  customCiphers?: string[]
  customMacs?: string[]
  customHostKeys?: string[]
  totpSecret?: string
  interactiveOnly?: boolean
  useSystemProxy?: boolean
  proxyBypass?: string
  x11Forwarding?: boolean
  separateFileConn?: boolean
  autoFillEnabled?: boolean
  autoFillRules?: AutoFillRule[]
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
  credentialKeyId?: string
  identityId?: string
  proxyProfileId?: string
  terminalThemeId?: string
  sudoSftp?: boolean
  remoteFilenameEncoding?: string
  useSshAgent?: boolean
  forwardAgent?: boolean
  proxyCommand?: string
  identitiesOnly?: boolean
  certificatePath?: string
  certificateData?: string
  algorithmPolicy?: AlgorithmPolicy | string
  customKex?: string[]
  customCiphers?: string[]
  customMacs?: string[]
  customHostKeys?: string[]
  hasTotp?: boolean
  interactiveOnly?: boolean
  useSystemProxy?: boolean
  proxyBypass?: string
  x11Forwarding?: boolean
  separateFileConn?: boolean
  autoFillEnabled?: boolean
  autoFillRules?: AutoFillRule[]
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

export interface CustomTerminalTheme {
  id: string
  name: string
  mode?: 'dark' | 'light'
  foreground: string
  background: string
  cursor: string
  cursorAccent?: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

export interface AppPrefs {
  language?: AppLanguage
  themeMode?: ThemeMode
  darkTheme?: string
  lightTheme?: string
  eyeCareTheme?: string
  terminalThemeId?: string
  hostViewMode?: HostViewMode
  customTerminalThemes?: CustomTerminalTheme[]
  globalHotkey?: string
  explorerContextMenu?: boolean
  sessionLogEnabled?: boolean
  sessionLogMaxMB?: number
  sessionLogRetentionDays?: number
  packedTransferEnabled?: boolean
  sftpDefaultConflict?: SftpConflictStrategy
  bridgeReadOnly?: boolean
  mcpPseudonymize?: boolean
  verticalTabs?: boolean
  verticalTabsAutoHide?: boolean
  verticalTabsGroupByHost?: boolean
  inputCompatGuard?: boolean
  shellIntegrationEnabled?: boolean
  autoCheckUpdates?: boolean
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
  vaultSidebarWidth: number
  sftpBottomHeight: number
  monitorSidebarWidth: number
  aiDrawerWidth: number
  focusSidebarWidth: number
  editorRightWidth: number
  editorBottomTerminalHeight: number
  terminalMinHeight: number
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

export type LargeFileChunkMode = 'head' | 'tail' | 'offset' | 'percent'
export type LargeFileChunkDirection = 'forward' | 'backward' | 'around'
export type LargeFileSearchEngine = 'rg' | 'grep' | 'sftp-stream' | string

export interface LargeFileMeta {
  path: string
  size: number
  modTime: number
  mode: string
  permOctal: string
  isBinary: boolean
  encoding: string
  isLikelyLog: boolean
  recommendLargeMode: boolean
  editableLimitBytes: number
}

export interface FileChunkRequest {
  mode: LargeFileChunkMode
  offset?: number
  percent?: number
  windowBytes?: number
  encoding?: string
  direction?: LargeFileChunkDirection
  knownFileSize?: number
  skipStat?: boolean
}

export type SmartOpenFileMode = 'auto' | 'edit' | 'large'

export interface SmartOpenFileRequest {
  modeHint?: SmartOpenFileMode
  encoding?: string
  forceBinary?: boolean
  initialWindowBytes?: number
}

export interface SmartOpenFileResponse {
  mode: 'edit' | 'large' | string
  meta: LargeFileMeta
  editable?: EditableFile
  chunk?: FileChunkResponse
  durationMs: number
}

export interface FileChunkResponse {
  path: string
  content: string
  fileSize: number
  modTime: number
  encoding: string
  isBinary: boolean
  startOffset: number
  endOffset: number
  bytesRead: number
  lineCount: number
  startLine: number
  lineNumberExact: boolean
  hasPrev: boolean
  hasNext: boolean
  rotated: boolean
  durationMs: number
  targetByteOffset: number
  targetLineNumber: number
}

export interface LargeFileSearchRequest {
  query: string
  isRegex?: boolean
  caseSensitive?: boolean
  wholeWord?: boolean
  maxHits?: number
  encoding?: string
  timeoutMs?: number
}

export interface LargeFileHit {
  lineNumber: number
  byteOffset: number
  text: string
  matchStart: number
  matchLength: number
}

export interface LargeFileSearchResponse {
  path: string
  engine: LargeFileSearchEngine
  durationMs: number
  totalHits: number
  truncated: boolean
  fileSize: number
  hits: LargeFileHit[]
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
  isLocal?: boolean
  localShell?: string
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
  rawPath?: string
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
  status: 'running' | 'paused' | 'done' | 'error' | 'cancelled'
  error: string
  startedAt?: number
  updatedAt?: number
  paused?: boolean
  resumable?: boolean
  parentId?: string
  childrenCount?: number
  etaSec?: number
}

export interface LocalFsEntry {
  name: string
  path: string
  isDir: boolean
  isSymlink?: boolean
  linkTarget?: string
  size: number
  mode?: string
  modTime: number
  isHidden?: boolean
}

export interface SftpConflictItem {
  transferId: string
  direction: 'upload' | 'download' | 'relay' | string
  srcPath: string
  dstPath: string
  isDir: boolean
  srcSize: number
  dstSize: number
  dstMtime: number
}

export interface TransferRecord {
  transferId: string
  sessionId: string
  hostId?: string
  hostName?: string
  direction: 'upload' | 'download' | 'relay' | string
  fileName: string
  remotePath: string
  localPath: string
  srcSessionId?: string
  dstSessionId?: string
  srcPath?: string
  bytesDone: number
  bytesTotal: number
  bytesPerSec?: number
  status: 'running' | 'paused' | 'done' | 'error' | 'cancelled' | string
  error?: string
  startedAt?: number
  updatedAt?: number
  paused?: boolean
  resumable?: boolean
  parentId?: string
  childrenCount?: number
  etaSec?: number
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

export interface GpuMetric {
  name: string
  utilPct: number
  memUsedMB: number
  memTotalMB: number
  tempC: number
  vendor: string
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
  cpuUnavailable?: boolean
  unavailableCores?: number[]
  loadUnavailable?: boolean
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
  netTxUnavailable?: boolean
  netRxUnavailable?: boolean
  networkTotalsUnavailable?: boolean
  networkInterface?: string
  diskTotalBytes: number
  diskUsedBytes: number
  diskReadBps?: number
  diskWriteBps?: number
  disks: DiskMount[]
  gpus?: GpuMetric[]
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
  folder?: string
  shortkey?: string
  lineDelayMs?: number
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

export interface McpClassification {
  required: McpAccessLevel
  risk: 'read' | 'write' | 'high_risk' | string
  riskLevel?: string
  reasons: string[]
  force?: boolean
  irreversible?: boolean
  deny?: string
  saferSuggestion?: string
  requireConfirmWord?: string
}

export interface McpApprovalRequest {
  requestId: string
  tool: string
  callerSource: 'external-mcp' | 'http-mcp' | 'pi-agent' | 'pi-agent-external'
  clientName?: string
  hostId: string
  hostName: string
  isProduction?: boolean
  command: string
  argumentsJson: string
  risk: 'read' | 'write' | 'high_risk'
  riskLevel?: string
  reasons: string[]
  saferSuggestion?: string
  requireConfirmWord?: string
  allowTimed: boolean
  sessionScope?: string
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
  activeDriverId?: string
  drivers?: AgentDriverConfig[]
}

export interface PiConfigSaveRequest {
  cliPath: string
  model: string
  thinkingLevel: string
  allowWrites: boolean
  env: PiEnvMutation[]
  activeDriverId?: string
  drivers?: AgentDriverConfig[]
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
  description?: string
  group?: string
  thinkingLevels: string[]
}

export interface PiRunRequest {
  prompt: string
  hostIds: string[]
  activeHostId: string
  contextSummary: string
  model: string
  thinkingLevel: string
  sessionId?: string
  driverId?: string
  locale?: string
}

export interface PiRunEvent {
  runId: string
  type:
    | 'turn_start'
    | 'turn_end'
    | 'thinking_delta'
    | 'text_delta'
    | 'tool_call_start'
    | 'tool_call_update'
    | 'tool_call_end'
    | 'plan_update'
    | 'agent_end'
    | 'error'
  text?: string
  toolCallId?: string
  toolName?: string
  title?: string
  kind?: string
  status?: string
  argsJson?: string
  resultText?: string
  isError?: boolean
  durationMs?: number
  plan?: AiPlanEntry[]
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  contextUsed?: number
  contextSize?: number
  firstTokenMs?: number
  stepCount?: number
  usageIncomplete?: boolean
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

// ============================================================================
// 端口转发 / 云同步与容灾 / 应用锁 / 本地终端与日志 / AI-ACP 扩展模型
// ============================================================================

export type TunnelType = 'local' | 'remote' | 'dynamic' | 'http'
export type TunnelState = 'stopped' | 'starting' | 'running' | 'reconnecting' | 'error'

export interface TunnelRule {
  id: string
  name: string
  hostId: string
  type: TunnelType
  localHost: string
  localPort: number
  remoteHost?: string
  remotePort?: number
  allowNonLoopback?: boolean
  maxStreams?: number
  autoStart?: boolean
  enabled: boolean
  createdAt?: number
  updatedAt?: number
}

export interface TunnelStatus {
  ruleId: string
  state: TunnelState | string
  error?: string
  activeConns: number
  bytesIn: number
  bytesOut: number
  startedAt?: number
}

export type SyncProvider = 'none' | 'webdav' | 's3' | 'github-gist' | 'gitee-gist'
export type SyncState = 'idle' | 'syncing' | 'ok' | 'error' | 'blocked'

export interface SyncConfig {
  provider: SyncProvider
  endpoint?: string
  bucket?: string
  region?: string
  path?: string
  username?: string
  tokenRef?: string
  gistId?: string
  autoSync?: boolean
  intervalSec?: number
  lastSyncAt?: number
  allowInsecureHttp?: boolean
  s3VirtualHost?: boolean
  syncScopes?: Record<string, boolean>
  lastRemoteTag?: string
}

export interface SyncStatus {
  provider?: SyncProvider | string
  state: SyncState | string
  lastSyncAt?: number
  lastPullAt?: number
  lastPushAt?: number
  error?: string
  shrinkBlocked?: boolean
  shrinkReason?: string
  localCount?: number
  remoteCount?: number
  lastBackupPath?: string
}

export interface BackupEntry {
  id: string
  name: string
  path: string
  size: number
  createdAt: number
  reason?: string
  hostCount?: number
}

export interface AppLockStatus {
  enabled: boolean
  locked: boolean
  idleTimeoutMin: number
  failedAttempts: number
  lockedUntil?: number
  biometricSupported?: boolean
}

export interface LocalShellProfile {
  id: string
  name: string
  path: string
  args?: string[]
  icon?: string
  isDefault?: boolean
}

export interface SessionLogEntry {
  id: string
  hostId?: string
  hostName: string
  sessionId?: string
  path: string
  size: number
  startedAt: number
  updatedAt: number
}

export interface SessionLogSearchHit {
  logId: string
  hostId?: string
  hostName: string
  path: string
  lineNumber: number
  content: string
  matchStart?: number
  matchLength?: number
}

export interface WorkspaceTemplate {
  id: string
  name: string
  hostIds: string[]
  viewMode?: 'split' | 'focus'
  layoutJson?: string
  createdAt: number
  updatedAt?: number
}

export interface WindowState {
  x: number
  y: number
  width: number
  height: number
  maximized?: boolean
}

export type AgentProtocol = 'acp-stdio'

export interface AgentDriverConfig {
  id: string
  name: string
  protocol: AgentProtocol | string
  command: string
  args?: string[]
  env?: Record<string, string>
  workDir?: string
  model?: string
  thinkingLevel?: string
  adapterKind?: 'native' | 'adapter' | 'npx' | 'custom' | string
  enabled: boolean
  isDefault?: boolean
  builtin?: boolean
}

export interface AgentDetectedTool {
  id: string
  name: string
  protocol: AgentProtocol | string
  command: string
  resolvedPath?: string
  acpCommand?: string
  acpArgs?: string[]
  adapterKind?: 'native' | 'adapter' | 'npx' | string
  acpReady?: boolean
  needsNode?: boolean
  loginCmd?: string
  recommendedModels?: PiModelInfo[]
  version?: string
  installed: boolean
  installHint?: string
  installCmd?: string
}

export interface AgentModelListResult {
  driverId: string
  models: PiModelInfo[]
  currentModel?: string
  thinkingLevels?: string[]
  source: 'acp-live' | 'cached' | 'empty' | 'auth-required' | 'error' | 'preset' | string
  authRequired?: boolean
  loginCmd?: string
  warning?: string
}

export interface AutoDetectDriversResult {
  config: PiConfigView
  env: AgentEnvironmentCheck
  added: string[]
  updated: string[]
}

export interface AgentEnvironmentCheck {
  hasNode: boolean
  nodeVersion?: string
  hasNpm: boolean
  hasPnpm: boolean
  hasBrew: boolean
  hasWinget: boolean
  detectedTools: AgentDetectedTool[]
}

export interface AiSessionSummary {
  id: string
  title: string
  hostId?: string
  driverId?: string
  createdAt?: number
  updatedAt: number
  messageCount: number
}

export interface AiPlanEntry {
  content: string
  priority?: string
  status: 'pending' | 'in_progress' | 'completed' | string
}

export interface AiTimelineBlock {
  id: string
  type: 'thinking' | 'tool' | 'text'
  text?: string
  toolCallId?: string
  startedAt?: number
  endedAt?: number
}

export interface AiToolCall {
  id: string
  name: string
  title?: string
  kind?: string
  argsJson?: string
  resultText?: string
  isError?: boolean
  status?: 'running' | 'done' | 'error' | string
  startedAt?: number
  durationMs?: number
}

export interface AiMessage {
  id: string
  role: 'user' | 'assistant' | 'system' | 'tool' | string
  content: string
  thinking?: string
  createdAt: number
  toolCalls?: AiToolCall[]
  plan?: AiPlanEntry[]
  blocks?: AiTimelineBlock[]
  elapsedMs?: number
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  contextUsed?: number
  contextSize?: number
  firstTokenMs?: number
  stepCount?: number
  usageIncomplete?: boolean
  approvalId?: string
}

// ============================================================================
// Wave 0 新增 DTO 接口
// ============================================================================

export interface KnownHostEntry {
  id: string
  host: string
  port?: number
  keyType: string
  fingerprint: string
  publicKey?: string
  hashed?: boolean
  lineNumber?: number
  comment?: string
  marker?: string
}

export interface DiagReportResult {
  reportId?: string
  filePath: string
  fileName?: string
  size?: number
  createdAt: number
  version?: string
  summary?: string
  includes?: string[]
  redacted?: boolean
  warnings?: string[]
}

export interface CrashLogSummary {
  id: string
  fileName: string
  path: string
  size: number
  createdAt: number
  summary?: string
  appVersion?: string
  read?: boolean
}

export interface OfflineBackupResult {
  success: boolean
  filePath: string
  fileName?: string
  size?: number
  checksum?: string
  encrypted?: boolean
  hostCount?: number
  groupCount?: number
  keyCount?: number
  createdAt: number
  warnings?: string[]
}

export type MuxSessionState =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'closed'
  | 'error'
  | string

export interface MuxSessionItem {
  sessionId: string
  hostId?: string
  hostName?: string
  address: string
  username?: string
  state: MuxSessionState
  activeShells?: number
  activeSftp?: number
  activeTunnels?: number
  bridgeAttached?: boolean
  latencyMs?: number
  connectedAt?: number
  lastActiveAt?: number
}

export interface UpdateInstallCapability {
  supported: boolean
  method: string
  requiresElevation?: boolean
  reason?: string
  packageManager?: string
  upgradeCommand?: string
}

export type UpdateApplyState =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'ready'
  | 'restarted'
  | 'error'
  | 'cancelled'
  | string

export interface UpdateApplyStatus {
  state: UpdateApplyState
  version?: string
  bytesDone?: number
  bytesTotal?: number
  percent?: number
  message?: string
  error?: string
  installerPath?: string
  restartRequired?: boolean
  updatedAt?: number
}

export type CommandCompletionKind =
  | 'command'
  | 'subcommand'
  | 'flag'
  | 'arg'
  | 'path'
  | 'history'
  | 'snippet'
  | 'env'
  | string

export interface CommandCompletionItem {
  label: string
  insertText: string
  kind: CommandCompletionKind
  detail?: string
  description?: string
  icon?: string
  score?: number
  replaceStart?: number
  replaceEnd?: number
}

export type TransferBannerProtocol = 'trzsz' | 'zmodem' | 'ymodem' | string
export type TransferBannerDirection = 'upload' | 'download' | string
export type TransferBannerState =
  | 'detecting'
  | 'waiting_file'
  | 'transferring'
  | 'completed'
  | 'error'
  | 'cancelled'
  | string

export interface TransferBannerEvent {
  sessionId: string
  shellId: string
  protocol: TransferBannerProtocol
  direction: TransferBannerDirection
  state: TransferBannerState
  fileName?: string
  fileIndex?: number
  fileCount?: number
  bytesDone?: number
  bytesTotal?: number
  bytesPerSec?: number
  percent?: number
  error?: string
  cancellable?: boolean
  startedAt?: number
  updatedAt?: number
}

export interface AiRunUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  contextUsed?: number
  contextSize?: number
  firstTokenMs?: number
  stepCount?: number
}

export type AiRunStatus =
  | 'waiting_model'
  | 'waiting_long'
  | 'analyzing'
  | 'answering'
  | 'using_tool'
  | 'needs_approval'
  | 'stopping'
  | 'completed'
  | 'stopped'
  | 'failed'

export interface AiRunStatusEvent {
  runId: string
  sessionId?: string
  status: AiRunStatus
  detail?: string
  toolName?: string
  elapsedMs?: number
  usage?: AiRunUsage
  usageIncomplete?: boolean
  error?: string
  updatedAt?: number
}

export interface AiQuestionOption {
  label: string
  description?: string
}

export interface AiQuestionItem {
  id: string
  header?: string
  question: string
  multiSelect?: boolean
  allowCustom?: boolean
  options: AiQuestionOption[]
}

export interface AiQuestionRequest {
  requestId: string
  source?: string
  title?: string
  questions: AiQuestionItem[]
  createdAt: number
  expiresAt: number
}

export interface AiQuestionAnswer {
  questionId: string
  selected?: string[]
  customText?: string
}

export interface AiQuestionResponse {
  requestId: string
  cancelled?: boolean
  answers?: AiQuestionAnswer[]
}
