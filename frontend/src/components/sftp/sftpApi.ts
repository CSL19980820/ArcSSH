import { backendApi } from '@/api/backend'
import type {
  FileChunkRequest,
  FileChunkResponse,
  LargeFileMeta,
  LargeFileSearchRequest,
  LargeFileSearchResponse,
  LocalFsEntry,
  SftpConflictItem,
  SftpEntry,
  SmartOpenFileRequest,
  SmartOpenFileResponse,
  TransferRecord
} from '@/types/arcssh'

export function getSftpServerPath(entry: Pick<SftpEntry, 'path' | 'rawPath'>): string {
  return entry.rawPath ?? entry.path
}

export interface DetectedEditor {
  id: string
  name: string
  installed: boolean
  path?: string
}

export interface BridgeTarget {
  alias: string
  sessionId: string
  hostId: string
  hostName: string
  readOnly: boolean
  isProduction: boolean
}

export interface SshBridgeStatus {
  running: boolean
  endpoint?: string
  knownHostsPath?: string
  configPath?: string
  readOnly: boolean
  activeConns: number
  targets: BridgeTarget[]
}

export interface ExternalWatchInfo {
  watchId: string
  sessionId: string
  remotePath: string
  localPath: string
  fileName: string
  appPath?: string
  lastSyncedAt?: number
  syncCount: number
}

export interface ConfigValidationResult {
  supported: boolean
  passed: boolean
  tool: string
  command: string
  stdout: string
  stderr: string
  exitCode: number
}

interface WailsWindow {
  go?: {
    main?: {
      App?: Record<string, (...args: unknown[]) => Promise<unknown>>
    }
  }
}

