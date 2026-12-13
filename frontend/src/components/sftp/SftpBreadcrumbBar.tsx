import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, CornerLeftUp, Folder, Pencil, Search } from '@/components/icons'
import { cn } from '@/lib/utils'
import { SftpBookmarksPopover } from '@/components/sftp/SftpBookmarksPopover'
import { normalizeRemotePath, parentDir } from '@/components/sftp/sftpCache'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export function resolveRemotePathInput(rawPath: string, homeDir: string, baseDir: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return '/'
  if (trimmed === '~') return normalizeRemotePath(homeDir || '/')
  if (trimmed.startsWith('~/')) {
    const base = normalizeRemotePath(homeDir || '/')
    const rest = trimmed.slice(2).replace(/^\/+/, '')
    return normalizeRemotePath(base === '/' ? `/${rest}` : `${base}/${rest}`)
  }
  if (trimmed.startsWith('/')) return normalizeRemotePath(trimmed)
  const base = normalizeRemotePath(baseDir || '/')
  const joined = base === '/' ? `/${trimmed}` : `${base}/${trimmed}`
  const parts: string[] = []
  for (const seg of joined.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.length === 0 ? '/' : `/${parts.join('/')}`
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
  onNavigate,
  onCdTerminal,
  onToggleFilter
}: SftpBreadcrumbBarProps) {
  const [editingPath, setEditingPath] = useState(false)
  const [pathInput, setPathInput] = useState('')
  const breadcrumbScrollRef = useRef<HTMLDivElement | null>(null)

  const pathSegments = useMemo(() => {
    const clean = currentDir === '/' ? '' : currentDir.replace(/\/+$/, '')
    if (!clean) return []
    const parts = clean.split('/').filter(Boolean)
    return parts.map((name, idx) => ({
      name,
      path: '/' + parts.slice(0, idx + 1).join('/')
    }))
  }, [currentDir])

  const maxVisibleTail = isBottom ? 4 : 3
  const collapsedSegments =
    pathSegments.length > maxVisibleTail
      ? pathSegments.slice(0, pathSegments.length - maxVisibleTail)
      : []
  const visibleTailSegments =
    collapsedSegments.length > 0
      ? pathSegments.slice(pathSegments.length - maxVisibleTail)
      : pathSegments

  useLayoutEffect(() => {
    if (editingPath || !visible) return
    const el = breadcrumbScrollRef.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [currentDir, editingPath, visible, isBottom])

  const enterEditPath = () => {
    setPathInput(currentDir)
    setEditingPath(true)
  }

  return (
    <div
      className={cn(
        'group/path flex h-7 min-w-0 flex-1 items-center justify-between gap-1 rounded-lg border border-line-subtle px-1.5 text-sm transition-[background-color,border-color,box-shadow] duration-160 ease-[var(--ease-spring)]',
        pulseHighlight
          ? 'border-brand/35 bg-selected'
          : editingPath
            ? 'border-brand/70 bg-[var(--control-bg-focus)] ring-[3px] ring-brand/20'
            : 'bg-surface-2/75 hover:border-line hover:bg-surface-2'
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
            {!isBottom && currentDir !== '/' && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="返回上级目录"
                    onClick={(e) => {
                      e.stopPropagation()
                      onNavigate(parentDir(currentDir))
                    }}
                    className="mr-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-150 active:scale-90 hover:bg-hover hover:text-foreground"
                  >
                    <CornerLeftUp className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>上级 ({parentDir(currentDir)})</TooltipContent>
              </Tooltip>
            )}
            <button
              type="button"
              title="/"
              className={cn(
                'shrink-0 rounded-sm px-1 py-0.5 font-mono text-xs transition-[background-color,color] duration-150 hover:bg-hover hover:text-foreground',
                pathSegments.length === 0 ? 'font-medium text-foreground' : 'text-subtle-foreground'
              )}
              onClick={(e) => {
                e.stopPropagation()
                onNavigate('/')
              }}
            >
              /
            </button>

            {collapsedSegments.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5">
                <ChevronRight className="size-2.5 shrink-0 text-subtle-foreground/65" />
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
                  <DropdownMenuContent align="start" className="min-w-44">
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
                  <ChevronRight className="size-2.5 shrink-0 text-subtle-foreground/65" />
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
            <button
              type="button"
              title="编辑路径"
              onClick={(e) => {
                e.stopPropagation()
                enterEditPath()
              }}
              className="inline-flex h-5 w-0 shrink-0 items-center justify-center overflow-hidden rounded-sm text-muted-foreground opacity-0 transition-[opacity,background-color,color] duration-150 hover:bg-hover hover:text-foreground group-hover/path:w-5 group-hover/path:opacity-100 focus-visible:w-5 focus-visible:opacity-100"
            >
              <Pencil className="size-3" />
            </button>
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
        <input
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          className="h-6 min-w-0 flex-1 bg-transparent px-1 font-mono text-sm text-foreground outline-none"
          onBlur={() => setEditingPath(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              setEditingPath(false)
              if (pathInput.trim()) {
                onNavigate(resolveRemotePathInput(pathInput, homeDir, currentDir))
              }
            } else if (e.key === 'Escape') {
              setEditingPath(false)
            }
          }}
        />
      )}
    </div>
  )
}
