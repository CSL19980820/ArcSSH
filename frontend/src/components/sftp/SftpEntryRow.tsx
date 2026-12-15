import React, { type CSSProperties, useEffect, useRef, useState } from 'react'
import {
  ChevronRight,
  Copy,
  Download,
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileJson,
  FileKey2,
  FileTerminal,
  FileText,
  Folder,
  FolderOpen,
  Link2,
  Loader2,
  MoreHorizontal,
  Terminal
} from '@/components/icons'
import {
  ARCSSH_REMOTE_DRAG_MIME,
  getActiveRemoteDrag,
  setActiveRemoteDrag,
  type RemoteDragPayload
} from '@/lib/remoteDrag'
import { cn } from '@/lib/utils'
import type { SftpEntry } from '@/types/arcssh'
import { formatFileSize, formatModTime } from '@/components/sftp/sftpCache'
import { Button } from '@/components/ui/button'

export const MOBILE_SFTP_ROW_HEIGHT = 42
const HOVER_PREFETCH_DELAY_MS = 35
const MAX_TREE_INDENT_DEPTH = 6

const SCRIPT_EXTS = new Set(['.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd'])
const JSON_JS_EXTS = new Set(['.json', '.jsonc', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'])
const CONFIG_EXTS = new Set([
  '.yml', '.yaml', '.toml', '.conf', '.cnf', '.ini', '.env', '.properties', '.cfg', '.config', '.xml', '.plist'
])
const ARCHIVE_EXTS = new Set([
  '.gz', '.tgz', '.tar', '.zip', '.xz', '.bz2', '.7z', '.rar', '.jar', '.war', '.deb', '.rpm'
])
const LOG_DOC_EXTS = new Set(['.log', '.txt', '.md', '.markdown', '.csv', '.out', '.err'])
const CODE_EXTS = new Set([
  '.go', '.py', '.java', '.rs', '.c', '.cc', '.cpp', '.h', '.hpp',
  '.sql', '.html', '.htm', '.css', '.scss', '.vue', '.php', '.rb'
])
const SECRET_EXTS = new Set(['.pem', '.key', '.crt', '.cer', '.pub', '.p12', '.pfx', '.jks', '.asc'])

// 静态常量图标元素，避免虚拟列表滚动或树展开时每行重复构造 JSX 对象
const ICON_FOLDER = (
  <Folder className="size-4 shrink-0 text-info opacity-85 transition-opacity duration-150 group-hover/row:opacity-100" />
)
const ICON_FOLDER_OPEN = (
  <FolderOpen className="size-4 shrink-0 text-info transition-transform duration-150" />
)
const ICON_FILE_KEY = <FileKey2 className="size-4 shrink-0 text-env-red" />
const ICON_FILE_ARCHIVE = <FileArchive className="size-4 shrink-0 text-env-orange" />
const ICON_FILE_SCRIPT = <FileTerminal className="size-4 shrink-0 text-env-green" />
const ICON_FILE_JSON = <FileJson className="size-4 shrink-0 text-env-purple" />
const ICON_FILE_CONFIG = <FileCog className="size-4 shrink-0 text-muted-foreground" />
const ICON_FILE_CODE = <FileCode2 className="size-4 shrink-0 text-env-blue" />
const ICON_FILE_TEXT = <FileText className="size-4 shrink-0 text-muted-foreground" />
const ICON_FILE_DEFAULT = <File className="size-4 shrink-0 text-subtle-foreground" />
const ICON_SYMLINK_BADGE = (
  <span
    aria-hidden="true"
    className="pointer-events-none absolute -right-1 -bottom-0.5 flex size-3 items-center justify-center rounded-full bg-surface-1"
  >
    <Link2 className="size-3 text-info" />
  </span>
)
const ICON_CHEVRON = (
  <ChevronRight className="size-3 transition-transform duration-160 ease-[var(--ease-spring)]" />
)
const ICON_CHEVRON_EXPANDED = (
  <ChevronRight className="size-3 rotate-90 text-muted-foreground transition-transform duration-160 ease-[var(--ease-spring)]" />
)
const ICON_LOADING_SPINNER = <Loader2 className="size-3 animate-spin text-info" />
const ICON_MORE_SM = <MoreHorizontal className="size-3.5" />
const ICON_MORE_LG = <MoreHorizontal className="size-4" />
const ICON_QUICK_TERM = <Terminal className="size-3.5" />
const ICON_QUICK_COPY = <Copy className="size-3.5" />
const ICON_QUICK_CODE = <FileCode2 className="size-3.5" />
const ICON_QUICK_DL = <Download className="size-3.5" />

const TREE_GUIDE_BG =
  'repeating-linear-gradient(to right, var(--line-subtle) 0 1px, transparent 1px 14px)'

function buildTreeIndentStyle(visualDepth: number, isTree: boolean): CSSProperties {
  if (!isTree) return { paddingLeft: '10px' }
  if (visualDepth <= 0) return { paddingLeft: '8px' }
  return {
    paddingLeft: `${8 + visualDepth * 14}px`,
    backgroundImage: TREE_GUIDE_BG,
    backgroundPosition: '15px 0',
    backgroundSize: `${visualDepth * 14}px 100%`,
    backgroundRepeat: 'no-repeat'
  }
}

function hasExecutableBit(permOctal?: string, mode?: string): boolean {
  if (mode && mode.includes('x')) return true
  const cleaned = (permOctal || '').trim()
  return /^[0-7]{3,4}$/.test(cleaned) && (Number.parseInt(cleaned, 8) & 0o111) !== 0
}

function renderEntryIcon(entry: SftpEntry, expanded: boolean): React.ReactNode {
  let baseIcon: React.ReactNode
  if (entry.isDir) {
    baseIcon = expanded ? ICON_FOLDER_OPEN : ICON_FOLDER
  } else {
    const lower = entry.name.toLowerCase()
    const dotIdx = lower.lastIndexOf('.')
    const ext = dotIdx > 0 ? lower.slice(dotIdx) : ''
    const isConfigBase =
      lower.startsWith('.env') || lower === 'dockerfile' || lower.startsWith('dockerfile.') ||
      lower === 'makefile' || lower.endsWith('.service') ||
      lower === '.gitignore' || lower.endsWith('.dockerignore') || lower === '.editorconfig'

    if (SECRET_EXTS.has(ext) || lower === 'id_rsa' || lower === 'id_ed25519') {
      baseIcon = ICON_FILE_KEY
    } else if (
      ARCHIVE_EXTS.has(ext) || lower.endsWith('.tar.gz') || lower.endsWith('.tar.xz') || lower.endsWith('.tar.bz2')
    ) {
      baseIcon = ICON_FILE_ARCHIVE
    } else if (SCRIPT_EXTS.has(ext)) {
      baseIcon = ICON_FILE_SCRIPT
    } else if (JSON_JS_EXTS.has(ext)) {
      baseIcon = ICON_FILE_JSON
    } else if (CONFIG_EXTS.has(ext) || isConfigBase) {
      baseIcon = ICON_FILE_CONFIG
    } else if (CODE_EXTS.has(ext)) {
      baseIcon = ICON_FILE_CODE
    } else if (LOG_DOC_EXTS.has(ext)) {
      baseIcon = ICON_FILE_TEXT
    } else if (hasExecutableBit(entry.permOctal, entry.mode)) {
      baseIcon = ICON_FILE_SCRIPT
    } else {
      baseIcon = ICON_FILE_DEFAULT
    }
  }

  if (!entry.isSymlink) return baseIcon
  return (
    <span className="relative inline-flex shrink-0 items-center justify-center">
      {baseIcon}
      {ICON_SYMLINK_BADGE}
    </span>
  )
}

export type SftpDisplayRow =
  | {
      kind: 'entry'
      key: string
      entry: SftpEntry
      depth: number
      expanded: boolean
      isLoadingChildren: boolean
    }
  | {
      kind: 'loading'
      key: string
      parentPath: string
      depth: number
    }
  | {
      kind: 'empty'
      key: string
      parentPath: string
      depth: number
    }

export const SftpTreePlaceholderRow = React.memo(function SftpTreePlaceholderRow({
  kind,
  depth,
  startY,
  isMobile
}: {
  kind: 'loading' | 'empty'
  depth: number
  startY: number
  isMobile: boolean
}) {
  const visualDepth = Math.min(depth, MAX_TREE_INDENT_DEPTH)
  const indentStyle = buildTreeIndentStyle(visualDepth, true)
  return (
    <div
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        height: isMobile ? `${MOBILE_SFTP_ROW_HEIGHT}px` : 'var(--sftp-row-height)',
        transform: `translateY(${startY}px)`
      }}
      className="arc-row-contain px-1.5"
    >
      <div
        style={{
          ...indentStyle,
          paddingLeft: `${8 + visualDepth * 14 + 18}px`
        }}
        className="flex h-full w-full items-center gap-1.5 pr-2 text-xs text-subtle-foreground select-none"
      >
        {kind === 'loading' ? (
          <>
            {ICON_LOADING_SPINNER}
            <span>读取目录中...</span>
          </>
        ) : (
          <span>空目录</span>
        )}
      </div>
    </div>
  )
})

