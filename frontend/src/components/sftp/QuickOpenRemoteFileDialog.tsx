import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CornerLeftUp, File, FileCode2, Folder, Search } from '@/components/icons'
import { backendApi } from '@/api/backend'
import { resolveWslDistroFromSession } from '@/lib/inputCompat'
import { focusTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { makeShellCwdKey, useTelemetryStore } from '@/stores/telemetryStore'
import { type EditorTabItem, useUiStore } from '@/stores/uiStore'
import type { SftpEntry } from '@/types/arcssh'
import { sftpExtApi } from '@/components/sftp/sftpApi'
import {
  formatFileSize,
  getCachedDir,
  isUncRemotePath,
  isWindowsRemotePath,
  mapLocalFsEntriesToSftp,
  normalizeRemotePath,
  parentDir,
  setCachedDir,
  toLocalFsPath
} from '@/components/sftp/sftpCache'
import { resolveWslLocalRootBridge } from '@/components/terminal/terminalBackendBridge'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'

const FOCUS_EDITOR_EVENT = 'arcssh:focus-editor'
const EMPTY_EDITOR_TABS: EditorTabItem[] = []

interface QuickOpenCandidate {
  kind: 'open-path' | 'parent' | 'entry' | 'open-tab'
  path: string
  rawPath?: string
  name: string
  isDir: boolean
  detail?: string
}

function resolveQuickPath(raw: string, baseDir: string, homeDir: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return baseDir || '/'
  let full = trimmed
  if (trimmed === '~') {
    full = homeDir || '/'
  } else if (trimmed.startsWith('~/')) {
    full = `${(homeDir || '/').replace(/\/+$/, '')}/${trimmed.slice(2)}`
  } else if (!trimmed.startsWith('/')) {
    full = `${(baseDir || '/').replace(/\/+$/, '')}/${trimmed}`
  }
  const stack: string[] = []
  for (const part of full.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  return `/${stack.join('/')}`
}

function sortQuickEntries(list: SftpEntry[]): SftpEntry[] {
  return [...list].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })
}

