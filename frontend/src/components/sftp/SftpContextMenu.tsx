import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Archive,
  ArrowLeftRight,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  FileCode2,
  FilePlus,
  FolderInput,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  PackageOpen,
  RefreshCw,
  ScrollText,
  Send,
  Shield,
  Terminal,
  Trash2,
  Upload
} from '@/components/icons'
import { cn } from '@/lib/utils'
import type { SftpEntry } from '@/types/arcssh'
import { parentDir } from '@/components/sftp/sftpCache'

const EXTRACTABLE_ARCHIVE_RE = /\.(tar\.gz|tgz|tar|tar\.bz2|tar\.xz|zip)$/i

export interface SftpRelayAction {
  label: string
  contextLabel: string
  disabled?: boolean
  onRelay: (entry: SftpEntry) => void
}

export interface ContextMenuState {
  x: number
  y: number
  entry: SftpEntry | null
}

interface MenuItemSpec {
  id: string
  icon: React.ReactNode
  label: string
  shortcut?: string
  danger?: boolean
  disabled?: boolean
  onClick: () => void
}

interface SubMenuSpec {
  id: string
  icon: React.ReactNode
  label: string
  items: MenuItemSpec[]
}

const MENU_ITEM_CLS =
  'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-foreground outline-none select-none transition-colors duration-150 hover:bg-hover disabled:opacity-45 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground'
const DANGER_ITEM_CLS =
  'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-danger outline-none select-none transition-colors duration-150 hover:bg-[var(--status-danger-bg)] [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-danger'

function ContextSubMenu({
  icon,
  label,
  children
}: {
  icon: React.ReactNode
  label: string
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [flipLeft, setFlipLeft] = useState(false)
  const [shiftUp, setShiftUp] = useState(0)
  const triggerRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)

  const clearTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  useEffect(() => clearTimer, [])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !panelRef.current) return
    const tr = triggerRef.current.getBoundingClientRect()
    const pr = panelRef.current.getBoundingClientRect()
    const pad = 8
    setFlipLeft(tr.right + pr.width + pad > window.innerWidth && tr.left - pr.width >= pad)
    const overflowBottom = tr.top + pr.height + pad - window.innerHeight
    setShiftUp(overflowBottom > 0 ? Math.min(overflowBottom, tr.top - pad) : 0)
  }, [open])

  return (
    <div
      ref={triggerRef}
      className="relative"
      onMouseEnter={() => {
        clearTimer()
        setOpen(true)
      }}
      onMouseLeave={() => {
        clearTimer()
        closeTimerRef.current = window.setTimeout(() => {
          setOpen(false)
          closeTimerRef.current = null
        }, 110)
      }}
    >
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((v) => !v)
        }}
        className={cn(MENU_ITEM_CLS, open && 'bg-hover')}
      >
        {icon}
        <span className="flex-1 truncate">{label}</span>
        <ChevronRight className="size-3 shrink-0 text-subtle-foreground" />
      </button>

      {open && (
        <div
          ref={panelRef}
          role="menu"
          style={shiftUp > 0 ? { top: -shiftUp } : undefined}
          className={cn(
            'absolute top-0 z-50 min-w-44 rounded-lg border border-line bg-popover p-1 shadow-[var(--shadow-popover)]',
            flipLeft ? 'right-full mr-1' : 'left-full ml-1'
          )}
        >
          {children}
        </div>
      )}
    </div>
  )
}

export interface SftpContextMenuProps {
  menu: ContextMenuState | null
  currentDir: string
  selectedEntries: SftpEntry[]
  selectedPaths: Set<string>
  relayAction?: SftpRelayAction
  onClose: () => void
  onOpenFile: (entry: SftpEntry) => void
  onOpenDir: (dirPath: string) => void
  onDownload: (entries: SftpEntry[]) => void
  onCopyPaths: (paths: string[]) => void
  onRename: (entry: SftpEntry) => void
  onTailFile: (path: string) => void
  onExtract: (entry: SftpEntry) => void
  onUploadFile: (dirPath: string) => void
  onUploadDir: (dirPath: string) => void
  onNewFile: (targetDirEntry: SftpEntry | null) => void
  onNewDir: (targetDirEntry: SftpEntry | null) => void
  onCdTerminal: (dirPath: string) => void
  onInsertPath: (path: string) => void
  onChmod: (entries: SftpEntry[]) => void
  onCompress: (entries: SftpEntry[]) => void
  onRefresh: () => void
  onDelete: (entries: SftpEntry[]) => void
}

