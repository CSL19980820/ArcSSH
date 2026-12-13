import React, { type CSSProperties, useEffect, useRef } from 'react'
import {
  ChevronRight,
  Copy,
  Download,
  File,
  FileArchive,
  FileCode2,
  FileJson,
  FileKey2,
  FileTerminal,
  FileText,
  Folder,
  FolderOpen,
  Link2,
  MoreHorizontal,
  Terminal
} from '@/components/icons'
import { ARCSSH_REMOTE_DRAG_MIME, getActiveRemoteDrag, setActiveRemoteDrag, type RemoteDragPayload } from '@/lib/remoteDrag'
import { cn } from '@/lib/utils'
import type { SftpEntry } from '@/types/arcssh'
import { formatFileSize, formatModTime } from '@/components/sftp/sftpCache'
import { Button } from '@/components/ui/button'

export const MOBILE_SFTP_ROW_HEIGHT = 42
const HOVER_PREFETCH_DELAY_MS = 120

const SCRIPT_EXTS = new Set(['.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd'])
const CONFIG_EXTS = new Set([
  '.json', '.jsonc', '.yml', '.yaml', '.toml', '.conf', '.ini', '.env', '.properties', '.cfg', '.xml', '.plist'
])
const ARCHIVE_EXTS = new Set([
  '.gz', '.tgz', '.tar', '.zip', '.xz', '.bz2', '.7z', '.rar', '.jar', '.war', '.deb', '.rpm'
])
const LOG_DOC_EXTS = new Set(['.log', '.txt', '.md', '.markdown', '.csv', '.out', '.err'])
const CODE_EXTS = new Set([
  '.go', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.java', '.rs',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.sql', '.html', '.htm', '.css', '.scss', '.vue', '.php', '.rb'
])
const SECRET_EXTS = new Set(['.pem', '.key', '.crt', '.cer', '.pub', '.p12', '.pfx', '.jks', '.asc'])

function hasExecutableBit(permOctal?: string, mode?: string): boolean {
  if (mode && mode.includes('x')) return true
  const cleaned = (permOctal || '').trim()
  return /^[0-7]{3,4}$/.test(cleaned) && (Number.parseInt(cleaned, 8) & 0o111) !== 0
}

function renderEntryIcon(entry: SftpEntry, expanded: boolean): React.ReactNode {
  let baseIcon: React.ReactNode
  if (entry.isDir) {
    baseIcon = expanded ? (
      <FolderOpen className="size-4 shrink-0 text-info transition-transform duration-150" />
    ) : (
      <Folder className="size-4 shrink-0 text-info opacity-85 transition-opacity duration-150 group-hover/row:opacity-100" />
    )
  } else {
    const lower = entry.name.toLowerCase()
    const dotIdx = lower.lastIndexOf('.')
    const ext = dotIdx > 0 ? lower.slice(dotIdx) : ''
    const isConfigBase =
      lower.startsWith('.env') || lower === 'dockerfile' || lower.startsWith('dockerfile.') ||
      lower === 'makefile' || lower.endsWith('.service')

    if (SECRET_EXTS.has(ext) || lower === 'id_rsa' || lower === 'id_ed25519') {
      baseIcon = <FileKey2 className="size-4 shrink-0 text-env-red" />
    } else if (
      ARCHIVE_EXTS.has(ext) || lower.endsWith('.tar.gz') || lower.endsWith('.tar.xz') || lower.endsWith('.tar.bz2')
    ) {
      baseIcon = <FileArchive className="size-4 shrink-0 text-env-orange" />
    } else if (SCRIPT_EXTS.has(ext)) {
      baseIcon = <FileTerminal className="size-4 shrink-0 text-env-green" />
    } else if (CONFIG_EXTS.has(ext) || isConfigBase) {
      baseIcon = <FileJson className="size-4 shrink-0 text-env-purple" />
    } else if (CODE_EXTS.has(ext)) {
      baseIcon = <FileCode2 className="size-4 shrink-0 text-env-blue" />
    } else if (LOG_DOC_EXTS.has(ext)) {
      baseIcon = <FileText className="size-4 shrink-0 text-muted-foreground" />
    } else if (hasExecutableBit(entry.permOctal, entry.mode)) {
      baseIcon = <FileTerminal className="size-4 shrink-0 text-env-green" />
    } else {
      baseIcon = <File className="size-4 shrink-0 text-subtle-foreground" />
    }
  }

  if (!entry.isSymlink) return baseIcon
  return (
    <span className="relative inline-flex shrink-0 items-center justify-center">
      {baseIcon}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -right-1 -bottom-0.5 flex size-3 items-center justify-center rounded-full bg-surface-1"
      >
        <Link2 className="size-3 text-info" />
      </span>
    </span>
  )
}