export interface QuickOpenRemoteFileDialogProps {
  sessionId: string
  shellId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

export const QuickOpenRemoteFileDialog = memo(function QuickOpenRemoteFileDialog({
  sessionId,
  shellId,
  open,
  onOpenChange
}: QuickOpenRemoteFileDialogProps) {
  if (!open) return null
  return (
    <QuickOpenRemoteFileDialogBody
      sessionId={sessionId}
      shellId={shellId}
      onClose={() => onOpenChange(false)}
    />
  )
})

function QuickOpenRemoteFileDialogBody({
  sessionId,
  shellId,
  onClose
}: {
  sessionId: string
  shellId?: string
  onClose: () => void
}) {
  const showHidden = useHostsStore((s) => Boolean(s.prefs.sftpShowHidden))
  const openTabs = useUiStore((s) => s.editorBySession[sessionId]?.tabs ?? EMPTY_EDITOR_TABS)
  const session = useSessionsStore((s) => s.sessionById[sessionId])
  const trackedCwd = useTelemetryStore((s) =>
    shellId ? s.cwdByShell[makeShellCwdKey(sessionId, shellId)] : undefined
  )

  const isLocalSession = Boolean(session?.isLocal)
  const wslInfo = useMemo(() => resolveWslDistroFromSession(session), [session])

  const homeDir = useMemo(() => {
    if (session?.initialCwd && session.initialCwd.trim()) return session.initialCwd
    if (session?.username === 'root') return '/root'
    if (session?.username) return `/home/${session.username}`
    return '/'
  }, [session?.initialCwd, session?.username])

  const initialDir = normalizeRemotePath(trackedCwd || homeDir || '/')
  const [browseDir, setBrowseDir] = useState<string>(initialDir)

  useEffect(() => {
    if (!isLocalSession) return
    let cancelled = false
    const initLocal = async () => {
      const root = wslInfo.isWsl
        ? await resolveWslLocalRootBridge(wslInfo.distro)
        : await sftpExtApi.localFsHomeDir().catch(() => '')
      if (!cancelled && root) {
        setBrowseDir(normalizeRemotePath(root))
      }
    }
    void initLocal()
    return () => {
      cancelled = true
    }
  }, [isLocalSession, wslInfo.isWsl, wslInfo.distro])
  const [entries, setEntries] = useState<SftpEntry[]>(() => {
    const cached = getCachedDir(sessionId, showHidden, initialDir)
    return cached ? sortQuickEntries(cached) : []
  })
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([])

  const loadDirectory = useCallback(
    async (dir: string) => {
      const normDir = normalizeRemotePath(dir)
      const cached = getCachedDir(sessionId, showHidden, normDir)
      if (cached) {
        setEntries(sortQuickEntries(cached))
        setLoading(false)
      } else {
        setLoading(true)
      }
      try {
        const raw = isLocalSession
          ? mapLocalFsEntriesToSftp(await sftpExtApi.localFsList(toLocalFsPath(normDir), showHidden))
          : (await backendApi.sftpList(sessionId, normDir, showHidden)) ?? []
        const changed = setCachedDir(sessionId, showHidden, normDir, raw)
        if (!cached || changed) {
          setEntries(sortQuickEntries(raw))
        }
      } catch {
        if (!cached) setEntries([])
      } finally {
        setLoading(false)
      }
    },
    [sessionId, showHidden, isLocalSession]
  )

  useEffect(() => {
    void loadDirectory(browseDir)
  }, [browseDir, loadDirectory])

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(id)
  }, [])

  const candidates = useMemo<QuickOpenCandidate[]>(() => {
    const trimmed = query.trim()
    const lower = trimmed.toLowerCase()
    const list: QuickOpenCandidate[] = []
    const isDirectPath =
      trimmed.startsWith('/') ||
      trimmed.startsWith('~/') ||
      trimmed.startsWith('./') ||
      trimmed.startsWith('../') ||
      trimmed.includes('/')

    if (trimmed && isDirectPath) {
      const resolved = resolveQuickPath(trimmed, browseDir, homeDir)
      list.push({
        kind: 'open-path',
        path: resolved,
        name: resolved,
        isDir: false,
        detail: '直接打开路径'
      })
    }

    for (const tab of openTabs) {
      if (
        !lower ||
        tab.fileName.toLowerCase().includes(lower) ||
        tab.remotePath.toLowerCase().includes(lower)
      ) {
        list.push({
          kind: 'open-tab',
          path: tab.remotePath,
          name: tab.fileName,
          isDir: false,
          detail: `已打开 · ${tab.remotePath}`
        })
      }
    }

    const existingPaths = new Set(list.map((c) => c.path))

    if (!trimmed && parentDir(browseDir) !== browseDir) {
      list.push({
        kind: 'parent',
        path: parentDir(browseDir),
        name: '..',
        isDir: true,
        detail: '上级目录'
      })
    }

    for (const entry of entries) {
      if (existingPaths.has(entry.path)) continue
      if (lower && !isDirectPath && !entry.name.toLowerCase().includes(lower)) continue
      if (lower && isDirectPath && !entry.path.toLowerCase().includes(lower)) continue
      list.push({
        kind: 'entry',
        path: entry.path,
        rawPath: entry.rawPath,
        name: entry.name,
        isDir: entry.isDir,
        detail: entry.isDir ? '目录' : formatFileSize(entry.size)
      })
    }

    return list.slice(0, 80)
  }, [query, browseDir, homeDir, openTabs, entries])

  useEffect(() => {
    setSelectedIndex((prev) => (candidates.length === 0 ? 0 : Math.min(prev, candidates.length - 1)))
  }, [candidates.length])

  useEffect(() => {
    rowRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  const activateCandidate = useCallback(
    async (item: QuickOpenCandidate) => {
      if (item.kind === 'parent' || item.isDir) {
        setBrowseDir(item.path)
        setQuery('')
        setSelectedIndex(0)
        requestAnimationFrame(() => inputRef.current?.focus())
        return
      }

      if (item.kind === 'open-path' && !isLocalSession && !isWindowsRemotePath(item.path) && !isUncRemotePath(item.path)) {
        try {
          const stat = await backendApi.sftpStat(sessionId, item.rawPath ?? item.path)
          if (stat.isDir) {
            setBrowseDir(item.path)
            setQuery('')
            setSelectedIndex(0)
            requestAnimationFrame(() => inputRef.current?.focus())
            return
          }
        } catch {
          // 路径不存在或受限交由编辑器提示
        }
      }

      const name = item.path.split('/').pop() || item.name
      useUiStore.getState().openFileEditor(sessionId, item.path, name, { preview: false })
      onClose()
      requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent(FOCUS_EDITOR_EVENT, { detail: { sessionId } }))
      })
    },
    [sessionId, onClose]
  )

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (candidates.length > 0) setSelectedIndex((i) => (i + 1) % candidates.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (candidates.length > 0) {
        setSelectedIndex((i) => (i - 1 + candidates.length) % candidates.length)
      }
    } else if (e.key === 'Enter') {
      const current = candidates[selectedIndex]
      if (!current) return
      e.preventDefault()
      void activateCandidate(current)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
      if (shellId) requestAnimationFrame(() => focusTerminal(shellId))
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        instant
        placement="top"
        onKeyDown={handleKeyDown}
        className="flex h-[min(520px,70vh)] w-[min(600px,92vw)] max-w-none flex-col gap-0 overflow-hidden rounded-xl border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-none"
      >
        <DialogTitle className="sr-only">快速打开文件</DialogTitle>
        <DialogDescription className="sr-only">按文件名筛选或输入路径直接打开</DialogDescription>

        <div
          data-dialog-drag-handle=""
          className="flex h-11 shrink-0 items-center gap-2 border-b border-line-subtle px-3.5 select-none"
        >
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setSelectedIndex(0)
            }}
            placeholder="输入文件名或 /etc/nginx/nginx.conf"
            className="h-7 min-w-0 flex-1 bg-transparent font-mono text-base text-foreground placeholder:font-sans placeholder:text-subtle-foreground focus:outline-none"
          />
          <span
            title={browseDir}
            className="max-w-[180px] shrink-0 truncate rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
          >
            {browseDir}
          </span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {loading && candidates.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              读取目录中...
            </div>
          ) : candidates.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              无匹配项，可输入完整路径打开
            </div>
          ) : (
            candidates.map((item, idx) => {
              const active = idx === selectedIndex
              return (
                <button
                  key={`${item.kind}:${item.path}`}
                  ref={(el) => {
                    rowRefs.current[idx] = el
                  }}
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => void activateCandidate(item)}
                  className={cn(
                    'flex h-8 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left text-base transition-colors duration-150',
                    active
                      ? 'bg-selected text-foreground'
                      : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {item.kind === 'parent' ? (
                      <CornerLeftUp className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : item.isDir ? (
                      <Folder className="size-3.5 shrink-0 text-warning" />
                    ) : item.kind === 'open-path' || item.kind === 'open-tab' ? (
                      <FileCode2 className="size-3.5 shrink-0 text-info" />
                    ) : (
                      <File className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate font-mono text-sm text-foreground">{item.name}</span>
                  </span>
                  {item.detail && (
                    <span className="max-w-[240px] shrink-0 truncate font-mono text-xs text-subtle-foreground tabular-nums">
                      {item.detail}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>

        <div
          data-dialog-drag-handle=""
          className="flex h-7 shrink-0 items-center justify-between border-t border-line-subtle bg-surface-1 px-3.5 text-xs text-subtle-foreground select-none"
        >
          <div className="flex items-center gap-3 font-mono">
            <span>↑↓ 选择</span>
            <span>Enter 打开</span>
            <span>Esc 关闭</span>
          </div>
          <span className="font-mono tabular-nums">{candidates.length} 项</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default QuickOpenRemoteFileDialog