async function invokeApp<T>(method: string, ...args: unknown[]): Promise<T> {
  const apiRecord = backendApi as unknown as Record<string, ((...a: unknown[]) => Promise<unknown>) | undefined>
  const camel = method.charAt(0).toLowerCase() + method.slice(1)
  if (typeof apiRecord[camel] === 'function') {
    return (await apiRecord[camel]!(...args)) as T
  }
  const app = (window as unknown as WailsWindow).go?.main?.App
  const fn = app?.[method]
  if (typeof fn === 'function') {
    return (await fn(...args)) as T
  }
  if (typeof fetch === 'function') {
    const resp = await fetch(`/api/${encodeURIComponent(method)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args })
    })
    const text = await resp.text()
    if (!text) {
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      return undefined as unknown as T
    }
    const parsed = JSON.parse(text) as { data?: T; error?: string }
    if (!resp.ok || parsed.error) {
      throw new Error(parsed.error || `HTTP ${resp.status}`)
    }
    return parsed.data as T
  }
  throw new Error(`后端接口 ${method} 尚未绑定`)
}

export const sftpExtApi = {
  // Local filesystem (dual-pane SFTP)
  localFsHomeDir: () => invokeApp<string>('LocalFsHomeDir'),
  localFsRoots: () => invokeApp<LocalFsEntry[]>('LocalFsRoots'),
  localFsList: (dir: string, showHidden: boolean) =>
    invokeApp<LocalFsEntry[]>('LocalFsList', dir, showHidden),
  localFsMkdir: (target: string) => invokeApp<void>('LocalFsMkdir', target),
  localFsRename: (oldPath: string, newPath: string) =>
    invokeApp<void>('LocalFsRename', oldPath, newPath),
  localFsDelete: (target: string) => invokeApp<void>('LocalFsDelete', target),
  localFsDeletePaths: (targets: string[]) => invokeApp<void>('LocalFsDeletePaths', targets),
  localFsReadClipboardFiles: () => invokeApp<string[]>('LocalFsReadClipboardFiles'),

  // Conflict guard & persistent transfer center
  sftpResolveConflict: (transferId: string, action: string, applyToAll: boolean) =>
    invokeApp<void>('SftpResolveConflict', transferId, action, applyToAll),
  sftpPendingConflicts: () => invokeApp<SftpConflictItem[]>('SftpPendingConflicts'),
  sftpListTransfers: () => invokeApp<TransferRecord[]>('SftpListTransfers'),
  sftpListTransferChildren: (parentId: string) =>
    invokeApp<TransferRecord[]>('SftpListTransferChildren', parentId),
  sftpPauseTransfer: (transferId: string) => invokeApp<void>('SftpPauseTransfer', transferId),
  sftpResumeTransfer: (transferId: string) => invokeApp<void>('SftpResumeTransfer', transferId),
  sftpClearCompletedTransfers: () => invokeApp<void>('SftpClearCompletedTransfers'),
  sftpRemoveTransfer: (transferId: string) => invokeApp<void>('SftpRemoveTransfer', transferId),

  // Packed transfers & staged compression
  sftpPackedDownloadPaths: (sessionId: string, remotePaths: string[], localDir: string) =>
    invokeApp<void>('SftpPackedDownloadPaths', sessionId, remotePaths, localDir),
  sftpUploadDirectoryPath: (
    sessionId: string,
    remoteDir: string,
    localDir: string,
    packed: boolean
  ) => invokeApp<string[]>('SftpUploadDirectoryPath', sessionId, remoteDir, localDir, packed),
  sftpCompressWithOverwrite: (
    sessionId: string,
    remotePaths: string[],
    archiveName: string,
    overwrite: boolean
  ) =>
    invokeApp<string>(
      'SftpCompressWithOverwrite',
      sessionId,
      remotePaths,
      archiveName,
      overwrite
    ),

  // Remote file operations & encoding
  sftpDuplicate: (sessionId: string, remotePath: string) =>
    invokeApp<string>('SftpDuplicate', sessionId, remotePath),
  sftpMove: (sessionId: string, srcPath: string, dstDir: string) =>
    invokeApp<string>('SftpMove', sessionId, srcPath, dstDir),
  sftpSetSessionFilenameEncoding: (sessionId: string, encoding: string) =>
    invokeApp<void>('SftpSetSessionFilenameEncoding', sessionId, encoding),

  // External file opener & auto-sync watcher
  sftpOpenExternal: (sessionId: string, remotePath: string, appPath: string) =>
    invokeApp<ExternalWatchInfo>('SftpOpenExternal', sessionId, remotePath, appPath),
  sftpListExternalWatches: () => invokeApp<ExternalWatchInfo[]>('SftpListExternalWatches'),
  sftpStopExternalWatch: (watchId: string) => invokeApp<void>('SftpStopExternalWatch', watchId),

  // Pure-Go Native SSH Bridge (VS Code / Cursor / Windsurf / Zed)
  sftpListLocalEditors: () => invokeApp<DetectedEditor[]>('SftpListLocalEditors'),
  sftpGetBridgeStatus: () => invokeApp<SshBridgeStatus>('SftpGetBridgeStatus'),
  sftpSetBridgeReadOnly: (readOnly: boolean) => invokeApp<void>('SftpSetBridgeReadOnly', readOnly),
  sftpSetupBridgeSSHConfig: () => invokeApp<string>('SftpSetupBridgeSSHConfig'),
  sftpOpenInLocalIDE: (
    sessionId: string,
    remotePath: string,
    editorId: string,
    isDir: boolean
  ) => invokeApp<string>('SftpOpenInLocalIDE', sessionId, remotePath, editorId, isDir),
  sftpHandleOsc7337: (sessionId: string, payload: string) =>
    invokeApp<string>('SftpHandleOsc7337', sessionId, payload),

  // Remote ops config validation & one-click .bak rollback
  sftpValidateRemoteConfig: (sessionId: string, remotePath: string) =>
    invokeApp<ConfigValidationResult>('SftpValidateRemoteConfig', sessionId, remotePath),
  sftpRestoreFromBackup: (sessionId: string, remotePath: string) =>
    invokeApp<void>('SftpRestoreFromBackup', sessionId, remotePath),

  // Large remote file inspection, chunk streaming, search & line jump
  sftpInspectFile: (sessionId: string, remotePath: string) =>
    invokeApp<LargeFileMeta>('SftpInspectFile', sessionId, remotePath),
  sftpOpenFileSmart: (sessionId: string, remotePath: string, req: SmartOpenFileRequest) =>
    invokeApp<SmartOpenFileResponse>('SftpOpenFileSmart', sessionId, remotePath, req),
  sftpReadFileChunk: (sessionId: string, remotePath: string, req: FileChunkRequest) =>
    invokeApp<FileChunkResponse>('SftpReadFileChunk', sessionId, remotePath, req),
  sftpSearchLargeFile: (sessionId: string, remotePath: string, req: LargeFileSearchRequest) =>
    invokeApp<LargeFileSearchResponse>('SftpSearchLargeFile', sessionId, remotePath, req),
  sftpJumpToLine: (
    sessionId: string,
    remotePath: string,
    lineNumber: number,
    windowBytes: number,
    encoding: string
  ) => invokeApp<FileChunkResponse>('SftpJumpToLine', sessionId, remotePath, lineNumber, windowBytes, encoding)
}

export interface FileOpenPreference {
  mode: 'builtin' | 'system' | 'custom' | 'ide'
  appPath?: string
  editorId?: string
}

const FILE_ASSOC_STORAGE_KEY = 'arcssh:sftp-file-associations:v1'

export function extractFileExtension(fileName: string): string {
  const clean = fileName.trim().toLowerCase()
  const idx = clean.lastIndexOf('.')
  if (idx <= 0 || idx === clean.length - 1) return ''
  return clean.slice(idx)
}

export function loadFileAssociations(): Record<string, FileOpenPreference> {
  try {
    const raw = window.localStorage.getItem(FILE_ASSOC_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, FileOpenPreference>) : {}
  } catch {
    return {}
  }
}

export function getFileAssociation(fileName: string): FileOpenPreference | null {
  const ext = extractFileExtension(fileName)
  if (!ext) return null
  return loadFileAssociations()[ext] ?? null
}

export function saveFileAssociation(ext: string, pref: FileOpenPreference): void {
  if (!ext) return
  const map = loadFileAssociations()
  map[ext.toLowerCase()] = pref
  try {
    window.localStorage.setItem(FILE_ASSOC_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // ignore quota errors
  }
}

export function removeFileAssociation(ext: string): void {
  if (!ext) return
  const map = loadFileAssociations()
  delete map[ext.toLowerCase()]
  try {
    window.localStorage.setItem(FILE_ASSOC_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // ignore
  }
}

export function isValidatableOpsConfig(remotePath: string): boolean {
  const clean = remotePath.trim().toLowerCase()
  const base = clean.split('/').pop() || ''
  return (
    base === 'nginx.conf' ||
    (clean.includes('/nginx/') && base.endsWith('.conf')) ||
    base.endsWith('.service') ||
    base.endsWith('.timer') ||
    base.endsWith('.socket') ||
    base === 'docker-compose.yml' ||
    base === 'docker-compose.yaml' ||
    base === 'compose.yml' ||
    base === 'compose.yaml' ||
    (base.startsWith('docker-compose.') && (base.endsWith('.yml') || base.endsWith('.yaml'))) ||
    base === 'caddyfile' ||
    base === 'haproxy.cfg' ||
    base === 'sshd_config' ||
    clean.includes('/sshd_config.d/')
  )
}