export function SftpContextMenu(props: SftpContextMenuProps) {
  const { menu, currentDir, selectedEntries, selectedPaths, relayAction, onClose } = props
  const menuRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return
    const el = menuRef.current
    const rect = el.getBoundingClientRect()
    const pad = 8
    el.style.left = `${Math.max(pad, Math.min(menu.x, window.innerWidth - rect.width - pad))}px`
    el.style.top = `${Math.max(pad, Math.min(menu.y, window.innerHeight - rect.height - pad))}px`
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onClose)
    }
  }, [menu, onClose])

  if (!menu) return null

  const target = menu.entry
  const isMulti = Boolean(target && selectedPaths.size > 1 && selectedPaths.has(target.path))
  const run = (fn: () => void) => {
    onClose()
    fn()
  }

  const renderItem = (item: MenuItemSpec) => (
    <button
      key={item.id}
      type="button"
      disabled={item.disabled}
      className={item.danger ? DANGER_ITEM_CLS : MENU_ITEM_CLS}
      onClick={() => run(item.onClick)}
    >
      {item.icon}
      <span>{item.label}</span>
      {item.shortcut && (
        <span
          className={cn(
            'ml-auto pl-3 font-mono text-xs',
            item.danger ? 'text-danger/70' : 'text-subtle-foreground'
          )}
        >
          {item.shortcut}
        </span>
      )}
    </button>
  )

  const renderSub = (sub: SubMenuSpec) => (
    <ContextSubMenu key={sub.id} icon={sub.icon} label={sub.label}>
      {sub.items.map(renderItem)}
    </ContextSubMenu>
  )

  const sep = <div className="my-1 h-px bg-line-subtle" />
  const uploadTargetDir = target?.isDir ? target.path : currentDir
  const newTargetEntry = target?.isDir ? target : null
  const terminalTargetDir = target ? (target.isDir ? target.path : parentDir(target.path)) : currentDir

  const uploadSub: SubMenuSpec = {
    id: 'upload',
    icon: <Upload />,
    label: '上传',
    items: [
      {
        id: 'up-file',
        icon: <Upload />,
        label: target?.isDir ? '上传文件到此目录' : '上传文件',
        onClick: () => props.onUploadFile(uploadTargetDir)
      },
      {
        id: 'up-dir',
        icon: <FolderInput />,
        label: target?.isDir ? '上传文件夹到此目录' : '上传文件夹',
        onClick: () => props.onUploadDir(uploadTargetDir)
      }
    ]
  }

  const createSub: SubMenuSpec = {
    id: 'create',
    icon: <FilePlus />,
    label: '新建',
    items: [
      {
        id: 'new-file',
        icon: <FilePlus />,
        label: '新建文件并编辑',
        onClick: () => props.onNewFile(newTargetEntry)
      },
      {
        id: 'new-dir',
        icon: <FolderPlus />,
        label: '新建文件夹',
        onClick: () => props.onNewDir(newTargetEntry)
      }
    ]
  }

  const terminalSub: SubMenuSpec = {
    id: 'terminal',
    icon: <Terminal />,
    label: '终端',
    items: [
      {
        id: 'cd-term',
        icon: <Terminal />,
        label: target ? (target.isDir ? '在终端打开此目录' : '在终端打开所在目录') : '在终端打开此目录',
        onClick: () => props.onCdTerminal(terminalTargetDir)
      },
      {
        id: 'insert-path',
        icon: <Send />,
        label: target ? '插入路径到终端' : '插入当前路径到终端',
        onClick: () => props.onInsertPath(target ? target.path : currentDir)
      }
    ]
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{ left: menu.x, top: menu.y }}
      className="fixed z-50 min-w-48 rounded-lg border border-line bg-popover p-1 shadow-[var(--shadow-popover)]"
      onContextMenu={(e) => e.preventDefault()}
    >
      {isMulti ? (
        <>
          {renderItem({
            id: 'multi-dl',
            icon: <Download />,
            label: `下载选中 (${selectedEntries.length})`,
            onClick: () => props.onDownload(selectedEntries)
          })}
          {renderItem({
            id: 'multi-cp',
            icon: <Copy />,
            label: `复制路径 (${selectedEntries.length})`,
            onClick: () => props.onCopyPaths(selectedEntries.map((item) => item.path))
          })}
          {sep}
          {renderSub({
            id: 'multi-other',
            icon: <MoreHorizontal />,
            label: '其他',
            items: [
              {
                id: 'multi-zip',
                icon: <Archive />,
                label: `压缩为 .tar.gz (${selectedEntries.length})`,
                onClick: () => props.onCompress(selectedEntries)
              },
              {
                id: 'multi-chmod',
                icon: <Shield />,
                label: `批量修改权限 (${selectedEntries.length})`,
                onClick: () => props.onChmod(selectedEntries)
              }
            ]
          })}
          {sep}
          {renderItem({
            id: 'multi-del',
            icon: <Trash2 />,
            label: `删除选中 (${selectedEntries.length})`,
            shortcut: 'Del',
            danger: true,
            onClick: () => props.onDelete(selectedEntries)
          })}
        </>
      ) : target ? (
        <>
          {renderItem(
            target.isDir
              ? {
                  id: 'open-dir',
                  icon: <FolderOpen />,
                  label: '打开目录',
                  shortcut: 'Enter',
                  onClick: () => props.onOpenDir(target.path)
                }
              : {
                  id: 'edit-file',
                  icon: <FileCode2 />,
                  label: '在线编辑',
                  shortcut: 'Enter',
                  onClick: () => props.onOpenFile(target)
                }
          )}
          {renderItem({
            id: 'dl-one',
            icon: <Download />,
            label: target.isDir ? '下载文件夹' : '下载文件',
            onClick: () => props.onDownload([target])
          })}
          {renderItem({
            id: 'cp-one',
            icon: <Copy />,
            label: '复制完整路径',
            onClick: () => props.onCopyPaths([target.path])
          })}
          {renderItem({
            id: 'rename-one',
            icon: <Edit3 />,
            label: '重命名',
            shortcut: 'F2',
            onClick: () => props.onRename(target)
          })}
          {sep}
          {!target.isDir &&
            renderSub({
              id: 'open-with',
              icon: <FileCode2 />,
              label: '打开方式',
              items: [
                {
                  id: 'sub-edit',
                  icon: <FileCode2 />,
                  label: '在线编辑',
                  onClick: () => props.onOpenFile(target)
                },
                {
                  id: 'sub-tail',
                  icon: <ScrollText />,
                  label: '终端 tail -f 追踪',
                  onClick: () => props.onTailFile(target.path)
                },
                ...(EXTRACTABLE_ARCHIVE_RE.test(target.name)
                  ? [
                      {
                        id: 'sub-extract',
                        icon: <PackageOpen />,
                        label: '原地解压',
                        onClick: () => props.onExtract(target)
                      }
                    ]
                  : [])
              ]
            })}
          {renderSub(uploadSub)}
          {renderSub(createSub)}
          {renderSub(terminalSub)}
          {renderSub({
            id: 'single-other',
            icon: <MoreHorizontal />,
            label: '其他',
            items: [
              {
                id: 'single-chmod',
                icon: <Shield />,
                label: '修改权限',
                onClick: () => props.onChmod([target])
              },
              {
                id: 'single-zip',
                icon: <Archive />,
                label: '压缩为 .tar.gz',
                onClick: () => props.onCompress([target])
              },
              ...(relayAction
                ? [
                    {
                      id: 'single-relay',
                      icon: <ArrowLeftRight />,
                      label: relayAction.contextLabel,
                      disabled: relayAction.disabled,
                      onClick: () => relayAction.onRelay(target)
                    }
                  ]
                : [])
            ]
          })}
          {sep}
          {renderItem({
            id: 'refresh-one',
            icon: <RefreshCw />,
            label: '刷新',
            onClick: props.onRefresh
          })}
          {renderItem({
            id: 'del-one',
            icon: <Trash2 />,
            label: '删除',
            shortcut: 'Del',
            danger: true,
            onClick: () => props.onDelete([target])
          })}
        </>
      ) : (
        <>
          {renderItem({
            id: 'empty-refresh',
            icon: <RefreshCw />,
            label: '刷新目录',
            onClick: props.onRefresh
          })}
          {renderSub(uploadSub)}
          {renderSub(createSub)}
          {sep}
          {renderSub(terminalSub)}
          {renderItem({
            id: 'empty-cp',
            icon: <Copy />,
            label: '复制当前路径',
            onClick: () => props.onCopyPaths([currentDir])
          })}
        </>
      )}
    </div>,
    document.body
  )
}
