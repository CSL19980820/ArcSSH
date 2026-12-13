export const ARCSSH_REMOTE_DRAG_MIME = 'application/x-arcssh-remote-path'

export interface RemoteDragPayload {
  sessionId: string
  path: string
  name: string
  isDir: boolean
}

let activeRemoteDrag: RemoteDragPayload | null = null

export function setActiveRemoteDrag(payload: RemoteDragPayload | null) {
  activeRemoteDrag = payload
}

export function getActiveRemoteDrag(): RemoteDragPayload | null {
  return activeRemoteDrag
}

// Quote a POSIX path safely only when whitespace or shell metacharacters are present.
export function quoteShellPath(remotePath: string): string {
  if (!remotePath) return ''
  if (/^[a-zA-Z0-9._/+-]+$/.test(remotePath)) {
    return remotePath
  }
  return `'${remotePath.replace(/'/g, `'\\''`)}'`
}
