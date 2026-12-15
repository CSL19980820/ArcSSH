import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, CornerLeftUp, Folder, History, Pencil, Search } from '@/components/icons'
import { cn } from '@/lib/utils'
import { SftpBookmarksPopover } from '@/components/sftp/SftpBookmarksPopover'
import {
  isUncRemotePath,
  isWindowsRemotePath,
  joinRemote,
  normalizeRemotePath,
  parentDir,
  splitUncRemotePath
} from '@/components/sftp/sftpCache'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

function resolveSegmentsFromRoot(
  root: string,
  initialRest: string,
  appendRaw: string,
  allowBackslash: boolean
): string {
  const parts = initialRest ? initialRest.split('/').filter(Boolean) : []
  const normalizedAppend = allowBackslash ? appendRaw.replace(/\\/g, '/') : appendRaw
  for (const seg of normalizedAppend.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.length === 0 ? root : `${root}${parts.join('/')}`
}

export function resolveRemotePathInput(rawPath: string, homeDir: string, baseDir: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return '/'
  if (trimmed === '~') return normalizeRemotePath(homeDir || '/')
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const base = normalizeRemotePath(homeDir || '/')
    const rest = trimmed.slice(2)
    if (isWindowsRemotePath(base)) {
      return resolveSegmentsFromRoot(base.slice(0, 4), base.slice(4), rest, true)
    }
    return resolveSegmentsFromRoot('/', base === '/' ? '' : base.slice(1), rest, false)
  }
  if (isUncRemotePath(trimmed)) {
    const { root, restSegments } = splitUncRemotePath(trimmed)
    return restSegments.length === 0 ? root : `${root}${restSegments.join('\\')}`
  }
  if (isWindowsRemotePath(trimmed)) {
    const norm = normalizeRemotePath(trimmed)
    return resolveSegmentsFromRoot(norm.slice(0, 4), '', norm.slice(4), true)
  }
  if (trimmed.startsWith('/')) return normalizeRemotePath(trimmed)
  const base = normalizeRemotePath(baseDir || '/')
  if (isUncRemotePath(base)) {
    const { root, restSegments } = splitUncRemotePath(base)
    const parts = [...restSegments]
    for (const seg of trimmed.replace(/\\/g, '/').split('/')) {
      if (!seg || seg === '.') continue
      if (seg === '..') parts.pop()
      else parts.push(seg)
    }
    return parts.length === 0 ? root : `${root}${parts.join('\\')}`
  }
  if (isWindowsRemotePath(base)) {
    return resolveSegmentsFromRoot(base.slice(0, 4), base.slice(4), trimmed, true)
  }
  return resolveSegmentsFromRoot('/', base === '/' ? '' : base.slice(1), trimmed, false)
}

export interface SftpBreadcrumbBarProps {
  hostId: string
  hostLegacyBookmarks?: string[]
  currentDir: string
  homeDir: string
  isBottom: boolean
  visible: boolean
  pulseHighlight: boolean
  filterOpen: boolean
  hasFilterText: boolean
  recentPaths?: string[]
  subDirNames?: string[]
  onNavigate: (dirPath: string) => void
  onCdTerminal: (dirPath: string) => void
  onToggleFilter: () => void
}

