import { backendApi } from '@/api/backend'
import { resolveCachedServerPath } from '@/components/sftp/sftpCache'
import type {
  FileChunkRequest,
  FileChunkResponse,
  LargeFileChunkDirection,
  LargeFileChunkMode,
  LargeFileHit,
  LargeFileMeta,
  LargeFileSearchEngine,
  LargeFileSearchRequest,
  LargeFileSearchResponse,
  SmartOpenFileMode,
  SmartOpenFileRequest,
  SmartOpenFileResponse
} from '@/types/arcssh'

export const LARGE_FILE_INITIAL_WINDOW_BYTES = 96 * 1024
export const LARGE_FILE_DEFAULT_WINDOW_BYTES = 256 * 1024
export const LARGE_FILE_MIN_WINDOW_BYTES = 32 * 1024
export const LARGE_FILE_MAX_WINDOW_BYTES = 1024 * 1024

export type {
  FileChunkRequest,
  FileChunkResponse,
  LargeFileChunkDirection,
  LargeFileChunkMode,
  LargeFileHit,
  LargeFileMeta,
  LargeFileSearchEngine,
  LargeFileSearchRequest,
  LargeFileSearchResponse,
  SmartOpenFileMode,
  SmartOpenFileRequest,
  SmartOpenFileResponse
}

export function clampLargeWindowBytes(windowBytes?: number): number {
  if (typeof windowBytes !== 'number' || !Number.isFinite(windowBytes) || windowBytes <= 0) {
    return LARGE_FILE_DEFAULT_WINDOW_BYTES
  }
  return Math.min(LARGE_FILE_MAX_WINDOW_BYTES, Math.max(LARGE_FILE_MIN_WINDOW_BYTES, Math.round(windowBytes)))
}

export function inspectLargeFile(
  sessionId: string,
  remotePath: string,
  signal?: AbortSignal
): Promise<LargeFileMeta> {
  return backendApi.sftpInspectFile(sessionId, resolveCachedServerPath(sessionId, remotePath), signal)
}

export function openFileSmart(
  sessionId: string,
  remotePath: string,
  req: SmartOpenFileRequest = {
    modeHint: 'auto',
    initialWindowBytes: LARGE_FILE_INITIAL_WINDOW_BYTES
  },
  signal?: AbortSignal
): Promise<SmartOpenFileResponse> {
  return backendApi.sftpOpenFileSmart(
    sessionId,
    resolveCachedServerPath(sessionId, remotePath),
    req,
    signal
  )
}

export function readLargeFileChunk(
  sessionId: string,
  remotePath: string,
  req: FileChunkRequest,
  signal?: AbortSignal
): Promise<FileChunkResponse> {
  return backendApi.sftpReadFileChunk(
    sessionId,
    resolveCachedServerPath(sessionId, remotePath),
    req,
    signal
  )
}

export function searchLargeFile(
  sessionId: string,
  remotePath: string,
  req: LargeFileSearchRequest,
  signal?: AbortSignal
): Promise<LargeFileSearchResponse> {
  return backendApi.sftpSearchLargeFile(
    sessionId,
    resolveCachedServerPath(sessionId, remotePath),
    req,
    signal
  )
}

export function jumpLargeFileToLine(
  sessionId: string,
  remotePath: string,
  lineNumber: number,
  windowBytes = LARGE_FILE_DEFAULT_WINDOW_BYTES,
  encoding = '',
  signal?: AbortSignal
): Promise<FileChunkResponse> {
  return backendApi.sftpJumpToLine(
    sessionId,
    resolveCachedServerPath(sessionId, remotePath),
    Math.max(1, Math.floor(lineNumber)),
    clampLargeWindowBytes(windowBytes),
    encoding,
    signal
  )
}

export const largeFileApi = {
  inspectFile: inspectLargeFile,
  openFileSmart,
  readFileChunk: readLargeFileChunk,
  searchLargeFile,
  jumpToLine: jumpLargeFileToLine
}