export interface SftpEntryRowProps {
  sessionId: string
  entry: SftpEntry
  depth: number
  expanded: boolean
  isLoadingChildren: boolean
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
  onClick: (e: React.MouseEvent, entry: SftpEntry) => void
  onDoubleClick: (entry: SftpEntry) => void
  onContextMenu: (e: React.MouseEvent, entry: SftpEntry) => void
  onToggleExpand: (entry: SftpEntry) => void
  onCdTerminal: (path: string) => void
  onCopyPath: (path: string) => void
  onOpenEditor: (entry: SftpEntry) => void
  onDownload: (entry: SftpEntry) => void
  onOpenContextMenuAtButton: (rect: DOMRect, entry: SftpEntry) => void
  isMenuOpen?: boolean
  onHoverContextMenuEnter?: (el: HTMLElement, entry: SftpEntry) => void
  onHoverContextMenuLeave?: () => void
  onClickContextMenuAtButton?: (el: HTMLElement, entry: SftpEntry) => void
  onHoverPrefetchDir: (dirPath: string) => void
}

export const SftpEntryRow = React.memo(function SftpEntryRow(props: SftpEntryRowProps) {
  const {
    sessionId,
    entry,
    depth,
    expanded,
    isLoadingChildren,
    startY,
    isBottom,
    isMobile,
    effectiveViewMode,
    isSelected,
    isEditingActive,
    isHighlighted,
    isDropHovered
  } = props
  const isHiddenItem = entry.name.startsWith('.') && entry.name !== '.' && entry.name !== '..'
  const hoverTimerRef = useRef<number | null>(null)
  const [actionsMounted, setActionsMounted] = useState(false)

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }

  useEffect(() => clearHoverTimer, [])

  const handleMouseEnter = () => {
    if (!isMobile && !isBottom && !actionsMounted) {
      setActionsMounted(true)
    }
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
      const serverPath = entry.rawPath ?? entry.path
      const payload: RemoteDragPayload = {
        sessionId,
        path: serverPath,
        name: entry.name,
        isDir: entry.isDir
      }
      setActiveRemoteDrag(payload)
      e.dataTransfer.setData(ARCSSH_REMOTE_DRAG_MIME, JSON.stringify(payload))
      e.dataTransfer.setData('text/plain', serverPath)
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
          aria-label={`在终端打开目录 ${entry.name}`}
          className={compactBtnCls}
          onClick={() => props.onCdTerminal(entry.rawPath ?? entry.path)}
        >
          {ICON_QUICK_TERM}
        </button>
        <button
          type="button"
          title="复制完整路径"
          aria-label={`复制 ${entry.name} 的完整路径`}
          className={compactBtnCls}
          onClick={() => props.onCopyPath(entry.path)}
        >
          {ICON_QUICK_COPY}
        </button>
      </>
    ) : (
      <>
        <button
          type="button"
          title="编辑文件"
          aria-label={`编辑文件 ${entry.name}`}
          className={compactBtnCls}
          onClick={() => props.onOpenEditor(entry)}
        >
          {ICON_QUICK_CODE}
        </button>
        <button
          type="button"
          title="下载文件"
          aria-label={`下载文件 ${entry.name}`}
          className={compactBtnCls}
          onClick={() => props.onDownload(entry)}
        >
          {ICON_QUICK_DL}
        </button>
      </>
    )

  const bottomStateBg = isDropHovered
    ? 'bg-[color-mix(in_srgb,var(--foreground)_12%,var(--surface-1))]'
    : isHighlighted
      ? 'bg-[color-mix(in_srgb,var(--status-info-fg)_12%,var(--surface-1))]'
      : isSelected || isEditingActive
        ? 'bg-[color-mix(in_srgb,var(--foreground)_8.5%,var(--surface-1))]'
        : 'bg-surface-1'

  const bottomHoverBg =
    !isDropHovered && !isHighlighted && !isSelected && !isEditingActive
      ? 'hover:bg-[var(--row-hover-solid)]'
      : ''

  const bottomStickyHoverBg =
    !isDropHovered && !isHighlighted && !isSelected && !isEditingActive
      ? 'group-hover:bg-[var(--row-hover-solid)]'
      : ''

  if (isBottom) {
    return (
      <div
        style={rowStyle}
        {...dragHandlers}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={clearHoverTimer}
        onClick={(e) => props.onClick(e, entry)}
        onDoubleClick={() => props.onDoubleClick(entry)}
        onContextMenu={(e) => props.onContextMenu(e, entry)}
        className="arc-row-contain px-1.5"
      >
        <div
          style={{
            gridTemplateColumns:
              'var(--sftp-bottom-cols, minmax(160px, 1fr) 76px 124px 64px 88px)'
          }}
          className={cn(
            'group grid h-full w-full cursor-pointer items-center gap-2 rounded-[5px] px-2 text-base whitespace-nowrap text-foreground transition-[background-color,color] duration-150',
            bottomStateBg,
            bottomHoverBg,
            isHiddenItem && !isSelected && !isHighlighted && 'opacity-70 hover:opacity-100'
          )}
        >
          <div className="flex min-w-0 items-center justify-start gap-1.5 text-left">
            {renderEntryIcon(entry, expanded)}
            <span
              className={cn(
                'min-w-0 truncate',
                isEditingActive && 'font-medium',
                entry.isSymlink && entry.linkTarget ? 'max-w-[68%] shrink' : 'flex-1'
              )}
              title={nameTitle}
            >
              {entry.name}
            </span>
            {entry.isSymlink && entry.linkTarget && (
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-subtle-foreground">
                → {entry.linkTarget}
              </span>
            )}
          </div>

          <span className="overflow-hidden truncate pr-2 text-right font-mono text-xs text-muted-foreground tabular-nums">
            {entry.isDir ? '--' : formatFileSize(entry.size)}
          </span>
          <span className="overflow-hidden truncate pl-1 text-left font-mono text-xs text-muted-foreground tabular-nums">
            {formatModTime(entry.modTime)}
          </span>
          <span className="overflow-hidden truncate text-center font-mono text-xs text-subtle-foreground tabular-nums">
            {entry.permOctal || '--'}
          </span>

          <div
            className={cn(
              'sticky right-0 flex h-full items-center justify-center rounded-r-md transition-[background-color] duration-150',
              bottomStateBg,
              bottomStickyHoverBg
            )}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-center gap-0.5">
              {renderQuickActions(
                'inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40'
              )}
              <Button
                variant="ghost"
                size="icon-xs"
                data-sftp-menu-trigger={entry.path}
                aria-label={`更多操作 ${entry.name}`}
                aria-expanded={props.isMenuOpen}
                className={cn(props.isMenuOpen && 'bg-hover text-foreground')}
                onPointerEnter={(e) => {
                  if (e.pointerType !== 'mouse') return
                  props.onHoverContextMenuEnter?.(e.currentTarget, entry)
                }}
                onPointerLeave={(e) => {
                  if (e.pointerType !== 'mouse') return
                  props.onHoverContextMenuLeave?.()
                }}
                onClick={(e) => {
                  if (props.onClickContextMenuAtButton) {
                    props.onClickContextMenuAtButton(e.currentTarget, entry)
                    return
                  }
                  props.onOpenContextMenuAtButton(e.currentTarget.getBoundingClientRect(), entry)
                }}
              >
                {ICON_MORE_SM}
              </Button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const visualDepth = Math.min(depth, MAX_TREE_INDENT_DEPTH)
  const indentStyle = buildTreeIndentStyle(visualDepth, effectiveViewMode === 'tree')

  return (
    <div
      style={rowStyle}
      {...dragHandlers}
      onMouseEnter={handleMouseEnter}
      onMouseMove={!isMobile && !actionsMounted ? () => setActionsMounted(true) : undefined}
      onMouseLeave={clearHoverTimer}
      onFocus={() => {
        if (!isMobile && !actionsMounted) setActionsMounted(true)
      }}
      onClick={(e) => props.onClick(e, entry)}
      onDoubleClick={() => props.onDoubleClick(entry)}
      onContextMenu={(e) => props.onContextMenu(e, entry)}
      className="arc-row-contain px-1.5"
    >
      <div
        style={indentStyle}
        className={cn(
          'group/row relative flex h-full w-full cursor-pointer items-center gap-1.5 rounded-[5px] pr-2 text-base whitespace-nowrap transition-[background-color,color] duration-150 ease-[var(--ease-spring)]',
          isDropHovered
            ? 'bg-brand/15 text-foreground ring-1 ring-brand/45'
            : isHighlighted
              ? 'bg-[var(--status-info-bg)] text-foreground'
              : isSelected || isEditingActive
                ? 'bg-selected font-medium text-foreground'
                : 'text-foreground/92 hover:bg-hover hover:text-foreground',
          isHiddenItem && !isSelected && !isHighlighted && 'opacity-65 hover:opacity-100'
        )}
      >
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
            {entry.isDir
              ? isLoadingChildren
                ? ICON_LOADING_SPINNER
                : expanded
                  ? ICON_CHEVRON_EXPANDED
                  : ICON_CHEVRON
              : null}
          </span>
        )}

        {renderEntryIcon(entry, expanded)}

        <span
          className={cn(
            'min-w-0 truncate',
            isEditingActive && 'font-medium',
            entry.isSymlink && entry.linkTarget ? 'max-w-[65%] shrink' : 'flex-1'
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
          <span
            className={cn(
              'min-w-0 flex-1 truncate font-mono text-[11px] text-subtle-foreground',
              !isMobile && 'group-hover/row:hidden group-focus-within/row:hidden'
            )}
          >
            → {entry.linkTarget}
          </span>
        ) : !entry.isDir ? (
          <span
            className={cn(
              'ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] text-subtle-foreground tabular-nums',
              !isMobile && 'group-hover/row:hidden group-focus-within/row:hidden'
            )}
          >
            {effectiveViewMode === 'list' && !isMobile && entry.permOctal && (
              <span className="w-8 text-right">{entry.permOctal}</span>
            )}
            <span className="min-w-[44px] text-right">{formatFileSize(entry.size)}</span>
          </span>
        ) : effectiveViewMode === 'list' && !isMobile && entry.permOctal ? (
          <span className="ml-auto w-8 shrink-0 text-right font-mono text-[11px] text-subtle-foreground tabular-nums group-hover/row:hidden group-focus-within/row:hidden">
            {entry.permOctal}
          </span>
        ) : null}

        {!isMobile && !isDropHovered && actionsMounted && (
          <div
            className="ml-auto hidden shrink-0 items-center gap-0.5 group-hover/row:inline-flex group-focus-within/row:inline-flex"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {renderQuickActions(
              'inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-[background-color,color] duration-150 hover:bg-selected hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40'
            )}
          </div>
        )}

        {isMobile && (
          <Button
            variant="ghost"
            size="icon-lg"
            title="更多操作"
            aria-label={`更多操作 ${entry.name}`}
            className={!isDropHovered && entry.isDir ? 'ml-auto' : undefined}
            onClick={(e) => {
              e.stopPropagation()
              props.onOpenContextMenuAtButton(e.currentTarget.getBoundingClientRect(), entry)
            }}
          >
            {ICON_MORE_LG}
          </Button>
        )}
      </div>
    </div>
  )
})