export function SftpBreadcrumbBar({
  hostId,
  hostLegacyBookmarks,
  currentDir,
  homeDir,
  isBottom,
  visible,
  pulseHighlight,
  filterOpen,
  hasFilterText,
  recentPaths = [],
  subDirNames = [],
  onNavigate,
  onCdTerminal,
  onToggleFilter
}: SftpBreadcrumbBarProps) {
  const [editingPath, setEditingPath] = useState(false)
  const [pathInput, setPathInput] = useState('')
  const [selectedSuggestIdx, setSelectedSuggestIdx] = useState(0)
  const [suggestPos, setSuggestPos] = useState<{
    left: number
    top?: number
    bottom?: number
    width: number
  } | null>(null)
  const barRef = useRef<HTMLDivElement | null>(null)
  const breadcrumbScrollRef = useRef<HTMLDivElement | null>(null)

  const normalizedDir = useMemo(() => normalizeRemotePath(currentDir), [currentDir])
  const isUncPath = isUncRemotePath(normalizedDir)
  const uncMeta = isUncPath ? splitUncRemotePath(normalizedDir) : null
  const isWinPath = !isUncPath && isWindowsRemotePath(normalizedDir)
  const rootPath = uncMeta ? uncMeta.root : isWinPath ? normalizedDir.slice(0, 4) : '/'
  const rootLabel = uncMeta
    ? uncMeta.root.replace(/^\\\\|\\$/g, '').replace(/^wsl(?:\.localhost|\$)\\?/i, 'WSL · ')
    : isWinPath
      ? normalizedDir.slice(1, 3)
      : '/'
  const isAtRoot = normalizedDir === rootPath

  const pathSegments = useMemo(() => {
    if (uncMeta) {
      if (uncMeta.restSegments.length === 0) return []
      return uncMeta.restSegments.map((name, idx) => ({
        name,
        path: `${uncMeta.root}${uncMeta.restSegments.slice(0, idx + 1).join('\\')}`
      }))
    }
    if (isWinPath) {
      const rest = normalizedDir.slice(4)
      if (!rest) return []
      const parts = rest.split('/').filter(Boolean)
      return parts.map((name, idx) => ({
        name,
        path: `${rootPath}${parts.slice(0, idx + 1).join('/')}`
      }))
    }
    const clean = normalizedDir === '/' ? '' : normalizedDir.replace(/\/+$/, '')
    if (!clean) return []
    const parts = clean.split('/').filter(Boolean)
    return parts.map((name, idx) => ({
      name,
      path: '/' + parts.slice(0, idx + 1).join('/')
    }))
  }, [uncMeta, isWinPath, normalizedDir, rootPath])

  const maxVisibleTail = isBottom ? 4 : 3
  const collapsedSegments =
    pathSegments.length > maxVisibleTail
      ? pathSegments.slice(0, pathSegments.length - maxVisibleTail)
      : []
  const visibleTailSegments =
    collapsedSegments.length > 0
      ? pathSegments.slice(pathSegments.length - maxVisibleTail)
      : pathSegments

  const suggestions = useMemo(() => {
    if (!editingPath) return []
    const q = pathInput.trim().toLowerCase()
    const seen = new Set<string>()
    const out: Array<{ path: string; kind: 'dir' | 'history' }> = []

    for (const sub of subDirNames) {
      const full = joinRemote(currentDir, sub)
      if (!seen.has(full) && (!q || full.toLowerCase().includes(q) || sub.toLowerCase().startsWith(q))) {
        seen.add(full)
        out.push({ path: full, kind: 'dir' })
      }
    }
    for (const hist of recentPaths) {
      const norm = normalizeRemotePath(hist)
      if (!seen.has(norm) && (!q || norm.toLowerCase().includes(q))) {
        seen.add(norm)
        out.push({ path: norm, kind: 'history' })
      }
    }
    return out.slice(0, 8)
  }, [editingPath, pathInput, subDirNames, currentDir, recentPaths])

  useLayoutEffect(() => {
    if (editingPath || !visible) return
    const el = breadcrumbScrollRef.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [currentDir, editingPath, visible, isBottom])

  const updateSuggestPos = useCallback(() => {
    const el = barRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const pad = 8
    const width = Math.min(window.innerWidth - pad * 2, Math.max(256, Math.round(rect.width)))
    const left = Math.max(pad, Math.min(rect.left, window.innerWidth - width - pad))
    const spaceBelow = window.innerHeight - rect.bottom - pad
    const spaceAbove = rect.top - pad
    if (spaceBelow < 180 && spaceAbove > spaceBelow) {
      setSuggestPos({
        left,
        bottom: Math.max(pad, window.innerHeight - rect.top + 4),
        width
      })
    } else {
      setSuggestPos({
        left,
        top: rect.bottom + 4,
        width
      })
    }
  }, [])

  useLayoutEffect(() => {
    if (!editingPath || suggestions.length === 0) {
      setSuggestPos(null)
      return
    }
    updateSuggestPos()
  }, [editingPath, suggestions.length, updateSuggestPos])

  useEffect(() => {
    if (!editingPath || suggestions.length === 0) return
    window.addEventListener('resize', updateSuggestPos)
    window.addEventListener('scroll', updateSuggestPos, true)
    return () => {
      window.removeEventListener('resize', updateSuggestPos)
      window.removeEventListener('scroll', updateSuggestPos, true)
    }
  }, [editingPath, suggestions.length, updateSuggestPos])

  const enterEditPath = () => {
    setPathInput(currentDir)
    setSelectedSuggestIdx(0)
    setEditingPath(true)
  }

  const commitPath = (raw: string) => {
    setEditingPath(false)
    if (raw.trim()) {
      onNavigate(resolveRemotePathInput(raw, homeDir, currentDir))
    }
  }

  return (
    <div
      ref={barRef}
      className={cn(
        'group/path relative flex h-7 min-w-0 flex-1 items-center justify-between gap-1 rounded-md border border-line-subtle px-1.5 text-sm transition-[background-color,border-color,box-shadow] duration-160 ease-[var(--ease-spring)]',
        pulseHighlight
          ? 'border-brand/40 bg-selected'
          : editingPath
            ? 'border-brand/70 bg-[var(--control-bg-focus)] ring-[3px] ring-brand/20'
            : 'bg-surface-2 hover:border-line'
      )}
      onClick={(e) => {
        if (!editingPath && e.target === e.currentTarget) enterEditPath()
      }}
      onDoubleClick={() => {
        if (!editingPath) enterEditPath()
      }}
    >
      {!editingPath ? (
        <>
          <div
            ref={breadcrumbScrollRef}
            className="no-scrollbar flex min-w-0 flex-1 items-center justify-start gap-0.5 overflow-x-auto whitespace-nowrap"
            onClick={(e) => {
              if (e.target === e.currentTarget) enterEditPath()
            }}
          >
            {!isBottom && !isAtRoot && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="返回上级目录"
                    onClick={(e) => {
                      e.stopPropagation()
                      onNavigate(parentDir(normalizedDir))
                    }}
                    className="mr-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[color,background-color,transform] duration-150 active:scale-90 hover:bg-hover hover:text-foreground"
                  >
                    <CornerLeftUp className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>上级 ({parentDir(normalizedDir)})</TooltipContent>
              </Tooltip>
            )}
            <button
              type="button"
              title={rootPath}
              className={cn(
                'shrink-0 rounded-sm px-1 py-0.5 font-mono text-xs transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                pathSegments.length === 0 ? 'font-medium text-foreground' : 'text-subtle-foreground'
              )}
              onClick={(e) => {
                e.stopPropagation()
                onNavigate(rootPath)
              }}
            >
              {rootLabel}
            </button>

            {collapsedSegments.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5">
                <ChevronRight className="size-2.5 shrink-0 text-subtle-foreground/55" />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      title={collapsedSegments.map((s) => s.name).join(' / ')}
                      onClick={(e) => e.stopPropagation()}
                      className="rounded-sm px-1 py-0.5 font-mono text-xs leading-none text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground"
                    >
                      …
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="min-w-44 max-w-72">
                    {collapsedSegments.map((seg) => (
                      <DropdownMenuItem key={seg.path} onClick={() => onNavigate(seg.path)}>
                        <Folder className="size-4 shrink-0 text-info" />
                        <span className="truncate font-mono text-sm">{seg.path}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            )}

            {visibleTailSegments.map((seg, idx) => {
              const isLast = idx === visibleTailSegments.length - 1
              return (
                <span key={seg.path} className="inline-flex shrink-0 items-center gap-0.5">
                  <ChevronRight className="size-2.5 shrink-0 text-subtle-foreground/55" />
                  <button
                    type="button"
                    title={seg.path}
                    className={cn(
                      'shrink-0 truncate rounded-sm px-1 py-0.5 text-left font-mono text-xs transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                      isLast
                        ? isBottom
                          ? 'max-w-[200px] font-medium text-foreground'
                          : 'max-w-[150px] font-medium text-foreground'
                        : isBottom
                          ? 'max-w-[140px] text-muted-foreground'
                          : 'max-w-[90px] text-muted-foreground'
                    )}
                    onClick={(e) => {
                      e.stopPropagation()
                      onNavigate(seg.path)
                    }}
                  >
                    {seg.name}
                  </button>
                </span>
              )
            })}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="编辑路径"
                  onClick={(e) => {
                    e.stopPropagation()
                    enterEditPath()
                  }}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-[opacity,background-color,color] duration-150 hover:bg-hover hover:text-foreground group-hover/path:opacity-100 group-focus-within/path:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
                >
                  <Pencil className="size-3" />
                </button>
              </TooltipTrigger>
              <TooltipContent>编辑路径</TooltipContent>
            </Tooltip>
            <SftpBookmarksPopover
              hostId={hostId}
              hostLegacyBookmarks={hostLegacyBookmarks}
              currentDir={currentDir}
              isBottom={isBottom}
              onNavigate={onNavigate}
              onCdTerminal={onCdTerminal}
            />
            {!isBottom && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="筛选文件"
                    onClick={(e) => {
                      e.stopPropagation()
                      onToggleFilter()
                    }}
                    className={cn(
                      'inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                      (filterOpen || hasFilterText) && 'bg-selected text-foreground'
                    )}
                  >
                    <Search className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>筛选文件</TooltipContent>
              </Tooltip>
            )}
          </div>
        </>
      ) : (
        <>
          <input
            value={pathInput}
            onChange={(e) => {
              setPathInput(e.target.value)
              setSelectedSuggestIdx(0)
            }}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            className="h-6 min-w-0 flex-1 bg-transparent px-1 font-mono text-sm text-foreground outline-none"
            onBlur={() => setEditingPath(false)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' && suggestions.length > 0) {
                e.preventDefault()
                setSelectedSuggestIdx((i) => (i + 1) % suggestions.length)
              } else if (e.key === 'ArrowUp' && suggestions.length > 0) {
                e.preventDefault()
                setSelectedSuggestIdx((i) => (i - 1 + suggestions.length) % suggestions.length)
              } else if (e.key === 'Tab' && suggestions.length > 0) {
                e.preventDefault()
                const pick = suggestions[selectedSuggestIdx] ?? suggestions[0]
                if (pick) setPathInput(pick.path)
              } else if (e.key === 'Enter') {
                e.preventDefault()
                commitPath(pathInput)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setEditingPath(false)
              }
            }}
          />
          {suggestions.length > 0 &&
            suggestPos &&
            createPortal(
              <div
                style={{
                  left: suggestPos.left,
                  top: suggestPos.top,
                  bottom: suggestPos.bottom,
                  width: suggestPos.width
                }}
                className="fixed z-50 max-h-52 min-w-64 max-w-[calc(100vw-16px)] overflow-y-auto rounded-lg border border-line bg-popover p-1 shadow-[var(--shadow-popover)]"
              >
                {suggestions.map((sug, idx) => (
                  <button
                    key={sug.path}
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault()
                      commitPath(sug.path)
                    }}
                    className={cn(
                      'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left font-mono text-xs',
                      idx === selectedSuggestIdx
                        ? 'bg-selected text-foreground'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    {sug.kind === 'dir' ? (
                      <Folder className="size-3.5 shrink-0 text-info" />
                    ) : (
                      <History className="size-3.5 shrink-0 text-subtle-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{sug.path}</span>
                  </button>
                ))}
              </div>,
              document.body
            )}
        </>
      )}
    </div>
  )
}