export interface SftpDisplayRow {
  entry: SftpEntry
  depth: number
  expanded: boolean
}

export interface SftpEntryRowProps {
  sessionId: string
  row: SftpDisplayRow
  startY: number
  isBottom: boolean
  isMobile: boolean
  effectiveViewMode: 'tree' | 'list'
  isSelected: boolean
  isEditingActive: boolean
  isHighlighted: boolean
  isDropHovered: boolean
  onDragMode: (mode: 'upload' | 'relay') => void
  onDragOverFlag: (over: boolean) => void
  onDropHoverDir: (dir: string | null) => void
  onPaneDrop: (e: React.DragEvent, targetDir: string) => void
  onClick: (e: React.MouseEvent, row: SftpDisplayRow) => void
  onDoubleClick: (entry: SftpEntry) => void
  onContextMenu: (e: React.MouseEvent, entry: SftpEntry) => void
  onToggleExpand: (entry: SftpEntry) => void
  onCdTerminal: (path: string) => void
  onCopyPath: (path: string) => void
  onOpenEditor: (entry: SftpEntry) => void
  onDownload: (entry: SftpEntry) => void
  onOpenContextMenuAtButton: (rect: DOMRect, entry: SftpEntry) => void
  onHoverPrefetchDir: (dirPath: string) => void
}

export const SftpEntryRow = React.memo(function SftpEntryRow(props: SftpEntryRowProps) {
  const {
    sessionId,
    row,
    startY,
    isBottom,
    isMobile,
    effectiveViewMode,
    isSelected,
    isEditingActive,
    isHighlighted,
    isDropHovered
  } = props
  const { entry, depth, expanded } = row
  const isHiddenItem = entry.name.startsWith('.') && entry.name !== '.' && entry.name !== '..'
  const hoverTimerRef = useRef<number | null>(null)

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }

  useEffect(() => clearHoverTimer, [])

  const handleMouseEnter = () => {
    if (isMobile || !entry.isDir || expanded) return
    clearHoverTimer()
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null
      props.onHoverPrefetchDir(entry.path)
    }, HOVER_PREFETCH_DELAY_MS)
  }

  const rowStyle: CSSProperties = {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    height: isMobile ? `${MOBILE_SFTP_ROW_HEIGHT}px` : 'var(--sftp-row-height)',
    transform: `translateY(${startY}px)`
  }

  const dragHandlers = {
    draggable: true,
    'data-sftp-drop-session': entry.isDir ? sessionId : undefined,
    'data-sftp-drop-dir': entry.isDir ? entry.path : undefined,
    onDragStart: (e: React.DragEvent) => {
      const payload: RemoteDragPayload = {
        sessionId,
        path: entry.path,
        name: entry.name,
        isDir: entry.isDir
      }
      setActiveRemoteDrag(payload)
      e.dataTransfer.setData(ARCSSH_REMOTE_DRAG_MIME, JSON.stringify(payload))
      e.dataTransfer.setData('text/plain', entry.path)
      e.dataTransfer.effectAllowed = 'copy'
    },
    onDragEnd: () => setActiveRemoteDrag(null),
    onDragOver: (e: React.DragEvent) => {
      if (!entry.isDir) return
      const isRemote = e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)
      const isFiles = e.dataTransfer?.types.includes('Files')
      if (!isFiles && !isRemote) return
      if (isRemote) {
        const active = getActiveRemoteDrag()
        if (active && active.sessionId === sessionId) return
        props.onDragMode('relay')
      } else {
        props.onDragMode('upload')
      }
      e.preventDefault()
      e.stopPropagation()
      props.onDragOverFlag(true)
      if (!isDropHovered) props.onDropHoverDir(entry.path)
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!entry.isDir) return
      e.stopPropagation()
      if (isDropHovered) props.onDropHoverDir(null)
    },
    onDrop: (e: React.DragEvent) => {
      if (!entry.isDir) return
      props.onPaneDrop(e, entry.path)
    }
  }

  const nameTitle =
    entry.isSymlink && entry.linkTarget ? `${entry.name} → ${entry.linkTarget}` : entry.name

  const renderQuickActions = (compactBtnCls: string) =>
    entry.isDir ? (
      <>
        <button
          type="button"
          title="在终端打开此目录"
          className={compactBtnCls}
          onClick={() => props.onCdTerminal(entry.path)}
        >
          <Terminal className="size-3.5" />
        </button>
        <button
          type="button"
          title="复制完整路径"
          className={compactBtnCls}
          onClick={() => props.onCopyPath(entry.path)}
        >
          <Copy className="size-3.5" />
        </button>
      </>
    ) : (
      <>
        <button
          type="button"
          title="编辑文件"
          className={compactBtnCls}
          onClick={() => props.onOpenEditor(entry)}
        >
          <FileCode2 className="size-3.5" />
        </button>
        <button
          type="button"
          title="下载文件"
          className={compactBtnCls}
          onClick={() => props.onDownload(entry)}
        >
          <Download className="size-3.5" />
        </button>
      </>
    )

  if (isBottom) {
    return (
      <div
        style={rowStyle}
        {...dragHandlers}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={clearHoverTimer}
        onClick={(e) => props.onClick(e, row)}
        onDoubleClick={() => props.onDoubleClick(entry)}
        onContextMenu={(e) => props.onContextMenu(e, entry)}
        className="arc-row-contain px-1.5"
      >
        <div
          className={cn(
            'group grid h-full w-full cursor-pointer grid-cols-[minmax(180px,1fr)_80px_132px_68px_88px] items-center gap-2 rounded-md px-2 text-base whitespace-nowrap transition-[background-color,color] duration-150',
            isDropHovered
              ? 'bg-pressed text-foreground'
              : isHighlighted
                ? 'bg-[var(--status-info-bg)] text-foreground'
                : isSelected || isEditingActive
                  ? 'bg-selected text-foreground'
                  : 'text-foreground hover:bg-hover',
            isHiddenItem && !isSelected && !isHighlighted && 'opacity-70 hover:opacity-100'
          )}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {renderEntryIcon(entry, expanded)}
            <span
              className={cn('truncate', isEditingActive && 'font-medium', entry.isSymlink && 'shrink-0 max-w-[72%]')}
              title={nameTitle}
            >
              {entry.name}
            </span>
            {entry.isSymlink && (
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-subtle-foreground">
                {entry.linkTarget ? `→ ${entry.linkTarget}` : '→'}
              </span>
            )}
          </div>

          <span className="text-center text-sm text-muted-foreground tabular-nums">
            {entry.isDir ? '--' : formatFileSize(entry.size)}
          </span>
          <span className="text-center text-sm text-muted-foreground tabular-nums">
            {formatModTime(entry.modTime)}
          </span>
          <span className="text-center font-mono text-xs text-subtle-foreground tabular-nums">
            {entry.permOctal || '--'}
          </span>

          <div
            className="sticky right-0 flex items-center justify-center gap-0.5 bg-surface-1 opacity-75 transition-opacity duration-150 group-hover:opacity-100"
            onClick={(e) => e.stopPropagation()}
          >
            {renderQuickActions(
              'inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground'
            )}
            <Button
              variant="ghost"
              size="icon-xs"
              title="更多操作"
              onClick={(e) =>
                props.onOpenContextMenuAtButton(e.currentTarget.getBoundingClientRect(), entry)
              }
            >
              <MoreHorizontal className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      style={rowStyle}
      {...dragHandlers}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={clearHoverTimer}
      onClick={(e) => props.onClick(e, row)}
      onDoubleClick={() => props.onDoubleClick(entry)}
      onContextMenu={(e) => props.onContextMenu(e, entry)}
      className="arc-row-contain px-1.5"
    >
      <div
        style={{ paddingLeft: `${effectiveViewMode === 'tree' ? 8 + depth * 14 : 10}px` }}
        className={cn(
          'group/row relative flex h-full w-full cursor-pointer items-center gap-2 rounded-md pr-2 text-base whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 ease-[var(--ease-spring)]',
          isDropHovered
            ? 'bg-brand/15 text-foreground ring-1 ring-brand/45'
            : isHighlighted
              ? 'bg-[var(--status-info-bg)] text-foreground'
              : isSelected || isEditingActive
                ? 'bg-selected font-medium text-foreground shadow-[var(--btn-secondary-shadow)]'
                : 'text-foreground/92 hover:bg-hover hover:text-foreground',
          isHiddenItem && !isSelected && !isHighlighted && 'opacity-65 hover:opacity-100'
        )}
      >
        {effectiveViewMode === 'tree' &&
          depth > 0 &&
          Array.from({ length: depth }).map((_, lvl) => (
            <span
              key={lvl}
              aria-hidden="true"
              style={{ left: `${14 + lvl * 14}px` }}
              className="pointer-events-none absolute inset-y-0 w-px bg-line-subtle"
            />
          ))}
        {effectiveViewMode === 'tree' && (
          <span
            role={entry.isDir ? 'button' : undefined}
            className={cn(
              'flex w-3.5 shrink-0 items-center justify-center text-subtle-foreground transition-colors',
              entry.isDir && 'cursor-pointer hover:text-foreground'
            )}
            onClick={(e) => {
              if (!entry.isDir && !entry.isSymlink) return
              e.stopPropagation()
              props.onToggleExpand(entry)
            }}
          >
            {entry.isDir ? (
              <ChevronRight
                className={cn(
                  'size-3 transition-transform duration-160 ease-[var(--ease-spring)]',
                  expanded && 'rotate-90 text-muted-foreground'
                )}
              />
            ) : null}
          </span>
        )}

        {renderEntryIcon(entry, expanded)}

        <span
          className={cn(
            'truncate',
            isEditingActive && 'font-medium',
            entry.isSymlink ? 'shrink-0 max-w-[74%]' : 'min-w-0'
          )}
          title={nameTitle}
        >
          {entry.name}
        </span>

        {isDropHovered ? (
          <span className="ml-auto shrink-0 rounded-sm bg-primary px-1.5 py-0.5 text-xs font-medium leading-none text-primary-foreground">
            上传至此
          </span>
        ) : entry.isSymlink && entry.linkTarget ? (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-subtle-foreground">
            → {entry.linkTarget}
          </span>
        ) : !entry.isDir ? (
          <span
            className={cn(
              'ml-auto flex shrink-0 items-center gap-1.5 text-xs text-subtle-foreground tabular-nums',
              !isMobile && 'group-hover/row:hidden'
            )}
          >
            {effectiveViewMode === 'list' && !isMobile && (
              <span className="font-mono">{entry.permOctal}</span>
            )}
            <span>{formatFileSize(entry.size)}</span>
          </span>
        ) : effectiveViewMode === 'list' && !isMobile ? (
          <span className="ml-auto shrink-0 font-mono text-xs text-subtle-foreground group-hover/row:hidden">
            {entry.permOctal}
          </span>
        ) : null}

        {!isMobile && !isDropHovered && (
          <div
            className={cn(
              'hidden shrink-0 items-center gap-0.5 group-hover/row:inline-flex',
              !(entry.isSymlink && entry.linkTarget) && 'ml-auto'
            )}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {renderQuickActions(
              'inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-selected hover:text-foreground'
            )}
          </div>
        )}

        {isMobile && (
          <Button
            variant="ghost"
            size="icon-lg"
            title="更多操作"
            className={!isDropHovered && entry.isDir ? 'ml-auto' : undefined}
            onClick={(e) => {
              e.stopPropagation()
              props.onOpenContextMenuAtButton(e.currentTarget.getBoundingClientRect(), entry)
            }}
          >
            <MoreHorizontal className="size-4" />
          </Button>
        )}
      </div>
    </div>
  )
})
